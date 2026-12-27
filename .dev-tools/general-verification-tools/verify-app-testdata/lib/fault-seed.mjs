// 故障验证种子组装：从冻结 faults 样本与最小健康基底拼出一份可直接灌入租约的目录。
// - data/ 使用 minimal 基底的空按钮注册表，保证应用启动时 registry.json 健康；
// - config/ 放入损坏的显示时机与结果窗配置，验证启动期安全降级；
// - 损坏 registry.json 样本单独留给内层在应用启动后注入。
// 纯 Node ESM，零第三方依赖。
import fs from 'node:fs'
import path from 'node:path'
import { VerificationError } from '../../../common/node-desktop/runtime.mjs'

export const FAULT_DISPLAY_MODE_SAMPLE = 'corrupt-config/display-mode-invalid-json/config/quick-bar-display-mode.json'
export const FAULT_RESULT_WINDOW_SAMPLE = 'corrupt-config/result-window-invalid-json/config/quick-bar-result-window.json'
export const FAULT_REGISTRY_SAMPLE = 'corrupt-registry/invalid-json/data/action-buttons.json'

export const DISPLAY_MODE_ERROR_FRAGMENT = '解析显示方式配置失败'
export const RESULT_WINDOW_ERROR_FRAGMENT = '解析结果窗设置失败'
export const REGISTRY_ERROR_FRAGMENT = '解析动作按钮数据失败'

function requireFile(filePath) {
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    throw new VerificationError(`缺少故障验证输入文件：${filePath}`)
  }
  return filePath
}

/**
 * 在 targetDir 组装故障验证种子。
 * @returns {{ seedDir: string, registrySample: string }}
 */
export function assembleFaultSeed({ faultsDir, minimalDir, targetDir }) {
  const displayModeSample = requireFile(path.join(faultsDir, FAULT_DISPLAY_MODE_SAMPLE))
  const resultWindowSample = requireFile(path.join(faultsDir, FAULT_RESULT_WINDOW_SAMPLE))
  const registrySample = requireFile(path.join(faultsDir, FAULT_REGISTRY_SAMPLE))
  const minimalData = path.join(minimalDir, 'data')
  if (!fs.existsSync(minimalData) || !fs.statSync(minimalData).isDirectory()) {
    throw new VerificationError(`缺少 minimal 基底数据目录：${minimalData}`)
  }

  fs.rmSync(targetDir, { recursive: true, force: true })
  fs.mkdirSync(path.join(targetDir, 'config'), { recursive: true })
  fs.cpSync(minimalData, path.join(targetDir, 'data'), { recursive: true })
  fs.copyFileSync(displayModeSample, path.join(targetDir, 'config', 'quick-bar-display-mode.json'))
  fs.copyFileSync(resultWindowSample, path.join(targetDir, 'config', 'quick-bar-result-window.json'))

  return { seedDir: targetDir, registrySample }
}
