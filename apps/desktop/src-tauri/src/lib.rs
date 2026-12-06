#[cfg(all(target_os = "macos", panic = "abort"))]
compile_error!("macOS desktop builds require panic=unwind for Objective-C exception recovery");

use tauri::Manager;

#[cfg(test)]
macro_rules! desktop_bridge_commands {
    ($with_commands:ident) => {
        $with_commands![
            desktop_bridge_get_bridge_metadata,
            desktop_bridge_get_app_branding,
            desktop_bridge_get_local_environment_bootstraps,
            desktop_bridge_get_project_data_statuses,
            desktop_bridge_restore_project_data,
            desktop_bridge_start_empty_project_data,
            desktop_bridge_retry_project_data,
            desktop_bridge_restart_app,
            desktop_bridge_open_project_data_path,
            desktop_bridge_export_project_data_diagnostics,
            desktop_bridge_get_client_settings,
            desktop_bridge_set_client_settings,
            desktop_bridge_get_connection_catalog,
            desktop_bridge_set_connection_catalog,
            desktop_bridge_compare_connection_catalog,
            desktop_bridge_compare_and_set_connection_catalog,
            desktop_bridge_clear_connection_catalog,
            desktop_bridge_discover_ssh_hosts,
            desktop_bridge_ensure_ssh_environment,
            desktop_bridge_disconnect_ssh_environment,
            desktop_bridge_ssh_forward,
            desktop_bridge_release_ssh_forward,
            desktop_bridge_fetch_environment_descriptor,
            desktop_bridge_bootstrap_ssh_bearer_session,
            desktop_bridge_fetch_ssh_session_state,
            desktop_bridge_issue_ssh_web_socket_ticket,
            desktop_bridge_resolve_ssh_password_prompt,
            desktop_bridge_get_server_exposure_state,
            desktop_bridge_apply_server_exposure,
            desktop_bridge_set_tailscale_serve_enabled,
            desktop_bridge_get_advertised_endpoints,
            desktop_bridge_get_wsl_state,
            desktop_bridge_set_wsl_backend_enabled,
            desktop_bridge_set_wsl_distro,
            desktop_bridge_set_wsl_only,
            desktop_bridge_get_linux_software_rendering,
            desktop_bridge_set_linux_software_rendering,
            desktop_bridge_set_theme,
            desktop_bridge_show_context_menu,
            desktop_bridge_get_update_state,
            desktop_bridge_check_for_update,
            desktop_bridge_download_update,
            desktop_bridge_install_update,
            desktop_bridge_pick_folder,
            desktop_bridge_save_diagnostic_logs,
            desktop_bridge_save_text_file,
            desktop_bridge_reply_close_request,
            desktop_bridge_pick_files,
            desktop_bridge_download_to_folder,
            desktop_bridge_upload_file,
            desktop_bridge_confirm,
            desktop_bridge_open_external,
            desktop_bridge_open_in_file_manager,
            desktop_bridge_write_clipboard_image,
            desktop_bridge_write_clipboard_text,
            desktop_bridge_read_clipboard_text,
        ]
    };
}

#[cfg(test)]
macro_rules! desktop_preview_commands {
    ($with_commands:ident) => {
        $with_commands![
            desktop_preview_create_tab,
            desktop_preview_close_tab,
            desktop_preview_set_bounds,
            desktop_preview_navigate,
            desktop_preview_go_back,
            desktop_preview_go_forward,
            desktop_preview_refresh,
            desktop_preview_hard_reload,
            desktop_preview_set_zoom,
            desktop_preview_open_devtools,
            desktop_preview_clear_data,
            desktop_preview_forget_environment,
            desktop_preview_capture_screenshot,
            desktop_preview_reveal_artifact,
            desktop_preview_tunnel_mode,
            desktop_preview_tunnel_answer,
            desktop_preview_tunnel_read,
            desktop_preview_tunnel_write,
            desktop_preview_tunnel_close,
        ]
    };
}

#[cfg(test)]
macro_rules! bridge_command_names {
    ($($command:ident),+ $(,)?) => {
        &[$(stringify!($command)),+]
    };
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let restart_handoff = windows_update_restart::adopt_restart_handoff();
    let shell_path_hydration = shell_environment::hydrate_process_path();
    // After the PATH hydration, which must run before any thread exists, and before Tauri.
    crash_monitor::start();
    // Before GTK starts: GLib takes one log writer per process.
    #[cfg(target_os = "linux")]
    display_loss::install();
    bibcode_server::allocator::start_heap_trimmer();
    let builder = tauri::Builder::<bridge::DesktopRuntime>::new()
        .plugin(tauri_plugin_single_instance::init(|_app, _argv, _cwd| {}))
        .manage(backend::BackendSupervisor::new())
        .manage(server_exposure::ServerExposureCoordinator::default())
        .manage(bridge::ConnectionCatalogCoordinator::new())
        .manage(context_menu::NativeContextMenuManager::new())
        .manage(clipboard_text::ClipboardReadGate::default())
        .manage(ssh::SshEnvironmentManager::new())
        .manage(ssh::SshPasswordPromptManager::new())
        .manage(updates::DesktopUpdateManager::new())
        .manage(preview::PreviewHostState::new())
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_dialog::init())
        // The plugin's injected click script would swallow `_blank` links in
        // every webview (preview tabs included) and call an IPC command no
        // capability grants. New windows are routed by `on_new_window` instead.
        .plugin(
            tauri_plugin_opener::Builder::new()
                .open_js_links_on_click(false)
                .build(),
        )
        .plugin(tauri_plugin_updater::Builder::new().build());
    #[cfg(target_os = "linux")]
    let builder = builder.manage(linux_theme::LinuxThemeState::default());
    #[cfg(target_os = "macos")]
    let builder = webview_exit::watch(builder);
    #[cfg(feature = "desktop-e2e")]
    let builder = builder
        .plugin(desktop_e2e_logging_plugin())
        .plugin(tauri_plugin_wdio::init())
        .plugin(tauri_plugin_wdio_webdriver::init());
    let builder =
        builder.setup(move |app| setup_desktop_app(app, restart_handoff, shell_path_hydration));
    #[cfg(not(test))]
    let builder = builder.invoke_handler(tauri::generate_handler![
        bridge::desktop_bridge_get_bridge_metadata,
        bridge::desktop_bridge_get_app_branding,
        bridge::desktop_bridge_get_local_environment_bootstraps,
        bridge::desktop_bridge_get_project_data_statuses,
        bridge::desktop_bridge_restore_project_data,
        bridge::desktop_bridge_start_empty_project_data,
        bridge::desktop_bridge_retry_project_data,
        bridge::desktop_bridge_restart_app,
        bridge::desktop_bridge_open_project_data_path,
        bridge::desktop_bridge_export_project_data_diagnostics,
        bridge::desktop_bridge_get_client_settings,
        bridge::desktop_bridge_set_client_settings,
        bridge::desktop_bridge_get_connection_catalog,
        bridge::desktop_bridge_set_connection_catalog,
        bridge::desktop_bridge_compare_connection_catalog,
        bridge::desktop_bridge_compare_and_set_connection_catalog,
        bridge::desktop_bridge_clear_connection_catalog,
        bridge::desktop_bridge_discover_ssh_hosts,
        bridge::desktop_bridge_ensure_ssh_environment,
        bridge::desktop_bridge_disconnect_ssh_environment,
        bridge::desktop_bridge_ssh_forward,
        bridge::desktop_bridge_release_ssh_forward,
        bridge::desktop_bridge_fetch_environment_descriptor,
        bridge::desktop_bridge_bootstrap_ssh_bearer_session,
        bridge::desktop_bridge_fetch_ssh_session_state,
        bridge::desktop_bridge_issue_ssh_web_socket_ticket,
        bridge::desktop_bridge_resolve_ssh_password_prompt,
        bridge::desktop_bridge_get_server_exposure_state,
        bridge::desktop_bridge_apply_server_exposure,
        bridge::desktop_bridge_set_tailscale_serve_enabled,
        bridge::desktop_bridge_get_advertised_endpoints,
        bridge::desktop_bridge_get_wsl_state,
        bridge::desktop_bridge_set_wsl_backend_enabled,
        bridge::desktop_bridge_set_wsl_distro,
        bridge::desktop_bridge_set_wsl_only,
        bridge::desktop_bridge_get_linux_software_rendering,
        bridge::desktop_bridge_set_linux_software_rendering,
        bridge::desktop_bridge_set_theme,
        bridge::desktop_bridge_show_context_menu,
        bridge::desktop_bridge_get_update_state,
        bridge::desktop_bridge_check_for_update,
        bridge::desktop_bridge_download_update,
        bridge::desktop_bridge_install_update,
        bridge::desktop_bridge_pick_folder,
        bridge::desktop_bridge_save_diagnostic_logs,
        bridge::desktop_bridge_save_text_file,
        bridge::desktop_bridge_reply_close_request,
        bridge::desktop_bridge_pick_files,
        bridge::desktop_bridge_download_to_folder,
        bridge::desktop_bridge_upload_file,
        bridge::desktop_bridge_confirm,
        bridge::desktop_bridge_open_external,
        bridge::desktop_bridge_open_in_file_manager,
        bridge::desktop_bridge_write_clipboard_image,
        bridge::desktop_bridge_write_clipboard_text,
        bridge::desktop_bridge_read_clipboard_text,
        preview::commands::desktop_preview_create_tab,
        preview::commands::desktop_preview_close_tab,
        preview::commands::desktop_preview_set_bounds,
        preview::commands::desktop_preview_navigate,
        preview::commands::desktop_preview_go_back,
        preview::commands::desktop_preview_go_forward,
        preview::commands::desktop_preview_refresh,
        preview::commands::desktop_preview_hard_reload,
        preview::commands::desktop_preview_set_zoom,
        preview::commands::desktop_preview_open_devtools,
        preview::commands::desktop_preview_clear_data,
        preview::commands::desktop_preview_forget_environment,
        preview::commands::desktop_preview_capture_screenshot,
        preview::commands::desktop_preview_reveal_artifact,
        preview::commands::desktop_preview_tunnel_mode,
        preview::commands::desktop_preview_tunnel_answer,
        preview::commands::desktop_preview_tunnel_read,
        preview::commands::desktop_preview_tunnel_write,
        preview::commands::desktop_preview_tunnel_close,
        #[cfg(feature = "desktop-e2e")]
        desktop_e2e_prepare_for_exit,
    ]);
    builder
        .build(desktop_context())
        .expect("error while building BiBCode Tauri application")
        .run(handle_desktop_run_event);
}

