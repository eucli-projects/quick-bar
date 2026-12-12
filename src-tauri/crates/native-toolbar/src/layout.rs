//! Physical-pixel geometry and work-area placement for the native toolbar.
//!
//! Every visual constant is expressed in device-independent pixels (dp). At
//! 96 DPI one dp equals one physical pixel; other monitors scale linearly and
//! the scale factor is clamped to `[1.0, 4.0]`.

/// Transparent padding reserved around the capsule for the drop shadow.
pub const SHADOW_SPACE_DP: f32 = 12.0;
/// Capsule corner radius.
pub const CORNER_RADIUS_DP: f32 = 8.0;
/// Width of one button cell.
pub const BUTTON_WIDTH_DP: f32 = 28.0;
/// Height of the capsule (and of every button cell).
pub const BUTTON_HEIGHT_DP: f32 = 34.0;
/// Logical edge length of a rasterized icon.
pub const ICON_SIZE_DP: f32 = 20.0;
/// The capsule never gets narrower than this even with few/no buttons.
pub const MIN_SURFACE_WIDTH_DP: f32 = 160.0;
/// Distance between the selection anchor and the capsule.
pub const ANCHOR_MARGIN_DP: f32 = 10.0;
/// Text drawn inside the capsule when no buttons are registered.
pub const EMPTY_STATE_TEXT: &str = "暂无已注册按钮";

/// Rounds a dp value to physical pixels for the given scale factor.
pub fn dp_to_px(dp: f32, scale: f32) -> u32 {
    (dp * scale).round().max(0.0) as u32
}

/// Converts a monitor DPI value to a clamped scale factor.
pub fn scale_from_dpi(dpi: u32) -> f32 {
    (dpi as f32 / 96.0).clamp(1.0, 4.0)
}

/// A physical-pixel rectangle. Coordinates may be negative on secondary
/// monitors placed left of / above the primary monitor.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct WorkArea {
    pub left: i32,
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
}

impl WorkArea {
    pub fn new(left: i32, top: i32, right: i32, bottom: i32) -> Self {
        Self {
            left,
            top,
            right,
            bottom,
        }
    }

    pub fn width(self) -> i32 {
        // 物理坐标来自 Win32，理论上可能覆盖整个 i32 区间：饱和减法保证
        // 查询工作区尺寸本身绝不因极端多屏坐标溢出。
        self.right.saturating_sub(self.left)
    }

    pub fn height(self) -> i32 {
        self.bottom.saturating_sub(self.top)
    }
}

/// Fully resolved physical-pixel geometry of a toolbar window.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ToolbarLayout {
    /// Monitor scale factor used for this layout.
    pub scale: f32,
    /// Transparent shadow padding in physical pixels.
    pub shadow: u32,
    /// Capsule corner radius in physical pixels.
    pub corner_radius: u32,
    /// Button cell width in physical pixels.
    pub button_width: u32,
    /// Button cell (and capsule) height in physical pixels.
    pub button_height: u32,
    /// Rasterized icon edge length in physical pixels.
    pub icon_size: u32,
    /// Capsule width in physical pixels.
    pub surface_width: u32,
    /// Capsule height in physical pixels.
    pub surface_height: u32,
    /// Total window width (capsule plus shadow padding on both sides).
    pub window_width: u32,
    /// Total window height (capsule plus shadow padding on both sides).
    pub window_height: u32,
}

impl ToolbarLayout {
    /// Computes the window and capsule geometry for `button_count` buttons.
    pub fn for_button_count(button_count: usize, scale: f32) -> Self {
        let scale = scale.clamp(1.0, 4.0);
        let shadow = dp_to_px(SHADOW_SPACE_DP, scale);
        let button_width = dp_to_px(BUTTON_WIDTH_DP, scale);
        let button_height = dp_to_px(BUTTON_HEIGHT_DP, scale);
        let icon_size = dp_to_px(ICON_SIZE_DP, scale);
        // 按钮区宽度按「每格物理像素」累加，而不是先乘 dp 再统一取整：
        // 自定义 DPI（如 110%）下两者可能差 1-2px，统一累加才能保证
        // button_rect / hit_test / surface_width 三者的几何范围完全一致。
        let buttons_width = (button_count as u64)
            .saturating_mul(button_width as u64)
            .min(u32::MAX as u64) as u32;
        let surface_width = dp_to_px(MIN_SURFACE_WIDTH_DP, scale).max(buttons_width);
        let surface_height = button_height;
        Self {
            scale,
            shadow,
            corner_radius: dp_to_px(CORNER_RADIUS_DP, scale),
            button_width,
            button_height,
            icon_size,
            surface_width,
            surface_height,
            window_width: surface_width.saturating_add(shadow * 2),
            window_height: surface_height.saturating_add(shadow * 2),
        }
    }

