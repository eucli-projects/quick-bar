/**
 * verify-ui-property 的界面状态机：选择器、健康断言、覆盖计划与动作实现。
 *
 * 由 run.mjs 在仓内 localinst 自隔离会话内调用；纯 Node ESM，零第三方依赖。
 */
import {
  clickByAriaLabel,
  clickByText,
  countBySelector,
  evaluate,
  navigate,
  sleep,
  waitForExpression,
} from '../../common/node-desktop/cdp.mjs'
import { VerificationError } from '../../common/node-desktop/runtime.mjs'

const RESULT_TEXT = '浏览器直连结果：Quick Bar 已完成一次翻译。'

const STEP_SETTLE_MS = 120
const SETTINGS_TABS = [
  { label: '概览', id: 'overview' },
  { label: '快捷键', id: 'shortcut' },
  { label: '浮动条', id: 'toolbar' },
  { label: '数据', id: 'data' },
  { label: '后台', id: 'backend' },
]
const SETTINGS_TAB_BY_LABEL = new Map(SETTINGS_TABS.map(tab => [tab.label, tab]))
const SEARCH_CORPUS = [
  '',
  '   ',
  '__proto__',
  'constructor',
  'prototype',
  'toString',
  '🕵️',
  'x'.repeat(180),
  'no-such-icon',
  'SPARK',
  '  arrow  ',
]
const PAGE_LABELS = ['设置', '已注册管理', '能力浏览']
const PAGE_ROOTS = {
  设置: 'section[aria-label="Quick Bar 设置"]',
  已注册管理: 'section[aria-label="已注册按钮管理"]',
  能力浏览: 'section[aria-label="服务发现与动作注册"]',
}

const PLAN = [
  { action: 'selectSettingsTab', options: { tab: '概览' }, coverage: 'settings-tab-overview' },
  { action: 'selectSettingsTab', options: { tab: '快捷键' }, coverage: 'settings-tab-shortcut' },
  { action: 'selectSettingsTab', options: { tab: '浮动条' }, coverage: 'settings-tab-toolbar' },
  { action: 'toggleDisplayMode', coverage: 'display-mode-toggle' },
  { action: 'toggleResultDisplayMode', coverage: 'result-window-display-toggle' },
  { action: 'toggleResultCloseMode', coverage: 'result-window-close-toggle' },
  { action: 'selectSettingsTab', options: { tab: '数据' }, coverage: 'settings-tab-data' },
  { action: 'selectSettingsTab', options: { tab: '后台' }, coverage: 'settings-tab-backend' },
  { action: 'searchIcon', options: { query: '', expectedAll: true }, coverage: 'icon-search-empty' },
  { action: 'searchIcon', options: { query: '   ', expectedAll: true }, coverage: 'icon-search-blank' },
  { action: 'searchIcon', options: { query: '__proto__', expectedVisible: 0 }, coverage: 'icon-search-proto' },
  { action: 'searchIcon', options: { query: 'constructor', expectedVisible: 0 }, coverage: 'icon-search-constructor' },
  { action: 'searchIcon', options: { query: 'x'.repeat(180), expectedVisible: 0 }, coverage: 'icon-search-long' },
  { action: 'searchIcon', options: { query: '🕵️', expectedVisible: 0 }, coverage: 'icon-search-unicode' },
  { action: 'registerButton', options: { mode: 'direct' }, coverage: 'button-create-direct' },
  { action: 'registerButton', options: { mode: 'lazySelect' }, coverage: 'button-create-lazy' },
  { action: 'toggleButton', coverage: 'button-toggle' },
  { action: 'deleteButton', coverage: 'button-delete' },
  { action: 'probeResultView', coverage: 'result-popup' },
]
const REQUIRED_COVERAGE = PLAN.map(entry => entry.coverage).filter(Boolean)

function pick(list, random) {
  if (list.length === 0) throw new VerificationError('探索动作在空候选集合上取随机项')
  return list[Math.floor(random() * list.length) % list.length]
}

