#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod app_layout;
mod control_server;
mod data_dir;
mod data_dir_lock;
mod fw_window;
mod launch_config;
mod native_dialog;
mod quick_bar_backend;
mod result_window_preferences;
mod selection_capture;
mod shortcut;
mod shutdown;
mod single_instance;
mod standalone_tray;
#[cfg(test)]
mod test_support;
mod toolbar_display;
mod toolbar_window;

use control_server::{
    available_commands, random_token, start_control_server, ControlServerConfig, QUICK_BAR_APP_ID,
};
use data_dir::DataDirStatus;
use fw_window::{
    apply_fw_args, complete_app_ready, fw_initial_command, fw_launch_info, install_window_policy,
    parse_fw_args, report_available_commands, take_shutdown_requested, FwWindowState,
};
use quick_bar_backend::QuickBarBackendState;
use result_window_preferences::ResultWindowPreferencesState;
use shutdown::ShutdownState;
use std::sync::Arc;
use tauri::{Manager, WindowEvent};
use toolbar_display::ToolbarDisplayModeState;
use toolbar_window::ToolbarState;

#[tauri::command]
fn data_dir_status(app: tauri::AppHandle) -> Result<DataDirStatus, String> {
    data_dir::data_dir_status(&app)
}

#[tauri::command]
fn pick_data_dir(app: tauri::AppHandle) -> Result<Option<DataDirStatus>, String> {
    let Some(path) = native_dialog::run_file_dialog(&app, |dialog| {
        dialog.set_title("选择 Quick Bar 数据目录").pick_folder()
    })?
    else {
        return Ok(None);
    };
    data_dir::save_data_dir(&app, &path)?;
    quick_bar_backend::ensure_ready(&app)?;
    toolbar_window::refresh_cached_buttons(&app, app.state::<Arc<ToolbarState>>().inner())?;
    Ok(Some(data_dir::data_dir_status(&app)?))
}

#[tauri::command]
fn restart_backend(
    app: tauri::AppHandle,
    selection_observer_state: tauri::State<
        '_,
        Arc<quick_bar_backend::selection_observer::SelectionObserverState>,
    >,
) -> Result<DataDirStatus, String> {
    quick_bar_backend::ensure_ready(&app)?;
    toolbar_window::refresh_cached_buttons(&app, app.state::<Arc<ToolbarState>>().inner())?;
    if selection_observer_state.is_running() {
        if let Err(error) = selection_observer_state.reinstall_hooks() {
            eprintln!("[quick-bar] 重新安装取词钩子失败: {error}");
        }
    } else {
        eprintln!("[quick-bar] 原生取词引擎未运行，跳过取词钩子重装");
    }
    data_dir::data_dir_status(&app)
}

#[tauri::command]
async fn quick_bar_backend_request(
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<QuickBarBackendState>>,
    method: String,
    params: serde_json::Value,
) -> Result<serde_json::Value, String> {
    state.dispatch(&app, method.trim(), params).await
}

#[tauri::command]
fn hide_to_tray(
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<FwWindowState>>,
) -> Result<(), String> {
    let window = native_dialog::main_window(&app)?;
    fw_window::hide_to_tray(&window, &state).map_err(|e| format!("隐藏窗口失败: {e}"))
}

#[tauri::command]
fn quick_bar_app_ready(
    app: tauri::AppHandle,
    window_state: tauri::State<'_, Arc<FwWindowState>>,
) -> Result<(), String> {
    complete_app_ready(&app, &window_state)
}

fn desktop_identifier() -> &'static str {
    #[cfg(debug_assertions)]
    {
        "com.fastwindow.quickbar.dev"
    }
    #[cfg(not(debug_assertions))]
    {
        "com.fastwindow.quickbar"
    }
}

