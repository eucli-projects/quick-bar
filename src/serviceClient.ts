import type { DirectClient } from './types'
import type { ActionDescriptor, ActionOptionItem } from './actionParameters'
import {
  TEXT_SELECTION_PROTOCOL,
  type DiscoveredServiceError,
  type DiscoveredServiceProvider,
} from './serviceCatalog'

export type DiscoverServicesRequest = {
  protocol?: string
  includeIcon?: boolean
}

export type DiscoverServicesResponse = {
  protocol: string
  providers: DiscoveredServiceProvider[]
  errors: DiscoveredServiceError[]
}

export type ServiceTargetRequest = {
  appId: string
  protocol?: string
  version: string
}

export type ServiceActionsResponse = {
  protocol: string
  version: string
  actions: ActionDescriptor[]
}

export type ServiceQueryOptionsRequest = {
  appId: string
  protocol?: string
  version: string
  actionId: string
  parameter: string
  arguments: Record<string, unknown>
  search?: string
  cursor?: string | null
  limit?: number
}

export type ServiceQueryOptionsResponse = {
  options: ActionOptionItem[]
  nextCursor?: string | null
  hasMore?: boolean
}

export type ServiceExecuteRequest = {
  appId: string
  protocol?: string
  version: string
  actionId: string
  arguments: Record<string, unknown>
  requestId?: string
  timeoutMs?: number
}

export type ServiceExecuteResponse = {
  status: 'completed'
  text?: string | null
  data?: unknown
}

export async function discoverServices(
  client: DirectClient,
  request: DiscoverServicesRequest = {},
): Promise<DiscoverServicesResponse> {
  const data = await client.request<DiscoverServicesResponse>('quickBar.services.discover', {
    protocol: request.protocol || TEXT_SELECTION_PROTOCOL,
    includeIcon: request.includeIcon === true,
  })
  if (!Array.isArray(data.providers)) {
    throw new Error('宿主服务发现协议错误: providers 必须是数组')
  }
  return {
    protocol: typeof data.protocol === 'string' ? data.protocol : TEXT_SELECTION_PROTOCOL,
    providers: data.providers,
    errors: Array.isArray(data.errors) ? data.errors : [],
  }
}

export async function listServiceActions(
  client: DirectClient,
  request: ServiceTargetRequest,
): Promise<ServiceActionsResponse> {
  const data = await client.request<ServiceActionsResponse>('quickBar.services.listActions', {
    appId: request.appId,
    protocol: request.protocol || TEXT_SELECTION_PROTOCOL,
    version: request.version,
  })
  if (!Array.isArray(data.actions)) {
    throw new Error('提供方动作清单协议错误: actions 必须是数组')
  }
  return data
}

export async function queryServiceOptions(
  client: DirectClient,
  request: ServiceQueryOptionsRequest,
): Promise<ServiceQueryOptionsResponse> {
  const data = await client.request<ServiceQueryOptionsResponse>('quickBar.services.queryOptions', {
    appId: request.appId,
    protocol: request.protocol || TEXT_SELECTION_PROTOCOL,
    version: request.version,
    actionId: request.actionId,
    parameter: request.parameter,
    arguments: request.arguments,
    ...(request.search ? { search: request.search } : {}),
    ...(request.cursor ? { cursor: request.cursor } : {}),
    ...(typeof request.limit === 'number' ? { limit: request.limit } : {}),
  })
  if (!Array.isArray(data.options)) {
    throw new Error('提供方动态选项协议错误: options 必须是数组')
  }
  return {
    options: data.options,
    nextCursor: data.nextCursor ?? null,
    hasMore: data.hasMore === true,
  }
}

export async function executeServiceAction(
  client: DirectClient,
  request: ServiceExecuteRequest,
): Promise<ServiceExecuteResponse> {
  return client.request<ServiceExecuteResponse>('quickBar.services.execute', {
    appId: request.appId,
    protocol: request.protocol || TEXT_SELECTION_PROTOCOL,
    version: request.version,
    actionId: request.actionId,
    arguments: request.arguments,
    ...(request.requestId ? { requestId: request.requestId } : {}),
    ...(typeof request.timeoutMs === 'number' ? { timeoutMs: request.timeoutMs } : {}),
  })
}

export function formatExecuteDisplayText(response: ServiceExecuteResponse): string {
  if (typeof response.text === 'string' && response.text.trim()) {
    return response.text.trim()
  }
  if (response.data !== undefined && response.data !== null) {
    return JSON.stringify(response.data, null, 2)
  }
  return '执行完成'
}
