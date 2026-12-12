//! Software rendering of the toolbar into a premultiplied RGBA pixmap.

use tiny_skia::{
    Color, FillRule, Mask, Paint, Path, PathBuilder, Pixmap, PixmapPaint, PixmapRef, Rect,
    Transform,
};

use crate::layout::{dp_to_px, ToolbarLayout, EMPTY_STATE_TEXT};
use crate::{IconRasterizer, ToolbarButtonItem};

/// Capsule background: `#FFFFFF`.
pub(crate) const SURFACE_COLOR: [u8; 4] = [255, 255, 255, 255];
/// Hovered button cell background: `#F1F5F9`.
pub(crate) const HOVER_COLOR: [u8; 4] = [241, 245, 249, 255];
/// Normal icon color: `#111827`.
pub(crate) const ICON_COLOR: [u8; 4] = [17, 24, 39, 255];
/// Hovered icon color: `#4F7F64`.
pub(crate) const ICON_HOVER_COLOR: [u8; 4] = [79, 127, 100, 255];
/// Empty-state prompt color: `#64748B`.
pub(crate) const EMPTY_TEXT_COLOR: [u8; 4] = [100, 116, 139, 255];
/// Drop shadow color: `rgba(15, 23, 42, 0.16)`.
const SHADOW_COLOR: [u8; 4] = [15, 23, 42, 41];
/// Vertical shadow offset in dp.
const SHADOW_OFFSET_DP: f32 = 4.0;
/// Box-blur radius in dp (three passes approximate a Gaussian).
const SHADOW_BLUR_RADIUS_DP: f32 = 3.0;

/// Converts premultiplied RGBA bytes into premultiplied BGRA bytes as
/// required by Win32 `UpdateLayeredWindow` with `AC_SRC_ALPHA`.
pub fn premultiplied_rgba_to_bgra(rgba: &[u8]) -> Vec<u8> {
    assert!(
        rgba.len().is_multiple_of(4),
        "premultiplied RGBA buffer length must be a multiple of 4"
    );
    let mut bgra = vec![0u8; rgba.len()];
    let (sources, _) = rgba.as_chunks::<4>();
    let (targets, _) = bgra.as_chunks_mut::<4>();
    for (source, target) in sources.iter().zip(targets.iter_mut()) {
        target[0] = source[2];
        target[1] = source[1];
        target[2] = source[0];
        target[3] = source[3];
    }
    bgra
}

/// Renders the complete toolbar window (shadow padding included).
pub(crate) fn render_toolbar(
    layout: &ToolbarLayout,
    buttons: &[ToolbarButtonItem],
    hovered: Option<usize>,
    rasterizer: &dyn IconRasterizer,
) -> Result<Pixmap, String> {
    let mut pixmap = Pixmap::new(layout.window_width, layout.window_height)
        .ok_or_else(|| "原生浮动条渲染尺寸无效".to_string())?;

    draw_shadow(&mut pixmap, layout);

    let capsule = rounded_rect_path(
        layout.shadow as f32,
        layout.shadow as f32,
        layout.surface_width as f32,
        layout.surface_height as f32,
        layout.corner_radius as f32,
    )
    .ok_or_else(|| "原生浮动条胶囊路径无效".to_string())?;
    pixmap.fill_path(
        &capsule,
        &solid_paint(SURFACE_COLOR),
        FillRule::Winding,
        Transform::identity(),
        None,
    );

    if buttons.is_empty() {
        draw_empty_state_text(&mut pixmap, layout);
        return Ok(pixmap);
    }

    let hovered = hovered.filter(|index| *index < buttons.len());
    if let Some(index) = hovered {
        let (x, y, width, height) = layout
            .button_rect(index, buttons.len())
            .ok_or_else(|| "原生浮动条按钮布局无效".to_string())?;
        let clip = capsule_mask(layout)?;
        if let Some(rect) = Rect::from_xywh(x as f32, y as f32, width as f32, height as f32) {
            pixmap.fill_rect(
                rect,
                &solid_paint(HOVER_COLOR),
                Transform::identity(),
                Some(&clip),
            );
        }
    }

    for (index, button) in buttons.iter().enumerate() {
        let color = if hovered == Some(index) {
            ICON_HOVER_COLOR
        } else {
            ICON_COLOR
        };
        draw_button_icon(
            &mut pixmap,
            layout,
            index,
            buttons.len(),
            button,
            color,
            rasterizer,
        );
    }

    Ok(pixmap)
}