#[inline(never)]
fn setup_desktop_app(
    app: &mut tauri::App<bridge::DesktopRuntime>,
    restart_handoff: windows_update_restart::ClaimedHandoff,
    shell_path_hydration: shell_environment::PathHydrationReport,
) -> Result<(), Box<dyn std::error::Error>> {
    // Setup runs only in the launch the single-instance plugin kept.
    restart_handoff.release();
    // Built here (not from config) so it can route new-window requests;
    // first, so everything below still runs after the main window exists.
    // The close guard comes before it: the window's close handler asks through it (R62).
    app.manage(window::close_guard_for_app(app.handle()));
    window::build_main_window(app.handle())?;
    // Remote environments' preview tunnels (#69): each request goes to the renderer.
    let tunnel_requests = app.handle().clone();
    app.manage(preview::socks::PreviewTunnels::new(move |request| {
        use tauri::Emitter;
        if let Err(error) = tunnel_requests.emit(preview::socks::REQUEST_EVENT, request) {
            tracing::warn!("failed to hand a preview tunnel request to the renderer: {error}");
        }
    }));
    #[cfg(target_os = "linux")]
    {
        linux_text_rendering::apply_webview_hinting_override();
        linux_theme::configure_theme(&app.state::<linux_theme::LinuxThemeState>());
    }
    shell_path_hydration.record();
    window::configure_application_menu(app.handle())?;
    window::restore_main_window_state(app.handle())?;

    #[cfg(any(windows, target_os = "linux"))]
    {
        use tauri_plugin_deep_link::DeepLinkExt;
        if let Err(error) = app.deep_link().register_all() {
            tracing::warn!("failed to register bibcode:// deep-link handler: {error}");
        }
    }

    let update_app = app.handle().clone();
    {
        use tauri_plugin_updater::UpdaterExt as _;
        let backend = app.state::<crate::backend::BackendSupervisor>();
        backend.install_remote_update_integration(
            crate::remote_update_delegate::DesktopRemoteUpdateDelegate::new(update_app.clone()),
            crate::remote_update_delegate::derive_remote_update_support(
                update_app.updater().is_ok(),
            ),
        );
        let recovery_app = update_app.clone();
        backend.install_recovery_listener(std::sync::Arc::new(move || {
            recovery_app
                .state::<updates::DesktopUpdateManager>()
                .emit_current_state(&recovery_app);
        }));
    }
    tauri::async_runtime::spawn(startup_update_checks_task(update_app));

    let app_handle = app.handle().clone();
    let backend = app.state::<backend::BackendSupervisor>().inner().clone();
    let exposure_coordinator = app
        .state::<server_exposure::ServerExposureCoordinator>()
        .inner()
        .clone();
    #[cfg(unix)]
    backend::install_termination_signal_handler(app_handle.clone(), backend.clone());
    tauri::async_runtime::spawn(startup_backend_task(
        app_handle,
        backend,
        exposure_coordinator,
    ));
    Ok(())
}

async fn startup_update_checks_task<R: tauri::Runtime>(update_app: tauri::AppHandle<R>) {
    box_desktop_command(async move {
        updates::run_background_update_checks(update_app).await;
    })
    .await;
}

async fn startup_backend_task<R: tauri::Runtime>(
    app_handle: tauri::AppHandle<R>,
    backend: backend::BackendSupervisor,
    exposure_coordinator: server_exposure::ServerExposureCoordinator,
) {
    box_desktop_command(async move {
        let started = exposure_coordinator
            .run_exclusive(backend.start_default(app_handle))
            .await;
        // A release build's log sink exists only once the in-process server tried to
        // start; a failed start still logs these with the error below.
        software_rendering::record_startup();
        #[cfg(target_os = "linux")]
        appdir_working_directory::record_startup();
        if let Err(error) = started {
            tracing::error!("failed to start Tauri desktop backend: {error}");
            backend.record_error(error);
        }
    })
    .await;
}

#[inline(never)]
fn handle_desktop_run_event<R: tauri::Runtime>(
    app_handle: &tauri::AppHandle<R>,
    event: tauri::RunEvent,
) {
    if matches!(event, tauri::RunEvent::ExitRequested { .. }) {
        #[cfg(windows)]
        EXIT_REQUESTED.store(true, std::sync::atomic::Ordering::Relaxed);
        // So a quit that never finishes shutting down says so on the next start.
        bibcode_server::diagnostics::profiler::note_exit("quit", None);
        if let Err(error) =
            tauri::async_runtime::block_on(prepare_desktop_runtime_for_exit(app_handle))
        {
            tracing::warn!("failed to stop Tauri desktop runtime during exit: {error}");
        }
    }
    if matches!(event, tauri::RunEvent::Exit) {
        if crate::relaunch::exit_takes_mount_from_children() {
            crash_monitor::stop();
        }
        // Mark after backend shutdown, at the last callback before Tauri's relaunch spawn.
        crate::relaunch::prepare_descriptors_for_relaunch();
        crate::relaunch::relaunch_with_handoff(app_handle);
        #[cfg(windows)]
        if !EXIT_REQUESTED.load(std::sync::atomic::Ordering::Relaxed) {
            end_session(app_handle);
        }
    }
}

/// Set once Tauri asks to exit: a quit, the last window closing, or an update's restart. Every
/// exit Tauri starts asks first.
#[cfg(windows)]
static EXIT_REQUESTED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Windows ended the session (shut down, signed out, or Restart Manager closed the app) with
/// BiBCode open. Tao destroys its event loop on `WM_ENDSESSION`, which is how `Exit` arrives
/// without `ExitRequested`, then keeps dispatching messages until Windows ends the process,
/// and the next one panics with "cannot move state from Destroyed" (#102). Tao 0.36 exits here
/// (tauri-apps/tao#1157), but Tauri 2.11 still requires tao 0.35, so BiBCode does it.
#[cfg(windows)]
fn end_session<R: tauri::Runtime>(app_handle: &tauri::AppHandle<R>) -> ! {
    bibcode_server::diagnostics::profiler::note_exit(
        bibcode_server::diagnostics::profiler::sentinel::SESSION_END,
        None,
    );
    // What Tauri does after this callback returns: tray icons and the like.
    app_handle.cleanup_before_exit();
    std::process::exit(0);
}

async fn prepare_desktop_runtime_for_exit<R: tauri::Runtime>(
    app_handle: &tauri::AppHandle<R>,
) -> Result<(), String> {
    if let Err(error) = window::persist_main_window_state(app_handle) {
        tracing::warn!("failed to persist Tauri main window state during exit: {error}");
    }
    let backend = app_handle
        .state::<backend::BackendSupervisor>()
        .inner()
        .clone();
    let backend_result = backend
        .stop_for_exit(backend::BackendShutdownConfig::default())
        .await;
    let ssh = app_handle.state::<ssh::SshEnvironmentManager>();
    ssh.shutdown().await;
    backend_result
}

pub(crate) fn box_desktop_command<'a, T, F>(
    future: F,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = T> + Send + 'a>>
where
    F: std::future::Future<Output = T> + Send + 'a,
{
    Box::pin(future)
}

#[cfg(all(feature = "desktop-e2e", not(test)))]
#[tauri::command]
async fn desktop_e2e_prepare_for_exit(
    app_handle: tauri::AppHandle<bridge::DesktopRuntime>,
) -> Result<(), String> {
    box_desktop_command(async move {
        // The teardown closes the window next; an edit a spec left unsaved must not hold it (R62).
        app_handle.state::<window::CloseGuard>().disarm();
        prepare_desktop_runtime_for_exit(&app_handle).await
    })
    .await
}

fn desktop_context<R: tauri::Runtime>() -> tauri::Context<R> {
    tauri::generate_context!()
}

#[cfg(feature = "desktop-e2e")]
fn desktop_e2e_logging_plugin<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    let mut page_loads = desktop_e2e_page_load::PageLoadTracker::new();
    tauri::plugin::Builder::new("desktop-e2e-logging")
        .setup(|app, _api| {
            let server_log = config::state_dir(app)
                .map_err(std::io::Error::other)?
                .join("logs")
                .join("server.log");
            bibcode_server::logging::initialize(&server_log)?;
            Ok(())
        })
        .on_page_load(move |webview, payload| {
            if let Some(message) = page_loads.message(webview.label(), payload.event()) {
                tracing::info!(target: "bibcode::desktop_e2e", "{message}");
            }
        })
        .build()
}

