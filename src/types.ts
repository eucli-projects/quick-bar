import type { ParameterDescriptor } from './actionParameters'

export type FwLaunchInfo = {
  launched: boolean
  standalone: boolean
  mode: string
}

export type DataDirStatus = {
  dataDir: string
  defaultDataDir: string
  configuredDataDir?: string | null
  writable: boolean
  error?: string | null
}

export type ToolbarPayload = {
  selectedText: string
  anchorX: number
  anchorY: number
  layoutRequestId: number
}

export type ResultPopupStatus = 'loading' | 'done' | 'error' | 'selecting'

export type ResultPopupPayload = {
  title: string
  status: ResultPopupStatus
  text?: string | null
  data?: unknown
  errorText?: string | null
  selectedText?: string | null
  appId?: string | null
  appName?: string | null
  protocol?: string | null
  version?: string | null
  actionId?: string | null
  selectionParam?: string | null
  fixedArguments?: Record<string, unknown> | null
  promptParameters?: ParameterDescriptor[] | null
}

export type ShortcutStatus = {
  shortcut: string
  enabled: boolean
  error?: string | null
}

export type ToolbarDisplayMode = 'shortcut' | 'automatic'

export type ToolbarDisplayModeStatus = {
  mode: ToolbarDisplayMode
  error?: string | null
}

export type ResultWindowDisplayMode = 'near-selection' | 'fixed'

export type ResultWindowCloseMode = 'manual' | 'hide-on-blur'

export type ResultWindowBounds = {
  x: number
  y: number
  width: number
  height: number
}

export type ResultWindowPreferencesStatus = {
  displayMode: ResultWindowDisplayMode
  closeMode: ResultWindowCloseMode
  bounds?: ResultWindowBounds | null
  error?: string | null
}

export type DirectClient = {
  request<T>(method: string, params?: unknown): Promise<T>
  close(): void
}

export type ActionButton = {
  id: string
  appId: string
  appName: string
  protocol: string
  version: string
  actionId: string
  selectionParam: string
  title: string
  icon: string
  fixedArguments: Record<string, unknown>
  promptParameters: ParameterDescriptor[]
  enabled?: boolean
  createdAt: string
}

export type ToolbarButtonDirectResult = {
  kind: 'directResult'
  title: string
  text: string
  data?: unknown
}

export type ToolbarButtonPromptResult = {
  kind: 'promptRequired'
  title: string
  buttonId: string
  selectedText: string
  appId: string
  appName: string
  protocol: string
  version: string
  actionId: string
  selectionParam: string
  fixedArguments: Record<string, unknown>
  promptParameters: ParameterDescriptor[]
}

export type ToolbarButtonClickResult = ToolbarButtonDirectResult | ToolbarButtonPromptResult

export const DEFAULT_LAUNCH_INFO: FwLaunchInfo = {
  launched: false,
  standalone: true,
  mode: 'standalone',
}
