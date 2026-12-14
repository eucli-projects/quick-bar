import {
  configurableParameters,
  validateActionDescriptor,
  validateParameterValue,
  type ActionDescriptor,
  type ParameterBindingMode,
  type ParameterDescriptor,
} from './actionParameters'
import type { AddActionButtonInput } from './actionButtonsClient'

export type ActionButtonRegistrationRequest = {
  appId: string
  appName: string
  protocol: string
  version: string
  action: ActionDescriptor
  bindingModes: Record<string, ParameterBindingMode>
  values: Record<string, unknown>
  inputErrors?: Record<string, string>
  titleDraft?: string
  iconDraft?: string
}

export type ActionButtonRegistrationDecision =
  | { ok: true; input: AddActionButtonInput }
  | { ok: false; message: string }

export function buildActionButtonRegistration(
  request: ActionButtonRegistrationRequest,
): ActionButtonRegistrationDecision {
  const actionCheck = validateActionDescriptor(request.action)
  if (!actionCheck.ok) return actionCheck

  const title = (request.titleDraft ?? request.action.name).trim()
  if (!title) return { ok: false, message: '按钮名称不能为空' }

  const configurable = configurableParameters(request.action)
  const fixedArguments: Record<string, unknown> = {}
  const promptParameters: ParameterDescriptor[] = []

  for (const param of configurable) {
    const mode: ParameterBindingMode = request.bindingModes[param.name] === 'prompt' ? 'prompt' : 'fixed'
    if (mode === 'prompt') {
      promptParameters.push(param)
      continue
    }
    const draftError = request.inputErrors?.[param.name]?.trim()
    if (draftError) {
      return { ok: false, message: `参数「${param.label}」输入不合法：${draftError}` }
    }
    const rawValue = request.values[param.name]
    const validation = validateParameterValue(param, rawValue)
    if (!validation.ok) return validation
    if (rawValue !== undefined && rawValue !== null) {
      fixedArguments[param.name] = rawValue
    }
  }

  return {
    ok: true,
    input: {
      appId: request.appId.trim(),
      appName: request.appName.trim() || request.appId.trim(),
      protocol: request.protocol.trim(),
      version: request.version.trim(),
      actionId: request.action.id.trim(),
      selectionParam: request.action.selectionParam,
      title,
      ...(request.iconDraft?.trim() ? { icon: request.iconDraft.trim() } : {}),
      fixedArguments,
      promptParameters,
    },
  }
}
