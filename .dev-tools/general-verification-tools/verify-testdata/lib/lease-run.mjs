// 真实静默桌面档租约运行：以指定测试数据种子执行一次 eucli-inst run，
// 并在租约回收后核验进程、端口、本次租约与租约目录引用全部退净。
// 纯 Node ESM，零第三方依赖。
import fs from 'node:fs'
import process from 'node:process'
import {
  VerificationError,
  assertLeaseReleased,
  createRunResultFile,
  pass,
  readRunResult,
  removeRunResult,
  runEucliInst,
} from '../../lib/runtime.mjs'
import { isProcessAlive, processesMentioning, waitForPortClosed } from '../../lib/process-probe.mjs'
import {
  FAULTS_DIR_ENV,
  MANAGED_FLAG,
  MODE_ENV,
  REGISTRY_SAMPLE_ENV,
  RESULT_ENV,
  SEED_ENV,
} from './lease-context.mjs'

export const MANIFEST_PATH = 'launch/eucli-inst-desktop.toml'
const DEFAULT_TIMEOUT_MS = 900_000

/**
 * 在桌面清单租约内执行一次内层验证，并核验本次租约完整回收。
 * @returns {Promise<object>} 内层结果（含 leaseId / cdpPort / tempDir 等）
 */
export async function runManagedLease({
  repoRoot,
  scriptPath,
  appBinary,
  mode,
  seedDir,
  faultsDir = '',
  registrySample = '',
  log = () => {},
}) {
  const resultFile = createRunResultFile(`quick-bar-testdata-${mode}`)
  const env = {
    ...process.env,
    [MODE_ENV]: mode,
    [SEED_ENV]: seedDir,
    [RESULT_ENV]: resultFile,
  }
  if (faultsDir) env[FAULTS_DIR_ENV] = faultsDir
  if (registrySample) env[REGISTRY_SAMPLE_ENV] = registrySample

  try {
    log(`启动 eucli-inst 租约（${mode}）：${MANIFEST_PATH}`)
    const result = runEucliInst(
      [
        'run', '--repo', repoRoot, '--manifest', MANIFEST_PATH,
        '--profile', 'testdata',
        '--ttl', '600',
        '--var', `app_binary=${appBinary}`,
        '--var', `testdata_seed_dir=${seedDir}`,
        '--', process.execPath, scriptPath, MANAGED_FLAG,
      ],
      { cwd: repoRoot, env, timeoutMs: DEFAULT_TIMEOUT_MS },
    )
    const inner = fs.existsSync(resultFile) ? readRunResult(resultFile) : null
    if (result.status !== 0) {
      throw new VerificationError(
        `eucli-inst run 失败（退出码 ${result.status ?? 'null'}）${inner?.error ? `：${inner.error}` : ''}`,
      )
    }
    if (!inner || inner.ok !== true) throw new VerificationError('内层验证未留下成功结果')
    pass('eucli-inst run exit', `0 (${mode})`)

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

    return inner
  } finally {
    removeRunResult(resultFile)
  }
}
