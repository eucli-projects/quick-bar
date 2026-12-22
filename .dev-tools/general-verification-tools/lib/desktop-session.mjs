/**
 * 真实静默桌面会话公共设施：CDP 主界面挂载、控制端点请求、隔离路径比较、
 * 单实例状态定位与隔离快捷键判定。
 *
 * verify-desktop-silent、verify-testdata 与 verify-isolation 共用这一层，
 * 避免多套验证器对同一份宿主协议产生分叉实现。
 *
 * 纯 Node ESM，零第三方依赖。
 */
import fs from 'node:fs'
import path from 'node:path'
import {
  attachPageTarget,
  evaluate,
  listPageTargets,
  sleep,
  waitForExpression,
} from './cdp.mjs'
import { VerificationError, isFile } from './runtime.mjs'

export function normalizePath(value) {
  return path.resolve(String(value || '')).replaceAll('\\', '/').toLowerCase()
}

export function samePath(left, right) {
  return normalizePath(left) === normalizePath(right)
}

export function isWithin(parent, child) {
  const base = normalizePath(parent)
  const target = normalizePath(child)
  return target === base || target.startsWith(`${base}/`)
}

export async function waitFor(check, { timeoutMs = 15_000, intervalMs = 200, description = '条件' } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return true
    await sleep(intervalMs)
  }
  throw new VerificationError(`等待超时（${timeoutMs}ms）：${description}`)
}

export async function waitForFileJson(filePath, { timeoutMs = 30_000, intervalMs = 100 } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (isFile(filePath)) {
      try {
        return JSON.parse(fs.readFileSync(filePath, 'utf8'))
      } catch {
        // 文件可能仍在写入，继续等待。
      }
    }
    await sleep(intervalMs)
  }
  throw new VerificationError(`等待 JSON 文件超时：${filePath}`)
}

export async function postControl(url, token, body) {
  const response = await fetch(`${url}/control`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-FW-Control-Token': token,
    },
    body: JSON.stringify(body),
  })
  let json = null
  try {
    json = await response.json()
  } catch {
    json = null
  }
  return { status: response.status, json }
}

/** 在 CDP 中寻找并挂载真实 Tauri 主界面。 */
export async function findMainConnection(cdpPort, { timeoutMs = 30_000 } = {}) {
  const deadline = Date.now() + timeoutMs
  let lastError = null
  while (Date.now() < deadline) {
    let targets = []
    try {
      targets = await listPageTargets(cdpPort, { timeoutMs: 2_000 })
    } catch (error) {
      lastError = error
    }
    for (const target of targets) {
      let connection = null
      try {
        connection = await attachPageTarget(target)
        await waitForExpression(
          connection,
          `document.readyState === 'complete'
            && typeof window.__TAURI_INTERNALS__ === 'object'
            && !!document.querySelector('.quickbar-app')`,
          { timeoutMs: 4_000, intervalMs: 100, description: 'Tauri 主界面' },
        )
        return { target, connection }
      } catch (error) {
        lastError = error
        connection?.close()
      }
    }
    await sleep(300)
  }
  throw new VerificationError(`等待 Tauri 主界面 CDP 目标超时${lastError ? `：${lastError.message}` : ''}`)
}

/** 通过页面内的 Tauri invoke 调用宿主命令，失败时透传明确错误文本。 */
export async function invokeInPage(connection, command, args = {}) {
  const result = await evaluate(
    connection,
    `(async () => {
      try {
        const value = await window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)}, ${JSON.stringify(args)})
        return { ok: true, value }
      } catch (error) {
        return { ok: false, error: String(error && error.message ? error.message : error) }
      }
    })()`,
  )
  if (!result || result.ok !== true) {
    throw new VerificationError(`Tauri invoke(${command}) 失败：${result?.error || 'unknown error'}`)
  }
  return result.value
}

/** 解析 WebView2 命令行中的 --user-data-dir。 */
export function extractUserDataDir(commandLine) {
  const text = String(commandLine || '')
  const quotedWhole = /(?:^|\s)"--user-data-dir=([^"]+)"(?=\s|$)/i.exec(text)
  if (quotedWhole) return quotedWhole[1].replace(/^\\\\\?\\/, '')
  const quotedValue = /(?:^|\s)--user-data-dir="([^"]+)"(?=\s|$)/i.exec(text)
  if (quotedValue) return quotedValue[1].replace(/^\\\\\?\\/, '')
  const bare = /(?:^|\s)--user-data-dir=(\S+)/i.exec(text)
  if (bare) return bare[1].replace(/^"+|"+$/g, '').replace(/^\\\\\?\\/, '')
  return ''
}

/** 在隔离实例根目录中定位单实例状态文件（<dataDir>/single-instance.json）。 */
export function findSingleInstanceState(dataDir) {
  const candidate = path.join(dataDir, 'single-instance.json')
  return fs.existsSync(candidate) ? candidate : null
}

export function shortcutParts(value) {
  return String(value || '')
    .toLowerCase()
    .split('+')
    .map(part => part.trim())
}

export function isIsolatedShortcut(value, required) {
  const parts = shortcutParts(value)
  return required.every(part => parts.includes(part))
}
