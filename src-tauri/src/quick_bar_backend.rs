pub(crate) mod action_buttons;
#[path = "selection_observer.rs"]
pub(crate) mod selection_observer;
pub(crate) mod service_client;

use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc, Mutex,
};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::Manager;
use time::{format_description::well_known::Rfc3339, OffsetDateTime};
use tokio::sync::oneshot;

use crate::{
    data_dir,
    quick_bar_backend::service_client::ServiceConnectionCache,
    selection_capture::SelectionCapture,
    toolbar_display::{ToolbarDisplayMode, ToolbarDisplayModeState},
    toolbar_window::ToolbarState,
};

const DATA_SCHEMA_VERSION: u32 = 1;
const DATA_VERSION: u32 = 1;
const META_FILE: &str = "_meta.json";
const MIGRATIONS_FILE: &str = "_migrations.json";
static ENSURE_READY_LOCK: Mutex<()> = Mutex::new(());
static WRITE_JSON_SEQ: AtomicU64 = AtomicU64::new(0);

struct InFlightActionCall {
    generation: u64,
    cancel_tx: oneshot::Sender<()>,
}

pub(crate) struct ActionCall {
    pub(crate) generation: u64,
    pub(crate) cancel_rx: oneshot::Receiver<()>,
}

/// Serializes in-flight action executions: every new execution bumps the
/// generation, cancels the previous execution and invalidates stale result writes.
pub(crate) struct ActionCallSlot {
    latest_generation: AtomicU64,
    in_flight: Mutex<Option<InFlightActionCall>>,
}

impl Default for ActionCallSlot {
    fn default() -> Self {
        Self {
            latest_generation: AtomicU64::new(0),
            in_flight: Mutex::new(None),
        }
    }
}

impl ActionCallSlot {
    pub(crate) fn begin(&self) -> Result<ActionCall, String> {
        let (cancel_tx, cancel_rx) = oneshot::channel();
        let mut in_flight = self
            .in_flight
            .lock()
            .map_err(|_| "Quick Bar 在途动作调用状态锁定失败".to_string())?;
        let generation = self.latest_generation.fetch_add(1, Ordering::SeqCst) + 1;
        if let Some(previous) = in_flight.take() {
            let _ = previous.cancel_tx.send(());
        }
        *in_flight = Some(InFlightActionCall {
            generation,
            cancel_tx,
        });
        Ok(ActionCall {
            generation,
            cancel_rx,
        })
    }

    pub(crate) fn finish(&self, generation: u64) -> Result<(), String> {
        let mut in_flight = self
            .in_flight
            .lock()
            .map_err(|_| "Quick Bar 在途动作调用状态锁定失败".to_string())?;
        if in_flight
            .as_ref()
            .is_some_and(|call| call.generation == generation)
        {
            *in_flight = None;
        }
        Ok(())
    }

    pub(crate) fn cancel_in_flight(&self) -> Result<bool, String> {
        let mut in_flight = self
            .in_flight
            .lock()
            .map_err(|_| "Quick Bar 在途动作调用状态锁定失败".to_string())?;
        match in_flight.take() {
            Some(call) => {
                self.latest_generation.fetch_add(1, Ordering::SeqCst);
                let _ = call.cancel_tx.send(());
                Ok(true)
            }
            None => Ok(false),
        }
    }

    pub(crate) fn is_current(&self, generation: u64) -> bool {
        self.latest_generation.load(Ordering::SeqCst) == generation
    }
}

pub(crate) struct QuickBarBackendState {
    buttons_lock: Mutex<()>,
    action_calls: Arc<ActionCallSlot>,
    service_cache: Arc<ServiceConnectionCache>,
}

