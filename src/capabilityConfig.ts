import type { HostCapabilityConfigField } from './hostCapabilityClient'

/** 一次能力注册/临时选择期间，用户按字段选中的配置值。 */
export type ConfigSelection = Record<string, string>

/** 字段在配置选择表中的键：不同能力对同名字段必须互不干扰。 */
export type ConfigSelectionKey = (field: HostCapabilityConfigField) => string

export type CapabilityIdentity = {
  appId: string
  capabilityId: string
}

export function capabilityKey(item: CapabilityIdentity): string {
  return `${item.appId}:${item.capabilityId}`
}

export function configSelectionKeyFor(
  capability: CapabilityIdentity,
  field: HostCapabilityConfigField,
): string {
  return `${capabilityKey(capability)}:${field.id}`
}

/**
 * 把已选配置收敛为提交给宿主的对象：只保留有值的字段。
 *
 * 使用 `Object.fromEntries`（CreateDataProperty）而非逐项赋值，避免宿主字段名
 * 恰为 `__proto__` 时改写对象原型而不是形成自有属性。
 */
export function configToRecord(
  fields: HostCapabilityConfigField[],
  selections: ConfigSelection,
  keyOf: ConfigSelectionKey,
): Record<string, unknown> {
  return Object.fromEntries(
    fields.flatMap(field => {
      const value = selections[keyOf(field)]
      return value ? [[field.id, value] as const] : []
    }),
  )
}

/** 当前字段是否已满足加载选项的前置条件：首个字段恒可加载，其余要求前序字段均有值。 */
export function canLoadFieldOptions(
  fields: HostCapabilityConfigField[],
  field: HostCapabilityConfigField,
  selections: ConfigSelection,
  keyOf: ConfigSelectionKey,
): boolean {
  const fieldIndex = fields.findIndex(candidate => candidate.id === field.id)
  if (fieldIndex <= 0) return true
  return fields
    .slice(0, fieldIndex)
    .every(previousField => Boolean(selections[keyOf(previousField)]))
}

/** 返回第一个未选择值的字段；全部已选时返回 `null`。 */
export function firstMissingConfigField(
  fields: HostCapabilityConfigField[],
  selections: ConfigSelection,
  keyOf: ConfigSelectionKey,
): HostCapabilityConfigField | null {
  for (const field of fields) {
    if (!selections[keyOf(field)]) return field
  }
  return null
}
