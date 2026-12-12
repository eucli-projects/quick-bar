// 输出目标安全校验：空路径、源码树、盘符根、系统目录、宿主机用户目录与
// 符号链接/目录联接一律立即拒绝。
// 纯 Node ESM，零第三方依赖。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url))

/** 本工具所在仓库根目录（.dev-tools/eucli-testdata/lib/paths.mjs 向上三级）。 */
export const REPO_ROOT = path.resolve(MODULE_DIR, '..', '..', '..')

/** 输出目标被拒绝时抛出的专用错误，便于 CLI 归类为参数错误。 */
export class OutDirError extends Error {}

/** quick-bar 在宿主机上的正式与开发数据目录标识。 */
const APP_DATA_IDS = ['com.fastwindow.quickbar', 'com.fastwindow.quickbar.dev']

function compareKey(value, platform) {
  const resolved = path.resolve(value)
  return platform === 'win32' ? resolved.toLowerCase() : resolved
}

/** 判断 candidate 是否等于 root 或位于 root 之内（按平台选择大小写敏感度）。 */
function isPathInsideOrEqual(candidate, root, platform = process.platform) {
  const normalizedCandidate = compareKey(candidate, platform)
  const normalizedRoot = compareKey(root, platform)
  if (normalizedCandidate === normalizedRoot) return true
  const relative = path.relative(normalizedRoot, normalizedCandidate)
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative)
}

/** 解析真实路径；目标不存在时，沿最近的存在祖先解析后补回缺失片段。 */
function realPathLoose(target) {
  let current = path.resolve(target)
  const missing = []
  for (;;) {
    try {
      const real = fs.realpathSync(current)
      return missing.length ? path.join(real, ...missing.reverse()) : real
    } catch {
      const parent = path.dirname(current)
      if (parent === current) return path.resolve(target)
      missing.push(path.basename(current))
      current = parent
    }
  }
}

/** UNC 网络路径（含 `\\\\?\\` 设备前缀）一律拒绝：数据绝不跨网络共享落盘。 */
function isUncPath(value) {
  return /^[\\/]{2}[^\\/]/.test(String(value ?? ''))
}

function windowsSystemRoots(env) {
  return [
    env.SystemRoot,
    env.windir,
    env.ProgramFiles,
    env['ProgramFiles(x86)'],
    env.ProgramW6432,
    env.ProgramData,
  ].filter(Boolean)
}

function posixSystemRoots() {
  return [
    '/etc', '/usr', '/bin', '/sbin', '/lib', '/lib64', '/boot',
    '/dev', '/proc', '/sys', '/var', '/System', '/Library',
  ]
}

/**
 * 宿主机用户数据根：
 * - APPDATA / LocalAppData / XDG 根目录本身一律拒绝；
 * - quick-bar 的应用数据子目录（正式与开发标识）同样拒绝；
 * - 其余子目录（如系统临时目录）允许，验证数据只落在租约或临时目录。
 */
function hostUserDataBases(env, homedir, platform) {
  if (platform === 'win32') {
    return [env.APPDATA, env.LOCALAPPDATA].filter(Boolean)
  }
  return [
    env.XDG_DATA_HOME || path.join(homedir, '.local', 'share'),
    env.XDG_CONFIG_HOME || path.join(homedir, '.config'),
    path.join(homedir, 'Library', 'Application Support'),
  ]
}

function assertNotInsideAny(target, roots, platform, message) {
  for (const root of roots) {
    if (isPathInsideOrEqual(target, root, platform)) {
      throw new OutDirError(`${message}：${target}`)
    }
  }
}

function assertOutsideHostUserData(target, env, homedir, platform) {
  const bases = hostUserDataBases(env, homedir, platform)
  for (const base of bases) {
    // 用户数据根「本身」拒绝；其子目录（如系统临时目录）保持可用。
    if (compareKey(base, platform) === compareKey(target, platform)) {
      throw new OutDirError(`拒绝写入宿主机用户数据目录：${target}`)
    }
  }
  const appRoots = []
  for (const base of bases) {
    for (const appId of APP_DATA_IDS) appRoots.push(path.join(base, appId))
  }
  assertNotInsideAny(target, appRoots, platform, '拒绝写入宿主机应用数据目录')
}

/**
 * 校验并返回规范化后的输出目录。
 * 只做验证，不创建任何目录；所有拒绝都必须以异常形式快速失败。
 */
export function validateOutDir(raw, {
  cwd = process.cwd(),
  repoRoot = REPO_ROOT,
  env = process.env,
  homedir = os.homedir(),
  platform = process.platform,
} = {}) {
  const rawText = String(raw ?? '').trim()
  if (!rawText) throw new OutDirError('输出目录不能为空')
  if (isUncPath(rawText)) throw new OutDirError(`拒绝使用 UNC 网络路径作为输出目录：${rawText}`)

  const resolved = path.resolve(cwd, rawText)
  if (isUncPath(resolved)) throw new OutDirError(`拒绝使用 UNC 网络路径作为输出目录：${resolved}`)

  let targetStat = null
  try {
    targetStat = fs.lstatSync(resolved)
  } catch {
    targetStat = null
  }
  if (targetStat?.isSymbolicLink()) {
    throw new OutDirError(`拒绝使用符号链接或目录联接作为输出目录：${resolved}`)
  }
  if (targetStat && !targetStat.isDirectory()) {
    throw new OutDirError(`输出目标不是目录：${resolved}`)
  }

  const real = realPathLoose(resolved)
  const repoResolved = path.resolve(repoRoot)
  const repoReal = realPathLoose(repoResolved)

  // 仓库源码树内部、仓库本身，以及包含仓库的祖先目录全部拒绝。
  for (const target of [resolved, real]) {
    if (
      isPathInsideOrEqual(target, repoResolved, platform)
      || isPathInsideOrEqual(target, repoReal, platform)
      || isPathInsideOrEqual(repoResolved, target, platform)
      || isPathInsideOrEqual(repoReal, target, platform)
    ) {
      throw new OutDirError(`拒绝在仓库源码树或包含仓库的目录内生成数据：${resolved}`)
    }
  }

  // 盘符根（Windows）或文件系统根（POSIX）。
  const parsed = path.parse(resolved)
  if (parsed.root && compareKey(parsed.root, platform) === compareKey(resolved, platform)) {
    throw new OutDirError(`拒绝使用盘符根或文件系统根作为输出目录：${resolved}`)
  }

  // 系统目录。
  const systemRoots = platform === 'win32' ? windowsSystemRoots(env) : posixSystemRoots()
  assertNotInsideAny(resolved, systemRoots, platform, '拒绝写入系统目录')
  assertNotInsideAny(real, systemRoots, platform, '拒绝写入系统目录')

  // 宿主机用户数据根与 quick-bar 应用数据目录。
  assertOutsideHostUserData(resolved, env, homedir, platform)
  assertOutsideHostUserData(real, env, homedir, platform)

  // 用户主目录本身拒绝：允许其子目录（如系统临时目录），但不允许把样本铺在 home 根。
  if (compareKey(homedir, platform) === compareKey(resolved, platform)) {
    throw new OutDirError(`拒绝使用用户主目录本身作为输出目录：${resolved}`)
  }

  return { outDir: resolved }
}