impl Default for QuickBarBackendState {
    fn default() -> Self {
        Self {
            buttons_lock: Mutex::new(()),
            action_calls: Arc::new(ActionCallSlot::default()),
            service_cache: Arc::new(ServiceConnectionCache::default()),
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BackendHealth {
    ok: bool,
    data_dir: String,
    time: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MetaDoc {
    schema_version: u32,
    data_version: u32,
    updated_at: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MigrationsLedger {
    schema_version: u32,
    data_version: u32,
    applied: Vec<MigrationEntry>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MigrationEntry {
    id: String,
    from_version: u32,
    to_version: u32,
    description: String,
    applied_at: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ToolbarButtonClickParams {
    button_id: String,
    selected_text: String,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PromptRequestContext {
    pub(crate) title: String,
    pub(crate) button_id: String,
    pub(crate) selected_text: String,
    pub(crate) app_id: String,
    pub(crate) app_name: String,
    pub(crate) protocol: String,
    pub(crate) version: String,
    pub(crate) action_id: String,
    pub(crate) selection_param: String,
    pub(crate) fixed_arguments: Value,
    pub(crate) prompt_parameters: Vec<Value>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ToolbarButtonDirectResult {
    kind: &'static str,
    title: String,
    text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    data: Option<Value>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ToolbarButtonPromptResult {
    kind: &'static str,
    #[serde(flatten)]
    prompt: PromptRequestContext,
}

pub(crate) enum ToolbarButtonClickOutcome {
    DirectResult {
        title: String,
        text: String,
        data: Option<Value>,
    },
    PromptRequired(PromptRequestContext),
}

impl ToolbarButtonClickOutcome {
    fn into_value(self) -> Result<Value, String> {
        match self {
            Self::DirectResult { title, text, data } => to_value(ToolbarButtonDirectResult {
                kind: "directResult",
                title,
                text,
                data,
            }),
            Self::PromptRequired(prompt) => to_value(ToolbarButtonPromptResult {
                kind: "promptRequired",
                prompt,
            }),
        }
    }
}

pub(crate) enum ToolbarRuntimeCommand {
    None,
    Show(SelectionCapture),
    Hide,
}

pub(crate) enum ToolbarExternalAction {
    MouseDown { x: i32, y: i32 },
    MouseWheel,
    KeyDown { vk_code: i32, sys: bool },
}

pub(crate) struct ToolbarRuntimeFacts {
    pub(crate) has_active_context: bool,
    pub(crate) pointer_inside_toolbar: bool,
}

impl QuickBarBackendState {
    pub(crate) async fn dispatch(
        &self,
        app: &tauri::AppHandle,
        method: &str,
        params: Value,
    ) -> Result<Value, String> {
        ensure_ready(app)?;
        match method {
            "quickBar.health" => to_value(health(app)?),
            "quickBar.buttons.list" => {
                to_value(self.with_buttons_lock(|| action_buttons::list(app))?)
            }
            "quickBar.buttons.add" => {
                let button = self.with_buttons_lock(|| action_buttons::add(app, params))?;
                refresh_toolbar_buttons(app)?;
                to_value(button)
            }
            "quickBar.buttons.remove" => {
                self.with_buttons_lock(|| action_buttons::remove(app, params))?;
                refresh_toolbar_buttons(app)?;
                Ok(json!({ "ok": true }))
            }
            "quickBar.buttons.update" => {
                let button = self.with_buttons_lock(|| action_buttons::update(app, params))?;
                refresh_toolbar_buttons(app)?;
                to_value(button)
            }
            "quickBar.services.discover" => service_client::discover(params).await,
            "quickBar.services.listActions" => {
                service_client::list_actions(&self.service_cache, params).await
            }
            "quickBar.services.queryOptions" => {
                service_client::query_options(&self.service_cache, params).await
            }
            "quickBar.services.execute" => self.execute_service_action(params).await,
            "quickBar.toolbar.buttonClick" => {
                let input: ToolbarButtonClickParams = decode_params(params)?;
                let outcome = self
                    .handle_toolbar_button_click(app, &input.button_id, &input.selected_text)
                    .await?;
                outcome.into_value()
            }
            other => Err(format!("未知 Quick Bar 后台方法: {other}")),
        }
    }

    pub(crate) fn action_calls(&self) -> Arc<ActionCallSlot> {
        Arc::clone(&self.action_calls)
    }

    pub(crate) fn cancel_in_flight_action(&self) -> Result<bool, String> {
        self.action_calls.cancel_in_flight()
    }

    pub(crate) fn action_call_is_current(&self, generation: u64) -> bool {
        self.action_calls.is_current(generation)
    }

    async fn execute_service_action(&self, params: Value) -> Result<Value, String> {
        let call = self.action_calls.begin()?;
        let result =
            service_client::execute_cancellable(&self.service_cache, params, call.cancel_rx).await;
        self.action_calls.finish(call.generation)?;
        result
    }

    fn with_buttons_lock<T>(&self, run: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
        let _guard = self
            .buttons_lock
            .lock()
            .map_err(|_| "Quick Bar 后台按钮数据锁定失败".to_string())?;
        run()
    }

    pub(crate) fn begin_action_call(&self) -> Result<ActionCall, String> {
        self.action_calls.begin()
    }

    pub(crate) fn finish_action_call(&self, generation: u64) -> Result<(), String> {
        self.action_calls.finish(generation)
    }

    pub(crate) async fn execute_toolbar_button_click(
        &self,
        app: &tauri::AppHandle,
        button_id: &str,
        selected_text: &str,
        cancel_rx: oneshot::Receiver<()>,
    ) -> Result<ToolbarButtonClickOutcome, String> {
        let button_id = button_id.trim();
        let selected_text = selected_text.trim();
        if button_id.is_empty() {
            return Err("Quick Bar 按钮编号不能为空".to_string());
        }
        if selected_text.is_empty() {
            return Err("当前没有可用的划词内容".to_string());
        }
        let button = self.with_buttons_lock(|| action_buttons::find_enabled(app, button_id))?;
        if !button.prompt_parameters.is_empty() {
            drop(cancel_rx);
            return Ok(ToolbarButtonClickOutcome::PromptRequired(
                PromptRequestContext {
                    title: button.title,
                    button_id: button.id,
                    selected_text: selected_text.to_string(),
                    app_id: button.app_id,
                    app_name: button.app_name,
                    protocol: button.protocol,
                    version: button.version,
                    action_id: button.action_id,
                    selection_param: button.selection_param,
                    fixed_arguments: button.fixed_arguments,
                    prompt_parameters: button.prompt_parameters,
                },
            ));
        }

        let outcome = service_client::execute_for_button(
            &self.service_cache,
            &button,
            selected_text,
            cancel_rx,
        )
        .await?;
        let display_text = format_outcome_display_text(outcome.text.as_deref(), outcome.data.as_ref());
        Ok(ToolbarButtonClickOutcome::DirectResult {
            title: button.title,
            text: display_text,
            data: outcome.data,
        })
    }

    pub(crate) async fn handle_toolbar_button_click(
        &self,
        app: &tauri::AppHandle,
        button_id: &str,
        selected_text: &str,
    ) -> Result<ToolbarButtonClickOutcome, String> {
        let ActionCall {
            generation,
            cancel_rx,
        } = self.action_calls.begin()?;
        let outcome = self
            .execute_toolbar_button_click(app, button_id, selected_text, cancel_rx)
            .await;
        self.action_calls.finish(generation)?;
        outcome
    }
}

pub(crate) fn format_outcome_display_text(text: Option<&str>, data: Option<&Value>) -> String {
    if let Some(trimmed) = text.map(str::trim).filter(|value| !value.is_empty()) {
        return trimmed.to_string();
    }
    if let Some(data) = data.filter(|value| !value.is_null()) {
        if let Ok(pretty) = serde_json::to_string_pretty(data) {
            return pretty;
        }
    }
    "执行完成".to_string()
}

fn refresh_toolbar_buttons(app: &tauri::AppHandle) -> Result<(), String> {
    let state = app.state::<Arc<ToolbarState>>();
    crate::toolbar_window::refresh_cached_buttons(app, state.inner())
}

pub(crate) fn ensure_ready(app: &tauri::AppHandle) -> Result<(), String> {
    let _guard = ENSURE_READY_LOCK
        .lock()
        .map_err(|_| "Quick Bar 数据目录初始化锁定失败".to_string())?;
    let data_dir = data_dir::resolve_data_dir(app)?;
    data_dir::ensure_writable_dir(&data_dir)?;
    let ledger_path = data_dir.join(MIGRATIONS_FILE);
    let ledger = if ledger_path.is_file() {
        let text = std::fs::read_to_string(&ledger_path)
            .map_err(|e| format!("读取 Quick Bar 迁移记录失败: {e}"))?;
        serde_json::from_str::<MigrationsLedger>(&text)
            .map_err(|e| format!("解析 Quick Bar 迁移记录失败: {e}"))?
    } else {
        MigrationsLedger {
            schema_version: DATA_SCHEMA_VERSION,
            data_version: DATA_VERSION,
            applied: Vec::new(),
        }
    };
    if ledger.data_version > DATA_VERSION {
        return Err(format!(
            "Quick Bar 数据版本 {} 高于当前支持版本 {}",
            ledger.data_version, DATA_VERSION
        ));
    }
    let normalized = MigrationsLedger {
        schema_version: DATA_SCHEMA_VERSION,
        data_version: DATA_VERSION,
        applied: ledger.applied,
    };
    write_json(&ledger_path, &normalized)?;
    write_json(
        &data_dir.join(META_FILE),
        &MetaDoc {
            schema_version: DATA_SCHEMA_VERSION,
            data_version: DATA_VERSION,
            updated_at: now_text()?,
        },
    )
}

pub(crate) fn handle_observed_selection(
    display_mode_state: &ToolbarDisplayModeState,
    observer_state: Arc<selection_observer::SelectionObserverState>,
    capture: SelectionCapture,
) -> Result<ToolbarRuntimeCommand, String> {
    observer_state.remember_observed_selection(capture.clone())?;
    if display_mode_state.mode() == ToolbarDisplayMode::Automatic {
        return Ok(ToolbarRuntimeCommand::Show(capture));
    }
    Ok(ToolbarRuntimeCommand::None)
}

pub(crate) async fn handle_shortcut_pressed(
    observer_state: Arc<selection_observer::SelectionObserverState>,
) -> Result<ToolbarRuntimeCommand, String> {
    match observer_state.current_capture().await? {
        Some(capture) => Ok(ToolbarRuntimeCommand::Show(capture)),
        None => Ok(ToolbarRuntimeCommand::Hide),
    }
}

pub(crate) fn handle_toolbar_external_action(
    facts: ToolbarRuntimeFacts,
    action: ToolbarExternalAction,
) -> ToolbarRuntimeCommand {
    if !facts.has_active_context {
        return ToolbarRuntimeCommand::None;
    }

    match action {
        ToolbarExternalAction::MouseDown { .. } if facts.pointer_inside_toolbar => {
            ToolbarRuntimeCommand::None
        }
        ToolbarExternalAction::KeyDown { vk_code, sys } if sys || is_modifier_key(vk_code) => {
            ToolbarRuntimeCommand::None
        }
        ToolbarExternalAction::MouseWheel
        | ToolbarExternalAction::MouseDown { .. }
        | ToolbarExternalAction::KeyDown { .. } => ToolbarRuntimeCommand::Hide,
    }
}

fn health(app: &tauri::AppHandle) -> Result<BackendHealth, String> {
    let data_dir = data_dir::resolve_data_dir(app)?;
    Ok(BackendHealth {
        ok: true,
        data_dir: data_dir.display().to_string(),
        time: now_text()?,
    })
}

fn is_modifier_key(vk_code: i32) -> bool {
    matches!(vk_code, 0x10 | 0x11 | 0x12 | 0x5B | 0x5C)
}

fn to_value(value: impl Serialize) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|e| format!("序列化 Quick Bar 后台响应失败: {e}"))
}

fn write_json(path: &std::path::Path, value: &impl Serialize) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("创建 Quick Bar 数据目录失败: {e}"))?;
    }
    let payload = serde_json::to_string_pretty(value)
        .map_err(|e| format!("序列化 Quick Bar 数据失败: {e}"))?;
    let seq = WRITE_JSON_SEQ.fetch_add(1, Ordering::Relaxed);
    let temp_path = path.with_extension(format!("tmp-{}-{seq}", std::process::id()));
    std::fs::write(&temp_path, format!("{payload}\n"))
        .map_err(|e| format!("写入 Quick Bar 数据失败: {e}"))?;
    std::fs::rename(&temp_path, path).map_err(|e| format!("保存 Quick Bar 数据失败: {e}"))
}

pub(super) fn now_text() -> Result<String, String> {
    OffsetDateTime::now_utc()
        .format(&Rfc3339)
        .map_err(|e| format!("生成 Quick Bar 时间失败: {e}"))
}

pub(super) fn decode_params<T: for<'de> Deserialize<'de>>(params: Value) -> Result<T, String> {
    serde_json::from_value(params).map_err(|e| format!("解析 Quick Bar 后台请求失败: {e}"))
}

pub(super) fn write_backend_json(
    path: &std::path::Path,
    value: &impl Serialize,
) -> Result<(), String> {
    write_json(path, value)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn outcome_display_text_allows_text_or_data_or_empty_success() {
        assert_eq!(format_outcome_display_text(Some(" hello "), None), "hello");
        let data = json!({ "saved": true });
        assert!(format_outcome_display_text(None, Some(&data)).contains("\"saved\": true"));
        assert_eq!(format_outcome_display_text(Some("   "), None), "执行完成");
        assert_eq!(format_outcome_display_text(None, None), "执行完成");
    }

    #[test]
    fn escape_key_hides_toolbar_when_context_active() {
        let facts = ToolbarRuntimeFacts {
            has_active_context: true,
            pointer_inside_toolbar: false,
        };
        let command = handle_toolbar_external_action(
            facts,
            ToolbarExternalAction::KeyDown {
                vk_code: 0x1B,
                sys: false,
            },
        );
        assert!(matches!(command, ToolbarRuntimeCommand::Hide));
    }

    #[test]
    fn newer_action_call_cancels_previous_generation() {
        let slot = ActionCallSlot::default();
        let first = slot.begin().expect("begin 1");
        assert!(slot.is_current(first.generation));
        let mut first_cancel = first.cancel_rx;
        let second = slot.begin().expect("begin 2");
        assert!(first_cancel.try_recv().is_ok());
        assert!(!slot.is_current(first.generation));
        assert!(slot.is_current(second.generation));
        slot.finish(second.generation).expect("finish 2");
        assert!(slot.is_current(second.generation));
    }

    #[test]
    fn cancel_in_flight_action_signals_current_call_once() {
        let state = QuickBarBackendState::default();
        let call = state.action_calls().begin().expect("begin");
        let generation = call.generation;
        let mut cancel_rx = call.cancel_rx;
        assert!(state.action_call_is_current(generation));
        assert!(state.cancel_in_flight_action().expect("cancel"));
        assert!(cancel_rx.try_recv().is_ok());
        assert!(!state.action_call_is_current(generation));
        assert!(!state.cancel_in_flight_action().expect("idempotent cancel"));
    }

    #[test]
    fn prompt_required_outcome_preserves_wire_shape() {
        let value = ToolbarButtonClickOutcome::PromptRequired(PromptRequestContext {
            title: "保存条目".to_string(),
            button_id: "btn-1".to_string(),
            selected_text: "hello".to_string(),
            app_id: "demo-app".to_string(),
            app_name: "演示应用".to_string(),
            protocol: "text-selection.actions".to_string(),
            version: "1.0.0".to_string(),
            action_id: "save".to_string(),
            selection_param: "content".to_string(),
            fixed_arguments: json!({ "bucket": 1 }),
            prompt_parameters: vec![json!({ "name": "tag", "label": "标签", "type": "string", "required": true })],
        })
        .into_value()
        .unwrap();
        assert_eq!(value["kind"], "promptRequired");
        assert_eq!(value["buttonId"], "btn-1");
        assert_eq!(value["protocol"], "text-selection.actions");
        assert_eq!(value["version"], "1.0.0");
        assert_eq!(value["selectionParam"], "content");
        assert_eq!(value["fixedArguments"]["bucket"], 1);
        assert_eq!(value["promptParameters"][0]["name"], "tag");
    }
}
