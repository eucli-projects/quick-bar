import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  BUTTON_ICON_NAMES,
  LEGACY_BUTTON_ICON_ALIASES,
  filterButtonIconNames,
  randomButtonIconId,
  resolveButtonIconId,
} from './buttonIcons'
import { runProperty } from './contracts/propertyTestSupport'

const ALL_ICON_NAMES = new Set<string>(BUTTON_ICON_NAMES)
const LEGACY_ALIAS_ENTRIES = Object.entries(LEGACY_BUTTON_ICON_ALIASES)
const PROTOTYPE_CHAIN_KEYS = [
  '__proto__',
  'constructor',
  'prototype',
  'toString',
  'hasOwnProperty',
  'valueOf',
]
const WHITESPACE = fc.constantFrom('', ' ', '  ', '\t', '\n', ' \r\n ')

describe('buttonIcons 属性不变量', () => {
  it('任意图标草稿与种子都解析为合法精选图标', () => {
    runProperty(
      fc.property(fc.string(), fc.string(), (draft, seed) => {
        expect(ALL_ICON_NAMES.has(resolveButtonIconId(draft, seed))).toBe(true)
      }),
    )
  })

  it('原型链成员名不得被当成历史别名', () => {
    runProperty(
      fc.property(fc.constantFrom(...PROTOTYPE_CHAIN_KEYS), fc.string(), (draft, seed) => {
        const resolved = resolveButtonIconId(draft, seed)
        expect(ALL_ICON_NAMES.has(resolved)).toBe(true)
        // 与空草稿走同一条种子图标的路径，证明 `in` 没有截获原型链键。
        expect(resolved).toBe(resolveButtonIconId('', seed))
      }),
    )
  })

  it('历史别名稳定映射到声明的精选图标', () => {
    runProperty(
      fc.property(fc.constantFrom(...LEGACY_ALIAS_ENTRIES), fc.string(), ([alias, legacyTarget], seed) => {
        // 当前精选图标优先于历史别名；别名只在候选不是合法图标时生效。
        const expected = ALL_ICON_NAMES.has(alias) ? alias : legacyTarget
        expect(resolveButtonIconId(alias, seed)).toBe(expected)
        expect(ALL_ICON_NAMES.has(expected)).toBe(true)
      }),
    )
  })

  it('合法图标首尾空白会被归一化且原样返回', () => {
    runProperty(
      fc.property(fc.constantFrom(...BUTTON_ICON_NAMES), WHITESPACE, WHITESPACE, (icon, before, after) => {
        expect(resolveButtonIconId(`${before}${icon}${after}`, 'seed')).toBe(icon)
      }),
    )
  })

  it('图标检索结果始终是全集的子集，且与包含匹配规则一致', () => {
    runProperty(fc.property(fc.string(), query => {
      const visible = filterButtonIconNames(query)
      expect(visible.length).toBeLessThanOrEqual(BUTTON_ICON_NAMES.length)
      for (const icon of visible) expect(ALL_ICON_NAMES.has(icon)).toBe(true)
      const normalized = query.trim().toLowerCase()
      expect(visible).toEqual(
        BUTTON_ICON_NAMES.filter(iconName => iconName.includes(normalized)),
      )
    }))
  })

  it('空白查询返回全集，大小写与首尾空白不影响命中', () => {
    runProperty(
      fc.property(WHITESPACE, query => {
        expect(filterButtonIconNames(query)).toEqual(BUTTON_ICON_NAMES)
      }),
    )
    runProperty(
      fc.property(fc.string(), WHITESPACE, WHITESPACE, (query, before, after) => {
        expect(filterButtonIconNames(`${before}${query}${after}`)).toEqual(
          filterButtonIconNames(query),
        )
      }),
    )
  })

  it('随机图标始终合法，且不会重复当前合法图标', () => {
    runProperty(fc.property(fc.string(), current => {
      expect(ALL_ICON_NAMES.has(randomButtonIconId(current))).toBe(true)
    }))
    runProperty(fc.property(fc.constantFrom(...BUTTON_ICON_NAMES), current => {
      expect(randomButtonIconId(current)).not.toBe(current)
    }))
  })
})
