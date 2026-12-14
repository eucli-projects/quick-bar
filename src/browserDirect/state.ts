/**
 * 浏览器直连档的内存态确定性夹具。
 *
 * 只在 Vite 浏览器直连服务里替换 `@tauri-apps/*`，正式 Tauri 运行不加载本模块。
 * 状态机覆盖主管理视图与结果弹窗视图依赖的全部新版协议命令，保证界面链路可被真实驱动。
 */
import type { ActionDescriptor, ActionOptionItem, ParameterDescriptor } from '../actionParameters'
import { TEXT_SELECTION_PROTOCOL } from '../serviceCatalog'
import type {
  ActionButton,
  DataDirStatus,
  FwLaunchInfo,
  ResultPopupPayload,
  ResultWindowCloseMode,
  ResultWindowDisplayMode,
  ResultWindowPreferencesStatus,
  ShortcutStatus,
  ToolbarDisplayMode,
  ToolbarDisplayModeStatus,
} from '../types'

export type BrowserDirectEventListener = (payload: unknown) => void

const DATA_DIR = 'C:/eucli-inst/quick-bar-browser-direct/data'
const FIXED_TIME = '2026-01-02T03:04:05.000Z'
const LAUNCH_INFO: FwLaunchInfo = { launched: false, standalone: true, mode: 'standalone' }

const DEMO_PROVIDERS = [
  {
    appId: 'demo-app',
    name: '演示应用',
    versions: ['1.0.0'],
  },
]

const TRANSLATE_PARAMS: ParameterDescriptor[] = [
  {
    name: 'text',
    label: '待翻译文本',
    type: 'string',
    required: true,
    valueSource: { kind: 'free' },
  },
  {
    name: 'targetLang',
    label: '目标语言',
    type: 'string',
    required: true,
    valueSource: {
      kind: 'dynamic',
      dependsOn: [],
      supportsSearch: true,
      supportsPagination: true,
    },
  },
]

const DEMO_ACTIONS: ActionDescriptor[] = [
  {
    id: 'translate',
    name: '文本翻译',
    description: '把选中文本翻译成目标语言。',
    selectionParam: 'text',
    parameters: TRANSLATE_PARAMS,
    output: {
      hasData: true,
      textOptional: true,
      description: '返回翻译动作 ID 与结果元数据',
      schema: {
        type: 'object',
        required: ['actionId'],
        properties: {
          actionId: { type: 'string' },
        },
      },
    },
  },
  {
    id: 'summarize',
    name: '文本总结',
    description: '把选中文本压缩成一句话。',
    selectionParam: 'text',
    parameters: [
      {
        name: 'text',
        label: '待总结文本',
        type: 'string',
        required: true,
        valueSource: { kind: 'free' },
      },
    ],
    output: { hasData: false, textOptional: true },
  },
]

const DEMO_OPTIONS: Record<string, ActionOptionItem[]> = {
  'translate:targetLang': [
    { value: 'zh-CN', label: '简体中文' },
    { value: 'en', label: 'English' },
    { value: 'ja', label: '日本語' },
    { value: 'fr', label: 'Français' },
  ],
}

function initialButtons(): ActionButton[] {
  return [
    {
      id: 'browser-button-1',
      appId: 'demo-app',
      appName: '演示应用',
      protocol: TEXT_SELECTION_PROTOCOL,
      version: '1.0.0',
      actionId: 'translate',
      selectionParam: 'text',
      title: '翻译选中文本',
      icon: 'languages',
      fixedArguments: { targetLang: 'zh-CN' },
      promptParameters: [],
      enabled: true,
      createdAt: FIXED_TIME,
    },
    {
      id: 'browser-button-2',
      appId: 'demo-app',
      appName: '演示应用',
      protocol: TEXT_SELECTION_PROTOCOL,
      version: '1.0.0',
      actionId: 'translate',
      selectionParam: 'text',
      title: '临时选语言翻译',
      icon: 'file-text',
      fixedArguments: {},
      promptParameters: [structuredClone(TRANSLATE_PARAMS[1])],
      enabled: true,
      createdAt: FIXED_TIME,
    },
  ]
}

