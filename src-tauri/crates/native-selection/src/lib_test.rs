use super::*;

/// The native host owns a process-wide hook slot, so every test that starts
/// an engine must run serially inside this binary.
#[cfg(windows)]
static ENGINE_TEST_LOCK: Mutex<()> = Mutex::new(());

#[cfg(windows)]
fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

#[cfg(windows)]
fn wide_string(value: *const u16) -> String {
    assert!(!value.is_null(), "原生 UTF-16 字符串指针不得为空");
    let mut length = 0;
    unsafe {
        while *value.add(length) != 0 {
            length += 1;
        }
        String::from_utf16_lossy(std::slice::from_raw_parts(value, length))
    }
}

#[cfg(windows)]
fn lock_engine_tests() -> std::sync::MutexGuard<'static, ()> {
    ENGINE_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn point(x: i32, y: i32) -> ScreenPoint {
    ScreenPoint { x, y }
}

fn invalid_point() -> ScreenPoint {
    point(INVALID_COORDINATE, INVALID_COORDINATE)
}

fn base_info(pos_level: PositionLevel) -> RawSelectionInfo {
    RawSelectionInfo {
        text: "text".to_string(),
        program_name: "test.exe".to_string(),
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

#[test]
fn anchor_mouse_single_offsets_down() {
    let mut info = base_info(PositionLevel::MouseSingle);
    info.mouse_pos_end = point(100, 200);
    assert_eq!(compute_anchor_point(&info), Some(point(100, 216)));
}

#[test]
fn anchor_mouse_single_invalid_returns_none() {
    let info = base_info(PositionLevel::MouseSingle);
    assert_eq!(compute_anchor_point(&info), None);
}

#[test]
fn anchor_mouse_dual_cross_line_offsets_below() {
    let mut info = base_info(PositionLevel::MouseDual);
    info.mouse_pos_start = point(100, 100);
    info.mouse_pos_end = point(110, 130);
    assert_eq!(compute_anchor_point(&info), Some(point(110, 146)));
}

#[test]
fn anchor_mouse_dual_cross_line_upwards_offsets_above() {
    let mut info = base_info(PositionLevel::MouseDual);
    info.mouse_pos_start = point(110, 130);
    info.mouse_pos_end = point(100, 100);
    assert_eq!(compute_anchor_point(&info), Some(point(100, 84)));
}

#[test]
fn anchor_mouse_dual_same_line_left_to_right() {
    let mut info = base_info(PositionLevel::MouseDual);
    info.mouse_pos_start = point(100, 100);
    info.mouse_pos_end = point(130, 105);
    assert_eq!(compute_anchor_point(&info), Some(point(130, 121)));
}

#[test]
fn anchor_mouse_dual_same_line_right_to_left() {
    let mut info = base_info(PositionLevel::MouseDual);
    info.mouse_pos_start = point(130, 100);
    info.mouse_pos_end = point(100, 105);
    assert_eq!(compute_anchor_point(&info), Some(point(100, 116)));
}

#[test]
fn anchor_mouse_dual_invalid_falls_back_to_usable_point() {
    let mut info = base_info(PositionLevel::MouseDual);
    info.mouse_pos_start = invalid_point();
    info.mouse_pos_end = point(5, 6);
    assert_eq!(compute_anchor_point(&info), Some(point(5, 6)));
}

#[test]
fn anchor_sel_full_double_click_single_line() {
    let mut info = base_info(PositionLevel::SelFull);
    info.mouse_pos_start = point(50, 80);
    info.mouse_pos_end = point(50, 80);
    info.start_top = point(10, 70);
    info.start_bottom = point(10, 90);
    info.end_top = point(60, 70);
    info.end_bottom = point(60, 90);
    assert_eq!(compute_anchor_point(&info), Some(point(50, 94)));
}

#[test]
fn anchor_sel_full_single_line_left_to_right() {
    let mut info = base_info(PositionLevel::SelFull);
    info.mouse_pos_start = point(10, 80);
    info.mouse_pos_end = point(50, 80);
    info.start_top = point(10, 70);
    info.start_bottom = point(10, 90);
    info.end_top = point(60, 70);
    info.end_bottom = point(60, 90);
    assert_eq!(compute_anchor_point(&info), Some(point(60, 94)));
}

#[test]
fn anchor_sel_full_single_line_right_to_left() {
    let mut info = base_info(PositionLevel::SelFull);
    info.mouse_pos_start = point(50, 80);
    info.mouse_pos_end = point(10, 80);
    info.start_top = point(10, 70);
    info.start_bottom = point(10, 90);
    info.end_top = point(60, 70);
    info.end_bottom = point(60, 90);
    assert_eq!(compute_anchor_point(&info), Some(point(10, 94)));
}

#[test]
fn anchor_sel_full_multi_line_top_to_bottom() {
    let mut info = base_info(PositionLevel::SelDetailed);
    info.mouse_pos_start = point(10, 70);
    info.mouse_pos_end = point(60, 120);
    info.start_top = point(10, 70);
    info.start_bottom = point(10, 90);
    info.end_top = point(60, 100);
    info.end_bottom = point(60, 120);
    assert_eq!(compute_anchor_point(&info), Some(point(60, 124)));
}

#[test]
fn anchor_sel_full_multi_line_bottom_to_top() {
    let mut info = base_info(PositionLevel::SelFull);
    info.mouse_pos_start = point(60, 120);
    info.mouse_pos_end = point(10, 70);
    info.start_top = point(10, 70);
    info.start_bottom = point(10, 90);
    info.end_top = point(60, 100);
    info.end_bottom = point(60, 120);
    assert_eq!(compute_anchor_point(&info), Some(point(10, 66)));
}

#[test]
fn anchor_sel_full_without_mouse_uses_end_bottom() {
    let mut info = base_info(PositionLevel::SelFull);
    info.end_bottom = point(30, 40);
    assert_eq!(compute_anchor_point(&info), Some(point(30, 44)));
}

#[test]
fn anchor_all_invalid_returns_none() {
    let info = base_info(PositionLevel::None);
    assert_eq!(compute_anchor_point(&info), None);
}

#[test]
fn engine_is_send_and_sync() {
    fn assert_send_sync<T: Send + Sync>() {}
    assert_send_sync::<NativeSelectionEngine>();
}

#[cfg(windows)]
#[test]
fn clipboard_peek_event_is_visible_to_independent_read_only_handles() {
    let expected = "Local\\FastWindow.QuickBar.ClipboardPeek";
    let actual = wide_string(unsafe { ffi::qb_sel_test_clipboard_peek_event_name() });
    assert_eq!(
        actual, expected,
        "ClipboardPeek 事件名必须与 clipboard-history 监听端完全一致"
    );
    // The round trip opens its own SYNCHRONIZE handle, observes
    // WAIT_OBJECT_0 while the guard is active, and WAIT_TIMEOUT afterwards.
    let result = unsafe { ffi::qb_sel_test_peek_event_roundtrip() };
    assert_eq!(
        result, 1,
        "ClipboardPeek 命名事件未在 guard 期间触发或离开 guard 后复位"
    );
}

#[cfg(windows)]
#[test]
fn cursor_position_is_available() {
    assert!(current_cursor_pos().is_some());
}

#[cfg(windows)]
#[test]
fn self_toolbar_window_class_filter_only_accepts_the_native_toolbar() {
    let own_class = wide_string(unsafe { ffi::qb_sel_test_self_toolbar_class_name() });
    assert_eq!(
        own_class, "NativeToolbarWindow",
        "自触发过滤类名必须与 native-toolbar/src/window.rs 的 WINDOW_CLASS_NAME 一致"
    );

    let own = wide("NativeToolbarWindow");
    assert_eq!(
        unsafe { ffi::qb_sel_test_is_self_toolbar_class(own.as_ptr()) },
        1,
        "自身悬浮条窗口类名必须被识别"
    );
    for external in [
        "Notepad",
        "Chrome_WidgetWin_1",
        "QuickBarNativeSelectionHookWindow",
        "NativeToolbarWindowExtra",
        "",
    ] {
        let class_name = wide(external);
        assert_eq!(
            unsafe { ffi::qb_sel_test_is_self_toolbar_class(class_name.as_ptr()) },
            0,
            "外部窗口类名 {external} 必须被放行"
        );
    }
    assert_eq!(
        unsafe { ffi::qb_sel_test_is_self_toolbar_class(std::ptr::null()) },
        0,
        "空类名不得命中自身悬浮条过滤"
    );
}

#[cfg(windows)]
#[test]
fn invisible_edit_selection_uses_real_retrieval_pipeline() {
    let edit_hwnd = unsafe { ffi::qb_sel_test_create_invisible_edit_window() };
    assert_ne!(edit_hwnd, 0, "创建隐形 EDIT 测试窗口失败");

    struct InvisibleWindowGuard(isize);
    impl Drop for InvisibleWindowGuard {
        fn drop(&mut self) {
            unsafe {
                ffi::qb_sel_test_destroy_invisible_edit_window(self.0);
            }
        }
    }
    let _window = InvisibleWindowGuard(edit_hwnd);

    let content = wide("你好 Quick Bar 世界 2026");
    assert_eq!(
        unsafe { ffi::qb_sel_test_set_edit_text(edit_hwnd, content.as_ptr()) },
        1,
        "写入隐形 EDIT 文本失败"
    );
    // UTF-16 range of "Quick Bar 世界" inside the mixed text.
    assert_eq!(
        unsafe { ffi::qb_sel_test_set_edit_selection(edit_hwnd, 3, 15) },
        1,
        "设置隐形 EDIT 选区失败"
    );

    let mut info = ffi::QbSelectionInfo::default();
    let mut error_message: *mut c_char = std::ptr::null_mut();
    let result = unsafe {
        ffi::qb_sel_test_read_window_selection(edit_hwnd, &mut info, &mut error_message)
    };
    let error = unsafe { take_error_string(error_message) };
    assert_eq!(result, 1, "真实取词管线未读取到选区文本: {error:?}");

    let selection = RawSelectionInfo {
        text: unsafe { borrowed_string(info.text) },
        program_name: unsafe { borrowed_string(info.program_name) },
        start_top: screen_point(info.start_top),
        start_bottom: screen_point(info.start_bottom),
        end_top: screen_point(info.end_top),
        end_bottom: screen_point(info.end_bottom),
        mouse_pos_start: screen_point(info.mouse_pos_start),
        mouse_pos_end: screen_point(info.mouse_pos_end),
        method: selection_method_from_i32(info.method),
        pos_level: position_level_from_i32(info.pos_level),
    };
    unsafe { ffi::qb_sel_selection_info_clear(&mut info) };

    assert_eq!(selection.text, "Quick Bar 世界", "取词文本必须精确匹配");
    assert_ne!(
        selection.method,
        SelectionMethod::Clipboard,
        "clipboardEnabled = false 时绝不可以使用剪贴板回退"
    );
    assert!(
        matches!(
            selection.method,
            SelectionMethod::Uia | SelectionMethod::Accessible
        ),
        "必须走真实 UIA / MSAA 读取路径，实际为 {:?}",
        selection.method
    );

    // An empty selection must not be reported as text.
    assert_eq!(
        unsafe { ffi::qb_sel_test_set_edit_selection(edit_hwnd, 0, 0) },
        1,
        "清空隐形 EDIT 选区失败"
    );
    let mut empty_info = ffi::QbSelectionInfo::default();
    let mut empty_error: *mut c_char = std::ptr::null_mut();
    let empty_result = unsafe {
        ffi::qb_sel_test_read_window_selection(edit_hwnd, &mut empty_info, &mut empty_error)
    };
    if empty_result == 1 {
        unsafe { ffi::qb_sel_selection_info_clear(&mut empty_info) };
    }
    let empty_error = unsafe { take_error_string(empty_error) };
    assert_eq!(empty_result, 0, "空选区不应取到文本: {empty_error:?}");
}

#[cfg(windows)]
#[test]
fn engine_start_reinstall_stop_and_drop() {
    use std::sync::Arc;
    use std::time::{Duration, Instant};

    let _serial = lock_engine_tests();
    let statuses = Arc::new(Mutex::new(Vec::<String>::new()));
    let status_sink = Arc::clone(&statuses);
    let engine = NativeSelectionEngine::start(SelectionConfig::windows_default(), move |event| {
        if let NativeSelectionEvent::Status(status) = event {
            status_sink.lock().unwrap().push(status);
        }
    })
    .expect("native selection engine should start");

    let deadline = Instant::now() + Duration::from_secs(5);
    while !statuses.lock().unwrap().iter().any(|status| status == "started") {
        assert!(Instant::now() < deadline, "did not receive the started status event");
        std::thread::sleep(Duration::from_millis(20));
    }

    engine.reinstall_hooks().expect("reinstall_hooks should succeed");
    engine.stop();
    drop(engine);

    // A drop-only lifecycle must also tear down cleanly.
    let second = NativeSelectionEngine::start(SelectionConfig::windows_default(), |_| {})
        .expect("second native selection engine should start");
    drop(second);
}

#[cfg(windows)]
#[test]
fn power_resume_and_session_unlock_reinstall_hooks() {
    use std::sync::Arc;
    use std::time::{Duration, Instant};

    // WM_POWERBROADCAST, PBT_APMRESUMEAUTOMATIC.
    const WM_POWERBROADCAST: u32 = 0x0218;
    const PBT_APMRESUMEAUTOMATIC: usize = 0x0012;
    // WM_WTSSESSION_CHANGE, WTS_SESSION_UNLOCK.
    const WM_WTSSESSION_CHANGE: u32 = 0x02B1;
    const WTS_SESSION_UNLOCK: usize = 0x0008;

    let _serial = lock_engine_tests();
    let statuses = Arc::new(Mutex::new(Vec::<String>::new()));
    let status_sink = Arc::clone(&statuses);
    let engine =
        NativeSelectionEngine::start(SelectionConfig::windows_default(), move |event| {
            if let NativeSelectionEvent::Status(status) = event {
                status_sink.lock().unwrap().push(status);
            }
        })
        .expect("native selection engine should start");

    fn reinstall_count(statuses: &Mutex<Vec<String>>) -> usize {
        statuses
            .lock()
            .unwrap()
            .iter()
            .filter(|status| status.as_str() == "hooks-reinstalled")
            .count()
    }

    fn wait_for_reinstalls(statuses: &Mutex<Vec<String>>, expected: usize) {
        let deadline = Instant::now() + Duration::from_secs(5);
        while reinstall_count(statuses) < expected {
            assert!(
                Instant::now() < deadline,
                "等待第 {expected} 次 hooks-reinstalled 状态超时，当前为 {}",
                reinstall_count(statuses)
            );
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    let raw_handle = {
        let guard = engine
            .handle
            .lock()
            .expect("native selection engine lock poisoned");
        guard
            .as_ref()
            .expect("native selection engine is stopped")
            .0
    };
    let hook_window = unsafe { ffi::qb_sel_test_engine_hook_window(raw_handle) };
    assert_ne!(hook_window, 0, "隐形钩子窗口句柄应存在");

    assert_eq!(
        unsafe {
            ffi::qb_sel_test_engine_post_hook_message(
                raw_handle,
                WM_POWERBROADCAST,
                PBT_APMRESUMEAUTOMATIC,
                0,
            )
        },
        1,
        "投递电源恢复消息失败"
    );
    wait_for_reinstalls(&statuses, 1);

    assert_eq!(
        unsafe {
            ffi::qb_sel_test_engine_post_hook_message(
                raw_handle,
                WM_WTSSESSION_CHANGE,
                WTS_SESSION_UNLOCK,
                0,
            )
        },
        1,
        "投递会话解锁消息失败"
    );
    wait_for_reinstalls(&statuses, 2);

    for expected in 3..=7 {
        engine.reinstall_hooks().expect("连续重装钩子失败");
        wait_for_reinstalls(&statuses, expected);
    }

    engine.stop();
    drop(engine);
}
