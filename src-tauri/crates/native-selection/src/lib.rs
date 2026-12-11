//! `native-selection`: a static, N-API-free Windows text-selection engine.
//!
//! The crate wraps the vendored selection-hook v2.1.2 C++ core
//! (MIT licensed, see `THIRD_PARTY_LICENSE_SELECTION_HOOK.txt`) behind a
//! small, safe Rust API. All native threads are owned by the engine:
//!
//! - a hook thread with a hidden top-level window that listens for power,
//!   session-unlock, watchdog, and manual reinstall events;
//! - a gesture dispatcher that turns low-level input snapshots into mouse /
//!   keyboard notifications and automatic selection requests;
//! - an MTA retrieval worker with bounded shutdown;
//! - a dedicated synchronous COM thread for `get_current_selection()`.

mod ffi;

use std::ffi::{CStr, CString};
use std::os::raw::{c_char, c_void};
use std::sync::Mutex;

/// Sentinel value indicating a coordinate is unavailable (-99999).
pub const INVALID_COORDINATE: i32 = -99999;

/// Programs that never trigger automatic selection retrieval on Windows.
pub const WINDOWS_PREDEFINED_BLACKLIST: &[&str] = &[
    "explorer.exe",
    "snipaste.exe",
    "pixpin.exe",
    "sharex.exe",
    "excel.exe",
    "powerpnt.exe",
    "photoshop.exe",
    "illustrator.exe",
    "adobe premiere pro.exe",
    "afterfx.exe",
    "adobe audition.exe",
    "blender.exe",
    "3dsmax.exe",
    "maya.exe",
    "acad.exe",
    "sldworks.exe",
    "mstsc.exe",
];

/// Programs that bypass clipboard cursor-shape rejection.
pub const WINDOWS_EXCLUDE_CLIPBOARD_CURSOR_DETECT: &[&str] = &["acrobat.exe", "wps.exe", "cajviewer.exe"];

/// Programs that need extra settling time after a simulated copy.
pub const WINDOWS_INCLUDE_CLIPBOARD_DELAY_READ: &[&str] =
    &["acrobat.exe", "wps.exe", "cajviewer.exe", "foxitphantom.exe"];

/// A point in physical screen coordinates.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ScreenPoint {
    pub x: i32,
    pub y: i32,
}

/// How the selected text was retrieved.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(i32)]
pub enum SelectionMethod {
    None = 0,
    Uia = 1,
    FocusControl = 2,
    Accessible = 3,
    Clipboard = 99,
}

/// How much screen-position information is available for a selection.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(i32)]
pub enum PositionLevel {
    None = 0,
    MouseSingle = 1,
    MouseDual = 2,
    SelFull = 3,
    SelDetailed = 4,
}

/// Raw selection result in physical screen coordinates.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RawSelectionInfo {
    pub text: String,
    pub program_name: String,
    pub start_top: ScreenPoint,
    pub start_bottom: ScreenPoint,
    pub end_top: ScreenPoint,
    pub end_bottom: ScreenPoint,
    pub mouse_pos_start: ScreenPoint,
    pub mouse_pos_end: ScreenPoint,
    pub method: SelectionMethod,
    pub pos_level: PositionLevel,
}

/// Events delivered to the engine callback.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum NativeSelectionEvent {
    Selection(RawSelectionInfo),
    SelectionMissed {
        reason: String,
        program_name: String,
        method: SelectionMethod,
        pos_level: PositionLevel,
    },
    MouseDown {
        x: i32,
        y: i32,
    },
    MouseWheel,
    KeyDown {
        vk_code: i32,
        sys: bool,
    },
    Status(String),
    Error(String),
}

/// Configuration passed to [`NativeSelectionEngine::start`].
#[derive(Clone, Debug)]
pub struct SelectionConfig {
    pub global_exclude_list: Vec<String>,
    pub exclude_clipboard_cursor_detect: Vec<String>,
    pub include_clipboard_delay_read: Vec<String>,
    pub passive_mode: bool,
    pub enable_clipboard: bool,
    pub debug: bool,
}

