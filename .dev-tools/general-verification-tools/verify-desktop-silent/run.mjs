#!/usr/bin/env node
/**
 * verify-desktop-silent：真实静默桌面档验证原子。
 *
 * 外层（默认）：
 *   1. 按需构建前端产物与 release `quick-bar.exe`；
 *   2. `eucli-inst run --manifest launch/eucli-inst-desktop.toml --var app_binary=...`
 *      把内层验证器放进隔离租约；桌面副本由清单托管的启动器复制到租约目录后静默拉起；
 *   3. 租约回收后核验进程/端口/本次租约全部退净，源码工作区前后一致。
 *
 * 内层（--managed）：
 *   - 进程树来自租约目录、WebView2 指向租约 webview2 目录、Win32 可见应用窗口数为 0；
 *   - 真实 control_server 鉴权与协议响应；
 *   - WebView2 CDP 挂载真实 Tauri 主界面，隔离数据目录与配置目录读写闭环；
 *   - 通过 POST /control close 优雅关停，0 console.error / 0 pageerror。
 *
 * 纯 Node ESM，零第三方依赖。
 */
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import {
  attachPageTarget,
  collectDiagnostics,
  evaluate,
  listPageTargets,
  reloadPage,
  sleep,
  waitForExpression,
} from '../lib/cdp.mjs'
import {
  isProcessAlive,
  listProcesses,
  listVisibleTopLevelWindows,
  processTree,
  processesMentioning,
  visibleAppWindowsForPids,
  waitForPortClosed,
} from '../lib/process-probe.mjs'
import { ensureDesktopBinary } from '../lib/desktop-binary.mjs'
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
  isFile,
  pass,
  readRunResult,
  removeRunResult,
  runEucliInst,
  writeEvidence,
  writeRunResult,
} from '../lib/runtime.mjs'

const SCRIPT_PATH = fileURLToPath(import.meta.url)
const MANIFEST_PATH = 'launch/eucli-inst-desktop.toml'
const RESULT_ENV = 'QUICK_BAR_VERIFY_RESULT_FILE'
const MANAGED_FLAG = '--managed'
const LAUNCH_INFO_FILE = 'launch-info.json'
const DISPLAY_MODE_FILE = 'quick-bar-display-mode.json'
const SHORTCUT_FILE = 'quick-bar-shortcut.json'
const ISOLATED_SHORTCUT = 'Control+Alt+Shift+F12'

function requireEnv(name) {
  const value = String(process.env[name] || '').trim()
  if (!value) throw new VerificationError(`缺少租约环境变量 ${name}`)
  return value
}

function readPort(name) {
  const raw = requireEnv(name)
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new VerificationError(`${name} 不是合法端口：${raw}`)
  }
  return port
}

function normalizePath(value) {
  return path.resolve(String(value || '')).replaceAll('\\', '/').toLowerCase()
}

function samePath(left, right) {
  return normalizePath(left) === normalizePath(right)
}

function isWithin(parent, child) {
  const base = normalizePath(parent)
  const target = normalizePath(child)
  return target === base || target.startsWith(`${base}/`)
}

function shortcutParts(value) {
  return String(value || '')
    .toLowerCase()
    .split('+')
    .map(part => part.trim())
}

function isIsolatedShortcut(value, required) {
  const parts = shortcutParts(value)
  return required.every(part => parts.includes(part))
}

function extractUserDataDir(commandLine) {
  const text = String(commandLine || '')
  const quotedWhole = /(?:^|\s)"--user-data-dir=([^"]+)"(?=\s|$)/i.exec(text)
  if (quotedWhole) return quotedWhole[1].replace(/^\\\\\?\\/, '')
  const quotedValue = /(?:^|\s)--user-data-dir="([^"]+)"(?=\s|$)/i.exec(text)
  if (quotedValue) return quotedValue[1].replace(/^\\\\\?\\/, '')
  const bare = /(?:^|\s)--user-data-dir=(\S+)/i.exec(text)
  if (bare) return bare[1].replace(/^"+|"+$/g, '').replace(/^\\\\\?\\/, '')
  return ''
}

