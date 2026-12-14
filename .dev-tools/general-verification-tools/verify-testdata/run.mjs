#!/usr/bin/env node
/**
 * verify-testdata：测试数据端到端验证原子。
 *
 * 外层（默认）：
 *   1. 按需构建前端产物与 release `quick-bar.exe`；
 *   2. 在系统临时目录完成生成器契约自检（清单、4 预设、确定性、防重追加、
 *      陌生目录拒收与全部非法路径退出码 2）；
 *   3. 以 `eucli-inst run --manifest launch/eucli-inst-desktop.toml` 跑两次隔离租约：
 *      showcase（真实静默桌面装载核验）与 faults（损坏偏好降级 + 损坏 registry 报错）；
 *   4. 核验冻结样本 SHA256 零篡改、健康 showcase 完好、源码工作区前后一致。
 *
 * 内层（--managed）：由租约清单托管，按 QUICK_BAR_VERIFY_MODE 执行专项核验。
 *
 * 纯 Node ESM，零第三方依赖。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { digestTree } from '../../eucli-testdata/lib/fs-utils.mjs'
import { ensureDesktopBinary, resolveDesktopBinaryPaths } from '../lib/desktop-binary.mjs'
import {
  VerificationError,
  assertGitStatusUnchanged,
  assertNodeModules,
  assertRepoRoot,
  captureGitStatus,
  fail,
  isFile,
  pass,
} from '../lib/runtime.mjs'
import { assembleFaultSeed } from './lib/fault-seed.mjs'
import { runGeneratorChecks } from './lib/generator-checks.mjs'
import { MANAGED_FLAG, RESULT_FILE_MARKER } from './lib/lease-context.mjs'
import { runManagedLease } from './lib/lease-run.mjs'
import { verifyInsideLease } from './lib/managed-verify.mjs'

const SCRIPT_PATH = fileURLToPath(import.meta.url)
const USAGE = `用法：node .dev-tools/general-verification-tools/verify-testdata/run.mjs [选项]

选项：
  --skip-build  仅使用已有 release 桌面二进制，缺失时直接失败
  -h, --help    显示本帮助

流程：
  1. 系统临时目录内自检生成器（清单 / 4 预设 / 确定性 / 防重追加 / 安全重置 / 非法路径）；
  2. eucli-inst 桌面租约内灌入 showcase，核验后台 registry.list、按钮管理页 DOM、
     设置页结果窗偏好与隔离数据目录，要求 0 可见窗口、0 console.error、0 pageerror；
  3. 第二个隔离租约灌入 faults，核验损坏偏好安全降级、损坏 registry.json 明确报错且原样保留；
  4. 核验冻结样本 SHA256 零篡改、租约释放、端口关闭与源码树零污染。

退出码：全部通过 0，验证失败 1，参数或环境错误 2。`

const RESULT_MARKER = RESULT_FILE_MARKER

/** 解析命令行参数；未知参数快速失败。 */
export function parseArgs(argv) {
  const options = { skipBuild: false, help: false }
  for (const token of argv) {
    if (token === '--skip-build') {
      options.skipBuild = true
      continue
    }
    if (token === '-h' || token === '--help') {
      options.help = true
      continue
    }
    throw new VerificationError(`未知参数：${token}`)
  }
  return options
}

function log(message) {
  console.log(`[verify-testdata] ${message}`)
}

function printChecks(checks) {
  for (const check of checks) {
    console.log(`${check.ok ? 'PASS' : 'FAIL'} | ${check.name}${check.detail ? ` | ${check.detail}` : ''}`)
  }
}

function ensureBinary(root, { skipBuild }) {
  if (!skipBuild) return ensureDesktopBinary(root)
  const paths = resolveDesktopBinaryPaths(root)
  if (!isFile(paths.binaryPath)) {
    throw new VerificationError(`--skip-build 但缺少桌面二进制：${paths.binaryPath}`)
  }
  if (!isFile(paths.distIndex)) {
    throw new VerificationError(`--skip-build 但缺少前端产物：${paths.distIndex}`)
  }
  return paths
}

async function removeTempDir(tempRoot) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true })
    } catch {
      // 浏览器或文件句柄尚未释放，稍后重试。
    }
    if (!fs.existsSync(tempRoot)) return true
    await new Promise(resolve => setTimeout(resolve, 150))
  }
  return !fs.existsSync(tempRoot)
}

function assertFrozenSamples({ showcaseDir, faultsDir, showcaseDigest, faultsDigest }) {
  if (digestTree(showcaseDir).digest !== showcaseDigest) {
    throw new VerificationError('健康 showcase 样本在验证期间被改写')
  }
  if (digestTree(faultsDir).digest !== faultsDigest) {
    throw new VerificationError('faults 冻结样本在验证期间被改写（SHA256 基线不一致）')
  }
  const registryDoc = JSON.parse(fs.readFileSync(path.join(showcaseDir, 'data', 'action-buttons.json'), 'utf8'))
  if (!Array.isArray(registryDoc.buttons) || registryDoc.buttons.length !== 6) {
    throw new VerificationError('健康 showcase 的固化按钮集合不完整')
  }
  pass('frozen samples untouched', `showcase=${showcaseDigest.slice(0, 12)} faults=${faultsDigest.slice(0, 12)}`)
}