impl SelectionConfig {
    pub fn windows_default() -> Self {
        Self {
            global_exclude_list: WINDOWS_PREDEFINED_BLACKLIST.iter().map(|s| (*s).to_string()).collect(),
            exclude_clipboard_cursor_detect: WINDOWS_EXCLUDE_CLIPBOARD_CURSOR_DETECT
                .iter()
                .map(|s| (*s).to_string())
                .collect(),
            include_clipboard_delay_read: WINDOWS_INCLUDE_CLIPBOARD_DELAY_READ
                .iter()
                .map(|s| (*s).to_string())
                .collect(),
            passive_mode: false,
            enable_clipboard: true,
            debug: false,
        }
    }
}

fn is_usable_point(point: ScreenPoint) -> bool {
    point.x != INVALID_COORDINATE && point.y != INVALID_COORDINATE
}

fn point_with_offset(point: ScreenPoint, y_offset: i32) -> Option<ScreenPoint> {
    is_usable_point(point).then_some(ScreenPoint {
        x: point.x,
        y: point.y + y_offset,
    })
}

fn first_usable_point(points: &[ScreenPoint]) -> Option<ScreenPoint> {
    points.iter().find_map(|point| point_with_offset(*point, 0))
}

fn same_point(left: ScreenPoint, right: ScreenPoint) -> bool {
    is_usable_point(left) && is_usable_point(right) && left == right
}

fn same_line(info: &RawSelectionInfo) -> bool {
    is_usable_point(info.start_top)
        && is_usable_point(info.start_bottom)
        && is_usable_point(info.end_top)
        && is_usable_point(info.end_bottom)
        && info.start_top.y == info.end_top.y
        && info.start_bottom.y == info.end_bottom.y
}

/// Compute the anchor point for the selection popup.
///
/// Strictly equivalent to `referencePoint(selectionData)` from
/// `scripts/selection-hook-worker.cjs`.
pub fn compute_anchor_point(info: &RawSelectionInfo) -> Option<ScreenPoint> {
    match info.pos_level {
        PositionLevel::MouseSingle => point_with_offset(info.mouse_pos_end, 16),
        PositionLevel::MouseDual => {
            if !is_usable_point(info.mouse_pos_start) || !is_usable_point(info.mouse_pos_end) {
                return first_usable_point(&[info.end_bottom, info.mouse_pos_end, info.start_bottom]);
            }
            let y_distance = info.mouse_pos_end.y - info.mouse_pos_start.y;
            let x_distance = info.mouse_pos_end.x - info.mouse_pos_start.x;
            if y_distance.abs() > 14 {
                return point_with_offset(info.mouse_pos_end, if y_distance > 0 { 16 } else { -16 });
            }
            Some(ScreenPoint {
                x: info.mouse_pos_end.x,
                y: if x_distance > 0 {
                    info.mouse_pos_end.y.max(info.mouse_pos_start.y)
                } else {
                    info.mouse_pos_end.y.min(info.mouse_pos_start.y)
                } + 16,
            })
        }
        PositionLevel::SelFull | PositionLevel::SelDetailed => {
            let has_mouse = is_usable_point(info.mouse_pos_start) && is_usable_point(info.mouse_pos_end);
            if !has_mouse {
                return point_with_offset(info.end_bottom, 4);
            }
            let is_double_click = same_point(info.mouse_pos_start, info.mouse_pos_end);
            let is_single_line = same_line(info);
            if is_double_click && is_single_line {
                return Some(ScreenPoint {
                    x: info.mouse_pos_end.x,
                    y: info.end_bottom.y + 4,
                });
            }
            if is_single_line {
                let direction = info.mouse_pos_end.x - info.mouse_pos_start.x;
                return point_with_offset(
                    if direction > 0 {
                        info.end_bottom
                    } else {
                        info.start_bottom
                    },
                    4,
                );
            }
            let direction = info.mouse_pos_end.y - info.mouse_pos_start.y;
            point_with_offset(
                if direction > 0 {
                    info.end_bottom
                } else {
                    info.start_top
                },
                if direction > 0 { 4 } else { -4 },
            )
        }
        PositionLevel::None => first_usable_point(&[info.end_bottom, info.mouse_pos_end, info.start_bottom]),
    }
}