async function waitFor(check, { timeoutMs = 15_000, intervalMs = 200, description = '条件' } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return true
    await sleep(intervalMs)
  }
  throw new VerificationError(`等待超时（${timeoutMs}ms）：${description}`)
}

function findSingleInstanceState(rootDir) {
  const base = path.join(rootDir, 'FastWindow', 'RegisteredApps')
  if (!fs.existsSync(base)) return null
  for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith('com.fastwindow.quickbar')) continue
    const candidate = path.join(base, entry.name, 'single-instance.json')
    if (fs.existsSync(candidate)) return candidate
  }
  return null
}

async function postControl(url, token, body) {
  const response = await fetch(`${url}/control`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-FW-Control-Token': token,
    },
    body: JSON.stringify(body),
  })
  let json = null
  try {
    json = await response.json()
  } catch {
    json = null
  }
  return { status: response.status, json }
}

async function findMainConnection(cdpPort, { timeoutMs = 30_000 } = {}) {
  const deadline = Date.now() + timeoutMs
  let lastError = null
  while (Date.now() < deadline) {
    let targets = []
    try {
      targets = await listPageTargets(cdpPort, { timeoutMs: 2_000 })
    } catch (error) {
      lastError = error
    }
    for (const target of targets) {
      let connection = null
      try {
        connection = await attachPageTarget(target)
        await waitForExpression(
          connection,
          `document.readyState === 'complete'
            && typeof window.__TAURI_INTERNALS__ === 'object'
            && !!document.querySelector('.quickbar-app')`,
          { timeoutMs: 4_000, intervalMs: 100, description: 'Tauri 主界面' },
        )
        return { target, connection }
      } catch (error) {
        lastError = error
        connection?.close()
      }
    }
    await sleep(300)
  }
  throw new VerificationError(`等待 Tauri 主界面 CDP 目标超时${lastError ? `：${lastError.message}` : ''}`)
}

function invokeInPage(connection, command, args = {}) {
  return evaluate(
    connection,
    `window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)}, ${JSON.stringify(args)})`,
  )
}

