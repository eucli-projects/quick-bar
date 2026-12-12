/**
 * `@tauri-apps/plugin-clipboard-manager` 的浏览器直连实现：记录写入历史，
 * 并暴露只读快照供验证器确认复制行为真实发生。
 * 仅在 Vite 浏览器直连档通过别名替换，正式 Tauri 运行不会加载。
 */
export type BrowserDirectClipboardSnapshot = {
  lastText: string
  history: string[]
}

const snapshot: BrowserDirectClipboardSnapshot = { lastText: '', history: [] }

export async function writeText(text: string): Promise<void> {
  snapshot.lastText = String(text)
  snapshot.history.push(snapshot.lastText)
  const scope = globalThis as typeof globalThis & {
    __QUICK_BAR_BROWSER_DIRECT_CLIPBOARD__?: BrowserDirectClipboardSnapshot
  }
  scope.__QUICK_BAR_BROWSER_DIRECT_CLIPBOARD__ = snapshot
}
