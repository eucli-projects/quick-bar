/**
 * `@tauri-apps/api/event` 的浏览器直连实现：事件由内存态状态机派发。
 * 仅在 Vite 浏览器直连档通过别名替换，正式 Tauri 运行不会加载。
 */
import { browserDirectState } from './state'

export type BrowserDirectEvent<T> = {
  payload: T
}

export function listen<T>(event: string, handler: (event: BrowserDirectEvent<T>) => void): Promise<() => void> {
  return Promise.resolve(browserDirectState.listen(event, payload => handler({ payload: payload as T })))
}
