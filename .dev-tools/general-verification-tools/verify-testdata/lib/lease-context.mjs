// 租约内验证上下文：收敛 eucli-inst 注入的目录、端口与验证器自定义模式变量。
// 纯 Node ESM，零第三方依赖。
import path from 'node:path'
import { VerificationError } from '../../lib/runtime.mjs'

export const MODE_ENV = 'QUICK_BAR_VERIFY_MODE'
export const SEED_ENV = 'QUICK_BAR_TESTDATA_SEED_DIR'
export const FAULTS_DIR_ENV = 'QUICK_BAR_VERIFY_FAULTS_DIR'
export const REGISTRY_SAMPLE_ENV = 'QUICK_BAR_VERIFY_REGISTRY_SAMPLE'
export const RESULT_ENV = 'QUICK_BAR_VERIFY_RESULT_FILE'
export const RESULT_FILE_MARKER = '[verify-testdata] RESULT '
export const MANAGED_FLAG = '--managed'
export const MODES = ['showcase', 'faults']

function requireEnv(env, name) {
  const value = String(env[name] || '').trim()
  if (!value) throw new VerificationError(`缺少租约环境变量 ${name}`)
  return value
}

function optionalEnv(env, name) {
  return String(env[name] || '').trim()
}

function readPort(env, name) {
  const raw = requireEnv(env, name)
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new VerificationError(`${name} 不是合法端口：${raw}`)
  }
  return port
}

/** 从环境变量解析租约内验证上下文；showcase 与 faults 模式共用一个入口。 */
export function readLeaseContext(env = process.env) {
  const mode = requireEnv(env, MODE_ENV)
  if (!MODES.includes(mode)) {
    throw new VerificationError(`${MODE_ENV} 必须是 ${MODES.join(' / ')}：${mode}`)
  }
  const faultsDirRaw = optionalEnv(env, FAULTS_DIR_ENV)
  const registrySampleRaw = optionalEnv(env, REGISTRY_SAMPLE_ENV)
  return {
    mode,
    leaseId: requireEnv(env, 'EUCLI_INST_LEASE_ID'),
    instance: requireEnv(env, 'EUCLI_INST_INSTANCE'),
    cdpPort: readPort(env, 'EUCLI_INST_PORT_CDP'),
    dataDir: path.resolve(requireEnv(env, 'EUCLI_INST_DATA_DIR')),
    tempDir: path.resolve(requireEnv(env, 'EUCLI_INST_TEMP_DIR')),
    evidenceDir: optionalEnv(env, 'EUCLI_INST_EVIDENCE_DIR'),
    resultFile: optionalEnv(env, RESULT_ENV),
    seedDir: path.resolve(requireEnv(env, SEED_ENV)),
    faultsDir: faultsDirRaw ? path.resolve(faultsDirRaw) : '',
    registrySample: registrySampleRaw ? path.resolve(registrySampleRaw) : '',
  }
}
