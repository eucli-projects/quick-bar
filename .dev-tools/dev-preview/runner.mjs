import { spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import {
  attachPageTarget,
  canonicalPath,
  evaluate,
  fetchJson,
  listPageTargets,
  reserveLoopbackPort,
  terminateProcessTree,
  waitForCondition,
  waitForPortClosed,
} from '../common/localinst/index.mjs'
import { DEFAULT_SCHEMA_SUBDIR, withSchemaGuard } from './schema-guard.mjs'

const APP_NAME = 'quick-bar'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
export const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..')
const IS_WINDOWS = process.platform === 'win32'

const APP_EXE_NAME = 'quick-bar.exe'
const DEFAULT_DEV_PACKAGE_REL = path.join('dist-app', 'quick-bar-windows-dev', 'package')
const TESTDATA_CLI_REL = path.join('.dev-tools', 'eucli-testdata', 'cli.mjs')
const TESTDATA_MARKER_FILE = '.eucli-testdata-marker.json'
const APP_PAGE_URL_PREFIXES = ['http://tauri.localhost', 'https://tauri.localhost', 'http://127.0.0.1']
const CONTROL_CLOSE_TIMEOUT_MS = 3_000
const GRACEFUL_EXIT_WAIT_MS = 5_000

const HOST_ENV_BLOCKLIST = new Set([
  'WEBVIEW2_USER_DATA_FOLDER',
  'WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS',
  'QUICK_BAR_INSTANCE',
  'QUICK_BAR_DATA_DIR',
  'QUICK_BAR_CDP_PORT',
  'QUICK_BAR_SHORTCUT',
  'QUICK_BAR_DISABLE_SELECTION_HOOK',
])

const PROBE_READINESS_EXPR = `(async () => {
  const readyState = document.readyState
  const tauriInternals = typeof window.__TAURI_INTERNALS__
  const hasAppRoot = Boolean(document.querySelector('.quickbar-app'))
  if (readyState !== 'complete' || tauriInternals !== 'object' || !hasAppRoot) {
    return { ready: false, readyState, tauriInternals, hasAppRoot, healthOk: false, error: '' }
  }
  try {
    const health = await window.__TAURI_INTERNALS__.invoke('quick_bar_backend_request', {
      method: 'quickBar.health',
      params: {},
    })
    return {
      ready: Boolean(health && health.ok === true),
      readyState,
      tauriInternals,
      hasAppRoot,
      healthOk: Boolean(health && health.ok === true),
      error: '',
    }
  } catch (error) {
    return {
      ready: false,
      readyState,
      tauriInternals,
      hasAppRoot,
      healthOk: false,
      error: String(error && error.message ? error.message : error),
    }
  }
})()`

function logStderr(message) {
  process.stderr.write(`[dev-preview] ${message}\n`)
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

function isFile(filePath) {
  try {
    return fs.statSync(filePath).isFile()
  } catch {
    return false
  }
}

function isAppPageUrl(url) {
  return APP_PAGE_URL_PREFIXES.some((prefix) => String(url ?? '').startsWith(prefix))
}

export function detectGitBranch(repoRoot = REPO_ROOT) {
  const branchResult = spawnSync('git', ['branch', '--show-current'], {
    cwd: repoRoot,
    encoding: 'utf8',
    windowsHide: true,
  })
  const branch = String(branchResult.stdout || '').trim()
  if (branchResult.status === 0 && branch) return branch

  const headResult = spawnSync('git', ['rev-parse', '--short', 'HEAD'], {
    cwd: repoRoot,
    encoding: 'utf8',
    windowsHide: true,
  })
  const sha = String(headResult.stdout || '').trim()
  return headResult.status === 0 && sha ? sha : 'unknown'
}

export function generateInstanceId() {
  return `dev-${process.pid}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`
}

export function buildCleanLaunchEnv(baseEnv = process.env) {
  const env = {}
  for (const [key, value] of Object.entries(baseEnv)) {
    if (HOST_ENV_BLOCKLIST.has(key.toUpperCase())) continue
    env[key] = value
  }
  return env
}

function runDevBuild(repoRoot, signalState) {
  const schemaDir = path.join(repoRoot, DEFAULT_SCHEMA_SUBDIR)
  return withSchemaGuard(
    schemaDir,
    () =>
      new Promise((resolve, reject) => {
        if (signalState.aborted) {
          reject(new Error('构建前收到中断信号'))
          return
        }
        logStderr('执行 pnpm run build:app:dev（日志全部输出至 stderr）')
        const child = IS_WINDOWS
          ? spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'pnpm run build:app:dev'], {
              cwd: repoRoot,
              stdio: ['ignore', 'pipe', 'pipe'],
              windowsHide: true,
            })
          : spawn('pnpm', ['run', 'build:app:dev'], {
              cwd: repoRoot,
              stdio: ['ignore', 'pipe', 'pipe'],
              windowsHide: true,
            })

        signalState.activeBuildPid = child.pid ?? null

        child.stdout?.on('data', (chunk) => {
          process.stderr.write(chunk)
        })
        child.stderr?.on('data', (chunk) => {
          process.stderr.write(chunk)
        })

        child.once('error', (error) => {
          signalState.activeBuildPid = null
          reject(new Error(`无法启动 pnpm run build:app:dev：${errorText(error)}`))
        })
        child.once('exit', (code, signal) => {
          signalState.activeBuildPid = null
          if (signalState.aborted) {
            reject(new Error('构建过程被中断信号终止'))
            return
          }
          if (code !== 0) {
            reject(
              new Error(
                `pnpm run build:app:dev 失败（exit=${code ?? 'null'}${signal ? ` signal=${signal}` : ''}）`,
              ),
            )
            return
          }
          resolve()
        })
      }),
    { log: logStderr },
  )
}

