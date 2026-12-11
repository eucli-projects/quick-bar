//! 内嵌 Lucide 图标目录的纯 Rust 矢量光栅化器。
//!
//! 图标几何由构建期脚本 `scripts/generate-lucide-catalog.mjs` 生成并随 crate 编译内嵌，
//! 运行期不依赖 Node/WebView；渲染结果供原生悬浮条窗口直接作为贴图使用。

use std::collections::{BTreeMap, HashMap};
use std::sync::Mutex;

use serde::Deserialize;
use tiny_skia::{Pixmap, Transform};

/// Quick Bar 按钮图标默认线条宽度。
pub const DEFAULT_ICON_STROKE_WIDTH: f32 = 1.25;

const CATALOG_JSON: &str = include_str!("../assets/lucide-icons.json");
const MAX_CACHE_ENTRIES: usize = 512;

/// 与 `src-tauri/src/quick_bar_backend/registry.rs` 的 `seeded_icon` 保持一致的兜底图标池。
const CORE_FALLBACK_ICONS: [&str; 19] = [
    "sparkles",
    "message-square",
    "book-open",
    "pencil-line",
    "languages",
    "search",
    "brain-circuit",
    "code-2",
    "file-text",
    "zap",
    "star",
    "wand-sparkles",
    "clipboard-list",
    "globe",
    "mail",
    "chart-bar",
    "shield-check",
    "link-2",
    "activity",
];

/// 光栅化后的图标位图。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RasterizedIcon {
    pub width: u32,
    pub height: u32,
    /// 预乘 RGBA 字节（长度 == width * height * 4）。
    pub premultiplied_rgba: Vec<u8>,
}

#[derive(Deserialize)]
struct Catalog {
    icons: BTreeMap<String, String>,
    aliases: BTreeMap<String, String>,
}

type CacheKey = (String, u32, u32, [u8; 4]);

/// Lucide 图标光栅化器：持有内嵌目录与有界内存缓存，可跨线程共享。
pub struct LucideIconRasterizer {
    icons: BTreeMap<String, String>,
    aliases: BTreeMap<String, String>,
    cache: Mutex<HashMap<CacheKey, RasterizedIcon>>,
}

impl Default for LucideIconRasterizer {
    fn default() -> Self {
        Self::new()
    }
}

impl LucideIconRasterizer {
    pub fn new() -> Self {
        let catalog: Catalog =
            serde_json::from_str(CATALOG_JSON).expect("内嵌 Lucide 图标目录 JSON 解析失败");
        let rasterizer = Self {
            icons: catalog.icons,
            aliases: catalog.aliases,
            cache: Mutex::new(HashMap::new()),
        };
        rasterizer.validate_catalog();
        rasterizer
    }

    /// 解析最终落地的图标名：实体图标精确匹配 -> 别名映射 -> 确定性 seeded fallback。
    pub fn resolve_icon_name(&self, icon_id: &str, seed: &str) -> &str {
        let candidate = icon_id.trim();
        if let Some((name, _)) = self.icons.get_key_value(candidate) {
            return name.as_str();
        }
        if let Some(target) = self.aliases.get(candidate) {
            return target.as_str();
        }
        self.seeded_icon_name(seed)
    }

    /// 光栅化为指定物理像素、线条宽度与颜色的预乘 RGBA 位图，内部自动缓存。
    pub fn rasterize(
        &self,
        icon_id: &str,
        seed: &str,
        size_px: u32,
        stroke_width: f32,
        color_rgba: [u8; 4],
    ) -> Option<RasterizedIcon> {
        if size_px == 0 || !stroke_width.is_finite() || stroke_width <= 0.0 {
            return None;
        }

        let resolved_name = self.resolve_icon_name(icon_id, seed).to_owned();
        let stroke_width_milli = (stroke_width * 1000.0).round() as u32;
        let cache_key = (resolved_name, size_px, stroke_width_milli, color_rgba);
        {
            let cache = self.cache.lock().expect("Lucide 图标缓存互斥锁被毒化");
            if let Some(icon) = cache.get(&cache_key) {
                return Some(icon.clone());
            }
        }

        let inner_svg = self
            .icons
            .get(&cache_key.0)
            .expect("已解析的 Lucide 图标名必须存在于目录中");
        let svg = build_svg_document(inner_svg, size_px, stroke_width_milli, color_rgba);
        let icon = render_svg_document(&svg, size_px)?;

        let mut cache = self.cache.lock().expect("Lucide 图标缓存互斥锁被毒化");
        if cache.len() >= MAX_CACHE_ENTRIES {
            cache.clear();
        }
        cache.insert(cache_key, icon.clone());
        Some(icon)
    }

    /// 返回目录内实体图标总数。
    pub fn icon_count(&self) -> usize {
        self.icons.len()
    }

    fn seeded_icon_name(&self, seed: &str) -> &str {
        let mut hash = 0_u32;
        for character in seed.trim().chars() {
            hash = hash.wrapping_mul(31).wrapping_add(character as u32);
        }
        let core_icon = CORE_FALLBACK_ICONS[(hash as usize) % CORE_FALLBACK_ICONS.len()];
        if let Some((name, _)) = self.icons.get_key_value(core_icon) {
            return name.as_str();
        }
        self.icons
            .keys()
            .next()
            .map(String::as_str)
            .unwrap_or(core_icon)
    }