fn solid_paint(color: [u8; 4]) -> Paint<'static> {
    let mut paint = Paint::default();
    paint.set_color(Color::from_rgba8(color[0], color[1], color[2], color[3]));
    paint.anti_alias = true;
    paint
}

/// Builds a rounded-rectangle path with cubic corner arcs.
fn rounded_rect_path(x: f32, y: f32, width: f32, height: f32, radius: f32) -> Option<Path> {
    if width <= 0.0 || height <= 0.0 {
        return None;
    }
    let radius = radius.max(0.0).min(width.min(height) / 2.0);
    let kappa = 0.552_284_8 * radius;
    let right = x + width;
    let bottom = y + height;
    let mut builder = PathBuilder::new();
    builder.move_to(x + radius, y);
    builder.line_to(right - radius, y);
    builder.cubic_to(
        right - radius + kappa,
        y,
        right,
        y + radius - kappa,
        right,
        y + radius,
    );
    builder.line_to(right, bottom - radius);
    builder.cubic_to(
        right,
        bottom - radius + kappa,
        right - radius + kappa,
        bottom,
        right - radius,
        bottom,
    );
    builder.line_to(x + radius, bottom);
    builder.cubic_to(
        x + radius - kappa,
        bottom,
        x,
        bottom - radius + kappa,
        x,
        bottom - radius,
    );
    builder.line_to(x, y + radius);
    builder.cubic_to(x, y + radius - kappa, x + radius - kappa, y, x + radius, y);
    builder.close();
    builder.finish()
}

/// Two-dimensional alpha mask of the capsule, used to clip hover cells.
fn capsule_mask(layout: &ToolbarLayout) -> Result<Mask, String> {
    let mut mask = Mask::new(layout.window_width, layout.window_height)
        .ok_or_else(|| "原生浮动条裁剪蒙版尺寸无效".to_string())?;
    let path = rounded_rect_path(
        layout.shadow as f32,
        layout.shadow as f32,
        layout.surface_width as f32,
        layout.surface_height as f32,
        layout.corner_radius as f32,
    )
    .ok_or_else(|| "原生浮动条胶囊路径无效".to_string())?;
    mask.fill_path(&path, FillRule::Winding, true, Transform::identity());
    Ok(mask)
}

fn draw_shadow(pixmap: &mut Pixmap, layout: &ToolbarLayout) {
    let offset = dp_to_px(SHADOW_OFFSET_DP, layout.scale) as f32;
    let path = rounded_rect_path(
        layout.shadow as f32,
        layout.shadow as f32 + offset,
        layout.surface_width as f32,
        layout.surface_height as f32,
        layout.corner_radius as f32,
    );
    let Some(path) = path else {
        return;
    };
    pixmap.fill_path(
        &path,
        &solid_paint(SHADOW_COLOR),
        FillRule::Winding,
        Transform::identity(),
        None,
    );
    let radius = dp_to_px(SHADOW_BLUR_RADIUS_DP, layout.scale).max(1) as usize;
    let width = pixmap.width() as usize;
    let height = pixmap.height() as usize;
    blur_premultiplied(pixmap.data_mut(), width, height, radius);
}

