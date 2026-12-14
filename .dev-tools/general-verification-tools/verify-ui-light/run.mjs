#!/usr/bin/env node
/**
 * verify-ui-light：基于 eucli-inst 租约的轻量界面直连档验证原子。
 *
 * 外层（默认）：
 *   1. 断言仓库根、前端依赖与 Git 快照；
 *   2. `eucli-inst run --manifest launch/eucli-inst-ui.toml` 把内层验证器
 *      放进隔离租约执行（Vite 由清单托管，端口/缓存目录全部来自租约）；
 *   3. 租约回收后核验端口关闭、本次租约释放与源码工作区前后一致。
 *
 * 内层（--managed）：
 *   用无头 Chromium/Edge 经原生 CDP 走通主管理视图（设置页各页签、能力浏览、
 *   已注册按钮管理）与 `?view=result` 结果弹窗视图；全程采集 console.error
 *   与未捕获 pageerror，必须为 0。
 *
 * 纯 Node ESM，零第三方依赖。
 */
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import {
  attachPageTarget,
  bodyText,
  clickByAriaLabel,
  clickByText,
  clickByTextContains,
  collectDiagnostics,
  countBySelector,
  evaluate,
  launchHeadlessBrowser,
  navigate,
  resolveBrowserExecutable,
  waitForExpression,
  waitForPageTarget,
} from '../lib/cdp.mjs'
import { waitForPortClosed } from '../lib/process-probe.mjs'
import {
  VerificationError,
  assertGitStatusUnchanged,
  assertLeaseReleased,
  assertNodeModules,
  assertRepoRoot,
  captureGitStatus,
  createRunResultFile,
  fail,
  formatDuration,
  pass,
  readRunResult,
  removeRunResult,
  runEucliInst,
  writeEvidence,
  writeRunResult,
} from '../lib/runtime.mjs'

const SCRIPT_PATH = fileURLToPath(import.meta.url)
const MANIFEST_PATH = 'launch/eucli-inst-ui.toml'
const RESULT_ENV = 'QUICK_BAR_VERIFY_RESULT_FILE'
const MANAGED_FLAG = '--managed'
const HARNESS_METADATA_FILE = 'dev-web-harness.json'
const DATA_DIR_FIXTURE = 'C:/eucli-inst/quick-bar-browser-direct/data'
const RESULT_TEXT = '浏览器直连结果：Quick Bar 已完成一次翻译。'

function requireEnv(name) {
  const value = String(process.env[name] || '').trim()
  if (!value) throw new VerificationError(`缺少租约环境变量 ${name}`)
  return value
}

function readPort(name) {
  const raw = requireEnv(name)
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new VerificationError(`${name} 不是合法端口：${raw}`)
  }
  return port
}

function waitForFileJson(filePath, { timeoutMs = 30_000, intervalMs = 100 } = {}) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs
    const poll = () => {
      if (fs.existsSync(filePath)) {
        try {
          resolve(JSON.parse(fs.readFileSync(filePath, 'utf8')))
          return
        } catch {
          // 文件可能仍在写入，继续等待。
        }
      }
      if (Date.now() >= deadline) {
        reject(new VerificationError(`等待租约元数据超时：${filePath}`))
        return
      }
      setTimeout(poll, intervalMs)
    }
    poll()
  })
}

