use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

use native_selection::{
    compute_anchor_point, current_cursor_pos, NativeSelectionEngine, NativeSelectionEvent,
    RawSelectionInfo, SelectionConfig,
};

use crate::{
    quick_bar_backend::{self, ToolbarExternalAction},
    selection_capture::SelectionCapture,
    toolbar_display::ToolbarDisplayModeState,
    toolbar_window::ToolbarState,
};

const CURRENT_SELECTION_TIMEOUT_MS: u64 = 1500;

#[derive(Clone, PartialEq, Eq)]
struct SelectionSignature {
    text: String,
    anchor_x: i32,
    anchor_y: i32,
}

impl SelectionSignature {
    fn from_capture(capture: &SelectionCapture) -> Self {
        Self {
            text: capture.text.clone(),
            anchor_x: capture.anchor_x,
            anchor_y: capture.anchor_y,
        }
    }
}

pub(crate) struct SelectionObserverState {
    engine: Mutex<Option<NativeSelectionEngine>>,
    latest_evidence: Mutex<Option<SelectionCapture>>,
    last_signature: Mutex<Option<SelectionSignature>>,
}

impl Default for SelectionObserverState {
    fn default() -> Self {
        Self {
            engine: Mutex::new(None),
            latest_evidence: Mutex::new(None),
            last_signature: Mutex::new(None),
        }
    }
}

impl SelectionObserverState {
    /// Shortcut-triggered capture path.
    ///
    /// Takes `&Arc<Self>` so the synchronous native query can run on a
    /// blocking pool thread without stalling the tokio worker.
    pub(crate) async fn current_capture(
        self: &Arc<Self>,
    ) -> Result<Option<SelectionCapture>, String> {
        let observer = Arc::clone(self);
        let info = tokio::time::timeout(
            Duration::from_millis(CURRENT_SELECTION_TIMEOUT_MS),
            tokio::task::spawn_blocking(move || observer.current_selection_blocking()),
        )
        .await
        .map_err(|_| "读取当前选区超时".to_string())?
        .map_err(|error| format!("读取当前选区任务失败: {error}"))??;

        let Some(info) = info else {
            return Ok(None);
        };
        let text = info.text.trim().to_string();
        if text.is_empty() {
            return Ok(None);
        }
        let Some(point) = compute_anchor_point(&info)
            .or_else(|| self.latest_evidence_anchor())
            .or_else(current_cursor_pos)
        else {
            return Ok(None);
        };
        Ok(Some(SelectionCapture {
            text,
            anchor_x: point.x,
            anchor_y: point.y,
        }))
    }

    pub(crate) fn remember_observed_selection(
        &self,
        capture: SelectionCapture,
    ) -> Result<(), String> {
        let mut latest = self
            .latest_evidence
            .lock()
            .map_err(|_| "取词位置状态锁定失败".to_string())?;
        *latest = Some(capture);
        Ok(())
    }

    pub(crate) fn is_running(&self) -> bool {
        self.engine
            .lock()
            .map(|engine| engine.is_some())
            .unwrap_or(false)
    }

    pub(crate) fn reinstall_hooks(&self) -> Result<(), String> {
        let guard = self
            .engine
            .lock()
            .map_err(|_| "原生取词引擎状态锁定失败".to_string())?;
        let engine = guard
            .as_ref()
            .ok_or_else(|| "原生取词引擎尚未就绪".to_string())?;
        engine.reinstall_hooks()
    }

    pub(crate) fn stop(&self) {
        let engine = self
            .engine
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take();
        if let Some(engine) = engine {
            engine.stop();
        }
    }

    fn latest_evidence_anchor(&self) -> Option<native_selection::ScreenPoint> {
        self.latest_evidence
            .lock()
            .ok()
            .and_then(|latest| latest.as_ref().map(|capture| native_selection::ScreenPoint {
                x: capture.anchor_x,
                y: capture.anchor_y,
            }))
    }

    fn current_selection_blocking(&self) -> Result<Option<RawSelectionInfo>, String> {
        let guard = self
            .engine
            .lock()
            .map_err(|_| "原生取词引擎状态锁定失败".to_string())?;
        let engine = guard
            .as_ref()
            .ok_or_else(|| "原生取词引擎尚未就绪".to_string())?;
        engine.get_current_selection()
    }

    fn clear_last_signature(&self) {
        if let Ok(mut signature) = self.last_signature.lock() {
            *signature = None;
        }
    }

    fn remember_last_signature(&self, signature: SelectionSignature) -> Result<bool, String> {
        let mut current = self
            .last_signature
            .lock()
            .map_err(|_| "取词去重状态锁定失败".to_string())?;
        if current.as_ref() == Some(&signature) {
            return Ok(false);
        }
        *current = Some(signature);
        Ok(true)
    }
}

