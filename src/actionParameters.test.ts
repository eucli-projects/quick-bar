import { describe, expect, it } from 'vitest'
import {
  buildExecuteArguments,
  canQueryDynamicOptions,
  configurableParameters,
  decodeOptionKey,
  encodeOptionKey,
  enforcePromptBindingInvariant,
  findMissingRequiredParameters,
  invalidateDependentValues,
  isParameterValueSatisfied,
  parseParameterDraft,
  validateActionDescriptor,
  validateOutputSchema,
  validateParameterValue,
  validateRuntimeParameters,
  type ActionDescriptor,
  type ParameterBindingMode,
  type ParameterDescriptor,
} from './actionParameters'
import { buildActionButtonRegistration } from './actionRegistration'

const MULTI_ACTION_SAMPLE: ActionDescriptor = {
  id: 'multi-step',
  name: '多参数通用动作',
  selectionParam: 'content',
  parameters: [
    // Deliberately put dependent parameter BEFORE its dependency to prove
    // Quick Bar NEVER infers dependencies from field array order!
    {
      name: 'leaf',
      label: '三级项',
      type: 'string',
      required: true,
      valueSource: { kind: 'dynamic', dependsOn: ['mid'] },
    },
    {
      name: 'content',
      label: '划选内容',
      type: 'string',
      required: true,
      valueSource: { kind: 'free' },
    },
    {
      name: 'root',
      label: '一级项',
      type: 'integer',
      required: true,
      valueSource: {
        kind: 'static',
        options: [
          { value: 1, label: '分组一' },
          { value: 2, label: '分组二' },
        ],
      },
    },
    {
      name: 'mid',
      label: '二级项',
      type: 'string',
      required: true,
      valueSource: { kind: 'dynamic', dependsOn: ['root'] },
    },
    {
      name: 'strictMode',
      label: '严格模式',
      type: 'boolean',
      required: false,
      valueSource: {
        kind: 'static',
        options: [
          { value: true, label: '开启' },
          { value: false, label: '关闭' },
        ],
      },
    },
  ],
}

