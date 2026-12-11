mod host_capability;
pub(crate) mod registry;
#[path = "selection_observer.rs"]
pub(crate) mod selection_observer;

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
    selection_capture::SelectionCapture,
    toolbar_display::{ToolbarDisplayMode, ToolbarDisplayModeState},
    toolbar_window::ToolbarState,
};

const DATA_SCHEMA_VERSION: u32 = 1;
const DATA_VERSION: u32 = 1;
const META_FILE: &str = "_meta.json";
const MIGRATIONS_FILE: &str = "_migrations.json";

struct InFlightCapabilityCall {
    generation: u64,
    cancel_tx: oneshot::Sender<()>,
}

pub(crate) struct CapabilityCall {
    pub(crate) generation: u64,
    pub(crate) cancel_rx: oneshot::Receiver<()>,
}

/// Serializes in-flight capability executions: every new execution bumps the
/// generation, cancels the previous execution and invalidates stale result writes.
pub(crate) struct CapabilityCallSlot {
    latest_generation: AtomicU64,
    in_flight: Mutex<Option<InFlightCapabilityCall>>,
}

impl Default for CapabilityCallSlot {
    fn default() -> Self {
        Self {
            latest_generation: AtomicU64::new(0),
            in_flight: Mutex::new(None),
        }
    }
}

impl CapabilityCallSlot {
    pub(crate) fn begin(&self) -> Result<CapabilityCall, String> {
        let (cancel_tx, cancel_rx) = oneshot::channel();
        let mut in_flight = self
            .in_flight
            .lock()
            .map_err(|_| "Quick Bar 在途能力调用状态锁定失败".to_string())?;
        // 代次递增与槽位替换必须在同一临界区内完成，保证 is_current 与
        // 真正留在槽位中的调用严格一致。
        let generation = self.latest_generation.fetch_add(1, Ordering::SeqCst) + 1;
        if let Some(previous) = in_flight.take() {
            let _ = previous.cancel_tx.send(());
        }
        *in_flight = Some(InFlightCapabilityCall {
            generation,
            cancel_tx,
        });
        Ok(CapabilityCall {
            generation,
            cancel_rx,
        })
    }

