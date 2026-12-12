/**
 * `@tauri-apps/api/core` 的浏览器直连实现：所有命令交给内存态状态机。
 * 仅在 Vite 浏览器直连档通过别名替换，正式 Tauri 运行不会加载。
 */
import { browserDirectState } from './state'

export function invoke<T>(command: string, args: Record<string, unknown> = {}): Promise<T> {
  return browserDirectState.invoke<T>(command, args)
}
