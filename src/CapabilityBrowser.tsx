import * as React from 'react'
import { Plus, RefreshCw, X } from 'lucide-react'
import type { DirectClient } from './types'
import { addActionButton } from './actionButtonsClient'
import { ButtonIconPicker } from './ButtonIconPicker'
import { randomButtonIconId } from './buttonIcons'
import { QuickActionButton } from './QuickActionButton'
import { ParameterFieldInput } from './ParameterFieldInput'
import {
  canQueryDynamicOptions,
  configurableParameters,
  enforcePromptBindingInvariant,
  invalidateDependentValues,
  type ActionDescriptor,
  type ParameterBindingMode,
  type ParameterDescriptor,
} from './actionParameters'
import { buildActionButtonRegistration } from './actionRegistration'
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
  buildProviderCatalog,
  TEXT_SELECTION_PROTOCOL,
  type DiscoveredServiceError,
  type DiscoveredServiceProvider,
  type ProviderCatalogEntry,
} from './serviceCatalog'
import {
  discoverServices,
  listServiceActions,
  queryServiceOptions,
} from './serviceClient'

type CapabilityBrowserProps = {
  client: DirectClient
}

type ActiveServiceSession = {
  appId: string
  appName: string
  protocol: string
  version: string
  actions: ActionDescriptor[]
}