function initialResult(): ResultPopupPayload {
  return {
    title: '翻译结果',
    status: 'done',
    text: '浏览器直连结果：Quick Bar 已完成一次翻译。',
  }
}

export class BrowserDirectState {
  private displayMode: ToolbarDisplayMode = 'shortcut'
  private shortcut = 'Control+Alt+Shift+F12'
  private resultWindowDisplayMode: ResultWindowDisplayMode = 'near-selection'
  private resultWindowCloseMode: ResultWindowCloseMode = 'manual'
  private buttons = initialButtons()
  private result = initialResult()
  private nextButtonId = 3
  private readonly listeners = new Map<string, Set<BrowserDirectEventListener>>()

  listen(event: string, listener: BrowserDirectEventListener): () => void {
    const listeners = this.listeners.get(event) ?? new Set<BrowserDirectEventListener>()
    listeners.add(listener)
    this.listeners.set(event, listeners)
    return () => {
      listeners.delete(listener)
    }
  }

  private emit(event: string, payload: unknown): void {
    for (const listener of this.listeners.get(event) ?? []) listener(payload)
  }

  invoke<T>(command: string, args: Record<string, unknown> = {}): Promise<T> {
    try {
      return Promise.resolve(this.dispatch(command, args) as T)
    } catch (error) {
      return Promise.reject(error)
    }
  }

  private dispatch(command: string, args: Record<string, unknown>): unknown {
    switch (command) {
      case 'quick_bar_app_ready':
      case 'hide_to_tray':
      case 'quick_bar_result_popup_ready':
      case 'quick_bar_result_drag_started':
        return undefined
      case 'fw_launch_info':
        return { ...LAUNCH_INFO }
      case 'fw_initial_command':
      case 'pick_data_dir':
        return null
      case 'restart_backend':
      case 'data_dir_status':
        return this.dataDirStatus()
      case 'quick_bar_shortcut_status':
        return this.shortcutStatus()
      case 'quick_bar_display_mode_status':
        return this.displayModeStatus()
      case 'quick_bar_result_window_preferences':
        return this.preferencesStatus()
      case 'set_quick_bar_shortcut': {
        const shortcut = String(args.shortcut ?? '').trim()
        if (!shortcut) throw new Error('快捷键不能为空')
        this.shortcut = shortcut
        return this.shortcutStatus()
      }
      case 'set_quick_bar_display_mode':
        this.displayMode = parseDisplayMode(args.mode)
        return this.displayModeStatus()
      case 'set_quick_bar_result_window_preferences': {
        const displayMode = parseResultWindowDisplayMode(args.displayMode)
        const closeMode = parseResultWindowCloseMode(args.closeMode)
        this.resultWindowDisplayMode = displayMode
        this.resultWindowCloseMode = closeMode
        return this.preferencesStatus()
      }
      case 'quick_bar_backend_request':
        return this.dispatchBackend(String(args.method ?? ''), asRecord(args.params))
      case 'quick_bar_result_payload':
        return structuredClone(this.result)
      case 'hide_quick_bar_result_popup':
        this.emit('quick-bar-result-visibility', { visible: false })
        return undefined
      case 'show_quick_bar_result_popup': {
        this.result = { title: String(args.title ?? '').trim(), status: 'loading' }
        this.emit('quick-bar-result', structuredClone(this.result))
        this.emit('quick-bar-result-visibility', { visible: true })
        return undefined
      }
      case 'update_quick_bar_result_popup': {
        const payload = asResultPayload(args.payload)
        this.result = payload
        this.emit('quick-bar-result', structuredClone(payload))
        return undefined
      }
      default:
        throw new Error(`浏览器直连未实现命令: ${command}`)
    }
  }

