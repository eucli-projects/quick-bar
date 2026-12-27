// 自隔离验证上下文：收敛 localinst 会话目录、端口与测试数据验证模式变量。
// 纯 Node ESM，零第三方依赖。
import path from 'node:path'
import { VerificationError } from '../../../common/node-desktop/runtime.mjs'

export const RESULT_FILE_MARKER = '[verify-testdata] RESULT '
export const MODES = ['showcase', 'faults']

function requireNonEmpty(value, label) {
  const text = String(value || '').trim()
  if (!text) throw new VerificationError(`缺少隔离会话参数 ${label}`)
  return text
}

function validatePort(raw, label) {
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new VerificationError(`${label} 不是合法端口（1024-65535）：${raw}`)
  }
  return port
}

/** 构建并校验自隔离测试数据验证上下文；showcase 与 faults 模式共用一个入口。 */
export function createSessionContext({
  mode,
  sessionId,
  instance,
  cdpPort,
  dataDir,
  tempDir,
  evidenceDir = '',
  seedDir,
  faultsDir = '',
  registrySample = '',
}) {
  const resolvedMode = requireNonEmpty(mode, 'mode')
  if (!MODES.includes(resolvedMode)) {
    throw new VerificationError(`mode 必须是 ${MODES.join(' / ')}：${resolvedMode}`)
  }
  return {
    mode: resolvedMode,
    sessionId: requireNonEmpty(sessionId, 'sessionId'),
    instance: requireNonEmpty(instance, 'instance'),
    cdpPort: validatePort(cdpPort, 'cdpPort'),
    dataDir: path.resolve(requireNonEmpty(dataDir, 'dataDir')),
    tempDir: path.resolve(requireNonEmpty(tempDir, 'tempDir')),
    evidenceDir: String(evidenceDir || '').trim(),
    seedDir: path.resolve(requireNonEmpty(seedDir, 'seedDir')),
    faultsDir: faultsDir ? path.resolve(faultsDir) : '',
    registrySample: registrySample ? path.resolve(registrySample) : '',
  }
}