    /// Physical-pixel rectangle of the capsule relative to the window origin.
    pub fn surface_rect(&self) -> (i32, i32, u32, u32) {
        (
            self.shadow as i32,
            self.shadow as i32,
            self.surface_width,
            self.surface_height,
        )
    }

    /// Physical-pixel rectangle of button `index` relative to the window
    /// origin, or `None` when the index does not exist.
    pub fn button_rect(&self, index: usize, button_count: usize) -> Option<(i32, i32, u32, u32)> {
        if index >= button_count {
            return None;
        }
        let x = self.shadow as i32 + index as i32 * self.button_width as i32;
        Some((x, self.shadow as i32, self.button_width, self.button_height))
    }

    /// Returns the button index under a window client point. Points inside the
    /// shadow padding, outside the capsule, or in the unused flexible area to
    /// the right of the last button do not hit anything.
    pub fn hit_test(&self, x: i32, y: i32, button_count: usize) -> Option<usize> {
        let surface_x = self.shadow as i32;
        let surface_y = self.shadow as i32;
        let surface_right = surface_x + self.surface_width as i32;
        let surface_bottom = surface_y + self.surface_height as i32;
        if x < surface_x || x >= surface_right || y < surface_y || y >= surface_bottom {
            return None;
        }
        let offset = x - surface_x;
        let index = (offset / self.button_width as i32) as usize;
        if index < button_count {
            Some(index)
        } else {
            None
        }
    }
}

/// Places the toolbar window in physical screen coordinates.
///
/// `anchor_x` / `anchor_y` are the selection anchor in physical screen pixels.
/// The shadow padding is subtracted first so that the capsule, not the window
/// frame, starts near the anchor. The result is clamped to `work_area`, which
/// may legitimately live in negative coordinates on secondary monitors.
pub fn place_window(
    anchor_x: i32,
    anchor_y: i32,
    layout: &ToolbarLayout,
    work_area: WorkArea,
) -> (i32, i32) {
    let shadow = layout.shadow as i32;
    let margin = dp_to_px(ANCHOR_MARGIN_DP, layout.scale) as i32;
    // 锚点可能来自任意多屏坐标（含极端越界值）：所有位移使用饱和运算，
    // 保证放置过程绝不因 i32 溢出 panic。
    let origin_anchor_x = anchor_x.saturating_sub(shadow);
    let origin_anchor_y = anchor_y.saturating_sub(shadow);
    let window_width = layout.window_width as i32;
    let window_height = layout.window_height as i32;

    let mut x = origin_anchor_x.saturating_add(margin);
    let mut y = origin_anchor_y.saturating_add(margin);

    if work_area.width() <= window_width {
        x = work_area.left;
    } else {
        x = x.clamp(work_area.left, work_area.right.saturating_sub(window_width));
    }

    if work_area.height() <= window_height {
        y = work_area.top;
    } else {
        let max_y = work_area.bottom.saturating_sub(window_height);
        if y > max_y {
            let above_y = origin_anchor_y
                .saturating_sub(window_height)
                .saturating_sub(margin);
            y = above_y.clamp(work_area.top, max_y);
        }
        // Anchors on (or above) the work-area top edge compute a negative
        // origin; keep the window fully inside the work area.
        y = y.max(work_area.top);
    }

    (x, y)
}

