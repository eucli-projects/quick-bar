// 故障样本 SHA256 清单：记录每个冻结样本的路径、大小与内容摘要，
// 供负向验证在拷贝前后确认样本零篡改。
// 纯 Node ESM，零第三方依赖。
import { GENERATOR_NAME } from '../constants.mjs'
import { sha256Hex, stableJsonText } from '../deterministic.mjs'

/**
 * @param {string} topicName
 * @param {Array<{ path: string, description: string, text: string }>} samples 路径相对输出根目录
 * @returns {string} 稳定格式的清单 JSON 文本
 */
export function buildSampleManifest(topicName, samples) {
  const entries = samples
    .map(sample => {
      const bytes = Buffer.from(sample.text, 'utf8')
      return {
        path: sample.path,
        description: sample.description,
        sha256: sha256Hex(bytes),
        size: bytes.length,
      }
    })
    .sort((left, right) => left.path.localeCompare(right.path, 'en'))
  const digest = sha256Hex(
    entries.map(entry => `${entry.path}\0${entry.sha256}`).join('\n'),
  )
  return stableJsonText({
    generator: GENERATOR_NAME,
    topic: topicName,
    digest,
    samples: entries,
  })
}