fn draw_button_icon(
    pixmap: &mut Pixmap,
    layout: &ToolbarLayout,
    index: usize,
    button_count: usize,
    button: &ToolbarButtonItem,
    color: [u8; 4],
    rasterizer: &dyn IconRasterizer,
) {
    let Some((cell_x, cell_y, cell_width, cell_height)) = layout.button_rect(index, button_count)
    else {
        return;
    };
    let Some(bitmap) = rasterizer.rasterize(&button.icon, &button.seed, layout.icon_size, color)
    else {
        return;
    };
    if bitmap.width == 0 || bitmap.height == 0 {
        return;
    }
    let Some(source) =
        PixmapRef::from_bytes(&bitmap.premultiplied_rgba, bitmap.width, bitmap.height)
    else {
        return;
    };
    let x = cell_x + (cell_width as i32 - bitmap.width as i32) / 2;
    let y = cell_y + (cell_height as i32 - bitmap.height as i32) / 2;
    pixmap.draw_pixmap(
        x,
        y,
        source,
        &PixmapPaint::default(),
        Transform::identity(),
        None,
    );
}

/// Three passes of a separable box blur approximate a Gaussian closely
/// enough for a soft drop shadow. Operates on premultiplied RGBA, so every
/// channel including alpha is blurred independently.
fn blur_premultiplied(data: &mut [u8], width: usize, height: usize, radius: usize) {
    if radius == 0 || width == 0 || height == 0 {
        return;
    }
    let mut scratch = vec![0u8; data.len()];
    for _ in 0..3 {
        box_blur_horizontal(data, &mut scratch, width, height, radius);
        box_blur_vertical(&scratch, data, width, height, radius);
    }
}

fn box_blur_horizontal(src: &[u8], dst: &mut [u8], width: usize, height: usize, radius: usize) {
    let span = radius * 2 + 1;
    let denominator = span as u32;
    for y in 0..height {
        let row = y * width * 4;
        for channel in 0..4 {
            let mut sum = 0u32;
            for offset in 0..span {
                let x = offset.saturating_sub(radius).min(width - 1);
                sum += src[row + x * 4 + channel] as u32;
            }
            for x in 0..width {
                dst[row + x * 4 + channel] = (sum / denominator) as u8;
                let remove_x = x.saturating_sub(radius).min(width - 1);
                let add_x = (x + radius + 1).min(width - 1);
                sum = sum - src[row + remove_x * 4 + channel] as u32
                    + src[row + add_x * 4 + channel] as u32;
            }
        }
    }
}

fn box_blur_vertical(src: &[u8], dst: &mut [u8], width: usize, height: usize, radius: usize) {
    let span = radius * 2 + 1;
    let denominator = span as u32;
    let stride = width * 4;
    for x in 0..width {
        for channel in 0..4 {
            let mut sum = 0u32;
            for offset in 0..span {
                let y = offset.saturating_sub(radius).min(height - 1);
                sum += src[y * stride + x * 4 + channel] as u32;
            }
            for y in 0..height {
                dst[y * stride + x * 4 + channel] = (sum / denominator) as u8;
                let remove_y = y.saturating_sub(radius).min(height - 1);
                let add_y = (y + radius + 1).min(height - 1);
                sum = sum - src[remove_y * stride + x * 4 + channel] as u32
                    + src[add_y * stride + x * 4 + channel] as u32;
            }
        }
    }
}

