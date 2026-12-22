use std::path::PathBuf;
use std::str::FromStr;
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

use crate::{
    quick_bar_backend::{self, selection_observer::SelectionObserverState},
    toolbar_window::ToolbarState,
};

const CONFIG_FILE: &str = "quick-bar-shortcut.json";
const DEFAULT_SHORTCUT: &str = "control+alt+Q";

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ShortcutStatus {
    shortcut: String,
    enabled: bool,
    error: Option<String>,
}

#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct ShortcutConfig {
    shortcut: Option<String>,
}

pub(crate) struct QuickBarShortcutState {
    current: Mutex<Option<Shortcut>>,
    status: Mutex<ShortcutStatus>,
}

impl Default for QuickBarShortcutState {
    fn default() -> Self {
        Self {
            current: Mutex::new(None),
            status: Mutex::new(ShortcutStatus {
                shortcut: DEFAULT_SHORTCUT.to_string(),
                enabled: false,
                error: None,
            }),
        }
    }
}

impl QuickBarShortcutState {
    fn set_status(&self, status: ShortcutStatus) -> Result<(), String> {
        let mut guard = self
            .status
            .lock()
            .map_err(|_| "Quick Bar 快捷键状态锁定失败".to_string())?;
        *guard = status;
        Ok(())
    }

    fn status(&self) -> Result<ShortcutStatus, String> {
        self.status
            .lock()
            .map(|status| status.clone())
            .map_err(|_| "Quick Bar 快捷键状态锁定失败".to_string())
    }
}

#[tauri::command]
pub(crate) fn quick_bar_shortcut_status(
    state: tauri::State<'_, Arc<QuickBarShortcutState>>,
) -> Result<ShortcutStatus, String> {
    state.status()
}

#[tauri::command]
pub(crate) fn set_quick_bar_shortcut(
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<QuickBarShortcutState>>,
    toolbar_state: tauri::State<'_, Arc<ToolbarState>>,
    selection_observer_state: tauri::State<'_, Arc<SelectionObserverState>>,
    shortcut: String,
) -> Result<ShortcutStatus, String> {
    set_shortcut(
        &app,
        state.inner(),
        toolbar_state.inner().clone(),
        selection_observer_state.inner().clone(),
        &shortcut,
    )
}

pub(crate) fn install(
    app: &tauri::AppHandle,
    state: &Arc<QuickBarShortcutState>,
    toolbar_state: Arc<ToolbarState>,
    selection_observer_state: Arc<SelectionObserverState>,
) -> Result<(), String> {
    let resolved = resolve_initial_shortcut(
        crate::launch_config::current().shortcut_override(),
        crate::launch_config::current().instance().is_some(),
        || load_configured_shortcut(app),
    )?;
    let Some(shortcut) = resolved else {
        state.set_status(ShortcutStatus {
            shortcut: String::new(),
            enabled: false,
            error: None,
        })?;
        return Ok(());
    };
    if let Err(error) = register_initial_shortcut(
        app,
        state,
        toolbar_state,
        selection_observer_state,
        &shortcut,
    ) {
        state.set_status(ShortcutStatus {
            shortcut,
            enabled: false,
            error: Some(error),
        })?;
    }
    Ok(())
}

fn resolve_initial_shortcut(
    launch_override: Option<&crate::launch_config::ShortcutOverride>,
    is_named_instance: bool,
    load_from_config: impl FnOnce() -> Result<Option<String>, String>,
) -> Result<Option<String>, String> {
    if let Some(override_value) = launch_override {
        return Ok(match override_value {
            crate::launch_config::ShortcutOverride::Disabled => None,
            crate::launch_config::ShortcutOverride::Combo(combo) => Some(combo.clone()),
        });
    }
    if let Some(configured) = load_from_config()? {
        return Ok(Some(configured));
    }
    if is_named_instance {
        // 具名隔离实例在未显式指定快捷键且无本地配置时，不自动抢占宿主机默认全局热键。
        return Ok(None);
    }
    Ok(Some(DEFAULT_SHORTCUT.to_string()))
}

fn register_initial_shortcut(
    app: &tauri::AppHandle,
    state: &QuickBarShortcutState,
    toolbar_state: Arc<ToolbarState>,
    selection_observer_state: Arc<SelectionObserverState>,
    shortcut: &str,
) -> Result<(), String> {
    let (next, normalized) = parse_shortcut(shortcut)?;
    app.global_shortcut()
        .on_shortcut(
            next,
            shortcut_handler(toolbar_state, selection_observer_state),
        )
        .map_err(|e| format!("注册 Quick Bar 快捷键失败: {e}"))?;
    if let Ok(mut current) = state.current.lock() {
        *current = Some(next);
    }
    state.set_status(ShortcutStatus {
        shortcut: normalized,
        enabled: true,
        error: None,
    })
}