function weightedPick(entries, random) {
  const total = entries.reduce((sum, entry) => sum + entry.weight, 0)
  let cursor = random() * total
  for (const entry of entries) {
    cursor -= entry.weight
    if (cursor < 0) return entry.action
  }
  return entries[entries.length - 1].action
}

const INSPECT_EXPRESSION = `(() => {
  const text = ((document.body && document.body.innerText) || '').trim()
  const appRoot = document.querySelector('#app')
  const activeNav = document.querySelector('.quickbar-topbar-nav button[aria-current="page"]')
  const activeTab = document.querySelector('[role="tab"][aria-selected="true"]')
  const resultShell = document.querySelector('[aria-label="Quick Bar 结果浮窗"]')
  const searchInput = document.querySelector('.quickbar-icon-picker-search input')
  const countText = ((document.querySelector('.quickbar-icon-picker-count') || {}).textContent || '').trim()
  const diagnostics = window.__QB_UI_PROPERTY_DIAGNOSTICS__ || { unhandledRejections: [] }
  return {
    readyState: document.readyState,
    view: (document.body && document.body.dataset ? document.body.dataset.quickbarView : '') || 'main',
    hasAppRoot: !!appRoot,
    appRootChildren: appRoot ? appRoot.childElementCount : 0,
    appRootHeight: appRoot ? Math.round(appRoot.getBoundingClientRect().height) : 0,
    textLength: text.length,
    textSample: text.slice(0, 160),
    hasNav: !!document.querySelector('.quickbar-topbar-nav'),
    activePage: activeNav ? (activeNav.getAttribute('aria-label') || '') : '',
    hasSettingsRoot: !!document.querySelector('section[aria-label="Quick Bar 设置"]'),
    hasCapabilityRoot: !!document.querySelector('section[aria-label="服务发现与动作注册"]'),
    hasCapabilityLoading: !!document.querySelector('section[aria-label="服务列表加载中"]'),
    hasButtonManagerRoot: !!document.querySelector('section[aria-label="已注册按钮管理"]'),
    activeTab: activeTab ? (activeTab.textContent || '').trim() : '',
    dialogOpen: !!document.querySelector('[role="dialog"]'),
    resultShell: !!resultShell,
    resultHidden: resultShell ? resultShell.getAttribute('aria-hidden') === 'true' : null,
    buttonCount: document.querySelectorAll('.quickbar-button-card').length,
    buttonTitles: Array.from(document.querySelectorAll('.quickbar-button-card .quickbar-button-card-title'))
      .map(node => (node.textContent || '').trim()),
    iconOptions: document.querySelectorAll('.quickbar-icon-option').length,
    iconCountText: countText,
    iconSearchValue: searchInput ? searchInput.value : '',
    iconEmptyState: !!document.querySelector('.quickbar-icon-picker-empty'),
    capabilityCards: document.querySelectorAll('.quickbar-app-card').length,
    unhandledRejections: Array.isArray(diagnostics.unhandledRejections)
      ? diagnostics.unhandledRejections.slice()
      : [],
  }
})()`

async function inspect(connection) {
  return evaluate(connection, INSPECT_EXPRESSION)
}

function describeView(state) {
  if (state.view === 'result') {
    return state.resultHidden ? 'result:hidden' : 'result:visible'
  }
  const dialog = state.dialogOpen ? '/dialog' : ''
  const tab = state.activeTab ? `/tab=${state.activeTab}` : ''
  return `main:${state.activePage || 'unknown'}${tab}${dialog}`
}

