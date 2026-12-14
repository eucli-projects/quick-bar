use std::{
    sync::{Arc, Mutex, Weak},
    time::{Duration, Instant},
};

use native_toolbar::{
    IconBitmap, IconRasterizer, NativeToolbarController, ToolbarButtonItem, ToolbarShowRequest,
    ToolbarUiEvent,
};
use serde::{Deserialize, Serialize};
use tauri::{
    Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindow, WindowEvent,
};
use tokio::sync::Notify;

use crate::{
    quick_bar_backend::{
        ActionCall, ActionCallSlot, PromptRequestContext, QuickBarBackendState,
        ToolbarButtonClickOutcome, ToolbarExternalAction, ToolbarRuntimeCommand,
        ToolbarRuntimeFacts,
    },
    result_window_preferences::{
        self, ResultWindowCloseMode, ResultWindowDisplayMode, ResultWindowPreferencesState,
        DEFAULT_RESULT_HEIGHT, DEFAULT_RESULT_WIDTH, MIN_RESULT_HEIGHT, MIN_RESULT_WIDTH,
    },
    selection_capture::SelectionCapture,
};

const RESULT_LABEL: &str = "quick-bar-result";
const RESULT_EVENT: &str = "quick-bar-result";
const RESULT_VISIBILITY_EVENT: &str = "quick-bar-result-visibility";
const RESULT_READY_TIMEOUT_MS: u64 = 2000;
const RESULT_INTERNAL_DRAG_HIDE_GRACE_MS: u64 = 1200;
const HIDDEN_WINDOW_POSITION: i32 = -100000;
const POPUP_MARGIN: i32 = 10;

/// Adapts the embedded Lucide rasterizer to the native toolbar renderer.
struct LucideAdapter(lucide_icons::LucideIconRasterizer);

impl IconRasterizer for LucideAdapter {
    fn rasterize(
        &self,
        icon_id: &str,
        seed: &str,
        size_px: u32,
        color_rgba: [u8; 4],
    ) -> Option<IconBitmap> {
        self.0
            .rasterize(
                icon_id,
                seed,
                size_px,
                lucide_icons::DEFAULT_ICON_STROKE_WIDTH,
                color_rgba,
            )
            .map(|icon| IconBitmap {
                width: icon.width,
                height: icon.height,
                premultiplied_rgba: icon.premultiplied_rgba,
            })
    }
}

#[derive(Clone)]
struct ToolbarContext {
    selected_text: String,
    anchor_x: i32,
    anchor_y: i32,
}

/// 一次原生浮动条按钮点击的完整输入。
struct ToolbarButtonClick {
    button_id: String,
    selected_text: String,
    anchor_x: i32,
    anchor_y: i32,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ResultPayload {
    title: String,
    status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    data: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    error_text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    selected_text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    app_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    app_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    protocol: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    action_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    selection_param: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    fixed_arguments: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    prompt_parameters: Option<Vec<serde_json::Value>>,
}

impl ResultPayload {
    fn new(title: String, status: &str) -> Self {
        Self {
            title,
            status: status.to_string(),
            text: None,
            data: None,
            error_text: None,
            selected_text: None,
            app_id: None,
            app_name: None,
            protocol: None,
            version: None,
            action_id: None,
            selection_param: None,
            fixed_arguments: None,
            prompt_parameters: None,
        }
    }

    fn done(title: String, text: String, data: Option<serde_json::Value>) -> Self {
        Self {
            text: Some(text),
            data,
            ..Self::new(title, "done")
        }
    }

    fn error(title: String, error_text: String) -> Self {
        Self {
            error_text: Some(error_text),
            ..Self::new(title, "error")
        }
    }