/// Current cursor position in physical screen coordinates.
pub fn current_cursor_pos() -> Option<ScreenPoint> {
    let mut x: i32 = 0;
    let mut y: i32 = 0;
    // SAFETY: both pointers refer to valid, writable i32 locals.
    if unsafe { ffi::qb_sel_current_cursor_pos(&mut x, &mut y) } == 1 {
        Some(ScreenPoint { x, y })
    } else {
        None
    }
}

fn selection_method_from_i32(value: i32) -> SelectionMethod {
    match value {
        1 => SelectionMethod::Uia,
        2 => SelectionMethod::FocusControl,
        3 => SelectionMethod::Accessible,
        99 => SelectionMethod::Clipboard,
        _ => SelectionMethod::None,
    }
}

fn position_level_from_i32(value: i32) -> PositionLevel {
    match value {
        1 => PositionLevel::MouseSingle,
        2 => PositionLevel::MouseDual,
        3 => PositionLevel::SelFull,
        4 => PositionLevel::SelDetailed,
        _ => PositionLevel::None,
    }
}

fn screen_point(point: ffi::QbSelectionPoint) -> ScreenPoint {
    ScreenPoint {
        x: point.x,
        y: point.y,
    }
}

/// Copy a borrowed C string; null is treated as an empty string.
///
/// # Safety
/// `value` must be null or point to a NUL-terminated string valid for the call.
unsafe fn borrowed_string(value: *const c_char) -> String {
    if value.is_null() {
        String::new()
    } else {
        // SAFETY: guaranteed by the caller contract above.
        CStr::from_ptr(value).to_string_lossy().into_owned()
    }
}

/// Take ownership of a C error string allocated by the native layer.
///
/// # Safety
/// `value` must be null or a pointer previously returned by the native API.
unsafe fn take_error_string(value: *mut c_char) -> Option<String> {
    if value.is_null() {
        return None;
    }
    // SAFETY: pointer is a malloc-allocated NUL-terminated string owned by us.
    let message = CStr::from_ptr(value).to_string_lossy().into_owned();
    ffi::qb_sel_string_free(value);
    Some(message)
}

struct CallbackSlot {
    callback: Box<dyn Fn(NativeSelectionEvent) + Send + Sync>,
}

/// Wrapper making the raw engine pointer Send + Sync; all access is serialized
/// by the owning `Mutex`.
struct SendEngineHandle(*mut ffi::QbEngine);
// SAFETY: the native host serializes its own control paths, and Rust access is
// guarded by `NativeSelectionEngine::handle`.
unsafe impl Send for SendEngineHandle {}
unsafe impl Sync for SendEngineHandle {}

/// Wrapper making the callback slot pointer Send + Sync; the native layer only
/// invokes it from one dispatcher thread.
struct SendCallbackSlot(*mut CallbackSlot);
// SAFETY: the slot is immutable after construction and freed only after the
// native engine has stopped all threads.
unsafe impl Send for SendCallbackSlot {}
unsafe impl Sync for SendCallbackSlot {}

/// Rust-facing engine handle. `Send + Sync`; all methods are callable from any
/// thread, including tokio worker threads.
pub struct NativeSelectionEngine {
    handle: Mutex<Option<SendEngineHandle>>,
    callback: SendCallbackSlot,
}

unsafe extern "C" fn callback_trampoline(event: *const ffi::QbSelectionEvent, user_data: *mut c_void) {
    if event.is_null() || user_data.is_null() {
        return;
    }
    // SAFETY: user_data is the CallbackSlot created in start() and kept alive
    // until the native engine has been destroyed.
    let slot = &*(user_data as *const CallbackSlot);
    let native_event = event_from_ffi(&*event);
    // A panic must never unwind across the C ABI boundary.
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        (slot.callback)(native_event);
    }));
}

