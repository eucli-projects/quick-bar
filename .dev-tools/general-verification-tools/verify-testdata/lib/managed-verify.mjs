// 租约内验证主体：等待静默桌面就绪，核验进程/窗口隔离与 WebView2 CDP 挂载，
// 按 showcase / faults 模式执行专项核验，最后优雅关停并落盘证据。
// 纯 Node ESM，零第三方依赖。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  bodyText,
  clickByText,
  collectDiagnostics,
  reloadPage,
  sleep,
  waitForExpression,
} from '../../lib/cdp.mjs'
import {
  extractUserDataDir,
  findMainConnection,
  findSingleInstanceState,
  invokeInPage,
  isWithin,
  postControl,
  samePath,
  waitFor,
  waitForFileJson,
} from '../../lib/desktop-session.mjs'
import {
  isProcessAlive,
  listProcesses,
  listVisibleTopLevelWindows,
  processTree,
  visibleAppWindowsForPids,
  waitForPortClosed,
} from '../../lib/process-probe.mjs'
import {
  VerificationError,
  assertRepoRoot,
  formatDuration,
  pass,
  writeEvidence,
  writeRunResult,
} from '../../lib/runtime.mjs'
import { readLeaseContext } from './lease-context.mjs'
import { verifyShowcase } from './showcase-checks.mjs'
import { verifyFaults } from './fault-checks.mjs'

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url))
const LAUNCH_INFO_FILE = 'launch-info.json'

function assertProcessTreeIsolated({ launchInfo, repoRoot, webviewDir }) {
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
    if (!isWebview && entry.executablePath && !isWithin(launchInfo.tempDir, entry.executablePath)) {
      throw new VerificationError(`桌面应用进程不是来自租约目录：${entry.executablePath}`)
    }
  }
  const webviews = tree.filter(entry => entry.name.toLowerCase() === 'msedgewebview2.exe')
  if (webviews.length === 0) throw new VerificationError('桌面进程树中没有 WebView2 进程')
  const userDataDirs = webviews.map(entry => extractUserDataDir(entry.commandLine)).filter(Boolean)
  if (userDataDirs.length === 0) throw new VerificationError('WebView2 进程未携带 --user-data-dir')
  for (const dir of userDataDirs) {
    if (!isWithin(webviewDir, dir)) {
      throw new VerificationError(`WebView2 数据目录不在租约内：${dir}`)
    }
  }
  if (launchInfo.poisonWebviewDir && fs.existsSync(launchInfo.poisonWebviewDir)) {
    throw new VerificationError(`继承的 WEBVIEW2_USER_DATA_FOLDER 未被清除：${launchInfo.poisonWebviewDir}`)
  }
  return { tree, webviews }
}

async function assertSilentWindows(pid) {
  const samples = []
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const currentProcesses = listProcesses()
    const currentTree = processTree(Number(pid), { processes: currentProcesses })
    const visible = visibleAppWindowsForPids(currentTree.map(entry => entry.pid))
    samples.push(visible)
    if (visible.length > 0) break
    await sleep(250)
  }
  const visibleWindows = samples.flat()
  if (visibleWindows.length > 0) {
    throw new VerificationError(`桌面进程树存在可见应用窗口：${JSON.stringify(visibleWindows)}`)
  }
  return {
    globalVisibleWindows: listVisibleTopLevelWindows(),
    treeVisibleWindows: visibleWindows,
  }
}

function finishResultFile(context, payload) {
  if (context.resultFile) writeRunResult(context.resultFile, payload)
}