#[cfg(any(target_os = "linux", all(test, unix)))]
mod appdir_working_directory;
#[cfg(target_os = "linux")]
pub use appdir_working_directory::enter_appdir_usr;
mod backend;
mod bridge;
mod config;
mod context_menu;
mod crash_monitor;
mod data_safety;
#[cfg(any(feature = "desktop-e2e", test))]
mod desktop_e2e_page_load;
#[cfg(target_os = "linux")]
mod display_loss;
mod firewall;
#[cfg(any(target_os = "linux", all(test, unix)))]
mod gstreamer_environment;
#[cfg(target_os = "linux")]
pub use gstreamer_environment::repair_process_environment as repair_gstreamer_environment;
mod clipboard_image;
mod clipboard_text;
#[cfg(target_os = "linux")]
mod linux_text_rendering;
#[cfg(target_os = "linux")]
mod linux_theme;
#[cfg(target_os = "macos")]
mod macos_webview;
#[doc(hidden)]
pub mod native_context_menu;
mod native_context_menu_policy;
mod network_interfaces;
mod preview;
mod relaunch;
mod remote_update_delegate;
mod security;
mod server_exposure;
mod shell_environment;
mod software_rendering;
#[cfg(target_os = "linux")]
pub use software_rendering::apply_process_environment as apply_software_rendering_environment;
pub mod ssh;
mod tailscale;
#[cfg(test)]
mod test_support;
mod updates;
mod webview_exit;
mod window;
mod windows_update_restart;

pub use bridge::{
    desktop_bridge_bootstrap_ssh_bearer_session, desktop_bridge_fetch_environment_descriptor,
    desktop_bridge_fetch_ssh_session_state, desktop_bridge_get_bridge_metadata,
    desktop_bridge_issue_ssh_web_socket_ticket,
};

#[cfg(test)]
const DESKTOP_BRIDGE_COMMAND_NAMES: &[&str] = desktop_bridge_commands!(bridge_command_names);

#[cfg(test)]
const DESKTOP_PREVIEW_COMMAND_NAMES: &[&str] = desktop_preview_commands!(bridge_command_names);

#[cfg(test)]
#[derive(Debug, Clone, PartialEq, Eq)]
enum RustToken {
    Ident(String),
    Punct(char),
    Str(String),
    Group {
        delimiter: char,
        tokens: Vec<RustToken>,
    },
    Other,
}

#[cfg(test)]
struct RustLexer<'a> {
    source: &'a str,
    pos: usize,
}

#[cfg(test)]
impl<'a> RustLexer<'a> {
    fn new(source: &'a str) -> Self {
        Self { source, pos: 0 }
    }

    fn rest(&self) -> &'a str {
        &self.source[self.pos..]
    }

    fn peek(&self) -> Option<char> {
        self.rest().chars().next()
    }

    fn advance(&mut self, bytes: usize) {
        self.pos += bytes;
    }

    fn skip_line_comment(&mut self) {
        if let Some(newline) = self.rest().find('\n') {
            self.advance(newline + 1);
        } else {
            self.pos = self.source.len();
        }
    }

    fn skip_block_comment(&mut self) {
        self.advance(2);
        let mut depth = 1_usize;
        while depth > 0 && self.pos < self.source.len() {
            if self.rest().starts_with("/*") {
                depth += 1;
                self.advance(2);
            } else if self.rest().starts_with("*/") {
                depth -= 1;
                self.advance(2);
            } else if let Some(ch) = self.peek() {
                self.advance(ch.len_utf8());
            }
        }
    }

    fn try_read_raw_string(&mut self) -> Option<String> {
        let rest = self.rest();
        let (prefix_len, is_utf8) = if rest.starts_with("br") || rest.starts_with("cr") {
            (2, false)
        } else if rest.starts_with('r') {
            (1, true)
        } else {
            return None;
        };
        let after_prefix = &rest[prefix_len..];
        let hashes = after_prefix
            .bytes()
            .take_while(|byte| *byte == b'#')
            .count();
        if !after_prefix[hashes..].starts_with('"') {
            return None;
        }
        self.advance(prefix_len + hashes + 1);
        let content_start = self.pos;
        while let Some(ch) = self.peek() {
            let quote_pos = self.pos;
            self.advance(ch.len_utf8());
            if ch == '"'
                && self
                    .rest()
                    .bytes()
                    .take(hashes)
                    .filter(|b| *b == b'#')
                    .count()
                    == hashes
            {
                self.advance(hashes);
                return Some(if is_utf8 {
                    self.source[content_start..quote_pos].to_string()
                } else {
                    String::new()
                });
            }
        }
        Some(String::new())
    }

    fn read_quoted_string(&mut self, prefix_len: usize) -> String {
        self.advance(prefix_len + 1);
        let mut value = String::new();
        while let Some(ch) = self.peek() {
            self.advance(ch.len_utf8());
            if ch == '\\' {
                if let Some(escaped) = self.peek() {
                    self.advance(escaped.len_utf8());
                    match escaped {
                        'n' => value.push('\n'),
                        'r' => value.push('\r'),
                        't' => value.push('\t'),
                        '\\' => value.push('\\'),
                        '"' => value.push('"'),
                        '\'' => value.push('\''),
                        other => {
                            value.push('\\');
                            value.push(other);
                        }
                    }
                }
            } else if ch == '"' {
                break;
            } else {
                value.push(ch);
            }
        }
        value
    }

    fn try_skip_char_literal(&mut self, prefix_len: usize) -> bool {
        let after = &self.rest()[prefix_len..];
        if !after.starts_with('\'') {
            return false;
        }
        let mut chars = after[1..].chars();
        match chars.next() {
            Some('\\') => {
                self.advance(prefix_len + 2);
                if let Some(escaped) = self.peek() {
                    self.advance(escaped.len_utf8());
                }
                while let Some(ch) = self.peek() {
                    if ch == '\n' {
                        break;
                    }
                    self.advance(ch.len_utf8());
                    if ch == '\'' {
                        break;
                    }
                }
                true
            }
            Some(ch) if ch != '\'' && ch != '\n' && ch != '\r' && chars.next() == Some('\'') => {
                self.advance(prefix_len + 1 + ch.len_utf8() + 1);
                true
            }
            _ => false,
        }
    }

    fn skip_lifetime(&mut self) {
        self.advance(1);
        while let Some(ch) = self.peek() {
            if ch.is_alphanumeric() || ch == '_' {
                self.advance(ch.len_utf8());
            } else {
                break;
            }
        }
    }

    fn tokenize_group(&mut self, closing: Option<char>) -> Vec<RustToken> {
        let mut tokens = Vec::new();
        while let Some(ch) = self.peek() {
            if Some(ch) == closing {
                self.advance(ch.len_utf8());
                break;
            }
            if ch.is_whitespace() {
                self.advance(ch.len_utf8());
                continue;
            }
            let rest = self.rest();
            if rest.starts_with("//") {
                self.skip_line_comment();
                continue;
            }
            if rest.starts_with("/*") {
                self.skip_block_comment();
                continue;
            }
            if let Some(raw) = self.try_read_raw_string() {
                tokens.push(if raw.is_empty() {
                    RustToken::Other
                } else {
                    RustToken::Str(raw)
                });
                continue;
            }
            if (rest.starts_with("b\"") || rest.starts_with("c\"")) && rest.len() >= 2 {
                let _ = self.read_quoted_string(1);
                tokens.push(RustToken::Other);
                continue;
            }
            if ch == '"' {
                let text = self.read_quoted_string(0);
                tokens.push(RustToken::Str(text));
                continue;
            }
            if rest.starts_with("b'") && self.try_skip_char_literal(1) {
                tokens.push(RustToken::Other);
                continue;
            }
            if ch == '\'' {
                if !self.try_skip_char_literal(0) {
                    self.skip_lifetime();
                }
                tokens.push(RustToken::Other);
                continue;
            }
            if let Some(after_raw) = rest.strip_prefix("r#")
                && let Some(start) = after_raw.chars().next()
                && (start.is_alphabetic() || start == '_')
            {
                self.advance(2);
                while let Some(next) = self.peek() {
                    if next.is_alphanumeric() || next == '_' {
                        self.advance(next.len_utf8());
                    } else {
                        break;
                    }
                }
                tokens.push(RustToken::Other);
                continue;
            }
            if ch.is_alphabetic() || ch == '_' {
                let start = self.pos;
                self.advance(ch.len_utf8());
                while let Some(next) = self.peek() {
                    if next.is_alphanumeric() || next == '_' {
                        self.advance(next.len_utf8());
                    } else {
                        break;
                    }
                }
                tokens.push(RustToken::Ident(self.source[start..self.pos].to_string()));
                continue;
            }
            if ch.is_ascii_digit() {
                self.advance(ch.len_utf8());
                while let Some(next) = self.peek() {
                    if next.is_ascii_alphanumeric() || next == '_' {
                        self.advance(next.len_utf8());
                    } else {
                        break;
                    }
                }
                tokens.push(RustToken::Other);
                continue;
            }
            if let Some(expected_close) = match ch {
                '(' => Some(')'),
                '[' => Some(']'),
                '{' => Some('}'),
                _ => None,
            } {
                self.advance(1);
                let inner = self.tokenize_group(Some(expected_close));
                tokens.push(RustToken::Group {
                    delimiter: ch,
                    tokens: inner,
                });
                continue;
            }
            self.advance(ch.len_utf8());
            tokens.push(RustToken::Punct(ch));
        }
        tokens
    }
}

