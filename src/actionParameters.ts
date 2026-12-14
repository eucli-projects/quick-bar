export type ParameterValueType =
  | 'string'
  | 'number'
  | 'integer'
  | 'boolean'
  | 'array'
  | 'object'

export type ActionOptionItem = {
  value: unknown
  label: string
  description?: string
  icon?: string
}

export type ParameterValueSource =
  | { kind: 'free' }
  | { kind: 'static'; options: ActionOptionItem[] }
  | {
      kind: 'dynamic'
      dependsOn?: string[]
      supportsSearch?: boolean
      supportsPagination?: boolean
    }

export type ParameterDescriptor = {
  name: string
  label: string
  description?: string
  type: ParameterValueType
  semantic?: string
  required: boolean
  default?: unknown
  valueSource?: ParameterValueSource
}

export type ActionOutputDescriptor = {
  hasData?: boolean
  textOptional?: boolean
  description?: string
  schema?: Record<string, unknown>
}

export type ActionDescriptor = {
  id: string
  name: string
  description?: string
  selectionParam: string
  parameters: ParameterDescriptor[]
  output?: ActionOutputDescriptor
}

export type ParameterBindingMode = 'fixed' | 'prompt'

export type ValidationResult = { ok: true } | { ok: false; message: string }

export type ParsedDraftResult =
  | { ok: true; value: unknown }
  | { ok: false; message: string }

const VALID_JSON_SCHEMA_TYPES = new Set([
  'object',
  'array',
  'string',
  'number',
  'integer',
  'boolean',
])

export function validateOutputSchema(schema: unknown): ValidationResult {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return { ok: false, message: 'output.schema 必须是非空 JSON Schema 对象' }
  }
  const record = schema as Record<string, unknown>
  const hasCombinator = (Array.isArray(record.oneOf) && record.oneOf.length > 0)
    || (Array.isArray(record.anyOf) && record.anyOf.length > 0)
  const rawType = record.type
  if (rawType === undefined) {
    if (hasCombinator) return { ok: true }
    return { ok: false, message: 'output.schema 缺少合法 type 或 oneOf/anyOf 声明' }
  }
  if (typeof rawType !== 'string' || !VALID_JSON_SCHEMA_TYPES.has(rawType)) {
    return { ok: false, message: `output.schema 根类型不合法: ${String(rawType)}` }
  }
  if (rawType === 'object') {
    const props = record.properties
    if (!props || typeof props !== 'object' || Array.isArray(props)) {
      return { ok: false, message: 'object 类型的 output.schema 必须声明 properties 对象' }
    }
  }
  if (rawType === 'array') {
    const items = record.items
    if (!items || typeof items !== 'object' || Array.isArray(items)) {
      return { ok: false, message: 'array 类型的 output.schema 必须声明 items 对象' }
    }
  }
  return { ok: true }
}

export function configurableParameters(action: ActionDescriptor): ParameterDescriptor[] {
  return action.parameters.filter(param => param.name !== action.selectionParam)
}

export function parameterDependencies(param: ParameterDescriptor): string[] {
  if (param.valueSource?.kind !== 'dynamic') return []
  return Array.isArray(param.valueSource.dependsOn) ? param.valueSource.dependsOn : []
}

export function validateActionDescriptor(action: ActionDescriptor): ValidationResult {
  if (!action.id.trim()) return { ok: false, message: '动作缺少 id' }
  if (!action.name.trim()) return { ok: false, message: `动作 ${action.id} 缺少 name` }
  if (!Array.isArray(action.parameters) || action.parameters.length === 0) {
    return { ok: false, message: `动作 ${action.id} 缺少参数声明` }
  }

  const byName = new Map<string, ParameterDescriptor>()
  for (const param of action.parameters) {
    if (!param.name.trim()) return { ok: false, message: `动作 ${action.id} 存在空参数名` }
    if (byName.has(param.name)) {
      return { ok: false, message: `动作 ${action.id} 参数名重复: ${param.name}` }
    }
    byName.set(param.name, param)
  }

  const selectionParam = byName.get(action.selectionParam)
  if (!selectionParam) {
    return { ok: false, message: `动作 ${action.id} 的 selectionParam 未在 parameters 中声明` }
  }
  if (selectionParam.type !== 'string') {
    return { ok: false, message: `动作 ${action.id} 的 selectionParam 必须为 string 类型` }
  }

  for (const param of action.parameters) {
    for (const dep of parameterDependencies(param)) {
      if (!byName.has(dep)) {
        return { ok: false, message: `参数 ${param.name} 依赖未声明的参数 ${dep}` }
      }
    }
  }

  const visiting = new Set<string>()
  const visited = new Set<string>()
  const hasCycle = (name: string): boolean => {
    if (visiting.has(name)) return true
    if (visited.has(name)) return false
    visiting.add(name)
    const param = byName.get(name)
    if (param) {
      for (const dep of parameterDependencies(param)) {
        if (hasCycle(dep)) return true
      }
    }
    visiting.delete(name)
    visited.add(name)
    return false
  }
  for (const name of byName.keys()) {
    if (hasCycle(name)) {
      return { ok: false, message: `动作 ${action.id} 的参数依赖存在循环` }
    }
  }

  if (action.output?.hasData === true) {
    const schemaCheck = validateOutputSchema(action.output.schema)
    if (!schemaCheck.ok) {
      return { ok: false, message: `动作 ${action.id} 声明有业务输出数据，但 ${schemaCheck.message}` }
    }
  }

  return { ok: true }
}

