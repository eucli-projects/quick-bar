#!/usr/bin/env node
/**
 * 真实静默桌面档的自隔离启动器。
 *
 * 由仓内 `localinst` 验证器作为受管进程拉起。职责范围：
 *   1. 把已编译好的 quick-bar.exe 复制到会话临时目录的 app/ 下，
 *      确保宿主进程绝不从源码仓路径启动；
 *   2. 预先写入隔离配置（显示时机 shortcut、非冲突快捷键），保证绝不抢占宿主机热键；
 *      若调用方传入 --seed-dir / QUICK_BAR_TESTDATA_SEED_DIR，则在拉起应用前把种子目录的
 *      data/ 与 config/ 合并进隔离数据目录（测试数据验证专用，默认不启用）；
 *   3. 通过一等参数 `--instance`、`--data-dir`、`--cdp-port`（以及 `--fw-launched --fw-action hide`）
 *      静默启动，不依赖 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` 环境变量（兼容 Windows 提权 CI），
 *      并注入毒化 `WEBVIEW2_USER_DATA_FOLDER` 以核验宿主启动自清理；
 *   4. 捕获 stdout 的 `fw-app-control-ready`，把控制端点落盘到会话临时目录；
 *   5. 收到结束信号时先尝试 `POST /control {"action":"close"}` 优雅关闭，
 *      超时再清理进程树。
 *
 * 纯 Node ESM，零第三方依赖。
 */
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { spawn, spawnSync } from 'node:child_process'

const APP_EXE = 'quick-bar.exe'
const LAUNCH_INFO_FILE = 'launch-info.json'
const DISPLAY_MODE_FILE = 'quick-bar-display-mode.json'
const SHORTCUT_FILE = 'quick-bar-shortcut.json'
const ISOLATED_SHORTCUT = 'Control+Alt+Shift+F12'
const TESTDATA_SEED_ENV = 'QUICK_BAR_TESTDATA_SEED_DIR'
const TESTDATA_SEED_SUBDIRS = ['data', 'config']
const CLOSE_TIMEOUT_MS = 5_000
const CLOSE_REQUEST_TIMEOUT_MS = 3_000

class LauncherError extends Error {
  constructor(message) {
    super(message)
    this.name = 'LauncherError'
  }
}

function parseArgs(argv) {
  const out = {
    binary: '',
    instance: '',
    dataDir: '',
    tempDir: '',
    cdpPort: '',
    seedDir: '',
    disableSelectionHook: null,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    const nextValue = flag => {
      const value = argv[++i]
      if (value === undefined) throw new LauncherError(`参数 ${flag} 缺少取值`)
      return String(value).trim()
    }
    if (token === '--binary') out.binary = nextValue(token)
    else if (token.startsWith('--binary=')) out.binary = token.slice('--binary='.length).trim()
    else if (token === '--instance') out.instance = nextValue(token)
    else if (token.startsWith('--instance=')) out.instance = token.slice('--instance='.length).trim()
    else if (token === '--data-dir') out.dataDir = nextValue(token)
    else if (token.startsWith('--data-dir=')) out.dataDir = token.slice('--data-dir='.length).trim()
    else if (token === '--temp-dir') out.tempDir = nextValue(token)
    else if (token.startsWith('--temp-dir=')) out.tempDir = token.slice('--temp-dir='.length).trim()
    else if (token === '--cdp-port') out.cdpPort = nextValue(token)
    else if (token.startsWith('--cdp-port=')) out.cdpPort = token.slice('--cdp-port='.length).trim()
    else if (token === '--seed-dir') out.seedDir = nextValue(token)
    else if (token.startsWith('--seed-dir=')) out.seedDir = token.slice('--seed-dir='.length).trim()
    else if (token === '--disable-selection-hook') out.disableSelectionHook = true
    else throw new LauncherError(`未知参数：${token}`)
  }
  return out
}

function requireValue(cliValue, envName) {
  const value = cliValue || String(process.env[envName] || '').trim()
  if (!value) throw new LauncherError(`缺少参数或环境变量 ${envName}`)
  return value
}

function readPort(cliValue, envName) {
  const raw = requireValue(cliValue, envName)
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new LauncherError(`${envName} 不是合法端口（1024-65535）：${raw}`)
  }
  return port
}