#[cfg(test)]
fn is_boxed_command_body(body: &[RustToken]) -> bool {
    let mut slice = body;
    if matches!(slice.first(), Some(RustToken::Ident(word)) if word == "return") {
        slice = &slice[1..];
    }
    if matches!(slice.last(), Some(RustToken::Punct(';'))) {
        slice = &slice[..slice.len() - 1];
    }
    let slice = match slice {
        [
            RustToken::Ident(crate_kw),
            RustToken::Punct(':'),
            RustToken::Punct(':'),
            RustToken::Ident(helper),
            rest @ ..,
        ] if crate_kw == "crate" && helper == "box_desktop_command" => rest,
        [RustToken::Ident(helper), rest @ ..] if helper == "box_desktop_command" => rest,
        _ => return false,
    };
    let [
        RustToken::Group {
            delimiter: '(',
            tokens: args,
        },
        RustToken::Punct('.'),
        RustToken::Ident(await_kw),
    ] = slice
    else {
        return false;
    };
    if await_kw != "await" {
        return false;
    }
    let args = if matches!(args.last(), Some(RustToken::Punct(','))) {
        &args[..args.len() - 1]
    } else {
        args.as_slice()
    };
    matches!(
        args,
        [
            RustToken::Ident(async_kw),
            RustToken::Ident(move_kw),
            RustToken::Group { delimiter: '{', .. },
        ] if async_kw == "async" && move_kw == "move"
    )
}

#[cfg(test)]
fn find_fn_body(tokens: &[RustToken], mut idx: usize) -> (Option<&[RustToken]>, usize) {
    if matches!(tokens.get(idx), Some(RustToken::Punct('<'))) {
        let mut depth = 0_usize;
        while let Some(token) = tokens.get(idx) {
            match token {
                RustToken::Punct('<') => depth += 1,
                RustToken::Punct('>') => {
                    depth = depth.saturating_sub(1);
                    if depth == 0 {
                        idx += 1;
                        break;
                    }
                }
                RustToken::Group { delimiter: '{', .. } | RustToken::Punct(';') if depth == 0 => {
                    break;
                }
                _ => {}
            }
            idx += 1;
        }
    }
    if !matches!(
        tokens.get(idx),
        Some(RustToken::Group { delimiter: '(', .. })
    ) {
        return (None, idx);
    }
    idx += 1;
    while let Some(token) = tokens.get(idx) {
        match token {
            RustToken::Group {
                delimiter: '{',
                tokens: body,
            } => return (Some(body.as_slice()), idx + 1),
            RustToken::Punct(';') => return (None, idx + 1),
            _ => idx += 1,
        }
    }
    (None, idx)
}

#[cfg(test)]
#[derive(Clone, Copy, PartialEq, Eq)]
enum TauriCommandAttr {
    Sync,
    Async,
}

#[cfg(test)]
fn classify_tauri_command_attr(tokens: &[RustToken]) -> Option<TauriCommandAttr> {
    let slice = match tokens {
        [RustToken::Punct(':'), RustToken::Punct(':'), rest @ ..] => rest,
        _ => tokens,
    };
    let args: Option<&[RustToken]> = match slice {
        [
            RustToken::Ident(tauri_kw),
            RustToken::Punct(':'),
            RustToken::Punct(':'),
            RustToken::Ident(command_kw),
        ] if tauri_kw == "tauri" && command_kw == "command" => None,
        [
            RustToken::Ident(tauri_kw),
            RustToken::Punct(':'),
            RustToken::Punct(':'),
            RustToken::Ident(command_kw),
            RustToken::Group {
                delimiter: '(',
                tokens: args,
            },
        ] if tauri_kw == "tauri" && command_kw == "command" => Some(args),
        [RustToken::Ident(command_kw)] if command_kw == "command" => None,
        [
            RustToken::Ident(command_kw),
            RustToken::Group {
                delimiter: '(',
                tokens: args,
            },
        ] if command_kw == "command" => Some(args),
        _ => return None,
    };
    let is_async = args.is_some_and(|args| {
        args.iter()
            .any(|token| matches!(token, RustToken::Ident(word) if word == "async"))
    });
    Some(if is_async {
        TauriCommandAttr::Async
    } else {
        TauriCommandAttr::Sync
    })
}

#[cfg(test)]
fn cfg_predicate_requires_test(tokens: &[RustToken]) -> bool {
    match tokens {
        [RustToken::Ident(word)] => word == "test",
        [
            RustToken::Ident(combinator),
            RustToken::Group {
                delimiter: '(',
                tokens: inner,
            },
        ] if combinator == "all" => inner
            .split(|token| matches!(token, RustToken::Punct(',')))
            .filter(|part| !part.is_empty())
            .any(cfg_predicate_requires_test),
        [
            RustToken::Ident(combinator),
            RustToken::Group {
                delimiter: '(',
                tokens: inner,
            },
        ] if combinator == "any" => {
            let mut parts = inner
                .split(|token| matches!(token, RustToken::Punct(',')))
                .filter(|part| !part.is_empty())
                .peekable();
            parts.peek().is_some() && parts.all(cfg_predicate_requires_test)
        }
        _ => false,
    }
}

#[cfg(test)]
fn is_cfg_test_attr(tokens: &[RustToken]) -> bool {
    matches!(
        tokens,
        [
            RustToken::Ident(cfg_kw),
            RustToken::Group {
                delimiter: '(',
                tokens: predicate,
            },
        ] if cfg_kw == "cfg" && cfg_predicate_requires_test(predicate)
    )
}

#[cfg(test)]
fn scan_unboxed_async_commands(
    tokens: &[RustToken],
    registered: &[&str],
    seen: &mut std::collections::HashSet<String>,
    offenders: &mut Vec<String>,
) {
    let mut idx = 0_usize;
    let mut pending_command_attr: Option<TauriCommandAttr> = None;
    let mut pending_cfg_test = false;
    while idx < tokens.len() {
        if matches!(tokens.get(idx), Some(RustToken::Punct('#')))
            && let Some(RustToken::Group {
                delimiter: '[',
                tokens: attr,
            }) = tokens.get(idx + 1)
        {
            if is_cfg_test_attr(attr) {
                pending_cfg_test = true;
            }
            if let Some(attr_kind) = classify_tauri_command_attr(attr) {
                pending_command_attr = Some(match (pending_command_attr, attr_kind) {
                    (Some(TauriCommandAttr::Async), _) | (_, TauriCommandAttr::Async) => {
                        TauriCommandAttr::Async
                    }
                    _ => TauriCommandAttr::Sync,
                });
            }
            idx += 2;
            continue;
        }
        if matches!(tokens.get(idx), Some(RustToken::Ident(word)) if word == "pub") {
            idx += if matches!(
                tokens.get(idx + 1),
                Some(RustToken::Group { delimiter: '(', .. })
            ) {
                2
            } else {
                1
            };
            continue;
        }
        if matches!(tokens.get(idx), Some(RustToken::Ident(word)) if word == "unsafe" || word == "const")
        {
            idx += 1;
            continue;
        }
        if matches!(tokens.get(idx), Some(RustToken::Ident(word)) if word == "extern") {
            idx += if matches!(
                tokens.get(idx + 1),
                Some(RustToken::Str(_) | RustToken::Other)
            ) {
                2
            } else {
                1
            };
            continue;
        }
        if matches!(tokens.get(idx), Some(RustToken::Ident(word)) if word == "mod")
            && matches!(tokens.get(idx + 1), Some(RustToken::Ident(_)))
            && let Some(RustToken::Group {
                delimiter: '{',
                tokens: inner,
            }) = tokens.get(idx + 2)
        {
            let cfg_test = std::mem::take(&mut pending_cfg_test);
            pending_command_attr = None;
            if !cfg_test {
                scan_unboxed_async_commands(inner, registered, seen, offenders);
            }
            idx += 3;
            continue;
        }
        if matches!(tokens.get(idx), Some(RustToken::Ident(word)) if word == "async") {
            pending_command_attr = None;
            let cfg_test = std::mem::take(&mut pending_cfg_test);
            let fn_offset = if matches!(tokens.get(idx + 1), Some(RustToken::Ident(word)) if word == "unsafe")
            {
                2
            } else {
                1
            };
            if matches!(tokens.get(idx + fn_offset), Some(RustToken::Ident(word)) if word == "fn")
                && let Some(RustToken::Ident(name)) = tokens.get(idx + fn_offset + 1)
            {
                let (body, next_idx) = find_fn_body(tokens, idx + fn_offset + 2);
                if !cfg_test
                    && let Some(body) = body
                    && registered.contains(&name.as_str())
                {
                    seen.insert(name.clone());
                    if !is_boxed_command_body(body) {
                        offenders.push(name.clone());
                    }
                }
                idx = next_idx;
                continue;
            }
        }
        if matches!(tokens.get(idx), Some(RustToken::Ident(word)) if word == "fn")
            && let Some(RustToken::Ident(name)) = tokens.get(idx + 1)
        {
            let cfg_test = std::mem::take(&mut pending_cfg_test);
            let command_attr = pending_command_attr.take();
            let (body, next_idx) = find_fn_body(tokens, idx + 2);
            if !cfg_test && body.is_some() && registered.contains(&name.as_str()) {
                seen.insert(name.clone());
                match command_attr {
                    Some(TauriCommandAttr::Async) => {
                        offenders.push(format!(
                            "{name} (#[tauri::command(async)] must be a boxed async fn)"
                        ));
                    }
                    None => {
                        offenders.push(format!(
                            "{name} (missing recognized non-async #[tauri::command] attribute)"
                        ));
                    }
                    Some(TauriCommandAttr::Sync) => {}
                }
            }
            idx = next_idx;
            continue;
        }
        pending_command_attr = None;
        pending_cfg_test = false;
        idx += 1;
    }
}

