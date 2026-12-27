use std::time::Instant;

use windows::Win32::UI::WindowsAndMessaging::{
    GetForegroundWindow, IsWindowVisible, GWL_EXSTYLE,
};

use super::*;
use crate::IconBitmap;

struct NoIconRasterizer;

impl IconRasterizer for NoIconRasterizer {
    fn rasterize(
        &self,
        _icon_id: &str,
        _seed: &str,
        _size_px: u32,
        _color_rgba: [u8; 4],
    ) -> Option<IconBitmap> {
        None
    }
}

fn toolbar_button(index: usize) -> ToolbarButtonItem {
    ToolbarButtonItem {
        id: format!("btn-{index}"),
        title: format!("按钮 {index}"),
        icon: if index.is_multiple_of(2) {
            "sparkles".to_string()
        } else {
            "translate".to_string()
        },
        seed: format!("seed-{index}"),
    }
}

fn toolbar_buttons(count: usize) -> Vec<ToolbarButtonItem> {
    (0..count).map(toolbar_button).collect()
}

fn make_lparam(x: i32, y: i32) -> LPARAM {
    LPARAM(((x as u16 as u32) | ((y as u16 as u32) << 16)) as isize)
}

fn hwnd_of(controller: &NativeToolbarController) -> HWND {
    let raw = controller.hwnd_raw();
    assert_ne!(raw, 0, "原生浮动条窗口句柄应已发布");
    HWND(raw as *mut core::ffi::c_void)
}

fn send(hwnd: HWND, message: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    unsafe { SendMessageW(hwnd, message, wparam, lparam) }
}

fn wait_until(what: &str, mut condition: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(2);
    while !condition() {
        assert!(Instant::now() < deadline, "等待{what}超时");
        thread::sleep(Duration::from_millis(5));
    }
}

fn is_natively_visible(hwnd: HWND) -> bool {
    unsafe { IsWindowVisible(hwnd) }.as_bool()
}

#[derive(Clone, Default)]
struct EventLog(Arc<Mutex<Vec<ToolbarUiEvent>>>);

impl EventLog {
    fn recorder(&self) -> impl Fn(ToolbarUiEvent) + Send + Sync + 'static {
        let events = Arc::clone(&self.0);
        move |event| {
            events
                .lock()
                .expect("原生浮动条事件日志锁定失败")
                .push(event);
        }
    }

    fn take(&self) -> Vec<ToolbarUiEvent> {
        std::mem::take(&mut *self.0.lock().expect("原生浮动条事件日志锁定失败"))
    }
}

fn click_point(hwnd: HWND, x: i32, y: i32) {
    send(hwnd, WM_MOUSEMOVE, WPARAM(0), make_lparam(x, y));
    send(hwnd, WM_LBUTTONDOWN, WPARAM(1), make_lparam(x, y));
    send(hwnd, WM_LBUTTONUP, WPARAM(0), make_lparam(x, y));
}

fn button_center(layout: &ToolbarLayout, index: usize, count: usize) -> (i32, i32) {
    let (x, y, width, height) = layout.button_rect(index, count).expect("按钮几何应存在");
    (x + width as i32 / 2, y + height as i32 / 2)
}

fn show_and_expect_visible(
    controller: &NativeToolbarController,
    request: ToolbarShowRequest,
) -> ToolbarBounds {
    let bounds = controller.show(request).expect("隐形显示原生浮动条失败");
    assert!(controller.is_visible());
    assert_eq!(controller.current_bounds(), Some(bounds));
    bounds
}