function assertHealthy(state, phase) {
  if (state.readyState !== 'complete') {
    throw new VerificationError(`${phase}：页面未完成加载（readyState=${state.readyState}）`)
  }
  if (!state.hasAppRoot || state.appRootChildren < 1) {
    throw new VerificationError(`${phase}：根容器缺失或为空`)
  }
  if (state.appRootHeight < 1) {
    throw new VerificationError(`${phase}：根容器高度为 0，疑似白屏`)
  }
  if (state.textLength < 1) {
    throw new VerificationError(`${phase}：页面无可见文本，疑似白屏`)
  }
  if (state.view === 'result') {
    if (!state.resultShell) {
      throw new VerificationError(`${phase}：结果弹窗视图缺少结果浮窗锚点`)
    }
    return
  }
  if (!state.hasNav) {
    throw new VerificationError(`${phase}：主管理视图缺少顶部导航`)
  }
  if (!PAGE_LABELS.includes(state.activePage)) {
    throw new VerificationError(`${phase}：顶部导航当前页不合法：${state.activePage || '(empty)'}`)
  }
  if (!state.hasSettingsRoot && !state.hasCapabilityRoot && !state.hasButtonManagerRoot) {
    throw new VerificationError(`${phase}：当前导航页缺少对应视图根节点`)
  }
}

function assertClean(state, diagnostics, phase) {
  assertHealthy(state, phase)
  if (state.unhandledRejections.length > 0) {
    throw new VerificationError(
      `${phase}：存在未处理 Promise 拒绝：\n${state.unhandledRejections.join('\n')}`,
    )
  }
  if (diagnostics.consoleErrors.length > 0) {
    throw new VerificationError(`${phase}：存在 console.error：\n${diagnostics.consoleErrors.join('\n')}`)
  }
  if (diagnostics.pageErrors.length > 0) {
    throw new VerificationError(
      `${phase}：存在未捕获 pageerror：\n${JSON.stringify(diagnostics.pageErrors, null, 2)}`,
    )
  }
}

async function waitForMainMount(connection) {
  await waitForExpression(
    connection,
    `!!document.querySelector('.quickbar-app')
      && !!document.querySelector('.quickbar-topbar-nav')
      && (document.body.innerText || '').includes('当前目标')`,
    { timeoutMs: 60_000, description: '主管理界面挂载' },
  )
}

async function ensurePage(connection, pageLabel) {
  const state = await inspect(connection)
  if (state.view !== 'main') {
    throw new VerificationError(`无法在结果弹窗视图内切换到页面：${pageLabel}`)
  }
  if (state.dialogOpen) await closeCapabilityDialog(connection)
  await clickByAriaLabel(connection, pageLabel)
  await waitForExpression(
    connection,
    `(() => {
      const nav = document.querySelector('.quickbar-topbar-nav button[aria-current="page"]')
      return !!nav
        && nav.getAttribute('aria-label') === ${JSON.stringify(pageLabel)}
        && !!document.querySelector(${JSON.stringify(PAGE_ROOTS[pageLabel])})
    })()`,
    { timeoutMs: 20_000, description: `切到页面 ${pageLabel}` },
  )
  if (pageLabel === '能力浏览') {
    await waitForExpression(
      connection,
      `!!document.querySelector('section[aria-label="服务发现与动作注册"]')
        || !!document.querySelector('section[aria-label="无可用服务"]')
        || !!document.querySelector('.quickbar-error-card')`,
      { timeoutMs: 20_000, description: '服务发现列表读取完成' },
    )
  }
  if (pageLabel === '已注册管理') {
    await waitForExpression(
      connection,
      `!!document.querySelector('.quickbar-button-list')
        || (document.body.innerText || '').includes('还没有已注册按钮')`,
      { timeoutMs: 20_000, description: '按钮列表读取完成' },
    )
  }
}

async function ensureSettingsTab(connection, tabLabel) {
  await ensurePage(connection, '设置')
  const state = await inspect(connection)
  if (state.activeTab !== tabLabel) {
    await clickByText(connection, '[role="tab"]', tabLabel)
  }
  const tab = SETTINGS_TAB_BY_LABEL.get(tabLabel)
  if (!tab) throw new VerificationError(`未知设置页签：${tabLabel}`)
  await waitForExpression(
    connection,
    `(() => {
      const active = document.querySelector('[role="tab"][aria-selected="true"]')
      const panel = document.getElementById('quickbar-settings-panel-${tab.id}')
      return !!active
        && (active.textContent || '').trim() === ${JSON.stringify(tabLabel)}
        && !!panel
        && panel.hidden === false
    })()`,
    { timeoutMs: 20_000, description: `设置页签 ${tabLabel}` },
  )
}