#[cfg(test)]
fn find_unboxed_async_tauri_commands(source: &str, registered: &[&str]) -> Vec<String> {
    let tokens = RustLexer::new(source).tokenize_group(None);
    let mut offenders = Vec::new();
    let mut seen = std::collections::HashSet::new();
    scan_unboxed_async_commands(&tokens, registered, &mut seen, &mut offenders);
    for &name in registered {
        if !seen.contains(name) {
            offenders.push(format!("{name} (missing definition in scanned source)"));
        }
    }
    offenders
}

#[cfg(test)]
enum BuildConditionAtom<'a> {
    EnvVar(&'a str),
    OkStr(&'a str),
}

#[cfg(test)]
fn parse_build_atom<'a>(tokens: &mut &'a [RustToken]) -> Result<BuildConditionAtom<'a>, String> {
    match *tokens {
        [
            RustToken::Ident(std_kw),
            RustToken::Punct(':'),
            RustToken::Punct(':'),
            RustToken::Ident(env_kw),
            RustToken::Punct(':'),
            RustToken::Punct(':'),
            RustToken::Ident(var_kw),
            RustToken::Group {
                delimiter: '(',
                tokens: var_args,
            },
            RustToken::Punct('.'),
            RustToken::Ident(as_deref_kw),
            RustToken::Group {
                delimiter: '(',
                tokens: deref_args,
            },
            rest @ ..,
        ] if std_kw == "std"
            && env_kw == "env"
            && var_kw == "var"
            && as_deref_kw == "as_deref"
            && deref_args.is_empty() =>
        {
            let [RustToken::Str(key)] = var_args.as_slice() else {
                return Err("std::env::var(...) must take a single string literal".to_string());
            };
            *tokens = rest;
            Ok(BuildConditionAtom::EnvVar(key.as_str()))
        }
        [
            RustToken::Ident(ok_kw),
            RustToken::Group {
                delimiter: '(',
                tokens: ok_args,
            },
            rest @ ..,
        ] if ok_kw == "Ok" => {
            let [RustToken::Str(value)] = ok_args.as_slice() else {
                return Err("Ok(...) must wrap a single string literal".to_string());
            };
            *tokens = rest;
            Ok(BuildConditionAtom::OkStr(value.as_str()))
        }
        _ => Err("unsupported token sequence in build.rs target condition".to_string()),
    }
}

#[cfg(test)]
fn parse_build_comparison(
    tokens: &mut &[RustToken],
    target_os: &str,
    target_env: &str,
) -> Result<bool, String> {
    let lhs = parse_build_atom(tokens)?;
    let is_eq = match *tokens {
        [RustToken::Punct('='), RustToken::Punct('='), rest @ ..] => {
            *tokens = rest;
            true
        }
        [RustToken::Punct('!'), RustToken::Punct('='), rest @ ..] => {
            *tokens = rest;
            false
        }
        _ => return Err("expected == or != in build.rs target condition".to_string()),
    };
    let rhs = parse_build_atom(tokens)?;
    let (var_name, expected) = match (lhs, rhs) {
        (BuildConditionAtom::EnvVar(var), BuildConditionAtom::OkStr(val))
        | (BuildConditionAtom::OkStr(val), BuildConditionAtom::EnvVar(var)) => (var, val),
        _ => {
            return Err(
                "comparison must compare a CARGO_CFG_* env var with Ok(\"...\")".to_string(),
            );
        }
    };
    let actual = match var_name {
        "CARGO_CFG_TARGET_OS" => target_os,
        "CARGO_CFG_TARGET_ENV" => target_env,
        other => return Err(format!("unsupported build.rs target env var: {other}")),
    };
    let equal = actual == expected;
    Ok(if is_eq { equal } else { !equal })
}

#[cfg(test)]
fn parse_build_unary(
    tokens: &mut &[RustToken],
    target_os: &str,
    target_env: &str,
) -> Result<bool, String> {
    match *tokens {
        [RustToken::Punct('!'), rest @ ..] => {
            *tokens = rest;
            Ok(!parse_build_unary(tokens, target_os, target_env)?)
        }
        [
            RustToken::Group {
                delimiter: '(',
                tokens: inner,
            },
            rest @ ..,
        ] => {
            *tokens = rest;
            eval_build_target_condition(inner, target_os, target_env)
        }
        _ => parse_build_comparison(tokens, target_os, target_env),
    }
}

#[cfg(test)]
fn parse_build_and(
    tokens: &mut &[RustToken],
    target_os: &str,
    target_env: &str,
) -> Result<bool, String> {
    let mut result = parse_build_unary(tokens, target_os, target_env)?;
    while let [RustToken::Punct('&'), RustToken::Punct('&'), rest @ ..] = *tokens {
        *tokens = rest;
        let rhs = parse_build_unary(tokens, target_os, target_env)?;
        result = result && rhs;
    }
    Ok(result)
}

#[cfg(test)]
fn parse_build_or(
    tokens: &mut &[RustToken],
    target_os: &str,
    target_env: &str,
) -> Result<bool, String> {
    let mut result = parse_build_and(tokens, target_os, target_env)?;
    while let [RustToken::Punct('|'), RustToken::Punct('|'), rest @ ..] = *tokens {
        *tokens = rest;
        let rhs = parse_build_and(tokens, target_os, target_env)?;
        result = result || rhs;
    }
    Ok(result)
}

#[cfg(test)]
fn eval_build_target_condition(
    tokens: &[RustToken],
    target_os: &str,
    target_env: &str,
) -> Result<bool, String> {
    let mut slice = tokens;
    let value = parse_build_or(&mut slice, target_os, target_env)?;
    if !slice.is_empty() {
        return Err("unexpected trailing tokens in build.rs target condition".to_string());
    }
    Ok(value)
}

#[cfg(test)]
fn tokens_mention_stack_directive(tokens: &[RustToken]) -> bool {
    tokens.iter().any(|token| match token {
        RustToken::Str(value) => value.contains("/STACK"),
        RustToken::Group { tokens: inner, .. } => tokens_mention_stack_directive(inner),
        _ => false,
    })
}

#[cfg(test)]
fn tokens_contain_ident(tokens: &[RustToken], target: &str) -> bool {
    tokens.iter().any(|token| match token {
        RustToken::Ident(word) => word == target,
        RustToken::Group { tokens: inner, .. } => tokens_contain_ident(inner, target),
        _ => false,
    })
}

#[cfg(test)]
fn tokens_contain_attribute(tokens: &[RustToken]) -> bool {
    tokens.windows(2).any(|pair| {
        matches!(
            pair,
            [
                RustToken::Punct('#'),
                RustToken::Group { delimiter: '[', .. }
            ]
        )
    }) || tokens.iter().any(|token| match token {
        RustToken::Group { tokens: inner, .. } => tokens_contain_attribute(inner),
        _ => false,
    })
}

#[cfg(test)]
fn is_stack_reserve_println_stmt(stmt: &[RustToken]) -> bool {
    matches!(
        stmt,
        [
            RustToken::Ident(macro_name),
            RustToken::Punct('!'),
            RustToken::Group {
                delimiter: '(',
                tokens: args,
            },
        ] if macro_name == "println"
            && matches!(
                args.as_slice(),
                [RustToken::Str(arg)]
                    if arg == "cargo:rustc-link-arg-bin=bibcode-desktop=/STACK:8388608"
                        || arg == "cargo::rustc-link-arg-bin=bibcode-desktop=/STACK:8388608"
            )
    )
}

#[cfg(test)]
fn tokens_emit_windows_msvc_stack_reserve(tokens: &[RustToken]) -> bool {
    let mut stmt_start = 0_usize;
    for idx in 0..=tokens.len() {
        let is_end = idx == tokens.len() || matches!(tokens.get(idx), Some(RustToken::Punct(';')));
        if !is_end {
            continue;
        }
        let stmt = &tokens[stmt_start..idx];
        if is_stack_reserve_println_stmt(stmt) {
            let prefix = &tokens[..stmt_start];
            return !tokens_contain_attribute(prefix) && !tokens_contain_ident(prefix, "return");
        }
        stmt_start = idx + 1;
    }
    false
}

#[cfg(test)]
fn collect_rust_string_literals<'a>(tokens: &'a [RustToken], out: &mut Vec<&'a str>) {
    for token in tokens {
        match token {
            RustToken::Str(value) => {
                if !out.contains(&value.as_str()) {
                    out.push(value.as_str());
                }
            }
            RustToken::Group { tokens: inner, .. } => collect_rust_string_literals(inner, out),
            _ => {}
        }
    }
}

