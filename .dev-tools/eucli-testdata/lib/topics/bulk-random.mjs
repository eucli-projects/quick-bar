// bulk-random：按固定种子批量生成结构合法的合成快捷按钮。
// 同种子同参数产出完全一致；ID 与名称内嵌批次号，追加批次天然防重。
// 纯 Node ESM，零第三方依赖。
import { createRandom } from '../deterministic.mjs'

const DEMO_APPS = Object.freeze([
  { id: 'demo-translate', name: '演示翻译', capabilities: ['translate', 'polish'] },
  { id: 'demo-summary', name: '演示摘要', capabilities: ['summarize', 'explain'] },
  { id: 'demo-code', name: '演示代码', capabilities: ['analyze-code', 'rewrite'] },
  { id: 'demo-writing', name: '演示写作', capabilities: ['rewrite', 'polish'] },
])

/** 全部取自 lucide-icons 固化目录与前端 buttonIcons 的受控图标名。 */
const ICONS = Object.freeze([
  'sparkles',
  'message-square',
  'book-open',
  'pencil-line',
  'languages',
  'search',
  'brain-circuit',
  'code-2',
  'file-text',
  'zap',
  'star',
  'wand-sparkles',
  'clipboard-list',
  'globe',
  'mail',
  'chart-bar',
  'shield-check',
  'link-2',
  'activity',
])

const TARGET_LANGUAGES = Object.freeze(['zh-CN', 'en-US', 'ja-JP'])
const TONES = Object.freeze(['natural', 'formal', 'concise'])
const VARIANT_OPTIONS = Object.freeze(['A', 'B', 'C'])

const BASE_TIME_MS = Date.UTC(2026, 0, 1)

function buildButton({ rng, seed, batch, index }) {
  const app = rng.pick(DEMO_APPS)
  const capabilityId = rng.pick(app.capabilities)
  const mode = rng.bool(0.5) ? 'direct' : 'lazySelect'
  const enabled = rng.bool(0.75)
  const icon = rng.pick(ICONS)
  const ordinal = String(index + 1).padStart(3, '0')
  const title = `批量合成按钮 B${batch} #${ordinal}`
  const id = `btn-bulk-${seed.toString(16)}-b${batch}-${ordinal}`
  const direction = mode === 'direct'
    ? {
        config: {
          target: rng.pick(TARGET_LANGUAGES),
          tone: rng.pick(TONES),
        },
        configFields: [],
      }
    : {
        config: {},
        configFields: [
          {
            id: 'variant',
            label: '输出变体',
            type: 'select',
            options: [...VARIANT_OPTIONS],
            default: rng.pick(VARIANT_OPTIONS),
          },
        ],
      }

  return {
    id,
    app: { id: app.id, name: app.name },
    appId: app.id,
    capabilityId,
    title,
    icon,
    mode,
    ...direction,
    enabled,
    createdAt: new Date(BASE_TIME_MS - (batch * 100_000 + index) * 1_000).toISOString(),
  }
}

/** 构建 bulk-random 主题的一次产出。 */
export function buildBulkRandom({ seed, count, batch }) {
  const rng = createRandom(seed)
  const registryButtons = []
  for (let index = 0; index < count; index += 1) {
    registryButtons.push(buildButton({ rng, seed, batch, index }))
  }
  return { registryButtons }
}

export const bulkRandomTopic = {
  name: 'bulk-random',
  scope: 'data',
  description: '固定种子批量合成快捷按钮：默认 20 个，stress 预设 60 个，批次追加防重',
  build: buildBulkRandom,
}