/// Queries the work area and DPI of the monitor containing the anchor point.
///
/// DPI failure falls back to 96 DPI. If Win32 cannot report a monitor at all,
/// the virtual screen rectangle is used so the toolbar still has sane bounds.
#[cfg(windows)]
pub fn monitor_work_area_and_scale(anchor_x: i32, anchor_y: i32) -> (WorkArea, f32) {
    use windows::Win32::Foundation::POINT;
    use windows::Win32::Graphics::Gdi::{
        GetMonitorInfoW, MonitorFromPoint, MONITORINFO, MONITOR_DEFAULTTONEAREST,
    };
    use windows::Win32::UI::HiDpi::{GetDpiForMonitor, MDT_EFFECTIVE_DPI};
    use windows::Win32::UI::WindowsAndMessaging::{
        GetSystemMetrics, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN,
        SM_YVIRTUALSCREEN,
    };

    let point = POINT {
        x: anchor_x,
        y: anchor_y,
    };
    let monitor = unsafe { MonitorFromPoint(point, MONITOR_DEFAULTTONEAREST) };
    let mut info = MONITORINFO {
        cbSize: std::mem::size_of::<MONITORINFO>() as u32,
        ..Default::default()
    };
    let has_monitor = unsafe { GetMonitorInfoW(monitor, &mut info) }.as_bool();

    let work_area = if has_monitor {
        WorkArea::new(
            info.rcWork.left,
            info.rcWork.top,
            info.rcWork.right,
            info.rcWork.bottom,
        )
    } else {
        let left = unsafe { GetSystemMetrics(SM_XVIRTUALSCREEN) };
        let top = unsafe { GetSystemMetrics(SM_YVIRTUALSCREEN) };
        let width = unsafe { GetSystemMetrics(SM_CXVIRTUALSCREEN) };
        let height = unsafe { GetSystemMetrics(SM_CYVIRTUALSCREEN) };
        WorkArea::new(left, top, left + width, top + height)
    };

    let mut dpi_x = 96u32;
    let mut dpi_y = 96u32;
    let dpi = if has_monitor
        && unsafe { GetDpiForMonitor(monitor, MDT_EFFECTIVE_DPI, &mut dpi_x, &mut dpi_y) }.is_ok()
    {
        dpi_x
    } else {
        96
    };

    (work_area, scale_from_dpi(dpi))
}

#[cfg(test)]
mod tests {
    use proptest::prelude::*;

    use super::*;

    fn layout(button_count: usize, scale: f32) -> ToolbarLayout {
        ToolbarLayout::for_button_count(button_count, scale)
    }

    #[test]
    fn zero_buttons_uses_minimum_surface_width() {
        let geometry = layout(0, 1.0);
        assert_eq!(geometry.surface_width, 160);
        assert_eq!(geometry.surface_height, 34);
        assert_eq!(geometry.window_width, 184);
        assert_eq!(geometry.window_height, 58);
        assert_eq!(geometry.shadow, 12);
        assert_eq!(geometry.corner_radius, 8);
        assert_eq!(geometry.button_width, 28);
        assert_eq!(geometry.button_height, 34);
        assert_eq!(geometry.icon_size, 20);
    }

    #[test]
    fn one_and_three_buttons_stay_at_minimum_width() {
        for count in [1, 3] {
            let geometry = layout(count, 1.0);
            assert_eq!(geometry.surface_width, 160, "count={count}");
            assert_eq!(geometry.window_width, 184, "count={count}");
        }
    }

    #[test]
    fn ten_buttons_expand_surface_width() {
        let geometry = layout(10, 1.0);
        assert_eq!(geometry.surface_width, 280);
        assert_eq!(geometry.window_width, 304);
        let last = geometry.button_rect(9, 10).unwrap();
        assert_eq!(last, (12 + 9 * 28, 12, 28, 34));
        assert_eq!(geometry.button_rect(10, 10), None);
    }

