// 主题原子注册表：每个主题独立可直调，元数据与构建函数集中登记。
// 纯 Node ESM，零第三方依赖。
import { bulkRandomTopic } from './bulk-random.mjs'
import { corruptConfigTopic } from './corrupt-config.mjs'
import { corruptRegistryTopic } from './corrupt-registry.mjs'
import { preferencesTopic } from './preferences.mjs'
import { registryButtonsTopic } from './registry-buttons.mjs'

export const TOPICS = [
  registryButtonsTopic,
  preferencesTopic,
  bulkRandomTopic,
  corruptRegistryTopic,
  corruptConfigTopic,
]

const TOPICS_BY_NAME = new Map(TOPICS.map(topic => [topic.name, topic]))

export function requireTopic(name) {
  const topic = TOPICS_BY_NAME.get(name)
  if (!topic) throw new Error(`未知主题：${name}`)
  return topic
}