function cardExpression(cardTitle, action) {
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

async function runInsideLease(startedAt) {
  const port = readPort('EUCLI_INST_PORT_WEB')
  const leaseId = requireEnv('EUCLI_INST_LEASE_ID')
  const tempDir = path.resolve(requireEnv('EUCLI_INST_TEMP_DIR'))
  const evidenceDir = String(process.env.EUCLI_INST_EVIDENCE_DIR || '').trim()
  const resultFile = String(process.env[RESULT_ENV] || '').trim()
  const baseUrl = `http://127.0.0.1:${port}/`

  if (resultFile) {
    writeRunResult(resultFile, {
      phase: 'started',
      leaseId,
      port,
      startedAt: new Date().toISOString(),
    })
  }

  const metadata = await waitForFileJson(path.join(tempDir, HARNESS_METADATA_FILE))
  if (metadata?.mode !== 'browser-direct' || Number(metadata?.port) !== port) {
    throw new VerificationError(`浏览器直连元数据不符合预期：${JSON.stringify(metadata)}`)
  }
  pass('dev server metadata', `mode=${metadata.mode} port=${port}`)

  const executablePath = resolveBrowserExecutable()
  if (!executablePath) {
    throw new VerificationError('未找到 Chromium/Edge；可用 QUICK_BAR_CDP_BROWSER 指定')
  }

  const browser = await launchHeadlessBrowser({
    executablePath,
    profileDir: path.join(tempDir, 'browser-profile'),
  })
  let connection = null
  let diagnostics = null
  const report = {
    leaseId,
    port,
    browser: executablePath,
    metadata,
    startedAt: new Date().toISOString(),
    steps: [],
    consoleErrors: [],
    consoleWarnings: [],
    pageErrors: [],
  }
  try {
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

    report.finishedAt = new Date().toISOString()
    report.durationMs = Date.now() - startedAt
    const evidencePath = writeEvidence(evidenceDir, 'ui-light-report.json', report)
    if (evidencePath) pass('evidence written', evidencePath)

    if (resultFile) {
      writeRunResult(resultFile, {
        phase: 'finished',
        ok: true,
        leaseId,
        port,
        durationMs: report.durationMs,
        consoleErrors: 0,
        pageErrors: 0,
      })
    }
    console.log(`ALL PASS | verify-ui-light | 内层耗时 ${formatDuration(startedAt)}`)
  } catch (error) {
    report.finishedAt = new Date().toISOString()
    report.error = String(error?.message || error)
    if (diagnostics) {
      report.consoleErrors = diagnostics.consoleErrors.slice()
      report.consoleWarnings = diagnostics.consoleWarnings.slice()
      report.pageErrors = diagnostics.pageErrors.slice()
    }
    writeEvidence(evidenceDir, 'ui-light-report.json', report)
    if (resultFile) {
      writeRunResult(resultFile, {
        phase: 'finished',
        ok: false,
        leaseId,
        port,
        error: report.error,
        durationMs: Date.now() - startedAt,
      })
    }
    throw error
  } finally {
    diagnostics?.dispose()
    connection?.close()
    await browser.close()
  }
}

async function runOuter() {
  const startedAt = Date.now()
  const root = assertRepoRoot(path.dirname(SCRIPT_PATH))
  assertNodeModules(root)
  const before = captureGitStatus(root)
  const resultFile = createRunResultFile('quick-bar-ui-light')
  try {
    console.log(`[verify-ui-light] 仓库根：${root}`)
    console.log(`[verify-ui-light] 启动 eucli-inst 租约：${MANIFEST_PATH}`)
    const result = runEucliInst(
      ['run', '--repo', root, '--manifest', MANIFEST_PATH, '--ttl', '300', '--', process.execPath, SCRIPT_PATH, MANAGED_FLAG],
      {
        cwd: root,
        env: { ...process.env, [RESULT_ENV]: resultFile },
        timeoutMs: 600_000,
      },
    )
    const inner = fs.existsSync(resultFile) ? readRunResult(resultFile) : null
    if (result.status !== 0) {
      throw new VerificationError(
        `eucli-inst run 失败（退出码 ${result.status ?? 'null'}）${inner?.error ? `：${inner.error}` : ''}`,
      )
    }
    if (!inner || inner.ok !== true) throw new VerificationError('内层验证未留下成功结果')
    pass('eucli-inst run exit', '0')

    if (!(await waitForPortClosed(inner.port, { timeoutMs: 15_000 }))) {
      throw new VerificationError(`租约回收后 Vite 端口仍在监听：${inner.port}`)
    }
    pass('lease port closed', `port=${inner.port}`)

    const ledger = assertLeaseReleased(inner.leaseId)
    pass('lease released', `leaseId=${inner.leaseId} otherActiveLeases=${ledger.remaining}`)

    const after = captureGitStatus(root)
    assertGitStatusUnchanged(before, after, '轻量界面直连档运行')
    pass('source tree untouched', 'git status identical')

    console.log(`ALL PASS | verify-ui-light | 总耗时 ${formatDuration(startedAt)}`)
  } finally {
    removeRunResult(resultFile)
  }
}

async function main() {
  const managed = process.argv.includes(MANAGED_FLAG)
  const startedAt = Date.now()
  if (managed) {
    await runInsideLease(startedAt)
    return
  }
  await runOuter()
}

main().catch(error => {
  fail('verify-ui-light', error)
  process.exitCode = 1
})
