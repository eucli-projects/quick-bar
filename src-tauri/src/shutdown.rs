use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use tauri::Manager;

use crate::fw_window::{report_current_window_bounds, FwWindowState};
use crate::quick_bar_backend::selection_observer::SelectionObserverState;
use crate::single_instance;
use crate::toolbar_window::ToolbarState;

#[derive(Clone)]
pub(crate) struct ShutdownState {
    window: Arc<FwWindowState>,
    toolbar: Arc<ToolbarState>,
    selection_observer: Arc<SelectionObserverState>,
    desktop_identifier: Arc<String>,
    shutting_down: Arc<AtomicBool>,
}

impl ShutdownState {
    pub(crate) fn new(
        window: Arc<FwWindowState>,
        toolbar: Arc<ToolbarState>,
        selection_observer: Arc<SelectionObserverState>,
        desktop_identifier: String,
    ) -> Self {
        Self {
            window,
            toolbar,
            selection_observer,
            desktop_identifier: Arc::new(desktop_identifier),
            shutting_down: Arc::new(AtomicBool::new(false)),
        }
    }

    pub(crate) fn is_shutting_down(&self) -> bool {
        self.shutting_down.load(Ordering::Acquire)
    }

    pub(crate) fn shutdown(&self, app: tauri::AppHandle) {
        if self.shutting_down.swap(true, Ordering::AcqRel) {
            return;
        }
        if let Some(window) = app.get_webview_window("main") {
            report_current_window_bounds(&window, &self.window);
        }
        self.selection_observer.stop();
        self.toolbar.shutdown();
        single_instance::remove_current_instance_state(&self.desktop_identifier);
        app.exit(0);
    }
}