pub(crate) fn install(
    app: tauri::AppHandle,
    observer_state: Arc<SelectionObserverState>,
    toolbar_state: Arc<ToolbarState>,
    display_mode_state: Arc<ToolbarDisplayModeState>,
) {
    let callback_observer = Arc::clone(&observer_state);
    let callback_toolbar = Arc::clone(&toolbar_state);
    let callback_display_mode = Arc::clone(&display_mode_state);
    let engine = match NativeSelectionEngine::start(
        SelectionConfig::windows_default(),
        move |event| {
            handle_native_event(
                &app,
                &callback_observer,
                &callback_toolbar,
                &callback_display_mode,
                event,
            );
        },
    ) {
        Ok(engine) => engine,
        Err(error) => {
            eprintln!("[quick-bar] 原生取词引擎启动失败: {error}");
            return;
        }
    };
    match observer_state.engine.lock() {
        Ok(mut slot) => *slot = Some(engine),
        Err(_) => eprintln!("[quick-bar] 原生取词引擎状态锁定失败，引擎已丢弃"),
    }
}

fn handle_native_event(
    app: &tauri::AppHandle,
    observer_state: &Arc<SelectionObserverState>,
    toolbar_state: &Arc<ToolbarState>,
    display_mode_state: &ToolbarDisplayModeState,
    event: NativeSelectionEvent,
) {
    match event {
        NativeSelectionEvent::Status(status) => {
            eprintln!("[quick-bar] 原生取词状态: {status}");
        }
        NativeSelectionEvent::Error(error) => {
            eprintln!("[quick-bar] 原生取词错误: {error}");
        }
        NativeSelectionEvent::SelectionMissed {
            reason,
            program_name,
            ..
        } => {
            eprintln!("[quick-bar] 原生取词未接入选区: {program_name} {reason}");
            if reason == "empty-selection" {
                observer_state.clear_last_signature();
            }
        }
        NativeSelectionEvent::MouseDown { x, y } => {
            observer_state.clear_last_signature();
            dispatch_external_action(
                app,
                toolbar_state,
                ToolbarExternalAction::MouseDown { x, y },
            );
        }
        NativeSelectionEvent::MouseWheel => {
            observer_state.clear_last_signature();
            dispatch_external_action(app, toolbar_state, ToolbarExternalAction::MouseWheel);
        }
        NativeSelectionEvent::KeyDown { vk_code, sys } => {
            observer_state.clear_last_signature();
            dispatch_external_action(
                app,
                toolbar_state,
                ToolbarExternalAction::KeyDown { vk_code, sys },
            );
        }
        NativeSelectionEvent::Selection(info) => {
            handle_selection(
                app,
                observer_state,
                toolbar_state,
                display_mode_state,
                info,
            );
        }
    }
}

fn dispatch_external_action(
    app: &tauri::AppHandle,
    toolbar_state: &Arc<ToolbarState>,
    action: ToolbarExternalAction,
) {
    let facts = match toolbar_state.runtime_facts_for_action(&action) {
        Ok(facts) => facts,
        Err(error) => {
            eprintln!("[quick-bar] {error}");
            return;
        }
    };
    let command = quick_bar_backend::handle_toolbar_external_action(facts, action);
    if let Err(error) = crate::toolbar_window::apply_toolbar_command(app, toolbar_state, command) {
        eprintln!("[quick-bar] {error}");
    }
}

fn handle_selection(
    app: &tauri::AppHandle,
    observer_state: &Arc<SelectionObserverState>,
    toolbar_state: &Arc<ToolbarState>,
    display_mode_state: &ToolbarDisplayModeState,
    info: RawSelectionInfo,
) {
    let text = info.text.trim().to_string();
    if text.is_empty() {
        observer_state.clear_last_signature();
        return;
    }
    let Some(point) = compute_anchor_point(&info).or_else(current_cursor_pos) else {
        return;
    };
    let capture = SelectionCapture {
        text,
        anchor_x: point.x,
        anchor_y: point.y,
    };
    let signature = SelectionSignature::from_capture(&capture);
    match observer_state.remember_last_signature(signature) {
        Ok(true) => {}
        Ok(false) => return,
        Err(error) => {
            eprintln!("[quick-bar] {error}");
            return;
        }
    }
    eprintln!("[quick-bar] 已接入选区: {}", info.program_name);
    let command = quick_bar_backend::handle_observed_selection(
        display_mode_state,
        Arc::clone(observer_state),
        capture,
    );
    match command {
        Ok(command) => {
            if let Err(error) =
                crate::toolbar_window::apply_toolbar_command(app, toolbar_state, command)
            {
                eprintln!("[quick-bar] {error}");
            }
        }
        Err(error) => eprintln!("[quick-bar] 处理选区事实失败: {error}"),
    }
}
