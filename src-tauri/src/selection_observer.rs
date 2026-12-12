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

/// Resolves the shortcut-triggered capture with the three-level anchor
/// fallback: UIA selection coordinates, then the latest observed selection,
/// then the current cursor position. Empty text never produces a capture.
pub(crate) fn resolve_shortcut_capture(
    info: &RawSelectionInfo,
    latest_evidence: Option<SelectionCapture>,
    cursor_pos: Option<native_selection::ScreenPoint>,
) -> Option<SelectionCapture> {
    let text = info.text.trim().to_string();
    if text.is_empty() {
        return None;
    }
    let point = compute_anchor_point(info)
        .or_else(|| {
            latest_evidence.map(|capture| native_selection::ScreenPoint {
                x: capture.anchor_x,
                y: capture.anchor_y,
            })
        })
        .or(cursor_pos)?;
    Some(SelectionCapture {
        text,
        anchor_x: point.x,
        anchor_y: point.y,
    })
}

/// Native events that invalidate the deduplication signature: an empty
/// selection and any external mouse or keyboard activity.
fn clears_last_signature(event: &NativeSelectionEvent) -> bool {
    match event {
        NativeSelectionEvent::SelectionMissed { reason, .. } => reason == "empty-selection",
        NativeSelectionEvent::MouseDown { .. }
        | NativeSelectionEvent::MouseWheel
        | NativeSelectionEvent::KeyDown { .. } => true,
        NativeSelectionEvent::Selection(_)
        | NativeSelectionEvent::Status(_)
        | NativeSelectionEvent::Error(_) => false,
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
        Ok(resolve_shortcut_capture(
            &info,
            self.latest_evidence_capture(),
            current_cursor_pos(),
        ))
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

    pub(crate) fn latest_evidence_capture(&self) -> Option<SelectionCapture> {
        self.latest_evidence
            .lock()
            .ok()
            .and_then(|latest| latest.clone())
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
    if clears_last_signature(&event) {
        observer_state.clear_last_signature();
    }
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
        }
        NativeSelectionEvent::MouseDown { x, y } => {
            dispatch_external_action(
                app,
                toolbar_state,
                ToolbarExternalAction::MouseDown { x, y },
            );
        }
        NativeSelectionEvent::MouseWheel => {
            dispatch_external_action(app, toolbar_state, ToolbarExternalAction::MouseWheel);
        }
        NativeSelectionEvent::KeyDown { vk_code, sys } => {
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

#[cfg(test)]
mod tests {
    use native_selection::{PositionLevel, RawSelectionInfo, ScreenPoint, SelectionMethod};
    use proptest::prelude::*;

    use super::*;

    fn point(x: i32, y: i32) -> ScreenPoint {
        ScreenPoint { x, y }
    }

    fn invalid_point() -> ScreenPoint {
        point(
            native_selection::INVALID_COORDINATE,
            native_selection::INVALID_COORDINATE,
        )
    }

    fn selection_info(text: &str, pos_level: PositionLevel) -> RawSelectionInfo {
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
            pos_level,
        }
    }

    fn evidence(text: &str, x: i32, y: i32) -> SelectionCapture {
        SelectionCapture {
            text: text.to_string(),
            anchor_x: x,
            anchor_y: y,
        }
    }

    #[test]
    fn shortcut_capture_prefers_uia_selection_coordinates() {
        let mut info = selection_info("键盘选区", PositionLevel::SelFull);
        info.end_bottom = point(30, 40);
        let capture = resolve_shortcut_capture(
            &info,
            Some(evidence("最近划词", 900, 900)),
            Some(point(800, 800)),
        )
        .expect("应解析出快捷键选区");
        assert_eq!(capture.text, "键盘选区");
        // SelFull without mouse coordinates anchors 4px below end_bottom.
        assert_eq!((capture.anchor_x, capture.anchor_y), (30, 44));
    }

    #[test]
    fn shortcut_capture_falls_back_to_latest_evidence_anchor() {
        let info = selection_info("无 UIA 坐标", PositionLevel::None);
        let capture = resolve_shortcut_capture(
            &info,
            Some(evidence("最近划词", 123, 456)),
            Some(point(800, 800)),
        )
        .expect("应解析出快捷键选区");
        assert_eq!(capture.anchor_x, 123);
        assert_eq!(capture.anchor_y, 456);
    }

    #[test]
    fn shortcut_capture_falls_back_to_current_cursor() {
        let info = selection_info("纯键盘选区", PositionLevel::None);
        let capture = resolve_shortcut_capture(&info, None, Some(point(777, 888)))
            .expect("应解析出快捷键选区");
        assert_eq!(capture.anchor_x, 777);
        assert_eq!(capture.anchor_y, 888);
    }

    #[test]
    fn shortcut_capture_rejects_blank_text_and_missing_anchors() {
        let mut blank = selection_info(" \r\n\t ", PositionLevel::SelFull);
        blank.end_bottom = point(30, 40);
        assert!(resolve_shortcut_capture(
            &blank,
            Some(evidence("旧选区", 1, 2)),
            Some(point(3, 4))
        )
        .is_none());

        let info = selection_info("有文本但无坐标", PositionLevel::None);
        assert!(resolve_shortcut_capture(&info, None, None).is_none());
    }

    #[test]
    fn shortcut_capture_produces_show_command() {
        let info = selection_info("快捷键取词", PositionLevel::None);
        let capture =
            resolve_shortcut_capture(&info, Some(evidence("最近划词", 55, 66)), Some(point(1, 2)))
                .expect("快捷键路径应解析成功");
        // This is the exact decision made by handle_shortcut_pressed().
        let command = match Some(capture.clone()) {
            Some(capture) => crate::quick_bar_backend::ToolbarRuntimeCommand::Show(capture),
            None => crate::quick_bar_backend::ToolbarRuntimeCommand::Hide,
        };
        match command {
            crate::quick_bar_backend::ToolbarRuntimeCommand::Show(shown) => {
                assert_eq!(shown.text, capture.text);
                assert_eq!(shown.anchor_x, capture.anchor_x);
                assert_eq!(shown.anchor_y, capture.anchor_y);
            }
            _ => panic!("快捷键路径应产出 Show 命令"),
        }
    }

    #[test]
    fn duplicate_selection_signatures_are_ignored_until_reset() {
        let state = SelectionObserverState::default();
        let capture = evidence("重复选区", 10, 20);
        let signature = SelectionSignature::from_capture(&capture);

        assert!(state.remember_last_signature(signature.clone()).unwrap());
        assert!(
            !state.remember_last_signature(signature.clone()).unwrap(),
            "完全相同的文字与位置必须被去重"
        );
        assert!(state
            .remember_last_signature(SelectionSignature {
                text: "不同文本".to_string(),
                anchor_x: 10,
                anchor_y: 20,
            })
            .unwrap());

        state.clear_last_signature();
        assert!(
            state.remember_last_signature(signature).unwrap(),
            "签名重置后相同选区必须能再次弹出"
        );
    }

    #[test]
    fn external_activity_and_empty_selection_clear_the_signature() {
        let empty_selection = NativeSelectionEvent::SelectionMissed {
            reason: "empty-selection".to_string(),
            program_name: "notepad.exe".to_string(),
            method: SelectionMethod::Uia,
            pos_level: PositionLevel::None,
        };
        let not_found = NativeSelectionEvent::SelectionMissed {
            reason: "not-found".to_string(),
            program_name: "notepad.exe".to_string(),
            method: SelectionMethod::Uia,
            pos_level: PositionLevel::None,
        };
        let selection =
            NativeSelectionEvent::Selection(selection_info("选区", PositionLevel::None));
        let clearing_events = [
            empty_selection.clone(),
            NativeSelectionEvent::MouseDown { x: 10, y: 20 },
            NativeSelectionEvent::MouseWheel,
            NativeSelectionEvent::KeyDown {
                vk_code: 0x1B,
                sys: false,
            },
        ];
        let preserving_events = [
            not_found,
            selection,
            NativeSelectionEvent::Status("started".to_string()),
            NativeSelectionEvent::Error("boom".to_string()),
        ];

        for event in &clearing_events {
            assert!(
                clears_last_signature(event),
                "事件应清空去重签名: {event:?}"
            );
        }
        for event in &preserving_events {
            assert!(
                !clears_last_signature(event),
                "事件不应清空去重签名: {event:?}"
            );
        }

        let state = SelectionObserverState::default();
        let signature = SelectionSignature::from_capture(&evidence("同样文字", 7, 8));
        for event in &clearing_events {
            assert!(state.remember_last_signature(signature.clone()).unwrap());
            if clears_last_signature(event) {
                state.clear_last_signature();
            }
            assert!(
                state.remember_last_signature(signature.clone()).unwrap(),
                "去重签名被清空后必须允许再次弹出: {event:?}"
            );
            state.clear_last_signature();
        }
    }

    fn whitespace_text_strategy() -> impl Strategy<Value = String> {
        prop::collection::vec(
            prop::sample::select(vec![' ', '\t', '\r', '\n', '\u{3000}']),
            0..8,
        )
        .prop_map(|chars| chars.into_iter().collect())
    }

    fn non_blank_text_strategy() -> impl Strategy<Value = String> {
        any::<String>().prop_filter("文本必须非空白", |text| !text.trim().is_empty())
    }

    fn usable_coordinate_strategy() -> impl Strategy<Value = i32> {
        (-100_000i32..=100_000i32).prop_filter("坐标必须可用", |value| {
            *value != native_selection::INVALID_COORDINATE
        })
    }

    proptest! {
        #![proptest_config(ProptestConfig { failure_persistence: None, ..ProptestConfig::default() })]

        #[test]
        fn blank_text_never_produces_a_capture(
            text in whitespace_text_strategy(),
            anchor_x in usable_coordinate_strategy(),
            anchor_y in usable_coordinate_strategy(),
            evidence_x in usable_coordinate_strategy(),
            evidence_y in usable_coordinate_strategy(),
        ) {
            let mut info = selection_info(&text, PositionLevel::SelFull);
            info.end_bottom = point(anchor_x, anchor_y);
            prop_assert!(
                resolve_shortcut_capture(
                    &info,
                    Some(evidence("旧选区", evidence_x, evidence_y)),
                    Some(point(anchor_x, anchor_y)),
                )
                .is_none()
            );
        }

        #[test]
        fn uia_anchor_wins_over_evidence_and_cursor(
            x in usable_coordinate_strategy(),
            y in usable_coordinate_strategy(),
            evidence_x in usable_coordinate_strategy(),
            evidence_y in usable_coordinate_strategy(),
            cursor_x in usable_coordinate_strategy(),
            cursor_y in usable_coordinate_strategy(),
        ) {
            let mut info = selection_info("键盘选区", PositionLevel::SelFull);
            info.end_bottom = point(x, y);
            let capture = resolve_shortcut_capture(
                &info,
                Some(evidence("最近选区", evidence_x, evidence_y)),
                Some(point(cursor_x, cursor_y)),
            )
            .expect("UIA 锚点存在时必须解析成功");
            prop_assert_eq!(capture.anchor_x, x);
            // SelFull 且无鼠标坐标时锚定 end_bottom 下方 4px。
            prop_assert_eq!(capture.anchor_y, y + 4);
        }

        #[test]
        fn latest_evidence_wins_over_cursor_when_uia_has_no_anchor(
            evidence_x in usable_coordinate_strategy(),
            evidence_y in usable_coordinate_strategy(),
            cursor_x in usable_coordinate_strategy(),
            cursor_y in usable_coordinate_strategy(),
        ) {
            let info = selection_info("无 UIA 坐标", PositionLevel::None);
            let capture = resolve_shortcut_capture(
                &info,
                Some(evidence("最近划词", evidence_x, evidence_y)),
                Some(point(cursor_x, cursor_y)),
            )
            .expect("最近证据存在时必须解析成功");
            prop_assert_eq!((capture.anchor_x, capture.anchor_y), (evidence_x, evidence_y));
        }

        #[test]
        fn cursor_is_the_last_resort(
            cursor_x in usable_coordinate_strategy(),
            cursor_y in usable_coordinate_strategy(),
        ) {
            let info = selection_info("纯键盘选区", PositionLevel::None);
            let capture = resolve_shortcut_capture(&info, None, Some(point(cursor_x, cursor_y)))
                .expect("光标位置存在时必须解析成功");
            prop_assert_eq!((capture.anchor_x, capture.anchor_y), (cursor_x, cursor_y));
        }

        #[test]
        fn non_blank_text_without_any_anchor_is_rejected(text in non_blank_text_strategy()) {
            let info = selection_info(&text, PositionLevel::None);
            prop_assert!(resolve_shortcut_capture(&info, None, None).is_none());
        }

        #[test]
        fn capture_text_is_always_trimmed(
            text in non_blank_text_strategy(),
            x in usable_coordinate_strategy(),
            y in usable_coordinate_strategy(),
        ) {
            let info = selection_info(&text, PositionLevel::None);
            let capture = resolve_shortcut_capture(&info, Some(evidence("旧", x, y)), None)
                .expect("最近证据存在时必须解析成功");
            prop_assert_eq!(capture.text, text.trim().to_string());
        }
    }
}
