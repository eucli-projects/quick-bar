/**
 * `@tauri-apps/api/window` 的浏览器直连实现：窗口动作在浏览器里是空操作。
 * 仅在 Vite 浏览器直连档通过别名替换，正式 Tauri 运行不会加载。
 */
export type BrowserDirectWindow = {
  startDragging(): Promise<void>
  minimize(): Promise<void>
  toggleMaximize(): Promise<void>
}

const WINDOW: BrowserDirectWindow = {
  startDragging: () => Promise.resolve(),
  minimize: () => Promise.resolve(),
  toggleMaximize: () => Promise.resolve(),
}

export function getCurrentWindow(): BrowserDirectWindow {
  return WINDOW
}
