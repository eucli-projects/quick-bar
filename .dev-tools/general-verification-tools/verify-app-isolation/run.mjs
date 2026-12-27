#!/usr/bin/env node
// verify-isolation：quick-bar 完整自隔离自检器（纯 Rust Tauri v2，零外部租约依赖）。
//
// 自动校验 5 项硬事实：
//   1. 同机双桌面实例并发隔离：双 quick-bar.exe 并发静默运行、dataDir/config/webview2/single-instance 互不串扰、
//      具名实例默认不抢占宿主机全局热键、零可见窗口；
//   2. 数据目录独占锁冲突拒绝：向运行中实例的 dataDir 以不同实例名再启第二份进程，
//      断言非零退出并报 QUICK_BAR_DATA_DIR_IN_USE，且首实例持续健康；
//   3. 参数覆盖优先级：验证 CLI > Env > launch.local.json > 默认值（dataDir / cdpPort / shortcut）；
//   4. 毒化环境变量自清理：父进程注入 WEBVIEW2_USER_DATA_FOLDER 不生效且绝不被创建；
//   5. 零越界与停机清零：停机后全部 CDP 端口关闭、残留进程为 0、哨兵用户主目录全空、源码工作区零改动。
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  assertSentinelClean,
  attachPageTarget,
  canonicalPath,
  createSentinelHome,
  createSession,
  evaluate,
  isWithin,
  listPageTargets,
  processTree,
  processesMentioning,
  reserveLoopbackPorts,
  samePath,
  visibleHostWindowsForPids,
  waitForCondition,
  waitForPortClosed,
} from '../../common/node-cdp/index.mjs'
import { ensureDesktopBinary, resolveDesktopBinaryPaths } from '../../common/node-desktop/desktop-binary.mjs'
import { isIsolatedShortcut, postControl } from '../../common/node-desktop/desktop-session.mjs'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..', '..')
const IS_WINDOWS = process.platform === 'win32'
const APP_EXE_NAME = 'quick-bar.exe'
const APP_DIR_CANDIDATES = [
  path.join('dist-app', 'quick-bar-windows', 'package'),
  path.join('dist-app', 'quick-bar-windows-dev', 'package'),
]
const APP_PAGE_URL_PREFIXES = ['http://tauri.localhost', 'https://tauri.localhost', 'http://127.0.0.1']

const HELP_TEXT = `完整隔离自检器（verify-app-isolation）

用法：
  node .dev-tools/general-verification-tools/verify-app-isolation/run.mjs [选项]

选项：
  --app-dir <dir>   复用指定 Windows 桌面装配目录（含 ${APP_EXE_NAME}）
  --skip-build      桌面二进制缺失时直接失败，不触发构建
  -h, --help        显示本帮助
`

export function parseArgs(argv) {
  const options = {
    appDir: '',
    skipBuild: false,
    help: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--app-dir') {
      const val = argv[i + 1]
      if (!val || val.startsWith('-')) throw new Error('参数 --app-dir 缺少取值')
      options.appDir = val
      i += 1
    } else if (arg === '--skip-build') {
      options.skipBuild = true
    } else if (arg === '-h' || arg === '--help') {
      options.help = true
    } else {
      throw new Error(`未知参数：${arg}`)
    }
  }
  return options
}

export function parseControlReady(stdoutText) {
  for (const rawLine of String(stdoutText || '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    try {
      const parsed = JSON.parse(line)
      if (
        parsed?.type === 'fw-app-control-ready' &&
        typeof parsed?.control?.url === 'string' &&
        typeof parsed?.control?.token === 'string'
      ) {
        return { url: parsed.control.url, token: parsed.control.token }
      }
    } catch {
      // Ignore non-JSON log lines.
    }
  }
  return null
}

function log(msg) {
  process.stdout.write(`[verify-isolation] ${msg}\n`)
}

function assert(cond, message) {
  if (!cond) throw new Error(message)
}

function hasAppPackage(dir) {
  return fs.existsSync(dir) && fs.statSync(dir).isDirectory() && fs.existsSync(path.join(dir, APP_EXE_NAME))
}

