// 上层场景预设：把必备基底与主题原子组合成一站式数据包。
// 纯 Node ESM，零第三方依赖。
import { STRESS_COUNT } from './constants.mjs'

export const PRESETS = [
  {
    name: 'minimal',
    description: '仅必备基底：合法元数据、空按钮注册表与隔离偏好配置',
    base: true,
    topics: [],
  },
  {
    name: 'showcase',
    description: '必备基底 + registry-buttons + preferences：界面目检与真机装载验证包',
    base: true,
    topics: ['registry-buttons', 'preferences'],
  },
  {
    name: 'stress',
    description: `必备基底 + bulk-random：固定种子批量按钮（默认 ${STRESS_COUNT} 个）的高压验证包`,
    base: true,
    topics: ['bulk-random'],
    defaultCount: STRESS_COUNT,
  },
  {
    name: 'faults',
    description: '独立故障样本集合：corrupt-registry + corrupt-config，供负向验收',
    base: false,
    topics: ['corrupt-registry', 'corrupt-config'],
  },
]

const PRESETS_BY_NAME = new Map(PRESETS.map(preset => [preset.name, preset]))

export function getPreset(name) {
  return PRESETS_BY_NAME.get(name) || null
}
