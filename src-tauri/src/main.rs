#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod assets;
mod commands;
mod export_policy;
mod file_policy;
mod library;
mod linepatch;
// Crash-recovery store (R1, #197): exercised only by `cargo test`; no command reaches it yet.
mod recovery;
mod registry;
mod replace;
mod search;
mod watch;

use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;

use tauri::webview::{NewWindowResponse, PageLoadEvent};
use tauri::window::Color;
use tauri::{Emitter, Manager, WebviewWindowBuilder};

use commands::external::is_app_navigation;
use file_policy::{resolve_launch_paths, PendingFiles};
use registry::{Registry, Token};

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
    /// The document index's thread and connection, made when the Documents panel is first shown.
    search: commands::search::SearchSlot,
    /// The crash-recovery folder (#197): its lock, epoch and at most one staged generation.
    recovery: commands::recovery::RecoverySlot,
    /// Bumped when a webview page (re)load clears every binding. In-flight commands capture it
    /// on entry and drop results (tokens, watcher follows, session writes) from an older page.
    epoch: AtomicU64,
}

impl DesktopState {
    pub(crate) fn epoch(&self) -> u64 {
        self.epoch.load(Ordering::Acquire)
    }

    /// Follow a newly bound file; a no-op before setup (tests) or if watching fails.
    fn follow(&self, token: &Token, path: &Path) {
        if let Some(watch) = self.watch.get() {
            watch.add(token, path);
        }
    }

    /// Follow a newly bound file unless a page (re)load has already superseded `epoch`.
    /// Serialized with `clear_documents` through the text registry lock.
    pub(crate) fn follow_if_current(&self, token: &Token, path: &Path, epoch: u64) -> bool {
        let _registry = self
            .registry
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if self.epoch() != epoch {
            return false;
        }
        self.follow(token, path);
        true
    }

    fn unfollow(&self, token: &Token) {
        if let Some(watch) = self.watch.get() {
            watch.remove(token);
        }
    }

    /// A webview page (re)load loses every open document and its tokens. The epoch moves first
    /// and the library lock keeps an in-flight session write from crossing the reload.
    fn clear_documents(&self) {
        self.clear_documents_with(commands::pdf::clear);
    }

    fn clear_documents_with(&self, clear_pdfs: impl FnOnce()) {
        let _library = self
            .library
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        self.epoch.fetch_add(1, Ordering::AcqRel);
        clear_pdfs();
        self.registry
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clear();
        if let Some(watch) = self.watch.get() {
            watch.clear();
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
            commands::library::session_setting,
            commands::search::search_status,
            commands::search::search_turn,
            commands::search::search_documents,
            commands::search::search_snippets,
            commands::search::search_mark_read,
            commands::recovery::recovery_status,
            commands::recovery::recovery_set,
            commands::recovery::recovery_notice_seen,
            commands::recovery::recovery_stage,
            commands::recovery::recovery_commit,
            commands::recovery::recovery_read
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
            let page_handle = app.handle().clone();
            WebviewWindowBuilder::from_config(app, config)?
                .background_color(startup_background())
                .on_navigation(is_app_navigation)
                // A (re)loaded page holds no old tokens: release both registries and the
                // watcher before its scripts run, so a reload cannot leak capabilities.
                .on_page_load(move |_window, payload| {
                    if payload.event() == PageLoadEvent::Started {
                        page_handle.state::<DesktopState>().clear_documents();
                    }
                })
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
    use crate::file_policy::read_batch;
    use crate::registry::{capture_revision, Binding};

    #[test]
    fn a_page_reload_clears_bindings_bumps_the_epoch_and_rejects_old_work() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.md");
        std::fs::write(&path, b"hello").unwrap();
        let doc = read_batch([path.clone()], capture_revision)
            .documents
            .pop()
            .unwrap();
        let binding = Binding {
            path: doc.path,
            identity: doc.identity,
            digest: doc.digest,
            len: doc.bytes,
            encoding: doc.encoding,
            eol: doc.eol,
            eol_state: doc.eol_state,
            generation: 0,
        };
        let state = DesktopState::default();
        let before = state.epoch();
        let token = state.registry.lock().unwrap().register(binding).unwrap();
        let mut cleared_pdfs = false;
        state.clear_documents_with(|| cleared_pdfs = true);
        assert!(cleared_pdfs, "the page clear releases the PDF registry too");
        assert_eq!(state.epoch(), before + 1);
        assert!(state.registry.lock().unwrap().get(&token).is_none());
        assert!(
            !state.follow_if_current(&token, &path, before),
            "work from the old page cannot follow a file"
        );
        assert!(state.follow_if_current(&token, &path, state.epoch()));
    }

    #[test]
    fn startup_background_uses_light_only_for_value_one() {
        assert_eq!(theme_background(Some(1)), STARTUP_LIGHT);
        for value in [Some(0), Some(2), Some(u32::MAX), None] {
            assert_eq!(theme_background(value), STARTUP_DARK);
        }
    }
}