describe('text-selection.actions 参数与显式依赖图', () => {
  it('校验合法动作声明并拒绝缺失或非 string 的 selectionParam 以及循环依赖', () => {
    expect(validateActionDescriptor(MULTI_ACTION_SAMPLE)).toEqual({ ok: true })

    expect(
      validateActionDescriptor({
        ...MULTI_ACTION_SAMPLE,
        selectionParam: 'root', // integer, not string
      }).ok,
    ).toBe(false)

    expect(
      validateActionDescriptor({
        ...MULTI_ACTION_SAMPLE,
        selectionParam: 'missing',
      }).ok,
    ).toBe(false)

    const cyclic: ActionDescriptor = {
      id: 'cyclic',
      name: '循环依赖',
      selectionParam: 'text',
      parameters: [
        { name: 'text', label: '文本', type: 'string', required: true },
        { name: 'a', label: 'A', type: 'string', required: true, valueSource: { kind: 'dynamic', dependsOn: ['b'] } },
        { name: 'b', label: 'B', type: 'string', required: true, valueSource: { kind: 'dynamic', dependsOn: ['a'] } },
      ],
    }
    expect(validateActionDescriptor(cyclic).ok).toBe(false)
  })

  it('可配置参数自动排除 selectionParam', () => {
    const names = configurableParameters(MULTI_ACTION_SAMPLE).map(param => param.name)
    expect(names).not.toContain('content')
    expect(names).toEqual(['leaf', 'root', 'mid', 'strictMode'])
  })

  it('严格按 dependsOn 判定是否允许动态查询，不按字段顺序猜测', () => {
    const leaf = MULTI_ACTION_SAMPLE.parameters.find(p => p.name === 'leaf')!
    const mid = MULTI_ACTION_SAMPLE.parameters.find(p => p.name === 'mid')!

    expect(canQueryDynamicOptions(mid, {})).toBe(false)
    expect(canQueryDynamicOptions(leaf, {})).toBe(false)

    // root=1 satisfies mid, even though mid appears AFTER root and leaf appears BEFORE root
    expect(canQueryDynamicOptions(mid, { root: 1 })).toBe(true)
    expect(canQueryDynamicOptions(leaf, { root: 1 })).toBe(false)

    // root + mid satisfies leaf
    expect(canQueryDynamicOptions(leaf, { root: 1, mid: 'm-1' })).toBe(true)
  })

  it('变更上游参数时级联清空所有直接和间接下游参数值与缓存键，但不误清无关参数', () => {
    const currentValues = { root: 1, mid: 'm-1', leaf: 'l-1', strictMode: true }
    const { nextValues, clearedNames } = invalidateDependentValues(
      MULTI_ACTION_SAMPLE.parameters,
      currentValues,
      'root',
      2,
    )

    expect(nextValues).toEqual({ root: 2, strictMode: true })
    expect(clearedNames.sort()).toEqual(['leaf', 'mid'])
  })

  it('混合固定与临时模式遵循依赖不变量：上游设为临时则所有下游强制临时', () => {
    const initial: Record<string, ParameterBindingMode> = {
      root: 'fixed',
      mid: 'fixed',
      leaf: 'fixed',
      strictMode: 'fixed',
    }
    const next = enforcePromptBindingInvariant(MULTI_ACTION_SAMPLE.parameters, initial, 'root', 'prompt')
    expect(next).toEqual({
      root: 'prompt',
      mid: 'prompt',
      leaf: 'prompt',
      strictMode: 'fixed',
    })

    // Fixing leaf requires its upstream dependencies mid and root to be fixed as well
    const refixed = enforcePromptBindingInvariant(MULTI_ACTION_SAMPLE.parameters, next, 'leaf', 'fixed')
    expect(refixed).toEqual({
      root: 'fixed',
      mid: 'fixed',
      leaf: 'fixed',
      strictMode: 'fixed',
    })
  })

  it('非字符串选项值（number/integer/boolean）往返编码后保持原始 JSON 类型', () => {
    for (const raw of [1, 0, -5, 3.14, true, false, 'abc', '1', 'true']) {
      const encoded = encodeOptionKey(raw)
      expect(decodeOptionKey(encoded)).toStrictEqual(raw)
    }
  })

  it('支持非字符串与组合类型校验，并将 selectionParam 与固定/临时参数合并为统一 arguments', () => {
    const params: ParameterDescriptor[] = [
      { name: 'text', label: '文本', type: 'string', required: true },
      { name: 'count', label: '数量', type: 'integer', required: true },
      { name: 'flag', label: '开关', type: 'boolean', required: true },
      { name: 'tags', label: '标签', type: 'array', required: false },
      { name: 'meta', label: '元数据', type: 'object', required: false },
    ]

    expect(validateParameterValue(params[1], 3).ok).toBe(true)
    expect(validateParameterValue(params[1], 3.5).ok).toBe(false)
    expect(validateParameterValue(params[2], false).ok).toBe(true)
    expect(isParameterValueSatisfied(params[2], false)).toBe(true)
    expect(validateParameterValue(params[3], ['a', 'b']).ok).toBe(true)
    expect(validateParameterValue(params[4], { k: 1 }).ok).toBe(true)

    expect(findMissingRequiredParameters(params.slice(1), { count: 2, flag: false })).toEqual([])
    expect(findMissingRequiredParameters(params.slice(1), { count: 2 }).map(p => p.name)).toEqual(['flag'])

    const merged = buildExecuteArguments('text', '选中文本', { count: 2 }, { flag: false })
    expect(merged).toEqual({ count: 2, flag: false, text: '选中文本' })
  })

  it('有业务数据时强制要求合法的机器可读 output.schema', () => {
    expect(validateOutputSchema({ type: 'object', properties: { id: { type: 'string' } } }).ok).toBe(true)
    expect(validateOutputSchema({ type: 'array', items: { type: 'string' } }).ok).toBe(true)
    expect(validateOutputSchema({}).ok).toBe(false)
    expect(validateOutputSchema({ type: 'object' }).ok).toBe(false)
    expect(validateOutputSchema({ type: 'array' }).ok).toBe(false)

    const missingSchema: ActionDescriptor = {
      id: 'save',
      name: '保存',
      selectionParam: 'text',
      parameters: [{ name: 'text', label: '文本', type: 'string', required: true }],
      output: { hasData: true, textOptional: true },
    }
    expect(validateActionDescriptor(missingSchema).ok).toBe(false)

    const withSchema: ActionDescriptor = {
      ...missingSchema,
      output: {
        hasData: true,
        textOptional: true,
        schema: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string' } },
        },
      },
    }
    expect(validateActionDescriptor(withSchema).ok).toBe(true)
  })

  it('JSON 与数字草稿解析严格阻断非法输入，且注册与临时执行均禁止带着非法草稿提交', () => {
    const objParam: ParameterDescriptor = { name: 'meta', label: '元数据', type: 'object', required: false }
    const arrParam: ParameterDescriptor = { name: 'tags', label: '标签', type: 'array', required: true }
    const intParam: ParameterDescriptor = { name: 'limit', label: '上限', type: 'integer', required: false }

    expect(parseParameterDraft(objParam, '{"a": 1}')).toEqual({ ok: true, value: { a: 1 } })
    expect(parseParameterDraft(objParam, '{"a": ').ok).toBe(false)
    expect(parseParameterDraft(objParam, '[1, 2]').ok).toBe(false)
    expect(parseParameterDraft(objParam, '   ')).toEqual({ ok: true, value: undefined })

    expect(parseParameterDraft(arrParam, '["x"]').ok).toBe(true)
    expect(parseParameterDraft(arrParam, '{"not":"array"}').ok).toBe(false)
    expect(parseParameterDraft(intParam, '12')).toEqual({ ok: true, value: 12 })
    expect(parseParameterDraft(intParam, '3.5').ok).toBe(false)

    const action: ActionDescriptor = {
      id: 'json-action',
      name: '带 JSON 参数动作',
      selectionParam: 'text',
      parameters: [
        { name: 'text', label: '文本', type: 'string', required: true },
        objParam,
        arrParam,
      ],
    }

    // 即使可选 JSON 参数此前曾有合法旧值或已被清空，只要当前输入存在解析错误，注册必须被拒绝！
    const regRejectedOptional = buildActionButtonRegistration({
      appId: 'demo',
      appName: '演示',
      protocol: 'text-selection.actions',
      version: '1.0.0',
      action,
      bindingModes: { meta: 'fixed', tags: 'fixed' },
      values: { meta: { a: 1 }, tags: ['ok'] },
      inputErrors: { meta: 'JSON 格式不合法' },
    })
    expect(regRejectedOptional.ok).toBe(false)

    // 切换为运行时临时填写时，不再受固定草稿错误阻断
    const regPromptOk = buildActionButtonRegistration({
      appId: 'demo',
      appName: '演示',
      protocol: 'text-selection.actions',
      version: '1.0.0',
      action,
      bindingModes: { meta: 'prompt', tags: 'fixed' },
      values: { tags: ['ok'] },
      inputErrors: { meta: 'JSON 格式不合法' },
    })
    expect(regPromptOk.ok).toBe(true)

    // 运行时临时填写浮窗同样校验所有参数的 inputErrors 与必填项
    const runtimeBlocked = validateRuntimeParameters(
      [objParam, arrParam],
      { meta: { a: 1 }, tags: ['ok'] },
      { meta: 'JSON 格式不合法' },
    )
    expect(runtimeBlocked.ok).toBe(false)
    expect(validateRuntimeParameters([objParam, arrParam], { meta: { a: 1 }, tags: ['ok'] }, {})).toEqual({ ok: true })
  })
})
