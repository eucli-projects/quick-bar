// 测试数据期望与断言：把生成器落盘契约转换为对后台响应与页面 DOM 的断言。
// 纯函数，不访问文件系统，供内层验证器与单元测试共用。
// 纯 Node ESM，零第三方依赖。
import { VerificationError } from '../../../common/node-desktop/runtime.mjs'

/** 把生成的 action-buttons.json 文档转换为按钮期望清单。 */
export function expectedButtonsFromRegistryDoc(doc) {
  if (!doc || !Array.isArray(doc.buttons) || doc.buttons.length === 0) {
    throw new VerificationError('showcase 按钮数据为空或结构不合法')
  }
  return doc.buttons.map(button => {
    const id = String(button?.id ?? '').trim()
    const title = String(button?.title ?? '').trim()
    if (!id || !title) {
      throw new VerificationError(`showcase 按钮缺少 id 或 title：${JSON.stringify(button)}`)
    }
    const enabled = button.enabled !== false
    const appId = String(button.appId ?? '')
    const appName = typeof button.appName === 'string' && button.appName.trim()
      ? button.appName.trim()
      : appId
    const protocol = String(button.protocol ?? '')
    const version = String(button.version ?? '')
    const actionId = String(button.actionId ?? '')
    const selectionParam = String(button.selectionParam ?? '')
    const promptCount = Array.isArray(button.promptParameters) ? button.promptParameters.length : 0
    const hasFixed = Boolean(
      button.fixedArguments
      && typeof button.fixedArguments === 'object'
      && !Array.isArray(button.fixedArguments)
      && Object.keys(button.fixedArguments).length > 0,
    )
    const modeText = promptCount === 0 ? '直接执行' : (hasFixed ? '固定 + 临时' : '临时填写')
    return {
      id,
      title,
      enabled,
      icon: String(button.icon ?? ''),
      appId,
      appName,
      protocol,
      version,
      actionId,
      selectionParam,
      promptCount,
      statusText: enabled ? '正在显示' : '已停用',
      modeText,
      sourceText: `来源：${appName} (${protocol}@${version}) / ${actionId}`,
    }
  })
}

/** 后台 quickBar.buttons.list 响应必须与生成数据逐字段一致。 */
export function assertRegistryListMatches(expected, actual) {
  if (!Array.isArray(actual)) {
    throw new VerificationError(`quickBar.buttons.list 未返回数组：${JSON.stringify(actual)}`)
  }
  if (actual.length !== expected.length) {
    throw new VerificationError(
      `quickBar.buttons.list 按钮数量不符：期望 ${expected.length}，实际 ${actual.length}`,
    )
  }
  const byId = new Map(actual.map(button => [String(button?.id ?? ''), button]))
  for (const want of expected) {
    const got = byId.get(want.id)
    if (!got) throw new VerificationError(`quickBar.buttons.list 缺少按钮：${want.id}`)
    const actualPromptCount = Array.isArray(got.promptParameters) ? got.promptParameters.length : 0
    const pairs = [
      ['title', want.title, got.title],
      ['icon', want.icon, got.icon],
      ['appId', want.appId, got.appId],
      ['appName', want.appName, got.appName],
      ['protocol', want.protocol, got.protocol],
      ['version', want.version, got.version],
      ['actionId', want.actionId, got.actionId],
      ['selectionParam', want.selectionParam, got.selectionParam],
      ['promptCount', want.promptCount, actualPromptCount],
      ['enabled', want.enabled, got.enabled !== false],
    ]
    for (const [field, expectedValue, actualValue] of pairs) {
      if (expectedValue !== actualValue) {
        throw new VerificationError(
          `quickBar.buttons.list 按钮 ${want.id} 的 ${field} 不一致：期望 ${JSON.stringify(expectedValue)}，实际 ${JSON.stringify(actualValue)}`,
        )
      }
    }
  }
}

/** 按钮管理页 DOM 卡片必须与生成数据逐卡一致。 */
export function assertButtonCardsMatch(expected, cards) {
  if (!Array.isArray(cards)) {
    throw new VerificationError(`按钮管理页卡片读取失败：${JSON.stringify(cards)}`)
  }
  if (cards.length !== expected.length) {
    throw new VerificationError(
      `按钮管理页卡片数量不符：期望 ${expected.length}，实际 ${cards.length}`,
    )
  }
  const byTitle = new Map(cards.map(card => [String(card?.title ?? '').trim(), card]))
  for (const want of expected) {
    const got = byTitle.get(want.title)
    if (!got) throw new VerificationError(`按钮管理页缺少按钮：${want.title}`)
    if (got.status !== want.statusText) {
      throw new VerificationError(
        `按钮 ${want.title} 的状态显示不符：期望 ${want.statusText}，实际 ${got.status}`,
      )
    }
    if (got.mode !== want.modeText) {
      throw new VerificationError(
        `按钮 ${want.title} 的模式显示不符：期望 ${want.modeText}，实际 ${got.mode}`,
      )
    }
    if (!String(got.source ?? '').includes(want.sourceText)) {
      throw new VerificationError(
        `按钮 ${want.title} 的来源显示不符：期望包含 ${want.sourceText}，实际 ${got.source}`,
      )
    }
  }
}