    pub(crate) fn finish(&self, generation: u64) -> Result<(), String> {
        let mut in_flight = self
            .in_flight
            .lock()
            .map_err(|_| "Quick Bar 在途能力调用状态锁定失败".to_string())?;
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
            .map_err(|_| "Quick Bar 在途能力调用状态锁定失败".to_string())?;
        match in_flight.take() {
            Some(call) => {
                // 取消后该代次立即过期，迟到的结果不得再刷新结果窗。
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

    #[cfg(test)]
    pub(crate) fn in_flight_generation(&self) -> Result<Option<u64>, String> {
        self.in_flight
            .lock()
            .map(|in_flight| in_flight.as_ref().map(|call| call.generation))
            .map_err(|_| "Quick Bar 在途能力调用状态锁定失败".to_string())
    }
}

pub(crate) struct QuickBarBackendState {
    registry_lock: Mutex<()>,
    capability_calls: Arc<CapabilityCallSlot>,
}

impl Default for QuickBarBackendState {
    fn default() -> Self {
        Self {
            registry_lock: Mutex::new(()),
            capability_calls: Arc::new(CapabilityCallSlot::default()),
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

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ToolbarButtonDirectResult {
    kind: &'static str,
    title: String,
    text: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ToolbarButtonLazySelectResult {
    kind: &'static str,
    title: String,
    button_id: String,
    app: Value,
    app_id: String,
    capability_id: String,
    config_fields: Value,
}

pub(crate) enum ToolbarButtonClickOutcome {
    DirectResult {
        title: String,
        text: String,
    },
    LazySelect {
        title: String,
        app: Value,
        app_id: String,
        capability_id: String,
        config_fields: Value,
    },
}

impl ToolbarButtonClickOutcome {
    fn into_value(self, button_id: &str) -> Result<Value, String> {
        match self {
            Self::DirectResult { title, text } => to_value(ToolbarButtonDirectResult {
                kind: "directResult",
                title,
                text,
            }),
            Self::LazySelect {
                title,
                app,
                app_id,
                capability_id,
                config_fields,
            } => to_value(ToolbarButtonLazySelectResult {
                kind: "lazySelect",
                title,
                button_id: button_id.to_string(),
                app,
                app_id,
                capability_id,
                config_fields,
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

#[derive(Deserialize)]
struct HostCapabilityInvokeEnvelope {
    text: String,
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
            "quickBar.registry.list" => to_value(self.with_registry_lock(|| registry::list(app))?),
            "quickBar.registry.add" => {
                let button = self.with_registry_lock(|| registry::add(app, params))?;
                refresh_toolbar_buttons(app)?;
                to_value(button)
            }
            "quickBar.registry.remove" => {
                self.with_registry_lock(|| registry::remove(app, params))?;
                refresh_toolbar_buttons(app)?;
                Ok(json!({ "ok": true }))
            }
            "quickBar.registry.update" => {
                let button = self.with_registry_lock(|| registry::update(app, params))?;
                refresh_toolbar_buttons(app)?;
                to_value(button)
            }
            "quickBar.capability.list" => host_capability::list(params).await,
            "quickBar.capability.invoke" => self.invoke_capability(params).await,
            "quickBar.capability.options" => host_capability::query_options(params).await,
            "quickBar.toolbar.buttonClick" => {
                let input: ToolbarButtonClickParams = decode_params(params)?;
                let outcome = self
                    .handle_toolbar_button_click(app, &input.button_id, &input.selected_text)
                    .await?;
                outcome.into_value(input.button_id.trim())
            }
            other => Err(format!("未知 Quick Bar 后台方法: {other}")),
        }
    }

    pub(crate) fn capability_calls(&self) -> Arc<CapabilityCallSlot> {
        Arc::clone(&self.capability_calls)
    }

    pub(crate) fn cancel_in_flight_capability(&self) -> Result<bool, String> {
        self.capability_calls.cancel_in_flight()
    }

    pub(crate) fn capability_call_is_current(&self, generation: u64) -> bool {
        self.capability_calls.is_current(generation)
    }

    async fn invoke_capability(&self, params: Value) -> Result<Value, String> {
        let call = self.capability_calls.begin()?;
        let result = host_capability::invoke_cancellable(params, call.cancel_rx).await;
        self.capability_calls.finish(call.generation)?;
        result
    }

    fn with_registry_lock<T>(&self, run: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
        let _guard = self
            .registry_lock
            .lock()
            .map_err(|_| "Quick Bar 后台按钮数据锁定失败".to_string())?;
        run()
    }

    pub(crate) fn begin_capability_call(&self) -> Result<CapabilityCall, String> {
        self.capability_calls.begin()
    }

    pub(crate) fn finish_capability_call(&self, generation: u64) -> Result<(), String> {
        self.capability_calls.finish(generation)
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
        let button = self.with_registry_lock(|| registry::find_enabled(app, button_id))?;
        match button.mode {
            registry::RegistryButtonMode::LazySelect => {
                drop(cancel_rx);
                let config_fields = button.config_fields.clone();
                if !config_fields
                    .as_array()
                    .is_some_and(|fields| !fields.is_empty())
                {
                    return Err("临时选择按钮缺少配置项".to_string());
                }
                Ok(ToolbarButtonClickOutcome::LazySelect {
                    title: button.title,
                    app: button.app,
                    app_id: button.app_id,
                    capability_id: button.capability_id,
                    config_fields,
                })
            }
            registry::RegistryButtonMode::Direct => {
                let response =
                    host_capability::invoke_for_button(&button, selected_text, cancel_rx).await?;
                Ok(ToolbarButtonClickOutcome::DirectResult {
                    title: button.title,
                    text: extract_response_text(response)?,
                })
            }
        }
    }

    pub(crate) async fn handle_toolbar_button_click(
        &self,
        app: &tauri::AppHandle,
        button_id: &str,
        selected_text: &str,
    ) -> Result<ToolbarButtonClickOutcome, String> {
        let CapabilityCall {
            generation,
            cancel_rx,
        } = self.capability_calls.begin()?;
        let outcome = self
            .execute_toolbar_button_click(app, button_id, selected_text, cancel_rx)
            .await;
        self.capability_calls.finish(generation)?;
        outcome
    }
}

fn refresh_toolbar_buttons(app: &tauri::AppHandle) -> Result<(), String> {
    let state = app.state::<Arc<ToolbarState>>();
    crate::toolbar_window::refresh_cached_buttons(app, state.inner())
}

pub(crate) fn ensure_ready(app: &tauri::AppHandle) -> Result<(), String> {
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

fn extract_response_text(value: Value) -> Result<String, String> {
    let envelope: HostCapabilityInvokeEnvelope = serde_json::from_value(value)
        .map_err(|e| format!("宿主能力响应协议错误，必须包含宿主整理后的 text 文本: {e}"))?;
    let text = envelope.text.trim().to_string();
    if text.is_empty() {
        return Err("宿主能力响应协议错误，宿主整理后的 text 文本为空".to_string());
    }
    Ok(text)
}

fn is_modifier_key(vk_code: i32) -> bool {
    matches!(vk_code, 0x10 | 0x11 | 0x12 | 0x5B | 0x5C)
}

fn to_value(value: impl Serialize) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|e| format!("序列化 Quick Bar 后台响应失败: {e}"))
}

fn write_json(path: &std::path::Path, value: &impl Serialize) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建 Quick Bar 数据目录失败: {e}"))?;
    }
    let payload = serde_json::to_string_pretty(value)
        .map_err(|e| format!("序列化 Quick Bar 数据失败: {e}"))?;
    let temp_path = path.with_extension("tmp");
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
    fn extracts_host_normalized_text() {
        let text = extract_response_text(json!({ "text": " hello " })).unwrap();
        assert_eq!(text, "hello");
    }

    #[test]
    fn rejects_empty_response_text() {
        let error = extract_response_text(json!({ "text": " " })).unwrap_err();
        assert!(error.contains("text 文本为空"));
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
    fn modifier_key_keeps_toolbar_open() {
        let facts = ToolbarRuntimeFacts {
            has_active_context: true,
            pointer_inside_toolbar: false,
        };
        let command = handle_toolbar_external_action(
            facts,
            ToolbarExternalAction::KeyDown {
                vk_code: 0x11,
                sys: false,
            },
        );
        assert!(matches!(command, ToolbarRuntimeCommand::None));
    }

    #[test]
    fn newer_capability_call_cancels_previous_generation() {
        let slot = CapabilityCallSlot::default();
        let first = slot.begin().expect("启动代次 1 失败");
        assert!(slot.is_current(first.generation));
        let mut first_cancel = first.cancel_rx;
        let second = slot.begin().expect("启动代次 2 失败");
        assert!(
            first_cancel.try_recv().is_ok(),
            "代次 2 开始必须立即触发代次 1 的取消通道"
        );
        assert!(
            !slot.is_current(first.generation),
            "被覆盖的代次 1 不得再刷新结果窗"
        );
        assert!(
            slot.is_current(second.generation),
            "代次 2 必须是当前有效代次"
        );
        slot.finish(second.generation).expect("清理代次 2 失败");
        assert!(
            slot.is_current(second.generation),
            "调用完成不得使其代次失效"
        );
    }

    #[test]
    fn concurrent_begin_keeps_single_consistent_current_generation() {
        const WORKERS: usize = 16;
        let slot = Arc::new(CapabilityCallSlot::default());
        let barrier = Arc::new(std::sync::Barrier::new(WORKERS + 1));
        let results = Arc::new(Mutex::new(Vec::new()));

        std::thread::scope(|scope| {
            for _ in 0..WORKERS {
                let slot = Arc::clone(&slot);
                let barrier = Arc::clone(&barrier);
                let results = Arc::clone(&results);
                scope.spawn(move || {
                    let call = slot.begin().expect("并发启动能力调用失败");
                    results
                        .lock()
                        .expect("锁定并发结果失败")
                        .push((call.generation, call.cancel_rx));
                    barrier.wait();
                });
            }
            barrier.wait();
        });

        let calls = std::mem::take(&mut *results.lock().expect("锁定并发结果失败"));
        assert_eq!(calls.len(), WORKERS);
        let in_flight_generation = slot
            .in_flight_generation()
            .expect("读取在途代次失败")
            .expect("并发结束后槽位必须保留唯一在途代次");
        let current_generations: Vec<u64> = calls
            .iter()
            .map(|(generation, _)| *generation)
            .filter(|generation| slot.is_current(*generation))
            .collect();
        assert_eq!(
            current_generations,
            vec![in_flight_generation],
            "is_current 判定必须与槽位中的唯一有效代次严格一致"
        );

        let mut survivor = None;
        for (generation, mut cancel_rx) in calls {
            match cancel_rx.try_recv() {
                Ok(()) => assert_ne!(
                    generation, in_flight_generation,
                    "最后留在槽位的代次不得收到取消信号"
                ),
                Err(oneshot::error::TryRecvError::Empty) => {
                    assert_eq!(
                        generation, in_flight_generation,
                        "未收到取消信号的代次必须就是槽位中的有效代次"
                    );
                    assert!(
                        survivor.replace(generation).is_none(),
                        "并发调用结束后只能有一个代次未收到取消信号"
                    );
                }
                Err(oneshot::error::TryRecvError::Closed) => {
                    panic!("取消通道不得意外关闭");
                }
            }
        }
        assert_eq!(survivor, Some(in_flight_generation));
    }

    #[test]
    fn cancel_in_flight_capability_signals_current_call_once() {
        let state = QuickBarBackendState::default();
        let call = state.capability_calls().begin().expect("启动能力调用失败");
        let generation = call.generation;
        let mut cancel_rx = call.cancel_rx;
        assert!(state.capability_call_is_current(generation));
        assert!(
            state
                .cancel_in_flight_capability()
                .expect("取消在途能力调用失败"),
            "存在在途调用时应报告已取消"
        );
        assert!(
            cancel_rx.try_recv().is_ok(),
            "关闭结果窗必须立即触达在途调用"
        );
        assert!(
            !state.capability_call_is_current(generation),
            "关闭结果窗取消后该代次必须过期，迟到的结果不得回写"
        );
        assert!(
            !state.cancel_in_flight_capability().expect("重复取消应安全"),
            "没有在途调用时取消必须是幂等空操作"
        );
    }

    #[test]
    fn lazy_select_outcome_preserves_wire_shape() {
        let value = ToolbarButtonClickOutcome::LazySelect {
            title: "翻译".to_string(),
            app: json!({ "id": "app" }),
            app_id: "app".to_string(),
            capability_id: "translate".to_string(),
            config_fields: json!([{ "id": "language" }]),
        }
        .into_value("btn-1")
        .unwrap();
        assert_eq!(value["kind"], "lazySelect");
        assert_eq!(value["title"], "翻译");
        assert_eq!(value["buttonId"], "btn-1");
        assert_eq!(value["appId"], "app");
        assert_eq!(value["capabilityId"], "translate");
        assert_eq!(value["configFields"][0]["id"], "language");
    }
}