/// Draws the empty-state prompt with GDI into the capsule.
#[cfg(windows)]
fn draw_empty_state_text(pixmap: &mut Pixmap, layout: &ToolbarLayout) {
    use std::ptr;

    use windows::core::w;
    use windows::Win32::Foundation::COLORREF;
    use windows::Win32::Foundation::RECT;
    use windows::Win32::Graphics::Gdi::{
        CreateCompatibleDC, CreateDIBSection, CreateFontW, DeleteDC, DeleteObject, DrawTextW,
        SelectObject, SetBkMode, SetTextColor, ANTIALIASED_QUALITY, BITMAPINFO, BITMAPINFOHEADER,
        BI_RGB, CLIP_DEFAULT_PRECIS, DEFAULT_CHARSET, DEFAULT_PITCH, DIB_RGB_COLORS,
        DRAW_TEXT_FORMAT, DT_CENTER, DT_SINGLELINE, DT_VCENTER, FF_DONTCARE, OUT_DEFAULT_PRECIS,
        TRANSPARENT,
    };

    let width = layout.surface_width as i32;
    let height = layout.surface_height as i32;
    if width <= 0 || height <= 0 {
        return;
    }

    unsafe {
        let dc = CreateCompatibleDC(None);
        if dc.0.is_null() {
            return;
        }
        let bitmap_info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width,
                biHeight: -height,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut bits: *mut core::ffi::c_void = ptr::null_mut();
        let bitmap = match CreateDIBSection(dc, &bitmap_info, DIB_RGB_COLORS, &mut bits, None, 0) {
            Ok(bitmap) => bitmap,
            Err(_) => {
                let _ = DeleteDC(dc);
                return;
            }
        };
        if bits.is_null() {
            let _ = DeleteObject(bitmap);
            let _ = DeleteDC(dc);
            return;
        }

        let previous_bitmap = SelectObject(dc, bitmap);
        // White background; the glyph coverage is derived from luminance.
        ptr::write_bytes(bits as *mut u8, 0xFF, (width * height * 4) as usize);
        let _ = SetBkMode(dc, TRANSPARENT);
        let _ = SetTextColor(dc, COLORREF(0));

        let font_height = -((13.0 * layout.scale).round() as i32).max(1);
        let font = CreateFontW(
            font_height,
            0,
            0,
            0,
            400,
            0,
            0,
            0,
            DEFAULT_CHARSET.0 as u32,
            OUT_DEFAULT_PRECIS.0 as u32,
            CLIP_DEFAULT_PRECIS.0 as u32,
            ANTIALIASED_QUALITY.0 as u32,
            DEFAULT_PITCH.0 as u32 | FF_DONTCARE.0 as u32,
            w!("Microsoft YaHei UI"),
        );
        let previous_font = if font.is_invalid() {
            None
        } else {
            Some(SelectObject(dc, font))
        };

        let mut text: Vec<u16> = EMPTY_STATE_TEXT.encode_utf16().collect();
        let mut rect = RECT {
            left: 0,
            top: 0,
            right: width,
            bottom: height,
        };
        let flags = DRAW_TEXT_FORMAT(DT_CENTER.0 | DT_VCENTER.0 | DT_SINGLELINE.0);
        DrawTextW(dc, &mut text, &mut rect, flags);

        composite_gdi_text(pixmap, layout, bits, width as usize, height as usize);

        if let Some(previous_font) = previous_font {
            SelectObject(dc, previous_font);
            let _ = DeleteObject(font);
        }
        SelectObject(dc, previous_bitmap);
        let _ = DeleteObject(bitmap);
        let _ = DeleteDC(dc);
    }
}

/// Composites a white-background grayscale GDI text bitmap (black glyphs)
/// onto the capsule using [`EMPTY_TEXT_COLOR`].
#[cfg(windows)]
unsafe fn composite_gdi_text(
    pixmap: &mut Pixmap,
    layout: &ToolbarLayout,
    bits: *const core::ffi::c_void,
    width: usize,
    height: usize,
) {
    let surface_x = layout.shadow as usize;
    let surface_y = layout.shadow as usize;
    let window_width = pixmap.width() as usize;
    let window_height = pixmap.height() as usize;
    let source = unsafe { std::slice::from_raw_parts(bits as *const u8, width * height * 4) };
    let target = pixmap.data_mut();
    let [tr, tg, tb, _] = EMPTY_TEXT_COLOR;

    for y in 0..height {
        let ty = surface_y + y;
        if ty >= window_height {
            break;
        }
        for x in 0..width {
            let tx = surface_x + x;
            if tx >= window_width {
                break;
            }
            let source_index = (y * width + x) * 4;
            // GDI writes BGRA on a white background; glyph pixels are black
            // and grayscale-antialiased, so red is the inverse coverage.
            let coverage = 255 - source[source_index + 2];
            if coverage == 0 {
                continue;
            }
            let coverage = coverage as u32;
            let target_index = (ty * window_width + tx) * 4;
            let blend = |source: u8, existing: u8| {
                ((source as u32 * coverage + existing as u32 * (255 - coverage)) / 255) as u8
            };
            let existing_r = target[target_index];
            let existing_g = target[target_index + 1];
            let existing_b = target[target_index + 2];
            target[target_index] = blend(tr, existing_r);
            target[target_index + 1] = blend(tg, existing_g);
            target[target_index + 2] = blend(tb, existing_b);
            // The capsule is opaque, so the background pixel stays opaque.
            target[target_index + 3] = 255;
        }
    }
}

