import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { devServerPort } from './scripts/lib/launch-config.mjs'

const ROOT_DIR = path.dirname(fileURLToPath(import.meta.url))

// 受控浏览器直连适配层：只在 `QUICK_BAR_BROWSER_DIRECT=1` 的 serve 阶段生效。
// 键必须与 `src/hostGateway.ts` 实际导入的模块说明符一一对应，不能靠目录前缀匹配。
const BROWSER_DIRECT_ALIASES: Record<string, string> = {
  '@tauri-apps/api/core': path.join(ROOT_DIR, 'src/browserDirect/core.ts'),
  '@tauri-apps/api/event': path.join(ROOT_DIR, 'src/browserDirect/event.ts'),
  '@tauri-apps/api/window': path.join(ROOT_DIR, 'src/browserDirect/window.ts'),
  '@tauri-apps/plugin-clipboard-manager': path.join(ROOT_DIR, 'src/browserDirect/clipboardManager.ts'),
}

export default defineConfig(({ command }) => {
  const browserDirect = command === 'serve' && process.env.QUICK_BAR_BROWSER_DIRECT === '1'
  return {
    clearScreen: false,
    plugins: [react()],
    resolve: browserDirect ? { alias: BROWSER_DIRECT_ALIASES } : undefined,
    server: {
      host: '127.0.0.1',
      // 端口取自启动配置（launch/launch.local.json 的 devServerPort），缺省 1443。
      port: devServerPort(),
      strictPort: true,
      watch: {
        // 排除 Rust 构建产物与构建/临时目录，避免 chokidar 深度扫描拖慢依赖预打包与热更新。
        ignored: [
          '**/src-tauri/target/**',
          '**/dist/**',
          '**/dist-app/**',
          '**/.tmp/**',
        ],
      },
    },
    // 仅从根 index.html 扫描依赖入口，避免默认全仓 glob 把构建产物目录卷入依赖扫描。
    optimizeDeps: {
      entries: ['index.html'],
    },
    envPrefix: ['VITE_', 'TAURI_'],
    build: {
      target: process.env.TAURI_PLATFORM === 'windows' ? 'chrome105' : 'safari13',
      minify: !process.env.TAURI_DEBUG ? 'esbuild' : false,
      sourcemap: !!process.env.TAURI_DEBUG,
    },
  }
})