#[cfg(test)]
fn extract_windows_msvc_stack_gate(source: &str) -> Result<Vec<RustToken>, String> {
    let tokens = RustLexer::new(source).tokenize_group(None);
    let mut main_body = None;
    let mut idx = 0_usize;
    while idx < tokens.len() {
        if matches!(tokens.get(idx), Some(RustToken::Ident(word)) if word == "fn")
            && matches!(tokens.get(idx + 1), Some(RustToken::Ident(name)) if name == "main")
        {
            let (body, next_idx) = find_fn_body(&tokens, idx + 2);
            if let Some(body) = body {
                if main_body.is_some() {
                    return Err("build.rs defines multiple fn main() items".to_string());
                }
                main_body = Some(body);
                idx = next_idx;
                continue;
            }
        }
        if tokens_mention_stack_directive(&tokens[idx..=idx]) {
            return Err("build.rs must not mention /STACK outside fn main()".to_string());
        }
        idx += 1;
    }
    let main_body = main_body.ok_or_else(|| "build.rs must define fn main()".to_string())?;

    let mut matched_condition: Option<Vec<RustToken>> = None;
    let mut pos = 0_usize;
    while pos < main_body.len() {
        if matches!(main_body.get(pos), Some(RustToken::Ident(word)) if word == "if") {
            let cond_start = pos + 1;
            let mut cursor = cond_start;
            while cursor < main_body.len()
                && !matches!(
                    main_body.get(cursor),
                    Some(RustToken::Group { delimiter: '{', .. })
                )
            {
                cursor += 1;
            }
            if let Some(RustToken::Group {
                delimiter: '{',
                tokens: if_body,
            }) = main_body.get(cursor)
                && tokens_emit_windows_msvc_stack_reserve(if_body)
            {
                if matched_condition.is_some() {
                    return Err("build.rs contains multiple /STACK gates".to_string());
                }
                if pos > 0
                    && matches!(main_body.get(pos - 1), Some(RustToken::Ident(word)) if word == "else")
                {
                    return Err(
                        "build.rs /STACK gate must not sit in an else-if branch".to_string()
                    );
                }
                if pos >= 2
                    && matches!(
                        &main_body[pos - 2..pos],
                        [
                            RustToken::Punct('#'),
                            RustToken::Group { delimiter: '[', .. }
                        ]
                    )
                {
                    return Err("build.rs /STACK gate must not carry an attribute".to_string());
                }
                if tokens_contain_ident(&main_body[..pos], "return") {
                    return Err(
                        "build.rs must not return before the /STACK gate in fn main()".to_string(),
                    );
                }
                if matches!(main_body.get(cursor + 1), Some(RustToken::Ident(word)) if word == "else")
                {
                    return Err("build.rs /STACK gate must not carry an else branch".to_string());
                }
                matched_condition = Some(main_body[cond_start..cursor].to_vec());
                pos = cursor + 1;
                continue;
            }
        }
        if tokens_mention_stack_directive(&main_body[pos..=pos]) {
            return Err("build.rs must never emit /STACK outside the top-level gate".to_string());
        }
        pos += 1;
    }

    matched_condition.ok_or_else(|| {
        "build.rs must emit cargo:rustc-link-arg-bin=bibcode-desktop=/STACK:8388608 inside a gated if block"
            .to_string()
    })
}

#[cfg(test)]
fn verify_windows_msvc_stack_reserve_gate(source: &str) -> Result<Vec<RustToken>, String> {
    let condition_tokens = extract_windows_msvc_stack_gate(source)?;
    let mut os_values = vec!["windows", "linux", "macos", "__unmatched_os__"];
    let mut env_values = vec!["msvc", "gnu", "musl", "", "__unmatched_env__"];
    let mut literals = Vec::new();
    collect_rust_string_literals(&condition_tokens, &mut literals);
    for literal in literals {
        if !os_values.contains(&literal) {
            os_values.push(literal);
        }
        if !env_values.contains(&literal) {
            env_values.push(literal);
        }
    }
    for &target_os in &os_values {
        for &target_env in &env_values {
            let expected = target_os == "windows" && target_env == "msvc";
            let actual = eval_build_target_condition(&condition_tokens, target_os, target_env)?;
            if actual != expected {
                return Err(format!(
                    "build.rs stack reserve predicate evaluated to {actual} for ({target_os:?}, {target_env:?}), expected {expected}"
                ));
            }
        }
    }
    Ok(condition_tokens)
}

#[cfg(test)]
mod tests {
    use serde::Deserialize;
    use serde_json::Value;

    use super::{
        DESKTOP_BRIDGE_COMMAND_NAMES, DESKTOP_PREVIEW_COMMAND_NAMES, RustToken,
        eval_build_target_condition, find_unboxed_async_tauri_commands,
        verify_windows_msvc_stack_reserve_gate,
    };

    #[test]
    fn main_window_is_created_by_setup_so_it_can_handle_new_windows() {
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert_eq!(config["app"]["windows"][0]["label"], "main");
        assert_eq!(config["app"]["windows"][0]["create"], false);
    }

    #[derive(Debug, Deserialize)]
    struct PermissionsFile {
        permission: Vec<PermissionEntry>,
    }

    #[derive(Debug, Deserialize)]
    struct PermissionEntry {
        identifier: String,
        commands: PermissionCommands,
    }

    #[derive(Debug, Deserialize)]
    struct PermissionCommands {
        allow: Vec<String>,
    }

    fn assert_main_webview_only(capability: &Value) {
        assert_eq!(
            capability.get("webviews"),
            Some(&serde_json::json!(["main"])),
            "capability must target only the trusted main webview",
        );
        assert!(
            capability.get("windows").is_none(),
            "window-wide capability scope would also authorize preview child webviews",
        );
    }

    #[test]
    fn production_capability_is_scoped_to_the_main_webview() {
        let capability: Value = serde_json::from_str(include_str!("../capabilities/default.json"))
            .expect("default capability JSON should parse");

        assert_main_webview_only(&capability);
    }

    #[test]
    fn desktop_e2e_capability_is_scoped_to_the_main_webview() {
        let config: Value = serde_json::from_str(include_str!("../tauri.e2e.conf.json"))
            .expect("desktop E2E config JSON should parse");
        let capability = &config["app"]["security"]["capabilities"][0];

        assert_main_webview_only(capability);
        // The inline capability replaces `capabilities/`, so it repeats every product permission
        // (#417: without `allow-desktop-preview` the preview never opened in test builds).
        let production: Value = serde_json::from_str(include_str!("../capabilities/default.json"))
            .expect("default capability JSON should parse");
        let granted = capability["permissions"]
            .as_array()
            .expect("desktop E2E capability should list permissions");
        for permission in production["permissions"]
            .as_array()
            .expect("default capability should list permissions")
        {
            assert!(
                granted.contains(permission),
                "desktop E2E capability lacks product permission {permission}",
            );
        }
        assert_eq!(
            capability.get("permissions"),
            Some(&serde_json::json!([
                "allow-desktop-bridge",
                "allow-desktop-preview",
                "core:default",
                "deep-link:default",
                "wdio:default",
                "allow-desktop-e2e-lifecycle"
            ]))
        );
    }

    #[test]
    fn desktop_e2e_lifecycle_permission_only_allows_runtime_shutdown() {
        let permissions: PermissionsFile =
            toml::from_str(include_str!("../permissions/desktop-e2e-lifecycle.toml"))
                .expect("desktop E2E lifecycle permission TOML should parse");

        let lifecycle_permission = permissions
            .permission
            .iter()
            .find(|permission| permission.identifier == "allow-desktop-e2e-lifecycle")
            .expect("desktop E2E lifecycle permission should exist");

        assert_eq!(
            lifecycle_permission.commands.allow,
            ["desktop_e2e_prepare_for_exit"]
        );
    }

    #[test]
    fn desktop_bridge_permission_allows_registered_commands() {
        let permissions: PermissionsFile =
            toml::from_str(include_str!("../permissions/desktop-bridge.toml"))
                .expect("desktop bridge permission TOML should parse");

        let bridge_permission = permissions
            .permission
            .iter()
            .find(|permission| permission.identifier == "allow-desktop-bridge")
            .expect("desktop bridge permission should exist");

        let mut allowed = bridge_permission.commands.allow.clone();
        allowed.sort();

        let mut registered = DESKTOP_BRIDGE_COMMAND_NAMES
            .iter()
            .map(|command| (*command).to_string())
            .collect::<Vec<_>>();
        registered.sort();

        assert_eq!(allowed, registered);
    }

    #[test]
    fn desktop_preview_permission_allows_registered_commands() {
        let permissions: PermissionsFile =
            toml::from_str(include_str!("../permissions/preview.toml"))
                .expect("desktop preview permission TOML should parse");

        let preview_permission = permissions
            .permission
            .iter()
            .find(|permission| permission.identifier == "allow-desktop-preview")
            .expect("desktop preview permission should exist");

        let mut allowed = preview_permission.commands.allow.clone();
        allowed.sort();

        let mut registered = DESKTOP_PREVIEW_COMMAND_NAMES
            .iter()
            .map(|command| (*command).to_string())
            .collect::<Vec<_>>();
        registered.sort();

        assert_eq!(allowed, registered);
    }