export function defaultDevExecutablePath(repoRoot = REPO_ROOT) {
  return path.join(repoRoot, DEFAULT_DEV_PACKAGE_REL, APP_EXE_NAME)
}

async function resolveAppExecutable(options, repoRoot, signalState) {
  if (options.exe) {
    if (!isFile(options.exe)) {
      throw new Error(`--exe 指定的桌面程序不存在或不是文件：${options.exe}`)
    }
    return options.exe
  }

  const devExe = defaultDevExecutablePath(repoRoot)
  if (options.noBuild) {
    if (!isFile(devExe)) {
      throw new Error(
        `已指定 --no-build，但开发应用包不存在：${devExe}；请先运行 pnpm run build:app:dev 或传入 --exe`,
      )
    }
    return devExe
  }

  await runDevBuild(repoRoot, signalState)
  if (!isFile(devExe)) {
    throw new Error(`pnpm run build:app:dev 完成，但仍未找到产物：${devExe}`)
  }
  return devExe
}

function copyIsolatedApp(sourceExePath, appCopyDir) {
  fs.mkdirSync(appCopyDir, { recursive: true })
  const sourceDir = path.dirname(sourceExePath)
  const isStagedPackage = isFile(path.join(sourceDir, 'fw-app.json'))
  if (isStagedPackage) {
    fs.cpSync(sourceDir, appCopyDir, { recursive: true })
    return path.join(appCopyDir, path.basename(sourceExePath))
  }

  const targetExe = path.join(appCopyDir, APP_EXE_NAME)
  fs.copyFileSync(sourceExePath, targetExe)
  const siblingAssets = path.join(sourceDir, 'assets')
  if (fs.existsSync(siblingAssets) && fs.statSync(siblingAssets).isDirectory()) {
    fs.cpSync(siblingAssets, path.join(appCopyDir, 'assets'), { recursive: true })
  }
  return targetExe
}

function seedInstanceDataDir(instRoot, options, repoRoot) {
  if (options.preset === 'none') {
    fs.mkdirSync(instRoot, { recursive: true })
    logStderr(`预设为 none，已准备空实例目录：${instRoot}`)
    return
  }

  const cliPath = path.join(repoRoot, TESTDATA_CLI_REL)
  const hasMarker = fs.existsSync(path.join(instRoot, TESTDATA_MARKER_FILE))
  const args = [cliPath, 'generate', '--out', instRoot, '--preset', options.preset, '--json']
  if (hasMarker) args.push('--reset')

  const result = spawnSync(process.execPath, args, {
    cwd: repoRoot,
    encoding: 'utf8',
    windowsHide: true,
  })
  if (result.error) {
    throw new Error(`无法启动 eucli-testdata：${errorText(result.error)}`)
  }
  if (result.status !== 0) {
    const detail = String(result.stderr || result.stdout || '').trim()
    throw new Error(`eucli-testdata 生成失败（exit=${result.status}）：${detail}`)
  }
  logStderr(
    `已向 ${instRoot} 注入预设 ${options.preset}${hasMarker ? '（--reset）' : ''}`,
  )
}

