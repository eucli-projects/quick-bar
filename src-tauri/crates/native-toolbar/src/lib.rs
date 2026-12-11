//! Native, focus-stealing-free layered toolbar window for Quick Bar.
//!
//! The crate is deliberately WebView2-free: a dedicated Win32 message-loop
//! thread owns one hidden layered popup window and paints it through
//! `UpdateLayeredWindow` from software-rendered premultiplied bitmaps.

pub mod layout;
mod renderer;
mod window;

pub use window::NativeToolbarController;

/// One registered Quick Bar button shown in the toolbar.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ToolbarButtonItem {
    pub id: String,
    pub title: String,
    pub icon: String,
    pub seed: String,
}

/// A rasterized icon in premultiplied RGBA format.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct IconBitmap {
    pub width: u32,
    pub height: u32,
    /// Premultiplied RGBA bytes (length == width * height * 4)
    pub premultiplied_rgba: Vec<u8>,
}

/// Decouples the toolbar renderer from the concrete icon source.
pub trait IconRasterizer: Send + Sync {
    fn rasterize(
        &self,
        icon_id: &str,
        seed: &str,
        size_px: u32,
        color_rgba: [u8; 4],
    ) -> Option<IconBitmap>;
}

/// Request to show the toolbar for a captured selection.
#[derive(Clone, Debug)]
pub struct ToolbarShowRequest {
    pub selected_text: String,
    pub anchor_x: i32,
    pub anchor_y: i32,
    pub buttons: Vec<ToolbarButtonItem>,
}

/// Physical screen rectangle of the toolbar window.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ToolbarBounds {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

impl ToolbarBounds {
    pub fn contains(self, x: i32, y: i32) -> bool {
        x >= self.x
            && x <= self.x + self.width as i32
            && y >= self.y
            && y <= self.y + self.height as i32
    }
}

/// Events emitted from the native toolbar thread.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ToolbarUiEvent {
    ButtonClicked {
        button_id: String,
        selected_text: String,
        anchor_x: i32,
        anchor_y: i32,
    },
}
