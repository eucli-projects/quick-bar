// showcase 实机装载核验：后台 registry.list、按钮管理页 DOM、设置页结果窗偏好与数据目录。
// 纯 Node ESM，零第三方依赖。
import fs from 'node:fs'
import path from 'node:path'
import {
  clickByAriaLabel,
  clickByText,
  evaluate,
  waitForExpression,
} from '../../../common/node-desktop/cdp.mjs'
import {
  invokeInPage,
  isIsolatedShortcut,
} from '../../../common/node-desktop/desktop-session.mjs'
import { VerificationError } from '../../../common/node-desktop/runtime.mjs'
import {
  assertButtonCardsMatch,
  assertPreferencesMatch,
  assertRadioChecked,
  assertRegistryListMatches,
  expectedButtonsFromRegistryDoc,
  expectedPreferencesFromConfig,
} from './expectations.mjs'

const ISOLATED_SHORTCUT_PARTS = ['control', 'alt', 'shift', 'f12']
const BUTTON_CARDS_EXPRESSION = `Array.from(document.querySelectorAll('.quickbar-button-card')).map(card => ({
  title: (card.querySelector('.quickbar-button-card-title')?.textContent || '').trim(),
  status: (card.querySelector('.quickbar-button-status')?.textContent || '').trim(),
  mode: (card.querySelector('.quickbar-button-mode-badge')?.textContent || '').trim(),
  source: (card.querySelector('.quickbar-button-card-source')?.textContent || '').trim(),
}))`
const RADIO_GROUPS_EXPRESSION = `Array.from(document.querySelectorAll('[role="radiogroup"]')).map(group => ({
  label: group.getAttribute('aria-label') || '',
  checked: Array.from(group.querySelectorAll('[role="radio"]'))
    .filter(item => item.getAttribute('aria-checked') === 'true')
    .map(item => (item.textContent || '').trim()),
}))`

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'))
}

/** 读取 showcase 种子目录中的按钮与偏好期望。 */
export function readShowcaseExpectations(seedDir) {
  const registry = readJson(path.join(seedDir, 'data', 'action-buttons.json'))
  const resultWindow = readJson(path.join(seedDir, 'config', 'quick-bar-result-window.json'))
  const displayMode = readJson(path.join(seedDir, 'config', 'quick-bar-display-mode.json'))
  const shortcut = readJson(path.join(seedDir, 'config', 'quick-bar-shortcut.json'))
  return {
    buttons: expectedButtonsFromRegistryDoc(registry),
    resultWindow: expectedPreferencesFromConfig(resultWindow),
    displayMode: displayMode.mode,
    shortcut: shortcut.shortcut,
  }
}

/** 执行 showcase 的全部界面与后台核验。 */
export async function verifyShowcase({ connection, context, checks, pass }) {
  const expected = readShowcaseExpectations(context.seedDir)

  const registryList = await invokeInPage(connection, 'quick_bar_backend_request', {
    method: 'quickBar.buttons.list',
    params: {},
  })
  assertRegistryListMatches(expected.buttons, registryList)
  checks.push({ name: '后台 quickBar.buttons.list 返回全部固化按钮', ok: true, detail: `count=${expected.buttons.length}` })
  pass('backend buttons.list', `buttons=${expected.buttons.length} ${expected.buttons.map(button => button.title).join(' / ')}`)

  await clickByAriaLabel(connection, '已注册管理')
  try {
    await waitForExpression(
      connection,
      `document.querySelectorAll('.quickbar-button-card').length === ${expected.buttons.length}`,
      { timeoutMs: 45_000, description: '按钮管理页展示全部固化按钮' },
    )
  } catch {
    const state = await evaluate(connection, `(() => ({
      cards: document.querySelectorAll('.quickbar-button-card').length,
      error: (document.querySelector('.quickbar-error-card')?.textContent || '').trim(),
      body: (document.body.innerText || '').slice(0, 800),
    }))()`)
    throw new VerificationError(`按钮管理页未展示 ${expected.buttons.length} 个按钮：${JSON.stringify(state)}`)
  }
  const cards = await evaluate(connection, BUTTON_CARDS_EXPRESSION)
  assertButtonCardsMatch(expected.buttons, cards)
  checks.push({ name: '按钮管理页 DOM 与生成数据一致', ok: true, detail: `cards=${cards.length}` })
  pass('button manager DOM', `${cards.length} cards incl. enabled/disabled + direct/lazySelect`)

  await clickByAriaLabel(connection, '设置')
  await clickByText(connection, '[role="tab"]', '浮动条')
  await waitForExpression(
    connection,
    `document.querySelectorAll('[role="radiogroup"]').length >= 3
      && (document.body.innerText || '').includes('结果窗')`,
    { timeoutMs: 20_000, description: '设置页浮动条偏好面板' },
  )
  const radioGroups = await evaluate(connection, RADIO_GROUPS_EXPRESSION)
  assertRadioChecked(radioGroups, '浮动条显示时机', '按快捷键显示')
  assertRadioChecked(
    radioGroups,
    '结果窗显示位置',
    expected.resultWindow.displayMode === 'fixed' ? '固定窗口位置' : '跟随选区附近',
  )
  assertRadioChecked(
    radioGroups,
    '结果窗关闭方式',
    expected.resultWindow.closeMode === 'hide-on-blur' ? '点击别处消失' : '手动关闭',
  )

  const preferences = await invokeInPage(connection, 'quick_bar_result_window_preferences')
  assertPreferencesMatch(expected.resultWindow, preferences)
  const displayStatus = await invokeInPage(connection, 'quick_bar_display_mode_status')
  if (displayStatus?.mode !== expected.displayMode || displayStatus?.error) {
    throw new VerificationError(`显示时机状态与隔离配置不一致：${JSON.stringify(displayStatus)}`)
  }
  const shortcutStatus = await invokeInPage(connection, 'quick_bar_shortcut_status')
  if (!shortcutStatus?.enabled || !isIsolatedShortcut(shortcutStatus.shortcut, ISOLATED_SHORTCUT_PARTS)) {
    throw new VerificationError(`隔离快捷键未启用：${JSON.stringify(shortcutStatus)}`)
  }
  checks.push({ name: '结果窗偏好与隔离快捷键从隔离 config 读回', ok: true })
  pass(
    'settings preferences',
    `display=${expected.resultWindow.displayMode}/${expected.resultWindow.closeMode} toolbar=${expected.displayMode}`,
  )

  const expectedDataDir = path.join(context.dataDir, 'data')
  await clickByText(connection, '[role="tab"]', '数据')
  await waitForExpression(
    connection,
    `(document.body.innerText || '').includes(${JSON.stringify(expectedDataDir)})
      && (document.body.innerText || '').includes('可写')`,
    { timeoutMs: 20_000, description: '设置页隔离数据目录' },
  )
  checks.push({ name: '设置页展示隔离数据目录', ok: true, detail: expectedDataDir })
  pass('settings data dir', expectedDataDir)

  return { buttonCount: expected.buttons.length }
}