  private dispatchBackend(method: string, params: Record<string, unknown>): unknown {
    switch (method) {
      case 'quickBar.health':
        return { ok: true, dataDir: DATA_DIR, time: FIXED_TIME }
      case 'quickBar.buttons.list':
        return this.buttons.map(button => structuredClone(button))
      case 'quickBar.buttons.add':
        return this.addButton(params)
      case 'quickBar.buttons.update':
        return this.updateButton(params)
      case 'quickBar.buttons.remove':
        return this.removeButton(params)
      case 'quickBar.services.discover':
        return {
          protocol: String(params.protocol || TEXT_SELECTION_PROTOCOL),
          providers: DEMO_PROVIDERS.map(provider => structuredClone(provider)),
          errors: [],
        }
      case 'quickBar.services.listActions':
        return {
          protocol: String(params.protocol || TEXT_SELECTION_PROTOCOL),
          version: String(params.version || '1.0.0'),
          actions: DEMO_ACTIONS.map(action => structuredClone(action)),
        }
      case 'quickBar.services.queryOptions': {
        const key = `${String(params.actionId ?? '')}:${String(params.parameter ?? '')}`
        const allOptions = DEMO_OPTIONS[key]
        if (!allOptions) throw new Error(`未知动态选项: ${key}`)
        const search = String(params.search ?? '').trim().toLowerCase()
        const filtered = search
          ? allOptions.filter(
            item =>
              item.label.toLowerCase().includes(search)
              || String(item.value).toLowerCase().includes(search),
          )
          : allOptions
        const cursorRaw = typeof params.cursor === 'string' ? params.cursor.trim() : ''
        const offset = cursorRaw.startsWith('offset:') ? Number.parseInt(cursorRaw.slice('offset:'.length), 10) : 0
        const start = Number.isInteger(offset) && offset >= 0 ? offset : 0
        const limit = typeof params.limit === 'number' && params.limit > 0 ? params.limit : filtered.length
        const page = filtered.slice(start, start + limit)
        const nextOffset = start + page.length
        const hasMore = nextOffset < filtered.length
        return {
          options: page.map(option => ({ ...option })),
          nextCursor: hasMore ? `offset:${nextOffset}` : null,
          hasMore,
        }
      }
      case 'quickBar.services.execute': {
        const args = asRecord(params.arguments)
        return {
          status: 'completed',
          text: `浏览器直连已处理：${String(args.text ?? '')}`,
          data: { actionId: String(params.actionId ?? '') },
        }
      }
      default:
        throw new Error(`浏览器直连未实现后台方法: ${method}`)
    }
  }

  private addButton(params: Record<string, unknown>): ActionButton {
    const title = String(params.title ?? '').trim()
    const appId = String(params.appId ?? '').trim()
    const protocol = String(params.protocol ?? '').trim()
    const version = String(params.version ?? '').trim()
    const actionId = String(params.actionId ?? '').trim()
    const selectionParam = String(params.selectionParam ?? '').trim()
    if (!title) throw new Error('按钮名称不能为空')
    if (!appId || !protocol || !version || !actionId || !selectionParam) {
      throw new Error('注册按钮缺少协议或动作定位信息')
    }
    const appName = String(params.appName ?? '').trim() || appId
    const button: ActionButton = {
      id: `browser-button-${this.nextButtonId++}`,
      appId,
      appName,
      protocol,
      version,
      actionId,
      selectionParam,
      title,
      icon: String(params.icon ?? 'sparkles'),
      fixedArguments: asRecord(params.fixedArguments),
      promptParameters: Array.isArray(params.promptParameters)
        ? structuredClone(params.promptParameters as ParameterDescriptor[])
        : [],
      enabled: true,
      createdAt: FIXED_TIME,
    }
    this.buttons = [...this.buttons, button]
    return structuredClone(button)
  }

