// corrupt-config：冻结损坏的偏好配置样本集。
// 每个样本按 `<主题>/<样本>/config/` 分置，覆盖显示时机、结果窗与快捷键三类配置；
// SHA256 清单记录样本基线，负向验证要求原样零篡改。
// 纯 Node ESM，零第三方依赖。
import {
  DISPLAY_MODE_FILE,
  FAULT_DIGEST_FILE,
  RESULT_WINDOW_FILE,
  SHORTCUT_FILE,
} from '../constants.mjs'
import { stableJsonText } from '../deterministic.mjs'
import { buildSampleManifest } from './sample-manifest.mjs'

const TOPIC_DIR = 'corrupt-config'

const SAMPLES = [
  {
    id: 'display-mode-invalid-json',
    file: DISPLAY_MODE_FILE,
    description: '非法 JSON 语法：显示时机配置在 mode 值中途截断',
    text: '{"mode": "shortcut"\n',
  },
  {
    id: 'display-mode-invalid-enum',
    file: DISPLAY_MODE_FILE,
    description: '非法 mode 枚举：显示时机只接受 shortcut / automatic',
    text: stableJsonText({ mode: 'scheduled' }),
  },
  {
    id: 'result-window-invalid-json',
    file: RESULT_WINDOW_FILE,
    description: '非法 JSON 语法：结果窗配置在 displayMode 值中途截断',
    text: '{"displayMode": "fixed",\n',
  },
  {
    id: 'result-window-invalid-enum',
    file: RESULT_WINDOW_FILE,
    description: '非法 displayMode 枚举：结果窗位置只接受 near-selection / fixed',
    text: stableJsonText({ displayMode: 'floating', closeMode: 'manual', bounds: null }),
  },
  {
    id: 'result-window-out-of-range-bounds',
    file: RESULT_WINDOW_FILE,
    description: '越界窗口尺寸：宽高低于最小阈值，读取时必须安全丢弃 bounds',
    text: stableJsonText({
      displayMode: 'fixed',
      closeMode: 'hide-on-blur',
      bounds: { x: 0, y: 0, width: 120, height: 90 },
    }),
  },
  {
    id: 'shortcut-without-modifier',
    file: SHORTCUT_FILE,
    description: '无修饰键快捷键：只写 F12，注册前必须被拒绝',
    text: stableJsonText({ shortcut: 'F12' }),
  },
]

/** 构建 corrupt-config 主题的冻结样本集合。 */
export function buildCorruptConfig() {
  const files = new Map()
  const manifestEntries = []
  for (const sample of SAMPLES) {
    const path = `${TOPIC_DIR}/${sample.id}/config/${sample.file}`
    files.set(path, sample.text)
    manifestEntries.push({ path, description: sample.description, text: sample.text })
  }
  files.set(
    `${TOPIC_DIR}/${FAULT_DIGEST_FILE}`,
    buildSampleManifest(TOPIC_DIR, manifestEntries),
  )
  return { files }
}

export const corruptConfigTopic = {
  name: 'corrupt-config',
  scope: 'fault',
  description: '冻结损坏偏好配置（显示时机 / 结果窗 / 快捷键非法值与越界尺寸），附 SHA256 清单',
  build: buildCorruptConfig,
}