fn set_shortcut(
    app: &tauri::AppHandle,
    state: &QuickBarShortcutState,
    toolbar_state: Arc<ToolbarState>,
    selection_observer_state: Arc<SelectionObserverState>,
    shortcut: &str,
) -> Result<ShortcutStatus, String> {
    let (next, normalized) = parse_shortcut(shortcut)?;
    let prev = state
        .current
        .lock()
        .map_err(|_| "Quick Bar 快捷键状态锁定失败".to_string())?
        .to_owned();

    if prev.map(|shortcut| shortcut.id()) == Some(next.id()) {
        save_shortcut(app, &normalized)?;
        let status = ShortcutStatus {
            shortcut: normalized,
            enabled: true,
            error: None,
        };
        state.set_status(status.clone())?;
        return Ok(status);
    }

    app.global_shortcut()
        .on_shortcut(
            next,
            shortcut_handler(toolbar_state, selection_observer_state),
        )
        .map_err(|e| format!("注册 Quick Bar 快捷键失败: {e}"))?;

    if let Err(error) = save_shortcut(app, &normalized) {
        let _ = app.global_shortcut().unregister(next);
        return Err(error);
    }

    if let Some(prev) = prev {
        let _ = app.global_shortcut().unregister(prev);
    }
    if let Ok(mut current) = state.current.lock() {
        *current = Some(next);
    }

    let status = ShortcutStatus {
        shortcut: normalized,
        enabled: true,
        error: None,
    };
    state.set_status(status.clone())?;
    Ok(status)
}

fn shortcut_handler(
    toolbar_state: Arc<ToolbarState>,
    selection_observer_state: Arc<SelectionObserverState>,
) -> impl Fn(&tauri::AppHandle, &Shortcut, tauri_plugin_global_shortcut::ShortcutEvent)
       + Send
       + Sync
       + 'static {
    move |app, _shortcut, event| {
        if event.state != ShortcutState::Pressed {
            return;
        }
        let app = app.clone();
        let toolbar_state = toolbar_state.clone();
        let selection_observer_state = selection_observer_state.clone();
        tauri::async_runtime::spawn(async move {
            let command = quick_bar_backend::handle_shortcut_pressed(selection_observer_state).await;
            match command {
                Ok(command) => {
                    if let Err(error) = crate::toolbar_window::apply_toolbar_command(&app, &toolbar_state, command) {
                        eprintln!("[quick-bar] {error}");
                    }
                }
                Err(error) => {
                    if let Err(hide_error) = crate::toolbar_window::hide_toolbar(&toolbar_state) {
                        eprintln!("[quick-bar] {hide_error}");
                    }
                    eprintln!("[quick-bar] {error}");
                }
            }
        });
    }
}

pub(crate) fn parse_shortcut(raw: &str) -> Result<(Shortcut, String), String> {
    let value = raw.trim();
    if value.is_empty() {
        return Err("快捷键不能为空".to_string());
    }
    if !contains_modifier(value) {
        return Err("快捷键至少需要包含 Ctrl、Alt、Shift 或 Super 中的一个".to_string());
    }
    let shortcut = Shortcut::from_str(value).map_err(|e| format!("快捷键格式不合法: {e}"))?;
    Ok((shortcut, shortcut.to_string()))
}

fn contains_modifier(value: &str) -> bool {
    value.split('+').any(|part| {
        matches!(
            part.trim().to_ascii_lowercase().as_str(),
            "ctrl" | "control" | "alt" | "shift" | "super" | "meta" | "cmd" | "command"
        )
    })
}

fn load_configured_shortcut(app: &tauri::AppHandle) -> Result<Option<String>, String> {
    let path = config_path(app)?;
    if !path.is_file() {
        return Ok(None);
    }
    let text = std::fs::read_to_string(&path).map_err(|e| format!("读取快捷键配置失败: {e}"))?;
    let config = serde_json::from_str::<ShortcutConfig>(&text)
        .map_err(|e| format!("解析快捷键配置失败: {e}"))?;
    Ok(config
        .shortcut
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty()))
}

