/**
 * 受控宿主适配入口：业务代码唯一允许直接导入 `@tauri-apps/*` 的模块。
 *
 * 正式 Tauri 运行时这里直连真实宿主 API；浏览器直连档由 Vite 在 serve 阶段
 * 把以下模块说明符替换为 `src/browserDirect/*`，业务代码无需感知运行环境。
 */
import { invoke as tauriInvoke } from '@tauri-apps/api/core'
import { listen as tauriListen } from '@tauri-apps/api/event'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { writeText as tauriWriteText } from '@tauri-apps/plugin-clipboard-manager'

export type HostEvent<T> = {
  payload: T
}

export function invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  return tauriInvoke<T>(command, args)
}

export function listen<T>(event: string, handler: (event: HostEvent<T>) => void): Promise<() => void> {
  return tauriListen<T>(event, handler)
}

export const hostWindow = {
  startDragging(): Promise<void> {
    return getCurrentWindow().startDragging()
  },
  minimize(): Promise<void> {
    return getCurrentWindow().minimize()
  },
  toggleMaximize(): Promise<void> {
    return getCurrentWindow().toggleMaximize()
  },
}

export function writeClipboardText(text: string): Promise<void> {
  return tauriWriteText(text)
}