export function CapabilityBrowser(props: CapabilityBrowserProps) {
  const { client } = props
  const [providers, setProviders] = React.useState<DiscoveredServiceProvider[] | null>(null)
  const [diagnostics, setDiagnostics] = React.useState<DiscoveredServiceError[]>([])
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  const [connectingTarget, setConnectingTarget] = React.useState<string | null>(null)
  const [activeSession, setActiveSession] = React.useState<ActiveServiceSession | null>(null)
  const [selectedActionId, setSelectedActionId] = React.useState<string | null>(null)
  const [formResetEpoch, setFormResetEpoch] = React.useState(0)
  const [paramValues, setParamValues] = React.useState<Record<string, unknown>>({})
  const [inputErrors, setInputErrors] = React.useState<Record<string, string>>({})
  const [bindingModes, setBindingModes] = React.useState<Record<string, ParameterBindingMode>>({})
  const [optionStates, setOptionStates] = React.useState<Record<string, DynamicOptionFieldState>>({})
  const [buttonTitleDraft, setButtonTitleDraft] = React.useState('')
  const [buttonIconDraft, setButtonIconDraft] = React.useState<string>('')
  const [busy, setBusy] = React.useState(false)
  const [message, setMessage] = React.useState<string | null>(null)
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

  React.useEffect(() => () => {
    mountedRef.current = false
  }, [])

  const loadProviders = React.useCallback(async () => {
    setLoading(true)
    setError(null)
    setMessage(null)
    try {
      const result = await discoverServices(client, {
        protocol: TEXT_SELECTION_PROTOCOL,
        includeIcon: true,
      })
      if (!mountedRef.current) return
      setProviders(result.providers)
      setDiagnostics(result.errors)
    } catch (loadError) {
      if (!mountedRef.current) return
      setError(errorMessage(loadError, '发现划词动作服务失败'))
    } finally {
      if (mountedRef.current) setLoading(false)
    }
  }, [client])

  React.useEffect(() => {
    void loadProviders()
  }, [loadProviders])

  const catalog = React.useMemo(
    () => buildProviderCatalog(providers ?? [], diagnostics),
    [providers, diagnostics],
  )

  const selectedAction = React.useMemo(() => {
    if (!activeSession) return null
    return activeSession.actions.find(action => action.id === selectedActionId)
      ?? activeSession.actions[0]
      ?? null
  }, [activeSession, selectedActionId])

  const resetActionForm = React.useCallback((action: ActionDescriptor | null) => {
    sessionEpochRef.current += 1
    setFormResetEpoch(epoch => epoch + 1)
    setSelectedActionId(action?.id ?? null)
    const defaults: Record<string, unknown> = {}
    const modes: Record<string, ParameterBindingMode> = {}
    if (action) {
      for (const param of configurableParameters(action)) {
        modes[param.name] = 'fixed'
        if (param.default !== undefined) defaults[param.name] = param.default
      }
    }
    setParamValues(defaults)
    setInputErrors({})
    setBindingModes(modes)
    optionStatesRef.current = {}
    setOptionStates({})
    setButtonTitleDraft(action?.name ?? '')
    setButtonIconDraft('')
    setMessage(null)
  }, [])

  const openServiceVersion = React.useCallback(async (
    entry: ProviderCatalogEntry,
    version: string,
  ) => {
    const targetKey = `${entry.appId}@${version}`
    setConnectingTarget(targetKey)
    setMessage(null)
    try {
      const manifest = await listServiceActions(client, {
        appId: entry.appId,
        protocol: TEXT_SELECTION_PROTOCOL,
        version,
      })
      if (!mountedRef.current) return
      const session: ActiveServiceSession = {
        appId: entry.appId,
        appName: entry.name,
        protocol: TEXT_SELECTION_PROTOCOL,
        version,
        actions: manifest.actions,
      }
      setActiveSession(session)
      resetActionForm(manifest.actions[0] ?? null)
    } catch (connectError) {
      if (!mountedRef.current) return
      setMessage(`连接 ${entry.name} (${version}) 失败：${errorMessage(connectError, '未知错误')}`)
    } finally {
      if (mountedRef.current) setConnectingTarget(null)
    }
  }, [client, resetActionForm])

  const closeModal = React.useCallback(() => {
    sessionEpochRef.current += 1
    optionStatesRef.current = {}
    setOptionStates({})
    setActiveSession(null)
    setSelectedActionId(null)
  }, [])

  const executeOptionQuery = React.useCallback(async (
    session: ActiveServiceSession,
    action: ActionDescriptor,
    param: ParameterDescriptor,
    values: Record<string, unknown>,
    mode: 'replace' | 'append',
  ) => {
    const cacheKey = `${action.id}:${param.name}`
    const epoch = sessionEpochRef.current
    const current = optionStatesRef.current[cacheKey]
    if (mode === 'append' && (!current?.hasMore || !current.nextCursor || current.status === 'loadingMore')) {
      return
    }
    const started = beginDynamicOptionLoad(current, param, values, { mode })
    commitOptionStates(prev => ({ ...prev, [cacheKey]: started.state }))

    const supportsSearch = param.valueSource?.kind === 'dynamic' && param.valueSource.supportsSearch === true
    const supportsPagination = param.valueSource?.kind === 'dynamic' && param.valueSource.supportsPagination === true
    try {
      const response = await queryServiceOptions(client, {
        appId: session.appId,
        protocol: session.protocol,
        version: session.version,
        actionId: action.id,
        parameter: param.name,
        arguments: values,
        ...(supportsSearch && started.search ? { search: started.search } : {}),
        ...(supportsPagination && started.cursor ? { cursor: started.cursor } : {}),
        ...(supportsPagination ? { limit: DEFAULT_DYNAMIC_OPTIONS_PAGE_LIMIT } : {}),
      })
      if (!mountedRef.current || sessionEpochRef.current !== epoch) return
      commitOptionStates(prev => ({
        ...prev,
        [cacheKey]: succeedDynamicOptionLoad(prev[cacheKey], started.requestId, response, mode),
      }))
    } catch (optionsError) {
      if (!mountedRef.current || sessionEpochRef.current !== epoch) return
      const errText = `获取「${param.label}」动态选项失败：${errorMessage(optionsError, '未知错误')}`
      commitOptionStates(prev => ({
        ...prev,
        [cacheKey]: failDynamicOptionLoad(prev[cacheKey], started.requestId, errText),
      }))
    }
  }, [client, commitOptionStates])

  React.useEffect(() => {
    if (!activeSession || !selectedAction) return
    for (const param of configurableParameters(selectedAction)) {
      if (bindingModes[param.name] === 'prompt') continue
      const cacheKey = `${selectedAction.id}:${param.name}`
      if (!shouldAutoFetchDynamicOptions(param, optionStatesRef.current[cacheKey], paramValues)) {
        continue
      }
      void executeOptionQuery(activeSession, selectedAction, param, paramValues, 'replace')
    }
  }, [activeSession, selectedAction, bindingModes, paramValues, optionStates, executeOptionQuery])

  const handleParamValueChange = React.useCallback((
    param: ParameterDescriptor,
    nextValue: unknown,
    inputError?: string | null,
  ) => {
    if (!selectedAction) return
    const configurable = configurableParameters(selectedAction)
    const { nextValues, clearedNames } = invalidateDependentValues(
      configurable,
      paramValues,
      param.name,
      nextValue,
    )
    setParamValues(nextValues)
    setInputErrors(prev => {
      const next = { ...prev }
      if (inputError) next[param.name] = inputError
      else delete next[param.name]
      for (const name of clearedNames) delete next[name]
      return next
    })
    if (clearedNames.length > 0) {
      commitOptionStates(prev => invalidateDynamicOptionFields(
        prev,
        clearedNames.map(name => `${selectedAction.id}:${name}`),
      ))
    }
  }, [commitOptionStates, paramValues, selectedAction])

  const handleBindingModeChange = React.useCallback((
    param: ParameterDescriptor,
    nextMode: ParameterBindingMode,
  ) => {
    if (!selectedAction) return
    const configurable = configurableParameters(selectedAction)
    const nextModes = enforcePromptBindingInvariant(configurable, bindingModes, param.name, nextMode)
    setBindingModes(nextModes)
    setInputErrors(prev => {
      const next = { ...prev }
      for (const item of configurable) {
        if (nextModes[item.name] === 'prompt') delete next[item.name]
      }
      return next
    })
  }, [bindingModes, selectedAction])

  const handleSearchDraftChange = React.useCallback((param: ParameterDescriptor, draft: string) => {
    if (!selectedAction) return
    const cacheKey = `${selectedAction.id}:${param.name}`
    commitOptionStates(prev => ({
      ...prev,
      [cacheKey]: updateDynamicOptionSearchDraft(prev[cacheKey], param, paramValues, draft),
    }))
  }, [commitOptionStates, paramValues, selectedAction])

  const handleSearchSubmit = React.useCallback((param: ParameterDescriptor) => {
    if (!selectedAction) return
    const cacheKey = `${selectedAction.id}:${param.name}`
    commitOptionStates(prev => {
      const current = prev[cacheKey]
      const submitted = submitDynamicOptionSearch(current, param, paramValues, current?.searchDraft ?? '')
      return { ...prev, [cacheKey]: submitted }
    })
  }, [commitOptionStates, paramValues, selectedAction])

  const handleSearchClear = React.useCallback((param: ParameterDescriptor) => {
    if (!selectedAction) return
    const cacheKey = `${selectedAction.id}:${param.name}`
    commitOptionStates(prev => ({
      ...prev,
      [cacheKey]: clearDynamicOptionSearch(prev[cacheKey], param, paramValues),
    }))
  }, [commitOptionStates, paramValues, selectedAction])

  const handleLoadMoreOptions = React.useCallback((param: ParameterDescriptor) => {
    if (!activeSession || !selectedAction) return
    void executeOptionQuery(activeSession, selectedAction, param, paramValues, 'append')
  }, [activeSession, executeOptionQuery, paramValues, selectedAction])

  const handleRetryOptions = React.useCallback((param: ParameterDescriptor) => {
    if (!activeSession || !selectedAction) return
    const cacheKey = `${selectedAction.id}:${param.name}`
    const current = optionStatesRef.current[cacheKey]
    const retryMode = current && current.options.length > 0 && current.hasMore && current.nextCursor
      ? 'append'
      : 'replace'
    void executeOptionQuery(activeSession, selectedAction, param, paramValues, retryMode)
  }, [activeSession, executeOptionQuery, paramValues, selectedAction])

  const handleRegister = React.useCallback(async (forceAllPrompt: boolean) => {
    if (!activeSession || !selectedAction) return
    setBusy(true)
    setMessage(null)
    try {
      const configurable = configurableParameters(selectedAction)
      const effectiveModes: Record<string, ParameterBindingMode> = forceAllPrompt
        ? Object.fromEntries(configurable.map(param => [param.name, 'prompt' as const]))
        : bindingModes
      const decision = buildActionButtonRegistration({
        appId: activeSession.appId,
        appName: activeSession.appName,
        protocol: activeSession.protocol,
        version: activeSession.version,
        action: selectedAction,
        bindingModes: effectiveModes,
        values: paramValues,
        inputErrors: forceAllPrompt ? {} : inputErrors,
        titleDraft: buttonTitleDraft,
        iconDraft: buttonIconDraft,
      })
      if (!decision.ok) {
        setMessage(decision.message)
        return
      }
      await addActionButton(client, decision.input)
      setMessage(`已注册按钮：${decision.input.title}`)
    } catch (registerError) {
      setMessage(`注册失败：${errorMessage(registerError, '未知错误')}`)
    } finally {
      setBusy(false)
    }
  }, [activeSession, bindingModes, buttonIconDraft, buttonTitleDraft, client, inputErrors, paramValues, selectedAction])

  if (loading) {
    return <section className="quickbar-capability-loading" aria-label="服务列表加载中">发现划词动作服务中...</section>
  }
  if (error) {
    return (
      <section className="quickbar-error-card" role="alert">
        <p>{error}</p>
        <QuickActionButton variant="secondary" compact icon={<RefreshCw size={15} />} onClick={() => void loadProviders()}>
          重试发现
        </QuickActionButton>
      </section>
    )
  }

  return (
    <section className="quickbar-capability-browser" aria-label="服务发现与动作注册">
      <div className="quickbar-capability-header">
        <div>
          <h2>划词动作服务（{TEXT_SELECTION_PROTOCOL}）</h2>
          <p className="quickbar-muted">静态发现已声明该协议的应用版本。点击具体版本建立直连并注册按钮（不会自动启动未运行应用）。</p>
        </div>
        <QuickActionButton
          variant="primary"
          compact
          icon={<RefreshCw size={15} />}
          disabled={loading || connectingTarget !== null}
          onClick={() => void loadProviders()}
        >
          刷新服务列表
        </QuickActionButton>
      </div>

      {message ? (
        <div
          className={`quickbar-capability-message ${message.startsWith('已') ? 'quickbar-capability-message-ok' : 'quickbar-capability-message-error'}`}
          role="alert"
        >
          {message}
        </div>
      ) : null}

      {catalog.providers.length === 0 ? (
        <section className="quickbar-capability-empty" aria-label="无可用服务">
          当前宿主中暂无声明 {TEXT_SELECTION_PROTOCOL} 协议的应用。
        </section>
      ) : (
        <div className="quickbar-app-card-grid">
          {catalog.providers.map(entry => (
            <ServiceProviderCard
              key={entry.appId}
              entry={entry}
              connectingTarget={connectingTarget}
              onSelectVersion={version => void openServiceVersion(entry, version)}
            />
          ))}
        </div>
      )}

      {catalog.diagnostics.length > 0 ? (
        <section className="quickbar-panel" aria-label="声明诊断错误">
          <h3>发现诊断（已隔离，不影响合法服务）</h3>
          <ul>
            {catalog.diagnostics.map((diag, idx) => (
              <li key={`${diag.appId}-${diag.index ?? 'file'}-${idx}`} className="quickbar-app-card-error">
                <strong>{diag.appId}</strong>
                {typeof diag.index === 'number' ? ` #${diag.index}` : ''} [{diag.code}]：{diag.message}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {activeSession ? (
        <ServiceActionRegisterModal
          session={activeSession}
          selectedAction={selectedAction}
          formResetEpoch={formResetEpoch}
          paramValues={paramValues}
          inputErrors={inputErrors}
          bindingModes={bindingModes}
          optionStates={optionStates}
          titleDraft={buttonTitleDraft}
          iconDraft={buttonIconDraft}
          busy={busy}
          onClose={closeModal}
          onSelectAction={resetActionForm}
          onParamValueChange={handleParamValueChange}
          onBindingModeChange={handleBindingModeChange}
          onSearchDraftChange={handleSearchDraftChange}
          onSearchSubmit={handleSearchSubmit}
          onSearchClear={handleSearchClear}
          onLoadMoreOptions={handleLoadMoreOptions}
          onRetryOptions={handleRetryOptions}
          onTitleChange={setButtonTitleDraft}
          onIconChange={setButtonIconDraft}
          onRegister={handleRegister}
        />
      ) : null}
    </section>
  )
}

function ServiceProviderCard(props: {
  entry: ProviderCatalogEntry
  connectingTarget: string | null
  onSelectVersion: (version: string) => void
}) {
  const { entry, connectingTarget, onSelectVersion } = props
  return (
    <article className="quickbar-app-card">
      <div className="quickbar-app-card-main">
        {entry.icon ? <img src={entry.icon} alt="" width={24} height={24} /> : null}
        <span className="quickbar-app-card-title">{entry.name}</span>
        <span className="quickbar-app-card-meta">应用 ID：{entry.appId}</span>
      </div>
      <div className="quickbar-capability-card-actions">
        {entry.versionEntries.map(ver => {
          const targetKey = `${entry.appId}@${ver.version}`
          const isConnecting = connectingTarget === targetKey
          return (
            <QuickActionButton
              key={ver.version}
              variant={ver.supported ? 'primary' : 'ghost'}
              compact
              disabled={!ver.supported || connectingTarget !== null}
              onClick={() => onSelectVersion(ver.version)}
            >
              {isConnecting
                ? `连接 ${ver.version}...`
                : ver.supported
                  ? `连接 v${ver.version}`
                  : `v${ver.version}（不兼容）`}
            </QuickActionButton>
          )
        })}
      </div>
    </article>
  )
}

function ServiceActionRegisterModal(props: {
  session: ActiveServiceSession
  selectedAction: ActionDescriptor | null
  formResetEpoch: number
  paramValues: Record<string, unknown>
  inputErrors: Record<string, string>
  bindingModes: Record<string, ParameterBindingMode>
  optionStates: Record<string, DynamicOptionFieldState>
  titleDraft: string
  iconDraft: string
  busy: boolean
  onClose: () => void
  onSelectAction: (action: ActionDescriptor) => void
  onParamValueChange: (param: ParameterDescriptor, value: unknown, inputError?: string | null) => void
  onBindingModeChange: (param: ParameterDescriptor, mode: ParameterBindingMode) => void
  onSearchDraftChange: (param: ParameterDescriptor, draft: string) => void
  onSearchSubmit: (param: ParameterDescriptor) => void
  onSearchClear: (param: ParameterDescriptor) => void
  onLoadMoreOptions: (param: ParameterDescriptor) => void
  onRetryOptions: (param: ParameterDescriptor) => void
  onTitleChange: (value: string) => void
  onIconChange: (value: string) => void
  onRegister: (forceAllPrompt: boolean) => void
}) {
  const {
    session,
    selectedAction,
    formResetEpoch,
    paramValues,
    inputErrors,
    bindingModes,
    optionStates,
    titleDraft,
    iconDraft,
    busy,
    onClose,
    onSelectAction,
    onParamValueChange,
    onBindingModeChange,
    onSearchDraftChange,
    onSearchSubmit,
    onSearchClear,
    onLoadMoreOptions,
    onRetryOptions,
    onTitleChange,
    onIconChange,
    onRegister,
  } = props

  React.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose])

  const configurable = selectedAction ? configurableParameters(selectedAction) : []
  const seed = selectedAction ? `${session.appId}:${session.version}:${selectedAction.id}` : session.appId
  const hasInvalidFixedInput = configurable.some(
    param => bindingModes[param.name] !== 'prompt' && Boolean(inputErrors[param.name]),
  )

  return (
    <div
      className="quickbar-capability-modal-backdrop"
      role="presentation"
      onMouseDown={event => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <section
        className="quickbar-capability-modal"
        role="dialog"
        aria-modal="true"
        aria-label={`${session.appName} 动作注册`}
      >
        <header className="quickbar-capability-modal-header">
          <div>
            <h3>{session.appName}（v{session.version}）</h3>
            <p>{session.actions.length} 个可注册动作</p>
          </div>
          <button type="button" className="quickbar-modal-close-button" onClick={onClose} aria-label="关闭动作选择">
            <X size={18} />
          </button>
        </header>

        <div className="quickbar-capability-modal-body">
          <div className="quickbar-capability-modal-list" aria-label="动作列表">
            {session.actions.map(action => (
              <button
                key={action.id}
                type="button"
                className={action.id === selectedAction?.id ? 'quickbar-capability-choice-active' : ''}
                onClick={() => onSelectAction(action)}
              >
                <span>{action.name}</span>
                <small>{action.id}</small>
              </button>
            ))}
          </div>

          <div className="quickbar-capability-modal-detail">
            {selectedAction ? (
              <>
                <h4>{selectedAction.name}</h4>
                {selectedAction.description ? <p className="quickbar-muted">{selectedAction.description}</p> : null}
                <p className="quickbar-muted">
                  划选文本自动绑定到参数：<code>{selectedAction.selectionParam}</code>
                </p>

                {configurable.length > 0 ? (
                  <div className="quickbar-capability-config-fields">
                    {configurable.map(param => {
                      const mode: ParameterBindingMode = bindingModes[param.name] === 'prompt' ? 'prompt' : 'fixed'
                      const cacheKey = `${selectedAction.id}:${param.name}`
                      const waitingDeps = param.valueSource?.kind === 'dynamic'
                        && !canQueryDynamicOptions(param, paramValues)

                      return (
                        <div key={`${formResetEpoch}:${param.name}`} className="quickbar-capability-field">
                          <div className="quickbar-capability-field-label">
                            <span>{param.label}{param.required ? ' *' : ''}</span>
                            <label style={{ marginLeft: '0.75rem', fontWeight: 'normal' }}>
                              <input
                                type="checkbox"
                                checked={mode === 'prompt'}
                                onChange={event => onBindingModeChange(param, event.target.checked ? 'prompt' : 'fixed')}
                              />
                              {' '}运行时临时填写
                            </label>
                          </div>
                          {mode === 'prompt' ? (
                            <span className="quickbar-capability-field-loading">点击悬浮条按钮时现场选择或填写</span>
                          ) : (
                            <ParameterFieldInput
                              parameter={param}
                              value={paramValues[param.name]}
                              optionState={optionStates[cacheKey]}
                              waitingForDependencies={waitingDeps}
                              inputError={inputErrors[param.name] ?? null}
                              onChange={(nextVal, err) => onParamValueChange(param, nextVal, err)}
                              onSearchDraftChange={draft => onSearchDraftChange(param, draft)}
                              onSearchSubmit={() => onSearchSubmit(param)}
                              onSearchClear={() => onSearchClear(param)}
                              onLoadMoreOptions={() => onLoadMoreOptions(param)}
                              onRetryOptions={() => onRetryOptions(param)}
                            />
                          )}
                        </div>
                      )
                    })}
                  </div>
                ) : null}

                <ButtonIconPicker
                  title="按钮图标"
                  description="按钮条里只显示图标，鼠标放上去才会看到按钮名字。"
                  seed={seed}
                  value={iconDraft || null}
                  onPick={onIconChange}
                  onRandom={() => onIconChange(randomButtonIconId(iconDraft || undefined))}
                />

                <label className="quickbar-capability-field">
                  <span className="quickbar-capability-field-label">按钮名称 *</span>
                  <input
                    type="text"
                    value={titleDraft}
                    onChange={event => onTitleChange(event.target.value)}
                  />
                </label>

                <div className="quickbar-capability-card-actions">
                  <QuickActionButton
                    variant="primary"
                    icon={<Plus size={16} />}
                    onClick={() => onRegister(false)}
                    disabled={busy || hasInvalidFixedInput}
                  >
                    注册为悬浮栏按钮
                  </QuickActionButton>
                  {configurable.length > 0 ? (
                    <QuickActionButton
                      variant="secondary"
                      icon={<Plus size={16} />}
                      onClick={() => onRegister(true)}
                      disabled={busy}
                    >
                      全部临时填写并注册
                    </QuickActionButton>
                  ) : null}
                </div>
              </>
            ) : (
              <p className="quickbar-muted">该服务版本当前没有可注册动作。</p>
            )}
          </div>
        </div>
      </section>
    </div>
  )
}

function errorMessage(error: unknown, fallback: string): string {
  return String((error as { message?: string })?.message || error || fallback)
}
