// corrupt-registry：冻结损坏的 action-buttons.json 样本集。
// 每个样本按 `<主题>/<样本>/data/action-buttons.json` 分置，可直接拷贝进隔离 dataDir；
// SHA256 清单记录样本基线，负向验证要求原样零篡改。
// 纯 Node ESM，零第三方依赖。
import {
  ACTION_BUTTONS_FILE,
  BASE_TIMESTAMP,
  FAULT_DIGEST_FILE,
  SCHEMA_VERSION,
  TEXT_SELECTION_PROTOCOL,
  TEXT_SELECTION_VERSION,
} from '../constants.mjs'
import { stableJsonText } from '../deterministic.mjs'
import { buildSampleManifest } from './sample-manifest.mjs'

const TOPIC_DIR = 'corrupt-registry'

const SAMPLES = [
  {
    id: 'invalid-json',
    description: '非法 JSON 语法：action-buttons.json 在按钮数组中途截断',
    text: '{"schemaVersion": 1, "buttons": [\n  {"id": "btn-corrupt-invalid-json"\n',
  },
  {
    id: 'missing-required-fields',
    description: '缺少必填字段：按钮只有 id 与 title，反序列化必须失败',
    text: stableJsonText({
      schemaVersion: SCHEMA_VERSION,
      buttons: [
        {
          id: 'btn-corrupt-missing-fields',
          title: '缺少必填字段的按钮',
        },
      ],
    }),
  },
  {
    id: 'unsupported-schema-version',
    description: '非法 schemaVersion：版本号不受支持，反序列化后必须显式报错',
    text: stableJsonText({
      schemaVersion: 99,
      buttons: [
        {
          id: 'btn-corrupt-schema-version',
          appId: 'demo-translate',
          appName: '演示翻译',
          protocol: TEXT_SELECTION_PROTOCOL,
          version: TEXT_SELECTION_VERSION,
          actionId: 'translate',
          selectionParam: 'text',
          title: '非法版本按钮',
          icon: 'languages',
          fixedArguments: {},
          promptParameters: [],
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
    const path = `${TOPIC_DIR}/${sample.id}/data/${ACTION_BUTTONS_FILE}`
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
  description: '冻结损坏 action-buttons.json 样本（非法 JSON / 缺必填字段 / 非法 schemaVersion），附 SHA256 清单',
  build: buildCorruptRegistry,
}