    fn selecting(prompt: PromptRequestContext) -> Self {
        Self {
            selected_text: Some(prompt.selected_text),
            app_id: Some(prompt.app_id),
            app_name: Some(prompt.app_name),
            protocol: Some(prompt.protocol),
            version: Some(prompt.version),
            action_id: Some(prompt.action_id),
            selection_param: Some(prompt.selection_param),
            fixed_arguments: Some(prompt.fixed_arguments),
            prompt_parameters: Some(prompt.prompt_parameters),
            ..Self::new(prompt.title, "selecting")
        }
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ResultVisibilityPayload {
    visible: bool,
}

pub(crate) struct ToolbarState {
    active_context: Mutex<Option<ToolbarContext>>,
    latest_result: Mutex<Option<ResultPayload>>,
    result_internal_drag_until: Mutex<Option<Instant>>,
    result_ready: Mutex<bool>,
    result_ready_notify: Notify,
    cached_buttons: Mutex<Option<Vec<ToolbarButtonItem>>>,
    native_toolbar: Mutex<Option<Arc<NativeToolbarController>>>,
    action_calls: Mutex<Option<Arc<ActionCallSlot>>>,
}

impl Default for ToolbarState {
    fn default() -> Self {
        Self {
            active_context: Mutex::new(None),
            latest_result: Mutex::new(None),
            result_internal_drag_until: Mutex::new(None),
            result_ready: Mutex::new(false),
            result_ready_notify: Notify::new(),
            cached_buttons: Mutex::new(None),
            native_toolbar: Mutex::new(None),
            action_calls: Mutex::new(None),
        }
    }
}

impl ToolbarState {
    fn set_active_context(&self, context: ToolbarContext) -> Result<(), String> {
        let mut active = self
            .active_context
            .lock()
            .map_err(|_| "Quick Bar 浮动条上下文锁定失败".to_string())?;
        *active = Some(context);
        Ok(())
    }

    fn clear_active_context(&self) -> Result<(), String> {
        let mut active = self
            .active_context
            .lock()
            .map_err(|_| "Quick Bar 浮动条上下文锁定失败".to_string())?;
        *active = None;
        Ok(())
    }

    fn active_context(&self) -> Result<Option<ToolbarContext>, String> {
        self.active_context
            .lock()
            .map(|value| value.clone())
            .map_err(|_| "Quick Bar 浮动条上下文锁定失败".to_string())
    }

    fn has_active_context(&self) -> Result<bool, String> {
        self.active_context
            .lock()
            .map(|value| value.is_some())
            .map_err(|_| "Quick Bar 浮动条上下文锁定失败".to_string())
    }

    pub(crate) fn runtime_facts_for_action(
        &self,
        action: &ToolbarExternalAction,
    ) -> Result<ToolbarRuntimeFacts, String> {
        let native_toolbar = self.native_toolbar()?;
        let pointer_inside_toolbar = match action {
            ToolbarExternalAction::MouseDown { x, y } => native_toolbar
                .as_ref()
                .is_some_and(|toolbar| toolbar.contains_point(*x, *y)),
            ToolbarExternalAction::MouseWheel | ToolbarExternalAction::KeyDown { .. } => false,
        };
        let native_visible = native_toolbar
            .as_ref()
            .is_some_and(|toolbar| toolbar.is_visible());
        Ok(ToolbarRuntimeFacts {
            has_active_context: native_visible || self.has_active_context()?,
            pointer_inside_toolbar,
        })
    }

    fn set_result(&self, payload: ResultPayload) -> Result<(), String> {
        let mut latest = self
            .latest_result
            .lock()
            .map_err(|_| "Quick Bar 结果浮窗状态锁定失败".to_string())?;
        *latest = Some(payload);
        Ok(())
    }

    pub(crate) fn result(&self) -> Option<ResultPayload> {
        self.latest_result
            .lock()
            .ok()
            .and_then(|value| value.clone())
    }

    fn set_result_ready(&self, ready: bool) -> Result<(), String> {
        let mut current = self
            .result_ready
            .lock()
            .map_err(|_| "Quick Bar 结果浮窗准备状态锁定失败".to_string())?;
        *current = ready;
        if ready {
            self.result_ready_notify.notify_waiters();
        }
        Ok(())
    }

    fn mark_result_internal_drag(&self) -> Result<(), String> {
        let mut current = self
            .result_internal_drag_until
            .lock()
            .map_err(|_| "Quick Bar 结果窗内部拖动状态锁定失败".to_string())?;
        *current = Some(Instant::now() + Duration::from_millis(RESULT_INTERNAL_DRAG_HIDE_GRACE_MS));
        Ok(())
    }

    fn is_result_internal_drag_active(&self) -> Result<bool, String> {
        let now = Instant::now();
        let mut current = self
            .result_internal_drag_until
            .lock()
            .map_err(|_| "Quick Bar 结果窗内部拖动状态锁定失败".to_string())?;
        let active = current.map(|until| until > now).unwrap_or(false);
        if !active {
            *current = None;
        }
        Ok(active)
    }

    fn result_ready(&self) -> Result<bool, String> {
        self.result_ready
            .lock()
            .map(|value| *value)
            .map_err(|_| "Quick Bar 结果浮窗准备状态锁定失败".to_string())
    }

    async fn wait_result_ready(&self) -> Result<(), String> {
        let wait = async {
            loop {
                let notified = self.result_ready_notify.notified();
                if self.result_ready()? {
                    return Ok(());
                }
                notified.await;
            }
        };
        tokio::time::timeout(Duration::from_millis(RESULT_READY_TIMEOUT_MS), wait)
            .await
            .map_err(|_| "Quick Bar 结果浮窗未完成准备".to_string())?
    }

    fn set_cached_buttons(&self, buttons: Vec<ToolbarButtonItem>) -> Result<(), String> {
        let mut cache = self
            .cached_buttons
            .lock()
            .map_err(|_| "Quick Bar 按钮缓存锁定失败".to_string())?;
        *cache = Some(buttons);
        Ok(())
    }

    fn cached_buttons(&self) -> Result<Option<Vec<ToolbarButtonItem>>, String> {
        self.cached_buttons
            .lock()
            .map(|cache| cache.clone())
            .map_err(|_| "Quick Bar 按钮缓存锁定失败".to_string())
    }

    fn cached_button_title(&self, button_id: &str) -> Result<Option<String>, String> {
        Ok(self.cached_buttons()?.and_then(|buttons| {
            buttons
                .into_iter()
                .find(|button| button.id == button_id)
                .map(|button| button.title)
        }))
    }

    fn native_toolbar(&self) -> Result<Option<Arc<NativeToolbarController>>, String> {
        self.native_toolbar
            .lock()
            .map(|toolbar| toolbar.clone())
            .map_err(|_| "原生浮动条状态锁定失败".to_string())
    }

    fn set_native_toolbar(&self, controller: Arc<NativeToolbarController>) -> Result<(), String> {
        let mut current = self
            .native_toolbar
            .lock()
            .map_err(|_| "原生浮动条状态锁定失败".to_string())?;
        *current = Some(controller);
        Ok(())
    }

    fn set_action_calls(&self, calls: Arc<ActionCallSlot>) -> Result<(), String> {
        let mut current = self
            .action_calls
            .lock()
            .map_err(|_| "Quick Bar 在途动作调用状态锁定失败".to_string())?;
        *current = Some(calls);
        Ok(())
    }

    pub(crate) fn shutdown(&self) {
        let action_calls = self
            .action_calls
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        if let Some(calls) = action_calls {
            if let Err(error) = calls.cancel_in_flight() {
                log_window_warning("取消在途动作调用失败", error);
            }
        }
        let controller = self
            .native_toolbar
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take();
        if let Some(controller) = controller {
            controller.shutdown();
        }
    }
}

/// Creates the native toolbar controller and fills the in-memory button cache.
pub(crate) fn install(
    app: &tauri::AppHandle,
    state: &Arc<ToolbarState>,
    backend_state: Arc<QuickBarBackendState>,
    preferences_state: Arc<ResultWindowPreferencesState>,
) -> Result<(), String> {
    if state.native_toolbar()?.is_some() {
        return Err("原生浮动条已初始化".to_string());
    }
    let action_calls = backend_state.action_calls();
    let controller = NativeToolbarController::new(
        Arc::new(LucideAdapter(lucide_icons::LucideIconRasterizer::new())),
        toolbar_event_handler(
            app.clone(),
            Arc::downgrade(state),
            backend_state,
            preferences_state,
        ),
    )?;
    state.set_native_toolbar(Arc::new(controller))?;
    state.set_action_calls(action_calls)?;
    refresh_cached_buttons(app, state)
}

/// Reloads the enabled button list into memory; selection popups never touch disk.
pub(crate) fn refresh_cached_buttons(
    app: &tauri::AppHandle,
    state: &ToolbarState,
) -> Result<(), String> {
    let buttons = crate::quick_bar_backend::action_buttons::list(app)?;
    state.set_cached_buttons(toolbar_buttons_from_actions(buttons))
}

fn toolbar_buttons_from_actions(
    buttons: Vec<crate::quick_bar_backend::action_buttons::ActionButton>,
) -> Vec<ToolbarButtonItem> {
    buttons
        .into_iter()
        .filter(|button| button.enabled != Some(false))
        .map(|button| ToolbarButtonItem {
            seed: crate::quick_bar_backend::action_buttons::icon_seed(&button),
            id: button.id,
            title: button.title,
            icon: button.icon,
        })
        .collect()
}

fn toolbar_event_handler(
    app: tauri::AppHandle,
    state: Weak<ToolbarState>,
    backend_state: Arc<QuickBarBackendState>,
    preferences_state: Arc<ResultWindowPreferencesState>,
) -> impl Fn(ToolbarUiEvent) + Send + Sync + 'static {
    move |event| {
        let ToolbarUiEvent::ButtonClicked {
            button_id,
            selected_text,
            anchor_x,
            anchor_y,
        } = event;
        let click = ToolbarButtonClick {
            button_id,
            selected_text,
            anchor_x,
            anchor_y,
        };
        let Some(state) = state.upgrade() else {
            return;
        };
        let app = app.clone();
        let backend_state = Arc::clone(&backend_state);
        let preferences_state = Arc::clone(&preferences_state);
        tauri::async_runtime::spawn(async move {
            if let Err(error) = handle_native_toolbar_button_click(
                &app,
                &state,
                &backend_state,
                &preferences_state,
                click,
            )
            .await
            {
                eprintln!("[quick-bar] {error}");
            }
        });
    }
}

async fn handle_native_toolbar_button_click(
    app: &tauri::AppHandle,
    state: &Arc<ToolbarState>,
    backend_state: &QuickBarBackendState,
    preferences_state: &Arc<ResultWindowPreferencesState>,
    click: ToolbarButtonClick,
) -> Result<(), String> {
    let ToolbarButtonClick {
        button_id,
        selected_text,
        anchor_x,
        anchor_y,
    } = click;
    let cached_title = state.cached_button_title(&button_id)?.unwrap_or_default();
    state.set_active_context(ToolbarContext {
        selected_text,
        anchor_x,
        anchor_y,
    })?;
    let selected_text = state
        .active_context()?
        .map(|context| context.selected_text)
        .ok_or_else(|| "Quick Bar 缺少划词上下文，无法调用能力".to_string())?;
    // 新点击立即取消上一次在途调用，并在结果窗准备期间就持有可取消代次：
    // 用户在准备阶段关闭结果窗时，后续能力请求不得再启动。
    let ActionCall {
        generation,
        cancel_rx,
    } = backend_state.begin_action_call()?;
    if let Err(error) = show_result_popup(app, state, preferences_state, cached_title.clone()).await
    {
        let _ = backend_state.finish_action_call(generation);
        if let Err(hide_error) = hide_toolbar(state) {
            eprintln!("[quick-bar] {hide_error}");
        }
        return Err(error);
    }
    let title = if cached_title.trim().is_empty() {
        "Quick Bar 结果".to_string()
    } else {
        cached_title
    };
    if !backend_state.action_call_is_current(generation) {
        backend_state.finish_action_call(generation)?;
        return Ok(());
    }

    let outcome = backend_state
        .execute_toolbar_button_click(app, &button_id, &selected_text, cancel_rx)
        .await;
    let is_current = backend_state.action_call_is_current(generation);
    backend_state.finish_action_call(generation)?;
    if !is_current {
        return Ok(());
    }
    match outcome {
        Ok(ToolbarButtonClickOutcome::DirectResult { title, text, data }) => {
            update_result_payload(app, state, ResultPayload::done(title, text, data))
        }
        Ok(ToolbarButtonClickOutcome::PromptRequired(prompt)) => {
            update_result_payload(app, state, ResultPayload::selecting(prompt))
        }
        Err(error) => update_result_payload(app, state, ResultPayload::error(title, error)),
    }
}

#[tauri::command]
pub(crate) fn quick_bar_result_payload(
    state: tauri::State<'_, Arc<ToolbarState>>,
) -> Result<Option<ResultPayload>, String> {
    Ok(state.result())
}

#[tauri::command]
pub(crate) fn quick_bar_result_popup_ready(
    state: tauri::State<'_, Arc<ToolbarState>>,
) -> Result<(), String> {
    state.set_result_ready(true)
}

#[tauri::command]
pub(crate) fn hide_quick_bar_result_popup(app: tauri::AppHandle) -> Result<(), String> {
    hide_result_popup(&app)
}

#[tauri::command]
pub(crate) fn quick_bar_result_drag_started(
    state: tauri::State<'_, Arc<ToolbarState>>,
) -> Result<(), String> {
    state.mark_result_internal_drag()
}

#[tauri::command]
pub(crate) async fn show_quick_bar_result_popup(
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<ToolbarState>>,
    preferences_state: tauri::State<'_, Arc<ResultWindowPreferencesState>>,
    title: String,
) -> Result<(), String> {
    show_result_popup(&app, state.inner(), preferences_state.inner(), title).await
}

#[tauri::command]
pub(crate) fn update_quick_bar_result_popup(
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<ToolbarState>>,
    payload: ResultPayload,
) -> Result<(), String> {
    update_result_payload(&app, state.inner(), payload)
}

fn update_result_payload(
    app: &tauri::AppHandle,
    state: &ToolbarState,
    payload: ResultPayload,
) -> Result<(), String> {
    validate_result_status(&payload.status)?;
    state.set_result(payload.clone())?;
    let Some(window) = app.get_webview_window(RESULT_LABEL) else {
        return Ok(());
    };
    window
        .emit(RESULT_EVENT, payload)
        .map_err(|e| format!("刷新 Quick Bar 结果浮窗失败: {e}"))
}

async fn show_result_popup(
    app: &tauri::AppHandle,
    state: &Arc<ToolbarState>,
    preferences_state: &Arc<ResultWindowPreferencesState>,
    title: String,
) -> Result<(), String> {
    let context = state
        .active_context()?
        .ok_or_else(|| "Quick Bar 缺少划词上下文，无法显示结果浮窗".to_string())?;
    let result = ResultPayload::new(title.trim().to_string(), "loading");
    state.set_result(result.clone())?;
    ensure_result_window(app, Arc::clone(state), Arc::clone(preferences_state))?;
    state.wait_result_ready().await?;
    let preferences = preferences_state.preferences()?;
    let result_size = preferences
        .bounds
        .map(|bounds| bounds.size())
        .unwrap_or_else(|| PhysicalSize::new(DEFAULT_RESULT_WIDTH, DEFAULT_RESULT_HEIGHT));
    let window = app
        .get_webview_window(RESULT_LABEL)
        .ok_or_else(|| "Quick Bar 结果浮窗不存在".to_string())?;
    if preferences.display_mode == ResultWindowDisplayMode::Fixed {
        apply_fixed_result_layout(
            app,
            &window,
            &preferences,
            context.anchor_x,
            context.anchor_y,
        )?;
    } else {
        apply_popup_layout(
            app,
            &window,
            context.anchor_x,
            context.anchor_y,
            result_size.width,
            result_size.height,
            PopupPlacement::AvoidSelection,
        )?;
    }
    if let Err(error) = window.set_always_on_top(true) {
        log_window_warning("设置 Quick Bar 结果浮窗置顶失败", error);
    }
    if let Err(error) = window.set_ignore_cursor_events(false) {
        log_window_warning("恢复 Quick Bar 结果浮窗鼠标事件失败", error);
    }
    set_result_visibility(&window, true);
    window
        .show()
        .map_err(|e| format!("显示 Quick Bar 结果浮窗失败: {e}"))?;
    if let Err(error) = window.emit(RESULT_EVENT, result) {
        log_window_warning("刷新 Quick Bar 结果浮窗失败", error);
    }
    if let Err(error) = window.set_focus() {
        log_window_warning("聚焦 Quick Bar 结果浮窗失败", error);
    }
    if let Err(error) = hide_toolbar(state) {
        log_window_warning("隐藏 Quick Bar 浮动条失败", error);
    }
    Ok(())
}

pub(crate) fn show_toolbar_from_capture(
    app: &tauri::AppHandle,
    state: &Arc<ToolbarState>,
    capture: SelectionCapture,
) -> Result<(), String> {
    if let Err(error) = hide_result_popup(app) {
        log_window_warning("隐藏 Quick Bar 结果浮窗失败", error);
    }
    let buttons = match state.cached_buttons()? {
        Some(buttons) => buttons,
        None => {
            refresh_cached_buttons(app, state)?;
            state
                .cached_buttons()?
                .ok_or_else(|| "Quick Bar 按钮缓存尚未就绪".to_string())?
        }
    };
    present_toolbar(state, capture, buttons)
}

/// Presents the cached native toolbar for one capture. Callers remain
/// responsible for hiding the result popup and eagerly reloading buttons.
fn present_toolbar(
    state: &ToolbarState,
    capture: SelectionCapture,
    buttons: Vec<ToolbarButtonItem>,
) -> Result<(), String> {
    let toolbar = state
        .native_toolbar()?
        .ok_or_else(|| "原生浮动条尚未初始化".to_string())?;
    state.set_active_context(context_from_capture(capture.clone()))?;
    if let Err(error) = toolbar.show(ToolbarShowRequest {
        selected_text: capture.text,
        anchor_x: capture.anchor_x,
        anchor_y: capture.anchor_y,
        buttons,
    }) {
        let _ = state.clear_active_context();
        return Err(error);
    }
    Ok(())
}

pub(crate) fn apply_toolbar_command(
    app: &tauri::AppHandle,
    state: &Arc<ToolbarState>,
    command: ToolbarRuntimeCommand,
) -> Result<(), String> {
    match command {
        ToolbarRuntimeCommand::None => Ok(()),
        ToolbarRuntimeCommand::Show(capture) => show_toolbar_from_capture(app, state, capture),
        ToolbarRuntimeCommand::Hide => hide_toolbar(state),
    }
}

pub(crate) fn hide_toolbar(state: &ToolbarState) -> Result<(), String> {
    state.clear_active_context()?;
    match state.native_toolbar()? {
        Some(toolbar) => toolbar.hide(),
        None => Ok(()),
    }
}

fn hide_result_popup(app: &tauri::AppHandle) -> Result<(), String> {
    app.state::<Arc<QuickBarBackendState>>()
        .inner()
        .cancel_in_flight_action()?;
    if let Some(window) = app.get_webview_window(RESULT_LABEL) {
        set_result_visibility(&window, false);
        if let Err(error) = window.set_ignore_cursor_events(true) {
            log_window_warning("设置 Quick Bar 结果浮窗鼠标穿透失败", error);
        }
        if let Err(error) = window.set_position(PhysicalPosition::new(
            HIDDEN_WINDOW_POSITION,
            HIDDEN_WINDOW_POSITION,
        )) {
            log_window_warning("移出 Quick Bar 结果浮窗失败", error);
        }
        if let Err(error) = window.hide() {
            log_window_warning("隐藏 Quick Bar 结果浮窗失败", error);
        }
    }
    Ok(())
}

fn context_from_capture(capture: SelectionCapture) -> ToolbarContext {
    ToolbarContext {
        selected_text: capture.text,
        anchor_x: capture.anchor_x,
        anchor_y: capture.anchor_y,
    }
}

fn ensure_result_window(
    app: &tauri::AppHandle,
    state: Arc<ToolbarState>,
    preferences_state: Arc<ResultWindowPreferencesState>,
) -> Result<WebviewWindow, String> {
    if let Some(window) = app.get_webview_window(RESULT_LABEL) {
        return Ok(window);
    }
    state.set_result_ready(false)?;

    let mut builder = tauri::WebviewWindowBuilder::new(
        app,
        RESULT_LABEL,
        WebviewUrl::App("index.html?view=result".into()),
    )
    .title("Quick Bar 结果")
    .inner_size(DEFAULT_RESULT_WIDTH as f64, DEFAULT_RESULT_HEIGHT as f64)
    .min_inner_size(MIN_RESULT_WIDTH as f64, MIN_RESULT_HEIGHT as f64)
    .decorations(false)
    .resizable(true)
    .maximizable(false)
    .minimizable(false)
    .closable(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .transparent(true)
    .shadow(true)
    .visible(false);
    if let Some(dir) = crate::launch_config::prepared_webview_data_dir() {
        builder = builder.data_directory(dir.to_path_buf());
    }
    let window = builder
        .build()
        .map_err(|e| format!("创建 Quick Bar 结果浮窗失败: {e}"))?;

    let app_for_event = app.clone();
    let state_for_event = Arc::clone(&state);
    let window_for_event = window.clone();
    window.on_window_event(move |event| match event {
        WindowEvent::Moved(_) | WindowEvent::Resized(_) => {
            if let Err(error) = result_window_preferences::remember_bounds_from_window(
                &app_for_event,
                &preferences_state,
                &window_for_event,
            ) {
                log_window_warning("记录 Quick Bar 结果窗尺寸位置失败", error);
            }
        }
        WindowEvent::Focused(false) => {
            if state_for_event
                .is_result_internal_drag_active()
                .unwrap_or(false)
            {
                return;
            }
            if preferences_state
                .preferences()
                .map(|preferences| preferences.close_mode == ResultWindowCloseMode::HideOnBlur)
                .unwrap_or(false)
            {
                if let Err(error) = result_window_preferences::remember_bounds_from_window(
                    &app_for_event,
                    &preferences_state,
                    &window_for_event,
                ) {
                    log_window_warning("记录 Quick Bar 结果窗尺寸位置失败", error);
                }
                if let Err(error) = hide_result_popup(&app_for_event) {
                    log_window_warning("隐藏 Quick Bar 结果浮窗失败", error);
                }
            }
        }
        _ => {}
    });

    Ok(window)
}

fn set_result_visibility(window: &WebviewWindow, visible: bool) {
    if let Err(error) = window.emit(RESULT_VISIBILITY_EVENT, ResultVisibilityPayload { visible }) {
        log_window_warning("刷新 Quick Bar 结果窗可见状态失败", error);
    }
}

fn apply_fixed_result_layout(
    app: &tauri::AppHandle,
    window: &WebviewWindow,
    preferences: &result_window_preferences::ResultWindowPreferences,
    anchor_x: i32,
    anchor_y: i32,
) -> Result<(), String> {
    let size = preferences
        .bounds
        .map(|bounds| bounds.size())
        .unwrap_or_else(|| PhysicalSize::new(DEFAULT_RESULT_WIDTH, DEFAULT_RESULT_HEIGHT));
    let position = preferences
        .bounds
        .map(|bounds| bounds.position())
        .unwrap_or(popup_position(
            app,
            anchor_x,
            anchor_y,
            size.width,
            size.height,
            PopupPlacement::Center,
        )?);
    window
        .set_size(size)
        .map_err(|e| format!("设置 Quick Bar 结果窗尺寸失败: {e}"))?;
    window
        .set_position(position)
        .map_err(|e| format!("设置 Quick Bar 结果窗位置失败: {e}"))
}

#[derive(Clone, Copy)]
enum PopupPlacement {
    AvoidSelection,
    Center,
}

fn apply_popup_layout(
    app: &tauri::AppHandle,
    window: &WebviewWindow,
    anchor_x: i32,
    anchor_y: i32,
    width: u32,
    height: u32,
    placement: PopupPlacement,
) -> Result<(), String> {
    let position = popup_position(app, anchor_x, anchor_y, width, height, placement)?;
    window
        .set_size(PhysicalSize::new(width, height))
        .map_err(|e| format!("设置 Quick Bar 结果浮窗尺寸失败: {e}"))?;
    window
        .set_position(position)
        .map_err(|e| format!("设置 Quick Bar 结果浮窗位置失败: {e}"))
}

fn popup_position(
    app: &tauri::AppHandle,
    anchor_x: i32,
    anchor_y: i32,
    width: u32,
    height: u32,
    placement: PopupPlacement,
) -> Result<PhysicalPosition<i32>, String> {
    let monitors = app
        .available_monitors()
        .map_err(|e| format!("读取屏幕工作区失败: {e}"))?;
    let monitor = monitors
        .iter()
        .find(|monitor| {
            let area = monitor.work_area();
            anchor_x >= area.position.x
                && anchor_y >= area.position.y
                && anchor_x <= area.position.x + area.size.width as i32
                && anchor_y <= area.position.y + area.size.height as i32
        })
        .or_else(|| monitors.first())
        .ok_or_else(|| "没有可用屏幕，无法显示 Quick Bar 结果浮窗".to_string())?;
    let area = monitor.work_area();
    let max_x = area.position.x + area.size.width as i32 - width as i32;
    let max_y = area.position.y + area.size.height as i32 - height as i32;
    let mut x = anchor_x + POPUP_MARGIN;
    let center_x = area.position.x + (area.size.width as i32 - width as i32) / 2;
    let center_y = area.position.y + (area.size.height as i32 - height as i32) / 2;
    let below_y = anchor_y + POPUP_MARGIN;
    let above_y = anchor_y - height as i32 - POPUP_MARGIN;
    let below_fits = below_y <= max_y;
    let mut y = match placement {
        PopupPlacement::AvoidSelection if below_fits => below_y,
        PopupPlacement::AvoidSelection => above_y,
        PopupPlacement::Center => center_y,
    };
    if matches!(placement, PopupPlacement::Center) {
        x = center_x;
    }
    x = x.clamp(area.position.x, max_x.max(area.position.x));
    y = y.clamp(area.position.y, max_y.max(area.position.y));
    Ok(PhysicalPosition::new(x, y))
}

fn validate_result_status(status: &str) -> Result<(), String> {
    if matches!(status, "loading" | "done" | "error" | "selecting") {
        return Ok(());
    }
    Err("Quick Bar 结果状态不合法".to_string())
}

fn log_window_warning(action: &str, error: impl std::fmt::Display) {
    eprintln!("[quick-bar] {action}: {error}");
}

#[cfg(test)]
mod tests {
    use std::ffi::c_void;
    use std::sync::Mutex;

    use native_selection::{PositionLevel, RawSelectionInfo, ScreenPoint, SelectionMethod};
    use native_toolbar::layout::{self, ToolbarLayout};

    use super::*;
    use crate::quick_bar_backend::action_buttons::ActionButton;
    use crate::quick_bar_backend::selection_observer::{
        resolve_shortcut_capture, SelectionObserverState,
    };
    use crate::quick_bar_backend::{
        self, ToolbarExternalAction, ToolbarRuntimeCommand, ToolbarRuntimeFacts,
    };
    use crate::toolbar_display::{ToolbarDisplayMode, ToolbarDisplayModeState};
    use serde_json::json;

    #[link(name = "user32")]
    extern "system" {
        fn SendMessageW(hwnd: *mut c_void, message: u32, wparam: usize, lparam: isize) -> isize;
    }

    const WM_MOUSEMOVE: u32 = 0x0200;
    const WM_LBUTTONDOWN: u32 = 0x0201;
    const WM_LBUTTONUP: u32 = 0x0202;

    fn toolbar_button(id: &str, icon: &str) -> ToolbarButtonItem {
        ToolbarButtonItem {
            id: id.to_string(),
            title: format!("{id} 标题"),
            icon: icon.to_string(),
            seed: format!("seed-{id}"),
        }
    }

    fn three_buttons() -> Vec<ToolbarButtonItem> {
        vec![
            toolbar_button("btn-0", "sparkles"),
            toolbar_button("btn-1", "translate"),
            toolbar_button("btn-2", "nonexistent-fallback"),
        ]
    }

    fn create_invisible_controller(
        events: Arc<Mutex<Vec<ToolbarUiEvent>>>,
    ) -> Arc<NativeToolbarController> {
        let controller = NativeToolbarController::new(
            Arc::new(LucideAdapter(lucide_icons::LucideIconRasterizer::new())),
            move |event| {
                events
                    .lock()
                    .expect("原生浮动条事件日志锁定失败")
                    .push(event);
            },
        )
        .expect("创建真实隐形原生浮动条失败");
        controller.set_test_invisible(true);
        Arc::new(controller)
    }

    fn show_with_buttons(
        state: &ToolbarState,
        capture: &SelectionCapture,
        buttons: Vec<ToolbarButtonItem>,
    ) {
        state
            .set_cached_buttons(buttons.clone())
            .expect("写入按钮缓存失败");
        present_toolbar(state, capture.clone(), buttons).expect("隐形显示原生浮动条失败");
    }

    fn toolbar_layout(anchor_x: i32, anchor_y: i32, count: usize) -> ToolbarLayout {
        let (_work_area, scale) = layout::monitor_work_area_and_scale(anchor_x, anchor_y);
        ToolbarLayout::for_button_count(count, scale)
    }

    fn make_lparam(x: i32, y: i32) -> isize {
        ((x as u16 as u32) | ((y as u16 as u32) << 16)) as isize
    }

    fn native_click(hwnd: isize, layout: &ToolbarLayout, index: usize, count: usize) {
        assert_ne!(hwnd, 0, "原生浮动条窗口句柄应存在");
        let (x, y, width, height) = layout.button_rect(index, count).expect("按钮几何应存在");
        let (center_x, center_y) = (x + width as i32 / 2, y + height as i32 / 2);
        unsafe {
            SendMessageW(
                hwnd as *mut c_void,
                WM_MOUSEMOVE,
                0,
                make_lparam(center_x, center_y),
            );
            SendMessageW(
                hwnd as *mut c_void,
                WM_LBUTTONDOWN,
                1,
                make_lparam(center_x, center_y),
            );
            SendMessageW(
                hwnd as *mut c_void,
                WM_LBUTTONUP,
                0,
                make_lparam(center_x, center_y),
            );
        }
    }

    fn take_events(events: &Arc<Mutex<Vec<ToolbarUiEvent>>>) -> Vec<ToolbarUiEvent> {
        std::mem::take(&mut *events.lock().expect("原生浮动条事件日志锁定失败"))
    }

    fn invalid_point() -> ScreenPoint {
        ScreenPoint {
            x: native_selection::INVALID_COORDINATE,
            y: native_selection::INVALID_COORDINATE,
        }
    }

    fn keyboard_selection_info(text: &str) -> RawSelectionInfo {
        RawSelectionInfo {
            text: text.to_string(),
            program_name: "notepad.exe".to_string(),
            start_top: invalid_point(),
            start_bottom: invalid_point(),
            end_top: invalid_point(),
            end_bottom: invalid_point(),
            mouse_pos_start: invalid_point(),
            mouse_pos_end: invalid_point(),
            method: SelectionMethod::Uia,
            pos_level: PositionLevel::None,
        }
    }

    fn sample_action_button(id: &str, title: &str, enabled: Option<bool>) -> ActionButton {
        ActionButton {
            id: id.to_string(),
            app_id: "app".to_string(),
            app_name: "演示应用".to_string(),
            protocol: "text-selection.actions".to_string(),
            version: "1.0.0".to_string(),
            action_id: "action".to_string(),
            selection_param: "text".to_string(),
            title: title.to_string(),
            icon: "sparkles".to_string(),
            fixed_arguments: json!({}),
            prompt_parameters: Vec::new(),
            enabled,
            created_at: "2026-01-01T00:00:00Z".to_string(),
        }
    }

    #[test]
    fn action_buttons_map_to_enabled_toolbar_items() {
        let items = toolbar_buttons_from_actions(vec![
            sample_action_button("btn-a", "翻译", Some(true)),
            sample_action_button("btn-b", "停用", Some(false)),
            sample_action_button("btn-c", "默认启用", None),
        ]);
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].id, "btn-a");
        assert_eq!(items[0].title, "翻译");
        assert_eq!(items[0].icon, "sparkles");
        assert_eq!(items[0].seed, "btn-a:app:action:翻译");
        assert_eq!(items[1].id, "btn-c");
    }

