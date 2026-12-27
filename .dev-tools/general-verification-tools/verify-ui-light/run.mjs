#!/usr/bin/env node
/**
 * verify-ui-light：基于仓内 `localinst` 自隔离会话的轻量界面直连档验证原子。
 *
 * 流程：
 *   1. 在临时隔离会话内拉起 `scripts/dev-web-harness.mjs`（端口与 Vite 缓存全部隔离）；
 *   2. 用无头 Chromium/Edge 经原生 CDP 走通主管理视图（设置页各页签、能力浏览、
 *      已注册按钮管理）与 `?view=result` 结果弹窗视图；
 *   3. 断言 0 console.error、0 pageerror、端口关闭、哨兵主目录全空与源码工作区不变。
 *
 * 纯 Node ESM，零第三方依赖。
 */
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  createSession,
  reserveLoopbackPort,
  waitForCondition,
} from '../../common/node-cdp/index.mjs'
import {
  attachPageTarget,
  bodyText,
  clickByAriaLabel,
  clickByText,
  clickByTextContains,
  collectDiagnostics,
  evaluate,
  launchHeadlessBrowser,
  navigate,
  resolveBrowserExecutable,
  waitForExpression,
  waitForPageTarget,
} from '../../common/node-desktop/cdp.mjs'
import {
  VerificationError,
  assertNodeModules,
  assertRepoRoot,
  fail,
  formatDuration,
  pass,
} from '../../common/node-desktop/runtime.mjs'

const SCRIPT_PATH = fileURLToPath(import.meta.url)
const HARNESS_METADATA_FILE = 'dev-web-harness.json'
const DATA_DIR_FIXTURE = 'C:/localinst/quick-bar-browser-direct/data'
const RESULT_TEXT = '浏览器直连结果：Quick Bar 已完成一次翻译。'

export function cardExpression(cardTitle, action) {
  return `(() => {
    const card = Array.from(document.querySelectorAll('.quickbar-button-card'))
      .find(node => (node.textContent || '').includes(${JSON.stringify(cardTitle)}))
    if (!card) return null
    ${action}
  })()`
}

async function clickCardButton(connection, cardTitle, label) {
  const clicked = await evaluate(
    connection,
    cardExpression(cardTitle, `
      const button = Array.from(card.querySelectorAll('button'))
        .find(node => (node.textContent || '').trim() === ${JSON.stringify(label)})
      if (!button) return false
      button.click()
      return true
    `),
  )
  if (clicked !== true) throw new VerificationError(`未找到按钮：${cardTitle} / ${label}`)
}

async function waitForHarnessMetadata(filePath, proc) {
  return waitForCondition(
    `dev-web-harness 元数据 ${filePath}`,
    () => {
      if (proc.exited()) {
        throw new VerificationError(
          `dev-web-harness 提前退出（code=${proc.exitInfo()?.code}）：\n${proc.stderr() || proc.stdout()}`,
        )
      }
      if (!fs.existsSync(filePath)) return null
      try {
        return JSON.parse(fs.readFileSync(filePath, 'utf8'))
      } catch {
        return null
      }
    },
    { timeoutMs: 30_000, intervalMs: 100 },
  )
}