async function closeCapabilityDialog(connection) {
  const open = await evaluate(connection, `!!document.querySelector('[role="dialog"]')`)
  if (!open) return
  await clickByAriaLabel(connection, '关闭动作选择')
  await waitForExpression(connection, `!document.querySelector('[role="dialog"]')`, {
    timeoutMs: 15_000,
    description: '关闭动作弹窗',
  })
}

async function ensureCapabilityDialog(connection) {
  const state = await inspect(connection)
  if (state.dialogOpen) return
  await ensurePage(connection, '能力浏览')
  const clicked = await evaluate(connection, `(() => {
    const button = document.querySelector('.quickbar-app-card .quickbar-capability-card-actions button:not([disabled])')
    if (!button) return false
    button.click()
    return true
  })()`)
  if (clicked !== true) throw new VerificationError('未找到可连接的服务版本按钮')
  await waitForExpression(
    connection,
    `!!document.querySelector('[role="dialog"]')
      && !!document.querySelector('.quickbar-icon-picker-search input')`,
    { timeoutMs: 20_000, description: '动作注册弹窗' },
  )
}

async function selectCapabilityIndex(connection, index) {
  const clicked = await evaluate(connection, `(() => {
    const buttons = Array.from(document.querySelectorAll('.quickbar-capability-modal-list button'))
    const button = buttons[${index}]
    if (!button) return false
    button.click()
    return true
  })()`)
  if (clicked !== true) throw new VerificationError(`能力列表索引不存在：${index}`)
  await sleep(STEP_SETTLE_MS)
}

async function waitForCapabilityConfig(connection, { selectFirstOption = false } = {}) {
  await waitForExpression(
    connection,
    `(() => {
      const detail = document.querySelector('.quickbar-capability-modal-detail')
      if (!detail) return false
      if (detail.querySelector('.quickbar-capability-field-loading')) return false
      return true
    })()`,
    { timeoutMs: 20_000, description: '动作参数配置就绪' },
  )
  if (selectFirstOption) {
    await evaluate(connection, `(() => {
      const detail = document.querySelector('.quickbar-capability-modal-detail')
      if (!detail) return
      const selects = Array.from(detail.querySelectorAll('.quickbar-capability-config-fields select'))
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set
      for (const select of selects) {
        if (select.value !== '') continue
        const firstOption = Array.from(select.options).find(opt => opt.value !== '')
        if (!firstOption) continue
        setter.call(select, firstOption.value)
        select.dispatchEvent(new Event('change', { bubbles: true }))
      }
    })()`)
    await sleep(STEP_SETTLE_MS)
  }
}

const ICON_FILTER_STATS_EXPRESSION = `(() => {
  const input = document.querySelector('.quickbar-icon-picker-search input')
  const countText = ((document.querySelector('.quickbar-icon-picker-count') || {}).textContent || '').trim()
  const match = /^(\\d+)\\s*\\/\\s*(\\d+)$/.exec(countText)
  return {
    inputValue: input ? input.value : null,
    visible: document.querySelectorAll('.quickbar-icon-option').length,
    declared: match ? Number(match[1]) : -1,
    total: match ? Number(match[2]) : -1,
    countText,
    emptyState: !!document.querySelector('.quickbar-icon-picker-empty'),
  }
})()`

async function readIconFilterStats(connection) {
  return evaluate(connection, ICON_FILTER_STATS_EXPRESSION)
}

/**
 * 输入检索词并等待 useDeferredValue 真正完成渲染。
 *
 * `__proto__` 这类词渲染前后选项数会从全集掉到 0；只等 input.value 会在
 * deferred 值尚未生效时误判通过。这里要求「声明数 = 实际渲染数」且连续两次
 * 采样完全一致，再按覆盖计划给出的明确期望做最终断言。
 */