    #[test]
    fn lucide_adapter_rasterizes_visible_icons() {
        let adapter = LucideAdapter(lucide_icons::LucideIconRasterizer::new());
        let bitmap = adapter
            .rasterize("sparkles", "seed", 20, [17, 24, 39, 255])
            .expect("Lucide 图标应能光栅化");
        assert_eq!(bitmap.width, 20);
        assert_eq!(bitmap.height, 20);
        assert_eq!(bitmap.premultiplied_rgba.len(), 20 * 20 * 4);
        assert!(bitmap
            .premultiplied_rgba
            .as_chunks::<4>()
            .0
            .iter()
            .any(|pixel| pixel[3] > 0));
    }

    #[test]
    fn automatic_mode_shows_and_shortcut_mode_resolves_on_demand() {
        let events = Arc::new(Mutex::new(Vec::new()));
        let controller = create_invisible_controller(Arc::clone(&events));
        let state = ToolbarState::default();
        state
            .set_native_toolbar(Arc::clone(&controller))
            .expect("注入真实隐形浮动条失败");
        let observer = Arc::new(SelectionObserverState::default());
        let buttons = three_buttons();

        let automatic = ToolbarDisplayModeState::for_test(ToolbarDisplayMode::Automatic);
        let capture = SelectionCapture {
            text: "自动划词".to_string(),
            anchor_x: 520,
            anchor_y: 420,
        };
        let command = quick_bar_backend::handle_observed_selection(
            &automatic,
            Arc::clone(&observer),
            capture.clone(),
        )
        .expect("处理自动模式选区失败");
        let shown = match command {
            ToolbarRuntimeCommand::Show(shown) => shown,
            _ => panic!("自动模式必须产出 Show 命令"),
        };
        assert_eq!(shown.text, "自动划词");
        show_with_buttons(&state, &shown, buttons.clone());
        assert!(controller.is_visible(), "自动模式必须显示真实隐形浮动条");
        let bounds = controller.current_bounds().expect("浮动条 bounds 应存在");
        assert!(
            controller.contains_point(
                bounds.x + bounds.width as i32 / 2,
                bounds.y + bounds.height as i32 / 2,
            ),
            "bounds 必须命中胶囊中心"
        );
        hide_toolbar(&state).expect("隐藏浮动条失败");
        assert!(!controller.is_visible());

        let shortcut = ToolbarDisplayModeState::for_test(ToolbarDisplayMode::Shortcut);
        let shortcut_capture = SelectionCapture {
            text: "快捷键划词".to_string(),
            anchor_x: 600,
            anchor_y: 500,
        };
        let command = quick_bar_backend::handle_observed_selection(
            &shortcut,
            Arc::clone(&observer),
            shortcut_capture.clone(),
        )
        .expect("处理快捷键模式选区失败");
        assert!(
            matches!(command, ToolbarRuntimeCommand::None),
            "快捷键模式收到选区时不得自动弹出"
        );
        assert!(!controller.is_visible());

        let evidence = observer
            .latest_evidence_capture()
            .expect("快捷键模式必须记录最近一次选区证据");
        assert_eq!(evidence.text, "快捷键划词");
        let resolved =
            resolve_shortcut_capture(&keyboard_selection_info("快捷键划词"), Some(evidence), None)
                .expect("快捷键路径应解析出选区");
        show_with_buttons(&state, &resolved, buttons);
        assert!(controller.is_visible(), "快捷键解析后必须显示浮动条");

        state.shutdown();
        assert_eq!(controller.hwnd_raw(), 0, "shutdown() 后窗口句柄应被清空");
    }

