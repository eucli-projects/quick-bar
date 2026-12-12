/**
 * 浏览器直连档的内存态确定性夹具。
 *
 * 只在 Vite 浏览器直连服务里替换 `@tauri-apps/*`，正式 Tauri 运行不加载本模块。
 * 状态机覆盖主管理视图与结果弹窗视图依赖的全部命令，保证界面链路可被真实驱动。
 */
import type { HostCapabilityConfigField, HostCapabilityItem } from '../hostCapabilityClient'
import type {
  DataDirStatus,
  FwLaunchInfo,
  RegistryButton,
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
const DEMO_APP = { id: 'demo-app', name: '演示应用' }
const LAUNCH_INFO: FwLaunchInfo = { launched: false, standalone: true, mode: 'standalone' }

const TRANSLATE_FIELDS: HostCapabilityConfigField[] = [
  { id: 'target', label: '目标语言', optionSource: 'languages', required: true },
]

const CAPABILITIES: HostCapabilityItem[] = [
  {
    app: { ...DEMO_APP },
    appId: 'demo-app',
    appName: '演示应用',
    capabilityId: 'translate',
    title: '文本翻译',
    icon: 'languages',
    description: '把选中文本翻译成目标语言。',
    configFields: TRANSLATE_FIELDS.map(field => ({ ...field })),
  },
  {
    app: { ...DEMO_APP },
    appId: 'demo-app',
    appName: '演示应用',
    capabilityId: 'summarize',
    title: '文本总结',
    icon: 'file-text',
    description: '把选中文本压缩成一句话。',
  },
]

const OPTIONS: Record<string, Array<{ value: string; label: string }>> = {
  languages: [
    { value: 'zh-CN', label: '简体中文' },
    { value: 'en', label: 'English' },
  ],
}

function initialButtons(): RegistryButton[] {
  return [
    {
      id: 'browser-button-1',
      app: { ...DEMO_APP },
      appId: 'demo-app',
      capabilityId: 'translate',
      title: '翻译选中文本',
      icon: 'languages',
      mode: 'direct',
      config: { target: 'zh-CN' },
      configFields: TRANSLATE_FIELDS.map(field => ({ ...field })),
      enabled: true,
      createdAt: FIXED_TIME,
    },
    {
      id: 'browser-button-2',
      app: { ...DEMO_APP },
      appId: 'demo-app',
      capabilityId: 'summarize',
      title: '总结选中文本',
      icon: 'file-text',
      mode: 'lazySelect',
      config: {},
      configFields: [],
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
        // 先解析全部字段再落状态：任一非法值都必须保持旧状态不变。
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
      case 'quickBar.registry.list':
        return this.buttons.map(button => structuredClone(button))
      case 'quickBar.registry.add':
        return this.addButton(params)
      case 'quickBar.registry.update':
        return this.updateButton(params)
      case 'quickBar.registry.remove':
        return this.removeButton(params)
      case 'quickBar.capability.list':
        return {
          capabilities: CAPABILITIES.map(item => structuredClone(item)),
          errors: [],
        }
      case 'quickBar.capability.options': {
        const source = String(params.optionSource ?? '')
        const options = OPTIONS[source]
        if (!options) throw new Error(`未知选项来源: ${source}`)
        return {
          appId: String(asRecord(params.app).id ?? ''),
          capabilityId: String(params.capabilityId ?? ''),
          response: {},
          options: options.map(option => ({ ...option })),
        }
      }
      case 'quickBar.capability.invoke':
        return {
          appId: String(asRecord(params.app).id ?? ''),
          capabilityId: String(params.capabilityId ?? ''),
          response: {},
          text: `浏览器直连已处理：${String(params.input ?? '')}`,
        }
      default:
        throw new Error(`浏览器直连未实现后台方法: ${method}`)
    }
  }

  private addButton(params: Record<string, unknown>): RegistryButton {
    const title = String(params.title ?? '').trim()
    const appId = String(params.appId ?? '').trim()
    const capabilityId = String(params.capabilityId ?? '').trim()
    if (!title) throw new Error('按钮名称不能为空')
    if (!appId || !capabilityId) throw new Error('注册按钮缺少应用或能力编号')
    const mode: RegistryButton['mode'] = params.mode === 'lazySelect' ? 'lazySelect' : 'direct'
    const button: RegistryButton = {
      id: `browser-button-${this.nextButtonId++}`,
      app: asRecord(params.app),
      appId,
      capabilityId,
      title,
      icon: String(params.icon ?? 'sparkles'),
      mode,
      config: mode === 'direct' ? asRecord(params.config) : {},
      configFields: configFieldsFrom(params.configFields) ?? [],
      enabled: true,
      createdAt: FIXED_TIME,
    }
    this.buttons = [...this.buttons, button]
    return structuredClone(button)
  }

  private updateButton(params: Record<string, unknown>): RegistryButton {
    const id = String(params.id ?? '').trim()
    const current = this.buttons.find(button => button.id === id)
    if (!current) throw new Error(`按钮不存在: ${id}`)
    if (params.title === undefined && params.icon === undefined && params.config === undefined && params.enabled === undefined) {
      throw new Error('按钮更新内容不能为空')
    }
    const next: RegistryButton = structuredClone(current)
    if (params.title !== undefined) {
      const title = String(params.title).trim()
      if (!title) throw new Error('按钮名称不能为空')
      next.title = title
    }
    if (params.icon !== undefined) next.icon = String(params.icon)
    if (params.config !== undefined) next.config = asRecord(params.config)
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
    errorText: optionalString(payload.errorText),
    selectedText: optionalString(payload.selectedText),
    app: payload.app && typeof payload.app === 'object' && !Array.isArray(payload.app)
      ? asRecord(payload.app)
      : null,
    appId: optionalString(payload.appId),
    capabilityId: optionalString(payload.capabilityId),
    configFields: configFieldsFrom(payload.configFields),
  }
}

function configFieldsFrom(value: unknown): HostCapabilityConfigField[] | null {
  if (!Array.isArray(value)) return null
  return value.map(item => {
    const field = asRecord(item)
    return {
      id: String(field.id ?? ''),
      label: String(field.label ?? ''),
      optionSource: String(field.optionSource ?? ''),
      required: field.required === true,
    }
  })
}

function optionalString(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return value as Record<string, unknown>
}