fn main() {
    launch_config::sanitize_webview_env();
    let fw_args = parse_fw_args();
    let launch = match launch_config::init() {
        Ok(config) => config,
        Err(error) => {
            eprintln!("[quick-bar] {error}");
            std::process::exit(1);
        }
    };
    let desktop_identifier = launch.desktop_identifier(desktop_identifier());
    if single_instance::forward_to_existing_instance(&fw_args, &desktop_identifier) {
        return;
    }
    let instance_root = match launch.instance_root() {
        Ok(root) => root,
        Err(error) => {
            eprintln!("[quick-bar] {error}");
            std::process::exit(1);
        }
    };
    if let Err(error) = data_dir_lock::acquire(&instance_root) {
        eprintln!("[quick-bar] {error}");
        std::process::exit(1);
    }
    let webview_data_dir = match launch.prepare_webview_data_dir() {
        Ok(dir) => dir,
        Err(error) => {
            eprintln!("[quick-bar] {error}");
            std::process::exit(1);
        }
    };

    #[cfg(debug_assertions)]
    let context = tauri::generate_context!("tauri.conf.dev.json");
    #[cfg(not(debug_assertions))]
    let context = tauri::generate_context!("tauri.conf.json");

    let backend_state = Arc::new(QuickBarBackendState::default());
    let backend_state_setup = backend_state.clone();
    let window_state = Arc::new(FwWindowState::default());
    let window_state_setup = window_state.clone();
    let toolbar_state = Arc::new(ToolbarState::default());
    let toolbar_state_setup = toolbar_state.clone();
    let display_mode_state = Arc::new(ToolbarDisplayModeState::default());
    let display_mode_state_setup = display_mode_state.clone();
    let result_window_preferences_state = Arc::new(ResultWindowPreferencesState::default());
    let result_window_preferences_state_setup = result_window_preferences_state.clone();
    let selection_observer_state = Arc::new(quick_bar_backend::selection_observer::SelectionObserverState::default());
    let selection_observer_state_setup = selection_observer_state.clone();
    let shortcut_state = Arc::new(shortcut::QuickBarShortcutState::default());
    let shortcut_state_setup = shortcut_state.clone();
    let shutdown_state = ShutdownState::new(
        window_state.clone(),
        toolbar_state.clone(),
        selection_observer_state.clone(),
        desktop_identifier.clone(),
    );
    let shutdown_state_setup = shutdown_state.clone();
    let shutdown_state_for_run = shutdown_state.clone();

    tauri::Builder::default()
        .manage(backend_state)
        .manage(window_state)
        .manage(toolbar_state)
        .manage(display_mode_state)
        .manage(result_window_preferences_state)
        .manage(selection_observer_state)
        .manage(shortcut_state)
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            data_dir_status,
            pick_data_dir,
            restart_backend,
            quick_bar_backend_request,
            hide_to_tray,
            quick_bar_app_ready,
            toolbar_window::quick_bar_result_payload,
            toolbar_window::quick_bar_result_popup_ready,
            toolbar_window::quick_bar_result_drag_started,
            toolbar_window::hide_quick_bar_result_popup,
            toolbar_window::show_quick_bar_result_popup,
            toolbar_window::update_quick_bar_result_popup,
            toolbar_display::quick_bar_display_mode_status,
            toolbar_display::set_quick_bar_display_mode,
            result_window_preferences::quick_bar_result_window_preferences,
            result_window_preferences::set_quick_bar_result_window_preferences,
            shortcut::quick_bar_shortcut_status,
            shortcut::set_quick_bar_shortcut,
            fw_initial_command,
            fw_launch_info,
        ])
        .setup(move |app| {
            fw_window::create_main_window(
                app.handle(),
                Some(&webview_data_dir),
                launch.cdp_port(),
            )?;
            let window = app
                .get_webview_window("main")
                .expect("main window not found");
            let shutdown_for_tray = shutdown_state_setup.clone();
            standalone_tray::install_standalone_tray(
                app,
                &fw_args,
                window_state_setup.clone(),
                Arc::new(move |app| shutdown_for_tray.shutdown(app)),
            )?;

            let standalone_launch = !fw_args.launched;
            let app_handle_for_close = app.handle().clone();
            let window_state_for_close = window_state_setup.clone();
            let shutdown_for_close = shutdown_state_setup.clone();
            window.on_window_event(move |event| {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    if standalone_launch && !take_shutdown_requested(&window_state_for_close) {
                        api.prevent_close();
                        if let Some(window) = app_handle_for_close.get_webview_window("main") {
                            let _ = fw_window::hide_to_tray(&window, &window_state_for_close);
                        }
                    } else {
                        api.prevent_close();
                        shutdown_for_close.shutdown(app_handle_for_close.clone());
                    }
                }
            });

            install_window_policy(&window, &fw_args, window_state_setup.clone());
            apply_fw_args(&window, &fw_args, &window_state_setup);
            start_control_server(
                app.handle().clone(),
                window_state_setup.clone(),
                ControlServerConfig {
                    name: "fw-quick-bar-control",
                    app_id: QUICK_BAR_APP_ID,
                    server_id: "fw-control",
                    bind_addr: "127.0.0.1:0",
                    token: random_token("quick-bar-control"),
                    announce_to_stdout: true,
                },
            )?;
            single_instance::start_single_instance_server(
                app.handle().clone(),
                window_state_setup.clone(),
                &desktop_identifier,
            )?;
            report_available_commands(serde_json::json!(available_commands()));
            toolbar_display::install(app.handle(), &display_mode_state_setup)?;
            result_window_preferences::install(
                app.handle(),
                &result_window_preferences_state_setup,
            )?;
            quick_bar_backend::ensure_ready(app.handle())?;
            toolbar_window::install(
                app.handle(),
                &toolbar_state_setup,
                backend_state_setup,
                result_window_preferences_state_setup.clone(),
            )?;
            if !launch.disable_selection_hook() {
                quick_bar_backend::selection_observer::install(
                    app.handle().clone(),
                    selection_observer_state_setup.clone(),
                    toolbar_state_setup.clone(),
                    display_mode_state_setup.clone(),
                );
            }
            shortcut::install(
                app.handle(),
                &shortcut_state_setup,
                toolbar_state_setup.clone(),
                selection_observer_state_setup.clone(),
            )?;

            Ok(())
        })
        .build(context)
        .expect("error while building Quick Bar app")
        .run(move |app, event| {
            if let tauri::RunEvent::ExitRequested { api, .. } = event {
                if !shutdown_state_for_run.is_shutting_down() {
                    api.prevent_exit();
                    shutdown_state_for_run.shutdown(app.clone());
                }
            }
        });
}
