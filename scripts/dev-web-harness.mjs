#!/usr/bin/env node
/**
 * 浏览器直连档的 Vite 开发服务托管入口。
 *
 * 由 `launch/eucli-inst-ui.toml` 作为受管进程拉起：
 *   - 端口来自 eucli-inst 租约（EUCLI_INST_PORT_WEB），不读也不改启动配置；
 *   - 依赖预构建缓存落在租约临时目录；
 *   - QUICK_BAR_BROWSER_DIRECT=1 时，vite.config.ts 才启用受控适配层别名。
 *
 * 纯 Node ESM，只依赖仓内已安装的 Vite。
 */
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const METADATA_FILE = 'dev-web-harness.json'

class HarnessError extends Error {
  constructor(message) {
    super(message)
    this.name = 'HarnessError'
  }
}

function requireEnv(name) {
  const value = String(process.env[name] || '').trim()
  if (!value) throw new HarnessError(`缺少环境变量 ${name}`)
  return value
}

function readPort(name) {
  const raw = requireEnv(name)
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new HarnessError(`${name} 不是合法端口：${raw}`)
  }
  return port
}

async function main() {
  if (process.env.QUICK_BAR_BROWSER_DIRECT !== '1') {
    throw new HarnessError('QUICK_BAR_BROWSER_DIRECT 必须为 1')
  }
  const port = readPort('EUCLI_INST_PORT_WEB')
  const tempDir = path.resolve(requireEnv('EUCLI_INST_TEMP_DIR'))
  fs.mkdirSync(tempDir, { recursive: true })

  const server = await createServer({
    root: ROOT_DIR,
    configFile: path.join(ROOT_DIR, 'vite.config.ts'),
    cacheDir: path.join(tempDir, 'vite-cache'),
    clearScreen: false,
    server: {
      host: '127.0.0.1',
      port,
      strictPort: true,
    },
  })
  await server.listen()

  const metadataPath = path.join(tempDir, METADATA_FILE)
  fs.writeFileSync(
    metadataPath,
    `${JSON.stringify({ mode: 'browser-direct', port, pid: process.pid, startedAt: new Date().toISOString() }, null, 2)}\n`,
    'utf8',
  )
  console.log(`[dev-web-harness] ready http://127.0.0.1:${port}/ metadata=${metadataPath}`)

  let closing = false
  const shutdown = async signal => {
    if (closing) return
    closing = true
    console.log(`[dev-web-harness] ${signal} received, closing Vite`)
    try {
      await server.close()
    } finally {
      process.exit(0)
    }
  }
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => {
      void shutdown(signal)
    })
  }
}

main().catch(error => {
  console.error(`[dev-web-harness] ${error?.stack || error?.message || error}`)
  process.exit(1)
})