async function verifyInsideLease(startedAt) {
  const cdpPort = readPort('EUCLI_INST_PORT_CDP')
  const leaseId = requireEnv('EUCLI_INST_LEASE_ID')
  const instance = requireEnv('EUCLI_INST_INSTANCE')
  const dataDir = path.resolve(requireEnv('EUCLI_INST_DATA_DIR'))
  const tempDir = path.resolve(requireEnv('EUCLI_INST_TEMP_DIR'))
  const evidenceDir = String(process.env.EUCLI_INST_EVIDENCE_DIR || '').trim()
  const resultFile = String(process.env[RESULT_ENV] || '').trim()
  const repoRoot = assertRepoRoot(path.dirname(SCRIPT_PATH))

  const expectedDataDir = path.join(dataDir, 'data')
  const expectedConfigDir = path.join(dataDir, 'config')
  const expectedWebviewDir = path.join(dataDir, 'webview2')
  const localAppDataDir = path.join(tempDir, 'host-env', 'localappdata')
  const launchInfoPath = path.join(tempDir, LAUNCH_INFO_FILE)

  if (resultFile) {
    writeRunResult(resultFile, {
      phase: 'started',
      leaseId,
      instance,
      cdpPort,
      dataDir,
      tempDir,
      startedAt: new Date().toISOString(),
    })
  }

  const report = {
    leaseId,
    instance,
    cdpPort,
    dataDir,
    tempDir,
    localAppDataDir,
    startedAt: new Date().toISOString(),
    steps: [],
    consoleErrors: [],
    consoleWarnings: [],
    pageErrors: [],
    processTree: [],
    globalVisibleWindows: [],
    treeVisibleWindows: [],
  }

  let launchInfo = null
  let connection = null
  let diagnostics = null
  try {
    await waitFor(() => isFile(launchInfoPath), { description: '桌面启动信息落盘' })
    launchInfo = JSON.parse(fs.readFileSync(launchInfoPath, 'utf8'))
    if (!launchInfo.control?.url || !launchInfo.control?.token) {
      throw new VerificationError(`启动信息缺少控制端点：${JSON.stringify(launchInfo)}`)
    }
    if (!samePath(launchInfo.binary, path.join(tempDir, 'app', 'quick-bar.exe'))) {
      throw new VerificationError(`桌面副本路径不符合预期：${launchInfo.binary}`)
    }
    report.launchInfo = launchInfo
    pass('desktop launched', `pid=${launchInfo.pid} cdp=${cdpPort}`)
    report.steps.push({ step: 'launch', status: 'pass' })

    const displayModeConfig = JSON.parse(fs.readFileSync(path.join(expectedConfigDir, DISPLAY_MODE_FILE), 'utf8'))
    const shortcutConfig = JSON.parse(fs.readFileSync(path.join(expectedConfigDir, SHORTCUT_FILE), 'utf8'))
    if (displayModeConfig.mode !== 'shortcut') {
      throw new VerificationError(`隔离显示时机配置不符合预期：${JSON.stringify(displayModeConfig)}`)
    }
    if (shortcutConfig.shortcut !== ISOLATED_SHORTCUT) {
      throw new VerificationError(`隔离快捷键配置不符合预期：${JSON.stringify(shortcutConfig)}`)
    }
    pass('isolated config prepared', `configDir=${expectedConfigDir}`)

    const wrongToken = await postControl(launchInfo.control.url, 'wrong-token', {
      action: 'describeCapabilities',
    })
    if (wrongToken.status !== 401 || wrongToken.json?.ok !== false) {
      throw new VerificationError(`错误 token 未被拒绝：${JSON.stringify(wrongToken)}`)
    }
    pass('control auth rejected', 'wrong token -> 401')
    report.steps.push({ step: 'control-auth', status: 'pass' })

    const capabilities = await postControl(launchInfo.control.url, launchInfo.control.token, {
      action: 'describeCapabilities',
    })
    if (
      capabilities.status !== 200
      || capabilities.json?.ok !== true
      || capabilities.json?.appId !== 'quick-bar'
      || capabilities.json?.serverId !== 'fw-control'
      || capabilities.json?.protocolVersion !== 1
      || !Array.isArray(capabilities.json?.capabilities)
    ) {
      throw new VerificationError(`describeCapabilities 响应不符合协议：${JSON.stringify(capabilities)}`)
    }
    const shortcuts = await postControl(launchInfo.control.url, launchInfo.control.token, {
      action: 'describeHostShortcuts',
    })
    const shortcutIds = Array.isArray(shortcuts.json?.hostShortcuts)
      ? shortcuts.json.hostShortcuts.map(item => String(item?.id || ''))
      : []
    if (
      shortcuts.status !== 200
      || shortcuts.json?.ok !== true
      || !shortcutIds.includes('open-settings')
      || !shortcutIds.includes('show-health')
    ) {
      throw new VerificationError(`describeHostShortcuts 响应不符合协议：${JSON.stringify(shortcuts)}`)
    }
    pass('control protocol', 'describeCapabilities + describeHostShortcuts ready')
    report.steps.push({ step: 'control-protocol', status: 'pass' })

    const processes = listProcesses()
    const tree = processTree(Number(launchInfo.pid), { processes })
    if (tree.length === 0) throw new VerificationError(`未找到桌面进程树：pid=${launchInfo.pid}`)
    const rootEntry = tree.find(entry => entry.pid === Number(launchInfo.pid))
    if (!rootEntry) throw new VerificationError('桌面根进程不在进程树中')
    if (!samePath(rootEntry.executablePath, launchInfo.binary)) {
      throw new VerificationError(
        `桌面进程不是租约目录中的副本：${rootEntry.executablePath} != ${launchInfo.binary}`,
      )
    }
    for (const entry of tree) {
      if (entry.executablePath && isWithin(repoRoot, entry.executablePath)) {
        throw new VerificationError(`桌面进程树来自源码仓路径：${entry.executablePath}`)
      }
      const isWebview = entry.name.toLowerCase() === 'msedgewebview2.exe'
      if (!isWebview && entry.executablePath && !isWithin(tempDir, entry.executablePath)) {
        throw new VerificationError(`桌面应用进程不是来自租约目录：${entry.executablePath}`)
      }
    }
    const webviews = tree.filter(entry => entry.name.toLowerCase() === 'msedgewebview2.exe')
    if (webviews.length === 0) throw new VerificationError('桌面进程树中没有 WebView2 进程')
    const webviewUserDataDirs = webviews.map(entry => extractUserDataDir(entry.commandLine)).filter(Boolean)
    if (webviewUserDataDirs.length === 0) {
      throw new VerificationError('WebView2 进程未携带 --user-data-dir')
    }
    for (const dir of webviewUserDataDirs) {
      if (!isWithin(expectedWebviewDir, dir)) {
        throw new VerificationError(`WebView2 数据目录不在租约内：${dir}`)
      }
    }
    if (launchInfo.poisonWebviewDir && fs.existsSync(launchInfo.poisonWebviewDir)) {
      throw new VerificationError(`继承的 WEBVIEW2_USER_DATA_FOLDER 未被清除：${launchInfo.poisonWebviewDir}`)
    }
    pass(
      'process tree isolated',
      `processes=${tree.length} webview2=${webviews.length} userDataDir=${expectedWebviewDir}`,
    )
    report.processTree = tree
    report.steps.push({ step: 'process-tree', status: 'pass' })

    const windowSamples = []
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const currentProcesses = listProcesses()
      const currentTree = processTree(Number(launchInfo.pid), { processes: currentProcesses })
      const visible = visibleAppWindowsForPids(currentTree.map(entry => entry.pid))
      windowSamples.push(visible)
      if (visible.length > 0) break
      await sleep(250)
    }
    const visibleWindows = windowSamples.flat()
    if (visibleWindows.length > 0) {
      throw new VerificationError(`桌面进程树存在可见应用窗口：${JSON.stringify(visibleWindows)}`)
    }
    report.globalVisibleWindows = listVisibleTopLevelWindows()
    report.treeVisibleWindows = visibleWindows
    pass('silent windows', `treeVisible=0 globalVisible=${report.globalVisibleWindows.length}`)
    report.steps.push({ step: 'silent-windows', status: 'pass' })

    const attached = await findMainConnection(cdpPort)
    connection = attached.connection
    diagnostics = collectDiagnostics(connection)
    await reloadPage(connection, { timeoutMs: 60_000 })
    await waitForExpression(
      connection,
      `document.readyState === 'complete'
        && typeof window.__TAURI_INTERNALS__ === 'object'
        && !!document.querySelector('.quickbar-app')
        && (document.body.innerText || '').includes('当前目标')`,
      { timeoutMs: 60_000, description: 'WebView2 主界面就绪' },
    )
    const title = await evaluate(connection, 'document.title')
    pass('webview2 cdp mount', `title=${JSON.stringify(title)} target=${attached.target.url}`)
    report.steps.push({ step: 'cdp-mount', status: 'pass' })

    const dataStatus = await invokeInPage(connection, 'data_dir_status')
    if (!dataStatus?.dataDir || !samePath(dataStatus.dataDir, expectedDataDir)) {
      throw new VerificationError(`data_dir_status 未落在隔离目录：${JSON.stringify(dataStatus)}`)
    }
    const health = await invokeInPage(connection, 'quick_bar_backend_request', {
      method: 'quickBar.health',
      params: {},
    })
    if (!health?.ok || !samePath(health.dataDir, expectedDataDir)) {
      throw new VerificationError(`quickBar.health 未落在隔离目录：${JSON.stringify(health)}`)
    }
    if (!fs.existsSync(path.join(expectedDataDir, '_meta.json'))) {
      throw new VerificationError(`隔离数据目录缺少 _meta.json：${expectedDataDir}`)
    }
    if (!fs.existsSync(expectedWebviewDir) || fs.readdirSync(expectedWebviewDir).length === 0) {
      throw new VerificationError(`隔离 WebView2 目录未落盘：${expectedWebviewDir}`)
    }
    pass('data isolation', `dataDir=${expectedDataDir}`)
    report.steps.push({ step: 'data-isolation', status: 'pass' })

    const displayStatus = await invokeInPage(connection, 'quick_bar_display_mode_status')
    if (displayStatus?.mode !== 'shortcut') {
      throw new VerificationError(`显示时机未从隔离配置读取：${JSON.stringify(displayStatus)}`)
    }
    const shortcutStatus = await invokeInPage(connection, 'quick_bar_shortcut_status')
    if (!shortcutStatus?.enabled || !isIsolatedShortcut(shortcutStatus.shortcut, ['control', 'alt', 'shift', 'f12'])) {
      throw new VerificationError(`隔离快捷键未启用：${JSON.stringify(shortcutStatus)}`)
    }
    const updated = await invokeInPage(connection, 'set_quick_bar_display_mode', { mode: 'automatic' })
    if (updated?.mode !== 'automatic') {
      throw new VerificationError(`设置显示时机未生效：${JSON.stringify(updated)}`)
    }
    const persisted = JSON.parse(fs.readFileSync(path.join(expectedConfigDir, DISPLAY_MODE_FILE), 'utf8'))
    if (persisted.mode !== 'automatic') {
      throw new VerificationError(`显示时机未写入隔离配置：${JSON.stringify(persisted)}`)
    }
    pass('isolated config roundtrip', 'display mode write -> <dataDir>/config')
    report.steps.push({ step: 'config-isolation', status: 'pass' })

    const singleInstanceState = findSingleInstanceState(localAppDataDir)
    if (!singleInstanceState) {
      throw new VerificationError(`单实例状态未落在租约 LOCALAPPDATA：${localAppDataDir}`)
    }
    pass('single-instance isolated', `state=${singleInstanceState}`)
    report.steps.push({ step: 'single-instance-isolation', status: 'pass' })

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

    const closeResponse = await postControl(launchInfo.control.url, launchInfo.control.token, {
      action: 'close',
    })
    if (closeResponse.status !== 200 || closeResponse.json?.ok !== true) {
      throw new VerificationError(`优雅关闭请求失败：${JSON.stringify(closeResponse)}`)
    }
    pass('graceful close requested', 'POST /control close -> 200 ok')

    await waitFor(() => !isProcessAlive(Number(launchInfo.pid)), {
      timeoutMs: 20_000,
      description: '桌面进程退出',
    })
    if (!(await waitForPortClosed(cdpPort, { timeoutMs: 20_000 }))) {
      throw new VerificationError(`桌面进程退出后 CDP 端口仍在监听：${cdpPort}`)
    }
    await waitFor(() => !fs.existsSync(singleInstanceState), {
      timeoutMs: 15_000,
      description: '单实例状态随优雅关停清除',
    })
    pass('graceful shutdown', `pid=${launchInfo.pid} cdpPort=${cdpPort} closed state removed`)
    report.steps.push({ step: 'graceful-close', status: 'pass' })

    report.finishedAt = new Date().toISOString()
    report.durationMs = Date.now() - startedAt
    const evidencePath = writeEvidence(evidenceDir, 'desktop-silent-report.json', report)
    if (evidencePath) pass('evidence written', evidencePath)

    if (resultFile) {
      writeRunResult(resultFile, {
        phase: 'finished',
        ok: true,
        leaseId,
        instance,
        cdpPort,
        dataDir,
        tempDir,
        pid: launchInfo.pid,
        durationMs: report.durationMs,
        consoleErrors: 0,
        pageErrors: 0,
        visibleWindows: 0,
      })
    }
    console.log(`ALL PASS | verify-desktop-silent | 内层耗时 ${formatDuration(startedAt)}`)
  } catch (error) {
    report.finishedAt = new Date().toISOString()
    report.error = String(error?.message || error)
    if (diagnostics) {
      report.consoleErrors = diagnostics.consoleErrors.slice()
      report.consoleWarnings = diagnostics.consoleWarnings.slice()
      report.pageErrors = diagnostics.pageErrors.slice()
    }
    writeEvidence(evidenceDir, 'desktop-silent-report.json', report)
    if (resultFile) {
      writeRunResult(resultFile, {
        phase: 'finished',
        ok: false,
        leaseId,
        instance,
        cdpPort,
        dataDir,
        tempDir,
        error: report.error,
        durationMs: Date.now() - startedAt,
      })
    }
    throw error
  } finally {
    diagnostics?.dispose()
    connection?.close()
  }
}

