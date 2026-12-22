/**
 * 桌面二进制定位与按需构建。
 *
 * 构建口径：
 *   - 前端：pnpm run build:ui → dist/（被 release 配置 custom-protocol 内嵌）；
 *   - 桌面：cargo build --release --manifest-path src-tauri/Cargo.toml。
 *     使用正式配置，避免 debug 配置里固定的调试端口与 devUrl 泄漏进验证现场。
 *
 * 零污染保护：
 *   - tauri-build 可能重写受版本控制的 src-tauri/gen/schemas/*.json，
 *     构建前后按字节快照恢复，并删除本次新增的 schema；
 *   - 工作树过深时把 CARGO_TARGET_DIR 改道系统临时目录，规避 Windows MAX_PATH；
 *   - 绝不改写任何被 Git 跟踪的源码文件。
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'

const TARGET_DIR_LENGTH_LIMIT = 100
const FRONTEND_DIST_INDEX = path.join('dist', 'index.html')
const SCHEMA_DIR = path.join('src-tauri', 'gen', 'schemas')
const BINARY_NAME = 'quick-bar.exe'
const TAURI_CONFIG_ENV = 'TAURI_CONFIG'
const PACKAGED_APP_DIR_CANDIDATES = [
  path.join('dist-app', 'quick-bar-windows', 'package'),
  path.join('dist-app', 'quick-bar-windows-dev', 'package'),
]

const FRONTEND_SOURCE_ENTRIES = [
  'src',
  'index.html',
  'vite.config.ts',
  'tsconfig.json',
  'package.json',
  'pnpm-lock.yaml',
  'assets',
  path.join('scripts', 'lib', 'launch-config.mjs'),
  path.join('scripts', 'build-resources.mjs'),
]

const DESKTOP_SOURCE_ENTRIES = [
  FRONTEND_DIST_INDEX,
  path.join('src-tauri', 'src'),
  path.join('src-tauri', 'crates'),
  path.join('src-tauri', 'Cargo.toml'),
  path.join('src-tauri', 'Cargo.lock'),
  path.join('src-tauri', 'tauri.conf.json'),
  path.join('src-tauri', 'build.rs'),
  path.join('src-tauri', 'icons'),
  path.join('src-tauri', 'capabilities'),
  SCHEMA_DIR,
  'assets',
]

function latestMtime(candidate) {
  let stat
  try {
    stat = fs.statSync(candidate)
  } catch {
    return 0
  }
  if (stat.isFile()) return stat.mtimeMs
  let latest = stat.mtimeMs
  for (const entry of fs.readdirSync(candidate, { withFileTypes: true })) {
    latest = Math.max(latest, latestMtime(path.join(candidate, entry.name)))
  }
  return latest
}

function latestMtimeOf(root, entries) {
  return entries.reduce((latest, entry) => Math.max(latest, latestMtime(path.join(root, entry))), 0)
}

function mtimeOf(filePath) {
  try {
    return fs.statSync(filePath).mtimeMs
  } catch {
    return 0
  }
}

/**
 * 目标目录裁决：外部显式 CARGO_TARGET_DIR 优先；深工作树下改道系统临时目录，
 * 命名口径与 verify-static-lint 保持一致，便于复用依赖编译产物。
 */
export function resolveCargoTargetDir(root, crate = 'src-tauri') {
  if (process.env.CARGO_TARGET_DIR) return path.resolve(process.env.CARGO_TARGET_DIR)
  const natural = path.join(root, crate, 'target')
  if (process.platform === 'win32' && natural.length > TARGET_DIR_LENGTH_LIMIT) {
    const rootHash = createHash('sha256').update(path.resolve(root)).digest('hex').slice(0, 12)
    return path.join(os.tmpdir(), `qb-cargo-${rootHash}-${path.basename(crate)}`)
  }
  return natural
}

export function resolveDesktopBinaryPaths(root) {
  const targetDir = resolveCargoTargetDir(root, 'src-tauri')
  for (const rel of PACKAGED_APP_DIR_CANDIDATES) {
    const candidate = path.join(root, rel, BINARY_NAME)
    if (fs.existsSync(candidate)) {
      return {
        targetDir,
        appDir: path.join(root, rel),
        binaryPath: candidate,
        distIndex: path.join(root, FRONTEND_DIST_INDEX),
      }
    }
  }
  return {
    targetDir,
    appDir: '',
    binaryPath: path.join(targetDir, 'release', BINARY_NAME),
    distIndex: path.join(root, FRONTEND_DIST_INDEX),
  }
}

function log(message) {
  console.log(`[desktop-binary] ${message}`)
}

// pnpm 是 .cmd 脚本，Windows 下必须经由 cmd.exe 解释执行。
function resolveSpawnSpec(command, args) {
  if (process.platform === 'win32' && command === 'pnpm') {
    return {
      command: process.env.ComSpec || 'cmd.exe',
      args: ['/d', '/s', '/c', ['pnpm.cmd', ...args].join(' ')],
    }
  }
  return { command, args }
}

