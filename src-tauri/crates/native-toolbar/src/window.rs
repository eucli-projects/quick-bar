//! Win32 window thread, layered presentation and thread-safe controller.

#[cfg(windows)]
mod imp {
    use std::ptr;
    use std::sync::atomic::{AtomicBool, AtomicIsize, Ordering};
    use std::sync::mpsc::{self, RecvTimeoutError, SyncSender};
    use std::sync::{Arc, Mutex};
    use std::thread::{self, JoinHandle};
    use std::time::Duration;

    use windows::core::{w, PCWSTR, PWSTR};
    use windows::Win32::Foundation::{
        GetLastError, COLORREF, ERROR_CLASS_ALREADY_EXISTS, HANDLE, HINSTANCE, HWND, LPARAM,
        LRESULT, POINT, RECT, SIZE, WPARAM,
    };
    use windows::Win32::Graphics::Gdi::{
        CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GetDC, ReleaseDC,
        ScreenToClient, SelectObject, AC_SRC_ALPHA, AC_SRC_OVER, BITMAPINFO, BITMAPINFOHEADER,
        BI_RGB, BLENDFUNCTION, DIB_RGB_COLORS,
    };
    use windows::Win32::UI::Controls::{
        TOOLTIPS_CLASSW, TOOLTIP_FLAGS, TTF_IDISHWND, TTF_TRANSPARENT, TTM_ACTIVATE, TTM_ADDTOOLW,
        TTM_POP, TTM_RELAYEVENT, TTM_UPDATETIPTEXTW, TTS_ALWAYSTIP, TTS_NOPREFIX, TTTOOLINFOW,
        WM_MOUSELEAVE,
    };
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        TrackMouseEvent, TME_LEAVE, TRACKMOUSEEVENT,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetCursorPos,
        GetMessageW, GetWindowLongPtrW, LoadCursorW, PostMessageW, PostQuitMessage, RegisterClassW,
        SendMessageW, SetCursor, SetWindowLongPtrW, SetWindowPos, ShowWindow, TranslateMessage,
        UpdateLayeredWindow, GWLP_USERDATA, HMENU, HWND_TOPMOST, IDC_ARROW, IDC_HAND,
        MA_NOACTIVATE, MSG, SET_WINDOW_POS_FLAGS, SWP_NOACTIVATE, SWP_SHOWWINDOW, SW_HIDE,
        ULW_ALPHA, WINDOW_EX_STYLE, WINDOW_STYLE, WM_APP, WM_DESTROY, WM_ERASEBKGND,
        WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MOUSEACTIVATE, WM_MOUSEMOVE, WM_SETCURSOR, WNDCLASSW,
        WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_POPUP,
    };

    use crate::layout::{self, ToolbarLayout};
    use crate::renderer::{premultiplied_rgba_to_bgra, render_toolbar};
    use crate::{
        IconRasterizer, ToolbarBounds, ToolbarButtonItem, ToolbarShowRequest, ToolbarUiEvent,
    };

    const WINDOW_CLASS_NAME: PCWSTR = w!("NativeToolbarWindow");
    const WINDOW_TITLE: PCWSTR = w!("Quick Bar Native Toolbar");
    const WM_APP_SHOW: u32 = WM_APP + 1;
    const WM_APP_HIDE: u32 = WM_APP + 2;
    const WM_APP_SHUTDOWN: u32 = WM_APP + 3;
    const SHOW_WAIT_TIMEOUT: Duration = Duration::from_millis(500);
    const STARTUP_TIMEOUT: Duration = Duration::from_secs(5);
    const WINDOW_EX_STYLE_VALUE: WINDOW_EX_STYLE = WINDOW_EX_STYLE(
        WS_EX_LAYERED.0 | WS_EX_TOOLWINDOW.0 | WS_EX_TOPMOST.0 | WS_EX_NOACTIVATE.0,
    );
    const TOOLTIP_EX_STYLE_VALUE: WINDOW_EX_STYLE =
        WINDOW_EX_STYLE(WS_EX_TOPMOST.0 | WS_EX_NOACTIVATE.0);
    const TOOLTIP_STYLE_VALUE: WINDOW_STYLE =
        WINDOW_STYLE(WS_POPUP.0 | TTS_ALWAYSTIP | TTS_NOPREFIX);
    const TOOLTIP_FLAGS_VALUE: TOOLTIP_FLAGS = TOOLTIP_FLAGS(TTF_IDISHWND.0 | TTF_TRANSPARENT.0);

    /// Handle to the background Win32 toolbar thread.
    pub struct NativeToolbarController {
        shared: Arc<Shared>,
        show_gate: Mutex<()>,
        thread: Mutex<Option<JoinHandle<()>>>,
    }

    struct Shared {
        hwnd: AtomicIsize,
        visible: AtomicBool,
        test_invisible: AtomicBool,
        bounds: Mutex<Option<ToolbarBounds>>,
        pending_show: Mutex<Option<PendingShow>>,
        window_thread: Mutex<Option<thread::ThreadId>>,
        on_event: Box<dyn Fn(ToolbarUiEvent) + Send + Sync>,
    }

    struct PendingShow {
        request: ToolbarShowRequest,
        response: SyncSender<Result<ToolbarBounds, String>>,
    }

    impl Shared {
        fn new(on_event: Box<dyn Fn(ToolbarUiEvent) + Send + Sync>) -> Self {
            Self {
                hwnd: AtomicIsize::new(0),
                visible: AtomicBool::new(false),
                test_invisible: AtomicBool::new(false),
                bounds: Mutex::new(None),
                pending_show: Mutex::new(None),
                window_thread: Mutex::new(None),
                on_event,
            }
        }

        fn hwnd(&self) -> HWND {
            let raw = self.hwnd.load(Ordering::Acquire);
            HWND(raw as *mut core::ffi::c_void)
        }

        fn publish_hwnd(&self, hwnd: HWND) {
            self.hwnd.store(hwnd.0 as isize, Ordering::Release);
        }

        fn clear_hwnd(&self) {
            self.hwnd.store(0, Ordering::Release);
        }

        fn is_window_thread(&self) -> bool {
            self.window_thread
                .lock()
                .ok()
                .and_then(|thread_id| *thread_id)
                .is_some_and(|thread_id| thread_id == thread::current().id())
        }
    }

    impl NativeToolbarController {
        /// Creates the hidden toolbar window and starts its message loop.
        pub fn new<R, F>(rasterizer: Arc<R>, on_event: F) -> Result<Self, String>
        where
            R: IconRasterizer + 'static,
            F: Fn(ToolbarUiEvent) + Send + Sync + 'static,
        {
            let shared = Arc::new(Shared::new(Box::new(on_event)));
            let (startup_tx, startup_rx) = mpsc::sync_channel(1);
            let rasterizer: Arc<dyn IconRasterizer> = rasterizer;
            let thread_shared = Arc::clone(&shared);
            let handle = thread::Builder::new()
                .name("native-toolbar".to_string())
                .spawn(move || run_window_thread(thread_shared, rasterizer, startup_tx))
                .map_err(|error| format!("启动原生浮动条线程失败: {error}"))?;

            match startup_rx.recv_timeout(STARTUP_TIMEOUT) {
                Ok(Ok(())) => Ok(Self {
                    shared,
                    show_gate: Mutex::new(()),
                    thread: Mutex::new(Some(handle)),
                }),
                Ok(Err(error)) => {
                    let _ = handle.join();
                    Err(error)
                }
                Err(_) => Err("原生浮动条线程启动超时".to_string()),
            }
        }

        /// Shows the toolbar and blocks until the window is on screen.
        pub fn show(&self, request: ToolbarShowRequest) -> Result<ToolbarBounds, String> {
            let _gate = self
                .show_gate
                .lock()
                .map_err(|_| "原生浮动条显示锁失效".to_string())?;
            if self.shared.is_window_thread() {
                return Err("不能从原生浮动条线程同步显示浮动条".to_string());
            }
            let hwnd = self.shared.hwnd();
            if hwnd.0.is_null() {
                return Err("原生浮动条窗口不存在".to_string());
            }

            let (response_tx, response_rx) = mpsc::sync_channel(1);
            {
                let mut pending = self
                    .shared
                    .pending_show
                    .lock()
                    .map_err(|_| "原生浮动条显示请求锁定失败".to_string())?;
                if let Some(previous) = pending.take() {
                    let _ = previous
                        .response
                        .send(Err("原生浮动条显示请求已被取代".to_string()));
                }
                *pending = Some(PendingShow {
                    request,
                    response: response_tx,
                });
            }

            unsafe {
                PostMessageW(hwnd, WM_APP_SHOW, WPARAM(0), LPARAM(0))
                    .map_err(|error| format!("显示原生浮动条失败: {error}"))?;
            }

            match response_rx.recv_timeout(SHOW_WAIT_TIMEOUT) {
                Ok(result) => result,
                Err(RecvTimeoutError::Timeout) => Err("原生浮动条显示超时".to_string()),
                Err(RecvTimeoutError::Disconnected) => Err("原生浮动条线程已退出".to_string()),
            }
        }

        /// Hides the toolbar immediately and clears shared visibility state.
        pub fn hide(&self) -> Result<(), String> {
            self.shared.visible.store(false, Ordering::Release);
            {
                let mut bounds = self
                    .shared
                    .bounds
                    .lock()
                    .map_err(|_| "原生浮动条位置状态锁定失败".to_string())?;
                *bounds = None;
            }
            {
                let mut pending = self
                    .shared
                    .pending_show
                    .lock()
                    .map_err(|_| "原生浮动条显示请求锁定失败".to_string())?;
                if let Some(pending) = pending.take() {
                    let _ = pending.response.send(Err("原生浮动条已被隐藏".to_string()));
                }
            }
            let hwnd = self.shared.hwnd();
            if hwnd.0.is_null() {
                return Ok(());
            }
            unsafe {
                PostMessageW(hwnd, WM_APP_HIDE, WPARAM(0), LPARAM(0))
                    .map_err(|error| format!("隐藏原生浮动条失败: {error}"))
            }
        }

        pub fn is_visible(&self) -> bool {
            self.shared.visible.load(Ordering::Acquire)
        }

        pub fn current_bounds(&self) -> Option<ToolbarBounds> {
            self.shared.bounds.lock().ok().and_then(|bounds| *bounds)
        }

        pub fn contains_point(&self, x: i32, y: i32) -> bool {
            self.current_bounds()
                .is_some_and(|bounds| bounds.contains(x, y))
        }

        /// Raw `HWND` pointer of the native window, or `0` before creation and
        /// after shutdown. Integration tests use this to inspect Win32 state
        /// and post messages directly to the real window.
        pub fn hwnd_raw(&self) -> isize {
            self.shared.hwnd.load(Ordering::Acquire)
        }

        /// Test hook: renders the layered window with zero source alpha so
        /// automated tests never flash a popup on the user's screen.
        #[doc(hidden)]
        pub fn set_test_invisible(&self, invisible: bool) {
            self.shared
                .test_invisible
                .store(invisible, Ordering::Release);
        }

        /// Stops the window thread. Idempotent and safe from the callback
        /// thread (it then skips joining itself).
        pub fn shutdown(&self) {
            self.shared.visible.store(false, Ordering::Release);
            if let Ok(mut bounds) = self.shared.bounds.lock() {
                *bounds = None;
            }
            if let Ok(mut pending) = self.shared.pending_show.lock() {
                pending.take();
            }
            let hwnd = self.shared.hwnd();
            if !hwnd.0.is_null() {
                unsafe {
                    let _ = PostMessageW(hwnd, WM_APP_SHUTDOWN, WPARAM(0), LPARAM(0));
                }
            }
            let mut slot = match self.thread.lock() {
                Ok(slot) => slot,
                Err(poisoned) => poisoned.into_inner(),
            };
            if let Some(handle) = slot.take() {
                if handle.thread().id() != thread::current().id() {
                    let _ = handle.join();
                }
            }
        }
    }

    impl Drop for NativeToolbarController {
        fn drop(&mut self) {
            self.shutdown();
        }
    }

    struct WindowState {
        hwnd: HWND,
        tip_hwnd: HWND,
        shared: Arc<Shared>,
        rasterizer: Arc<dyn IconRasterizer>,
        hand_cursor: Option<windows::Win32::UI::WindowsAndMessaging::HCURSOR>,
        arrow_cursor: Option<windows::Win32::UI::WindowsAndMessaging::HCURSOR>,
        layout: ToolbarLayout,
        buttons: Vec<ToolbarButtonItem>,
        selected_text: String,
        anchor_x: i32,
        anchor_y: i32,
        hovered: Option<usize>,
        pressed: Option<usize>,
        tracking_leave: bool,
        tooltip_text: Vec<u16>,
        tooltip_active: bool,
        tooltip_available: bool,
        tooltip_info_size: u32,
        bounds: Option<ToolbarBounds>,
    }

    impl WindowState {
        fn handle_message(&mut self, msg: u32, wparam: WPARAM, lparam: LPARAM) -> Option<LRESULT> {
            match msg {
                WM_APP_SHOW => {
                    self.process_show();
                    Some(LRESULT(0))
                }
                WM_APP_HIDE => {
                    self.hide_now();
                    Some(LRESULT(0))
                }
                WM_MOUSEMOVE => {
                    self.on_mouse_move(wparam, lparam);
                    Some(LRESULT(0))
                }
                WM_MOUSELEAVE => {
                    self.on_mouse_leave();
                    Some(LRESULT(0))
                }
                WM_SETCURSOR => Some(LRESULT(self.on_set_cursor())),
                WM_LBUTTONDOWN => {
                    self.pressed = self.hit_test(lparam);
                    Some(LRESULT(0))
                }
                WM_LBUTTONUP => {
                    self.on_lbutton_up(lparam);
                    Some(LRESULT(0))
                }
                WM_APP_SHUTDOWN => {
                    self.destroy_windows();
                    Some(LRESULT(0))
                }
                _ => None,
            }
        }

        fn process_show(&mut self) {
            let pending = match self.shared.pending_show.lock() {
                Ok(mut pending) => pending.take(),
                Err(_) => None,
            };
            let Some(pending) = pending else {
                return;
            };
            match self.show_request(pending.request) {
                Ok(bounds) => {
                    self.bounds = Some(bounds);
                    self.shared.visible.store(true, Ordering::Release);
                    if let Ok(mut current) = self.shared.bounds.lock() {
                        *current = Some(bounds);
                    }
                    let _ = pending.response.send(Ok(bounds));
                }
                Err(error) => {
                    self.bounds = None;
                    self.shared.visible.store(false, Ordering::Release);
                    if let Ok(mut current) = self.shared.bounds.lock() {
                        *current = None;
                    }
                    unsafe {
                        let _ = ShowWindow(self.hwnd, SW_HIDE);
                    }
                    let _ = pending.response.send(Err(error));
                }
            }
        }

        fn show_request(&mut self, request: ToolbarShowRequest) -> Result<ToolbarBounds, String> {
            let (work_area, scale) =
                layout::monitor_work_area_and_scale(request.anchor_x, request.anchor_y);
            let layout = ToolbarLayout::for_button_count(request.buttons.len(), scale);
            let (x, y) =
                layout::place_window(request.anchor_x, request.anchor_y, &layout, work_area);

            self.layout = layout;
            self.buttons = request.buttons;
            self.selected_text = request.selected_text;
            self.anchor_x = request.anchor_x;
            self.anchor_y = request.anchor_y;
            self.hovered = None;
            self.pressed = None;
            self.tracking_leave = false;
            self.clear_tooltip();

            let bounds = ToolbarBounds {
                x,
                y,
                width: layout.window_width,
                height: layout.window_height,
            };
            self.present(bounds)?;
            self.bounds = Some(bounds);
            Ok(bounds)
        }

        fn hide_now(&mut self) {
            unsafe {
                let _ = ShowWindow(self.hwnd, SW_HIDE);
            }
            self.bounds = None;
            self.hovered = None;
            self.pressed = None;
            self.tracking_leave = false;
            self.clear_tooltip();
            self.shared.visible.store(false, Ordering::Release);
            if let Ok(mut bounds) = self.shared.bounds.lock() {
                *bounds = None;
            }
        }

        fn destroy_windows(&mut self) {
            self.clear_tooltip();
            unsafe {
                if !self.tip_hwnd.0.is_null() {
                    let _ = DestroyWindow(self.tip_hwnd);
                    self.tip_hwnd = HWND::default();
                }
                if !self.hwnd.0.is_null() {
                    let _ = DestroyWindow(self.hwnd);
                }
            }
        }

        fn on_mouse_move(&mut self, wparam: WPARAM, lparam: LPARAM) {
            if !self.tracking_leave {
                let mut track = TRACKMOUSEEVENT {
                    cbSize: std::mem::size_of::<TRACKMOUSEEVENT>() as u32,
                    dwFlags: TME_LEAVE,
                    hwndTrack: self.hwnd,
                    dwHoverTime: 0,
                };
                unsafe {
                    let _ = TrackMouseEvent(&mut track);
                }
                self.tracking_leave = true;
            }

            let hovered = self.hit_test(lparam);
            let changed = hovered != self.hovered;
            if changed {
                self.hovered = hovered;
                self.repaint();
            }
            match hovered {
                Some(index) => {
                    if changed {
                        self.show_tooltip(index);
                    }
                    self.relay_tooltip_event(wparam, lparam);
                }
                None => {
                    if changed {
                        self.clear_tooltip();
                    }
                }
            }
        }

        fn on_mouse_leave(&mut self) {
            self.tracking_leave = false;
            self.hovered = None;
            self.pressed = None;
            self.clear_tooltip();
            self.repaint();
        }

        fn on_lbutton_up(&mut self, lparam: LPARAM) {
            let hit = self.hit_test(lparam);
            let pressed = self.pressed.take();
            let (Some(pressed), Some(hit)) = (pressed, hit) else {
                return;
            };
            if pressed != hit || pressed >= self.buttons.len() {
                return;
            }
            let event = ToolbarUiEvent::ButtonClicked {
                button_id: self.buttons[pressed].id.clone(),
                selected_text: self.selected_text.clone(),
                anchor_x: self.anchor_x,
                anchor_y: self.anchor_y,
            };
            (self.shared.on_event)(event);
        }

        fn hit_test(&self, lparam: LPARAM) -> Option<usize> {
            let x = signed_loword(lparam);
            let y = signed_hiword(lparam);
            self.layout.hit_test(x, y, self.buttons.len())
        }

        fn on_set_cursor(&mut self) -> isize {
            let mut point = POINT::default();
            let over_button = unsafe {
                GetCursorPos(&mut point).is_ok()
                    && ScreenToClient(self.hwnd, &mut point).as_bool()
                    && self
                        .layout
                        .hit_test(point.x, point.y, self.buttons.len())
                        .is_some()
            };
            let cursor = if over_button {
                self.hand_cursor
            } else {
                self.arrow_cursor
            };
            if let Some(cursor) = cursor {
                unsafe {
                    SetCursor(cursor);
                }
            }
            // TRUE: the cursor has been set.
            1
        }

        fn repaint(&mut self) {
            let Some(bounds) = self.bounds else {
                return;
            };
            if let Err(error) = self.present(bounds) {
                eprintln!("[native-toolbar] 重绘原生浮动条失败: {error}");
            }
        }

        fn present(&mut self, bounds: ToolbarBounds) -> Result<(), String> {
            let pixmap = render_toolbar(
                &self.layout,
                &self.buttons,
                self.hovered,
                self.rasterizer.as_ref(),
            )?;
            let bgra = premultiplied_rgba_to_bgra(pixmap.data());
            self.upload_layered(&bgra, bounds)?;
            unsafe {
                SetWindowPos(
                    self.hwnd,
                    HWND_TOPMOST,
                    bounds.x,
                    bounds.y,
                    bounds.width as i32,
                    bounds.height as i32,
                    SET_WINDOW_POS_FLAGS(SWP_NOACTIVATE.0 | SWP_SHOWWINDOW.0),
                )
                .map_err(|error| format!("显示原生浮动条失败: {error}"))
            }
        }

        /// Uploads premultiplied BGRA pixels through a top-down DIB section.
        /// Every intermediate GDI object is released before returning.
        fn upload_layered(&self, bgra: &[u8], bounds: ToolbarBounds) -> Result<(), String> {
            let width = self.layout.window_width;
            let height = self.layout.window_height;
            if bgra.len() != (width as usize * height as usize * 4) {
                return Err("原生浮动条像素缓冲区尺寸不匹配".to_string());
            }
            unsafe {
                let screen_dc = GetDC(None::<&HWND>);
                if screen_dc.0.is_null() {
                    return Err("获取原生浮动条屏幕 DC 失败".to_string());
                }
                let memory_dc = CreateCompatibleDC(screen_dc);
                if memory_dc.0.is_null() {
                    let _ = ReleaseDC(None::<&HWND>, screen_dc);
                    return Err("创建原生浮动条内存 DC 失败".to_string());
                }

                let result = (|| -> Result<(), String> {
                    let info = BITMAPINFO {
                        bmiHeader: BITMAPINFOHEADER {
                            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                            biWidth: width as i32,
                            biHeight: -(height as i32),
                            biPlanes: 1,
                            biBitCount: 32,
                            biCompression: BI_RGB.0,
                            ..Default::default()
                        },
                        ..Default::default()
                    };
                    let mut bits: *mut core::ffi::c_void = ptr::null_mut();
                    let bitmap = CreateDIBSection(
                        memory_dc,
                        &info,
                        DIB_RGB_COLORS,
                        &mut bits,
                        None::<&HANDLE>,
                        0,
                    )
                    .map_err(|error| format!("创建原生浮动条 DIB 失败: {error}"))?;
                    if bits.is_null() {
                        let _ = DeleteObject(bitmap);
                        return Err("原生浮动条 DIB 像素指针为空".to_string());
                    }

                    ptr::copy_nonoverlapping(bgra.as_ptr(), bits as *mut u8, bgra.len());
                    let previous = SelectObject(memory_dc, bitmap);
                    let source_alpha = if self.shared.test_invisible.load(Ordering::Acquire) {
                        0
                    } else {
                        255
                    };
                    let blend = BLENDFUNCTION {
                        BlendOp: AC_SRC_OVER as u8,
                        BlendFlags: 0,
                        SourceConstantAlpha: source_alpha,
                        AlphaFormat: AC_SRC_ALPHA as u8,
                    };
                    let destination = POINT {
                        x: bounds.x,
                        y: bounds.y,
                    };
                    let size = SIZE {
                        cx: width as i32,
                        cy: height as i32,
                    };
                    let source = POINT { x: 0, y: 0 };
                    let update = UpdateLayeredWindow(
                        self.hwnd,
                        screen_dc,
                        Some(&destination),
                        Some(&size),
                        memory_dc,
                        Some(&source),
                        COLORREF(0),
                        Some(&blend),
                        ULW_ALPHA,
                    );
                    SelectObject(memory_dc, previous);
                    let _ = DeleteObject(bitmap);
                    update.map_err(|error| format!("原生浮动条像素上传失败: {error}"))
                })();

                let _ = DeleteDC(memory_dc);
                let _ = ReleaseDC(None::<&HWND>, screen_dc);
                result
            }
        }

        /// Registers the tooltip tool. ComCtl32 v6 accepts the full
        /// `TTTOOLINFOW` size; legacy ComCtl32 (test binaries without a v6
        /// manifest) only accepts the structure without trailing `lpReserved`.
        /// Tooltip registration is an enhancement and must never prevent the
        /// toolbar window from working.
        fn add_tooltip(&mut self) {
            if self.tip_hwnd.0.is_null() {
                return;
            }
            let full_size = std::mem::size_of::<TTTOOLINFOW>() as u32;
            let legacy_size = full_size - std::mem::size_of::<*mut core::ffi::c_void>() as u32;
            // Keep the pointer valid for as long as the tooltip exists.
            let pointer = self.tooltip_text.as_mut_ptr();
            for size in [full_size, legacy_size] {
                let mut info = self.tool_info_with_size(PWSTR(pointer), size);
                let added = unsafe {
                    SendMessageW(
                        self.tip_hwnd,
                        TTM_ADDTOOLW,
                        WPARAM(0),
                        LPARAM(&mut info as *mut TTTOOLINFOW as isize),
                    )
                };
                if added.0 != 0 {
                    self.tooltip_info_size = size;
                    self.tooltip_available = true;
                    return;
                }
            }
            eprintln!("[native-toolbar] 原生浮动条 Tooltip 注册失败，已跳过提示显示");
        }

        fn tool_info(&self, text: PWSTR) -> TTTOOLINFOW {
            self.tool_info_with_size(text, self.tooltip_info_size)
        }

        fn tool_info_with_size(&self, text: PWSTR, cb_size: u32) -> TTTOOLINFOW {
            TTTOOLINFOW {
                cbSize: cb_size,
                uFlags: TOOLTIP_FLAGS_VALUE,
                hwnd: self.hwnd,
                uId: self.hwnd.0 as usize,
                rect: RECT::default(),
                hinst: HINSTANCE::default(),
                lpszText: text,
                lParam: LPARAM(0),
                lpReserved: ptr::null_mut(),
            }
        }

        fn show_tooltip(&mut self, index: usize) {
            if !self.tooltip_available || index >= self.buttons.len() {
                return;
            }
            let mut text: Vec<u16> = self.buttons[index].title.encode_utf16().collect();
            text.push(0);
            self.tooltip_text = text;
            let pointer = self.tooltip_text.as_mut_ptr();
            let mut info = self.tool_info(PWSTR(pointer));
            unsafe {
                SendMessageW(
                    self.tip_hwnd,
                    TTM_UPDATETIPTEXTW,
                    WPARAM(0),
                    LPARAM(&mut info as *mut TTTOOLINFOW as isize),
                );
                if !self.tooltip_active {
                    SendMessageW(self.tip_hwnd, TTM_ACTIVATE, WPARAM(1), LPARAM(0));
                    self.tooltip_active = true;
                }
            }
        }

        fn relay_tooltip_event(&self, wparam: WPARAM, lparam: LPARAM) {
            if !self.tooltip_available {
                return;
            }
            let mut message = MSG {
                hwnd: self.hwnd,
                message: WM_MOUSEMOVE,
                wParam: wparam,
                lParam: lparam,
                time: 0,
                pt: POINT::default(),
            };
            unsafe {
                SendMessageW(
                    self.tip_hwnd,
                    TTM_RELAYEVENT,
                    WPARAM(0),
                    LPARAM(&mut message as *mut MSG as isize),
                );
            }
        }

        fn clear_tooltip(&mut self) {
            if !self.tooltip_available || self.tip_hwnd.0.is_null() {
                return;
            }
            self.tooltip_text.clear();
            self.tooltip_text.push(0);
            let pointer = self.tooltip_text.as_mut_ptr();
            let mut info = self.tool_info(PWSTR(pointer));
            unsafe {
                SendMessageW(
                    self.tip_hwnd,
                    TTM_UPDATETIPTEXTW,
                    WPARAM(0),
                    LPARAM(&mut info as *mut TTTOOLINFOW as isize),
                );
                if self.tooltip_active {
                    SendMessageW(self.tip_hwnd, TTM_ACTIVATE, WPARAM(0), LPARAM(0));
                    SendMessageW(self.tip_hwnd, TTM_POP, WPARAM(0), LPARAM(0));
                    self.tooltip_active = false;
                }
            }
        }
    }

    fn signed_loword(lparam: LPARAM) -> i32 {
        (lparam.0 & 0xFFFF) as u16 as i16 as i32
    }

    fn signed_hiword(lparam: LPARAM) -> i32 {
        ((lparam.0 >> 16) & 0xFFFF) as u16 as i16 as i32
    }

    fn run_window_thread(
        shared: Arc<Shared>,
        rasterizer: Arc<dyn IconRasterizer>,
        startup: SyncSender<Result<(), String>>,
    ) {
        if let Ok(mut thread_id) = shared.window_thread.lock() {
            *thread_id = Some(thread::current().id());
        }
        let (state_pointer, hwnd) = match create_window_state(&shared, rasterizer) {
            Ok(created) => created,
            Err(error) => {
                let _ = startup.send(Err(error));
                return;
            }
        };
        shared.publish_hwnd(hwnd);
        let _ = startup.send(Ok(()));

        run_message_loop();

        shared.clear_hwnd();
        shared.visible.store(false, Ordering::Release);
        if let Ok(mut bounds) = shared.bounds.lock() {
            *bounds = None;
        }
        unsafe {
            let mut state = Box::from_raw(state_pointer);
            if !state.tip_hwnd.0.is_null() {
                let _ = DestroyWindow(state.tip_hwnd);
                state.tip_hwnd = HWND::default();
            }
        }
    }

    fn create_window_state(
        shared: &Arc<Shared>,
        rasterizer: Arc<dyn IconRasterizer>,
    ) -> Result<(*mut WindowState, HWND), String> {
        unsafe {
            let module = windows::Win32::System::LibraryLoader::GetModuleHandleW(PCWSTR::null())
                .map_err(|error| format!("读取原生浮动条模块句柄失败: {error}"))?;
            let instance = HINSTANCE(module.0);
            let window_class = WNDCLASSW {
                lpfnWndProc: Some(window_proc),
                hInstance: instance,
                lpszClassName: WINDOW_CLASS_NAME,
                ..Default::default()
            };
            if RegisterClassW(&window_class) == 0 {
                let error = GetLastError();
                if error != ERROR_CLASS_ALREADY_EXISTS {
                    return Err(format!("注册原生浮动条窗口类失败: {error:?}"));
                }
            }

            let hwnd = CreateWindowExW(
                WINDOW_EX_STYLE_VALUE,
                WINDOW_CLASS_NAME,
                WINDOW_TITLE,
                WS_POPUP,
                0,
                0,
                1,
                1,
                None::<&HWND>,
                None::<&HMENU>,
                instance,
                None,
            )
            .map_err(|error| format!("创建原生浮动条窗口失败: {error}"))?;

            let tooltip = match CreateWindowExW(
                TOOLTIP_EX_STYLE_VALUE,
                TOOLTIPS_CLASSW,
                PCWSTR::null(),
                TOOLTIP_STYLE_VALUE,
                0,
                0,
                0,
                0,
                None::<&HWND>,
                None::<&HMENU>,
                instance,
                None,
            ) {
                Ok(tooltip) => tooltip,
                Err(error) => {
                    // The tooltip is an enhancement; the toolbar must still run.
                    eprintln!(
                        "[native-toolbar] 创建原生浮动条提示窗口失败，已跳过 Tooltip: {error}"
                    );
                    HWND::default()
                }
            };

            let hand_cursor = LoadCursorW(None::<&HINSTANCE>, IDC_HAND).ok();
            let arrow_cursor = LoadCursorW(None::<&HINSTANCE>, IDC_ARROW).ok();

            let mut state = Box::new(WindowState {
                hwnd,
                tip_hwnd: tooltip,
                shared: Arc::clone(shared),
                rasterizer,
                hand_cursor,
                arrow_cursor,
                layout: ToolbarLayout::for_button_count(0, 1.0),
                buttons: Vec::new(),
                selected_text: String::new(),
                anchor_x: 0,
                anchor_y: 0,
                hovered: None,
                pressed: None,
                tracking_leave: false,
                tooltip_text: vec![0],
                tooltip_active: false,
                tooltip_available: false,
                tooltip_info_size: std::mem::size_of::<TTTOOLINFOW>() as u32,
                bounds: None,
            });
            state.add_tooltip();
            let pointer = Box::into_raw(state);
            SetWindowLongPtrW(hwnd, GWLP_USERDATA, pointer as isize);
            Ok((pointer, hwnd))
        }
    }

    fn run_message_loop() {
        let mut message = MSG::default();
        loop {
            let result = unsafe { GetMessageW(&mut message, None::<&HWND>, 0, 0) };
            match result.0 {
                -1 | 0 => break,
                _ => {}
            }
            unsafe {
                let _ = TranslateMessage(&message);
                DispatchMessageW(&message);
            }
        }
    }

    unsafe extern "system" fn window_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        match msg {
            WM_MOUSEACTIVATE => return LRESULT(MA_NOACTIVATE as isize),
            WM_DESTROY => {
                unsafe {
                    PostQuitMessage(0);
                }
                return LRESULT(0);
            }
            WM_ERASEBKGND => return LRESULT(1),
            WM_APP_SHOW | WM_APP_HIDE | WM_MOUSEMOVE | WM_MOUSELEAVE | WM_SETCURSOR
            | WM_LBUTTONDOWN | WM_LBUTTONUP | WM_APP_SHUTDOWN => {}
            _ => return unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) },
        }

        let pointer = unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) } as *mut WindowState;
        if pointer.is_null() {
            return unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) };
        }
        let state = unsafe { &mut *pointer };
        match state.handle_message(msg, wparam, lparam) {
            Some(result) => result,
            None => unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) },
        }
    }

    #[cfg(test)]
    mod tests {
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
    }
}

#[cfg(windows)]
pub use imp::NativeToolbarController;

#[cfg(not(windows))]
mod stub {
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
}

#[cfg(not(windows))]
pub use stub::NativeToolbarController;
