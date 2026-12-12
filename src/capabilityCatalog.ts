import type { HostCapabilityError, HostCapabilityItem } from './hostCapabilityClient'

export type AppCapabilityGroup = {
  appId: string
  appName: string
  capabilities: HostCapabilityItem[]
  errors: HostCapabilityError[]
}

/**
 * 按应用聚合能力与读取错误：一个 App 一张卡片，卡片内保留宿主返回顺序，
 * 卡片之间按展示名排序。空 `appId` 依次回退到 `appName`，再回退到占位键。
 */
export function groupCapabilitiesByApp(
  capabilities: HostCapabilityItem[],
  errors: HostCapabilityError[],
): AppCapabilityGroup[] {
  const groups = new Map<string, AppCapabilityGroup>()
  const ensureGroup = (appId: string, appName: string) => {
    const key = appId || appName || 'unknown-app'
    const current = groups.get(key)
    if (current) return current
    const next: AppCapabilityGroup = {
      appId: key,
      appName: appName || appId || '未知应用',
      capabilities: [],
      errors: [],
    }
    groups.set(key, next)
    return next
  }
  for (const item of capabilities) {
    ensureGroup(item.appId, item.appName || item.appId).capabilities.push(item)
  }
  for (const error of errors) {
    ensureGroup(error.appId || '', error.appName || error.appId || '').errors.push(error)
  }
  return [...groups.values()].sort((left, right) =>
    (left.appName || left.appId).localeCompare(right.appName || right.appId),
  )
}

/** 刷新单个应用后，仅替换该应用的能力，其余应用原样保留。 */
export function mergeCapabilitiesForApp(
  current: HostCapabilityItem[],
  appId: string,
  next: HostCapabilityItem[],
): HostCapabilityItem[] {
  return current.filter(item => item.appId !== appId).concat(next)
}

/** 刷新单个应用后，仅替换该应用的错误，其余错误原样保留。 */
export function mergeErrorsForApp(
  current: HostCapabilityError[],
  appId: string,
  next: HostCapabilityError[],
): HostCapabilityError[] {
  return current.filter(error => error.appId !== appId).concat(next)
}
