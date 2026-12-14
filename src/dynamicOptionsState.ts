import {
  canQueryDynamicOptions,
  encodeOptionKey,
  formatDependencyContextSignature,
  type ActionOptionItem,
  type ParameterDescriptor,
} from './actionParameters'

export type DynamicOptionStatus = 'idle' | 'loading' | 'loadingMore' | 'loaded' | 'error'

export type DynamicOptionFieldState = {
  dependencySignature: string
  searchQuery: string
  searchDraft: string
  status: DynamicOptionStatus
  options: ActionOptionItem[]
  nextCursor: string | null
  hasMore: boolean
  error: string | null
  requestId: number
  attemptedKey: string | null
}

export type DynamicOptionPageResult = {
  options: ActionOptionItem[]
  nextCursor?: string | null
  hasMore?: boolean
}

export const DEFAULT_DYNAMIC_OPTIONS_PAGE_LIMIT = 50

export function createInitialDynamicOptionState(
  dependencySignature: string,
  searchQuery = '',
  requestId = 0,
): DynamicOptionFieldState {
  return {
    dependencySignature,
    searchQuery,
    searchDraft: searchQuery,
    status: 'idle',
    options: [],
    nextCursor: null,
    hasMore: false,
    error: null,
    requestId,
    attemptedKey: null,
  }
}

export function formatDynamicOptionRequestKey(
  dependencySignature: string,
  searchQuery: string,
): string {
  return JSON.stringify([dependencySignature, searchQuery])
}

export function shouldAutoFetchDynamicOptions(
  param: ParameterDescriptor,
  state: DynamicOptionFieldState | undefined,
  values: Record<string, unknown>,
): boolean {
  if (!canQueryDynamicOptions(param, values)) return false
  const depSig = formatDependencyContextSignature(param, values)
  const effectiveSearch = state && state.dependencySignature === depSig ? state.searchQuery : ''
  const requestKey = formatDynamicOptionRequestKey(depSig, effectiveSearch)
  if (!state) return true
  if (state.dependencySignature !== depSig) return true
  return state.attemptedKey !== requestKey
}

export function beginDynamicOptionLoad(
  prev: DynamicOptionFieldState | undefined,
  param: ParameterDescriptor,
  values: Record<string, unknown>,
  options: { mode: 'replace' | 'append' },
): { state: DynamicOptionFieldState; requestId: number; search: string; cursor: string | null } {
  const depSig = formatDependencyContextSignature(param, values)
  const sameDependency = prev !== undefined && prev.dependencySignature === depSig
  const searchQuery = sameDependency ? prev.searchQuery : ''
  const searchDraft = sameDependency ? prev.searchDraft : ''
  const requestId = (prev?.requestId ?? 0) + 1
  const attemptedKey = formatDynamicOptionRequestKey(depSig, searchQuery)

  if (options.mode === 'append' && sameDependency) {
    return {
      requestId,
      search: searchQuery,
      cursor: prev.nextCursor,
      state: {
        ...prev,
        status: 'loadingMore',
        error: null,
        requestId,
        attemptedKey,
      },
    }
  }

  return {
    requestId,
    search: searchQuery,
    cursor: null,
    state: {
      dependencySignature: depSig,
      searchQuery,
      searchDraft,
      status: 'loading',
      options: [],
      nextCursor: null,
      hasMore: false,
      error: null,
      requestId,
      attemptedKey,
    },
  }
}

export function succeedDynamicOptionLoad(
  current: DynamicOptionFieldState | undefined,
  requestId: number,
  result: DynamicOptionPageResult,
  mode: 'replace' | 'append',
): DynamicOptionFieldState {
  if (!current || current.requestId !== requestId) {
    return current ?? createInitialDynamicOptionState('', '')
  }
  const incoming = Array.isArray(result.options) ? result.options : []
  const merged = mode === 'append'
    ? mergeUniqueOptions(current.options, incoming)
    : mergeUniqueOptions([], incoming)
  const nextCursor = typeof result.nextCursor === 'string' && result.nextCursor.trim()
    ? result.nextCursor.trim()
    : null
  const hasMore = result.hasMore === true && nextCursor !== null
  return {
    ...current,
    status: 'loaded',
    options: merged,
    nextCursor,
    hasMore,
    error: null,
  }
}

export function failDynamicOptionLoad(
  current: DynamicOptionFieldState | undefined,
  requestId: number,
  errorMessage: string,
): DynamicOptionFieldState {
  if (!current || current.requestId !== requestId) {
    return current ?? createInitialDynamicOptionState('', '')
  }
  return {
    ...current,
    status: 'error',
    error: errorMessage,
  }
}

export function updateDynamicOptionSearchDraft(
  current: DynamicOptionFieldState | undefined,
  param: ParameterDescriptor,
  values: Record<string, unknown>,
  draft: string,
): DynamicOptionFieldState {
  const depSig = formatDependencyContextSignature(param, values)
  if (!current || current.dependencySignature !== depSig) {
    return {
      ...createInitialDynamicOptionState(depSig, '', (current?.requestId ?? 0) + 1),
      searchDraft: draft,
    }
  }
  return {
    ...current,
    searchDraft: draft,
  }
}

export function submitDynamicOptionSearch(
  current: DynamicOptionFieldState | undefined,
  param: ParameterDescriptor,
  values: Record<string, unknown>,
  rawQuery: string,
): DynamicOptionFieldState {
  const normalized = rawQuery.trim()
  const depSig = formatDependencyContextSignature(param, values)
  return {
    dependencySignature: depSig,
    searchQuery: normalized,
    searchDraft: normalized,
    status: 'idle',
    options: [],
    nextCursor: null,
    hasMore: false,
    error: null,
    requestId: (current?.requestId ?? 0) + 1,
    attemptedKey: null,
  }
}

export function clearDynamicOptionSearch(
  current: DynamicOptionFieldState | undefined,
  param: ParameterDescriptor,
  values: Record<string, unknown>,
): DynamicOptionFieldState {
  return submitDynamicOptionSearch(current, param, values, '')
}

export function invalidateDynamicOptionFields(
  stateMap: Record<string, DynamicOptionFieldState>,
  fieldKeys: readonly string[],
): Record<string, DynamicOptionFieldState> {
  if (fieldKeys.length === 0) return stateMap
  const next: Record<string, DynamicOptionFieldState> = { ...stateMap }
  for (const key of fieldKeys) {
    const existing = next[key]
    next[key] = createInitialDynamicOptionState('', '', (existing?.requestId ?? 0) + 1)
  }
  return next
}

export function ensureSelectedOptionVisible(
  options: readonly ActionOptionItem[],
  selectedValue: unknown,
): ActionOptionItem[] {
  if (selectedValue === undefined || selectedValue === null || selectedValue === '') {
    return [...options]
  }
  const targetKey = encodeOptionKey(selectedValue)
  if (options.some(item => encodeOptionKey(item.value) === targetKey)) {
    return [...options]
  }
  const fallbackLabel = typeof selectedValue === 'string'
    ? selectedValue
    : JSON.stringify(selectedValue)
  return [{ value: selectedValue, label: `${fallbackLabel}（已选）` }, ...options]
}

function mergeUniqueOptions(
  existing: readonly ActionOptionItem[],
  incoming: readonly ActionOptionItem[],
): ActionOptionItem[] {
  const seen = new Set<string>()
  const merged: ActionOptionItem[] = []
  for (const item of [...existing, ...incoming]) {
    const key = encodeOptionKey(item.value)
    if (seen.has(key)) continue
    seen.add(key)
    merged.push(item)
  }
  return merged
}