    #[test]
    fn dpi_scaling_produces_physical_pixels() {
        let expected: [(f32, u32, u32, u32, u32, u32); 4] = [
            (1.0, 12, 160, 184, 28, 20),
            (1.25, 15, 200, 230, 35, 25),
            (1.5, 18, 240, 276, 42, 30),
            (2.0, 24, 320, 368, 56, 40),
        ];
        for (scale, shadow, surface, window, button, icon) in expected {
            let geometry = layout(3, scale);
            assert_eq!(geometry.shadow, shadow, "scale={scale}");
            assert_eq!(geometry.surface_width, surface, "scale={scale}");
            assert_eq!(geometry.window_width, window, "scale={scale}");
            assert_eq!(geometry.button_width, button, "scale={scale}");
            assert_eq!(geometry.icon_size, icon, "scale={scale}");
        }
    }

    #[test]
    fn dpi_hit_testing_uses_scaled_button_cells() {
        let geometry = layout(3, 1.5);
        // 18px shadow padding, 42px button cells.
        assert_eq!(geometry.hit_test(17, 20, 3), None);
        assert_eq!(geometry.hit_test(18, 20, 3), Some(0));
        assert_eq!(geometry.hit_test(59, 20, 3), Some(0));
        assert_eq!(geometry.hit_test(60, 20, 3), Some(1));
        assert_eq!(geometry.hit_test(101, 20, 3), Some(1));
        assert_eq!(geometry.hit_test(102, 20, 3), Some(2));
        assert_eq!(geometry.hit_test(143, 20, 3), Some(2));
        assert_eq!(geometry.hit_test(144, 20, 3), None);
        assert_eq!(geometry.hit_test(200, 20, 3), None);
        assert_eq!(geometry.hit_test(60, 17, 3), None);
        assert_eq!(geometry.hit_test(60, 18, 3), Some(1));
        assert_eq!(geometry.hit_test(60, 68, 3), Some(1));
        assert_eq!(geometry.hit_test(60, 69, 3), None);
    }

    #[test]
    fn dpi_hit_testing_matches_scaled_cells_at_common_scales() {
        for scale in [1.0_f32, 1.25, 1.5, 2.0] {
            let geometry = layout(10, scale);
            let (x, y, width, height) = geometry.button_rect(4, 10).unwrap();
            assert_eq!(geometry.hit_test(x, y, 10), Some(4), "scale={scale}");
            assert_eq!(
                geometry.hit_test(x + width as i32 - 1, y + height as i32 - 1, 10),
                Some(4),
                "scale={scale}"
            );
            assert_eq!(
                geometry.hit_test(x + width as i32, y, 10),
                Some(5),
                "scale={scale}"
            );
            assert_eq!(
                geometry.hit_test(x, y + height as i32, 10),
                None,
                "scale={scale}"
            );
            assert_eq!(
                geometry.hit_test(geometry.shadow as i32 - 1, y, 10),
                None,
                "scale={scale}"
            );
        }
    }

    #[test]
    fn empty_button_list_never_hits() {
        let geometry = layout(0, 1.0);
        assert_eq!(geometry.hit_test(50, 30, 0), None);
        assert_eq!(geometry.hit_test(10, 30, 0), None);
    }

    #[test]
    fn places_below_anchor_with_margin() {
        let geometry = layout(3, 1.0);
        let (x, y) = place_window(400, 300, &geometry, WorkArea::new(0, 0, 1920, 1040));
        // anchor - shadow + margin = 400 - 12 + 10, same for y.
        assert_eq!((x, y), (398, 298));
    }

    #[test]
    fn clamps_to_right_edge() {
        let geometry = layout(10, 1.0);
        let work_area = WorkArea::new(0, 0, 1920, 1040);
        let (x, y) = place_window(1900, 300, &geometry, work_area);
        assert_eq!(x, 1920 - 304);
        assert_eq!(y, 298);
    }

    #[test]
    fn flips_above_anchor_near_bottom_edge() {
        let geometry = layout(3, 1.0);
        let work_area = WorkArea::new(0, 0, 1920, 1040);
        // Default y = 1030 - 12 + 10 = 1028 > 1040 - 58 = 982, so flip above.
        let (x, y) = place_window(400, 1030, &geometry, work_area);
        assert_eq!(x, 398);
        // 1030 - 12 - 58 - 10 = 950.
        assert_eq!(y, 950);
        assert!(y + geometry.window_height as i32 <= work_area.bottom);
    }

