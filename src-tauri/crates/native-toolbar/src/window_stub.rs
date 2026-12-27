use std::sync::Arc;

use crate::{IconRasterizer, ToolbarBounds, ToolbarShowRequest, ToolbarUiEvent};

/// Non-Windows placeholder so downstream type checks keep working.
pub struct NativeToolbarController {
    _private: (),
}

impl NativeToolbarController {
    pub fn new<R, F>(_rasterizer: Arc<R>, _on_event: F) -> Result<Self, String>
    where
        R: IconRasterizer + 'static,
        F: Fn(ToolbarUiEvent) + Send + Sync + 'static,
    {
        Err("原生浮动条仅支持 Windows".to_string())
    }

    pub fn show(&self, _request: ToolbarShowRequest) -> Result<ToolbarBounds, String> {
        Err("原生浮动条仅支持 Windows".to_string())
    }

    pub fn hide(&self) -> Result<(), String> {
        Ok(())
    }

    pub fn is_visible(&self) -> bool {
        false
    }

    pub fn current_bounds(&self) -> Option<ToolbarBounds> {
        None
    }

    pub fn contains_point(&self, _x: i32, _y: i32) -> bool {
        false
    }

    pub fn hwnd_raw(&self) -> isize {
        0
    }

    pub fn shutdown(&self) {}
}