unsafe fn event_from_ffi(event: &ffi::QbSelectionEvent) -> NativeSelectionEvent {
    match event.kind {
        ffi::QB_SELECTION_EVENT_SELECTION => NativeSelectionEvent::Selection(raw_selection_from_ffi(event)),
        ffi::QB_SELECTION_EVENT_SELECTION_MISSED => NativeSelectionEvent::SelectionMissed {
            reason: borrowed_string(event.reason),
            program_name: borrowed_string(event.program_name),
            method: selection_method_from_i32(event.method),
            pos_level: position_level_from_i32(event.pos_level),
        },
        ffi::QB_SELECTION_EVENT_MOUSE_DOWN => NativeSelectionEvent::MouseDown {
            x: event.x,
            y: event.y,
        },
        ffi::QB_SELECTION_EVENT_MOUSE_WHEEL => NativeSelectionEvent::MouseWheel,
        ffi::QB_SELECTION_EVENT_KEY_DOWN => NativeSelectionEvent::KeyDown {
            vk_code: event.vk_code,
            sys: event.sys != 0,
        },
        ffi::QB_SELECTION_EVENT_ERROR => NativeSelectionEvent::Error(borrowed_string(event.message)),
        ffi::QB_SELECTION_EVENT_STATUS => NativeSelectionEvent::Status(borrowed_string(event.message)),
        unknown => NativeSelectionEvent::Error(format!("unknown native selection event kind {unknown}")),
    }
}

unsafe fn raw_selection_from_ffi(event: &ffi::QbSelectionEvent) -> RawSelectionInfo {
    RawSelectionInfo {
        text: borrowed_string(event.text),
        program_name: borrowed_string(event.program_name),
        start_top: screen_point(event.start_top),
        start_bottom: screen_point(event.start_bottom),
        end_top: screen_point(event.end_top),
        end_bottom: screen_point(event.end_bottom),
        mouse_pos_start: screen_point(event.mouse_pos_start),
        mouse_pos_end: screen_point(event.mouse_pos_end),
        method: selection_method_from_i32(event.method),
        pos_level: position_level_from_i32(event.pos_level),
    }
}

fn to_cstring_list(values: &[String]) -> Vec<CString> {
    values
        .iter()
        .filter_map(|value| CString::new(value.as_str()).ok())
        .collect()
}

impl NativeSelectionEngine {
    /// Start hooks, dispatcher, MTA worker, and the synchronous query thread.
    pub fn start<F>(config: SelectionConfig, callback: F) -> Result<Self, String>
    where
        F: Fn(NativeSelectionEvent) + Send + Sync + 'static,
    {
        let global_exclude = to_cstring_list(&config.global_exclude_list);
        let exclude_cursor = to_cstring_list(&config.exclude_clipboard_cursor_detect);
        let delay_read = to_cstring_list(&config.include_clipboard_delay_read);
        // The pointer arrays must outlive the native start call; `string_list`
        // keeps each array alive through this local binding.
        let global_ptrs: Vec<*const c_char> = global_exclude.iter().map(|item| item.as_ptr()).collect();
        let cursor_ptrs: Vec<*const c_char> = exclude_cursor.iter().map(|item| item.as_ptr()).collect();
        let delay_ptrs: Vec<*const c_char> = delay_read.iter().map(|item| item.as_ptr()).collect();

        let c_config = ffi::QbSelectionConfig {
            passive_mode: i32::from(config.passive_mode),
            enable_clipboard: i32::from(config.enable_clipboard),
            debug: i32::from(config.debug),
            global_exclude_list: ffi::QbSelectionStringList {
                items: global_ptrs.as_ptr(),
                count: global_ptrs.len() as u32,
            },
            exclude_clipboard_cursor_detect: ffi::QbSelectionStringList {
                items: cursor_ptrs.as_ptr(),
                count: cursor_ptrs.len() as u32,
            },
            include_clipboard_delay_read: ffi::QbSelectionStringList {
                items: delay_ptrs.as_ptr(),
                count: delay_ptrs.len() as u32,
            },
        };

        let callback_slot = Box::into_raw(Box::new(CallbackSlot {
            callback: Box::new(callback),
        }));

        // SAFETY: all pointers below are valid for the duration of the calls;
        // the native layer copies configuration and callback values.
        unsafe {
            let handle = ffi::qb_sel_engine_create();
            if handle.is_null() {
                drop(Box::from_raw(callback_slot));
                return Err("failed to allocate the native selection engine".to_string());
            }

            let mut error_message: *mut c_char = std::ptr::null_mut();
            let started = ffi::qb_sel_engine_start(
                handle,
                &c_config,
                Some(callback_trampoline),
                callback_slot as *mut c_void,
                &mut error_message,
            );
            if started != 1 {
                let message = take_error_string(error_message)
                    .unwrap_or_else(|| "failed to start the native selection engine".to_string());
                ffi::qb_sel_engine_destroy(handle);
                drop(Box::from_raw(callback_slot));
                return Err(message);
            }

            Ok(Self {
                handle: Mutex::new(Some(SendEngineHandle(handle))),
                callback: SendCallbackSlot(callback_slot),
            })
        }
    }