    #[test]
    fn external_actions_hide_or_preserve_and_native_clicks_deliver() {
        let events = Arc::new(Mutex::new(Vec::new()));
        let controller = create_invisible_controller(Arc::clone(&events));
        let state = ToolbarState::default();
        state
            .set_native_toolbar(Arc::clone(&controller))
            .expect("注入真实隐形浮动条失败");
        let buttons = three_buttons();
        let capture = SelectionCapture {
            text: "Quick Bar 世界".to_string(),
            anchor_x: 460,
            anchor_y: 360,
        };
        show_with_buttons(&state, &capture, buttons.clone());
        let bounds = controller.current_bounds().expect("浮动条 bounds 应存在");

        let outside = ToolbarExternalAction::MouseDown {
            x: bounds.x - 10,
            y: bounds.y - 10,
        };
        let facts = state
            .runtime_facts_for_action(&outside)
            .expect("读取浮动条运行时事实失败");
        assert!(facts.has_active_context);
        assert!(!facts.pointer_inside_toolbar, "悬浮条外坐标不得命中");
        assert!(matches!(
            quick_bar_backend::handle_toolbar_external_action(facts, outside),
            ToolbarRuntimeCommand::Hide
        ));
        hide_toolbar(&state).expect("外部点击后隐藏浮动条失败");
        assert!(!controller.is_visible());

        show_with_buttons(&state, &capture, buttons.clone());
        let bounds = controller.current_bounds().expect("浮动条 bounds 应存在");
        let inside = ToolbarExternalAction::MouseDown {
            x: bounds.x + bounds.width as i32 / 2,
            y: bounds.y + bounds.height as i32 / 2,
        };
        let facts = state
            .runtime_facts_for_action(&inside)
            .expect("读取浮动条运行时事实失败");
        assert!(facts.pointer_inside_toolbar, "悬浮条内坐标必须命中");
        assert!(matches!(
            quick_bar_backend::handle_toolbar_external_action(facts, inside),
            ToolbarRuntimeCommand::None
        ));
        assert!(controller.is_visible(), "内部点击不得误关浮动条");

        let layout = toolbar_layout(capture.anchor_x, capture.anchor_y, 3);
        native_click(controller.hwnd_raw(), &layout, 0, 3);
        assert_eq!(
            take_events(&events),
            vec![ToolbarUiEvent::ButtonClicked {
                button_id: "btn-0".to_string(),
                selected_text: "Quick Bar 世界".to_string(),
                anchor_x: capture.anchor_x,
                anchor_y: capture.anchor_y,
            }],
            "按钮 0 的真实点击事件不匹配"
        );
        native_click(controller.hwnd_raw(), &layout, 2, 3);
        assert_eq!(
            take_events(&events),
            vec![ToolbarUiEvent::ButtonClicked {
                button_id: "btn-2".to_string(),
                selected_text: "Quick Bar 世界".to_string(),
                anchor_x: capture.anchor_x,
                anchor_y: capture.anchor_y,
            }],
            "按钮 2 的真实点击事件不匹配"
        );
        assert!(controller.is_visible());

        let inactive_facts = || ToolbarRuntimeFacts {
            has_active_context: true,
            pointer_inside_toolbar: false,
        };
        for action in [
            ToolbarExternalAction::MouseWheel,
            ToolbarExternalAction::KeyDown {
                vk_code: 0x1B,
                sys: false,
            },
            ToolbarExternalAction::KeyDown {
                vk_code: 0x41,
                sys: false,
            },
        ] {
            assert!(
                matches!(
                    quick_bar_backend::handle_toolbar_external_action(inactive_facts(), action),
                    ToolbarRuntimeCommand::Hide
                ),
                "外部滚轮 / Escape / 字母键必须触发隐藏"
            );
        }
        for action in [
            ToolbarExternalAction::KeyDown {
                vk_code: 0x11,
                sys: false,
            },
            ToolbarExternalAction::KeyDown {
                vk_code: 0x10,
                sys: false,
            },
            ToolbarExternalAction::KeyDown {
                vk_code: 0x12,
                sys: false,
            },
            ToolbarExternalAction::KeyDown {
                vk_code: 0x5B,
                sys: false,
            },
            ToolbarExternalAction::KeyDown {
                vk_code: 0x41,
                sys: true,
            },
        ] {
            assert!(
                matches!(
                    quick_bar_backend::handle_toolbar_external_action(inactive_facts(), action),
                    ToolbarRuntimeCommand::None
                ),
                "修饰键与系统键必须保持浮动条显示"
            );
        }

        hide_toolbar(&state).expect("最终隐藏浮动条失败");
        state.shutdown();
    }