async function setIconSearchQuery(connection, query, options = {}) {
  const changed = await evaluate(connection, `(() => {
    const input = document.querySelector('.quickbar-icon-picker-search input')
    if (!input) return false
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    setter.call(input, ${JSON.stringify(query)})
    input.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()`)
  if (changed !== true) throw new VerificationError('未找到图标搜索输入框')

  const deadline = Date.now() + 20_000
  let previous = null
  let stable = null
  while (Date.now() < deadline) {
    const stats = await readIconFilterStats(connection)
    const inputReady = stats.inputValue === query
    const countsConsistent = stats.total > 0 && stats.declared === stats.visible
    const expectationMet = options.expectedVisible !== undefined
      ? stats.visible === options.expectedVisible
      : options.expectedAll === true
        ? stats.visible === stats.total
        : true
    if (inputReady && countsConsistent && expectationMet) {
      if (
        previous
        && previous.visible === stats.visible
        && previous.countText === stats.countText
        && previous.emptyState === stats.emptyState
      ) {
        stable = stats
        break
      }
      previous = stats
    } else {
      previous = null
    }
    await sleep(250)
  }
  if (!stable) {
    throw new VerificationError(`图标检索过滤未稳定：${JSON.stringify(query)}`)
  }

  const normalized = query.trim().toLowerCase()
  if (options.expectedAll === true && stable.visible !== stable.total) {
    throw new VerificationError(
      `空白检索应返回全集：query=${JSON.stringify(query)} visible=${stable.visible} total=${stable.total}`,
    )
  }
  if (options.expectedVisible !== undefined && stable.visible !== options.expectedVisible) {
    throw new VerificationError(
      `图标检索结果数不符合预期：query=${JSON.stringify(query)} visible=${stable.visible} expected=${options.expectedVisible}`,
    )
  }
  if (stable.emptyState && (!normalized || stable.visible !== 0)) {
    throw new VerificationError(
      `空状态与检索结果不一致：query=${JSON.stringify(query)} visible=${stable.visible}`,
    )
  }
  if (!stable.emptyState && normalized && stable.visible === 0) {
    throw new VerificationError(`检索无结果但未展示空状态：query=${JSON.stringify(query)}`)
  }
  return stable
}

async function ensureButtonManager(connection) {
  await ensurePage(connection, '已注册管理')
  await waitForExpression(
    connection,
    `!!document.querySelector('.quickbar-button-list')
      || (document.body.innerText || '').includes('还没有已注册按钮')`,
    { timeoutMs: 20_000, description: '按钮管理页就绪' },
  )
}

async function clickCardAction(connection, index, label) {
  await waitForExpression(
    connection,
    `(() => {
      const card = document.querySelectorAll('.quickbar-button-card')[${index}]
      if (!card) return false
      const button = Array.from(card.querySelectorAll('button'))
        .find(node => (node.textContent || '').trim() === ${JSON.stringify(label)})
      return !!button && !button.disabled
    })()`,
    { timeoutMs: 15_000, description: `卡片 ${index} 的 ${label} 按钮可点击` },
  )
  const clicked = await evaluate(connection, `(() => {
    const card = document.querySelectorAll('.quickbar-button-card')[${index}]
    const button = Array.from(card.querySelectorAll('button'))
      .find(node => (node.textContent || '').trim() === ${JSON.stringify(label)})
    if (!button) return false
    button.click()
    return true
  })()`)
  if (clicked !== true) throw new VerificationError(`未点击到卡片动作：${index}/${label}`)
}