function resolveAppSource(options) {
  if (options.appDir) {
    const candidate = path.resolve(options.appDir)
    if (!hasAppPackage(candidate)) throw new Error(`--app-dir 未包含 ${APP_EXE_NAME}：${candidate}`)
    return { kind: 'dir', path: candidate }
  }
  for (const rel of APP_DIR_CANDIDATES) {
    const candidate = path.join(REPO_ROOT, rel)
    if (hasAppPackage(candidate)) return { kind: 'dir', path: candidate }
  }
  if (options.skipBuild) {
    const paths = resolveDesktopBinaryPaths(REPO_ROOT)
    if (fs.existsSync(paths.binaryPath)) return { kind: 'exe', path: paths.binaryPath }
    throw new Error(`--skip-build 但未找到桌面包或二进制：${APP_DIR_CANDIDATES.join('、')}`)
  }
  const built = ensureDesktopBinary(REPO_ROOT)
  return built.appDir ? { kind: 'dir', path: built.appDir } : { kind: 'exe', path: built.binaryPath }
}

function copyAppToDir(source, targetDir) {
  fs.mkdirSync(targetDir, { recursive: true })
  if (source.kind === 'dir') {
    fs.cpSync(source.path, targetDir, { recursive: true })
  } else {
    fs.copyFileSync(source.path, path.join(targetDir, APP_EXE_NAME))
    const siblingAssets = path.join(path.dirname(source.path), 'assets')
    if (fs.existsSync(siblingAssets) && fs.statSync(siblingAssets).isDirectory()) {
      fs.cpSync(siblingAssets, path.join(targetDir, 'assets'), { recursive: true })
    }
  }
  return path.join(targetDir, APP_EXE_NAME)
}

async function connectDesktopCdp(cdpPort, proc, label) {
  let lastProbeError = ''
  let target
  try {
    target = await waitForCondition(
      `${label} CDP 页面目标`,
      async () => {
        if (proc.exited()) {
          throw new Error(`${label} 提前退出（code=${proc.exitInfo()?.code}）：\n${proc.stderr() || proc.stdout()}`)
        }
        try {
          const targets = await listPageTargets(cdpPort, { timeoutMs: 2_000 })
          const matched = targets.find((t) => APP_PAGE_URL_PREFIXES.some((p) => String(t.url || '').startsWith(p)))
          if (!matched) {
            lastProbeError = `targets=${JSON.stringify(targets.map((t) => ({ type: t.type, url: t.url })))}`
            return null
          }
          return matched
        } catch (err) {
          lastProbeError = String(err?.message || err)
          return null
        }
      },
      { timeoutMs: 60_000, intervalMs: 250 },
    )
  } catch (err) {
    const treeSummary = IS_WINDOWS
      ? JSON.stringify(
          processTree(proc.pid).map((p) => ({ pid: p.pid, name: p.name, cmd: String(p.commandLine || '').slice(0, 180) })),
        )
      : 'n/a'
    throw new Error(
      `${err.message}\n[diag] port=${cdpPort} exited=${proc.exited()} lastProbe=${lastProbeError}\n[diag] tree=${treeSummary}\n[diag] stdout=${proc.stdout().trim()}\n[diag] stderr=${proc.stderr().trim()}`,
    )
  }

  const conn = await attachPageTarget(target)
  try {
    await conn.send('Page.bringToFront')
    await waitForCondition(
      `${label} Tauri 主界面就绪`,
      async () => {
        if (proc.exited()) {
          throw new Error(`${label} 在等待就绪时退出（code=${proc.exitInfo()?.code}）`)
        }
        try {
          const ready = await evaluate(
            conn,
            `document.readyState === 'complete'
              && typeof window.__TAURI_INTERNALS__ === 'object'
              && !!document.querySelector('.quickbar-app')
              && (document.body.innerText || '').includes('当前目标')`,
          )
          return ready === true
        } catch {
          return false
        }
      },
      { timeoutMs: 60_000, intervalMs: 200 },
    )
    return conn
  } catch (err) {
    conn.close()
    throw err
  }
}