export function parseParameterDraft(
  param: ParameterDescriptor,
  raw: string,
): ParsedDraftResult {
  const trimmed = raw.trim()
  switch (param.type) {
    case 'string':
      return { ok: true, value: raw }
    case 'boolean':
      if (!trimmed) return { ok: true, value: undefined }
      if (trimmed === 'true') return { ok: true, value: true }
      if (trimmed === 'false') return { ok: true, value: false }
      return { ok: false, message: '请选择合法布尔值' }
    case 'integer': {
      if (!trimmed) return { ok: true, value: undefined }
      if (!/^[+-]?\d+$/.test(trimmed)) {
        return { ok: false, message: '请输入有效整数' }
      }
      const parsed = Number(trimmed)
      if (!Number.isSafeInteger(parsed)) {
        return { ok: false, message: '整数超出安全范围' }
      }
      return { ok: true, value: parsed }
    }
    case 'number': {
      if (!trimmed) return { ok: true, value: undefined }
      const parsed = Number(trimmed)
      if (!Number.isFinite(parsed)) {
        return { ok: false, message: '请输入有效数字' }
      }
      return { ok: true, value: parsed }
    }
    case 'array':
    case 'object': {
      if (!trimmed) return { ok: true, value: undefined }
      try {
        const parsed = JSON.parse(raw) as unknown
        const valid = param.type === 'array'
          ? Array.isArray(parsed)
          : Boolean(parsed && typeof parsed === 'object' && !Array.isArray(parsed))
        if (!valid) {
          return {
            ok: false,
            message: param.type === 'array' ? '请输入合法 JSON 数组' : '请输入合法 JSON 对象',
          }
        }
        return { ok: true, value: parsed }
      } catch {
        return { ok: false, message: 'JSON 格式不合法' }
      }
    }
    default:
      return { ok: false, message: `不支持的参数类型: ${String(param.type)}` }
  }
}

export function validateRuntimeParameters(
  parameters: readonly ParameterDescriptor[],
  values: Record<string, unknown>,
  inputErrors: Record<string, string> = {},
): ValidationResult {
  for (const param of parameters) {
    const draftError = inputErrors[param.name]?.trim()
    if (draftError) {
      return { ok: false, message: `参数「${param.label}」输入不合法：${draftError}` }
    }
    const check = validateParameterValue(param, values[param.name])
    if (!check.ok) return check
  }
  return { ok: true }
}

export function isParameterValueSatisfied(param: ParameterDescriptor, value: unknown): boolean {
  if (value === undefined || value === null) return false
  if (param.type === 'string') return typeof value === 'string' && value.trim().length > 0
  return validateParameterValue(param, value).ok
}

