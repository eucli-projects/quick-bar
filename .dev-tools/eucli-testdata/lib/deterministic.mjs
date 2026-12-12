// 确定性随机与稳定序列化：同种子产生完全一致的随机序列与字节。
// 纯 Node ESM，零第三方依赖。
import crypto from 'node:crypto'

/** 把种子规范为 0..0xffffffff 的整数；非法值立即报错，不做静默回退。 */
export function normalizeSeed(raw) {
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new Error(`种子必须是 0-4294967295 之间的整数：${raw}`)
  }
  return value >>> 0
}

/**
 * mulberry32 伪随机数生成器：实现短小、跨平台稳定。
 * 返回的接口只暴露确定性方法，避免调用方误用宿主随机源。
 */
export function createRandom(seed) {
  let state = normalizeSeed(seed)
  const next = () => {
    state = (state + 0x6d2b79f5) | 0
    let value = Math.imul(state ^ (state >>> 15), 1 | state)
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
  return {
    next,
    /** 返回 [0, maxExclusive) 的整数。 */
    int(maxExclusive) {
      return maxExclusive <= 0 ? 0 : Math.floor(next() * maxExclusive)
    },
    pick(list) {
      return list[this.int(list.length)]
    },
    bool(probability = 0.5) {
      return next() < probability
    },
  }
}

/** 对字节内容求 sha256 十六进制摘要。 */
export function sha256Hex(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex')
}

/** 稳定的 JSON 文本格式：两空格缩进且以换行结尾，保证跨运行字节一致。 */
export function stableJsonText(value) {
  return `${JSON.stringify(value, null, 2)}\n`
}