async function registerCapabilityButton(connection, random, options) {
  await ensureCapabilityDialog(connection)
  const capabilityCount = await countBySelector(
    connection,
    '.quickbar-capability-modal-list button',
  )
  if (capabilityCount < 1) throw new VerificationError('动作弹窗没有可注册动作')
  const mode = options?.mode === 'lazySelect' ? 'lazySelect' : 'direct'
  let selectedIndex = Math.floor(random() * capabilityCount) % capabilityCount
  if (mode === 'lazySelect') {
    selectedIndex = -1
    for (let index = 0; index < capabilityCount; index += 1) {
      await selectCapabilityIndex(connection, index)
      const hasLazyButton = await evaluate(connection, `Array.from(
        document.querySelectorAll('.quickbar-capability-modal .quickbar-capability-card-actions button'),
      ).some(node => (node.textContent || '').includes('全部临时填写并注册'))`)
      if (hasLazyButton) {
        selectedIndex = index
        break
      }
    }
    if (selectedIndex < 0) throw new VerificationError('没有支持临时填写注册的动作')
  } else {
    await selectCapabilityIndex(connection, selectedIndex)
  }
  await waitForCapabilityConfig(connection, { selectFirstOption: mode === 'direct' })
  const label = mode === 'lazySelect' ? '全部临时填写并注册' : '注册为悬浮栏按钮'
  await waitForExpression(
    connection,
    `(() => {
      const button = Array.from(document.querySelectorAll('.quickbar-capability-modal .quickbar-capability-card-actions button'))
        .find(node => (node.textContent || '').includes(${JSON.stringify(label)}))
      return !!button && !button.disabled
    })()`,
    { timeoutMs: 15_000, description: `注册按钮可点击：${label}` },
  )
  const clicked = await evaluate(connection, `(() => {
    const button = Array.from(document.querySelectorAll('.quickbar-capability-modal .quickbar-capability-card-actions button'))
      .find(node => (node.textContent || '').includes(${JSON.stringify(label)}))
    if (!button) return false
    button.click()
    return true
  })()`)
  if (clicked !== true) throw new VerificationError(`未点击到注册按钮：${label}`)
  await waitForExpression(
    connection,
    `(document.body.innerText || '').includes('已注册按钮：')`,
    { timeoutMs: 20_000, description: `注册成功：${label}` },
  )
  const message = String(
    (await evaluate(connection, `((document.querySelector('.quickbar-capability-message') || {}).textContent || '').trim()`)) || '',
  )
  await closeCapabilityDialog(connection)
  return {
    detail: `mode=${mode} ${message}`,
    coverage: mode === 'direct' ? 'button-create-direct' : 'button-create-lazy',
  }
}

async function toggleRadioGroup(connection, groupLabel, random) {
  await waitForExpression(
    connection,
    `(() => {
      const group = document.querySelector('[role="radiogroup"][aria-label=${JSON.stringify(groupLabel)}]')
      if (!group) return false
      const radios = Array.from(group.querySelectorAll('[role="radio"]'))
      return radios.length > 1
        && radios.every(radio => !radio.disabled)
        && radios.some(radio => radio.getAttribute('aria-checked') === 'true')
    })()`,
    { timeoutMs: 20_000, description: `单选组就绪：${groupLabel}` },
  )
  const inactive = await evaluate(connection, `(() => {
    const group = document.querySelector('[role="radiogroup"][aria-label=${JSON.stringify(groupLabel)}]')
    return Array.from(group.querySelectorAll('[role="radio"]'))
      .map((radio, index) => ({
        index,
        checked: radio.getAttribute('aria-checked') === 'true',
        title: ((radio.querySelector('.quickbar-display-mode-title') || {}).textContent || '').trim(),
      }))
      .filter(entry => !entry.checked)
  })()`)
  if (!Array.isArray(inactive) || inactive.length === 0) {
    throw new VerificationError(`单选组没有未选项：${groupLabel}`)
  }
  const target = inactive[Math.floor(random() * inactive.length) % inactive.length]
  const clicked = await evaluate(connection, `(() => {
    const group = document.querySelector('[role="radiogroup"][aria-label=${JSON.stringify(groupLabel)}]')
    const radio = group.querySelectorAll('[role="radio"]')[${target.index}]
    if (!radio || radio.disabled) return false
    radio.click()
    return true
  })()`)
  if (clicked !== true) throw new VerificationError(`未点击到单选项：${groupLabel}/${target.index}`)
  await waitForExpression(
    connection,
    `(() => {
      const group = document.querySelector('[role="radiogroup"][aria-label=${JSON.stringify(groupLabel)}]')
      const radio = group.querySelectorAll('[role="radio"]')[${target.index}]
      return !!radio && radio.getAttribute('aria-checked') === 'true'
    })()`,
    { timeoutMs: 20_000, description: `单选组切换：${groupLabel}` },
  )
  return String(target.title || '')
}

