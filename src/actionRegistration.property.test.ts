import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { buildActionButtonRegistration } from './actionRegistration'
import type { ActionDescriptor, ParameterBindingMode } from './actionParameters'
import { runProperty } from './contracts/propertyTestSupport'

const SAMPLE_ACTION: ActionDescriptor = {
  id: 'save-item',
  name: '保存条目',
  selectionParam: 'content',
  parameters: [
    { name: 'content', label: '内容', type: 'string', required: true },
    {
      name: 'bucket',
      label: '分类',
      type: 'string',
      required: true,
      valueSource: {
        kind: 'static',
        options: [
          { value: 'a', label: 'A' },
          { value: 'b', label: 'B' },
        ],
      },
    },
    {
      name: 'slot',
      label: '子项',
      type: 'integer',
      required: true,
      valueSource: { kind: 'dynamic', dependsOn: ['bucket'] },
    },
  ],
}

describe('属性·动作按钮注册校验与纯数据载荷', () => {
  it('固定与临时混用注册时，固定参数仅含已固定项、临时参数仅含待提示项，且绝不泄露连接字段', () => {
    runProperty(
      fc.property(
        fc.constantFrom('a', 'b'),
        fc.integer({ min: 1, max: 50 }),
        fc.boolean(),
        fc.string({ minLength: 1, maxLength: 24 }).filter(s => s.trim().length > 0),
        (bucketVal, slotVal, promptSlot, titleDraft) => {
          const modes: Record<string, ParameterBindingMode> = {
            bucket: 'fixed',
            slot: promptSlot ? 'prompt' : 'fixed',
          }
          const decision = buildActionButtonRegistration({
            appId: 'provider-x',
            appName: '提供方 X',
            protocol: 'text-selection.actions',
            version: '1.0.0',
            action: SAMPLE_ACTION,
            bindingModes: modes,
            values: { bucket: bucketVal, slot: slotVal },
            titleDraft,
            iconDraft: 'bookmark',
          })

          expect(decision.ok).toBe(true)
          if (!decision.ok) return
          expect(decision.input.fixedArguments).toEqual(
            promptSlot ? { bucket: bucketVal } : { bucket: bucketVal, slot: slotVal },
          )
          expect(decision.input.promptParameters.map(p => p.name)).toEqual(
            promptSlot ? ['slot'] : [],
          )
          expect(decision.input.selectionParam).toBe('content')
          const serialized = JSON.stringify(decision.input)
          expect(serialized).not.toContain('baseUrl')
          expect(serialized).not.toContain('token')
        },
      ),
    )
  })

  it('缺少必填固定参数时拒绝注册并指出缺失参数', () => {
    const decision = buildActionButtonRegistration({
      appId: 'provider-x',
      appName: '提供方 X',
      protocol: 'text-selection.actions',
      version: '1.0.0',
      action: SAMPLE_ACTION,
      bindingModes: { bucket: 'fixed', slot: 'fixed' },
      values: { bucket: 'a' },
      titleDraft: '测试按钮',
      iconDraft: 'bookmark',
    })
    expect(decision.ok).toBe(false)
    if (!decision.ok) {
      expect(decision.message).toContain('子项')
    }
  })
})
