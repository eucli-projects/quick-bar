import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  buildExecuteArguments,
  decodeOptionKey,
  encodeOptionKey,
  enforcePromptBindingInvariant,
  invalidateDependentValues,
  type ParameterBindingMode,
  type ParameterDescriptor,
} from './actionParameters'
import { runProperty } from './contracts/propertyTestSupport'

const CHAIN_PARAMS: ParameterDescriptor[] = [
  { name: 'p2', label: 'P2', type: 'string', required: true, valueSource: { kind: 'dynamic', dependsOn: ['p1'] } },
  { name: 'p0', label: 'P0', type: 'string', required: true, valueSource: { kind: 'free' } },
  { name: 'p1', label: 'P1', type: 'string', required: true, valueSource: { kind: 'dynamic', dependsOn: ['p0'] } },
  { name: 'independent', label: 'Ind', type: 'integer', required: false, valueSource: { kind: 'free' } },
]

describe('属性·text-selection.actions 参数图与非字符串值不变量', () => {
  it('任意标量 JSON 选项值经 encodeOptionKey/decodeOptionKey 往返保持严格类型相等', () => {
    runProperty(
      fc.property(
        fc.oneof(
          fc.string({ maxLength: 32 }),
          fc.integer({ min: -100000, max: 100000 }),
          fc.double({ min: -1e6, max: 1e6, noNaN: true, noDefaultInfinity: true }).map(n => (Object.is(n, -0) ? 0 : n)),
          fc.boolean(),
        ),
        value => {
          const decoded = decodeOptionKey(encodeOptionKey(value))
          expect(decoded).toStrictEqual(value)
        },
      ),
    )
  })

  it('上游值变更后的依赖清理具有幂等性，且绝不误改无关参数', () => {
    runProperty(
      fc.property(
        fc.string({ minLength: 1, maxLength: 16 }),
        fc.string({ minLength: 1, maxLength: 16 }),
        fc.string({ minLength: 1, maxLength: 16 }),
        fc.integer({ min: 0, max: 999 }),
        fc.string({ minLength: 1, maxLength: 16 }),
        (v0, v1, v2, ind, nextV0) => {
          const base = { p0: v0, p1: v1, p2: v2, independent: ind }
          const once = invalidateDependentValues(CHAIN_PARAMS, base, 'p0', nextV0)
          const twice = invalidateDependentValues(CHAIN_PARAMS, once.nextValues, 'p0', nextV0)

          expect(once.nextValues.p0).toBe(nextV0)
          expect(once.nextValues.p1).toBeUndefined()
          expect(once.nextValues.p2).toBeUndefined()
          expect(once.nextValues.independent).toBe(ind)
          expect(twice.nextValues).toEqual(once.nextValues)
        },
      ),
    )
  })

  it('混合固定/临时模式下，任意操作后都不会出现“固定参数依赖临时参数”的非法状态', () => {
    const modeArb = fc.constantFrom<ParameterBindingMode>('fixed', 'prompt')
    const targetArb = fc.constantFrom('p0', 'p1', 'p2', 'independent')
    runProperty(
      fc.property(
        fc.array(fc.tuple(targetArb, modeArb), { minLength: 1, maxLength: 12 }),
        steps => {
          let modes: Record<string, ParameterBindingMode> = {
            p0: 'fixed',
            p1: 'fixed',
            p2: 'fixed',
            independent: 'fixed',
          }
          for (const [paramName, nextMode] of steps) {
            modes = enforcePromptBindingInvariant(CHAIN_PARAMS, modes, paramName, nextMode)
            for (const param of CHAIN_PARAMS) {
              if (modes[param.name] === 'fixed' && param.valueSource?.kind === 'dynamic') {
                for (const dep of param.valueSource.dependsOn ?? []) {
                  expect(modes[dep]).toBe('fixed')
                }
              }
            }
          }
        },
      ),
    )
  })

  it('buildExecuteArguments 总是将划选文本精确写入 selectionParam 且保留固定与临时参数', () => {
    runProperty(
      fc.property(
        fc.string({ minLength: 1, maxLength: 40 }),
        fc.integer({ min: -100, max: 100 }),
        fc.boolean(),
        (selectionText, fixedNum, promptBool) => {
          const args = buildExecuteArguments(
            'selection',
            selectionText,
            { fixedNum },
            { promptBool },
          )
          expect(args.selection).toBe(selectionText)
          expect(args.fixedNum).toBe(fixedNum)
          expect(args.promptBool).toBe(promptBool)
        },
      ),
    )
  })
})