function run(label, command, args, { cwd, env }) {
  const startedAt = Date.now()
  const spec = resolveSpawnSpec(command, args)
  log(`执行「${label}」：${[spec.command, ...spec.args].join(' ')}`)
  const result = spawnSync(spec.command, spec.args, {
    cwd,
    env,
    stdio: 'inherit',
    windowsHide: true,
  })
  if (result.error) throw new Error(`「${label}」无法执行：${result.error.message}`)
  if (result.status !== 0) {
    throw new Error(`「${label}」失败（退出码 ${result.status ?? 'null'}，耗时 ${Date.now() - startedAt}ms）`)
  }
  log(`通过「${label}」（耗时 ${Date.now() - startedAt}ms）`)
}

function isJsonFile(entry) {
  return entry.isFile() && entry.name.endsWith('.json')
}

function snapshotSchemas(root) {
  const dir = path.join(root, SCHEMA_DIR)
  const snapshot = {
    dir,
    genDir: path.dirname(dir),
    existed: fs.existsSync(dir),
    genExisted: fs.existsSync(path.dirname(dir)),
    files: new Map(),
  }
  if (!snapshot.existed) return snapshot
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!isJsonFile(entry)) continue
    const absolute = path.join(dir, entry.name)
    const stat = fs.statSync(absolute)
    snapshot.files.set(absolute, {
      bytes: fs.readFileSync(absolute),
      atimeMs: stat.atimeMs,
      mtimeMs: stat.mtimeMs,
    })
  }
  return snapshot
}

function restoreSchemas(snapshot) {
  const { dir } = snapshot
  if (fs.existsSync(dir)) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!isJsonFile(entry)) continue
      const absolute = path.join(dir, entry.name)
      if (!snapshot.files.has(absolute)) {
        fs.rmSync(absolute, { force: true })
        log(`已删除本次构建新增的 schema：${path.relative(snapshot.genDir, absolute)}`)
      }
    }
    for (const [absolute, original] of snapshot.files) {
      const current = fs.existsSync(absolute) ? fs.readFileSync(absolute) : null
      if (current === null || !current.equals(original.bytes)) {
        fs.writeFileSync(absolute, original.bytes)
        log(`已恢复 schema 原始内容：${path.basename(absolute)}`)
      }
      // 同步恢复时间戳：否则构建期重写会让快照文件永远比二进制「更新」，
      // 导致每次验证都重复触发 release 构建。
      fs.utimesSync(absolute, new Date(original.atimeMs), new Date(original.mtimeMs))
    }
  }
  if (!snapshot.existed) {
    try {
      if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir)
      if (!snapshot.genExisted && fs.existsSync(snapshot.genDir) && fs.readdirSync(snapshot.genDir).length === 0) {
        fs.rmdirSync(snapshot.genDir)
      }
    } catch {
      // 清理空目录失败不影响构建结果
    }
  }
}

function buildEnv(targetDir) {
  const env = { ...process.env, CARGO_TARGET_DIR: targetDir }
  delete env[TAURI_CONFIG_ENV]
  return env
}

export function ensureFrontendBuild(root, { force = false } = {}) {
  const distIndex = path.join(root, FRONTEND_DIST_INDEX)
  const latestSource = latestMtimeOf(root, FRONTEND_SOURCE_ENTRIES)
  if (!force && mtimeOf(distIndex) >= latestSource && mtimeOf(distIndex) > 0) {
    log('前端产物已是最新，跳过 pnpm run build:ui')
    return { built: false, distIndex }
  }
  run('pnpm run build:ui', 'pnpm', ['run', 'build:ui'], {
    cwd: root,
    env: buildEnv(resolveCargoTargetDir(root, 'src-tauri')),
  })
  if (!fs.existsSync(distIndex)) throw new Error(`前端构建完成但缺少产物：${FRONTEND_DIST_INDEX}`)
  return { built: true, distIndex }
}

export function ensureDesktopBinary(root, { force = false } = {}) {
  const paths = resolveDesktopBinaryPaths(root)
  const latestFrontendSource = latestMtimeOf(root, FRONTEND_SOURCE_ENTRIES)
  const latestDesktopSource = Math.max(latestFrontendSource, latestMtimeOf(root, DESKTOP_SOURCE_ENTRIES))
  if (!force && paths.appDir && mtimeOf(paths.binaryPath) >= latestDesktopSource && mtimeOf(paths.binaryPath) > 0) {
    log(`复用已装配桌面包二进制，跳过构建：${paths.binaryPath}`)
    return { ...paths, builtFrontend: false, builtBinary: false }
  }
  const frontend = ensureFrontendBuild(root, { force })
  const latestSource = latestMtimeOf(root, DESKTOP_SOURCE_ENTRIES)
  if (!force && !frontend.built && mtimeOf(paths.binaryPath) >= latestSource && mtimeOf(paths.binaryPath) > 0) {
    log(`桌面二进制已是最新，跳过 cargo build：${paths.binaryPath}`)
    return { ...paths, builtFrontend: false, builtBinary: false }
  }

  const snapshot = snapshotSchemas(root)
  try {
    run('cargo build --release', 'cargo', [
      'build',
      '--release',
      '--manifest-path',
      path.join('src-tauri', 'Cargo.toml'),
    ], {
      cwd: root,
      env: buildEnv(paths.targetDir),
    })
  } finally {
    restoreSchemas(snapshot)
  }
  if (!fs.existsSync(paths.binaryPath)) {
    throw new Error(`Rust 构建完成但缺少二进制：${paths.binaryPath}`)
  }
  return { ...paths, builtFrontend: frontend.built, builtBinary: true }
}