async function run() {
  const startedAt = Date.now()
  const root = assertRepoRoot(path.dirname(SCRIPT_PATH))
  assertNodeModules(root)
  const harnessScript = path.join(root, 'scripts', 'dev-web-harness.mjs')

  const executablePath = resolveBrowserExecutable()
  if (!executablePath) {
    throw new VerificationError('未找到 Chromium/Edge；可用 QUICK_BAR_CDP_BROWSER 指定')
  }

  const session = createSession('quick-bar-ui-light', { repoRoot: root })
  const port = session.trackPort(await reserveLoopbackPort())
  const baseUrl = `http://127.0.0.1:${port}/`
  const metadataPath = path.join(session.tempDir, HARNESS_METADATA_FILE)

  let browser = null
  let connection = null
  let diagnostics = null
  let keepOnFailure = false
  const report = {
    sessionId: session.id,
    port,
    browser: executablePath,
    startedAt: new Date().toISOString(),
    steps: [],
    consoleErrors: [],
    consoleWarnings: [],
    pageErrors: [],
  }

  try {
    console.log(`[verify-ui-light] 仓库根：${root}`)
    console.log(`[verify-ui-light] 启动隔离 Vite 浏览器直连服务：port=${port}`)
    const harnessProc = session.spawn(
      'dev-web-harness',
      process.execPath,
      [harnessScript, '--port', String(port), '--temp-dir', session.tempDir],
      {
        cwd: root,
        env: session.isolatedEnv({
          QUICK_BAR_BROWSER_DIRECT: '1',
          QUICK_BAR_HARNESS_PORT: String(port),
          QUICK_BAR_HARNESS_TEMP_DIR: session.tempDir,
        }),
      },
    )

    const metadata = await waitForHarnessMetadata(metadataPath, harnessProc)
    if (metadata?.mode !== 'browser-direct' || Number(metadata?.port) !== port) {
      throw new VerificationError(`浏览器直连元数据不符合预期：${JSON.stringify(metadata)}`)
    }
    report.metadata = metadata
    pass('dev server metadata', `mode=${metadata.mode} port=${port}`)

    browser = await launchHeadlessBrowser({
      executablePath,
      profileDir: path.join(session.tempDir, 'browser-profile'),
    })
    const targets = await waitForPageTarget(browser.port, { timeoutMs: 20_000 })
    connection = await attachPageTarget(targets[0])
    diagnostics = collectDiagnostics(connection)

    await navigate(connection, baseUrl, { timeoutMs: 60_000 })
    await waitForExpression(
      connection,
      `!!document.querySelector('.quickbar-app') && !!document.querySelector('.quickbar-topbar')
        && (document.body.innerText || '').includes('当前目标')`,
      { timeoutMs: 60_000, description: '主管理界面挂载' },
    )
    if (!(await bodyText(connection)).includes('启动信息')) {
      throw new VerificationError('设置概览页未渲染启动信息')
    }
    pass('main app mount', 'settings overview ready')
    report.steps.push({ step: 'main-mount', status: 'pass' })

    await clickByText(connection, '[role="tab"]', '后台')
    await waitForExpression(
      connection,
      `(document.body.innerText || '').includes('后台健康')
        && (document.body.innerText || '').includes('后台可用')
        && (document.body.innerText || '').includes(${JSON.stringify(DATA_DIR_FIXTURE)})`,
      { timeoutMs: 20_000, description: '设置页后台状态' },
    )
    pass('settings backend tab', 'health dataDir fixture visible')

    await clickByText(connection, '[role="tab"]', '数据')
    await waitForExpression(
      connection,
      `(document.body.innerText || '').includes('数据目录')
        && (document.body.innerText || '').includes(${JSON.stringify(DATA_DIR_FIXTURE)})
        && (document.body.innerText || '').includes('可写')`,
      { timeoutMs: 20_000, description: '设置页数据目录' },
    )
    pass('settings data tab', 'isolated dataDir fixture visible')

    await clickByText(connection, '[role="tab"]', '快捷键')
    await waitForExpression(
      connection,
      `(document.body.innerText || '').includes('唤醒快捷键')
        && (document.body.innerText || '').includes('Control+Alt+Shift+F12')
        && (document.body.innerText || '').includes('已启用')`,
      { timeoutMs: 20_000, description: '设置页快捷键' },
    )
    pass('settings shortcut tab', 'fixture shortcut visible')

    await clickByText(connection, '[role="tab"]', '浮动条')
    await waitForExpression(
      connection,
      `(document.body.innerText || '').includes('显示时机')
        && (document.body.innerText || '').includes('结果窗')`,
      { timeoutMs: 20_000, description: '设置页浮动条配置' },
    )
    await clickByTextContains(connection, '[role="radio"]', '选区后自动显示')
    await waitForExpression(
      connection,
      `(() => {
        const option = Array.from(document.querySelectorAll('[role="radio"]'))
          .find(node => (node.textContent || '').includes('选区后自动显示'))
        return option?.getAttribute('aria-checked') === 'true'
      })()`,
      { timeoutMs: 20_000, description: '切换浮动条显示时机' },
    )
    await clickByTextContains(connection, '[role="radio"]', '点击别处消失')
    await waitForExpression(
      connection,
      `(() => {
        const option = Array.from(document.querySelectorAll('[role="radio"]'))
          .find(node => (node.textContent || '').includes('点击别处消失'))
        return option?.getAttribute('aria-checked') === 'true'
      })()`,
      { timeoutMs: 20_000, description: '切换结果窗关闭方式' },
    )
    pass('settings toolbar tab', 'display mode and result window preferences switched')

    await clickByText(connection, '[role="tab"]', '概览')
    await waitForExpression(
      connection,
      `(document.body.innerText || '').includes('启动信息')
        && (document.body.innerText || '').includes('独立启动')`,
      { timeoutMs: 20_000, description: '设置页概览' },
    )
    report.steps.push({ step: 'settings-tabs', status: 'pass' })

    await clickByAriaLabel(connection, '能力浏览')
    await waitForExpression(
      connection,
      `!!document.querySelector('section[aria-label="服务发现与动作注册"]')
        && (document.body.innerText || '').includes('划词动作服务')
        && (document.body.innerText || '').includes('演示应用')`,
      { timeoutMs: 20_000, description: '服务发现与动作注册页' },
    )
    await clickByTextContains(connection, '.quickbar-app-card .quickbar-capability-card-actions button', '连接 v1.0.0')
    await waitForExpression(
      connection,
      `!!document.querySelector('[role="dialog"]')
        && (document.body.innerText || '').includes('文本翻译')
        && (document.body.innerText || '').includes('文本总结')`,
      { timeoutMs: 20_000, description: '动作注册弹窗' },
    )
    await clickByTextContains(connection, '.quickbar-capability-modal-list button', '文本总结')
    await waitForExpression(
      connection,
      `(document.body.innerText || '').includes('把选中文本压缩成一句话。')`,
      { timeoutMs: 20_000, description: '选择文本总结动作' },
    )
    await clickByTextContains(connection, '.quickbar-capability-modal .quickbar-capability-card-actions button', '注册为悬浮栏按钮')
    await waitForExpression(
      connection,
      `(document.body.innerText || '').includes('已注册按钮：文本总结')`,
      { timeoutMs: 20_000, description: '注册按钮成功' },
    )
    await clickByAriaLabel(connection, '关闭动作选择')
    await waitForExpression(connection, `!document.querySelector('[role="dialog"]')`, {
      timeoutMs: 20_000,
      description: '关闭动作注册弹窗',
    })
    pass('service browser', 'service discovery, action selection and registration ready')
    report.steps.push({ step: 'capability-browser', status: 'pass' })

    await clickByAriaLabel(connection, '已注册管理')
    await waitForExpression(connection, `document.querySelectorAll('.quickbar-button-card').length === 3`, {
      timeoutMs: 20_000,
      description: '按钮管理页展示三个按钮',
    })
    const managerText = await bodyText(connection)
    for (const expected of ['翻译选中文本', '临时选语言翻译', '文本总结', '直接执行', '临时填写']) {
      if (!managerText.includes(expected)) {
        throw new VerificationError(`按钮管理页缺少预期内容：${expected}`)
      }
    }

    await clickCardButton(connection, '翻译选中文本', '停用')
    await waitForExpression(
      connection,
      cardExpression('翻译选中文本', `return (card.textContent || '').includes('已停用')`),
      { timeoutMs: 20_000, description: '停用按钮' },
    )
    await clickCardButton(connection, '翻译选中文本', '启用')
    await waitForExpression(
      connection,
      cardExpression('翻译选中文本', `return (card.textContent || '').includes('正在显示')`),
      { timeoutMs: 20_000, description: '重新启用按钮' },
    )

    const renamed = await evaluate(
      connection,
      cardExpression('翻译选中文本', `
        const input = card.querySelector('.quickbar-button-title-edit input')
        if (!input) return false
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
        setter.call(input, ${JSON.stringify('翻译选中文本（直连）')})
        input.dispatchEvent(new Event('input', { bubbles: true }))
        return true
      `),
    )
    if (renamed !== true) throw new VerificationError('未找到按钮名称输入框')
    await waitForExpression(
      connection,
      cardExpression('翻译选中文本', `
        const button = Array.from(card.querySelectorAll('.quickbar-button-title-edit button'))
          .find(node => (node.textContent || '').includes('保存名称'))
        return Boolean(button) && !button.disabled
      `),
      { timeoutMs: 20_000, description: '按钮名称可保存' },
    )
    await clickCardButton(connection, '翻译选中文本', '保存名称')
    await waitForExpression(
      connection,
      `(document.body.innerText || '').includes('翻译选中文本（直连）')`,
      { timeoutMs: 20_000, description: '按钮改名生效' },
    )

    await clickCardButton(connection, '临时选语言翻译', '删除')
    await waitForExpression(connection, `!!document.querySelector('[aria-label="确认删除按钮"]')`, {
      timeoutMs: 20_000,
      description: '删除确认出现',
    })
    await clickByText(connection, '[aria-label="确认删除按钮"] button', '确认')
    await waitForExpression(connection, `document.querySelectorAll('.quickbar-button-card').length === 2`, {
      timeoutMs: 20_000,
      description: '删除按钮后剩两个',
    })
    pass('button manager', 'add / rename / toggle / delete all exercised')
    report.steps.push({ step: 'button-manager', status: 'pass' })

    await navigate(connection, `${baseUrl}?view=result`, { timeoutMs: 60_000 })
    await waitForExpression(
      connection,
      `(document.body.innerText || '').includes('翻译结果')
        && (document.body.innerText || '').includes(${JSON.stringify(RESULT_TEXT)})
        && !!document.querySelector('[aria-label="复制结果"]')`,
      { timeoutMs: 30_000, description: '结果弹窗视图' },
    )
    await clickByAriaLabel(connection, '复制结果')
    await waitForExpression(
      connection,
      `(() => {
        const button = document.querySelector('[aria-label="复制结果"]')
        return (button?.textContent || '').includes('已复制')
      })()`,
      { timeoutMs: 20_000, description: '复制结果反馈' },
    )
    const clipboardText = String(
      (await evaluate(connection, 'window.__QUICK_BAR_BROWSER_DIRECT_CLIPBOARD__?.lastText || ""')) || '',
    )
    if (clipboardText !== RESULT_TEXT) {
      throw new VerificationError(`复制内容不符合预期：${clipboardText}`)
    }
    await clickByAriaLabel(connection, '关闭结果浮窗')
    await waitForExpression(
      connection,
      `document.querySelector('[aria-label="Quick Bar 结果浮窗"]')?.getAttribute('aria-hidden') === 'true'`,
      { timeoutMs: 20_000, description: '收起结果弹窗' },
    )
    pass('result popup', 'title / content / copy / collapse ready')
    report.steps.push({ step: 'result-popup', status: 'pass' })

    report.consoleErrors = diagnostics.consoleErrors.slice()
    report.consoleWarnings = diagnostics.consoleWarnings.slice()
    report.pageErrors = diagnostics.pageErrors.slice()
    if (report.consoleErrors.length > 0) {
      throw new VerificationError(`存在 console.error：\n${report.consoleErrors.join('\n')}`)
    }
    if (report.pageErrors.length > 0) {
      throw new VerificationError(`存在未捕获 pageerror：\n${JSON.stringify(report.pageErrors, null, 2)}`)
    }
    pass('console cleanliness', `console.error=0 pageerror=0 warning=${report.consoleWarnings.length}`)

    diagnostics.dispose()
    diagnostics = null
    connection.close()
    connection = null
    await browser.close()
    browser = null

    await session.stopAll()
    await session.assertTrackedPortsClosed()
    pass('session port closed', `port=${port}`)

    session.assertSentinelClean('verify-ui-light')
    pass('sentinel clean', 'HOME/XDG/APPDATA/LOCALAPPDATA empty')

    session.assertWorkspaceClean('verify-ui-light')
    pass('source tree untouched', 'git status identical')

    report.finishedAt = new Date().toISOString()
    report.durationMs = Date.now() - startedAt
    session.writeEvidenceJson('ui-light-report.json', report)
    console.log(`ALL PASS | verify-ui-light | 总耗时 ${formatDuration(startedAt)}`)
  } catch (error) {
    keepOnFailure = true
    report.finishedAt = new Date().toISOString()
    report.error = String(error?.message || error)
    if (diagnostics) {
      report.consoleErrors = diagnostics.consoleErrors.slice()
      report.consoleWarnings = diagnostics.consoleWarnings.slice()
      report.pageErrors = diagnostics.pageErrors.slice()
    }
    session.writeEvidenceJson('ui-light-report.json', report)
    throw error
  } finally {
    diagnostics?.dispose()
    connection?.close()
    if (browser) await browser.close()
    await session.close({ keepDir: keepOnFailure, verifyPorts: false })
  }
}

const isDirectRun =
  process.argv[1] !== undefined &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url

if (isDirectRun) {
  run().catch(error => {
    fail('verify-ui-light', error)
    process.exitCode = 1
  })
}