fn assert_bounds_are_legal(
    controller: &NativeToolbarController,
    bounds: ToolbarBounds,
    count: usize,
    anchor_x: i32,
    anchor_y: i32,
    context: &str,
) {
    let (work_area, scale) = layout::monitor_work_area_and_scale(anchor_x, anchor_y);
    let expected = ToolbarLayout::for_button_count(count, scale);
    assert_eq!(bounds.width, expected.window_width, "{context}: 宽度不合法");
    assert_eq!(
        bounds.height, expected.window_height,
        "{context}: 高度不合法"
    );
    assert!(
        bounds.x >= work_area.left && bounds.y >= work_area.top,
        "{context}: 窗口越出工作区左上边界 bounds={bounds:?} work_area={work_area:?} anchor=({anchor_x},{anchor_y})"
    );
    if expected.window_width <= work_area.width() as u32 {
        assert!(
            bounds.x + expected.window_width as i32 <= work_area.right,
            "{context}: 窗口越出工作区右边界"
        );
    }
    if expected.window_height <= work_area.height() as u32 {
        assert!(
            bounds.y + expected.window_height as i32 <= work_area.bottom,
            "{context}: 窗口越出工作区下边界"
        );
    }
    assert!(
        controller.contains_point(
            bounds.x + bounds.width as i32 / 2,
            bounds.y + bounds.height as i32 / 2,
        ),
        "{context}: 胶囊中心应命中浮动条"
    );
}

#[test]
fn controller_starts_hidden_and_shuts_down_cleanly() {
    let controller =
        NativeToolbarController::new(Arc::new(NoIconRasterizer), |_| {}).unwrap();
    controller.set_test_invisible(true);
    assert!(!controller.is_visible());
    assert!(controller.current_bounds().is_none());
    assert!(!controller.contains_point(0, 0));
    assert_ne!(controller.hwnd_raw(), 0);
    controller.hide().unwrap();
    controller.hide().unwrap();
    controller.shutdown();
    controller.shutdown();
    assert_eq!(controller.hwnd_raw(), 0);
}

#[test]
fn show_returns_bounds_then_hide_clears_state() {
    let controller =
        NativeToolbarController::new(Arc::new(NoIconRasterizer), |_| {}).unwrap();
    controller.set_test_invisible(true);
    let bounds = controller
        .show(ToolbarShowRequest {
            selected_text: "hello".to_string(),
            anchor_x: 120,
            anchor_y: 120,
            buttons: Vec::new(),
        })
        .unwrap();
    assert!(controller.is_visible());
    assert_eq!(controller.current_bounds(), Some(bounds));
    assert!(bounds.width >= 184);
    assert!(controller.contains_point(bounds.x + 10, bounds.y + 10));
    assert!(!controller.contains_point(bounds.x - 100, bounds.y - 100));

    controller.hide().unwrap();
    assert!(!controller.is_visible());
    assert!(controller.current_bounds().is_none());
    controller.shutdown();
}

#[test]
fn invisible_show_never_steals_focus_and_keeps_native_styles() {
    let controller =
        NativeToolbarController::new(Arc::new(NoIconRasterizer), |_| {}).unwrap();
    controller.set_test_invisible(true);
    let hwnd = hwnd_of(&controller);
    let foreground_before = unsafe { GetForegroundWindow() };

    show_and_expect_visible(
        &controller,
        ToolbarShowRequest {
            selected_text: "hello".to_string(),
            anchor_x: 320,
            anchor_y: 240,
            buttons: toolbar_buttons(3),
        },
    );

    let foreground_after = unsafe { GetForegroundWindow() };
    assert_eq!(
        foreground_after, foreground_before,
        "隐形显示原生浮动条不得改变前台窗口"
    );

    let ex_style = unsafe { GetWindowLongPtrW(hwnd, GWL_EXSTYLE) } as u32;
    for (flag, name) in [
        (WS_EX_NOACTIVATE.0, "WS_EX_NOACTIVATE"),
        (WS_EX_TOOLWINDOW.0, "WS_EX_TOOLWINDOW"),
        (WS_EX_TOPMOST.0, "WS_EX_TOPMOST"),
        (WS_EX_LAYERED.0, "WS_EX_LAYERED"),
    ] {
        assert_eq!(ex_style & flag, flag, "原生浮动条缺少样式 {name}");
    }

    let activation = send(hwnd, WM_MOUSEACTIVATE, WPARAM(0), LPARAM(0));
    assert_eq!(
        activation.0, MA_NOACTIVATE as isize,
        "WM_MOUSEACTIVATE 必须返回 MA_NOACTIVATE"
    );

    controller.shutdown();
    assert_eq!(controller.hwnd_raw(), 0);
}

