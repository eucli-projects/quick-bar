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
