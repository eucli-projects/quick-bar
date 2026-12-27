#!/usr/bin/env node
/**
 * verify-desktop-silent：基于仓内 `localinst` 自隔离会话的真实静默桌面档验证原子。
 *
 * 流程：
 *   1. 复用已装配桌面包或按需构建前端产物与 release `quick-bar.exe`；
 *   2. 在临时自隔离会话内拉起 `scripts/launch-desktop-silent.mjs`，通过一等参数
 *      `--instance`、`--data-dir`、`--cdp-port`、`--fw-launched --fw-action hide` 静默启动副本；
 *   3. 核验进程树来自隔离目录、WebView2 指向 `<dataDir>/webview2`、Win32 可见应用窗口数为 0；
 *   4. 核验真实 `control_server` 鉴权与协议响应；
 *   5. 经 WebView2 CDP 挂载真实 Tauri 主界面，核验隔离数据目录、配置目录与 `<dataDir>/single-instance.json`；
 *   6. 通过 `POST /control {"action":"close"}` 优雅关停，核验 0 console.error / 0 pageerror、
 *      进程退净、端口关闭、哨兵主目录全空与源码工作区不变。
 *
 * 纯 Node ESM，零第三方依赖。
 */
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  createSession,
  processesMentioning,
  reserveLoopbackPort,
  waitForCondition,
} from '../../common/node-cdp/index.mjs'
import {
  collectDiagnostics,
  evaluate,
  reloadPage,
  sleep,
  waitForExpression,
} from '../../common/node-desktop/cdp.mjs'
import { ensureDesktopBinary } from '../../common/node-desktop/desktop-binary.mjs'
import {
  extractUserDataDir,
  findMainConnection,
  findSingleInstanceState,
  invokeInPage,
  isIsolatedShortcut,
  isWithin,
  postControl,
  samePath,
  waitFor,
} from '../../common/node-desktop/desktop-session.mjs'
import {
  isProcessAlive,
  listProcesses,
  listVisibleTopLevelWindows,
  processTree,
  visibleAppWindowsForPids,
  waitForPortClosed,
} from '../../common/node-desktop/process-probe.mjs'
import {
  VerificationError,
  assertNodeModules,
  assertRepoRoot,
  fail,
  formatDuration,
  pass,
} from '../../common/node-desktop/runtime.mjs'

const SCRIPT_PATH = fileURLToPath(import.meta.url)
export const LAUNCH_INFO_FILE = 'launch-info.json'
export const DISPLAY_MODE_FILE = 'quick-bar-display-mode.json'
export const SHORTCUT_FILE = 'quick-bar-shortcut.json'
export const ISOLATED_SHORTCUT = 'Control+Alt+Shift+F12'