#[test]
fn invisible_toolbar_uses_real_win32_visibility() {
    let controller =
        NativeToolbarController::new(Arc::new(NoIconRasterizer), |_| {}).unwrap();
    controller.set_test_invisible(true);
    let hwnd = hwnd_of(&controller);

    show_and_expect_visible(
        &controller,
        ToolbarShowRequest {
            selected_text: "visible".to_string(),
            anchor_x: 200,
            anchor_y: 200,
            buttons: Vec::new(),
        },
    );
    assert!(is_natively_visible(hwnd), "show() 后原生窗口应可见");

    controller.hide().unwrap();
    wait_until("原生窗口隐藏", || !is_natively_visible(hwnd));
    assert!(!controller.is_visible());
    assert!(controller.current_bounds().is_none());

    controller.shutdown();
}

#[test]
fn real_messages_drive_clicks_drag_cancel_and_empty_areas() {
    let events = EventLog::default();
    let recorder = events.recorder();
    let controller = NativeToolbarController::new(Arc::new(NoIconRasterizer), recorder)
        .expect("创建隐形原生浮动条失败");
    controller.set_test_invisible(true);
    let hwnd = hwnd_of(&controller);

    let (anchor_x, anchor_y) = (400, 300);
    let (_work_area, scale) = layout::monitor_work_area_and_scale(anchor_x, anchor_y);
    let layout = ToolbarLayout::for_button_count(3, scale);
    show_and_expect_visible(
        &controller,
        ToolbarShowRequest {
            selected_text: "Quick Bar 世界".to_string(),
            anchor_x,
            anchor_y,
            buttons: toolbar_buttons(3),
        },
    );
    assert!(events.take().is_empty(), "显示浮动条本身不得触发点击事件");

    let (x0, y0) = button_center(&layout, 0, 3);
    click_point(hwnd, x0, y0);
    assert_eq!(
        events.take(),
        vec![ToolbarUiEvent::ButtonClicked {
            button_id: "btn-0".to_string(),
            selected_text: "Quick Bar 世界".to_string(),
            anchor_x,
            anchor_y,
        }],
        "按钮 0 的点击事件不匹配"
    );

    let (x2, y2) = button_center(&layout, 2, 3);
    click_point(hwnd, x2, y2);
    assert_eq!(
        events.take(),
        vec![ToolbarUiEvent::ButtonClicked {
            button_id: "btn-2".to_string(),
            selected_text: "Quick Bar 世界".to_string(),
            anchor_x,
            anchor_y,
        }],
        "按钮 2 的点击事件不匹配"
    );

    // 按下按钮 0 后拖到按钮 1 松开：不得触发点击。
    let (x1, y1) = button_center(&layout, 1, 3);
    send(hwnd, WM_MOUSEMOVE, WPARAM(0), make_lparam(x0, y0));
    send(hwnd, WM_LBUTTONDOWN, WPARAM(1), make_lparam(x0, y0));
    send(hwnd, WM_MOUSEMOVE, WPARAM(1), make_lparam(x1, y1));
    send(hwnd, WM_LBUTTONUP, WPARAM(0), make_lparam(x1, y1));
    assert!(events.take().is_empty(), "拖离按钮后松开不得触发点击事件");

    // 1 个按钮触发 160dp 保底宽度，点击按钮右侧空白区域不得触发。
    let one_layout = ToolbarLayout::for_button_count(1, scale);
    show_and_expect_visible(
        &controller,
        ToolbarShowRequest {
            selected_text: "Quick Bar 世界".to_string(),
            anchor_x,
            anchor_y,
            buttons: toolbar_buttons(1),
        },
    );
    let blank_x = one_layout.shadow as i32
        + (one_layout.button_width + one_layout.surface_width) as i32 / 2;
    let blank_y = one_layout.shadow as i32 + one_layout.surface_height as i32 / 2;
    click_point(hwnd, blank_x, blank_y);
    assert!(events.take().is_empty(), "保底空白区域不得触发点击事件");

    // 0 按钮空状态，点击胶囊中央不得触发。
    let empty_layout = ToolbarLayout::for_button_count(0, scale);
    show_and_expect_visible(
        &controller,
        ToolbarShowRequest {
            selected_text: "Quick Bar 世界".to_string(),
            anchor_x,
            anchor_y,
            buttons: Vec::new(),
        },
    );
    let empty_x = empty_layout.shadow as i32 + empty_layout.surface_width as i32 / 2;
    let empty_y = empty_layout.shadow as i32 + empty_layout.surface_height as i32 / 2;
    click_point(hwnd, empty_x, empty_y);
    assert!(events.take().is_empty(), "空状态胶囊不得触发点击事件");

    send(hwnd, WM_MOUSELEAVE, WPARAM(0), LPARAM(0));
    controller.hide().unwrap();
    controller.shutdown();
}

