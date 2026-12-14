import * as React from 'react'
import { createDirectClient } from './directClient'
import { hostWindow, invoke, listen, writeClipboardText } from './hostGateway'
import { ParameterFieldInput } from './ParameterFieldInput'
import {
  buildExecuteArguments,
  canQueryDynamicOptions,
  invalidateDependentValues,
  validateRuntimeParameters,
  type ParameterDescriptor,
} from './actionParameters'
import {
  beginDynamicOptionLoad,
  clearDynamicOptionSearch,
  DEFAULT_DYNAMIC_OPTIONS_PAGE_LIMIT,
  failDynamicOptionLoad,
  invalidateDynamicOptionFields,
  shouldAutoFetchDynamicOptions,
  submitDynamicOptionSearch,
  succeedDynamicOptionLoad,
  updateDynamicOptionSearchDraft,
  type DynamicOptionFieldState,
} from './dynamicOptionsState'
import {
  executeServiceAction,
  formatExecuteDisplayText,
  queryServiceOptions,
} from './serviceClient'
import type { ResultPopupPayload } from './types'

export function ResultPopupApp() {
  const [payload, setPayload] = React.useState<ResultPopupPayload | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [copyState, setCopyState] = React.useState<'idle' | 'copied' | 'failed'>('idle')
  const [resultVisible, setResultVisible] = React.useState(true)
  const [formResetEpoch, setFormResetEpoch] = React.useState(0)
  const [promptValues, setPromptValues] = React.useState<Record<string, unknown>>({})
  const [inputErrors, setInputErrors] = React.useState<Record<string, string>>({})
  const [optionStates, setOptionStates] = React.useState<Record<string, DynamicOptionFieldState>>({})
  const [selectionError, setSelectionError] = React.useState<string | null>(null)
  const mountedRef = React.useRef(true)
  const sessionEpochRef = React.useRef(0)
  const optionStatesRef = React.useRef<Record<string, DynamicOptionFieldState>>({})

  const commitOptionStates = React.useCallback((
    updater: (prev: Record<string, DynamicOptionFieldState>) => Record<string, DynamicOptionFieldState>,
  ) => {
    const next = updater(optionStatesRef.current)
    optionStatesRef.current = next
    setOptionStates(next)
  }, [])

  React.useEffect(() => {
    mountedRef.current = true
    let cancelled = false
    let unlisten: (() => void) | null = null
    let unlistenVisibility: (() => void) | null = null
    void invoke<ResultPopupPayload | null>('quick_bar_result_payload')
      .then(next => {
        if (!cancelled) setPayload(next)
      })
      .catch(e => {
        if (!cancelled) setError(errorMessage(e, '读取结果窗口内容失败'))
      })
    void listen<ResultPopupPayload>('quick-bar-result', event => {
      setError(null)
      setCopyState('idle')
      setResultVisible(true)
      setPayload(event.payload)
    })
      .then(nextUnlisten => {
        if (cancelled) {
          nextUnlisten()
        } else {
          unlisten = nextUnlisten
          void invoke('quick_bar_result_popup_ready').catch(e => {
            if (!cancelled) setError(errorMessage(e, '结果窗口准备失败'))
          })
        }
      })
      .catch(e => {
        if (!cancelled) setError(errorMessage(e, '订阅结果窗口内容失败'))
      })
    void listen<{ visible: boolean }>('quick-bar-result-visibility', event => {
      setResultVisible(event.payload.visible)
    })
      .then(nextUnlisten => {
        if (cancelled) nextUnlisten()
        else unlistenVisibility = nextUnlisten
      })
    return () => {
      mountedRef.current = false
      cancelled = true
      unlisten?.()
      unlistenVisibility?.()
    }
  }, [])

  const handleClose = React.useCallback(() => {
    void invoke('hide_quick_bar_result_popup').catch(() => undefined)
  }, [])

  const resultText = payload?.status === 'done' ? (payload.text || '') : ''
  const canCopy = Boolean(resultText.trim())

  React.useEffect(() => {
    sessionEpochRef.current += 1
    if (payload?.status !== 'selecting') return
    setFormResetEpoch(epoch => epoch + 1)
    const defaults: Record<string, unknown> = {}
    for (const param of payload.promptParameters ?? []) {
      if (param.default !== undefined) defaults[param.name] = param.default
    }
    setCopyState('idle')
    setPromptValues(defaults)
    setInputErrors({})
    optionStatesRef.current = {}
    setOptionStates({})
    setSelectionError(null)
  }, [payload])

  const mergedArguments = React.useMemo(() => ({
    ...(payload?.fixedArguments ?? {}),
    ...promptValues,
  }), [payload?.fixedArguments, promptValues])

  const executeOptionQuery = React.useCallback(async (
    param: ParameterDescriptor,
    mode: 'replace' | 'append',
  ) => {
    if (payload?.status !== 'selecting') return
    if (!payload.appId || !payload.protocol || !payload.version || !payload.actionId) return
    if (!canQueryDynamicOptions(param, mergedArguments)) return

    const current = optionStatesRef.current[param.name]
    if (mode === 'append' && (!current?.hasMore || !current.nextCursor || current.status === 'loadingMore')) {
      return
    }
    const epoch = sessionEpochRef.current
    const started = beginDynamicOptionLoad(current, param, mergedArguments, { mode })
    commitOptionStates(prev => ({ ...prev, [param.name]: started.state }))

    const supportsSearch = param.valueSource?.kind === 'dynamic' && param.valueSource.supportsSearch === true
    const supportsPagination = param.valueSource?.kind === 'dynamic' && param.valueSource.supportsPagination === true
    let client: Awaited<ReturnType<typeof createDirectClient>> | null = null
    try {
      client = await createDirectClient()
      const result = await queryServiceOptions(client, {
        appId: payload.appId,
        protocol: payload.protocol,
        version: payload.version,
        actionId: payload.actionId,
        parameter: param.name,
        arguments: mergedArguments,
        ...(supportsSearch && started.search ? { search: started.search } : {}),
        ...(supportsPagination && started.cursor ? { cursor: started.cursor } : {}),
        ...(supportsPagination ? { limit: DEFAULT_DYNAMIC_OPTIONS_PAGE_LIMIT } : {}),
      })
      if (!mountedRef.current || sessionEpochRef.current !== epoch) return
      commitOptionStates(prev => ({
        ...prev,
        [param.name]: succeedDynamicOptionLoad(prev[param.name], started.requestId, result, mode),
      }))
    } catch (optionsError) {
      if (!mountedRef.current || sessionEpochRef.current !== epoch) return
      const errText = `获取「${param.label}」选项失败: ${errorMessage(optionsError, '未知错误')}`
      commitOptionStates(prev => ({
        ...prev,
        [param.name]: failDynamicOptionLoad(prev[param.name], started.requestId, errText),
      }))
    } finally {
      client?.close()
    }
  }, [commitOptionStates, mergedArguments, payload])

  React.useEffect(() => {
    if (payload?.status !== 'selecting') return
    for (const param of payload.promptParameters ?? []) {
      if (!shouldAutoFetchDynamicOptions(param, optionStatesRef.current[param.name], mergedArguments)) {
        continue
      }
      void executeOptionQuery(param, 'replace')
    }
  }, [executeOptionQuery, mergedArguments, optionStates, payload])

  const updatePromptValue = React.useCallback((
    param: ParameterDescriptor,
    nextValue: unknown,
    inputError?: string | null,
  ) => {
    const promptParams = payload?.promptParameters ?? []
    setSelectionError(null)
    const { nextValues, clearedNames } = invalidateDependentValues(
      promptParams,
      promptValues,
      param.name,
      nextValue,
    )
    setPromptValues(nextValues)
    setInputErrors(prev => {
      const next = { ...prev }
      if (inputError) next[param.name] = inputError
      else delete next[param.name]
      for (const name of clearedNames) delete next[name]
      return next
    })
    if (clearedNames.length > 0) {
      commitOptionStates(prev => invalidateDynamicOptionFields(prev, clearedNames))
    }
  }, [commitOptionStates, payload?.promptParameters, promptValues])

  const handleSearchDraftChange = React.useCallback((param: ParameterDescriptor, draft: string) => {
    commitOptionStates(prev => ({
      ...prev,
      [param.name]: updateDynamicOptionSearchDraft(prev[param.name], param, mergedArguments, draft),
    }))
  }, [commitOptionStates, mergedArguments])

  const handleSearchSubmit = React.useCallback((param: ParameterDescriptor) => {
    commitOptionStates(prev => {
      const current = prev[param.name]
      return {
        ...prev,
        [param.name]: submitDynamicOptionSearch(current, param, mergedArguments, current?.searchDraft ?? ''),
      }
    })
  }, [commitOptionStates, mergedArguments])

  const handleSearchClear = React.useCallback((param: ParameterDescriptor) => {
    commitOptionStates(prev => ({
      ...prev,
      [param.name]: clearDynamicOptionSearch(prev[param.name], param, mergedArguments),
    }))
  }, [commitOptionStates, mergedArguments])

  const handleLoadMoreOptions = React.useCallback((param: ParameterDescriptor) => {
    void executeOptionQuery(param, 'append')
  }, [executeOptionQuery])

  const handleRetryOptions = React.useCallback((param: ParameterDescriptor) => {
    const current = optionStatesRef.current[param.name]
    const retryMode = current && current.options.length > 0 && current.hasMore && current.nextCursor
      ? 'append'
      : 'replace'
    void executeOptionQuery(param, retryMode)
  }, [executeOptionQuery])

  const handleConfirmSelection = React.useCallback(async () => {
    if (payload?.status !== 'selecting') return
    const promptParams = payload.promptParameters ?? []
    if (!payload.appId || !payload.protocol || !payload.version || !payload.actionId || !payload.selectionParam || !payload.selectedText) {
      setSelectionError('临时参数执行上下文不完整')
      return
    }
    const validation = validateRuntimeParameters(promptParams, promptValues, inputErrors)
    if (!validation.ok) {
      setSelectionError(validation.message)
      return
    }

    const title = payload.title
    const loadingPayload: ResultPopupPayload = { title, status: 'loading' }
    setPayload(loadingPayload)
    await invoke('update_quick_bar_result_popup', { payload: loadingPayload }).catch(() => undefined)
    let client: Awaited<ReturnType<typeof createDirectClient>> | null = null
    try {
      client = await createDirectClient()
      const args = buildExecuteArguments(
        payload.selectionParam,
        payload.selectedText,
        payload.fixedArguments ?? {},
        promptValues,
      )
      const response = await executeServiceAction(client, {
        appId: payload.appId,
        protocol: payload.protocol,
        version: payload.version,
        actionId: payload.actionId,
        arguments: args,
      })
      const donePayload: ResultPopupPayload = {
        title,
        status: 'done',
        text: formatExecuteDisplayText(response),
        data: response.data,
      }
      setPayload(donePayload)
      await invoke('update_quick_bar_result_popup', { payload: donePayload })
    } catch (invokeError) {
      const errorPayload: ResultPopupPayload = {
        title,
        status: 'error',
        errorText: errorMessage(invokeError, '动作执行失败'),
      }
      setPayload(errorPayload)
      await invoke('update_quick_bar_result_popup', { payload: errorPayload }).catch(() => undefined)
    } finally {
      client?.close()
    }
  }, [inputErrors, payload, promptValues])

  const handleCancelSelection = React.useCallback(() => {
    void invoke('hide_quick_bar_result_popup').catch(() => undefined)
  }, [])

  const handleCopy = React.useCallback(async () => {
    if (!canCopy) return
    try {
      await writeClipboardText(resultText)
      setCopyState('copied')
      window.setTimeout(() => setCopyState('idle'), 1400)
    } catch {
      setCopyState('failed')
    }
  }, [canCopy, resultText])

  const handleStartDragging = React.useCallback((event: React.MouseEvent) => {
    if (event.button !== 0) return
    void invoke('quick_bar_result_drag_started')
      .then(() => hostWindow.startDragging())
      .catch(() => undefined)
  }, [])

  React.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') handleClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [handleClose])

  const title = payload?.title || 'Quick Bar 结果'
  return (
    <main className={`quickbar-result-shell${resultVisible ? '' : ' quickbar-result-shell--hidden'}`} aria-label="Quick Bar 结果浮窗" aria-hidden={!resultVisible}>
      <section className="quickbar-result-popup" aria-live="polite">
        <div className="quickbar-result-header">
          <div className="quickbar-result-drag-region" onMouseDown={handleStartDragging}>
            <span className="quickbar-result-title">{title}</span>
            <span className="quickbar-result-subtitle">划词动作执行结果</span>
          </div>
          <div className="quickbar-result-actions">
            <button type="button" className="quickbar-result-action" onClick={handleCopy} disabled={!canCopy} aria-label="复制结果">
              {copyState === 'copied' ? '已复制' : copyState === 'failed' ? '复制失败' : '复制'}
            </button>
            <button type="button" className="quickbar-result-close" onClick={handleClose} aria-label="关闭结果浮窗">×</button>
          </div>
        </div>
        <div className="quickbar-result-body">
          {error ? (
            <p className="quickbar-result-error">{error}</p>
          ) : !payload || payload.status === 'loading' ? (
            <div className="quickbar-result-spinner" aria-label="动作执行中">
              <svg viewBox="0 0 24 24" width="28" height="28">
                <circle className="quickbar-result-spinner-track" cx="12" cy="12" r="10" fill="none" strokeWidth="3" />
                <circle className="quickbar-result-spinner-ring" cx="12" cy="12" r="10" fill="none" strokeWidth="3" strokeDasharray="40 60" strokeLinecap="round">
                  <animateTransform attributeName="transform" type="rotate" from="0 12 12" to="360 12 12" dur="1s" repeatCount="indefinite" />
                </circle>
              </svg>
              <p>动作执行中...</p>
            </div>
          ) : payload.status === 'error' ? (
            <p className="quickbar-result-error">{payload.errorText || '动作执行失败'}</p>
          ) : payload.status === 'selecting' ? (
            <ResultSelectionForm
              formResetEpoch={formResetEpoch}
              promptParameters={payload.promptParameters ?? []}
              promptValues={promptValues}
              inputErrors={inputErrors}
              mergedArguments={mergedArguments}
              optionStates={optionStates}
              error={selectionError}
              onChange={updatePromptValue}
              onSearchDraftChange={handleSearchDraftChange}
              onSearchSubmit={handleSearchSubmit}
              onSearchClear={handleSearchClear}
              onLoadMoreOptions={handleLoadMoreOptions}
              onRetryOptions={handleRetryOptions}
              onConfirm={handleConfirmSelection}
              onCancel={handleCancelSelection}
            />
          ) : (
            <pre className="quickbar-result-text">{payload.text || '执行完成'}</pre>
          )}
        </div>
      </section>
    </main>
  )
}