/** 结果窗偏好配置文件 → 期望状态。 */
export function expectedPreferencesFromConfig(config) {
  const bounds = config?.bounds ?? null
  return {
    displayMode: config?.displayMode,
    closeMode: config?.closeMode,
    bounds: bounds
      ? { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height }
      : null,
  }
}

/** 后台结果窗偏好状态必须与配置文件一致，且不得携带读取错误。 */
export function assertPreferencesMatch(expected, actual) {
  if (!actual || typeof actual !== 'object') {
    throw new VerificationError(`结果窗偏好响应不合法：${JSON.stringify(actual)}`)
  }
  if (actual.displayMode !== expected.displayMode) {
    throw new VerificationError(
      `结果窗 displayMode 不一致：期望 ${expected.displayMode}，实际 ${actual.displayMode}`,
    )
  }
  if (actual.closeMode !== expected.closeMode) {
    throw new VerificationError(
      `结果窗 closeMode 不一致：期望 ${expected.closeMode}，实际 ${actual.closeMode}`,
    )
  }
  const actualBounds = actual.bounds ?? null
  if (!expected.bounds || !actualBounds) {
    if (expected.bounds !== actualBounds) {
      throw new VerificationError(`结果窗 bounds 不一致：期望 ${JSON.stringify(expected.bounds)}，实际 ${JSON.stringify(actualBounds)}`)
    }
  } else {
    for (const field of ['x', 'y', 'width', 'height']) {
      if (actualBounds[field] !== expected.bounds[field]) {
        throw new VerificationError(
          `结果窗 bounds.${field} 不一致：期望 ${expected.bounds[field]}，实际 ${actualBounds[field]}`,
        )
      }
    }
  }
  if (actual.error) {
    throw new VerificationError(`健康结果窗偏好不应携带 error：${JSON.stringify(actual.error)}`)
  }
}

/** 断言指定单选组当前选中的文案。 */
export function assertRadioChecked(groups, groupLabel, optionText) {
  if (!Array.isArray(groups)) {
    throw new VerificationError(`单选组读取失败：${JSON.stringify(groups)}`)
  }
  const group = groups.find(item => item?.label === groupLabel)
  if (!group) throw new VerificationError(`未找到单选组：${groupLabel}`)
  if (!Array.isArray(group.checked) || !group.checked.some(text => String(text).includes(optionText))) {
    throw new VerificationError(
      `单选组「${groupLabel}」未选中「${optionText}」：${JSON.stringify(group.checked)}`,
    )
  }
}

/** 损坏偏好配置必须安全降级到默认值，并在 error 中如实上报解析错误。 */
export function assertDegradedPreference(status, { field, expected, errorFragment, label }) {
  if (!status || typeof status !== 'object') {
    throw new VerificationError(`${label} 响应不合法：${JSON.stringify(status)}`)
  }
  if (status[field] !== expected) {
    throw new VerificationError(
      `${label} 未安全降级：${field} 期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(status[field])}`,
    )
  }
  if (typeof status.error !== 'string' || !status.error.includes(errorFragment)) {
    throw new VerificationError(
      `${label} 未如实上报错误：期望包含 ${errorFragment}，实际 ${JSON.stringify(status.error)}`,
    )
  }
}

/** 损坏 action-buttons.json 时 quickBar.buttons.list 必须返回可读解析错误，绝不静默成功。 */
export function assertRegistryParseError(outcome, { fragment = '解析动作按钮数据失败' } = {}) {
  if (!outcome || typeof outcome !== 'object') {
    throw new VerificationError(`quickBar.buttons.list 结果不合法：${JSON.stringify(outcome)}`)
  }
  if (outcome.ok !== false) {
    throw new VerificationError('损坏 action-buttons.json 时 quickBar.buttons.list 不得成功或静默吞错')
  }
  if (typeof outcome.error !== 'string' || !outcome.error.includes(fragment)) {
    throw new VerificationError(
      `quickBar.buttons.list 解析错误不可读：期望包含 ${fragment}，实际 ${JSON.stringify(outcome.error)}`,
    )
  }
}
