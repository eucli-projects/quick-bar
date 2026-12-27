//! Win32 window thread, layered presentation and thread-safe controller.

#[cfg(windows)]
#[path = "window_win32.rs"]
mod imp;
#[cfg(windows)]
pub use imp::NativeToolbarController;

#[cfg(not(windows))]
#[path = "window_stub.rs"]
mod stub;
#[cfg(not(windows))]
pub use stub::NativeToolbarController;