#[test]
fn twenty_round_invisible_state_cycle_stays_clean() {
    let controller =
        NativeToolbarController::new(Arc::new(NoIconRasterizer), |_| {}).unwrap();
    controller.set_test_invisible(true);
    let hwnd = hwnd_of(&controller);
    let (primary_area, _) = layout::monitor_work_area_and_scale(0, 0);
    // 负坐标锚点用于覆盖位于主屏左侧的副屏坐标，并分别落在该工作区
    // 上沿与上沿之外的负值区域；右下角锚点覆盖边缘翻转与夹取。
    let negative_x = primary_area.left - 400;
    let (negative_area, _) =
        layout::monitor_work_area_and_scale(negative_x, primary_area.top);
    let negative_top_anchor = (negative_x, negative_area.top);
    let negative_above_top_anchor = (negative_x, negative_area.top - 400);
    let edge_anchor = (primary_area.right - 1, primary_area.bottom - 1);

    for round in 0..20 {
        let (anchor_x, anchor_y) = match round % 4 {
            0 => negative_top_anchor,
            2 => negative_above_top_anchor,
            _ => edge_anchor,
        };
        for count in [0usize, 1, 3, 12] {
            let bounds = show_and_expect_visible(
                &controller,
                ToolbarShowRequest {
                    selected_text: format!("round-{round}-count-{count}"),
                    anchor_x,
                    anchor_y,
                    buttons: toolbar_buttons(count),
                },
            );
            assert_bounds_are_legal(
                &controller,
                bounds,
                count,
                anchor_x,
                anchor_y,
                &format!("round={round} count={count}"),
            );
        }

        // hide -> show：隐藏后必须能够再次隐形弹出。
        controller.hide().unwrap();
        wait_until("压测轮次隐藏", || {
            !controller.is_visible() && !is_natively_visible(hwnd)
        });
        let bounds = show_and_expect_visible(
            &controller,
            ToolbarShowRequest {
                selected_text: format!("round-{round}-reshow"),
                anchor_x,
                anchor_y,
                buttons: toolbar_buttons(3),
            },
        );
        assert_bounds_are_legal(
            &controller,
            bounds,
            3,
            anchor_x,
            anchor_y,
            &format!("round={round} reshow"),
        );
    }

    controller.hide().unwrap();
    wait_until("最终隐藏", || {
        !controller.is_visible() && !is_natively_visible(hwnd)
    });
    controller.shutdown();
    assert_eq!(controller.hwnd_raw(), 0, "shutdown() 后窗口句柄应被清空");
}