export function validateParameterValue(param: ParameterDescriptor, value: unknown): ValidationResult {
  if (value === undefined || value === null) {
    if (param.required) return { ok: false, message: `参数「${param.label}」为必填项` }
    return { ok: true }
  }
  switch (param.type) {
    case 'string':
      if (typeof value !== 'string') return { ok: false, message: `参数「${param.label}」必须是文本` }
      if (param.required && !value.trim()) return { ok: false, message: `参数「${param.label}」不能为空` }
      return { ok: true }
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        return { ok: false, message: `参数「${param.label}」必须是有效数字` }
      }
      return { ok: true }
    case 'integer':
      if (typeof value !== 'number' || !Number.isInteger(value)) {
        return { ok: false, message: `参数「${param.label}」必须是整数` }
      }
      return { ok: true }
    case 'boolean':
      if (typeof value !== 'boolean') return { ok: false, message: `参数「${param.label}」必须是布尔值` }
      return { ok: true }
    case 'array':
      if (!Array.isArray(value)) return { ok: false, message: `参数「${param.label}」必须是数组` }
      return { ok: true }
    case 'object':
      if (typeof value !== 'object' || Array.isArray(value)) {
        return { ok: false, message: `参数「${param.label}」必须是 JSON 对象` }
      }
      return { ok: true }
    default:
      return { ok: false, message: `不支持的参数类型: ${String(param.type)}` }
  }
}

export function canQueryDynamicOptions(
  param: ParameterDescriptor,
  resolvedValues: Record<string, unknown>,
): boolean {
  if (param.valueSource?.kind !== 'dynamic') return false
  for (const dep of parameterDependencies(param)) {
    const depValue = resolvedValues[dep]
    if (depValue === undefined || depValue === null) return false
    if (typeof depValue === 'string' && !depValue.trim()) return false
  }
  return true
}

export function collectTransitiveDependents(
  parameters: readonly ParameterDescriptor[],
  changedName: string,
): string[] {
  const result = new Set<string>()
  const queue = [changedName]
  while (queue.length > 0) {
    const current = queue.shift()!
    for (const param of parameters) {
      if (result.has(param.name)) continue
      if (parameterDependencies(param).includes(current)) {
        result.add(param.name)
        queue.push(param.name)
      }
    }
  }
  return [...result]
}

export function collectTransitiveDependencies(
  parameters: readonly ParameterDescriptor[],
  targetName: string,
): string[] {
  const byName = new Map(parameters.map(param => [param.name, param]))
  const result = new Set<string>()
  const queue = [targetName]
  while (queue.length > 0) {
    const current = queue.shift()!
    const param = byName.get(current)
    if (!param) continue
    for (const dep of parameterDependencies(param)) {
      if (result.has(dep)) continue
      result.add(dep)
      queue.push(dep)
    }
  }
  return [...result]
}

export function invalidateDependentValues(
  parameters: readonly ParameterDescriptor[],
  currentValues: Record<string, unknown>,
  changedName: string,
  nextValue: unknown,
): { nextValues: Record<string, unknown>; clearedNames: string[] } {
  const clearedNames = collectTransitiveDependents(parameters, changedName)
  const nextValues: Record<string, unknown> = { ...currentValues }
  if (nextValue === undefined) {
    delete nextValues[changedName]
  } else {
    nextValues[changedName] = nextValue
  }
  for (const dependent of clearedNames) {
    delete nextValues[dependent]
  }
  return { nextValues, clearedNames }
}

export function enforcePromptBindingInvariant(
  parameters: readonly ParameterDescriptor[],
  currentModes: Record<string, ParameterBindingMode>,
  targetName: string,
  nextMode: ParameterBindingMode,
): Record<string, ParameterBindingMode> {
  const next: Record<string, ParameterBindingMode> = { ...currentModes, [targetName]: nextMode }
  if (nextMode === 'prompt') {
    for (const dependent of collectTransitiveDependents(parameters, targetName)) {
      next[dependent] = 'prompt'
    }
  } else {
    for (const dependency of collectTransitiveDependencies(parameters, targetName)) {
      next[dependency] = 'fixed'
    }
  }
  return next
}

export function findMissingRequiredParameters(
  parameters: readonly ParameterDescriptor[],
  values: Record<string, unknown>,
): ParameterDescriptor[] {
  return parameters.filter(param => param.required && !isParameterValueSatisfied(param, values[param.name]))
}

export function buildExecuteArguments(
  selectionParam: string,
  selectedText: string,
  fixedArguments: Record<string, unknown>,
  promptArguments: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    ...fixedArguments,
    ...promptArguments,
    [selectionParam]: selectedText,
  }
}

export function encodeOptionKey(value: unknown): string {
  return JSON.stringify(value)
}

export function decodeOptionKey(encoded: string): unknown {
  if (!encoded) return undefined
  return JSON.parse(encoded) as unknown
}

export function formatDependencyContextSignature(
  param: ParameterDescriptor,
  values: Record<string, unknown>,
): string {
  const deps = parameterDependencies(param)
  return JSON.stringify(deps.map(dep => [dep, values[dep] ?? null]))
}
