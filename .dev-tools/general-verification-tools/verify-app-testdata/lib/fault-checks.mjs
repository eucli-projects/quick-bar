// faults 负向核验：损坏偏好配置安全降级、损坏 registry.json 明确报错且原样保留。
// 纯 Node ESM，零第三方依赖。
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  clickByAriaLabel,
  clickByText,
  evaluate,
  waitForExpression,
} from '../../../common/node-desktop/cdp.mjs'
import { invokeInPage, isIsolatedShortcut } from '../../../common/node-desktop/desktop-session.mjs'
import { VerificationError } from '../../../common/node-desktop/runtime.mjs'
import {
  assertDegradedPreference,
  assertRegistryParseError,
} from './expectations.mjs'
import {
  DISPLAY_MODE_ERROR_FRAGMENT,
  REGISTRY_ERROR_FRAGMENT,
  RESULT_WINDOW_ERROR_FRAGMENT,
} from './fault-seed.mjs'

const ISOLATED_SHORTCUT_PARTS = ['control', 'alt', 'shift', 'f12']

const REGISTRY_LIST_SETTLED_EXPRESSION = `window.__TAURI_INTERNALS__.invoke(
  'quick_bar_backend_request',
  { method: 'quickBar.buttons.list', params: {} },
).then(() => ({ ok: true })).catch(error => ({
  ok: false,
  error: String(error && error.message ? error.message : error),
}))`

function sha256Hex(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex')
}

function assertStillInvalidJson(filePath) {
  try {
    JSON.parse(fs.readFileSync(filePath, 'utf8'))
  } catch {
    return
  }
  throw new VerificationError(`损坏 registry.json 被静默改写为合法 JSON：${filePath}`)
}

/** 执行 faults 的全部负向核验。 */
export async function verifyFaults({ connection, context, checks, pass }) {
  if (!context.registrySample) {
    throw new VerificationError('faults 模式缺少 QUICK_BAR_VERIFY_REGISTRY_SAMPLE')
  }

  const displayStatus = await invokeInPage(connection, 'quick_bar_display_mode_status')
  assertDegradedPreference(displayStatus, {
    field: 'mode',
    expected: 'shortcut',
    errorFragment: DISPLAY_MODE_ERROR_FRAGMENT,
    label: '损坏显示时机配置',
  })
  const preferences = await invokeInPage(connection, 'quick_bar_result_window_preferences')
  assertDegradedPreference(preferences, {
    field: 'displayMode',
    expected: 'near-selection',
    errorFragment: RESULT_WINDOW_ERROR_FRAGMENT,
    label: '损坏结果窗配置',
  })
  if (preferences.closeMode !== 'manual' || preferences.bounds !== null) {
    throw new VerificationError(`损坏结果窗配置未完整降级到默认值：${JSON.stringify(preferences)}`)
  }
  checks.push({ name: '损坏偏好配置安全降级并上报 error', ok: true })
  pass('corrupt preferences degraded', 'display-mode -> shortcut, result-window -> defaults, error reported')

  const shortcutStatus = await invokeInPage(connection, 'quick_bar_shortcut_status')
  if (!shortcutStatus?.enabled || !isIsolatedShortcut(shortcutStatus.shortcut, ISOLATED_SHORTCUT_PARTS)) {
    throw new VerificationError(`故障场景下隔离快捷键未保持启用：${JSON.stringify(shortcutStatus)}`)
  }
  checks.push({ name: '故障场景保持隔离快捷键', ok: true, detail: shortcutStatus.shortcut })

  await clickByAriaLabel(connection, '设置')
  await clickByText(connection, '[role="tab"]', '浮动条')
  await waitForExpression(
    connection,
    `(document.body.innerText || '').includes(${JSON.stringify(DISPLAY_MODE_ERROR_FRAGMENT)})
      && (document.body.innerText || '').includes(${JSON.stringify(RESULT_WINDOW_ERROR_FRAGMENT)})`,
    { timeoutMs: 20_000, description: '设置页展示偏好解析错误' },
  )
  checks.push({ name: '设置页如实展示偏好解析错误', ok: true })
  pass('settings error surface', 'display-mode + result-window errors visible')

  const targetRegistry = path.join(context.dataDir, 'data', 'action-buttons.json')
  const sampleBytes = fs.readFileSync(context.registrySample)
  const sampleSha = sha256Hex(sampleBytes)
  fs.copyFileSync(context.registrySample, targetRegistry)

  const outcome = await evaluate(connection, REGISTRY_LIST_SETTLED_EXPRESSION)
  assertRegistryParseError(outcome, { fragment: REGISTRY_ERROR_FRAGMENT })

  const afterBytes = fs.readFileSync(targetRegistry)
  if (sha256Hex(afterBytes) !== sampleSha) {
    throw new VerificationError('损坏 registry.json 在 registry.list 后被改写（不得覆盖损坏原文件）')
  }
  assertStillInvalidJson(targetRegistry)
  checks.push({
    name: '损坏 registry.json 明确报解析错误且原样保留',
    ok: true,
    detail: sampleSha,
  })
  pass('corrupt registry rejected', `sha256=${sampleSha} unchanged`)

  await clickByAriaLabel(connection, '已注册管理')
  await waitForExpression(
    connection,
    `(document.querySelector('.quickbar-error-card')?.textContent || '').includes(${JSON.stringify(REGISTRY_ERROR_FRAGMENT)})`,
    { timeoutMs: 20_000, description: '按钮管理页展示 registry 解析错误' },
  )
  checks.push({ name: '按钮管理页展示 registry 解析错误', ok: true })
  pass('buttons page error surface', REGISTRY_ERROR_FRAGMENT)

  return { registrySampleSha: sampleSha }
}