    fn validate_catalog(&self) {
        assert!(!self.icons.is_empty(), "内嵌 Lucide 图标目录为空");
        for (alias, target) in &self.aliases {
            assert!(
                self.icons.contains_key(target),
                "Lucide 图标别名 {alias} 指向不存在的图标 {target}"
            );
        }
    }
}

fn build_svg_document(
    inner_svg: &str,
    size_px: u32,
    stroke_width_milli: u32,
    color_rgba: [u8; 4],
) -> String {
    let [red, green, blue, alpha] = color_rgba;
    let stroke_opacity = alpha as f32 / 255.0;
    let stroke_width = stroke_width_milli as f32 / 1000.0;
    // color 让目录中的 fill="currentColor"（少量实心圆点）继承同一图标颜色与透明度。
    format!(
        concat!(
            "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"{size_px}\" height=\"{size_px}\" ",
            "viewBox=\"0 0 24 24\" fill=\"none\" ",
            "color=\"#{red:02x}{green:02x}{blue:02x}{alpha:02x}\" ",
            "stroke=\"#{red:02x}{green:02x}{blue:02x}\" ",
            "stroke-opacity=\"{stroke_opacity:.4}\" stroke-width=\"{stroke_width}\" ",
            "stroke-linecap=\"round\" stroke-linejoin=\"round\">{inner_svg}</svg>"
        ),
        size_px = size_px,
        red = red,
        green = green,
        blue = blue,
        alpha = alpha,
        stroke_opacity = stroke_opacity,
        stroke_width = stroke_width,
        inner_svg = inner_svg,
    )
}

