import { describe, expect, it } from 'vitest'
import type { ParameterDescriptor } from './actionParameters'
import {
  beginDynamicOptionLoad,
  clearDynamicOptionSearch,
  createInitialDynamicOptionState,
  ensureSelectedOptionVisible,
  failDynamicOptionLoad,
  invalidateDynamicOptionFields,
  shouldAutoFetchDynamicOptions,
  submitDynamicOptionSearch,
  succeedDynamicOptionLoad,
  type DynamicOptionFieldState,
} from './dynamicOptionsState'

const DYNAMIC_GROUP_PARAM: ParameterDescriptor = {
  name: 'groupId',
  label: '分组',
  type: 'string',
  required: true,
  valueSource: {
    kind: 'dynamic',
    dependsOn: ['categoryId'],
    supportsSearch: true,
    supportsPagination: true,
  },
}

describe('动态选项状态机（防失败死循环、防过期覆盖、保留错误、搜索与分页）', () => {
  it('查询失败一次后不再自动重发，且错误状态完整保留，仅手工重试才再次发起', () => {
    const values = { categoryId: 'url' }
    let state: DynamicOptionFieldState | undefined

    expect(shouldAutoFetchDynamicOptions(DYNAMIC_GROUP_PARAM, state, values)).toBe(true)

    const started = beginDynamicOptionLoad(state, DYNAMIC_GROUP_PARAM, values, { mode: 'replace' })
    state = started.state
    expect(state.status).toBe('loading')
    expect(shouldAutoFetchDynamicOptions(DYNAMIC_GROUP_PARAM, state, values)).toBe(false)

    state = failDynamicOptionLoad(state, started.requestId, '连接提供方失败')
    expect(state.status).toBe('error')
    expect(state.error).toBe('连接提供方失败')
    // 关键回归：失败后即使重新渲染，也不得再次自动触发请求！
    expect(shouldAutoFetchDynamicOptions(DYNAMIC_GROUP_PARAM, state, values)).toBe(false)

    // 显式手工重试允许重新发起一次请求
    const retried = beginDynamicOptionLoad(state, DYNAMIC_GROUP_PARAM, values, { mode: 'replace' })
    expect(retried.requestId).toBeGreaterThan(started.requestId)
    expect(retried.state.status).toBe('loading')
    expect(retried.state.error).toBeNull()
  })

  it('依赖变更或新请求发出后，较晚返回的旧响应与旧错误必须被丢弃，不得覆盖当前状态', () => {
    const urlValues = { categoryId: 'url' }
    const folderValues = { categoryId: 'folder' }

    const req1 = beginDynamicOptionLoad(undefined, DYNAMIC_GROUP_PARAM, urlValues, { mode: 'replace' })
    const req2 = beginDynamicOptionLoad(req1.state, DYNAMIC_GROUP_PARAM, folderValues, { mode: 'replace' })

    // req2 先成功返回 folder 分组
    let state = succeedDynamicOptionLoad(req2.state, req2.requestId, {
      options: [{ value: 'f-1', label: '文件夹组一' }],
      nextCursor: null,
      hasMore: false,
    }, 'replace')
    expect(state.options).toEqual([{ value: 'f-1', label: '文件夹组一' }])

    // 过期的 req1 晚到（无论是成功还是失败），均不得覆盖 req2 的结果或写入错误
    state = succeedDynamicOptionLoad(state, req1.requestId, {
      options: [{ value: 'u-old', label: '旧网址组' }],
      nextCursor: null,
      hasMore: false,
    }, 'replace')
    expect(state.options).toEqual([{ value: 'f-1', label: '文件夹组一' }])

    state = failDynamicOptionLoad(state, req1.requestId, '旧请求超时')
    expect(state.status).toBe('loaded')
    expect(state.error).toBeNull()
  })

  it('支持动态选项多页加载（cursor/hasMore）去重追加，翻页失败时保留已加载项与游标', () => {
    const values = { categoryId: 'url' }
    const page1Req = beginDynamicOptionLoad(undefined, DYNAMIC_GROUP_PARAM, values, { mode: 'replace' })
    let state = succeedDynamicOptionLoad(page1Req.state, page1Req.requestId, {
      options: [
        { value: 'g1', label: '组 1' },
        { value: 'g2', label: '组 2' },
      ],
      nextCursor: 'offset:2',
      hasMore: true,
    }, 'replace')
    expect(state.hasMore).toBe(true)
    expect(state.nextCursor).toBe('offset:2')

    // 翻页失败不应丢弃第一页选项与 nextCursor
    const failPage2 = beginDynamicOptionLoad(state, DYNAMIC_GROUP_PARAM, values, { mode: 'append' })
    expect(failPage2.state.status).toBe('loadingMore')
    state = failDynamicOptionLoad(failPage2.state, failPage2.requestId, '第二页临时错误')
    expect(state.status).toBe('error')
    expect(state.error).toBe('第二页临时错误')
    expect(state.options).toHaveLength(2)
    expect(state.nextCursor).toBe('offset:2')
    expect(state.hasMore).toBe(true)
    expect(shouldAutoFetchDynamicOptions(DYNAMIC_GROUP_PARAM, state, values)).toBe(false)

    // 手工重试翻页成功，去重追加并清空 nextCursor
    const page2Req = beginDynamicOptionLoad(state, DYNAMIC_GROUP_PARAM, values, { mode: 'append' })
    state = succeedDynamicOptionLoad(page2Req.state, page2Req.requestId, {
      options: [
        { value: 'g2', label: '组 2' },
        { value: 'g3', label: '组 3' },
      ],
      nextCursor: null,
      hasMore: false,
    }, 'append')
    expect(state.options.map(item => item.value)).toEqual(['g1', 'g2', 'g3'])
    expect(state.hasMore).toBe(false)
    expect(state.nextCursor).toBeNull()
    expect(state.error).toBeNull()
  })

  it('支持提交与清空搜索关键字（重置分页并失效过期结果），并保留已选值可见', () => {
    const values = { categoryId: 'url' }
    const initial = beginDynamicOptionLoad(undefined, DYNAMIC_GROUP_PARAM, values, { mode: 'replace' })
    let state = succeedDynamicOptionLoad(initial.state, initial.requestId, {
      options: [{ value: 'g1', label: '默认分组' }],
      nextCursor: 'offset:1',
      hasMore: true,
    }, 'replace')

    state = submitDynamicOptionSearch(state, DYNAMIC_GROUP_PARAM, values, '  研究  ')
    expect(state.searchQuery).toBe('研究')
    expect(state.nextCursor).toBeNull()
    expect(state.hasMore).toBe(false)
    expect(shouldAutoFetchDynamicOptions(DYNAMIC_GROUP_PARAM, state, values)).toBe(true)

    const searchReq = beginDynamicOptionLoad(state, DYNAMIC_GROUP_PARAM, values, { mode: 'replace' })
    expect(searchReq.search).toBe('研究')
    state = succeedDynamicOptionLoad(searchReq.state, searchReq.requestId, {
      options: [{ value: 'research', label: '研究资料' }],
      nextCursor: null,
      hasMore: false,
    }, 'replace')

    // 若用户此前已选中 g1，当前搜索页不含 g1，展示选项时仍应保留当前已选值不静默丢失
    const visible = ensureSelectedOptionVisible(state.options, 'g1')
    expect(visible.some(item => item.value === 'g1')).toBe(true)
    expect(visible.some(item => item.value === 'research')).toBe(true)

    state = clearDynamicOptionSearch(state, DYNAMIC_GROUP_PARAM, values)
    expect(state.searchQuery).toBe('')
    expect(state.searchDraft).toBe('')
    expect(shouldAutoFetchDynamicOptions(DYNAMIC_GROUP_PARAM, state, values)).toBe(true)
  })

  it('上游依赖失效时递增序号并重置下游字段状态，防止已发出的下游请求落盘', () => {
    const base = createInitialDynamicOptionState('', '')
    const running = beginDynamicOptionLoad(base, DYNAMIC_GROUP_PARAM, { categoryId: 'url' }, { mode: 'replace' })
    const map = { 'add:groupId': running.state }
    const invalidated = invalidateDynamicOptionFields(map, ['add:groupId'])

    const afterStale = succeedDynamicOptionLoad(
      invalidated['add:groupId'],
      running.requestId,
      { options: [{ value: 'stale', label: '过期' }], nextCursor: null, hasMore: false },
      'replace',
    )
    expect(afterStale.options).toEqual([])
    expect(afterStale.status).toBe('idle')
  })
})
