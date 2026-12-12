// registry-buttons：6 个高质量固化快捷按钮。
// 覆盖 direct / lazySelect 双形态、启用 / 停用状态、不同 Lucide 图标，
// 以及带 config / configFields 的典型场景；ID 与内容确定性固化。
// 纯 Node ESM，零第三方依赖。
import { BASE_TIMESTAMP } from '../constants.mjs'

const CREATED_AT = BASE_TIMESTAMP

/** 每个固定按钮的完整持久化结构：与 registry.rs 的 RegistryButton 对齐。 */
export const FIXED_BUTTONS = Object.freeze([
  {
    id: 'btn-fixed-translate',
    app: { id: 'demo-translate', name: '演示翻译' },
    appId: 'demo-translate',
    capabilityId: 'translate',
    title: '翻译选中文本',
    icon: 'languages',
    mode: 'direct',
    config: { target: 'zh-CN', tone: 'natural' },
    configFields: [],
    enabled: true,
    createdAt: CREATED_AT,
  },
  {
    id: 'btn-fixed-polish',
    app: { id: 'demo-writing', name: '演示写作' },
    appId: 'demo-writing',
    capabilityId: 'polish',
    title: '润色选中文本',
    icon: 'wand-sparkles',
    mode: 'direct',
    config: { style: 'concise' },
    configFields: [],
    enabled: true,
    createdAt: CREATED_AT,
  },
  {
    id: 'btn-fixed-explain',
    app: { id: 'demo-summary', name: '演示摘要' },
    appId: 'demo-summary',
    capabilityId: 'explain',
    title: '解释选中文本',
    icon: 'book-open',
    mode: 'direct',
    config: { depth: 'brief' },
    configFields: [],
    enabled: false,
    createdAt: CREATED_AT,
  },
  {
    id: 'btn-fixed-summarize',
    app: { id: 'demo-summary', name: '演示摘要' },
    appId: 'demo-summary',
    capabilityId: 'summarize',
    title: '总结选中文本',
    icon: 'file-text',
    mode: 'lazySelect',
    config: {},
    configFields: [
      {
        id: 'length',
        label: '摘要长度',
        type: 'select',
        options: ['short', 'medium', 'detailed'],
        default: 'short',
      },
    ],
    enabled: true,
    createdAt: CREATED_AT,
  },
  {
    id: 'btn-fixed-analyze-code',
    app: { id: 'demo-code', name: '演示代码' },
    appId: 'demo-code',
    capabilityId: 'analyze-code',
    title: '分析代码片段',
    icon: 'code-2',
    mode: 'lazySelect',
    config: {},
    configFields: [
      {
        id: 'targetLanguage',
        label: '目标语言',
        type: 'select',
        options: ['TypeScript', 'Python', 'Rust'],
        default: 'TypeScript',
      },
    ],
    enabled: true,
    createdAt: CREATED_AT,
  },
  {
    id: 'btn-fixed-rewrite',
    app: { id: 'demo-writing', name: '演示写作' },
    appId: 'demo-writing',
    capabilityId: 'rewrite',
    title: '改写选中文本',
    icon: 'pencil-line',
    mode: 'lazySelect',
    config: {},
    configFields: [
      {
        id: 'tone',
        label: '改写语气',
        type: 'select',
        options: ['formal', 'casual'],
        default: 'formal',
      },
    ],
    enabled: false,
    createdAt: CREATED_AT,
  },
])

/** 构建 registry-buttons 主题的一次产出。 */
export function buildRegistryButtons() {
  return {
    registryButtons: FIXED_BUTTONS.map(button => structuredClone(button)),
  }
}

export const registryButtonsTopic = {
  name: 'registry-buttons',
  scope: 'data',
  description: '6 个固化快捷按钮：direct/lazySelect 双形态、启停状态、图标与配置全覆盖',
  build: buildRegistryButtons,
}