    #[test]
    fn desktop_code_never_waits_on_a_dialog_by_blocking_a_thread() {
        // A blocking dialog call holds a Tauri runtime worker, or the main thread, until the
        // user answers, and Tauri serves its protocol responses from those workers (#177).
        // Dialogs are awaited through `bridge::await_dialog` instead.
        fn visit(directory: &std::path::Path, offenders: &mut Vec<String>) {
            for entry in std::fs::read_dir(directory).expect("readable source directory") {
                let path = entry.expect("source entry").path();
                if path.is_dir() {
                    visit(&path, offenders);
                } else if path.extension().is_some_and(|extension| extension == "rs") {
                    let source = std::fs::read_to_string(&path).expect("readable source");
                    for (index, line) in source.lines().enumerate() {
                        // Method and path calls alike (`dialog.blocking_…()`,
                        // `FileDialogBuilder::blocking_…(dialog)`); comments may name them.
                        let code = line.split("//").next().unwrap_or_default();
                        if ["pick_", "save_file", "show"]
                            .iter()
                            .any(|call| code.contains(&format!("blocking_{call}")))
                        {
                            offenders.push(format!("{}:{}", path.display(), index + 1));
                        }
                    }
                }
            }
        }
        let mut offenders = Vec::new();
        visit(
            &std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src"),
            &mut offenders,
        );
        assert!(
            offenders.is_empty(),
            "blocking dialog calls; await them with bridge::await_dialog: {offenders:?}"
        );
    }

    #[test]
    fn generated_handler_registers_the_audited_command_lists() {
        let source = include_str!("lib.rs");
        let handler = source
            .split_once(".invoke_handler(tauri::generate_handler![")
            .and_then(|(_, remainder)| remainder.split_once("]);"))
            .map(|(handler, _)| handler)
            .expect("explicit generate_handler invocation should exist");

        let tokens = super::RustLexer::new(handler).tokenize_group(None);
        let mut entries = Vec::new();
        let mut current = String::new();
        let mut idx = 0_usize;
        while idx < tokens.len() {
            if matches!(tokens.get(idx), Some(super::RustToken::Punct('#')))
                && matches!(
                    tokens.get(idx + 1),
                    Some(super::RustToken::Group { delimiter: '[', .. })
                )
            {
                idx += 2;
                continue;
            }
            match &tokens[idx] {
                super::RustToken::Punct(',') => {
                    if !current.is_empty() {
                        entries.push(std::mem::take(&mut current));
                    }
                }
                super::RustToken::Ident(ident) => current.push_str(ident),
                super::RustToken::Punct(ch) => current.push(*ch),
                super::RustToken::Group { delimiter, .. } => current.push(*delimiter),
                super::RustToken::Str(_) | super::RustToken::Other => current.push_str("<other>"),
            }
            idx += 1;
        }
        if !current.is_empty() {
            entries.push(current);
        }

        let mut bridge_registered = Vec::new();
        let mut preview_registered = Vec::new();
        let mut has_e2e_prepare_for_exit = false;
        let mut unexpected = Vec::new();

        for entry in entries {
            if let Some(command) = entry.strip_prefix("bridge::") {
                bridge_registered.push(command.to_string());
            } else if let Some(command) = entry.strip_prefix("preview::commands::") {
                preview_registered.push(command.to_string());
            } else if entry == "desktop_e2e_prepare_for_exit" {
                has_e2e_prepare_for_exit = true;
            } else {
                unexpected.push(entry);
            }
        }

        assert!(
            unexpected.is_empty(),
            "unexpected command entries in generate_handler!: {unexpected:?}"
        );
        assert!(
            has_e2e_prepare_for_exit,
            "desktop_e2e_prepare_for_exit should remain registered in generate_handler!"
        );

        bridge_registered.sort();
        preview_registered.sort();

        let audited = |commands: &[&str]| {
            let mut commands = commands
                .iter()
                .map(|command| (*command).to_string())
                .collect::<Vec<_>>();
            commands.sort();
            commands
        };

        assert_eq!(bridge_registered, audited(DESKTOP_BRIDGE_COMMAND_NAMES));
        assert_eq!(preview_registered, audited(DESKTOP_PREVIEW_COMMAND_NAMES));
    }

    #[test]
    fn async_commands_box_their_bodies_rejects_unwrapped_async_fixture() {
        let fixture = r#"
#[tauri::command]
pub async fn sample_public_async(
    state: State<'_, AppState>,
    payload: String,
) -> Result<String, String> {
    state.process(&payload).await
}

#[tauri::command]
async fn sample_private_async(app: AppHandle<Runtime>) -> Result<(), String> {
    cleanup(&app).await
}

#[tauri::command]
pub async fn sample_prelude_unboxed(x: String) -> Result<(), String> {
    let trimmed = x.trim().to_string();
    crate::box_desktop_command(async move { work(trimmed).await }).await
}
"#;
        let offenders = find_unboxed_async_tauri_commands(
            fixture,
            &[
                "sample_public_async",
                "sample_private_async",
                "sample_prelude_unboxed",
            ],
        );
        assert_eq!(
            offenders,
            vec![
                "sample_public_async".to_string(),
                "sample_private_async".to_string(),
                "sample_prelude_unboxed".to_string(),
            ]
        );
    }

    #[test]
    fn async_commands_box_their_bodies_accepts_boxed_async_and_sync_fixtures() {
        let fixture = r#"
#[tauri::command]
pub fn sample_sync_command(flag: bool) -> bool {
    flag
}

#[tauri::command]
fn sample_private_sync_command() -> Result<(), String> {
    Ok(())
}

#[tauri::command]
pub async fn sample_crate_boxed_async(
    state: State<'_, AppState>,
    name: String,
) -> Result<String, String> {
    crate::box_desktop_command(async move {
        // Inner comment with { braces } and "strings".
        let note = "async fn fake() {}";
        state.run(&name, note).await
    })
    .await
}

#[tauri::command]
async fn sample_local_boxed_async(app: AppHandle<Runtime>) -> Result<(), String> {
    box_desktop_command(async move { finish(&app).await }).await
}

#[tauri::command]
pub async fn sample_trailing_comma_boxed_async(app: AppHandle<Runtime>) -> Result<(), String> {
    crate::box_desktop_command(
        async move { finish(&app).await },
    )
    .await
}
"#;
        let offenders = find_unboxed_async_tauri_commands(
            fixture,
            &[
                "sample_sync_command",
                "sample_private_sync_command",
                "sample_crate_boxed_async",
                "sample_local_boxed_async",
                "sample_trailing_comma_boxed_async",
            ],
        );
        assert!(
            offenders.is_empty(),
            "expected boxed async and sync commands to pass, got: {offenders:?}"
        );
    }

    #[test]
    fn async_commands_box_their_bodies_rejects_missing_registered_command() {
        let fixture = r#"
#[tauri::command]
pub async fn desktop_preview_create_tab() -> Result<(), String> {
    crate::box_desktop_command(async move { Ok(()) }).await
}
"#;
        let offenders = find_unboxed_async_tauri_commands(
            fixture,
            &["desktop_preview_create_tab", "desktop_preview_tunnel_close"],
        );
        assert_eq!(
            offenders,
            vec!["desktop_preview_tunnel_close (missing definition in scanned source)".to_string()]
        );
    }

    #[test]
    fn async_commands_box_their_bodies_rejects_tauri_command_async_fn_and_keeps_sync_ok() {
        let fixture = r#"
#[tauri::command(async)]
fn sample() -> impl std::future::Future<Output = ()> {
    async { std::future::ready(()).await }
}

#[command(async)]
pub(crate) fn sample_short() {}

#[tauri::command(rename_all = "camelCase", async)]
pub unsafe fn sample_reordered() {}

#[tauri::command(async)]
pub extern "Rust" fn sample_extern() {}

#[tauri::command]
fn sync_sample() {}

#[tauri::command(rename_all = "camelCase")]
fn sync_renamed_sample() {}
"#;
        let offenders = find_unboxed_async_tauri_commands(
            fixture,
            &[
                "sample",
                "sample_short",
                "sample_reordered",
                "sample_extern",
                "sync_sample",
                "sync_renamed_sample",
            ],
        );
        assert_eq!(offenders.len(), 4, "unexpected offenders: {offenders:?}");
        assert!(
            offenders[0].starts_with("sample "),
            "expected sample offender, got: {:?}",
            offenders
        );
        assert!(
            offenders[1].starts_with("sample_short "),
            "expected sample_short offender, got: {:?}",
            offenders
        );
        assert!(
            offenders[2].starts_with("sample_reordered "),
            "expected sample_reordered offender, got: {:?}",
            offenders
        );
        assert!(
            offenders[3].starts_with("sample_extern "),
            "expected sample_extern offender, got: {:?}",
            offenders
        );
    }

    #[test]
    fn async_commands_box_their_bodies_ignores_cfg_test_modules() {
        let fixture = r#"
include!("commands.rs");

#[cfg(test)]
mod tests {
    fn sample() {}
}
"#;
        let offenders = find_unboxed_async_tauri_commands(fixture, &["sample"]);
        assert_eq!(
            offenders,
            vec!["sample (missing definition in scanned source)".to_string()]
        );

        let nested_cfg_test = r#"
#[cfg(all(test, windows))]
pub mod win_tests {
    #[tauri::command]
    fn sample_win() {}
}

#[cfg(not(test))]
mod prod {
    #[tauri::command]
    fn sample_prod() {}
}
"#;
        let offenders =
            find_unboxed_async_tauri_commands(nested_cfg_test, &["sample_win", "sample_prod"]);
        assert_eq!(
            offenders,
            vec!["sample_win (missing definition in scanned source)".to_string()]
        );
    }

    #[test]
    fn async_commands_box_their_bodies_rejects_plain_fn_without_tauri_command_attr() {
        let fixture = r#"
use tauri::command as ipc;

#[ipc(async)]
fn sample() -> impl std::future::Future<Output = ()> {
    async {}
}
"#;
        let offenders = find_unboxed_async_tauri_commands(fixture, &["sample"]);
        assert_eq!(
            offenders.len(),
            1,
            "expected unrecognized command attribute to fail closed: {offenders:?}"
        );
        assert!(
            offenders[0].starts_with("sample "),
            "expected sample offender, got: {offenders:?}"
        );
    }