function parseControlReadyLine(line) {
  const trimmed = String(line || '').trim()
  if (!trimmed) return null
  try {
    const parsed = JSON.parse(trimmed)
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
  return null
}

async function postControlClose(control) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), CONTROL_CLOSE_TIMEOUT_MS)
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

function spawnDesktopApp(targetExe, args, { cwd, env, logFile, headless }) {
  fs.mkdirSync(path.dirname(logFile), { recursive: true })
  const logStream = fs.createWriteStream(logFile, { flags: 'a' })

  const child = spawn(targetExe, args, {
    cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: Boolean(headless),
  })

  let outputTail = ''
  let stdoutLineBuf = ''
  let controlInfo = null
  let exitInfo = null

  const appendTail = (chunk) => {
    const next = outputTail + chunk
    outputTail = next.length > 64 * 1024 ? next.slice(next.length - 64 * 1024) : next
  }

  const scanControlLine = (line) => {
    if (controlInfo) return
    const parsed = parseControlReadyLine(line)
    if (parsed) controlInfo = parsed
  }

  child.stdout?.setEncoding('utf8')
  child.stdout?.on('data', (chunk) => {
    appendTail(chunk)
    logStream.write(chunk)
    stdoutLineBuf += chunk
    const lines = stdoutLineBuf.split(/\r?\n/u)
    stdoutLineBuf = lines.pop() ?? ''
    for (const line of lines) scanControlLine(line)
  })
  child.stdout?.on('end', () => {
    if (stdoutLineBuf) {
      scanControlLine(stdoutLineBuf)
      stdoutLineBuf = ''
    }
  })
  child.stderr?.setEncoding('utf8')
  child.stderr?.on('data', (chunk) => {
    appendTail(chunk)
    logStream.write(chunk)
  })

  const exitPromise = new Promise((resolve) => {
    child.once('error', (error) => {
      exitInfo = { code: null, signal: null, error }
      logStream.end()
      resolve(exitInfo)
    })
    child.once('exit', (code, signal) => {
      exitInfo = { code, signal, error: null }
      logStream.end()
      resolve(exitInfo)
    })
  })

  return {
    child,
    pid: child.pid,
    control: () => controlInfo,
    exited: () => exitInfo !== null,
    exitInfo: () => exitInfo,
    outputTail: () => outputTail.trim(),
    exitPromise,
    async stop({ timeoutMs = 10_000 } = {}) {
      if (exitInfo !== null) return exitInfo
      if (controlInfo) {
        const requested = await postControlClose(controlInfo)
        if (requested) {
          const graceful = await Promise.race([
            exitPromise,
            delay(Math.min(GRACEFUL_EXIT_WAIT_MS, timeoutMs)).then(() => null),
          ])
          if (graceful !== null) return graceful
        }
      }
      if (child.pid) {
        if (IS_WINDOWS) {
          terminateProcessTree(child.pid)
        } else {
          try {
            child.kill('SIGTERM')
          } catch {
            // Process may have already exited.
          }
          const graceful = await Promise.race([
            exitPromise,
            delay(Math.min(2_000, timeoutMs)).then(() => null),
          ])
          if (graceful !== null) return graceful
          terminateProcessTree(child.pid)
        }
      }
      return await Promise.race([
        exitPromise,
        delay(timeoutMs).then(() => exitInfo ?? { code: null, signal: 'TIMEOUT', error: null }),
      ])
    },
  }
}

