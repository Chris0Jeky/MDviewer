#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod assets;
mod commands;
mod export_policy;
mod file_policy;
mod library;
mod linepatch;
mod registry;
mod replace;
mod watch;

use std::path::Path;
use std::sync::atomic::AtomicBool;
use std::sync::Mutex;

use tauri::webview::NewWindowResponse;
use tauri::window::Color;
use tauri::{Emitter, Manager, WebviewWindowBuilder};

use commands::external::is_app_navigation;
use file_policy::{resolve_launch_paths, PendingFiles};
use registry::Registry;

const FILES_PENDING_EVENT: &str = "mdviewer:files-pending";
const FILES_CHANGED_EVENT: &str = "mdviewer:files-changed";

/// Reader background colours (`src/desktop/reader.css`), shown natively before the first frame.
const STARTUP_LIGHT: Color = Color(0xf6, 0xf7, 0xf9, 255);
const STARTUP_DARK: Color = Color(0x18, 0x1c, 0x23, 255);

/// `AppsUseLightTheme` is 1 for light; 0, absent or invalid starts dark rather than flashing white.
fn theme_background(apps_use_light_theme: Option<u32>) -> Color {
    match apps_use_light_theme {
        Some(1) => STARTUP_LIGHT,
        _ => STARTUP_DARK,
    }
}

#[cfg(windows)]
fn apps_use_light_theme() -> Option<u32> {
    use windows_sys::Win32::Foundation::ERROR_SUCCESS;
    use windows_sys::Win32::System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_DWORD};
    const SUBKEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize";
    const VALUE: &str = "AppsUseLightTheme";
    let subkey: Vec<u16> = SUBKEY.encode_utf16().chain(Some(0)).collect();
    let value: Vec<u16> = VALUE.encode_utf16().chain(Some(0)).collect();
    let mut data: u32 = 0;
    let mut size = std::mem::size_of::<u32>() as u32;
    let status = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            subkey.as_ptr(),
            value.as_ptr(),
            RRF_RT_REG_DWORD,
            std::ptr::null_mut(),
            (&mut data as *mut u32).cast(),
            &mut size,
        )
    };
    if status == ERROR_SUCCESS {
        Some(data)
    } else {
        None
    }
}

#[cfg(not(windows))]
fn apps_use_light_theme() -> Option<u32> {
    None
}

fn startup_background() -> Color {
    theme_background(apps_use_light_theme())
}

#[derive(Default)]
struct DesktopState {
    pending: Mutex<PendingFiles>,
    picker_open: AtomicBool,
    // Shared with blocking save tasks; never locked across a dialog or write.
    registry: std::sync::Arc<Mutex<Registry>>,
    /// Created in setup (it needs the app handle to emit); starts watching lazily.
    watch: std::sync::OnceLock<watch::FileWatch>,
    /// Recent/pinned paths and timestamps, loaded on first library use.
    library: commands::library::LibrarySlot,
}

impl DesktopState {
    /// Follow a newly bound file; a no-op before setup (tests) or if watching fails.
    fn follow(&self, token: &registry::Token, path: &Path) {
        if let Some(watch) = self.watch.get() {
            watch.add(token, path);
        }
    }

    fn unfollow(&self, token: &registry::Token) {
        if let Some(watch) = self.watch.get() {
            watch.remove(token);
        }
    }
}

fn main() {
    let state = DesktopState::default();
    let cwd = std::env::current_dir().unwrap_or_default();
    state
        .pending
        .lock()
        .expect("new file queue is available")
        .enqueue(resolve_launch_paths(std::env::args_os().skip(1), &cwd));

    tauri::Builder::default()
        .manage(state)
        // Register first: it forwards new launches before other plugins run.
        .plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
            let paths =
                resolve_launch_paths(args.into_iter().skip(1).map(Into::into), Path::new(&cwd));
            let state = app.state::<DesktopState>();
            let mut queue = state
                .pending
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            queue.enqueue(paths);
            drop(queue);
            // A lost early event is harmless: the reader always drains once after
            // registering its listener. Contents stay queued until that command.
            let _ = app.emit(FILES_PENDING_EVENT, ());
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        // The frontend's explicit open_external command owns link handling; do not
        // inject the opener plugin's broader mailto/tel/target=_blank interceptor.
        .plugin(
            tauri_plugin_opener::Builder::new()
                .open_js_links_on_click(false)
                .build(),
        )
        .invoke_handler(tauri::generate_handler![
            commands::open::open_files,
            commands::open::take_pending_files,
            commands::external::open_external,
            commands::export::save_export,
            commands::patch::patch_document,
            commands::save::save_document,
            commands::save::save_document_as,
            commands::save::release_document,
            commands::reload::read_document,
            commands::library::library_list,
            commands::library::library_scan,
            commands::library::library_read_template,
            commands::library::library_open,
            commands::library::library_pin,
            commands::library::library_unpin,
            commands::library::library_forget,
            commands::library::library_mark_seen,
            commands::library::library_mark_seen_many,
            commands::library::library_add_project,
            commands::library::library_clear,
            commands::links::open_relative,
            commands::links::read_asset,
            commands::pdf::read_pdf,
            commands::pdf::release_pdf,
            commands::library::session_record,
            commands::library::session_restore,
            commands::library::session_setting
        ])
        .setup(|app| {
            let emitter = app.handle().clone();
            // The event carries capability tokens only: never paths or contents.
            let _ = app
                .state::<DesktopState>()
                .watch
                .set(watch::FileWatch::new(move |tokens| {
                    let _ = emitter.emit(FILES_CHANGED_EVENT, tokens);
                }));
            let config = app
                .config()
                .app
                .windows
                .first()
                .ok_or("missing main window configuration")?;
            WebviewWindowBuilder::from_config(app, config)?
                .background_color(startup_background())
                .on_navigation(is_app_navigation)
                .on_new_window(|_, _| NewWindowResponse::Deny)
                // Explicit exports use the async save_export command. Never open
                // modal UI from WebView2's synchronous download callback.
                .on_download(|_, _| false)
                .build()?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("failed to run MDviewer Desktop");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn startup_background_uses_light_only_for_value_one() {
        assert_eq!(theme_background(Some(1)), STARTUP_LIGHT);
        for value in [Some(0), Some(2), Some(u32::MAX), None] {
            assert_eq!(theme_background(value), STARTUP_DARK);
        }
    }
}