    #[test]
    fn dynamic_button_refresh_resizes_and_cleans_up() {
        let events = Arc::new(Mutex::new(Vec::new()));
        let controller = create_invisible_controller(Arc::clone(&events));
        let state = ToolbarState::default();
        state
            .set_native_toolbar(Arc::clone(&controller))
            .expect("注入真实隐形浮动条失败");
        let capture = SelectionCapture {
            text: "动态按钮".to_string(),
            anchor_x: 480,
            anchor_y: 380,
        };

        show_with_buttons(&state, &capture, Vec::new());
        let empty_layout = toolbar_layout(capture.anchor_x, capture.anchor_y, 0);
        let empty_bounds = controller.current_bounds().expect("浮动条 bounds 应存在");
        assert_eq!(empty_bounds.width, empty_layout.window_width);
        assert_eq!(empty_bounds.height, empty_layout.window_height);
        hide_toolbar(&state).expect("隐藏空状态浮动条失败");

        let refreshed = toolbar_buttons_from_actions(vec![
            sample_action_button("btn-a", "翻译", Some(true)),
            sample_action_button("btn-b", "停用", Some(false)),
            sample_action_button("btn-c", "总结", None),
        ]);
        assert_eq!(refreshed.len(), 2, "停用按钮必须被过滤");
        show_with_buttons(&state, &capture, refreshed.clone());
        let two_layout = toolbar_layout(capture.anchor_x, capture.anchor_y, 2);
        let two_bounds = controller.current_bounds().expect("浮动条 bounds 应存在");
        assert_eq!(two_bounds.width, two_layout.window_width);

        native_click(controller.hwnd_raw(), &two_layout, 0, 2);
        assert_eq!(
            take_events(&events),
            vec![ToolbarUiEvent::ButtonClicked {
                button_id: "btn-a".to_string(),
                selected_text: "动态按钮".to_string(),
                anchor_x: capture.anchor_x,
                anchor_y: capture.anchor_y,
            }],
            "热刷新后的按钮点击事件不匹配"
        );
        hide_toolbar(&state).expect("隐藏刷新后浮动条失败");

        let ten: Vec<ToolbarButtonItem> = (0..10)
            .map(|index| toolbar_button(&format!("btn-{index}"), "nonexistent-fallback"))
            .collect();
        show_with_buttons(&state, &capture, ten.clone());
        let ten_layout = toolbar_layout(capture.anchor_x, capture.anchor_y, 10);
        let ten_bounds = controller.current_bounds().expect("浮动条 bounds 应存在");
        assert_eq!(ten_bounds.width, ten_layout.window_width);
        assert!(
            ten_bounds.width > two_bounds.width,
            "10 按钮浮动条必须比 2 按钮更宽"
        );

        hide_toolbar(&state).expect("隐藏 10 按钮浮动条失败");
        state.shutdown();
        assert_eq!(controller.hwnd_raw(), 0, "shutdown() 后窗口句柄应被清空");
    }
}