    #[test]
    fn registered_preview_async_commands_box_their_bodies() {
        let offenders = find_unboxed_async_tauri_commands(
            include_str!("preview/commands.rs"),
            DESKTOP_PREVIEW_COMMAND_NAMES,
        );
        assert!(
            offenders.is_empty(),
            "unboxed async preview commands: {offenders:?}"
        );
    }

    #[test]
    fn registered_lib_async_commands_box_their_bodies() {
        let offenders = find_unboxed_async_tauri_commands(
            include_str!("lib.rs"),
            &["desktop_e2e_prepare_for_exit"],
        );
        assert!(
            offenders.is_empty(),
            "unboxed async lib commands: {offenders:?}"
        );
    }

    #[test]
    fn registered_bridge_async_commands_box_their_bodies() {
        let offenders = find_unboxed_async_tauri_commands(
            include_str!("bridge.rs"),
            DESKTOP_BRIDGE_COMMAND_NAMES,
        );
        assert!(
            offenders.is_empty(),
            "unboxed async bridge commands: {offenders:?}"
        );
    }

    #[test]
    fn startup_tasks_keep_heavy_futures_off_ui_stack() {
        use tauri::Manager as _;

        let app = tauri::test::mock_builder()
            .manage(super::backend::BackendSupervisor::new())
            .manage(super::server_exposure::ServerExposureCoordinator::default())
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("mock Tauri app");

        let backend = app.state::<super::backend::BackendSupervisor>();
        let exposure = app.state::<super::server_exposure::ServerExposureCoordinator>();

        let backend_fut = super::startup_backend_task(
            app.handle().clone(),
            backend.inner().clone(),
            exposure.inner().clone(),
        );
        let update_checks_fut = super::startup_update_checks_task(app.handle().clone());

        let backend_size = std::mem::size_of_val(&backend_fut);
        let update_checks_size = std::mem::size_of_val(&update_checks_fut);

        drop(backend_fut);
        drop(update_checks_fut);

        assert!(
            backend_size <= 2048,
            "startup_backend_task future too large: {backend_size} bytes"
        );
        assert!(
            update_checks_size <= 2048,
            "startup_update_checks_task future too large: {update_checks_size} bytes"
        );
    }

    #[test]
    fn windows_msvc_stack_reserve_directive_is_gated_to_windows_msvc() {
        let condition = verify_windows_msvc_stack_reserve_gate(include_str!("../build.rs"))
            .expect("build.rs must gate /STACK:8388608 strictly to windows + msvc");

        assert_eq!(
            eval_build_target_condition(&condition, "windows", "msvc"),
            Ok(true)
        );
        assert_eq!(
            eval_build_target_condition(&condition, "windows", "gnu"),
            Ok(false)
        );
        assert_eq!(
            eval_build_target_condition(&condition, "linux", "gnu"),
            Ok(false)
        );
        assert_eq!(
            eval_build_target_condition(&condition, "macos", ""),
            Ok(false)
        );

        let mut mutated = condition;
        let and_pos = mutated
            .windows(2)
            .position(|pair| matches!(pair, [RustToken::Punct('&'), RustToken::Punct('&')]))
            .expect("build.rs condition should combine OS and env checks with &&");
        mutated[and_pos] = RustToken::Punct('|');
        mutated[and_pos + 1] = RustToken::Punct('|');
        assert_eq!(
            eval_build_target_condition(&mutated, "windows", "gnu"),
            Ok(true),
            "replacing && with || must break the (windows, gnu) => false assertion"
        );
    }

    #[test]
    fn windows_msvc_stack_reserve_gate_rejects_or_mutation_and_unknown_tokens() {
        let or_mutated = r#"
fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows")
        || std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc")
    {
        println!("cargo:rustc-link-arg-bin=bibcode-desktop=/STACK:8388608");
    }
}
"#;
        let err = verify_windows_msvc_stack_reserve_gate(or_mutated)
            .expect_err("|| mutation must fail the (windows, gnu) gate check");
        assert!(err.contains("windows"), "unexpected error: {err}");

        let unsupported_predicate = r#"
fn main() {
    if cfg!(all(target_os = "windows", target_env = "msvc")) {
        println!("cargo:rustc-link-arg-bin=bibcode-desktop=/STACK:8388608");
    }
}
"#;
        assert!(
            verify_windows_msvc_stack_reserve_gate(unsupported_predicate).is_err(),
            "unsupported condition tokens must fail closed"
        );

        let else_leak = r#"
fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows")
        && std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc")
    {
        println!("cargo:rustc-link-arg-bin=bibcode-desktop=/STACK:8388608");
    } else {
        println!("cargo:rustc-link-arg-bin=bibcode-desktop=/STACK:8388608");
    }
}
"#;
        assert!(
            verify_windows_msvc_stack_reserve_gate(else_leak).is_err(),
            "else branch on /STACK gate must be rejected"
        );

        let outside_leak = r#"
fn main() {
    println!("cargo:rustc-link-arg-bin=bibcode-desktop=/STACK:8388608");
}
"#;
        assert!(
            verify_windows_msvc_stack_reserve_gate(outside_leak).is_err(),
            "ungated /STACK emission must be rejected"
        );
    }

    #[test]
    fn windows_msvc_stack_reserve_gate_rejects_cfg_attribute_on_println() {
        let cfg_on_println = r#"
fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows")
        && std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc")
    {
        #[cfg(target_arch = "x86_64")]
        println!("cargo:rustc-link-arg-bin=bibcode-desktop=/STACK:8388608");
    }
}
"#;
        assert!(
            verify_windows_msvc_stack_reserve_gate(cfg_on_println).is_err(),
            "#[cfg(...)] on /STACK println! must be rejected"
        );

        let nested_if_in_gate = r#"
fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows")
        && std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc")
    {
        if cfg!(target_arch = "x86_64") {
            println!("cargo:rustc-link-arg-bin=bibcode-desktop=/STACK:8388608");
        }
    }
}
"#;
        assert!(
            verify_windows_msvc_stack_reserve_gate(nested_if_in_gate).is_err(),
            "nested if inside /STACK gate must be rejected"
        );
    }

    #[test]
    fn windows_msvc_stack_reserve_gate_rejects_else_if_and_early_return() {
        let else_if_gate = r#"
fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
    } else if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows")
        && std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc")
    {
        println!("cargo:rustc-link-arg-bin=bibcode-desktop=/STACK:8388608");
    }
}
"#;
        assert!(
            verify_windows_msvc_stack_reserve_gate(else_if_gate).is_err(),
            "else if /STACK gate must be rejected"
        );

        let early_return = r#"
fn main() {
    return;
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows")
        && std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc")
    {
        println!("cargo:rustc-link-arg-bin=bibcode-desktop=/STACK:8388608");
    }
}
"#;
        assert!(
            verify_windows_msvc_stack_reserve_gate(early_return).is_err(),
            "top-level return before /STACK gate must be rejected"
        );

        let nested_early_return = r#"
fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").is_err() {
        return;
    }
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows")
        && std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc")
    {
        println!("cargo:rustc-link-arg-bin=bibcode-desktop=/STACK:8388608");
    }
}
"#;
        assert!(
            verify_windows_msvc_stack_reserve_gate(nested_early_return).is_err(),
            "nested return before /STACK gate must be rejected"
        );
    }

    #[test]
    fn windows_msvc_stack_reserve_gate_rejects_negated_non_equivalent_predicate() {
        let negated = r#"
fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("macos")
        && std::env::var("CARGO_CFG_TARGET_ENV").as_deref() != Ok("gnu")
    {
        println!("cargo:rustc-link-arg-bin=bibcode-desktop=/STACK:8388608");
    }
}
"#;
        let err = verify_windows_msvc_stack_reserve_gate(negated)
            .expect_err("!= Ok(\"macos\") && != Ok(\"gnu\") must be rejected");
        assert!(err.contains("musl"), "unexpected error: {err}");

        let condition = super::extract_windows_msvc_stack_gate(negated)
            .expect("negated gate still extracts condition");
        assert_eq!(
            eval_build_target_condition(&condition, "linux", "musl"),
            Ok(true)
        );
        assert_eq!(
            eval_build_target_condition(&condition, "__unmatched_os__", "__unmatched_env__"),
            Ok(true)
        );

        let excluded_known_os = r#"
fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("macos")
        && std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("linux")
        && std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc")
    {
        println!("cargo:rustc-link-arg-bin=bibcode-desktop=/STACK:8388608");
    }
}
"#;
        let err = verify_windows_msvc_stack_reserve_gate(excluded_known_os)
            .expect_err("negated OS list without windows equality must be rejected");
        assert!(err.contains("__unmatched_os__"), "unexpected error: {err}");
    }

    #[test]
    fn desktop_bridge_permission_toml_round_trips_without_schema_drift() {
        let source = include_str!("../permissions/desktop-bridge.toml");
        let parsed: toml::Value = toml::from_str(source).expect("permission TOML should parse");
        let encoded = toml::to_string(&parsed).expect("permission TOML should encode");
        let reparsed: toml::Value =
            toml::from_str(&encoded).expect("encoded permission TOML should parse");

        assert_eq!(reparsed, parsed);
    }
}