#[cfg(not(windows))]
fn draw_empty_state_text(_pixmap: &mut Pixmap, _layout: &ToolbarLayout) {}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::layout::ToolbarLayout;
    use crate::{IconBitmap, IconRasterizer, ToolbarButtonItem};

    struct SolidIconRasterizer;

    impl IconRasterizer for SolidIconRasterizer {
        fn rasterize(
            &self,
            _icon_id: &str,
            _seed: &str,
            size_px: u32,
            color_rgba: [u8; 4],
        ) -> Option<IconBitmap> {
            let pixel_count = (size_px * size_px) as usize;
            let alpha = color_rgba[3] as u32;
            let mut premultiplied_rgba = Vec::with_capacity(pixel_count * 4);
            for _ in 0..pixel_count {
                premultiplied_rgba.push(((color_rgba[0] as u32 * alpha) / 255) as u8);
                premultiplied_rgba.push(((color_rgba[1] as u32 * alpha) / 255) as u8);
                premultiplied_rgba.push(((color_rgba[2] as u32 * alpha) / 255) as u8);
                premultiplied_rgba.push(color_rgba[3]);
            }
            Some(IconBitmap {
                width: size_px,
                height: size_px,
                premultiplied_rgba,
            })
        }
    }

    fn buttons(count: usize) -> Vec<ToolbarButtonItem> {
        (0..count)
            .map(|index| ToolbarButtonItem {
                id: format!("button-{index}"),
                title: format!("Button {index}"),
                icon: format!("icon-{index}"),
                seed: format!("seed-{index}"),
            })
            .collect()
    }

    fn pixel(pixmap: &Pixmap, x: u32, y: u32) -> [u8; 4] {
        let index = ((y * pixmap.width() + x) * 4) as usize;
        let data = pixmap.data();
        [
            data[index],
            data[index + 1],
            data[index + 2],
            data[index + 3],
        ]
    }

    #[test]
    fn rgba_to_bgra_swaps_red_and_blue_and_keeps_alpha() {
        let rgba = [10, 20, 30, 40, 200, 100, 50, 255];
        let bgra = premultiplied_rgba_to_bgra(&rgba);
        assert_eq!(bgra, vec![30, 20, 10, 40, 50, 100, 200, 255]);
    }

    #[test]
    fn rgba_to_bgra_accepts_empty_buffer() {
        assert!(premultiplied_rgba_to_bgra(&[]).is_empty());
    }

    #[test]
    #[should_panic(expected = "multiple of 4")]
    fn rgba_to_bgra_rejects_malformed_buffer() {
        premultiplied_rgba_to_bgra(&[1, 2, 3]);
    }

    #[test]
    fn rendered_size_matches_layout_for_zero_three_and_ten_buttons() {
        let rasterizer = SolidIconRasterizer;
        for count in [0, 3, 10] {
            let layout = ToolbarLayout::for_button_count(count, 1.0);
            let pixmap = render_toolbar(&layout, &buttons(count), None, &rasterizer).unwrap();
            assert_eq!(pixmap.width(), layout.window_width, "count={count}");
            assert_eq!(pixmap.height(), layout.window_height, "count={count}");
        }
    }

    #[test]
    fn window_corners_are_transparent() {
        let rasterizer = SolidIconRasterizer;
        let layout = ToolbarLayout::for_button_count(3, 1.0);
        let pixmap = render_toolbar(&layout, &buttons(3), None, &rasterizer).unwrap();
        let width = pixmap.width();
        let height = pixmap.height();
        for (x, y) in [
            (0, 0),
            (width - 1, 0),
            (0, height - 1),
            (width - 1, height - 1),
        ] {
            assert_eq!(pixel(&pixmap, x, y)[3], 0, "corner ({x},{y})");
        }
    }

    #[test]
    fn empty_state_renders_opaque_white_capsule() {
        let rasterizer = SolidIconRasterizer;
        let layout = ToolbarLayout::for_button_count(0, 1.0);
        let pixmap = render_toolbar(&layout, &[], None, &rasterizer).unwrap();
        // Top-center of the capsule, above the vertical center where the
        // prompt text is drawn.
        let sample = pixel(&pixmap, pixmap.width() / 2, layout.shadow + 3);
        assert_eq!(sample, SURFACE_COLOR);
    }

    #[test]
    fn non_hovered_buttons_are_white_and_icons_use_normal_color() {
        let rasterizer = SolidIconRasterizer;
        let layout = ToolbarLayout::for_button_count(3, 1.0);
        let pixmap = render_toolbar(&layout, &buttons(3), None, &rasterizer).unwrap();
        for index in 0..3 {
            let (x, y, w, h) = layout.button_rect(index, 3).unwrap();
            assert_eq!(
                pixel(&pixmap, (x + 10) as u32, (y + 3) as u32),
                SURFACE_COLOR
            );
            assert_eq!(
                pixel(
                    &pixmap,
                    (x + w as i32 / 2) as u32,
                    (y + h as i32 / 2) as u32
                ),
                ICON_COLOR
            );
        }
    }

    #[test]
    fn hovered_cell_is_gray_and_icon_uses_hover_color() {
        let rasterizer = SolidIconRasterizer;
        let layout = ToolbarLayout::for_button_count(3, 1.0);
        for hovered in [0usize, 2] {
            let pixmap = render_toolbar(&layout, &buttons(3), Some(hovered), &rasterizer).unwrap();
            for index in 0..3 {
                let (x, y, w, h) = layout.button_rect(index, 3).unwrap();
                let background = pixel(&pixmap, (x + 10) as u32, (y + 3) as u32);
                let icon = pixel(
                    &pixmap,
                    (x + w as i32 / 2) as u32,
                    (y + h as i32 / 2) as u32,
                );
                if index == hovered {
                    assert_eq!(background, HOVER_COLOR, "hovered={hovered} index={index}");
                    assert_eq!(icon, ICON_HOVER_COLOR, "hovered={hovered} index={index}");
                } else {
                    assert_eq!(background, SURFACE_COLOR, "hovered={hovered} index={index}");
                    assert_eq!(icon, ICON_COLOR, "hovered={hovered} index={index}");
                }
            }
        }
    }

    #[test]
    fn hovered_and_unhovered_renders_differ() {
        let rasterizer = SolidIconRasterizer;
        let layout = ToolbarLayout::for_button_count(3, 1.0);
        let plain = render_toolbar(&layout, &buttons(3), None, &rasterizer).unwrap();
        let first = render_toolbar(&layout, &buttons(3), Some(0), &rasterizer).unwrap();
        let last = render_toolbar(&layout, &buttons(3), Some(2), &rasterizer).unwrap();
        assert_ne!(plain.data(), first.data());
        assert_ne!(plain.data(), last.data());
        assert_ne!(first.data(), last.data());
    }

    #[test]
    fn out_of_range_hover_is_ignored() {
        let rasterizer = SolidIconRasterizer;
        let layout = ToolbarLayout::for_button_count(3, 1.0);
        let plain = render_toolbar(&layout, &buttons(3), None, &rasterizer).unwrap();
        let out_of_range = render_toolbar(&layout, &buttons(3), Some(99), &rasterizer).unwrap();
        assert_eq!(plain.data(), out_of_range.data());
    }
}