    #[test]
    fn flip_above_is_clamped_to_work_area_top() {
        let geometry = layout(3, 1.0);
        let work_area = WorkArea::new(0, 0, 1920, 100);
        // Default y = 60 - 12 + 10 = 58 exceeds 100 - 58 = 42, so the
        // toolbar flips above; above_y = 60 - 12 - 58 - 10 = -20 clamps to 0.
        let (x, y) = place_window(400, 60, &geometry, work_area);
        assert_eq!(x, 398);
        assert_eq!(y, 0);
    }

    #[test]
    fn negative_coordinate_secondary_monitor_is_supported() {
        let geometry = layout(3, 2.0);
        let work_area = WorkArea::new(-1920, -200, 0, 840);
        // window is 368x116; anchor at the far right/bottom of the secondary screen.
        // Default y = 800 - 24 + 20 = 796 exceeds 840 - 116 = 724, so it
        // flips above: 776 - 116 - 20 = 640.
        let (x, y) = place_window(-20, 800, &geometry, work_area);
        assert_eq!(x, -368);
        assert_eq!(y, 640);
        assert!(x >= work_area.left);
        assert!(x + geometry.window_width as i32 <= work_area.right);
    }

    #[test]
    fn oversized_window_pins_to_work_area_origin() {
        let geometry = layout(3, 1.0);
        let work_area = WorkArea::new(50, 60, 150, 100);
        let (x, y) = place_window(120, 90, &geometry, work_area);
        assert_eq!(x, 50);
        assert_eq!(y, 60);
    }

    #[test]
    fn anchor_at_work_area_top_is_clamped_inside() {
        let geometry = layout(3, 1.0);
        let work_area = WorkArea::new(0, 0, 1920, 1040);
        // origin y = 0 - 12 + 10 = -2, which must not stay above the work area.
        let (x, y) = place_window(400, 0, &geometry, work_area);
        assert_eq!(x, 398);
        assert_eq!(y, work_area.top);
        assert!(y + geometry.window_height as i32 <= work_area.bottom);
    }

    #[test]
    fn anchor_above_work_area_top_is_clamped_inside() {
        let geometry = layout(3, 1.0);
        let work_area = WorkArea::new(0, 0, 1920, 1040);
        let (_, y) = place_window(400, -120, &geometry, work_area);
        assert_eq!(y, work_area.top);
    }

    #[test]
    fn negative_secondary_monitor_anchor_at_or_above_top_is_clamped_inside() {
        let geometry = layout(3, 2.0);
        let work_area = WorkArea::new(-1920, -200, 0, 840);
        for anchor_y in [work_area.top, work_area.top - 200] {
            let (x, y) = place_window(-20, anchor_y, &geometry, work_area);
            assert_eq!(x, -368);
            assert_eq!(
                y, work_area.top,
                "anchor_y={anchor_y} 必须夹取到负坐标副屏工作区上沿"
            );
            assert!(y + geometry.window_height as i32 <= work_area.bottom);
        }
    }

    #[test]
    fn scale_is_clamped() {
        assert_eq!(scale_from_dpi(72), 1.0);
        assert_eq!(scale_from_dpi(96), 1.0);
        assert_eq!(scale_from_dpi(120), 1.25);
        assert_eq!(scale_from_dpi(600), 4.0);
        assert_eq!(layout(3, 0.5).scale, 1.0);
        assert_eq!(layout(3, 8.0).scale, 4.0);
    }

