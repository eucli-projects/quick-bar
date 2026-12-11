//! Windows FFI bindings for the vendored C++ selection engine.
//!
//! On non-Windows targets every entry point is a compile-time stub so the
//! crate itself still builds; [`crate::NativeSelectionEngine::start`] returns a
//! descriptive error there.

use std::os::raw::{c_char, c_void};

pub const QB_SELECTION_EVENT_SELECTION: i32 = 0;
pub const QB_SELECTION_EVENT_SELECTION_MISSED: i32 = 1;
pub const QB_SELECTION_EVENT_MOUSE_DOWN: i32 = 2;
pub const QB_SELECTION_EVENT_MOUSE_WHEEL: i32 = 3;
pub const QB_SELECTION_EVENT_KEY_DOWN: i32 = 4;
pub const QB_SELECTION_EVENT_STATUS: i32 = 5;
pub const QB_SELECTION_EVENT_ERROR: i32 = 6;

/// Opaque C++ engine handle.
pub enum QbEngine {}

/// Borrowed array of UTF-8 program names.
#[repr(C)]
pub struct QbSelectionStringList {
    pub items: *const *const c_char,
    pub count: u32,
}

/// Start-time configuration.
#[repr(C)]
pub struct QbSelectionConfig {
    pub passive_mode: i32,
    pub enable_clipboard: i32,
    pub debug: i32,
    pub global_exclude_list: QbSelectionStringList,
    pub exclude_clipboard_cursor_detect: QbSelectionStringList,
    pub include_clipboard_delay_read: QbSelectionStringList,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct QbSelectionPoint {
    pub x: i32,
    pub y: i32,
}

/// Value-only event crossing the C ABI boundary.
#[repr(C)]
pub struct QbSelectionEvent {
    pub kind: i32,
    pub text: *const c_char,
    pub program_name: *const c_char,
    pub start_top: QbSelectionPoint,
    pub start_bottom: QbSelectionPoint,
    pub end_top: QbSelectionPoint,
    pub end_bottom: QbSelectionPoint,
    pub mouse_pos_start: QbSelectionPoint,
    pub mouse_pos_end: QbSelectionPoint,
    pub method: i32,
    pub pos_level: i32,
    pub reason: *const c_char,
    pub x: i32,
    pub y: i32,
    pub vk_code: i32,
    pub sys: i32,
    pub message: *const c_char,
}

impl Default for QbSelectionEvent {
    fn default() -> Self {
        // SAFETY: all-zero is a valid value for this plain C struct; the
        // pointers become null, which every reader treats as an empty string.
        unsafe { std::mem::zeroed() }
    }
}

/// Owned selection result. Strings are released by `qb_sel_selection_info_clear`.
#[repr(C)]
#[derive(Default)]
pub struct QbSelectionInfo {
    pub text: *mut c_char,
    pub program_name: *mut c_char,
    pub start_top: QbSelectionPoint,
    pub start_bottom: QbSelectionPoint,
    pub end_top: QbSelectionPoint,
    pub end_bottom: QbSelectionPoint,
    pub mouse_pos_start: QbSelectionPoint,
    pub mouse_pos_end: QbSelectionPoint,
    pub method: i32,
    pub pos_level: i32,
}

pub type QbSelectionEventCallback =
    Option<unsafe extern "C" fn(event: *const QbSelectionEvent, user_data: *mut c_void)>;

#[cfg(windows)]
mod platform {
    use super::*;

    extern "C" {
        pub fn qb_sel_engine_create() -> *mut QbEngine;
        pub fn qb_sel_engine_destroy(engine: *mut QbEngine);
        pub fn qb_sel_engine_start(
            engine: *mut QbEngine,
            config: *const QbSelectionConfig,
            callback: QbSelectionEventCallback,
            user_data: *mut c_void,
            error_message: *mut *mut c_char,
        ) -> i32;
        pub fn qb_sel_engine_stop(engine: *mut QbEngine);
        pub fn qb_sel_engine_get_current_selection(
            engine: *mut QbEngine,
            out_info: *mut QbSelectionInfo,
            error_message: *mut *mut c_char,
        ) -> i32;
        pub fn qb_sel_engine_reinstall_hooks(engine: *mut QbEngine, error_message: *mut *mut c_char) -> i32;
        pub fn qb_sel_string_free(value: *mut c_char);
        pub fn qb_sel_selection_info_clear(info: *mut QbSelectionInfo);
        pub fn qb_sel_current_cursor_pos(x: *mut i32, y: *mut i32) -> i32;
        #[allow(dead_code)]
        pub fn qb_sel_test_peek_event_roundtrip() -> i32;
        #[allow(dead_code)]
        pub fn qb_sel_test_clipboard_peek_event_name() -> *const u16;
        #[allow(dead_code)]
        pub fn qb_sel_test_self_toolbar_class_name() -> *const u16;
        #[allow(dead_code)]
        pub fn qb_sel_test_is_self_toolbar_class(class_name: *const u16) -> i32;
        #[allow(dead_code)]
        pub fn qb_sel_test_engine_hook_window(engine: *mut QbEngine) -> isize;
        #[allow(dead_code)]
        pub fn qb_sel_test_engine_post_hook_message(
            engine: *mut QbEngine,
            message: u32,
            wparam: usize,
            lparam: isize,
        ) -> i32;
        #[allow(dead_code)]
        pub fn qb_sel_test_create_invisible_edit_window() -> isize;
        #[allow(dead_code)]
        pub fn qb_sel_test_destroy_invisible_edit_window(edit_hwnd: isize) -> i32;
        #[allow(dead_code)]
        pub fn qb_sel_test_set_edit_text(edit_hwnd: isize, text: *const u16) -> i32;
        #[allow(dead_code)]
        pub fn qb_sel_test_set_edit_selection(edit_hwnd: isize, start: u32, end: u32) -> i32;
        #[allow(dead_code)]
        pub fn qb_sel_test_read_window_selection(
            hwnd: isize,
            out_info: *mut QbSelectionInfo,
            error_message: *mut *mut c_char,
        ) -> i32;
    }
}

#[cfg(not(windows))]
mod platform {
    use super::*;

