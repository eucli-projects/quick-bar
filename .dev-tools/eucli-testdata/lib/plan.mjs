// 生成计划解析：把预设、主题、种子与计数规范为可执行计划。
// 所有名字与参数在生成前校验，非法输入快速失败。
// 纯 Node ESM，零第三方依赖。
import { DEFAULT_COUNT, DEFAULT_PRESET, DEFAULT_SEED, MAX_COUNT } from './constants.mjs'
import { normalizeSeed } from './deterministic.mjs'
import { getPreset } from './presets.mjs'
import { requireTopic } from './topics/index.mjs'

export class PlanError extends Error {}

/** 把批量计数规范为 1..MAX_COUNT；非法值立即报错。 */
export function normalizeCount(raw) {
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 1 || value > MAX_COUNT) {
    throw new PlanError(`计数必须是 1-${MAX_COUNT} 之间的整数：${raw}`)
  }
  return value
}

/**
 * 解析生成计划：
 * - 未给预设与主题时使用默认预设 showcase；
 * - 预设声明基底与固定主题，显式 --topic 作为额外叠层；
 * - 只要选中了数据主题就保证必备基底存在；纯故障主题不写基底；
 * - 计数优先级：显式 --count > 预设默认计数 > 全局默认计数。
 */
export function resolvePlan({
  preset = null,
  topics = [],
  seed = DEFAULT_SEED,
  count = null,
} = {}) {
  const normalizedSeed = normalizeSeed(seed)
  const explicitCount = count === null || count === undefined ? null : normalizeCount(count)
  if (preset && !getPreset(preset)) throw new PlanError(`未知预设：${preset}`)
  if (!preset && topics.length === 0) preset = DEFAULT_PRESET

  const presetDef = preset ? getPreset(preset) : null
  const selected = []
  const seen = new Set()
  const addTopic = name => {
    if (seen.has(name)) return
    let topic
    try {
      topic = requireTopic(name)
    } catch {
      throw new PlanError(`未知主题：${name}`)
    }
    seen.add(name)
    selected.push(topic)
  }

  for (const name of presetDef ? presetDef.topics : []) addTopic(name)
  for (const name of topics) addTopic(name)
  if (selected.length === 0 && !(presetDef && presetDef.base)) {
    throw new PlanError('生成计划为空：请指定至少一个主题或预设')
  }

  const includeBase = Boolean(presetDef && presetDef.base)
    || selected.some(topic => topic.scope === 'data')
  const resolvedCount = explicitCount
    ?? (presetDef && presetDef.defaultCount)
    ?? DEFAULT_COUNT

  return {
    preset: presetDef ? presetDef.name : null,
    topics: selected.map(topic => topic.name),
    includeBase,
    seed: normalizedSeed,
    count: resolvedCount,
    bulkSelected: selected.some(topic => topic.name === 'bulk-random'),
  }
}