function resolveDir(cliValue, envName) {
  const dir = path.resolve(requireValue(cliValue, envName))
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

function writeIsolatedConfig(configDir) {
  fs.mkdirSync(configDir, { recursive: true })
  writeJson(path.join(configDir, DISPLAY_MODE_FILE), { mode: 'shortcut' })
  const shortcutPath = path.join(configDir, SHORTCUT_FILE)
  if (!fs.existsSync(shortcutPath)) {
    writeJson(shortcutPath, { shortcut: ISOLATED_SHORTCUT })
  }
}

/**
 * 可选测试数据种子：验证器传入 --seed-dir 或设置 QUICK_BAR_TESTDATA_SEED_DIR 后，
 * 启动器在写好隔离配置之后、拉起应用之前，把种子目录的 data/ 与 config/ 合并进隔离数据目录。
 */
function applyTestdataSeed(seedDir, dataDir) {
  const resolvedSeed = path.resolve(seedDir)
  let stat
  try {
    stat = fs.statSync(resolvedSeed)
  } catch {
    throw new LauncherError(`测试数据种子目录不存在：${resolvedSeed}`)
  }
  if (!stat.isDirectory()) {
    throw new LauncherError(`测试数据种子路径不是目录：${resolvedSeed}`)
  }
  const applied = []
  for (const subdir of TESTDATA_SEED_SUBDIRS) {
    const source = path.join(resolvedSeed, subdir)
    if (!fs.existsSync(source)) continue
    if (!fs.statSync(source).isDirectory()) {
      throw new LauncherError(`测试数据种子子路径不是目录：${source}`)
    }
    fs.cpSync(source, path.join(dataDir, subdir), { recursive: true, force: true })
    applied.push(subdir)
  }
  if (applied.length === 0) {
    throw new LauncherError(`测试数据种子目录缺少 data/ 或 config/：${resolvedSeed}`)
  }
  return applied
}

function forwardLines(stream, prefix) {
  let buffered = ''
  stream.setEncoding('utf8')
  stream.on('data', chunk => {
    buffered += chunk
    const lines = buffered.split(/\r?\n/)
    buffered = lines.pop() ?? ''
    for (const line of lines) {
      if (line.trim()) process.stdout.write(`${prefix} ${line}\n`)
    }
  })
  stream.on('end', () => {
    if (buffered.trim()) process.stdout.write(`${prefix} ${buffered}\n`)
    buffered = ''
  })
}

async function postControlClose(control) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), CLOSE_REQUEST_TIMEOUT_MS)
  try {
    const response = await fetch(`${control.url}/control`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-FW-Control-Token': control.token,
      },
      body: JSON.stringify({ action: 'close' }),
      signal: controller.signal,
    })
    return response.ok
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

