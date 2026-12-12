#!/usr/bin/env node
/**
 * 统一静态检查原子：串行执行 TypeScript、ESLint 与主 crate + 3 个内建 Rust crate 的 clippy，
 * 任一失败立即非零退出。`--rust-test` 模式改为执行 4 个 Cargo manifest 的 cargo test。
 * 纯 Node ESM，零第三方依赖。
 *
 * 用法：node run.mjs [--rust-test]
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_ROOT = path.resolve(SCRIPT_DIR, '..', '..', '..')
const APP_MANIFEST_FILE = 'fw-app.json'
const RUST_CRATES = [
  'src-tauri',
  'src-tauri/crates/native-toolbar',
  'src-tauri/crates/native-selection',
  'src-tauri/crates/lucide-icons',
]
const TARGET_DIR_LENGTH_LIMIT = 100
const SCHEMA_DIR = path.join('src-tauri', 'gen', 'schemas')
const PLACEHOLDER_INDEX_HTML = '<!doctype html><html><head><meta charset="utf-8"><title>placeholder</title></head><body></body></html>\n'

const USAGE = `用法：node run.mjs [选项]

选项：
  --rust-test  跳过静态检查，仅执行 4 个 Cargo manifest 的 cargo test
  -h, --help   显示本帮助

默认模式依次执行 6 项静态检查：
  1. pnpm exec tsc --noEmit
  2. pnpm exec eslint .
  3. cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
  4. cargo clippy --manifest-path src-tauri/crates/native-toolbar/Cargo.toml --all-targets -- -D warnings
  5. cargo clippy --manifest-path src-tauri/crates/native-selection/Cargo.toml --all-targets -- -D warnings
  6. cargo clippy --manifest-path src-tauri/crates/lucide-icons/Cargo.toml --all-targets -- -D warnings

退出码：全部通过 0，检查失败 1，参数或环境错误 2。`

function isFile(candidate) {
  try {
    return fs.statSync(candidate).isFile()
  } catch {
    return false
  }
}

/**
 * 解析命令行参数；纯函数，不做文件系统访问。
 */
export function parseArgs(argv) {
  const options = { rustTest: false, help: false }
  for (const token of argv) {
    if (token === '--rust-test') {
      options.rustTest = true
      continue
    }
    if (token === '-h' || token === '--help') {
      options.help = true
      continue
    }
    throw new Error(`未知参数：${token}`)
  }
  return options
}

/**
 * 校验目标目录确为本仓库根：fw-app.json 形状合法，且 4 个 Cargo manifest 与 clippy 阈值配置齐备。
 */
export function assertRepoRoot(root) {
  const resolvedRoot = path.resolve(root)
  let rootStat
  try {
    rootStat = fs.statSync(resolvedRoot)
  } catch {
    throw new Error(`仓库根目录不存在：${resolvedRoot}`)
  }
  if (!rootStat.isDirectory()) throw new Error(`仓库根路径不是目录：${resolvedRoot}`)

  const appManifestPath = path.join(resolvedRoot, APP_MANIFEST_FILE)
  if (!isFile(appManifestPath)) throw new Error(`缺少 ${APP_MANIFEST_FILE}：${resolvedRoot}`)
  let manifest
  try {
    manifest = JSON.parse(fs.readFileSync(appManifestPath, 'utf8'))
  } catch (error) {
    throw new Error(`${APP_MANIFEST_FILE} 不是合法 JSON：${error.message}`)
  }
  if (manifest?.type !== 'desktop-app') {
    throw new Error(`${APP_MANIFEST_FILE} 的 type 必须为 desktop-app`)
  }

  for (const crate of RUST_CRATES) {
    const manifestPath = path.join(resolvedRoot, crate, 'Cargo.toml')
    if (!isFile(manifestPath)) throw new Error(`缺少 ${crate}/Cargo.toml：${resolvedRoot}`)
    const clippyConfigPath = path.join(resolvedRoot, crate, 'clippy.toml')
    if (!isFile(clippyConfigPath)) throw new Error(`缺少 ${crate}/clippy.toml：${resolvedRoot}`)
  }
  return { root: resolvedRoot, manifest }
}

// Windows 下 pnpm 是 .cmd 脚本，必须经由 cmd.exe 解释执行。
function resolveSpawnSpec(command, args) {
  if (process.platform === 'win32' && command === 'pnpm') {
    return {
      command: process.env.ComSpec || 'cmd.exe',
      args: ['/d', '/s', '/c', ['pnpm.cmd', ...args].map(quoteCmdArg).join(' ')],
    }
  }
  return { command, args }
}

