import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { BUTTON_ICON_NAMES } from './buttonIcons'
import {
  canLoadFieldOptions,
  capabilityKey,
  configSelectionKeyFor,
  configToRecord,
  firstMissingConfigField,
  type ConfigSelection,
} from './capabilityConfig'
import { buildCapabilityRegistration } from './capabilityRegistration'
import type { HostCapabilityConfigField, HostCapabilityItem } from './hostCapabilityClient'
import { runProperty } from './contracts/propertyTestSupport'

const ALL_ICON_NAMES = new Set<string>(BUTTON_ICON_NAMES)

const fieldArbitrary = fc.record({
  id: fc.string({ minLength: 1 }),
  label: fc.string(),
  optionSource: fc.string(),
  required: fc.boolean(),
})

const fieldsArbitrary = fc.uniqueArray(fieldArbitrary, {
  selector: field => field.id,
  maxLength: 6,
})

const appArbitrary = fc.dictionary(fc.string(), fc.jsonValue(), { maxKeys: 3 })

const capabilityArbitrary: fc.Arbitrary<HostCapabilityItem> = fc.record({
  app: appArbitrary,
  appId: fc.string(),
  appName: fc.option(fc.string(), { nil: undefined }),
  capabilityId: fc.string({ minLength: 1 }),
  title: fc.option(fc.string(), { nil: undefined }),
  icon: fc.option(fc.string(), { nil: undefined }),
  description: fc.option(fc.string(), { nil: undefined }),
  configFields: fc.option(fieldsArbitrary, { nil: undefined }),
})

const valuesArbitrary = fc.array(fc.string(), { maxLength: 8 })

function selectionsFor(
  item: HostCapabilityItem,
  values: string[],
): ConfigSelection {
  const selections: ConfigSelection = {}
  for (const [index, field] of (item.configFields ?? []).entries()) {
    const value = values[index]
    if (value !== undefined) selections[configSelectionKeyFor(item, field)] = value
  }
  return selections
}

function expectedTitle(item: HostCapabilityItem, titleDraft: string | undefined): string {
  return String(titleDraft ?? item.title ?? item.capabilityId ?? '').trim()
}