function terminateProcessTree(pid) {
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
    return
  }
  try {
    process.kill(-pid, 'SIGTERM')
  } catch {
    try {
      process.kill(pid, 'SIGTERM')
    } catch {
      // 进程已退出。
    }
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const sourceBinary = path.resolve(requireValue(args.binary, 'QUICK_BAR_DESKTOP_BINARY'))
  if (!fs.existsSync(sourceBinary)) throw new LauncherError(`桌面二进制不存在：${sourceBinary}`)
  const instance = requireValue(args.instance, 'QUICK_BAR_INSTANCE')
  const dataDir = resolveDir(args.dataDir, 'QUICK_BAR_DATA_DIR')
  const tempDir = resolveDir(args.tempDir, 'QUICK_BAR_TEMP_DIR')
  const cdpPort = readPort(args.cdpPort, 'QUICK_BAR_CDP_PORT')
  const disableSelectionHook =
    args.disableSelectionHook ??
    ['1', 'true', 'yes'].includes(String(process.env.QUICK_BAR_DISABLE_SELECTION_HOOK || '').trim().toLowerCase())

  const appDir = path.join(tempDir, 'app')
  fs.mkdirSync(appDir, { recursive: true })
  const appBinary = path.join(appDir, APP_EXE)
  fs.copyFileSync(sourceBinary, appBinary)
  const sourceAssets = path.join(path.dirname(sourceBinary), 'assets')
  if (fs.existsSync(sourceAssets) && fs.statSync(sourceAssets).isDirectory()) {
    fs.cpSync(sourceAssets, path.join(appDir, 'assets'), { recursive: true, force: true })
  }

  writeIsolatedConfig(path.join(dataDir, 'config'))
  const seedDirRaw = args.seedDir || String(process.env[TESTDATA_SEED_ENV] || '').trim()
  const seedDir = seedDirRaw ? path.resolve(seedDirRaw) : null
  const seeded = seedDir ? applyTestdataSeed(seedDir, dataDir) : []

  const poisonWebviewDir = path.join(tempDir, 'poison-webview2-env')
  fs.rmSync(poisonWebviewDir, { recursive: true, force: true })

  const launchInfoPath = path.join(tempDir, LAUNCH_INFO_FILE)
  let launchInfo = null
  let stopping = false

  const childEnv = {
    ...process.env,
    WEBVIEW2_USER_DATA_FOLDER: poisonWebviewDir,
  }
  delete childEnv.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS

  const childArgs = [
    '--instance',
    instance,
    '--data-dir',
    dataDir,
    '--cdp-port',
    String(cdpPort),
    ...(disableSelectionHook ? ['--disable-selection-hook'] : []),
    '--fw-launched',
    '--fw-action',
    'hide',
  ]

  const child = spawn(appBinary, childArgs, {
    cwd: appDir,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  if (!child.pid) throw new LauncherError('启动桌面客户端失败：未获得 PID')

  let stdoutBuffer = ''
  const recordLaunchInfo = line => {
    if (launchInfo) return
    let payload
    try {
      payload = JSON.parse(line)
    } catch {
      return
    }
    if (payload?.type !== 'fw-app-control-ready' || !payload.control?.url || !payload.control?.token) {
      return
    }
    launchInfo = {
      pid: child.pid,
      instance,
      binary: appBinary,
      sourceBinary,
      dataDir,
      tempDir,
      poisonWebviewDir,
      seedDir,
      seeded,
      cdpPort,
      control: payload.control,
      startedAt: new Date().toISOString(),
    }
    writeJson(launchInfoPath, launchInfo)
    console.log(`[launch-desktop-silent] control ready pid=${child.pid} cdp=${cdpPort}`)
  }

  child.stdout.setEncoding('utf8')
  child.stdout.on('data', chunk => {
    stdoutBuffer += chunk
    const lines = stdoutBuffer.split(/\r?\n/)
    stdoutBuffer = lines.pop() ?? ''
    for (const line of lines) {
      if (line.trim()) process.stdout.write(`[desktop] ${line}\n`)
      recordLaunchInfo(line)
    }
  })
  child.stdout.on('end', () => {
    if (stdoutBuffer.trim()) {
      process.stdout.write(`[desktop] ${stdoutBuffer}\n`)
      recordLaunchInfo(stdoutBuffer)
    }
    stdoutBuffer = ''
  })
  forwardLines(child.stderr, '[desktop:err]')

  console.log(`[launch-desktop-silent] started pid=${child.pid} app=${appDir} data=${dataDir} cdp=${cdpPort}`)
  if (seedDir) {
    console.log(`[launch-desktop-silent] seeded ${seeded.join('+')} from ${seedDir}`)
  }

  const exitPromise = new Promise(resolve => {
    child.once('error', error => resolve({ code: null, error }))
    child.once('exit', (code, signal) => resolve({ code, signal }))
  })

  const stop = async signal => {
    if (stopping) return
    stopping = true
    console.log(`[launch-desktop-silent] ${signal} received, closing desktop app`)
    let closed = false
    if (launchInfo) closed = await postControlClose(launchInfo.control)
    if (!closed) {
      terminateProcessTree(child.pid)
      return
    }
    const graceful = await Promise.race([
      exitPromise.then(() => true),
      new Promise(resolve => setTimeout(() => resolve(false), CLOSE_TIMEOUT_MS)),
    ])
    if (!graceful) terminateProcessTree(child.pid)
  }
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => {
      void stop(signal)
    })
  }

  const exit = await exitPromise
  if (stopping) return
  if (exit.error) throw new LauncherError(`桌面客户端启动失败：${exit.error.message}`)
  if (!launchInfo) throw new LauncherError('桌面客户端退出前未报告控制端点')
  if (exit.code !== 0) {
    throw new LauncherError(
      `桌面客户端退出异常（code=${exit.code ?? 'null'} signal=${exit.signal ?? 'null'}）`,
    )
  }
}

main().catch(error => {
  console.error(`[launch-desktop-silent] ${error?.stack || error?.message || error}`)
  process.exit(1)
})