function ResultSelectionForm(props: {
  formResetEpoch: number
  promptParameters: ParameterDescriptor[]
  promptValues: Record<string, unknown>
  inputErrors: Record<string, string>
  mergedArguments: Record<string, unknown>
  optionStates: Record<string, DynamicOptionFieldState>
  error: string | null
  onChange: (param: ParameterDescriptor, value: unknown, inputError?: string | null) => void
  onSearchDraftChange: (param: ParameterDescriptor, draft: string) => void
  onSearchSubmit: (param: ParameterDescriptor) => void
  onSearchClear: (param: ParameterDescriptor) => void
  onLoadMoreOptions: (param: ParameterDescriptor) => void
  onRetryOptions: (param: ParameterDescriptor) => void
  onConfirm: () => void
  onCancel: () => void
}) {
  const {
    formResetEpoch,
    promptParameters,
    promptValues,
    inputErrors,
    mergedArguments,
    optionStates,
    error,
    onChange,
    onSearchDraftChange,
    onSearchSubmit,
    onSearchClear,
    onLoadMoreOptions,
    onRetryOptions,
    onConfirm,
    onCancel,
  } = props

  const hasInvalidPromptInput = promptParameters.some(param => Boolean(inputErrors[param.name]))

  return (
    <div className="quickbar-result-selection-form">
      <p className="quickbar-result-selection-intro">请填写本次执行所需的参数。</p>
      <div className="quickbar-result-selection-fields">
        {promptParameters.map(param => {
          const waitingDeps = param.valueSource?.kind === 'dynamic'
            && !canQueryDynamicOptions(param, mergedArguments)
          return (
            <div key={`${formResetEpoch}:${param.name}`} className="quickbar-result-config-field">
              <span className="quickbar-result-config-field-label">{param.label}{param.required ? ' *' : ''}</span>
              <ParameterFieldInput
                parameter={param}
                value={promptValues[param.name]}
                optionState={optionStates[param.name]}
                waitingForDependencies={waitingDeps}
                inputError={inputErrors[param.name] ?? null}
                onChange={(nextVal, err) => onChange(param, nextVal, err)}
                onSearchDraftChange={draft => onSearchDraftChange(param, draft)}
                onSearchSubmit={() => onSearchSubmit(param)}
                onSearchClear={() => onSearchClear(param)}
                onLoadMoreOptions={() => onLoadMoreOptions(param)}
                onRetryOptions={() => onRetryOptions(param)}
              />
            </div>
          )
        })}
      </div>
      {error ? <p className="quickbar-result-error" role="alert">{error}</p> : null}
      <div className="quickbar-result-selection-actions">
        <button type="button" className="quickbar-result-selection-secondary" onClick={onCancel}>取消</button>
        <button type="button" className="quickbar-result-selection-primary" onClick={onConfirm} disabled={hasInvalidPromptInput}>确定执行</button>
      </div>
    </div>
  )
}

function errorMessage(error: unknown, fallback: string): string {
  return String((error as { message?: string })?.message || error || fallback)
}