    /// Synchronously query the selection under the cursor.
    ///
    /// Safe to call from any thread; the native side uses a dedicated MTA COM
    /// thread with a bounded wait.
    pub fn get_current_selection(&self) -> Result<Option<RawSelectionInfo>, String> {
        let guard = self
            .handle
            .lock()
            .map_err(|_| "native selection engine lock poisoned".to_string())?;
        let Some(handle) = guard.as_ref() else {
            return Err("native selection engine is stopped".to_string());
        };

        // SAFETY: handle is valid while the guard is held, out_info is zeroed
        // and the native layer fills owned pointers that we free afterwards.
        unsafe {
            let mut info: ffi::QbSelectionInfo = std::mem::zeroed();
            let mut error_message: *mut c_char = std::ptr::null_mut();
            let result = ffi::qb_sel_engine_get_current_selection(handle.0, &mut info, &mut error_message);
            if result < 0 {
                return Err(take_error_string(error_message)
                    .unwrap_or_else(|| "native selection query failed".to_string()));
            }
            if result == 0 {
                return Ok(None);
            }

            let selection = RawSelectionInfo {
                text: borrowed_string(info.text),
                program_name: borrowed_string(info.program_name),
                start_top: screen_point(info.start_top),
                start_bottom: screen_point(info.start_bottom),
                end_top: screen_point(info.end_top),
                end_bottom: screen_point(info.end_bottom),
                mouse_pos_start: screen_point(info.mouse_pos_start),
                mouse_pos_end: screen_point(info.mouse_pos_end),
                method: selection_method_from_i32(info.method),
                pos_level: position_level_from_i32(info.pos_level),
            };
            ffi::qb_sel_selection_info_clear(&mut info);
            Ok(Some(selection))
        }
    }

    /// Ask the native hook thread to atomically reinstall both low-level hooks.
    pub fn reinstall_hooks(&self) -> Result<(), String> {
        let guard = self
            .handle
            .lock()
            .map_err(|_| "native selection engine lock poisoned".to_string())?;
        let Some(handle) = guard.as_ref() else {
            return Err("native selection engine is stopped".to_string());
        };

        // SAFETY: handle is valid while the guard is held.
        unsafe {
            let mut error_message: *mut c_char = std::ptr::null_mut();
            if ffi::qb_sel_engine_reinstall_hooks(handle.0, &mut error_message) != 1 {
                return Err(take_error_string(error_message).unwrap_or_else(|| {
                    "failed to request native hook reinstallation".to_string()
                }));
            }
        }
        Ok(())
    }

    /// Stop all native threads. Idempotent; no callback fires after it returns.
    pub fn stop(&self) {
        let mut guard = match self.handle.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        if let Some(handle) = guard.take() {
            // SAFETY: this is the unique live handle; stop joins/abandons all
            // native threads before destroy frees the host.
            unsafe {
                ffi::qb_sel_engine_stop(handle.0);
                ffi::qb_sel_engine_destroy(handle.0);
            }
        }
    }
}

impl Drop for NativeSelectionEngine {
    fn drop(&mut self) {
        self.stop();
        // SAFETY: the native engine has been destroyed, so no thread can invoke
        // the callback slot anymore; this was the unique owning pointer.
        unsafe {
            drop(Box::from_raw(self.callback.0));
        }
    }
}

#[cfg(test)]
mod tests {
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
}
