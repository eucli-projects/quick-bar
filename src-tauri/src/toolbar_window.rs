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
#[path = "toolbar_window_test.rs"]
mod tests;