/** 在本次租约内执行完整验证。 */
export async function verifyInsideLease(startedAt) {
  const context = readLeaseContext()
  const repoRoot = assertRepoRoot(path.resolve(MODULE_DIR, '..', '..', '..', '..'))
  const expectedDataDir = path.join(context.dataDir, 'data')
  const expectedConfigDir = path.join(context.dataDir, 'config')
  const expectedWebviewDir = path.join(context.dataDir, 'webview2')
  const launchInfoPath = path.join(context.tempDir, LAUNCH_INFO_FILE)

  finishResultFile(context, {
    phase: 'started',
    mode: context.mode,
    leaseId: context.leaseId,
    instance: context.instance,
    cdpPort: context.cdpPort,
    dataDir: context.dataDir,
    tempDir: context.tempDir,
    seedDir: context.seedDir,
    startedAt: new Date().toISOString(),
  })

  const report = {
    mode: context.mode,
    leaseId: context.leaseId,
    instance: context.instance,
    cdpPort: context.cdpPort,
    dataDir: context.dataDir,
    tempDir: context.tempDir,
    seedDir: context.seedDir,
    startedAt: new Date().toISOString(),
    steps: [],
    checks: [],
    consoleErrors: [],
    consoleWarnings: [],
    pageErrors: [],
    windowEvidence: null,
  }
  const checks = []
  let launchInfo = null
  let connection = null
  let diagnostics = null

  try {
    launchInfo = await waitForFileJson(launchInfoPath)
    if (!launchInfo.control?.url || !launchInfo.control?.token) {
      throw new VerificationError(`启动信息缺少控制端点：${JSON.stringify(launchInfo)}`)
    }
    if (!samePath(launchInfo.binary, path.join(context.tempDir, 'app', 'quick-bar.exe'))) {
      throw new VerificationError(`桌面副本路径不符合预期：${launchInfo.binary}`)
    }
    if (!samePath(launchInfo.dataDir, context.dataDir)) {
      throw new VerificationError(`桌面数据目录与租约不一致：${launchInfo.dataDir}`)
    }
    if (!samePath(launchInfo.seedDir, context.seedDir)) {
      throw new VerificationError(`桌面种子目录与验证请求不一致：${launchInfo.seedDir}`)
    }
    if (!Array.isArray(launchInfo.seeded) || !launchInfo.seeded.includes('data') || !launchInfo.seeded.includes('config')) {
      throw new VerificationError(`测试数据种子未完整合并：${JSON.stringify(launchInfo.seeded)}`)
    }
    report.launchInfo = launchInfo
    checks.push({ name: '租约内静默桌面就绪', ok: true, detail: `pid=${launchInfo.pid}` })
    pass('desktop launched', `mode=${context.mode} pid=${launchInfo.pid} cdp=${context.cdpPort}`)

    const shortcutConfig = JSON.parse(fs.readFileSync(path.join(expectedConfigDir, 'quick-bar-shortcut.json'), 'utf8'))
    if (!shortcutConfig.shortcut) {
      throw new VerificationError(`隔离快捷键配置缺失：${JSON.stringify(shortcutConfig)}`)
    }
    checks.push({ name: '隔离快捷键配置已写入租约 config', ok: true, detail: shortcutConfig.shortcut })
    pass('isolated config prepared', `configDir=${expectedConfigDir}`)

    const processInfo = assertProcessTreeIsolated({
      launchInfo,
      repoRoot,
      webviewDir: expectedWebviewDir,
    })
    report.processTree = processInfo.tree
    checks.push({ name: '进程树来自租约目录', ok: true, detail: `webview2=${processInfo.webviews.length}` })
    pass(
      'process tree isolated',
      `processes=${processInfo.tree.length} webview2=${processInfo.webviews.length} userDataDir=${expectedWebviewDir}`,
    )

    await waitFor(() => Boolean(findSingleInstanceState(launchInfo.localAppDataDir)), {
      timeoutMs: 15_000,
      description: '单实例状态落在租约 LOCALAPPDATA',
    })
    const singleInstanceState = findSingleInstanceState(launchInfo.localAppDataDir)
    checks.push({ name: '单实例状态落在租约 LOCALAPPDATA', ok: true })
    pass('single-instance isolated', singleInstanceState)

    const windowEvidenceBefore = await assertSilentWindows(launchInfo.pid)
    checks.push({ name: '桌面进程树零可见窗口', ok: true })
    pass(
      'silent windows',
      `treeVisible=0 globalVisible=${windowEvidenceBefore.globalVisibleWindows.length}`,
    )

    const attached = await findMainConnection(context.cdpPort)
    connection = attached.connection
    diagnostics = collectDiagnostics(connection)
    // 主窗口以 --fw-action hide 静默启动；通知渲染器目标处于前台，
    // 避免隐藏窗口被后台节流拖延 React 状态更新与挂载副作用。
    await connection.send('Page.bringToFront')
    await reloadPage(connection, { timeoutMs: 60_000 })
    await waitForExpression(
      connection,
      `document.readyState === 'complete'
        && typeof window.__TAURI_INTERNALS__ === 'object'
        && !!document.querySelector('.quickbar-app')
        && !!document.querySelector('.quickbar-topbar')
        && (document.body.innerText || '').includes('当前目标')`,
      { timeoutMs: 60_000, description: 'WebView2 主界面就绪' },
    )
    const attachedTarget = attached.target
    pass('webview2 cdp mount', `target=${attachedTarget.url}`)
    checks.push({ name: 'WebView2 CDP 挂载真实 Tauri 主界面', ok: true })

    await clickByText(connection, '[role="tab"]', '后台')
    const backendPhase = await waitForExpression(
      connection,
      `(() => {
        const text = document.body.innerText || ''
        if (text.includes('后台可用')) return 'ready'
        if (text.includes('需要处理')) return 'failed'
        return ''
      })()`,
      { timeoutMs: 60_000, description: '后台连接就绪' },
    )
    if (backendPhase !== 'ready') {
      const text = await bodyText(connection)
      throw new VerificationError(`后台连接未就绪：${text.slice(0, 800)}`)
    }
    checks.push({ name: '后台连接就绪', ok: true })
    pass('backend connected', '后台可用')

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
    checks.push({ name: '隔离数据目录与 WebView2 落盘', ok: true, detail: expectedDataDir })
    pass('data isolation', `dataDir=${expectedDataDir}`)

    const modeSummary = context.mode === 'showcase'
      ? await verifyShowcase({ connection, context, checks, pass })
      : await verifyFaults({ connection, context, checks, pass })
    report.modeSummary = modeSummary
    report.steps.push({ step: context.mode, status: 'pass' })

    const windowEvidenceAfter = await assertSilentWindows(launchInfo.pid)
    report.windowEvidence = {
      before: windowEvidenceBefore,
      after: windowEvidenceAfter,
    }
    checks.push({ name: '交互后仍保持零可见应用窗口', ok: true })
    pass('silent windows after checks', `treeVisible=0 globalVisible=${windowEvidenceAfter.globalVisibleWindows.length}`)

    report.consoleErrors = diagnostics.consoleErrors.slice()
    report.consoleWarnings = diagnostics.consoleWarnings.slice()
    report.pageErrors = diagnostics.pageErrors.slice()
    if (report.consoleErrors.length > 0) {
      throw new VerificationError(`存在 console.error：\n${report.consoleErrors.join('\n')}`)
    }
    if (report.pageErrors.length > 0) {
      throw new VerificationError(`存在未捕获 pageerror：\n${JSON.stringify(report.pageErrors, null, 2)}`)
    }
    checks.push({ name: 'console.error 与 pageerror 均为 0', ok: true })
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
    if (!(await waitForPortClosed(context.cdpPort, { timeoutMs: 20_000 }))) {
      throw new VerificationError(`桌面进程退出后 CDP 端口仍在监听：${context.cdpPort}`)
    }
    await waitFor(() => !fs.existsSync(singleInstanceState), {
      timeoutMs: 15_000,
      description: '单实例状态随优雅关停清除',
    })
    checks.push({ name: '优雅关停后进程退净且端口关闭', ok: true })
    pass(
      'graceful shutdown',
      `pid=${launchInfo.pid} cdpPort=${context.cdpPort} closed single-instance state removed`,
    )

    report.checks = checks
    report.finishedAt = new Date().toISOString()
    report.durationMs = Date.now() - startedAt
    const evidencePath = writeEvidence(context.evidenceDir, 'testdata-report.json', report)
    if (evidencePath) pass('evidence written', evidencePath)
    report.evidencePath = evidencePath || null

    finishResultFile(context, {
      phase: 'finished',
      ok: true,
      mode: context.mode,
      leaseId: context.leaseId,
      instance: context.instance,
      cdpPort: context.cdpPort,
      dataDir: context.dataDir,
      tempDir: context.tempDir,
      pid: launchInfo.pid,
      durationMs: report.durationMs,
      consoleErrors: 0,
      pageErrors: 0,
      visibleWindows: 0,
      checks: checks.length,
      modeSummary,
      evidencePath: report.evidencePath,
    })
    console.log(`ALL PASS | verify-testdata(${context.mode}) | 内层耗时 ${formatDuration(startedAt)}`)
  } catch (error) {
    report.checks = checks
    report.finishedAt = new Date().toISOString()
    report.error = String(error?.message || error)
    if (diagnostics) {
      report.consoleErrors = diagnostics.consoleErrors.slice()
      report.consoleWarnings = diagnostics.consoleWarnings.slice()
      report.pageErrors = diagnostics.pageErrors.slice()
    }
    writeEvidence(context.evidenceDir, 'testdata-report.json', report)
    finishResultFile(context, {
      phase: 'finished',
      ok: false,
      mode: context.mode,
      leaseId: context.leaseId,
      instance: context.instance,
      cdpPort: context.cdpPort,
      dataDir: context.dataDir,
      tempDir: context.tempDir,
      error: report.error,
      durationMs: Date.now() - startedAt,
    })
    throw error
  } finally {
    diagnostics?.dispose()
    connection?.close()
  }
}
