import * as React from 'react'
import {
  decodeOptionKey,
  encodeOptionKey,
  parseParameterDraft,
  type ActionOptionItem,
  type ParameterDescriptor,
} from './actionParameters'
import {
  ensureSelectedOptionVisible,
  type DynamicOptionFieldState,
} from './dynamicOptionsState'

export type ParameterFieldInputProps = {
  parameter: ParameterDescriptor
  value: unknown
  optionState?: DynamicOptionFieldState
  waitingForDependencies?: boolean
  disabled?: boolean
  inputError?: string | null
  onChange: (nextValue: unknown, inputError?: string | null) => void
  onSearchDraftChange?: (draft: string) => void
  onSearchSubmit?: () => void
  onSearchClear?: () => void
  onLoadMoreOptions?: () => void
  onRetryOptions?: () => void
}

export function ParameterFieldInput(props: ParameterFieldInputProps) {
  const {
    parameter,
    value,
    optionState,
    waitingForDependencies = false,
    disabled = false,
    inputError = null,
    onChange,
    onSearchDraftChange,
    onSearchSubmit,
    onSearchClear,
    onLoadMoreOptions,
    onRetryOptions,
  } = props

  const sourceKind = parameter.valueSource?.kind ?? 'free'

  if (sourceKind === 'static' && parameter.valueSource?.kind === 'static') {
    const resolvedOptions = parameter.valueSource.options
    if (!resolvedOptions.length) {
      return <span className="quickbar-capability-field-loading">暂无可用选项</span>
    }
    return (
      <OptionSelectControl
        options={ensureSelectedOptionVisible(resolvedOptions, value)}
        value={value}
        disabled={disabled}
        onChange={nextVal => onChange(nextVal, null)}
      />
    )
  }

  if (sourceKind === 'dynamic' && parameter.valueSource?.kind === 'dynamic') {
    const supportsSearch = parameter.valueSource.supportsSearch === true
    const status = optionState?.status ?? 'idle'
    const rawOptions = optionState?.options ?? []
    const visibleOptions = ensureSelectedOptionVisible(rawOptions, value)
    const isInitialLoading = status === 'loading' && rawOptions.length === 0
    const isLoadingMore = status === 'loadingMore'
    const hasMore = optionState?.hasMore === true && Boolean(optionState?.nextCursor)
    const optionError = optionState?.status === 'error' ? optionState.error : null
    const searchDraft = optionState?.searchDraft ?? ''
    const searchQuery = optionState?.searchQuery ?? ''

    if (waitingForDependencies) {
      return <span className="quickbar-capability-field-loading">请先确定上游依赖参数</span>
    }

    return (
      <div className="quickbar-dynamic-option-control">
        {supportsSearch ? (
          <div className="quickbar-dynamic-option-search" style={{ display: 'flex', gap: '0.4rem', marginBottom: '0.4rem' }}>
            <input
              type="search"
              aria-label={`搜索${parameter.label}选项`}
              placeholder={`搜索${parameter.label}...`}
              disabled={disabled || isInitialLoading}
              value={searchDraft}
              onChange={event => onSearchDraftChange?.(event.target.value)}
              onKeyDown={event => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  onSearchSubmit?.()
                }
              }}
            />
            <button
              type="button"
              disabled={disabled || isInitialLoading}
              onClick={() => onSearchSubmit?.()}
            >
              搜索
            </button>
            {searchQuery ? (
              <button
                type="button"
                disabled={disabled || isInitialLoading}
                onClick={() => onSearchClear?.()}
              >
                清空
              </button>
            ) : null}
          </div>
        ) : null}

        {isInitialLoading ? (
          <span className="quickbar-capability-field-loading">加载选项中...</span>
        ) : visibleOptions.length > 0 ? (
          <OptionSelectControl
            options={visibleOptions}
            value={value}
            disabled={disabled}
            onChange={nextVal => onChange(nextVal, null)}
          />
        ) : optionError ? null : (
          <span className="quickbar-capability-field-loading">
            {searchQuery ? '未找到匹配选项' : '暂无可用选项'}
          </span>
        )}

        {hasMore ? (
          <div style={{ marginTop: '0.35rem' }}>
            <button
              type="button"
              disabled={disabled || isLoadingMore}
              onClick={() => onLoadMoreOptions?.()}
            >
              {isLoadingMore ? '加载更多中...' : '加载更多选项'}
            </button>
          </div>
        ) : null}

        {optionError ? (
          <div className="quickbar-dynamic-option-error" role="alert" style={{ marginTop: '0.35rem' }}>
            <small className="quickbar-app-card-error">{optionError}</small>
            {onRetryOptions ? (
              <button
                type="button"
                style={{ marginLeft: '0.5rem' }}
                disabled={disabled}
                onClick={() => onRetryOptions()}
              >
                {hasMore && rawOptions.length > 0 ? '重试加载更多' : '重试'}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    )
  }

  if (parameter.type === 'boolean') {
    const selected = value === true ? 'true' : value === false ? 'false' : ''
    return (
      <select
        value={selected}
        disabled={disabled}
        onChange={event => {
          const parsed = parseParameterDraft(parameter, event.target.value)
          if (parsed.ok) onChange(parsed.value, null)
          else onChange(undefined, parsed.message)
        }}
      >
        <option value="">请选择</option>
        <option value="true">是（true）</option>
        <option value="false">否（false）</option>
      </select>
    )
  }

  if (parameter.type === 'number' || parameter.type === 'integer') {
    const initialText = typeof value === 'number' && Number.isFinite(value) ? String(value) : ''
    return (
      <DraftValidatedInput
        parameter={parameter}
        initialText={initialText}
        disabled={disabled}
        externalError={inputError}
        multiline={false}
        placeholder={parameter.type === 'integer' ? '请输入整数' : '请输入数字'}
        onCommit={onChange}
      />
    )
  }

  if (parameter.type === 'array' || parameter.type === 'object') {
    const initialText = value === undefined ? '' : JSON.stringify(value, null, 2)
    return (
      <DraftValidatedInput
        parameter={parameter}
        initialText={initialText}
        disabled={disabled}
        externalError={inputError}
        multiline
        placeholder={parameter.type === 'array' ? '["item1", "item2"]' : '{"key": "value"}'}
        onCommit={onChange}
      />
    )
  }

  const stringValue = typeof value === 'string' ? value : ''
  if (parameter.semantic === 'multiline') {
    return (
      <textarea
        rows={3}
        disabled={disabled}
        value={stringValue}
        onChange={event => onChange(event.target.value, null)}
      />
    )
  }

  return (
    <input
      type="text"
      disabled={disabled}
      value={stringValue}
      onChange={event => onChange(event.target.value, null)}
    />
  )
}

function OptionSelectControl(props: {
  options: ActionOptionItem[]
  value: unknown
  disabled: boolean
  onChange: (nextValue: unknown) => void
}) {
  const { options, value, disabled, onChange } = props
  const selectedKey = value === undefined || value === null ? '' : encodeOptionKey(value)
  return (
    <select
      value={selectedKey}
      disabled={disabled}
      onChange={event => {
        const raw = event.target.value
        onChange(raw ? decodeOptionKey(raw) : undefined)
      }}
    >
      <option value="">请选择</option>
      {options.map(option => {
        const key = encodeOptionKey(option.value)
        return (
          <option key={key} value={key}>
            {option.description ? `${option.label} — ${option.description}` : option.label}
          </option>
        )
      })}
    </select>
  )
}

function DraftValidatedInput(props: {
  parameter: ParameterDescriptor
  initialText: string
  disabled: boolean
  externalError: string | null
  multiline: boolean
  placeholder: string
  onCommit: (nextValue: unknown, inputError: string | null) => void
}) {
  const { parameter, initialText, disabled, externalError, multiline, placeholder, onCommit } = props
  const [draft, setDraft] = React.useState(initialText)
  const [localError, setLocalError] = React.useState<string | null>(null)
  const displayedError = localError ?? externalError

  const handleTextChange = (next: string) => {
    setDraft(next)
    const parsed = parseParameterDraft(parameter, next)
    if (!parsed.ok) {
      setLocalError(parsed.message)
      onCommit(undefined, parsed.message)
      return
    }
    setLocalError(null)
    onCommit(parsed.value, null)
  }

  return (
    <div>
      {multiline ? (
        <textarea
          rows={3}
          disabled={disabled}
          aria-invalid={displayedError ? 'true' : undefined}
          placeholder={placeholder}
          value={draft}
          onChange={event => handleTextChange(event.target.value)}
        />
      ) : (
        <input
          type="text"
          inputMode={parameter.type === 'integer' ? 'numeric' : 'decimal'}
          disabled={disabled}
          aria-invalid={displayedError ? 'true' : undefined}
          placeholder={placeholder}
          value={draft}
          onChange={event => handleTextChange(event.target.value)}
        />
      )}
      {displayedError ? (
        <small className="quickbar-app-card-error" role="alert">
          {displayedError}
        </small>
      ) : null}
    </div>
  )
}