async function invoke(conn, command, args = {}) {
  const result = await evaluate(
    conn,
    `(async () => {
      try {
        const value = await window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)}, ${JSON.stringify(args)})
        return { ok: true, value }
      } catch (error) {
        return { ok: false, error: String(error && error.message ? error.message : error) }
      }
    })()`,
  )
  if (!result || result.ok !== true) {
    throw new Error(`Tauri invoke(${command}) 失败：${result?.error || 'unknown error'}`)
  }
  return result.value
}

async function stopDesktopGracefully(proc, cdpPort, label) {
  const control = parseControlReady(proc.stdout())
  if (control) {
    try {
      await postControl(control.url, control.token, { action: 'close' })
      await proc.waitExit({ timeoutMs: 15_000 })
    } catch {
      await proc.stop()
    }
  } else {
    await proc.stop()
  }
  const closed = await waitForPortClosed(cdpPort, { timeoutMs: 15_000 })
  assert(closed, `${label} 退出后 CDP 端口仍在监听：${cdpPort}`)
}

async function verifyDesktopIsolation(session, appSource) {
  const appCopyA = path.join(session.tempDir, 'desktop-app-a')
  const appCopyB = path.join(session.tempDir, 'desktop-app-b')
  const appCopyConflict = path.join(session.tempDir, 'desktop-app-conflict')
  const appCopyPrec = path.join(session.tempDir, 'desktop-app-prec')

  const exeA = copyAppToDir(appSource, appCopyA)
  const exeB = copyAppToDir(appSource, appCopyB)
  const exeConflict = copyAppToDir(appSource, appCopyConflict)
  const exePrec = copyAppToDir(appSource, appCopyPrec)

  const dirA = canonicalPath(path.join(session.dataDir, 'desktop-alpha'))
  const dirB = canonicalPath(path.join(session.dataDir, 'desktop-beta'))
  const poisonA = path.join(session.tempDir, 'poison-webview-a')
  const poisonB = path.join(session.tempDir, 'poison-webview-b')
  const sentinelA = createSentinelHome(session.rootDir, 'sentinel-desktop-a')
  const sentinelB = createSentinelHome(session.rootDir, 'sentinel-desktop-b')
  const sentinelConflict = createSentinelHome(session.rootDir, 'sentinel-desktop-conflict')
  const sentinelPrec = createSentinelHome(session.rootDir, 'sentinel-desktop-prec')

  const [cdpA, cdpB, cdpLockConflict, cdpFile, cdpEnv, cdpCli] = await reserveLoopbackPorts(6)
  for (const port of [cdpA, cdpB, cdpLockConflict, cdpFile, cdpEnv, cdpCli]) session.trackPort(port)

  // 1. 同机双桌面实例并发隔离
  const procA = session.spawn(
    'desktop-alpha',
    exeA,
    [
      '--instance',
      'iso-alpha',
      '--data-dir',
      dirA,
      '--cdp-port',
      String(cdpA),
      '--disable-selection-hook',
      '--fw-launched',
      '--fw-action',
      'hide',
    ],
    {
      cwd: appCopyA,
      env: session.isolatedEnv(
        { WEBVIEW2_USER_DATA_FOLDER: poisonA },
        { sentinelOverride: sentinelA, preserveUserProfile: true },
      ),
    },
  )
  const procB = session.spawn(
    'desktop-beta',
    exeB,
    [
      '--instance',
      'iso-beta',
      '--data-dir',
      dirB,
      '--cdp-port',
      String(cdpB),
      '--disable-selection-hook',
      '--fw-launched',
      '--fw-action',
      'hide',
    ],
    {
      cwd: appCopyB,
      env: session.isolatedEnv(
        { WEBVIEW2_USER_DATA_FOLDER: poisonB },
        { sentinelOverride: sentinelB, preserveUserProfile: true },
      ),
    },
  )

  const [connA, connB] = await Promise.all([
    connectDesktopCdp(cdpA, procA, 'desktop-alpha'),
    connectDesktopCdp(cdpB, procB, 'desktop-beta'),
  ])

  try {
    const [statusA, statusB] = await Promise.all([
      invoke(connA, 'data_dir_status'),
      invoke(connB, 'data_dir_status'),
    ])
    assert(samePath(statusA.dataDir, path.join(dirA, 'data')), `desktop-alpha dataDir 不匹配：${statusA.dataDir}`)
    assert(samePath(statusB.dataDir, path.join(dirB, 'data')), `desktop-beta dataDir 不匹配：${statusB.dataDir}`)

    const [healthA, healthB] = await Promise.all([
      invoke(connA, 'quick_bar_backend_request', { method: 'quickBar.health', params: {} }),
      invoke(connB, 'quick_bar_backend_request', { method: 'quickBar.health', params: {} }),
    ])
    assert(healthA?.ok && samePath(healthA.dataDir, path.join(dirA, 'data')), `alpha health 异常：${JSON.stringify(healthA)}`)
    assert(healthB?.ok && samePath(healthB.dataDir, path.join(dirB, 'data')), `beta health 异常：${JSON.stringify(healthB)}`)

    // 具名隔离实例在未显式配置快捷键时不抢占宿主机全局热键且互不冲突
    const [shortcutA, shortcutB] = await Promise.all([
      invoke(connA, 'quick_bar_shortcut_status'),
      invoke(connB, 'quick_bar_shortcut_status'),
    ])
    assert(
      shortcutA?.enabled === false && !shortcutA?.error,
      `desktop-alpha 自动隔离快捷键状态异常：${JSON.stringify(shortcutA)}`,
    )
    assert(
      shortcutB?.enabled === false && !shortcutB?.error,
      `desktop-beta 自动隔离快捷键状态异常：${JSON.stringify(shortcutB)}`,
    )

    // 修改 alpha 配置不得串扰 beta
    const updatedA = await invoke(connA, 'set_quick_bar_display_mode', { mode: 'automatic' })
    assert(updatedA?.mode === 'automatic', `alpha 显示时机写入失败：${JSON.stringify(updatedA)}`)
    const modeB = await invoke(connB, 'quick_bar_display_mode_status')
    assert(modeB?.mode === 'shortcut', `beta 显示时机被 alpha 串扰：${JSON.stringify(modeB)}`)

    assert(fs.existsSync(path.join(dirA, 'webview2')), 'desktop-alpha 缺少隔离 webview2/')
    assert(fs.existsSync(path.join(dirB, 'webview2')), 'desktop-beta 缺少隔离 webview2/')
    assert(fs.existsSync(path.join(dirA, 'single-instance.json')), 'desktop-alpha 缺少隔离 single-instance.json')
    assert(fs.existsSync(path.join(dirB, 'single-instance.json')), 'desktop-beta 缺少隔离 single-instance.json')
    assert(fs.existsSync(path.join(dirA, '.quick-bar.lock')), 'desktop-alpha 缺少数据目录锁文件 .quick-bar.lock')
    assert(fs.existsSync(path.join(dirB, '.quick-bar.lock')), 'desktop-beta 缺少数据目录锁文件 .quick-bar.lock')
    assert(!fs.existsSync(poisonA) && !fs.existsSync(poisonB), '毒化 WEBVIEW2_USER_DATA_FOLDER 不应被创建')

    const treeA = processTree(procA.pid)
    const treeB = processTree(procB.pid)
    const visible = visibleHostWindowsForPids([...treeA, ...treeB].map((p) => p.pid))
    assert(visible.length === 0, `静默双桌面实例存在可见窗口：${JSON.stringify(visible)}`)
    log(`PASS desktop-dual-concurrent | cdpA=${cdpA} cdpB=${cdpB} visible=0`)

    // 2. 数据目录独占锁冲突拒绝（不同实例名共享同一 dataDir）
    const procLock = session.spawn(
      'desktop-lock-conflict',
      exeConflict,
      [
        '--instance',
        'iso-lock-conflict',
        '--data-dir',
        dirA,
        '--cdp-port',
        String(cdpLockConflict),
        '--disable-selection-hook',
        '--fw-launched',
        '--fw-action',
        'hide',
      ],
      {
        cwd: appCopyConflict,
        env: session.isolatedEnv({}, { sentinelOverride: sentinelConflict, preserveUserProfile: true }),
      },
    )
    const lockExit = await procLock.waitExit({ timeoutMs: 15_000 })
    assert(lockExit.code !== 0, '同 data-dir 第二份桌面实例预期非零退出，实际为 0')
    const lockOutput = `${procLock.stderr()}\n${procLock.stdout()}`
    assert(
      lockOutput.includes('QUICK_BAR_DATA_DIR_IN_USE'),
      `锁冲突报错缺少 QUICK_BAR_DATA_DIR_IN_USE：\n${lockOutput}`,
    )

    // 锁冲突后首实例必须仍然健康，且其 single-instance.json 未被误删
    const alphaStillHealthy = await invoke(connA, 'quick_bar_backend_request', {
      method: 'quickBar.health',
      params: {},
    })
    assert(alphaStillHealthy?.ok === true, `锁冲突后 desktop-alpha 不再健康：${JSON.stringify(alphaStillHealthy)}`)
    assert(fs.existsSync(path.join(dirA, 'single-instance.json')), '锁冲突误删了 desktop-alpha 的 single-instance.json')
    log('PASS desktop-data-dir-lock-conflict | rejected with QUICK_BAR_DATA_DIR_IN_USE')
  } finally {
    connA.close()
    connB.close()
  }

  await stopDesktopGracefully(procA, cdpA, 'desktop-alpha')
  await stopDesktopGracefully(procB, cdpB, 'desktop-beta')
  assert(!fs.existsSync(path.join(dirA, 'single-instance.json')), 'desktop-alpha 退出后未清理 single-instance.json')
  assert(!fs.existsSync(path.join(dirB, 'single-instance.json')), 'desktop-beta 退出后未清理 single-instance.json')

  // 3. 参数覆盖优先级：Env > launch.local.json，CLI > Env > launch.local.json
  const fileDir = canonicalPath(path.join(session.dataDir, 'desktop-from-file'))
  const envDir = canonicalPath(path.join(session.dataDir, 'desktop-from-env'))
  const cliDir = canonicalPath(path.join(session.dataDir, 'desktop-from-cli'))
  fs.writeFileSync(
    path.join(appCopyPrec, 'launch.local.json'),
    `${JSON.stringify(
      {
        instance: 'from-file',
        dataDir: fileDir,
        cdpPort: cdpFile,
        shortcut: 'disabled',
        disableSelectionHook: true,
      },
      null,
      2,
    )}\n`,
    'utf8',
  )

  const procEnv = session.spawn(
    'desktop-env-over-file',
    exePrec,
    ['--fw-launched', '--fw-action', 'hide'],
    {
      cwd: appCopyPrec,
      env: session.isolatedEnv(
        {
          QUICK_BAR_INSTANCE: 'from-env',
          QUICK_BAR_DATA_DIR: envDir,
          QUICK_BAR_CDP_PORT: String(cdpEnv),
          QUICK_BAR_SHORTCUT: 'Control+Alt+Shift+F11',
          QUICK_BAR_DISABLE_SELECTION_HOOK: '1',
        },
        { sentinelOverride: sentinelPrec, preserveUserProfile: true },
      ),
    },
  )
  const connEnv = await connectDesktopCdp(cdpEnv, procEnv, 'desktop-env-over-file')
  try {
    const envStatus = await invoke(connEnv, 'data_dir_status')
    assert(samePath(envStatus.dataDir, path.join(envDir, 'data')), `桌面 Env 未覆盖 launch.local.json：${envStatus.dataDir}`)
    const envShortcut = await invoke(connEnv, 'quick_bar_shortcut_status')
    assert(
      envShortcut?.enabled === true && isIsolatedShortcut(envShortcut.shortcut, ['control', 'alt', 'shift', 'f11']),
      `桌面 Env 未覆盖 launch.local.json 快捷键：${JSON.stringify(envShortcut)}`,
    )
    assert(!fs.existsSync(fileDir), `被 Env 覆盖的 launch.local.json 目录不应被创建：${fileDir}`)
  } finally {
    connEnv.close()
  }
  await stopDesktopGracefully(procEnv, cdpEnv, 'desktop-env-over-file')

  const envUnusedDir = canonicalPath(path.join(session.dataDir, 'desktop-env-unused'))
  const procCli = session.spawn(
    'desktop-cli-over-env',
    exePrec,
    [
      '--instance',
      'from-cli',
      '--data-dir',
      cliDir,
      '--cdp-port',
      String(cdpCli),
      '--shortcut',
      'disabled',
      '--disable-selection-hook',
      '--fw-launched',
      '--fw-action',
      'hide',
    ],
    {
      cwd: appCopyPrec,
      env: session.isolatedEnv(
        {
          QUICK_BAR_INSTANCE: 'from-env',
          QUICK_BAR_DATA_DIR: envUnusedDir,
          QUICK_BAR_CDP_PORT: String(cdpEnv),
          QUICK_BAR_SHORTCUT: 'Control+Alt+Shift+F11',
          QUICK_BAR_DISABLE_SELECTION_HOOK: '0',
        },
        { sentinelOverride: sentinelPrec, preserveUserProfile: true },
      ),
    },
  )
  const connCli = await connectDesktopCdp(cdpCli, procCli, 'desktop-cli-over-env')
  try {
    const cliStatus = await invoke(connCli, 'data_dir_status')
    assert(samePath(cliStatus.dataDir, path.join(cliDir, 'data')), `桌面 CLI 未覆盖 Env：${cliStatus.dataDir}`)
    const cliShortcut = await invoke(connCli, 'quick_bar_shortcut_status')
    assert(
      cliShortcut?.enabled === false && !cliShortcut?.error,
      `桌面 CLI 未覆盖 Env 快捷键：${JSON.stringify(cliShortcut)}`,
    )
    assert(!fs.existsSync(envUnusedDir) && !fs.existsSync(fileDir), '被 CLI 覆盖的 Env / 文件目录不应被创建')
    assert(isWithin(cliDir, path.join(cliDir, 'single-instance.json')), 'CLI 隔离目录校验失败')
  } finally {
    connCli.close()
  }
  await stopDesktopGracefully(procCli, cdpCli, 'desktop-cli-over-env')
  log('PASS desktop-precedence | CLI > Env > launch.local.json')

  // 4. 严格检查每个桌面实例的哨兵主目录零越界
  assertSentinelClean(sentinelA, 'desktop-alpha')
  assertSentinelClean(sentinelB, 'desktop-beta')
  assertSentinelClean(sentinelConflict, 'desktop-lock-conflict')
  assertSentinelClean(sentinelPrec, 'desktop-precedence')
  log('PASS desktop-sentinel-clean | HOME/XDG/APPDATA/LOCALAPPDATA empty')
}

