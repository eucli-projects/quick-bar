// corrupt-registry：冻结损坏的 registry.json 样本集。
// 每个样本按 `<主题>/<样本>/data/registry.json` 分置，可直接拷贝进隔离 dataDir；
// SHA256 清单记录样本基线，负向验证要求原样零篡改。
// 纯 Node ESM，零第三方依赖。
import { BASE_TIMESTAMP, FAULT_DIGEST_FILE } from '../constants.mjs'
import { stableJsonText } from '../deterministic.mjs'
import { buildSampleManifest } from './sample-manifest.mjs'

const TOPIC_DIR = 'corrupt-registry'

const SAMPLES = [
  {
    id: 'invalid-json',
    description: '非法 JSON 语法：registry.json 在按钮数组中途截断',
    text: '{"buttons": [\n  {"id": "btn-corrupt-invalid-json"\n',
  },
  {
    id: 'missing-required-fields',
    description: '缺少必填字段：按钮只有 id 与 title，反序列化必须失败',
    text: stableJsonText({
      buttons: [
        {
          id: 'btn-corrupt-missing-fields',
          title: '缺少必填字段的按钮',
        },
      ],
    }),
  },
  {
    id: 'invalid-mode-enum',
    description: '非法 mode 枚举：mode 不在 direct / lazySelect 范围内',
    text: stableJsonText({
      buttons: [
        {
          id: 'btn-corrupt-invalid-mode',
          app: { id: 'demo-translate', name: '演示翻译' },
          appId: 'demo-translate',
          capabilityId: 'translate',
          title: '非法模式按钮',
          icon: 'languages',
          mode: 'unsupported-mode',
          config: {},
          configFields: [],
          enabled: true,
          createdAt: BASE_TIMESTAMP,
        },
      ],
    }),
  },
]

/** 构建 corrupt-registry 主题的冻结样本集合。 */
export function buildCorruptRegistry() {
  const files = new Map()
  const manifestEntries = []
  for (const sample of SAMPLES) {
    const path = `${TOPIC_DIR}/${sample.id}/data/registry.json`
    files.set(path, sample.text)
    manifestEntries.push({ path, description: sample.description, text: sample.text })
  }
  files.set(
    `${TOPIC_DIR}/${FAULT_DIGEST_FILE}`,
    buildSampleManifest(TOPIC_DIR, manifestEntries),
  )
  return { files }
}

export const corruptRegistryTopic = {
  name: 'corrupt-registry',
  scope: 'fault',
  description: '冻结损坏 registry.json 样本（非法 JSON / 缺必填字段 / 非法 mode），附 SHA256 清单',
  build: buildCorruptRegistry,
}