fn save_shortcut(app: &tauri::AppHandle, shortcut: &str) -> Result<(), String> {
    let path = config_path(app)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建快捷键配置目录失败: {e}"))?;
    }
    let payload = serde_json::to_string_pretty(&ShortcutConfig {
        shortcut: Some(shortcut.to_string()),
    })
    .map_err(|e| format!("序列化快捷键配置失败: {e}"))?;
    std::fs::write(path, format!("{payload}\n")).map_err(|e| format!("保存快捷键配置失败: {e}"))
}

fn config_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(crate::data_dir::resolve_config_dir(app)?.join(CONFIG_FILE))
}

#[cfg(test)]
mod tests {
    use proptest::prelude::*;

    use super::{parse_shortcut, resolve_initial_shortcut, DEFAULT_SHORTCUT};
    use crate::launch_config::ShortcutOverride;

    fn key_part_strategy() -> impl Strategy<Value = &'static str> {
        prop::sample::select(vec![
            "A", "Q", "Z", "0", "1", "9", "F1", "F12", "F24", "Space", "Enter", "Tab", "Up", "-", "=",
        ])
    }

    fn modifier_strategy() -> impl Strategy<Value = &'static str> {
        prop::sample::select(vec!["control", "alt", "shift"])
    }

    #[test]
    fn parses_default_shortcut() {
        assert!(parse_shortcut("control+alt+Q").is_ok());
    }

    #[test]
    fn parses_recorder_style_shortcut() {
        assert!(parse_shortcut("control+shift+Space").is_ok());
    }

    #[test]
    fn rejects_shortcut_without_modifier() {
        assert!(parse_shortcut("Q").is_err());
    }

    #[test]
    fn resolves_initial_shortcut_with_isolation_and_overrides() {
        assert_eq!(
            resolve_initial_shortcut(None, false, || Ok(None)).unwrap(),
            Some(DEFAULT_SHORTCUT.to_string())
        );
        assert_eq!(
            resolve_initial_shortcut(None, true, || Ok(None)).unwrap(),
            None
        );
        assert_eq!(
            resolve_initial_shortcut(None, true, || Ok(Some("Control+Alt+Shift+F12".to_string())))
                .unwrap(),
            Some("Control+Alt+Shift+F12".to_string())
        );
        assert_eq!(
            resolve_initial_shortcut(
                Some(&ShortcutOverride::Disabled),
                false,
                || Ok(Some("Control+Alt+Shift+F12".to_string())),
            )
            .unwrap(),
            None
        );
        assert_eq!(
            resolve_initial_shortcut(
                Some(&ShortcutOverride::Combo("Control+Alt+Shift+F11".to_string())),
                true,
                || Ok(Some("Control+Alt+Shift+F12".to_string())),
            )
            .unwrap(),
            Some("Control+Alt+Shift+F11".to_string())
        );
    }

    proptest! {
        #![proptest_config(ProptestConfig { failure_persistence: None, ..ProptestConfig::default() })]

        #[test]
        fn shortcuts_without_modifiers_are_always_rejected(
            parts in prop::collection::vec(key_part_strategy(), 1..4),
        ) {
            let raw = parts.join("+");
            prop_assert!(
                parse_shortcut(&raw).is_err(),
                "无修饰键组合必须拒绝: {raw:?}"
            );
        }

        #[test]
        fn modifier_shortcuts_normalize_and_reparse(
            modifier in modifier_strategy(),
            key in key_part_strategy(),
        ) {
            let raw = format!("{modifier}+{key}");
            let parsed = parse_shortcut(&raw);
            prop_assert!(parsed.is_ok(), "合法组合必须接受: {raw:?}");
            let (shortcut, normalized) = parsed.unwrap();
            prop_assert!(!normalized.is_empty());
            let reparsed = parse_shortcut(&normalized);
            prop_assert!(reparsed.is_ok(), "归一化结果必须可再次解析: {normalized:?}");
            let (again, normalized_again) = reparsed.unwrap();
            prop_assert_eq!(shortcut.id(), again.id());
            prop_assert_eq!(normalized, normalized_again);
        }

        #[test]
        fn blank_or_modifier_free_text_is_rejected(raw in any::<String>()) {
            let value = raw.trim();
            let has_modifier = value.split('+').any(|part| {
                matches!(
                    part.trim().to_ascii_lowercase().as_str(),
                    "ctrl" | "control" | "alt" | "shift" | "super" | "meta" | "cmd" | "command"
                )
            });
            if value.is_empty() || !has_modifier {
                prop_assert!(parse_shortcut(&raw).is_err());
            }
        }
    }
}