async function runOuter(options) {
  const startedAt = Date.now()
  let root
  try {
    root = assertRepoRoot(path.dirname(SCRIPT_PATH))
    assertNodeModules(root)
  } catch (error) {
    fail('verify-testdata', error)
    process.exitCode = 2
    return
  }

  const binaries = ensureBinary(root, options)
  log(`桌面二进制：${binaries.binaryPath}`)
  const before = captureGitStatus(root)
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-testdata-'))
  const summary = { generator: null, showcase: null, faults: null }
  let failure = null
  try {
    summary.generator = runGeneratorChecks({ tempRoot, repoRoot: root, log })
    printChecks(summary.generator.checks)
    log('生成器契约自检全部通过')

    const showcaseDigest = digestTree(summary.generator.showcaseDir).digest
    const faultsDigest = digestTree(summary.generator.faultsDir).digest
    log(`冻结样本基线：showcase=${showcaseDigest.slice(0, 12)} faults=${faultsDigest.slice(0, 12)}`)

    const faultSeed = assembleFaultSeed({
      faultsDir: summary.generator.faultsDir,
      minimalDir: summary.generator.minimalDir,
      targetDir: path.join(tempRoot, 'faults-live'),
    })

    summary.showcase = await runManagedLease({
      repoRoot: root,
      scriptPath: SCRIPT_PATH,
      appBinary: binaries.binaryPath,
      mode: 'showcase',
      seedDir: summary.generator.showcaseDir,
      log,
    })
    log('showcase 实机装载验证通过')

    summary.faults = await runManagedLease({
      repoRoot: root,
      scriptPath: SCRIPT_PATH,
      appBinary: binaries.binaryPath,
      mode: 'faults',
      seedDir: faultSeed.seedDir,
      faultsDir: summary.generator.faultsDir,
      registrySample: faultSeed.registrySample,
      log,
    })
    log('faults 故障降级验证通过')

    assertFrozenSamples({
      showcaseDir: summary.generator.showcaseDir,
      faultsDir: summary.generator.faultsDir,
      showcaseDigest,
      faultsDigest,
    })

    const after = captureGitStatus(root)
    assertGitStatusUnchanged(before, after, '测试数据实机验证')
    pass('source tree untouched', 'git status identical')
  } catch (error) {
    failure = error instanceof Error ? error : new VerificationError(String(error))
  }

  if (!(await removeTempDir(tempRoot))) {
    failure = failure || new VerificationError(`临时目录未清理：${tempRoot}`)
  } else {
    log(`临时目录已清理：${tempRoot}`)
  }

  const payload = {
    ok: failure === null,
    startedAt: new Date(startedAt).toISOString(),
    durationMs: Date.now() - startedAt,
    generator: summary.generator
      ? { showcaseDir: summary.generator.showcaseDir, checks: summary.generator.checks.length }
      : null,
    showcase: summary.showcase
      ? {
          leaseId: summary.showcase.leaseId,
          cdpPort: summary.showcase.cdpPort,
          checks: summary.showcase.checks,
          evidencePath: summary.showcase.evidencePath ?? null,
        }
      : null,
    faults: summary.faults
      ? {
          leaseId: summary.faults.leaseId,
          cdpPort: summary.faults.cdpPort,
          checks: summary.faults.checks,
          evidencePath: summary.faults.evidencePath ?? null,
        }
      : null,
    error: failure ? failure.message : null,
  }

  if (failure) {
    console.error(`[verify-testdata] FAIL | ${failure.message}`)
    process.stdout.write(`${RESULT_MARKER}${JSON.stringify(payload)}\n`)
    process.exitCode = 1
    return
  }

  console.log('PASS | 生成器自检 | showcase 实机装载 | faults 负向核验 | 样本零篡改 | 源码仓零污染')
  log(`ALL PASS | duration=${Date.now() - startedAt}ms`)
  process.stdout.write(`${RESULT_MARKER}${JSON.stringify(payload)}\n`)
}

async function main() {
  if (process.argv.includes(MANAGED_FLAG)) {
    await verifyInsideLease(Date.now())
    return
  }

  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(`[verify-testdata] 参数错误：${error.message}`)
    console.error(USAGE)
    process.exitCode = 2
    return
  }
  if (options.help) {
    console.log(USAGE)
    return
  }

  await runOuter(options)
}

const invokedDirectly = process.argv[1] !== undefined
  && path.resolve(process.argv[1]) === SCRIPT_PATH
if (invokedDirectly) {
  main().catch(error => {
    fail('verify-testdata', error)
    process.exitCode = 1
  })
}
