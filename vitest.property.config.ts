import process from 'node:process'
import { defineConfig } from 'vitest/config'

const DEFAULT_PROPERTY_SEED = 20261212
const PROPERTY_SEED_ENV = 'QUICK_BAR_PROPERTY_SEED'

function resolvePropertySeed(): number {
  const raw = String(process.env[PROPERTY_SEED_ENV] ?? '').trim()
  if (!raw) return DEFAULT_PROPERTY_SEED
  if (!/^\d+$/.test(raw)) {
    throw new Error(`${PROPERTY_SEED_ENV} 需要非负整数，实际为 ${JSON.stringify(raw)}`)
  }
  const seed = Number(raw)
  if (!Number.isSafeInteger(seed) || seed > 0xffff_ffff) {
    throw new Error(`${PROPERTY_SEED_ENV} 必须在 0-4294967295 之间，实际为 ${raw}`)
  }
  return seed
}

export default defineConfig({
  test: {
    // 只收属性测试，与 vitest.config.ts 的常规单测互不误抓。
    include: ['src/**/*.property.test.{ts,tsx}'],
    exclude: [
      'src/**/__tests__/**',
      'scripts/**',
      '.dev-tools/**',
      'node_modules/**',
      'dist/**',
      'dist-app/**',
    ],
    environment: 'node',
    // 固定种子默认 20261212；设置 QUICK_BAR_PROPERTY_SEED 可复现反例。
    env: {
      [PROPERTY_SEED_ENV]: String(resolvePropertySeed()),
    },
  },
})