async function runOuter() {
  const startedAt = Date.now()
  const root = assertRepoRoot(path.dirname(SCRIPT_PATH))
  assertNodeModules(root)
  const binaries = ensureDesktopBinary(root)
  console.log(`[verify-desktop-silent] 桌面二进制：${binaries.binaryPath}`)
  const before = captureGitStatus(root)
  const resultFile = createRunResultFile('quick-bar-desktop-silent')
  try {
    console.log(`[verify-desktop-silent] 启动 eucli-inst 租约：${MANIFEST_PATH}`)
    const result = runEucliInst(
      [
        'run', '--repo', root, '--manifest', MANIFEST_PATH,
        '--ttl', '600',
        '--var', `app_binary=${binaries.binaryPath}`,
        '--', process.execPath, SCRIPT_PATH, MANAGED_FLAG,
      ],
      {
        cwd: root,
        env: { ...process.env, [RESULT_ENV]: resultFile },
        timeoutMs: 900_000,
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

    if (inner.pid && isProcessAlive(Number(inner.pid))) {
      throw new VerificationError(`桌面进程仍在运行：pid=${inner.pid}`)
    }
    if (!(await waitForPortClosed(inner.cdpPort, { timeoutMs: 15_000 }))) {
      throw new VerificationError(`租约回收后 CDP 端口仍在监听：${inner.cdpPort}`)
    }
    pass('lease cdp port closed', `port=${inner.cdpPort}`)

    const ledger = assertLeaseReleased(inner.leaseId)
    pass('lease released', `leaseId=${inner.leaseId} otherActiveLeases=${ledger.remaining}`)

    const leftovers = processesMentioning(inner.tempDir)
    if (leftovers.length > 0) {
      throw new VerificationError(`租约目录仍被进程占用/引用：${JSON.stringify(leftovers)}`)
    }
    pass('process tree reclaimed', 'no process references lease temp')

    const after = captureGitStatus(root)
    assertGitStatusUnchanged(before, after, '真实静默桌面运行')
    pass('source tree untouched', 'git status identical')

    console.log(`ALL PASS | verify-desktop-silent | 总耗时 ${formatDuration(startedAt)}`)
  } finally {
    removeRunResult(resultFile)
  }
}

async function main() {
  const managed = process.argv.includes(MANAGED_FLAG)
  const startedAt = Date.now()
  if (managed) {
    await verifyInsideLease(startedAt)
    return
  }
  await runOuter()
}

main().catch(error => {
  fail('verify-desktop-silent', error)
  process.exitCode = 1
})
