import { resolveButtonIconId } from './buttonIcons'
import {
  capabilityKey,
  configSelectionKeyFor,
  configToRecord,
  firstMissingConfigField,
  type ConfigSelection,
} from './capabilityConfig'
import type { HostCapabilityConfigField, HostCapabilityItem } from './hostCapabilityClient'
import type { AddRegistryButtonInput } from './registryClient'
import type { RegistryButtonMode } from './types'

export type CapabilityRegistrationDraft = {
  /** 用户可能尚未改过名称：缺省回退到能力标题，再回退到能力编号。 */
  titleDraft?: string | null
  /** 用户可能尚未挑过图标：缺省回退到宿主建议图标，再回退到种子图标。 */
  iconDraft?: string | null
}

export type CapabilityRegistrationDecision =
  | { ok: true; input: AddRegistryButtonInput }
  | { ok: false; message: string }

/**
 * 快捷按钮注册的唯一校验/归一化入口。
 *
 * - `direct`：所有配置字段必须有值，提交完整配置；
 * - `lazySelect`：不要求配置，配置固定为空，真正的字段选择推迟到结果窗；
 * - 名称必填（首尾去空白），图标始终解析为合法精选图标。
 */
export function buildCapabilityRegistration(
  item: HostCapabilityItem,
  mode: RegistryButtonMode,
  selections: ConfigSelection,
  draft: CapabilityRegistrationDraft = {},
): CapabilityRegistrationDecision {
  const keyOf = (field: HostCapabilityConfigField) => configSelectionKeyFor(item, field)
  const configFields = item.configFields ?? []

  if (mode === 'direct') {
    const missingField = firstMissingConfigField(configFields, selections, keyOf)
    if (missingField) return { ok: false, message: `请先选择：${missingField.label}` }
  }

  const title = String(draft.titleDraft ?? item.title ?? item.capabilityId ?? '').trim()
  if (!title) return { ok: false, message: '请填写按钮名称' }

  return {
    ok: true,
    input: {
      app: item.app,
      appId: item.appId,
      capabilityId: item.capabilityId,
      title,
      icon: resolveButtonIconId(draft.iconDraft ?? item.icon, capabilityKey(item)),
      mode,
      config: mode === 'lazySelect' ? {} : configToRecord(configFields, selections, keyOf),
      configFields,
    },
  }
}
