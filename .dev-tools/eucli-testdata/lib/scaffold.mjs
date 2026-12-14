// 必备基底：最小合法元数据、空按钮注册表与隔离偏好配置。
// 全新铺底即可让 quick-bar 在隔离 dataDir 冷启动就绪。
// 纯 Node ESM，零第三方依赖。
import {
  BASE_TIMESTAMP,
  CONFIG_DIR,
  DATA_DIR,
  DATA_VERSION,
  DISPLAY_MODE_FILE,
  ISOLATED_SHORTCUT,
  META_FILE,
  MIGRATIONS_FILE,
  REGISTRY_FILE,
  RESULT_WINDOW_FILE,
  SCHEMA_VERSION,
  SHORTCUT_FILE,
} from './constants.mjs'

/** 与 quick_bar_backend.rs 的 MetaDoc 对齐。 */
export function createMeta() {
  return {
    schemaVersion: SCHEMA_VERSION,
    dataVersion: DATA_VERSION,
    updatedAt: BASE_TIMESTAMP,
  }
}

/** 与 quick_bar_backend.rs 的 MigrationsLedger 对齐。 */
export function createMigrations() {
  return {
    schemaVersion: SCHEMA_VERSION,
    dataVersion: DATA_VERSION,
    applied: [],
  }
}

/** 与 action_buttons.rs 的 ActionButtonsDoc 对齐：合法空按钮集合。 */
export function createRegistryDoc() {
  return { schemaVersion: SCHEMA_VERSION, buttons: [] }
}

/** 与 toolbar_display.rs 对齐：隔离实例固定使用快捷键显示。 */
export function createDisplayModeConfig() {
  return { mode: 'shortcut' }
}

/** 与 result_window_preferences.rs 对齐的合法默认结构。 */
export function createResultWindowConfig() {
  return {
    displayMode: 'near-selection',
    closeMode: 'manual',
    bounds: null,
  }
}

/** 与 shortcut.rs 对齐的隔离非冲突快捷键。 */
export function createShortcutConfig() {
  return { shortcut: ISOLATED_SHORTCUT }
}

/** 基底文件清单：相对输出目录的 POSIX 路径 → JSON 值。 */
export function createBaseFiles() {
  return new Map([
    [`${DATA_DIR}/${META_FILE}`, createMeta()],
    [`${DATA_DIR}/${MIGRATIONS_FILE}`, createMigrations()],
    [`${DATA_DIR}/${REGISTRY_FILE}`, createRegistryDoc()],
    [`${CONFIG_DIR}/${DISPLAY_MODE_FILE}`, createDisplayModeConfig()],
    [`${CONFIG_DIR}/${RESULT_WINDOW_FILE}`, createResultWindowConfig()],
    [`${CONFIG_DIR}/${SHORTCUT_FILE}`, createShortcutConfig()],
  ])
}