    pub unsafe fn qb_sel_engine_create() -> *mut QbEngine {
        std::ptr::null_mut()
    }

    pub unsafe fn qb_sel_engine_destroy(_engine: *mut QbEngine) {}

    pub unsafe fn qb_sel_engine_start(
        _engine: *mut QbEngine,
        _config: *const QbSelectionConfig,
        _callback: QbSelectionEventCallback,
        _user_data: *mut c_void,
        error_message: *mut *mut c_char,
    ) -> i32 {
        if !error_message.is_null() {
            *error_message = std::ptr::null_mut();
        }
        0
    }

    pub unsafe fn qb_sel_engine_stop(_engine: *mut QbEngine) {}

    pub unsafe fn qb_sel_engine_get_current_selection(
        _engine: *mut QbEngine,
        _out_info: *mut QbSelectionInfo,
        error_message: *mut *mut c_char,
    ) -> i32 {
        if !error_message.is_null() {
            *error_message = std::ptr::null_mut();
        }
        -1
    }

    pub unsafe fn qb_sel_engine_reinstall_hooks(
        _engine: *mut QbEngine,
        error_message: *mut *mut c_char,
    ) -> i32 {
        if !error_message.is_null() {
            *error_message = std::ptr::null_mut();
        }
        0
    }

    pub unsafe fn qb_sel_string_free(_value: *mut c_char) {}

    pub unsafe fn qb_sel_selection_info_clear(_info: *mut QbSelectionInfo) {}

    pub unsafe fn qb_sel_current_cursor_pos(_x: *mut i32, _y: *mut i32) -> i32 {
        0
    }

    #[allow(dead_code)]
    pub unsafe fn qb_sel_test_peek_event_roundtrip() -> i32 {
        0
    }

    #[allow(dead_code)]
    pub unsafe fn qb_sel_test_clipboard_peek_event_name() -> *const u16 {
        std::ptr::null()
    }

    #[allow(dead_code)]
    pub unsafe fn qb_sel_test_self_toolbar_class_name() -> *const u16 {
        std::ptr::null()
    }

    #[allow(dead_code)]
    pub unsafe fn qb_sel_test_is_self_toolbar_class(_class_name: *const u16) -> i32 {
        0
    }

    #[allow(dead_code)]
    pub unsafe fn qb_sel_test_engine_hook_window(_engine: *mut QbEngine) -> isize {
        0
    }

    #[allow(dead_code)]
    pub unsafe fn qb_sel_test_engine_post_hook_message(
        _engine: *mut QbEngine,
        _message: u32,
        _wparam: usize,
        _lparam: isize,
    ) -> i32 {
        0
    }

    #[allow(dead_code)]
    pub unsafe fn qb_sel_test_create_invisible_edit_window() -> isize {
        0
    }

    #[allow(dead_code)]
    pub unsafe fn qb_sel_test_destroy_invisible_edit_window(_edit_hwnd: isize) -> i32 {
        0
    }

    #[allow(dead_code)]
    pub unsafe fn qb_sel_test_set_edit_text(_edit_hwnd: isize, _text: *const u16) -> i32 {
        0
    }

    #[allow(dead_code)]
    pub unsafe fn qb_sel_test_set_edit_selection(_edit_hwnd: isize, _start: u32, _end: u32) -> i32 {
        0
    }

    #[allow(dead_code)]
    pub unsafe fn qb_sel_test_read_window_selection(
        _hwnd: isize,
        _out_info: *mut QbSelectionInfo,
        error_message: *mut *mut c_char,
    ) -> i32 {
        if !error_message.is_null() {
            *error_message = std::ptr::null_mut();
        }
        -1
    }
}

pub use platform::*;