async function main(argv) {
  const options = parseArgs(argv)
  if (options.help) {
    process.stdout.write(HELP_TEXT)
    return 0
  }
  if (!IS_WINDOWS) {
    throw new Error('quick-bar 桌面实机隔离自检仅支持 Windows 平台')
  }

  const session = createSession('quick-bar-verify-isolation', { repoRoot: REPO_ROOT })
  let keepOnFailure = false
  try {
    const appSource = resolveAppSource(options)
    log(`使用桌面构建产物（${appSource.kind}）：${appSource.path}`)
    await verifyDesktopIsolation(session, appSource)

    await session.stopAll()
    await session.assertTrackedPortsClosed()

    await waitForCondition(
      '隔离会话残留进程清零',
      () => processesMentioning(session.rootDir).length === 0,
      { timeoutMs: 15_000, intervalMs: 250 },
    )

    session.assertSentinelClean('verify-isolation')
    session.assertWorkspaceClean('verify-isolation')
    log(`ALL PASS | verify-isolation | session=${session.id}`)
    return 0
  } catch (error) {
    keepOnFailure = true
    process.stderr.write(`[verify-isolation] FAIL：${String(error?.message || error)}\n`)
    process.stderr.write(`[verify-isolation] 调试日志目录：${session.logsDir}\n`)
    return 1
  } finally {
    await session.close({ keepDir: keepOnFailure, verifyPorts: false })
  }
}

const isDirectRun =
  process.argv[1] !== undefined &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url

if (isDirectRun) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code
    })
    .catch((error) => {
      process.stderr.write(`[verify-isolation] ${String(error?.message || error)}\n`)
      process.exitCode = 2
    })
}
