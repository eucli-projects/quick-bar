// 测试数据生成器共享常量：与 quick-bar 现行持久化契约保持同源。
// 纯 Node ESM，零第三方依赖。

/** 生成器身份名。 */
export const GENERATOR_NAME = 'eucli-testdata'

/** 生成器标记文件名：仅由本工具写入，用于安全重置与追加的身份识别。 */
export const MARKER_FILE = '.eucli-testdata-marker.json'

/** 生成器标记格式版本：标记结构发生不兼容变化时递增。 */
export const MARKER_FORMAT_VERSION = 1

/** 与 quick_bar_backend.rs 对齐的容器与业务数据版本。 */
export const SCHEMA_VERSION = 1
export const DATA_VERSION = 1

/** 固定基础时间戳：所有固化样本据此推导，保证同参数字节级确定性。 */
export const BASE_TIMESTAMP = '2026-01-01T00:00:00Z'

/** 隔离验证专用快捷键：与 launch/eucli-inst-desktop.toml 的静默档保持一致。 */
export const ISOLATED_SHORTCUT = 'Control+Alt+Shift+F12'

/** 默认参数：与阶段三属性测试保持同一种子，便于互相复现。 */
export const DEFAULT_PRESET = 'showcase'
export const DEFAULT_SEED = 20261212
export const DEFAULT_COUNT = 20

/** `stress` 预设的默认批量计数。 */
export const STRESS_COUNT = 60

/** 批量随机主题的计数上限。 */
export const MAX_COUNT = 1000

/** quick-bar 隔离实例的 dataDir 子目录结构。 */
export const DATA_DIR = 'data'
export const CONFIG_DIR = 'config'

/** 数据目录内的持久化文件名（与 data_dir.rs / quick_bar_backend.rs / action_buttons.rs 对齐）。 */
export const META_FILE = '_meta.json'
export const MIGRATIONS_FILE = '_migrations.json'
export const ACTION_BUTTONS_FILE = 'action-buttons.json'
export const REGISTRY_FILE = ACTION_BUTTONS_FILE

/** 新版划词动作协议常量（与 docs/text-selection-actions-protocol.md 对齐）。 */
export const TEXT_SELECTION_PROTOCOL = 'text-selection.actions'
export const TEXT_SELECTION_VERSION = '1.0.0'

/** 配置目录内的持久化文件名（与 toolbar_display.rs / result_window_preferences.rs / shortcut.rs 对齐）。 */
export const DISPLAY_MODE_FILE = 'quick-bar-display-mode.json'
export const RESULT_WINDOW_FILE = 'quick-bar-result-window.json'
export const SHORTCUT_FILE = 'quick-bar-shortcut.json'

/** 故障样本子目录内的 SHA256 清单文件名。 */
export const FAULT_DIGEST_FILE = 'sha256.json'

/** 结果窗偏好尺寸阈值：与 result_window_preferences.rs 的 MIN_RESULT_* 对齐。 */
export const MIN_RESULT_WIDTH = 320
export const MIN_RESULT_HEIGHT = 220

/** preferences 主题写入的合法窗口几何（x/y 在 ±50000 内，宽高不低于下限）。 */
export const PREFERENCE_BOUNDS = Object.freeze({
  x: 160,
  y: 120,
  width: 520,
  height: 420,
})