function writeFileAtomically(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now().toString(36)}`
  fs.writeFileSync(tmpPath, content, 'utf8')
  fs.renameSync(tmpPath, filePath)
}

async function waitForAppReady(appProc, cdpPort, options, signalState) {
  const cdpBaseUrl = `http://127.0.0.1:${cdpPort}`
  const checkEarlyAbort = () => {
    if (signalState.aborted) {
      return { fatalError: '启动等待期间收到中断信号' }
    }
    if (appProc.exited()) {
      const info = appProc.exitInfo()
      const tail = appProc.outputTail()
      return {
        fatalError: `桌面进程在就绪前退出（code=${info?.code ?? 'null'} signal=${info?.signal ?? 'null'}）${tail ? `\n${tail}` : ''}`,
      }
    }
    return null
  }

  let versionResult
  try {
    versionResult = await waitForCondition(
      'WebView2 CDP /json/version',
      async () => {
        const abort = checkEarlyAbort()
        if (abort) return abort
        try {
          const payload = await fetchJson(`${cdpBaseUrl}/json/version`, { timeoutMs: 3_000 })
          return { payload }
        } catch {
          return null
        }
      },
      { timeoutMs: 60_000, intervalMs: 250 },
    )
  } catch (error) {
    const tail = appProc.outputTail()
    throw new Error(`${errorText(error)}${tail ? `\n[app output]\n${tail}` : ''}`)
  }
  if (versionResult.fatalError) throw new Error(versionResult.fatalError)

  const targetResult = await waitForCondition(
    'WebView2 页面目标',
    async () => {
      const abort = checkEarlyAbort()
      if (abort) return abort
      try {
        const targets = await listPageTargets(cdpPort, { timeoutMs: 3_000 })
        const page = targets.find((target) => isAppPageUrl(target.url))
        return page ? { page } : null
      } catch {
        return null
      }
    },
    { timeoutMs: 60_000, intervalMs: 250 },
  )
  if (targetResult.fatalError) throw new Error(targetResult.fatalError)

  let connection = null
  try {
    connection = await attachPageTarget(targetResult.page)
    if (options.headless) {
      await connection.send('Page.bringToFront')
    }
    const readinessResult = await waitForCondition(
      'quick-bar 桌面界面与后端就绪',
      async () => {
        const abort = checkEarlyAbort()
        if (abort) return abort
        const probe = await evaluate(connection, PROBE_READINESS_EXPR)
        if (!probe) return null
        if (probe.ready) return { probe }
        return null
      },
      { timeoutMs: 60_000, intervalMs: 200 },
    )
    if (readinessResult.fatalError) throw new Error(readinessResult.fatalError)
  } finally {
    connection?.close()
  }
}

function createShutdownMonitor({ appProc, stopOnStdinEof, signalState }) {
  let resolved = false
  let resolveShutdown
  const promise = new Promise((resolve) => {
    resolveShutdown = (reason) => {
      if (resolved) return
      resolved = true
      resolve(reason)
    }
  })

  const disposers = []

  const onSignal = (sigName) => {
    signalState.aborted = true
    if (signalState.activeBuildPid) {
      terminateProcessTree(signalState.activeBuildPid)
    }
    resolveShutdown(`signal:${sigName}`)
  }

  for (const sigName of ['SIGINT', 'SIGTERM']) {
    const handler = () => onSignal(sigName)
    process.on(sigName, handler)
    disposers.push(() => process.off(sigName, handler))
  }

  if (appProc) {
    appProc.exitPromise.then((info) => {
      resolveShutdown(`app-exit:${info?.code ?? 'null'}`)
    })
  }

  if (stopOnStdinEof) {
    let buffer = ''
    const onData = (chunk) => {
      buffer += String(chunk)
      const lines = buffer.split(/\r?\n/u)
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        if (line.trim() === 'stop') {
          resolveShutdown('stdin:stop')
          return
        }
      }
    }
    const onEnd = () => {
      if (buffer.trim() === 'stop') {
        resolveShutdown('stdin:stop')
        return
      }
      resolveShutdown('stdin:eof')
    }
    const onError = () => {
      resolveShutdown('stdin:error')
    }

    if (process.stdin.readableEnded || process.stdin.destroyed) {
      resolveShutdown('stdin:eof')
    } else {
      process.stdin.setEncoding('utf8')
      process.stdin.on('data', onData)
      process.stdin.on('end', onEnd)
      process.stdin.on('close', onEnd)
      process.stdin.on('error', onError)
      process.stdin.resume()

      disposers.push(() => {
        process.stdin.off('data', onData)
        process.stdin.off('end', onEnd)
        process.stdin.off('close', onEnd)
        process.stdin.off('error', onError)
        process.stdin.pause()
      })
    }
  }

  return {
    promise,
    dispose() {
      for (const dispose of disposers) dispose()
      disposers.length = 0
    },
  }
}

