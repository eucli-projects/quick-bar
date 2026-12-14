// registry-buttons：6 个高质量固化快捷按钮。
// 覆盖直接执行 / 固定+临时 / 临时填写三种形态、启用 / 停用状态、不同 Lucide 图标，
// 与新版 text-selection.actions@1.0.0 action-buttons.json 契约对齐；ID 与内容确定性固化。
// 纯 Node ESM，零第三方依赖。
import {
  BASE_TIMESTAMP,
  TEXT_SELECTION_PROTOCOL,
  TEXT_SELECTION_VERSION,
} from '../constants.mjs'

const CREATED_AT = BASE_TIMESTAMP

/** 每个固定按钮的完整持久化结构：与 action_buttons.rs 的 ActionButton 对齐。 */
export const FIXED_BUTTONS = Object.freeze([
  {
    id: 'btn-fixed-translate',
    appId: 'demo-translate',
    appName: '演示翻译',
    protocol: TEXT_SELECTION_PROTOCOL,
    version: TEXT_SELECTION_VERSION,
    actionId: 'translate',
    selectionParam: 'text',
    title: '翻译选中文本',
    icon: 'languages',
    fixedArguments: { target: 'zh-CN', tone: 'natural' },
    promptParameters: [],
    enabled: true,
    createdAt: CREATED_AT,
  },
  {
    id: 'btn-fixed-polish',
    appId: 'demo-writing',
    appName: '演示写作',
    protocol: TEXT_SELECTION_PROTOCOL,
    version: TEXT_SELECTION_VERSION,
    actionId: 'polish',
    selectionParam: 'text',
    title: '润色选中文本',
    icon: 'wand-sparkles',
    fixedArguments: { style: 'concise' },
    promptParameters: [],
    enabled: true,
    createdAt: CREATED_AT,
  },
  {
    id: 'btn-fixed-explain',
    appId: 'demo-summary',
    appName: '演示摘要',
    protocol: TEXT_SELECTION_PROTOCOL,
    version: TEXT_SELECTION_VERSION,
    actionId: 'explain',
    selectionParam: 'text',
    title: '解释选中文本',
    icon: 'book-open',
    fixedArguments: { depth: 'brief' },
    promptParameters: [],
    enabled: false,
    createdAt: CREATED_AT,
  },
  {
    id: 'btn-fixed-summarize',
    appId: 'demo-summary',
    appName: '演示摘要',
    protocol: TEXT_SELECTION_PROTOCOL,
    version: TEXT_SELECTION_VERSION,
    actionId: 'summarize',
    selectionParam: 'text',
    title: '总结选中文本',
    icon: 'file-text',
    fixedArguments: { format: 'bullet' },
    promptParameters: [
      {
        name: 'length',
        label: '摘要长度',
        type: 'string',
        required: true,
        default: 'short',
        valueSource: {
          kind: 'static',
          options: [
            { value: 'short', label: '简短' },
            { value: 'medium', label: '适中' },
            { value: 'detailed', label: '详细' },
          ],
        },
      },
    ],
    enabled: true,
    createdAt: CREATED_AT,
  },
  {
    id: 'btn-fixed-analyze-code',
    appId: 'demo-code',
    appName: '演示代码',
    protocol: TEXT_SELECTION_PROTOCOL,
    version: TEXT_SELECTION_VERSION,
    actionId: 'analyze-code',
    selectionParam: 'text',
    title: '分析代码片段',
    icon: 'code-2',
    fixedArguments: {},
    promptParameters: [
      {
        name: 'targetLanguage',
        label: '目标语言',
        type: 'string',
        required: true,
        default: 'TypeScript',
        valueSource: {
          kind: 'static',
          options: [
            { value: 'TypeScript', label: 'TypeScript' },
            { value: 'Python', label: 'Python' },
            { value: 'Rust', label: 'Rust' },
          ],
        },
      },
    ],
    enabled: true,
    createdAt: CREATED_AT,
  },
  {
    id: 'btn-fixed-rewrite',
    appId: 'demo-writing',
    appName: '演示写作',
    protocol: TEXT_SELECTION_PROTOCOL,
    version: TEXT_SELECTION_VERSION,
    actionId: 'rewrite',
    selectionParam: 'text',
    title: '改写选中文本',
    icon: 'pencil-line',
    fixedArguments: {},
    promptParameters: [
      {
        name: 'tone',
        label: '改写语气',
        type: 'string',
        required: true,
        default: 'formal',
        valueSource: {
          kind: 'static',
          options: [
            { value: 'formal', label: '正式' },
            { value: 'casual', label: '轻松' },
          ],
        },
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
  description: '6 个固化快捷按钮：直接/固定+临时/临时填写三形态、启停状态与新版协议契约全覆盖',
  build: buildRegistryButtons,
}