const ACTIONS = {
  async selectSettingsTab(connection, random, options) {
    const tab = options?.tab ?? pick(SETTINGS_TABS.map(item => item.label), random)
    await ensureSettingsTab(connection, tab)
    return { detail: `tab=${tab}`, coverage: `settings-tab-${SETTINGS_TAB_BY_LABEL.get(tab)?.id || tab}` }
  },

  async toggleDisplayMode(connection, random) {
    await ensureSettingsTab(connection, '浮动条')
    const title = await toggleRadioGroup(connection, '浮动条显示时机', random)
    return { detail: `display=${title}`, coverage: 'display-mode-toggle' }
  },

  async toggleResultDisplayMode(connection, random) {
    await ensureSettingsTab(connection, '浮动条')
    const title = await toggleRadioGroup(connection, '结果窗显示位置', random)
    return { detail: `position=${title}`, coverage: 'result-window-display-toggle' }
  },

  async toggleResultCloseMode(connection, random) {
    await ensureSettingsTab(connection, '浮动条')
    const title = await toggleRadioGroup(connection, '结果窗关闭方式', random)
    return { detail: `close=${title}`, coverage: 'result-window-close-toggle' }
  },

  async searchIcon(connection, random, options) {
    await ensureCapabilityDialog(connection)
    const query = options?.query ?? pick(SEARCH_CORPUS, random)
    const stats = await setIconSearchQuery(connection, query, options)
    return {
      detail: `query=${JSON.stringify(query)} visible=${stats.visible}`,
      coverage: options?.coverageTag,
    }
  },

  async registerButton(connection, random, options) {
    return registerCapabilityButton(connection, random, options)
  },

  async toggleButton(connection, random) {
    await ensureButtonManager(connection)
    let count = await countBySelector(connection, '.quickbar-button-card')
    if (count === 0) {
      await registerCapabilityButton(connection, random, { mode: 'direct' })
      await ensureButtonManager(connection)
      count = await countBySelector(connection, '.quickbar-button-card')
    }
    const index = Math.floor(random() * count) % count
    const before = await evaluate(connection, `(() => {
      const card = document.querySelectorAll('.quickbar-button-card')[${index}]
      if (!card) return null
      const enabled = !card.classList.contains('quickbar-button-card-disabled')
      return { enabled, status: ((card.querySelector('.quickbar-button-status') || {}).textContent || '').trim() }
    })()`)
    if (!before) throw new VerificationError(`按钮卡片索引不存在：${index}`)
    const label = before.enabled ? '停用' : '启用'
    await clickCardAction(connection, index, label)
    await waitForExpression(
      connection,
      `(() => {
        const card = document.querySelectorAll('.quickbar-button-card')[${index}]
        if (!card) return false
        const status = ((card.querySelector('.quickbar-button-status') || {}).textContent || '').trim()
        return status !== ${JSON.stringify(before.status)}
      })()`,
      { timeoutMs: 20_000, description: `按钮启停切换：${label}` },
    )
    const after = await evaluate(connection, `(() => {
      const card = document.querySelectorAll('.quickbar-button-card')[${index}]
      return ((card.querySelector('.quickbar-button-status') || {}).textContent || '').trim()
    })()`)
    return { detail: `${label} -> ${after}`, coverage: 'button-toggle' }
  },

  async deleteButton(connection, random) {
    await ensureButtonManager(connection)
    let count = await countBySelector(connection, '.quickbar-button-card')
    if (count === 0) {
      await registerCapabilityButton(connection, random, { mode: 'direct' })
      await ensureButtonManager(connection)
      count = await countBySelector(connection, '.quickbar-button-card')
    }
    const index = Math.floor(random() * count) % count
    const title = await evaluate(connection, `(() => {
      const card = document.querySelectorAll('.quickbar-button-card')[${index}]
      return ((card.querySelector('.quickbar-button-card-title') || {}).textContent || '').trim()
    })()`)
    await clickCardAction(connection, index, '删除')
    await waitForExpression(
      connection,
      `!!document.querySelectorAll('.quickbar-button-card')[${index}]?.querySelector('[aria-label="确认删除按钮"]')`,
      { timeoutMs: 15_000, description: '删除确认出现' },
    )
    const clicked = await evaluate(connection, `(() => {
      const card = document.querySelectorAll('.quickbar-button-card')[${index}]
      const button = Array.from(card.querySelectorAll('[aria-label="确认删除按钮"] button'))
        .find(node => (node.textContent || '').trim() === '确认')
      if (!button) return false
      button.click()
      return true
    })()`)
    if (clicked !== true) throw new VerificationError('未点击删除确认')
    await waitForExpression(
      connection,
      `document.querySelectorAll('.quickbar-button-card').length === ${count - 1}`,
      { timeoutMs: 20_000, description: '删除按钮后列表数量减少' },
    )
    return { detail: `deleted=${title}`, coverage: 'button-delete' }
  },

  async probeResultView(connection, random, options, context) {
    await navigate(connection, `${context.baseUrl}?view=result`, { timeoutMs: 60_000 })
    await waitForExpression(
      connection,
      `(() => {
        const shell = document.querySelector('[aria-label="Quick Bar 结果浮窗"]')
        const text = (document.body.innerText || '')
        return document.body.dataset.quickbarView === 'result'
          && !!shell
          && shell.getAttribute('aria-hidden') === 'false'
          && text.includes('翻译结果')
          && text.includes(${JSON.stringify(RESULT_TEXT)})
      })()`,
      { timeoutMs: 30_000, description: '结果弹窗视图' },
    )
    await clickByAriaLabel(connection, '复制结果')
    await waitForExpression(
      connection,
      `((document.querySelector('[aria-label="复制结果"]') || {}).textContent || '').includes('已复制')`,
      { timeoutMs: 15_000, description: '复制结果反馈' },
    )
    const clipboardText = String(
      (await evaluate(connection, `window.__QUICK_BAR_BROWSER_DIRECT_CLIPBOARD__?.lastText || ''`)) || '',
    )
    if (clipboardText !== RESULT_TEXT) {
      throw new VerificationError(`复制内容不符合预期：${JSON.stringify(clipboardText)}`)
    }
    await clickByAriaLabel(connection, '关闭结果浮窗')
    await waitForExpression(
      connection,
      `document.querySelector('[aria-label="Quick Bar 结果浮窗"]')?.getAttribute('aria-hidden') === 'true'`,
      { timeoutMs: 15_000, description: '关闭结果浮窗' },
    )
    await navigate(connection, context.baseUrl, { timeoutMs: 60_000 })
    await waitForMainMount(connection)
    return { detail: 'result copy/close', coverage: 'result-popup' }
  },
}

function chooseRandomAction(state, random) {
  if (state.dialogOpen) {
    return weightedPick(
      [
        { action: 'searchIcon', weight: 2 },
        { action: 'registerButton', weight: 2 },
        { action: 'selectSettingsTab', weight: 1 },
      ],
      random,
    )
  }
  return weightedPick(
    [
      { action: 'selectSettingsTab', weight: 3 },
      { action: 'toggleDisplayMode', weight: 1 },
      { action: 'toggleResultDisplayMode', weight: 1 },
      { action: 'toggleResultCloseMode', weight: 1 },
      { action: 'searchIcon', weight: 2 },
      { action: 'registerButton', weight: 2 },
      { action: 'toggleButton', weight: 2 },
      { action: 'deleteButton', weight: 1 },
      { action: 'probeResultView', weight: 1 },
    ],
    random,
  )
}

export {
  ACTIONS,
  PLAN,
  REQUIRED_COVERAGE,
  STEP_SETTLE_MS,
  assertClean,
  chooseRandomAction,
  describeView,
  ensurePage,
  inspect,
  waitForMainMount,
}
