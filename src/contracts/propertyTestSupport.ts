import fc, { type IAsyncProperty, type IProperty, type Parameters } from 'fast-check'

const PROPERTY_SEED_ENV = 'QUICK_BAR_PROPERTY_SEED'
const DEFAULT_PROPERTY_SEED = 20261212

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

/** 本次属性测试统一使用的固定种子；由 vitest.property.config.ts 注入。 */
export const PROPERTY_SEED = resolvePropertySeed()

/** 同步属性：固定种子 + 调用方附加参数。 */
export function runProperty<Ts>(
  property: IProperty<Ts>,
  parameters: Parameters<Ts> = {},
): void {
  fc.assert(property, { seed: PROPERTY_SEED, ...parameters })
}

/** 异步属性：固定种子 + 调用方附加参数。 */
export async function runAsyncProperty<Ts>(
  property: IAsyncProperty<Ts>,
  parameters: Parameters<Ts> = {},
): Promise<void> {
  await fc.assert(property, { seed: PROPERTY_SEED, ...parameters })
}
