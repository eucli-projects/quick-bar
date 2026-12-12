// 生成器编排：解析预设/主题为计划，合并必备基底与主题产出并统一落盘。
// 纯 Node ESM，零第三方依赖。
import {
  DEFAULT_COUNT,
  DEFAULT_PRESET,
  DEFAULT_SEED,
  SCHEMA_VERSION,
} from './constants.mjs'
import { PlanError } from './plan.mjs'
import { PRESETS } from './presets.mjs'
import { DataStore, prepareOutputDir } from './store.mjs'
import { TOPICS, requireTopic } from './topics/index.mjs'

/** 生成数据目录；返回可直接打印或 JSON 序列化的结果摘要。 */
export function generate({ outDir, plan, append = false, reset = false }) {
  if (!plan || typeof plan !== 'object') throw new PlanError('缺少生成计划')
  const prepared = prepareOutputDir(outDir, { append, reset })
  const store = prepared.append ? DataStore.forAppend(outDir) : DataStore.fresh(outDir)
  const batches = prepared.append ? (store.marker?.batches || 0) + 1 : 1

  if (plan.includeBase) store.applyBase()
  for (const name of plan.topics) {
    const topic = requireTopic(name)
    const result = topic.build({ seed: plan.seed, count: plan.count, batch: batches })
    if (result.registryButtons) store.mergeRegistry(result.registryButtons)
    if (result.configFiles) store.applyConfigs(result.configFiles)
    if (result.files) store.registerFiles(result.files)
  }

  if (!store.dataEnabled && store.extraFiles.size === 0) {
    throw new PlanError('生成计划没有产出任何数据或样本文件')
  }

  return {
    ok: true,
    plan: {
      preset: plan.preset,
      topics: [...plan.topics],
      includeBase: plan.includeBase,
      seed: plan.seed,
      count: plan.count,
    },
    append: prepared.append,
    reset: Boolean(reset),
    ...store.write({ plan, batches }),
  }
}

/** 能力清单：供 `list` 子命令与测试消费。 */
export function listCapabilities() {
  return {
    generator: 'eucli-testdata',
    schemaVersion: SCHEMA_VERSION,
    defaults: {
      preset: DEFAULT_PRESET,
      seed: DEFAULT_SEED,
      count: DEFAULT_COUNT,
    },
    presets: PRESETS.map(preset => ({
      name: preset.name,
      description: preset.description,
      base: preset.base,
      topics: [...preset.topics],
      defaultCount: preset.defaultCount ?? null,
    })),
    topics: TOPICS.map(topic => ({
      name: topic.name,
      scope: topic.scope,
      description: topic.description,
    })),
  }
}