describe('快捷按钮注册属性不变量', () => {
  it('direct 模式先校验全部配置字段，全部选中后提交精确配置', () => {
    runProperty(
      fc.property(capabilityArbitrary, valuesArbitrary, fc.string(), fc.string(), (item, values, titleDraft, iconDraft) => {
        const fields = item.configFields ?? []
        const selections = selectionsFor(item, values)
        const keyOf = (field: HostCapabilityConfigField) => configSelectionKeyFor(item, field)
        const missing = firstMissingConfigField(fields, selections, keyOf)
        const decision = buildCapabilityRegistration(item, 'direct', selections, {
          titleDraft,
          iconDraft,
        })

        if (missing) {
          expect(decision).toEqual({ ok: false, message: `请先选择：${missing.label}` })
          return
        }
        if (!expectedTitle(item, titleDraft)) {
          expect(decision).toEqual({ ok: false, message: '请填写按钮名称' })
          return
        }
        expect(decision.ok).toBe(true)
        if (!decision.ok) return
        expect(decision.input.mode).toBe('direct')
        expect(decision.input.title).toBe(expectedTitle(item, titleDraft))
        expect(decision.input.appId).toBe(item.appId)
        expect(decision.input.capabilityId).toBe(item.capabilityId)
        expect(decision.input.config).toEqual(configToRecord(fields, selections, keyOf))
        expect(decision.input.configFields).toEqual(fields)
        expect(ALL_ICON_NAMES.has(decision.input.icon ?? '')).toBe(true)
      }),
    )
  })

  it('lazySelect 模式忽略配置字段，配置固定为空', () => {
    runProperty(
      fc.property(capabilityArbitrary, valuesArbitrary, fc.string({ minLength: 1 }), fc.string(), (item, values, titleDraft, iconDraft) => {
        const selections = selectionsFor(item, values)
        const decision = buildCapabilityRegistration(item, 'lazySelect', selections, {
          titleDraft: ` ${titleDraft} `,
          iconDraft,
        })
        const expected = String(` ${titleDraft} `).trim()
        if (!expected) {
          expect(decision).toEqual({ ok: false, message: '请填写按钮名称' })
          return
        }
        expect(decision.ok).toBe(true)
        if (!decision.ok) return
        expect(decision.input.mode).toBe('lazySelect')
        expect(decision.input.config).toEqual({})
        expect(decision.input.title).toBe(expected)
        expect(decision.input.configFields).toEqual(item.configFields ?? [])
        expect(ALL_ICON_NAMES.has(decision.input.icon ?? '')).toBe(true)
      }),
    )
  })

  it('名称缺省回退到能力标题/编号并做首尾去空白', () => {
    runProperty(
      fc.property(capabilityArbitrary, fc.option(fc.string(), { nil: undefined }), (item, titleDraft) => {
        const decision = buildCapabilityRegistration(item, 'lazySelect', {}, { titleDraft })
        const expected = expectedTitle(item, titleDraft)
        if (!expected) {
          expect(decision).toEqual({ ok: false, message: '请填写按钮名称' })
          return
        }
        expect(decision.ok).toBe(true)
        if (decision.ok) expect(decision.input.title).toBe(expected)
      }),
    )
  })

  it('配置选择表只包含有值字段，且 __proto__ 字段名不会改写原型', () => {
    runProperty(
      fc.property(
        fc.uniqueArray(
          fc.record({
            id: fc.constantFrom('__proto__', 'constructor', 'target', 'language', ''),
            label: fc.string(),
            optionSource: fc.string(),
            required: fc.boolean(),
          }),
          { selector: field => field.id, maxLength: 5 },
        ),
        fc.array(fc.string(), { maxLength: 5 }),
        fc.string(),
        (fields, values, seed) => {
          const selections: ConfigSelection = {}
          for (const [index, field] of fields.entries()) {
            const value = values[index]
            if (value !== undefined) {
              selections[`${seed}:${field.id}`] = value
            }
          }
          const record = configToRecord(fields, selections, field => `${seed}:${field.id}`)
          const expectedKeys = fields.filter((_, index) => Boolean(values[index])).map(field => field.id)
          expect(Object.keys(record)).toEqual(expectedKeys)
          expect(Object.getPrototypeOf(record)).toBe(Object.prototype)
          for (const [index, field] of fields.entries()) {
            const value = values[index]
            if (value) {
              expect(Object.prototype.hasOwnProperty.call(record, field.id)).toBe(true)
              expect(record[field.id]).toBe(value)
            } else {
              expect(Object.prototype.hasOwnProperty.call(record, field.id)).toBe(false)
            }
          }
        },
      ),
    )
  })

  it('配置字段的就绪判定严格按前序字段顺序推导', () => {
    runProperty(
      fc.property(fieldsArbitrary, fc.array(fc.boolean(), { maxLength: 6 }), (fields, flags) => {
        const selections: ConfigSelection = {}
        for (const [index, field] of fields.entries()) {
          if (flags[index]) selections[`k:${field.id}`] = 'v'
        }
        for (const [index, field] of fields.entries()) {
          const ready = canLoadFieldOptions(fields, field, selections, candidate => `k:${candidate.id}`)
          const previousSelected = Array.from({ length: index }, (_, position) => Boolean(flags[position]))
          expect(ready).toBe(index === 0 || previousSelected.every(Boolean))
        }
      }),
    )
  })

  it('能力键稳定且不含歧义前缀', () => {
    runProperty(fc.property(capabilityArbitrary, item => {
      expect(capabilityKey(item)).toBe(`${item.appId}:${item.capabilityId}`)
    }))
  })
})