export async function runDevPreview(options, { repoRoot = REPO_ROOT } = {}) {
  if (!IS_WINDOWS) {
    throw new Error('quick-bar dev-preview 目前仅支持 Windows 平台')
  }

  const signalState = { aborted: false, activeBuildPid: null }
  const earlySignals = []
  for (const sigName of ['SIGINT', 'SIGTERM']) {
    const handler = () => {
      signalState.aborted = true
      if (signalState.activeBuildPid) {
        terminateProcessTree(signalState.activeBuildPid)
      }
    }
    process.on(sigName, handler)
    earlySignals.push(() => process.off(sigName, handler))
  }

  const instance = options.instance || generateInstanceId()
  const runTempRoot = canonicalPath(
    path.join(canonicalPath(os.tmpdir()), `quick-bar-dev-preview-${instance}`),
  )
  const appCopyDir = path.join(runTempRoot, 'app')
  const ownsInstRoot = !options.dataDir
  const instRoot = ownsInstRoot ? path.join(runTempRoot, 'inst') : canonicalPath(options.dataDir)

  let appProc = null
  let cdpPort = 0
  let monitor = null

  try {
    const sourceExePath = await resolveAppExecutable(options, repoRoot, signalState)
    if (signalState.aborted) {
      throw new Error('启动流程已取消')
    }

    fs.mkdirSync(runTempRoot, { recursive: true })
    const targetExe = copyIsolatedApp(sourceExePath, appCopyDir)
    logStderr(`已复制应用到隔离目录：${appCopyDir}`)

    seedInstanceDataDir(instRoot, options, repoRoot)

    cdpPort = options.cdpPort === 0 ? await reserveLoopbackPort() : options.cdpPort
    const launchArgs = [
      '--instance',
      instance,
      '--data-dir',
      instRoot,
      '--cdp-port',
      String(cdpPort),
    ]
    if (options.headless) {
      launchArgs.push(
        '--disable-selection-hook',
        '--shortcut',
        'disabled',
        '--fw-launched',
        '--fw-action',
        'hide',
      )
    }

    appProc = spawnDesktopApp(targetExe, launchArgs, {
      cwd: appCopyDir,
      env: buildCleanLaunchEnv(process.env),
      logFile: path.join(runTempRoot, 'app.log'),
      headless: options.headless,
    })
    logStderr(
      `已启动 ${APP_EXE_NAME}（pid=${appProc.pid} instance=${instance} cdpPort=${cdpPort} headless=${options.headless}）`,
    )

    await waitForAppReady(appProc, cdpPort, options, signalState)

    const cdpUrl = `http://127.0.0.1:${cdpPort}`
    const readyInfo = {
      app: APP_NAME,
      branch: detectGitBranch(repoRoot),
      instance,
      pid: appProc.pid,
      dataDir: instRoot,
      cdpUrl,
      cdpPort,
      preset: options.preset,
      headless: options.headless,
    }

    if (options.readyFile) {
      writeFileAtomically(options.readyFile, `${JSON.stringify(readyInfo, null, 2)}\n`)
    }

    for (const off of earlySignals) off()
    earlySignals.length = 0

    monitor = createShutdownMonitor({
      appProc,
      stopOnStdinEof: options.stopOnStdinEof,
      signalState,
    })

    process.stdout.write(`${JSON.stringify(readyInfo)}\n`)

    const reason = await monitor.promise
    logStderr(`收到退出触发（${reason}），开始清理实例`)
    return 0
  } finally {
    for (const off of earlySignals) off()
    monitor?.dispose()

    if (appProc) {
      await appProc.stop()
    }

    if (cdpPort > 0 && appProc) {
      const closed = await waitForPortClosed(cdpPort, { timeoutMs: 15_000 })
      if (!closed) {
        logStderr(`警告：关闭后 CDP 端口仍未释放：${cdpPort}`)
      }
    }

    if (fs.existsSync(runTempRoot)) {
      if (ownsInstRoot && options.keepData) {
        fs.rmSync(appCopyDir, { recursive: true, force: true, maxRetries: 25, retryDelay: 200 })
        logStderr(`已保留临时实例目录（--keep-data）：${instRoot}`)
      } else {
        fs.rmSync(runTempRoot, { recursive: true, force: true, maxRetries: 25, retryDelay: 200 })
      }
    }
  }
}
