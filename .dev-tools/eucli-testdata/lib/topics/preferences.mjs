// preferences：完整现役偏好组合（显示时机、结果窗、隔离快捷键）。
// 追加模式下由 DataStore 做受控合入：只补缺失键，绝不覆盖用户已改字段。
// 纯 Node ESM，零第三方依赖。
import {
  CONFIG_DIR,
  DISPLAY_MODE_FILE,
  ISOLATED_SHORTCUT,
  PREFERENCE_BOUNDS,
  RESULT_WINDOW_FILE,
  SHORTCUT_FILE,
} from '../constants.mjs'

/** 构建 preferences 主题的偏好配置集合。 */
export function buildPreferences() {
  return {
    configFiles: new Map([
      [`${CONFIG_DIR}/${DISPLAY_MODE_FILE}`, { mode: 'shortcut' }],
      [
        `${CONFIG_DIR}/${RESULT_WINDOW_FILE}`,
        {
          displayMode: 'fixed',
          closeMode: 'hide-on-blur',
          bounds: { ...PREFERENCE_BOUNDS },
        },
      ],
      [`${CONFIG_DIR}/${SHORTCUT_FILE}`, { shortcut: ISOLATED_SHORTCUT }],
    ]),
  }
}

export const preferencesTopic = {
  name: 'preferences',
  scope: 'data',
  description: '完整现役偏好：快捷键显示时机、含合法 bounds 的结果窗偏好与隔离快捷键',
  build: buildPreferences,
}
