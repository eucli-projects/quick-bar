#!/usr/bin/env node
/**
 * 浏览器直连档的 Vite 开发服务托管入口。
 *
 * 由仓内 `localinst` 验证器直接拉起：
 *   - 端口来自 `--port` / `QUICK_BAR_HARNESS_PORT`，不读也不改启动配置；
 *   - 依赖预构建缓存落在 `--temp-dir` / `QUICK_BAR_HARNESS_TEMP_DIR` 指定的临时目录；
 *   - `QUICK_BAR_BROWSER_DIRECT=1` 时，`vite.config.ts` 才启用受控适配层别名。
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

function parseArgs(argv) {
  const out = { port: '', tempDir: '' }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === '--port') {
      out.port = String(argv[++i] || '').trim()
    } else if (token.startsWith('--port=')) {
      out.port = token.slice('--port='.length).trim()
    } else if (token === '--temp-dir') {
      out.tempDir = String(argv[++i] || '').trim()
    } else if (token.startsWith('--temp-dir=')) {
      out.tempDir = token.slice('--temp-dir='.length).trim()
    } else {
      throw new HarnessError(`未知参数：${token}`)
    }
  }
  return out
}

function readPort(cliValue, envName) {
  const raw = cliValue || String(process.env[envName] || '').trim()
  if (!raw) throw new HarnessError(`缺少 --port 或环境变量 ${envName}`)
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new HarnessError(`${envName} 不是合法端口：${raw}`)
  }
  return port
}

function readTempDir(cliValue, envName) {
  const raw = cliValue || String(process.env[envName] || '').trim()
  if (!raw) throw new HarnessError(`缺少 --temp-dir 或环境变量 ${envName}`)
  const resolved = path.resolve(raw)
  fs.mkdirSync(resolved, { recursive: true })
  return resolved
}

async function main() {
  if (process.env.QUICK_BAR_BROWSER_DIRECT !== '1') {
    throw new HarnessError('QUICK_BAR_BROWSER_DIRECT 必须为 1')
  }
  const args = parseArgs(process.argv.slice(2))
  const port = readPort(args.port, 'QUICK_BAR_HARNESS_PORT')
  const tempDir = readTempDir(args.tempDir, 'QUICK_BAR_HARNESS_TEMP_DIR')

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
