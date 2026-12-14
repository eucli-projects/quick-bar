import type { ParameterDescriptor } from './actionParameters'
import type { ActionButton, DirectClient } from './types'

export type AddActionButtonInput = {
  appId: string
  appName: string
  protocol: string
  version: string
  actionId: string
  selectionParam: string
  title: string
  icon?: string
  fixedArguments: Record<string, unknown>
  promptParameters: ParameterDescriptor[]
}

export type UpdateActionButtonInput = {
  id: string
  title?: string
  icon?: string
  fixedArguments?: Record<string, unknown>
  promptParameters?: ParameterDescriptor[]
  enabled?: boolean
}

export function fetchActionButtons(client: DirectClient): Promise<ActionButton[]> {
  return client.request<ActionButton[]>('quickBar.buttons.list')
}

export function addActionButton(
  client: DirectClient,
  input: AddActionButtonInput,
): Promise<ActionButton> {
  return client.request<ActionButton>('quickBar.buttons.add', input)
}

export function updateActionButton(
  client: DirectClient,
  input: UpdateActionButtonInput,
): Promise<ActionButton> {
  return client.request<ActionButton>('quickBar.buttons.update', input)
}

export function removeActionButton(client: DirectClient, id: string): Promise<{ ok: boolean }> {
  return client.request<{ ok: boolean }>('quickBar.buttons.remove', { id })
}