async function run() {
  const startedAt = Date.now()
  const root = assertRepoRoot(path.dirname(SCRIPT_PATH))
  assertNodeModules(root)
  const binaries = ensureDesktopBinary(root)
  console.log(`[verify-desktop-silent] 桌面二进制：${binaries.binaryPath}`)

  const launcherScript = path.join(root, 'scripts', 'launch-desktop-silent.mjs')
  const session = createSession('quick-bar-desktop-silent', { repoRoot: root })
  const cdpPort = session.trackPort(await reserveLoopbackPort())
  const instance = `desktop-silent-${process.pid}`

  const expectedDataDir = path.join(session.dataDir, 'data')
  const expectedConfigDir = path.join(session.dataDir, 'config')
  const expectedWebviewDir = path.join(session.dataDir, 'webview2')
  const launchInfoPath = path.join(session.tempDir, LAUNCH_INFO_FILE)

  const report = {
    sessionId: session.id,
    instance,
    cdpPort,
    dataDir: session.dataDir,
    tempDir: session.tempDir,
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
  let keepOnFailure = false

  try {
    console.log(`[verify-desktop-silent] 启动隔离桌面会话：instance=${instance} cdp=${cdpPort}`)
    const launcherProc = session.spawn(
      'desktop-launcher',
      process.execPath,
      [
        launcherScript,
        '--binary',
        binaries.binaryPath,
        '--instance',
        instance,
        '--data-dir',
        session.dataDir,
        '--temp-dir',
        session.tempDir,
        '--cdp-port',
        String(cdpPort),
        '--disable-selection-hook',
      ],
      {
        cwd: root,
        env: session.isolatedEnv({}, { preserveUserProfile: true }),
      },
    )

    launchInfo = await waitForCondition(
      `launch-info.json (${launchInfoPath})`,
      () => {
        if (launcherProc.exited()) {
          throw new VerificationError(
            `静默启动器提前退出（code=${launcherProc.exitInfo()?.code}）：\n${launcherProc.stderr() || launcherProc.stdout()}`,
          )
        }
        if (!fs.existsSync(launchInfoPath)) return null
        try {
          return JSON.parse(fs.readFileSync(launchInfoPath, 'utf8'))
        } catch {
          return null
        }
      },
      { timeoutMs: 30_000, intervalMs: 100 },
    )
    if (!launchInfo.control?.url || !launchInfo.control?.token) {
      throw new VerificationError(`启动信息缺少控制端点：${JSON.stringify(launchInfo)}`)
    }
    if (!samePath(launchInfo.binary, path.join(session.tempDir, 'app', 'quick-bar.exe'))) {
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
      action: 'describeHostShortcuts',
    })
    if (wrongToken.status !== 401 || wrongToken.json?.ok !== false) {
      throw new VerificationError(`错误 token 未被拒绝：${JSON.stringify(wrongToken)}`)
    }
    pass('control auth rejected', 'wrong token -> 401')
    report.steps.push({ step: 'control-auth', status: 'pass' })

    const retiredCapabilities = await postControl(launchInfo.control.url, launchInfo.control.token, {
      action: 'describeCapabilities',
    })
    if (retiredCapabilities.status !== 400 || retiredCapabilities.json?.ok !== false) {
      throw new VerificationError(`旧 describeCapabilities 必须已退役并拒绝：${JSON.stringify(retiredCapabilities)}`)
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
    pass('control protocol', 'describeCapabilities retired (400) + describeHostShortcuts ready')
    report.steps.push({ step: 'control-protocol', status: 'pass' })

    const processes = listProcesses()
    const tree = processTree(Number(launchInfo.pid), { processes })
    if (tree.length === 0) throw new VerificationError(`未找到桌面进程树：pid=${launchInfo.pid}`)
    const rootEntry = tree.find(entry => entry.pid === Number(launchInfo.pid))
    if (!rootEntry) throw new VerificationError('桌面根进程不在进程树中')
    if (!samePath(rootEntry.executablePath, launchInfo.binary)) {
      throw new VerificationError(
        `桌面进程不是隔离目录中的副本：${rootEntry.executablePath} != ${launchInfo.binary}`,
      )
    }
    for (const entry of tree) {
      if (entry.executablePath && isWithin(root, entry.executablePath)) {
        throw new VerificationError(`桌面进程树来自源码仓路径：${entry.executablePath}`)
      }
      const isWebview = entry.name.toLowerCase() === 'msedgewebview2.exe'
      if (!isWebview && entry.executablePath && !isWithin(session.tempDir, entry.executablePath)) {
        throw new VerificationError(`桌面应用进程不是来自隔离目录：${entry.executablePath}`)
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
        throw new VerificationError(`WebView2 数据目录不在隔离目录内：${dir}`)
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

    await waitFor(() => Boolean(findSingleInstanceState(session.dataDir)), {
      timeoutMs: 15_000,
      description: '单实例状态落在隔离实例根目录',
    })
    const singleInstanceState = findSingleInstanceState(session.dataDir)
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

    diagnostics.dispose()
    diagnostics = null
    connection.close()
    connection = null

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

    await session.stopAll()
    await session.assertTrackedPortsClosed()

    await waitForCondition(
      '隔离会话残留进程清零',
      () => processesMentioning(session.rootDir).length === 0,
      { timeoutMs: 15_000, intervalMs: 250 },
    )
    pass('process tree reclaimed', 'no process references session root')

    session.assertSentinelClean('verify-desktop-silent')
    pass('sentinel clean', 'HOME/XDG/APPDATA/LOCALAPPDATA empty')

    session.assertWorkspaceClean('verify-desktop-silent')
    pass('source tree untouched', 'git status identical')

    report.finishedAt = new Date().toISOString()
    report.durationMs = Date.now() - startedAt
    session.writeEvidenceJson('desktop-silent-report.json', report)
    console.log(`ALL PASS | verify-desktop-silent | 总耗时 ${formatDuration(startedAt)}`)
  } catch (error) {
    keepOnFailure = true
    report.finishedAt = new Date().toISOString()
    report.error = String(error?.message || error)
    if (diagnostics) {
      report.consoleErrors = diagnostics.consoleErrors.slice()
      report.consoleWarnings = diagnostics.consoleWarnings.slice()
      report.pageErrors = diagnostics.pageErrors.slice()
    }
    session.writeEvidenceJson('desktop-silent-report.json', report)
    throw error
  } finally {
    diagnostics?.dispose()
    connection?.close()
    await session.close({ keepDir: keepOnFailure, verifyPorts: false })
  }
}

const isDirectRun =
  process.argv[1] !== undefined &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url

if (isDirectRun) {
  run().catch(error => {
    fail('verify-desktop-silent', error)
    process.exitCode = 1
  })
}