function quoteCmdArg(value) {
  if (value === '') return '""'
  if (!/[\s"^&|<>()%!]/.test(value)) return value
  return `"${value.replaceAll('"', '""')}"`
}

function runCommand(command, args, { cwd, env = process.env }) {
  const spec = resolveSpawnSpec(command, args)
  console.log(`> ${spec.command} ${spec.args.join(' ')}`)
  const result = spawnSync(spec.command, spec.args, { cwd, env, stdio: 'inherit', shell: false })
  if (result.error) throw result.error
  return result.status ?? 1
}

/**
 * Windows 深工作树下默认 target 路径可能超过链接器可接受长度：
 * 改道系统临时目录下按仓库绝对路径哈希隔离的短目录，保证并发工作树互不踩踏。
 * 外部显式设置的 CARGO_TARGET_DIR 优先。
 */
export function resolveRustEnv(root, crate, env = process.env) {
  const resolved = { ...env }
  const targetDir = path.join(root, crate, 'target')
  if (process.platform === 'win32' && targetDir.length > TARGET_DIR_LENGTH_LIMIT && !resolved.CARGO_TARGET_DIR) {
    const rootHash = createHash('sha256').update(path.resolve(root)).digest('hex').slice(0, 12)
    resolved.CARGO_TARGET_DIR = path.join(os.tmpdir(), `qb-cargo-${rootHash}-${path.basename(crate)}`)
  }
  return resolved
}

/**
 * 仅补建 Rust 编译所需的最小占位：缺什么补什么，绝不触碰既有真实产物。
 * `tauri::generate_context!` 要求 frontendDist 存在。
 */
export function createRustPlaceholders(root) {
  const created = { files: [], dirs: [] }
  const filePath = path.join(root, 'dist', 'index.html')
  if (isFile(filePath)) return created
  const dir = path.dirname(filePath)
  const dirExisted = fs.existsSync(dir)
  fs.mkdirSync(dir, { recursive: true })
  if (!dirExisted) created.dirs.push(dir)
  fs.writeFileSync(filePath, PLACEHOLDER_INDEX_HTML)
  created.files.push(filePath)
  return created
}

function removeDirIfEmpty(dir) {
  try {
    if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir)
  } catch (error) {
    console.error(`[verify-static-lint] 清理临时目录失败：${dir}（${error.message}）`)
  }
}

/**
 * 删除本次自建的占位文件与空目录；倒序清理以便子目录先于父目录移除。
 */
export function removeRustPlaceholders(created) {
  for (const file of created.files) {
    try {
      fs.rmSync(file, { force: true })
    } catch (error) {
      console.error(`[verify-static-lint] 清理临时占位失败：${file}（${error.message}）`)
    }
  }
  for (const dir of [...created.dirs].reverse()) removeDirIfEmpty(dir)
}

function isJsonFile(entry) {
  return entry.isFile() && entry.name.endsWith('.json')
}

/**
 * 快照 gen/schemas 下的原始字节，并记录目录是否原本存在。
 */
export function snapshotSchemas(root) {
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
    snapshot.files.set(absolute, fs.readFileSync(absolute))
  }
  return snapshot
}

/**
 * 精确恢复 schema 快照：改写或删除的原始文件按字节还原，本次新生成的 JSON 直接删除；
 * 快照前不存在的目录在清空后移除。
 */
export function restoreSchemas(snapshot) {
  const { dir } = snapshot
  if (fs.existsSync(dir)) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!isJsonFile(entry)) continue
      const absolute = path.join(dir, entry.name)
      if (!snapshot.files.has(absolute)) fs.rmSync(absolute, { force: true })
    }
    for (const [absolute, original] of snapshot.files) {
      const current = fs.existsSync(absolute) ? fs.readFileSync(absolute) : null
      if (current !== null && current.equals(original)) continue
      fs.writeFileSync(absolute, original)
    }
    if (!snapshot.existed) removeDirIfEmpty(dir)
  }
  if (!snapshot.genExisted) removeDirIfEmpty(snapshot.genDir)
}

/**
 * 在零污染保护下执行 Rust 检查或测试。
 */
export function runCargo(root, crate, subcommand, extraArgs) {
  const schemaSnapshot = snapshotSchemas(root)
  let placeholders = { files: [], dirs: [] }
  try {
    placeholders = createRustPlaceholders(root)
    return runCommand(
      'cargo',
      [subcommand, '--manifest-path', path.join(crate, 'Cargo.toml'), ...extraArgs],
      { cwd: root, env: resolveRustEnv(root, crate) },
    )
  } finally {
    try {
      restoreSchemas(schemaSnapshot)
    } finally {
      removeRustPlaceholders(placeholders)
    }
  }
}

function buildSteps(root, rustTest) {
  if (rustTest) {
    return RUST_CRATES.map(crate => ({
      name: `rust-test:${path.basename(crate)}`,
      action: () => runCargo(root, crate, 'test', []),
    }))
  }
  const steps = [
    { name: 'typecheck', action: () => runCommand('pnpm', ['exec', 'tsc', '--noEmit'], { cwd: root }) },
    { name: 'eslint', action: () => runCommand('pnpm', ['exec', 'eslint', '.'], { cwd: root }) },
  ]
  for (const crate of RUST_CRATES) {
    steps.push({
      name: `clippy:${path.basename(crate)}`,
      action: () => runCargo(root, crate, 'clippy', ['--all-targets', '--', '-D', 'warnings']),
    })
  }
  return steps
}

function main() {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(`[verify-static-lint] 参数错误：${error.message}`)
    console.error(USAGE)
    process.exitCode = 2
    return
  }
  if (options.help) {
    console.log(USAGE)
    return
  }

  try {
    const { root } = assertRepoRoot(DEFAULT_ROOT)
    const steps = buildSteps(root, options.rustTest)
    let passed = 0
    for (const step of steps) {
      console.log(`[verify-static-lint] 开始：${step.name}`)
      const startedAt = process.hrtime.bigint()
      const code = step.action()
      const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1e6
      if (code !== 0) {
        console.error(`FAIL | ${step.name} | exit=${code} | ${formatMs(elapsedMs)}`)
        console.error(`[verify-static-lint] ${passed}/${steps.length} PASS | 失败于 ${step.name}`)
        process.exitCode = 1
        return
      }
      console.log(`PASS | ${step.name} | ${formatMs(elapsedMs)}`)
      passed += 1
    }
    console.log(`[verify-static-lint] ${passed}/${steps.length} PASS | root=${root}`)
  } catch (error) {
    console.error(`[verify-static-lint] 错误：${error.message}`)
    process.exitCode = 2
  }
}

function formatMs(elapsedMs) {
  return `${(elapsedMs / 1000).toFixed(2)}s`
}

const invokedDirectly = process.argv[1] !== undefined
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) main()