fn render_svg_document(svg: &str, size_px: u32) -> Option<RasterizedIcon> {
    let tree = resvg::usvg::Tree::from_str(svg, &resvg::usvg::Options::default()).ok()?;
    let mut pixmap = Pixmap::new(size_px, size_px)?;
    // usvg 已把 width/height 视口与 24x24 viewBox 的差异折算进根变换；
    // 这里按树的实际尺寸补一次缩放，保证完整图标恰好填满目标 pixmap（不会二次缩放）。
    let scale = size_px as f32 / tree.size().width();
    resvg::render(
        &tree,
        Transform::from_scale(scale, scale),
        &mut pixmap.as_mut(),
    );
    Some(RasterizedIcon {
        width: pixmap.width(),
        height: pixmap.height(),
        premultiplied_rgba: pixmap.data().to_vec(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const NORMAL_COLOR: [u8; 4] = [0x11, 0x18, 0x27, 0xff];
    const HOVER_COLOR: [u8; 4] = [0x4f, 0x7f, 0x64, 0xff];

    fn has_visible_pixel(icon: &RasterizedIcon) -> bool {
        icon.premultiplied_rgba
            .as_chunks::<4>()
            .0
            .iter()
            .any(|pixel| pixel[3] > 0)
    }

    fn pixel_at(icon: &RasterizedIcon, x: u32, y: u32) -> [u8; 4] {
        let index = ((y * icon.width + x) * 4) as usize;
        icon.premultiplied_rgba[index..index + 4]
            .try_into()
            .expect("像素索引越界")
    }

    #[test]
    fn catalog_contains_more_than_1500_icons() {
        assert!(LucideIconRasterizer::new().icon_count() > 1500);
    }

    #[test]
    fn common_icons_render_at_common_dpi_sizes() {
        let rasterizer = LucideIconRasterizer::new();
        for icon_name in ["sparkles", "languages", "brain-circuit", "search", "code-2"] {
            for size_px in [20, 25, 30] {
                let icon = rasterizer
                    .rasterize(
                        icon_name,
                        "dpi-check",
                        size_px,
                        DEFAULT_ICON_STROKE_WIDTH,
                        NORMAL_COLOR,
                    )
                    .unwrap_or_else(|| panic!("{icon_name} 在 {size_px}px 下光栅化失败"));
                assert_eq!(icon.width, size_px);
                assert_eq!(icon.height, size_px);
                assert_eq!(
                    icon.premultiplied_rgba.len(),
                    (size_px * size_px * 4) as usize
                );
                assert!(
                    has_visible_pixel(&icon),
                    "{icon_name} 在 {size_px}px 下没有可见像素"
                );
            }
        }
    }

    #[test]
    fn legacy_aliases_resolve_to_canonical_icons() {
        let rasterizer = LucideIconRasterizer::new();
        assert_eq!(rasterizer.resolve_icon_name("spark", "seed"), "sparkles");
        assert_eq!(
            rasterizer.resolve_icon_name("translate", "seed"),
            "languages"
        );
        assert_eq!(
            rasterizer.resolve_icon_name("chat", "seed"),
            "message-square"
        );
        assert_eq!(rasterizer.resolve_icon_name("chart", "seed"), "chart-bar");

        // 与 resolveButtonIconId 一致：实体图标精确命中优先于历史别名。
        assert_eq!(rasterizer.resolve_icon_name("brain", "seed"), "brain");
        assert_eq!(rasterizer.resolve_icon_name("code", "seed"), "code");

        let icon = rasterizer
            .rasterize(
                "translate",
                "seed",
                20,
                DEFAULT_ICON_STROKE_WIDTH,
                NORMAL_COLOR,
            )
            .expect("历史别名应能光栅化");
        assert!(has_visible_pixel(&icon));
    }

    #[test]
    fn unknown_icon_falls_back_deterministically() {
        let rasterizer = LucideIconRasterizer::new();
        let first = rasterizer
            .resolve_icon_name("nonexistent-icon-xyz", "fallback-seed")
            .to_owned();
        let second = rasterizer
            .resolve_icon_name("nonexistent-icon-xyz", "fallback-seed")
            .to_owned();
        assert_eq!(first, second);
        assert!(rasterizer.icons.contains_key(&first));
        assert_eq!(
            rasterizer.resolve_icon_name("nonexistent-icon-xyz", ""),
            "sparkles"
        );
        assert_eq!(
            rasterizer.resolve_icon_name("nonexistent-icon-xyz", "   "),
            "sparkles"
        );

        let icon = rasterizer
            .rasterize(
                "nonexistent-icon-xyz",
                "fallback-seed",
                20,
                DEFAULT_ICON_STROKE_WIDTH,
                NORMAL_COLOR,
            )
            .expect("未知图标应回退到种子图标并正常光栅化");
        assert!(has_visible_pixel(&icon));
    }

    #[test]
    fn colors_change_pixels_and_cache_hits_are_stable() {
        let rasterizer = LucideIconRasterizer::new();
        let normal = rasterizer
            .rasterize(
                "sparkles",
                "cache-seed",
                24,
                DEFAULT_ICON_STROKE_WIDTH,
                NORMAL_COLOR,
            )
            .expect("普通色渲染失败");
        let hover = rasterizer
            .rasterize(
                "sparkles",
                "cache-seed",
                24,
                DEFAULT_ICON_STROKE_WIDTH,
                HOVER_COLOR,
            )
            .expect("悬停色渲染失败");
        assert_ne!(normal, hover);

        let cached = rasterizer
            .rasterize(
                "sparkles",
                "cache-seed",
                24,
                DEFAULT_ICON_STROKE_WIDTH,
                NORMAL_COLOR,
            )
            .expect("缓存命中失败");
        assert_eq!(normal, cached);
    }

    #[test]
    fn icon_geometry_fills_the_requested_canvas() {
        let rasterizer = LucideIconRasterizer::new();
        // sparkles 的几何从约 (2, 2) 延伸到 (22, 22)；20px 时可见像素必须覆盖画布四周，
        // 以防 viewBox 缩放被重复应用导致图标被放大裁剪。
        let icon = rasterizer
            .rasterize(
                "sparkles",
                "bounds-seed",
                20,
                DEFAULT_ICON_STROKE_WIDTH,
                NORMAL_COLOR,
            )
            .expect("边界测试渲染失败");
        let mut min_x = icon.width;
        let mut min_y = icon.height;
        let mut max_x = 0;
        let mut max_y = 0;
        for y in 0..icon.height {
            for x in 0..icon.width {
                if pixel_at(&icon, x, y)[3] > 0 {
                    min_x = min_x.min(x);
                    min_y = min_y.min(y);
                    max_x = max_x.max(x);
                    max_y = max_y.max(y);
                }
            }
        }
        assert!(
            min_x <= 3 && min_y <= 3,
            "图标未覆盖画布左上方：{min_x}, {min_y}"
        );
        assert!(
            max_x >= 16 && max_y >= 16,
            "图标未覆盖画布右下方：{max_x}, {max_y}"
        );
    }

    #[test]
    fn current_color_fills_use_requested_color() {
        let rasterizer = LucideIconRasterizer::new();
        // images 图标在 (13, 7) 有一个 r=1 的 fill="currentColor" 实心圆点；
        // 240px 时圆心位于 (130, 70)，用于确认填充色跟随请求颜色而不是 usvg 的默认黑色。
        let icon = rasterizer
            .rasterize(
                "images",
                "fill-seed",
                240,
                DEFAULT_ICON_STROKE_WIDTH,
                HOVER_COLOR,
            )
            .expect("实心圆点图标渲染失败");
        assert_eq!(pixel_at(&icon, 130, 70), HOVER_COLOR);
    }

    #[test]
    fn zero_size_returns_none() {
        let rasterizer = LucideIconRasterizer::new();
        assert!(rasterizer
            .rasterize(
                "sparkles",
                "seed",
                0,
                DEFAULT_ICON_STROKE_WIDTH,
                NORMAL_COLOR
            )
            .is_none());
    }

    #[test]
    fn rasterizer_is_send_and_sync() {
        fn assert_send_sync<T: Send + Sync>() {}
        assert_send_sync::<LucideIconRasterizer>();
    }
}