  private updateButton(params: Record<string, unknown>): ActionButton {
    const id = String(params.id ?? '').trim()
    const current = this.buttons.find(button => button.id === id)
    if (!current) throw new Error(`按钮不存在: ${id}`)
    if (
      params.title === undefined
      && params.icon === undefined
      && params.fixedArguments === undefined
      && params.promptParameters === undefined
      && params.enabled === undefined
    ) {
      throw new Error('按钮更新内容不能为空')
    }
    const next: ActionButton = structuredClone(current)
    if (params.title !== undefined) {
      const title = String(params.title).trim()
      if (!title) throw new Error('按钮名称不能为空')
      next.title = title
    }
    if (params.icon !== undefined) next.icon = String(params.icon)
    if (params.fixedArguments !== undefined) next.fixedArguments = asRecord(params.fixedArguments)
    if (params.promptParameters !== undefined && Array.isArray(params.promptParameters)) {
      next.promptParameters = structuredClone(params.promptParameters as ParameterDescriptor[])
    }
    if (params.enabled !== undefined) next.enabled = Boolean(params.enabled)
    this.buttons = this.buttons.map(button => (button.id === id ? next : button))
    return structuredClone(next)
  }

  private removeButton(params: Record<string, unknown>): { ok: boolean } {
    const id = String(params.id ?? '').trim()
    if (!this.buttons.some(button => button.id === id)) throw new Error(`按钮不存在: ${id}`)
    this.buttons = this.buttons.filter(button => button.id !== id)
    return { ok: true }
  }

  private dataDirStatus(): DataDirStatus {
    return {
      dataDir: DATA_DIR,
      defaultDataDir: DATA_DIR,
      configuredDataDir: DATA_DIR,
      writable: true,
      error: null,
    }
  }

  private shortcutStatus(): ShortcutStatus {
    return { shortcut: this.shortcut, enabled: true, error: null }
  }

  private displayModeStatus(): ToolbarDisplayModeStatus {
    return { mode: this.displayMode, error: null }
  }

  private preferencesStatus(): ResultWindowPreferencesStatus {
    return {
      displayMode: this.resultWindowDisplayMode,
      closeMode: this.resultWindowCloseMode,
      bounds: null,
      error: null,
    }
  }
}

export const browserDirectState = new BrowserDirectState()

function parseDisplayMode(value: unknown): ToolbarDisplayMode {
  if (value === 'shortcut' || value === 'automatic') return value
  throw new Error(`Quick Bar 显示方式不合法: ${String(value)}`)
}

function parseResultWindowDisplayMode(value: unknown): ResultWindowDisplayMode {
  if (value === 'near-selection' || value === 'fixed') return value
  throw new Error(`Quick Bar 结果窗显示位置不合法: ${String(value)}`)
}

function parseResultWindowCloseMode(value: unknown): ResultWindowCloseMode {
  if (value === 'manual' || value === 'hide-on-blur') return value
  throw new Error(`Quick Bar 结果窗关闭方式不合法: ${String(value)}`)
}

function asResultPayload(value: unknown): ResultPopupPayload {
  const payload = asRecord(value)
  const status = payload.status
  if (status !== 'loading' && status !== 'done' && status !== 'error' && status !== 'selecting') {
    throw new Error(`结果窗状态不合法: ${String(status)}`)
  }
  return {
    title: String(payload.title ?? ''),
    status,
    text: optionalString(payload.text),
    data: payload.data,
    errorText: optionalString(payload.errorText),
    selectedText: optionalString(payload.selectedText),
    appId: optionalString(payload.appId),
    appName: optionalString(payload.appName),
    protocol: optionalString(payload.protocol),
    version: optionalString(payload.version),
    actionId: optionalString(payload.actionId),
    selectionParam: optionalString(payload.selectionParam),
    fixedArguments: payload.fixedArguments && typeof payload.fixedArguments === 'object' && !Array.isArray(payload.fixedArguments)
      ? asRecord(payload.fixedArguments)
      : null,
    promptParameters: Array.isArray(payload.promptParameters)
      ? structuredClone(payload.promptParameters as ParameterDescriptor[])
      : null,
  }
}

function optionalString(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return value as Record<string, unknown>
}