    proptest! {
        #![proptest_config(ProptestConfig { failure_persistence: None, ..ProptestConfig::default() })]

        #[test]
        fn geometry_is_consistent_for_any_button_count_and_scale(
            button_count in 0usize..=64,
            scale in 1.0f32..=4.0f32,
        ) {
            let geometry = layout(button_count, scale);
            prop_assert_eq!(
                geometry.window_width,
                geometry.surface_width + geometry.shadow * 2
            );
            prop_assert_eq!(
                geometry.window_height,
                geometry.surface_height + geometry.shadow * 2
            );
            prop_assert!(geometry.surface_width >= geometry.button_width * button_count as u32);
            prop_assert!(geometry.button_width > 0);
            prop_assert!(geometry.button_height > 0);
            prop_assert!(geometry.shadow > 0);
            prop_assert_eq!(
                geometry.surface_rect(),
                (geometry.shadow as i32, geometry.shadow as i32, geometry.surface_width, geometry.surface_height)
            );
        }

        #[test]
        fn every_button_rect_corner_and_center_hits_its_index(
            button_count in 0usize..=48,
            index in 0usize..=48,
            scale in 1.0f32..=4.0f32,
        ) {
            let geometry = layout(button_count, scale);
            if index >= button_count {
                prop_assert_eq!(geometry.button_rect(index, button_count), None);
                return Ok(());
            }
            let (x, y, width, height) = geometry.button_rect(index, button_count).unwrap();
            let x2 = x + width as i32 - 1;
            let y2 = y + height as i32 - 1;
            let center_x = x + width as i32 / 2;
            let center_y = y + height as i32 / 2;
            for (px, py) in [(x, y), (x2, y), (x, y2), (x2, y2), (center_x, center_y)] {
                prop_assert_eq!(
                    geometry.hit_test(px, py, button_count),
                    Some(index),
                    "point=({}, {}) scale={} count={}",
                    px,
                    py,
                    scale,
                    button_count
                );
            }
            if geometry.shadow > 0 {
                prop_assert_eq!(
                    geometry.hit_test(geometry.shadow as i32 - 1, y, button_count),
                    None,
                    "阴影区不得命中按钮"
                );
            }
            prop_assert_eq!(geometry.hit_test(x, y + height as i32, button_count), None);
            if index + 1 == button_count {
                let surface_right = geometry.shadow as i32 + geometry.surface_width as i32;
                prop_assert!(x + width as i32 <= surface_right);
                prop_assert_eq!(geometry.hit_test(x + width as i32, y, button_count), None);
                prop_assert_eq!(geometry.hit_test(surface_right, y, button_count), None);
            }
        }

        #[test]
        fn placement_never_escapes_work_area_for_any_anchor(
            anchor_x in any::<i32>(),
            anchor_y in any::<i32>(),
            left in any::<i32>(),
            top in any::<i32>(),
            width in 1i32..=100_000,
            height in 1i32..=100_000,
            button_count in 0usize..=64,
            scale in 1.0f32..=4.0f32,
        ) {
            let right = left.saturating_add(width);
            let bottom = top.saturating_add(height);
            if right <= left || bottom <= top {
                return Ok(());
            }
            let work_area = WorkArea::new(left, top, right, bottom);
            let geometry = layout(button_count, scale);
            let (x, y) = place_window(anchor_x, anchor_y, &geometry, work_area);
            let window_width = geometry.window_width as i32;
            let window_height = geometry.window_height as i32;

            if work_area.width() <= window_width {
                prop_assert_eq!(x, work_area.left);
            } else {
                prop_assert!(x >= work_area.left);
                prop_assert!(x <= work_area.right - window_width);
                prop_assert!(x + window_width <= work_area.right);
            }
            if work_area.height() <= window_height {
                prop_assert_eq!(y, work_area.top);
            } else {
                prop_assert!(y >= work_area.top);
                prop_assert!(y <= work_area.bottom - window_height);
                prop_assert!(y + window_height <= work_area.bottom);
            }
        }

        #[test]
        fn oversized_work_area_pins_window_to_its_origin(
            anchor_x in any::<i32>(),
            anchor_y in any::<i32>(),
            left in -50_000i32..50_000,
            top in -50_000i32..50_000,
            button_count in 0usize..=64,
            scale in 1.0f32..=4.0f32,
        ) {
            let geometry = layout(button_count, scale);
            let work_area = WorkArea::new(
                left,
                top,
                left + geometry.window_width as i32 - 1,
                top + geometry.window_height as i32 - 1,
            );
            let (x, y) = place_window(anchor_x, anchor_y, &geometry, work_area);
            prop_assert_eq!(x, work_area.left);
            prop_assert_eq!(y, work_area.top);
        }
    }
}
