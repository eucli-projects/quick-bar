import type { SettingsTab } from './SettingsPage'
import type { QuickBarPage } from './QuickBarTopbar'

export type CommandViewRoute = {
  page: QuickBarPage
  settingsTab: SettingsTab
}

/**
 * 把宿主命令映射为主界面路由。未知命令不改变当前视图，返回 `null`。
 */
export function resolveCommandView(command: string | null | undefined): CommandViewRoute | null {
  if (command === 'open-settings') return { page: 'settings', settingsTab: 'overview' }
  if (command === 'show-health') return { page: 'settings', settingsTab: 'backend' }
  return null
}
