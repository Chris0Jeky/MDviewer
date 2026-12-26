//! Library IPC (companion push S4, native half). The panel lists entries by
//! opaque id, opens through `library_open(id)`, and pins folders only through the
//! native folder picker. Display paths go to the webview; paths never come back.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

use serde::Serialize;
use tauri::{AppHandle, Manager, State};

use crate::commands::open::OpenBatch;
use crate::library::{self, Ids, Store};
use crate::registry::{capture_revision, Token};
use crate::DesktopState;

/// Loaded on first use, so reading a file never touches the library store.
pub(crate) struct Library {
    file: Option<PathBuf>,
    /// False when the store could not be read safely this session.
    writable: bool,
    /// Whether the recovery flags are the user's own, not defaults for an unreadable store.
    flags_known: bool,
    /// Recovery was turned on or off here and that did not reach the file: newer than what it says.
    flags_unsaved: bool,
    store: Store,
    ids: Ids,
}

impl Library {
    fn load(file: Option<PathBuf>) -> Self {
        let (mut store, writable) = file.as_deref().map(library::load).unwrap_or_default();
        store.unrestored = store.session.clone();
        Self {
            file,
            writable,
            flags_known: writable,
            flags_unsaved: false,
            store,
            ids: Ids::default(),
        }
    }
    pub(crate) fn project_paths(&self) -> Vec<PathBuf> {
        self.store.projects.iter().map(|p| p.path.clone()).collect()
    }
    pub(crate) fn opened(&self) -> std::collections::HashMap<String, u64> {
        self.store.opened_map()
    }
    pub(crate) fn path_of(&self, id: &str) -> Option<PathBuf> {
        self.ids.path(id).map(Path::to_path_buf)
    }
    /// The path of an id the reader can still reach: a library entry, or a file inside a pinned
    /// project, where it really is now. Ids live as long as the app, so the files of an unpinned
    /// folder that a panel listed would otherwise stay openable.
    pub(crate) fn reachable(&self, id: &str) -> Option<PathBuf> {
        let path = self.ids.path(id)?;
        let store = &self.store;
        let key = library::seen_key(path);
        let entry = [&store.recent, &store.pinned_files, &store.projects]
            .into_iter()
            .flatten()
            .any(|entry| library::seen_key(&entry.path) == key);
        // A folder of a project replaced by a link or junction since it was listed must not
        // lead outside: compare where the path really is.
        let inside = || {
            let real = std::fs::canonicalize(path).ok()?;
            let inside = store.projects.iter().any(|project| {
                Path::new(&key).starts_with(library::seen_key(&project.path))
                    && std::fs::canonicalize(&project.path).is_ok_and(|root| real.starts_with(root))
            });
            inside.then_some(())
        };
        (entry || inside().is_some()).then(|| path.to_path_buf())
    }
    /// Store the library. The recovery flags are taken from the file first: another Windows session
    /// of this account may have turned recovery off since this one started, and an unrelated change
    /// here must not turn it on again. So a file that cannot be read now is not written over.
    fn persist(&mut self) -> bool {
        self.writable && self.adopt_flags() && self.write()
    }

    /// Write everything as this session holds it.
    fn write(&mut self) -> bool {
        // A failed write keeps the in-memory library; the next change retries.
        let written = self
            .file
            .as_ref()
            .is_some_and(|file| library::save(file, &self.store).is_ok());
        self.flags_unsaved &= !written;
        written
    }

    /// Take the recovery flags as the file holds them. A Turn on or off here that is still unsaved
    /// stays, and so does an answered notice. `false` when the file could not be read.
    fn adopt_flags(&mut self) -> bool {
        let Some(file) = &self.file else {
            return true;
        };
        let Ok(stored) = library::stored_recovery_flags(file) else {
            return false;
        };
        if let Some((off, notice_seen, deleting)) = stored {
            self.store.recovery_notice_seen |= notice_seen;
            if !self.flags_unsaved {
                self.store.recovery_off = off;
                self.store.recovery_deleting = deleting;
            }
        }
        true
    }

    /// The recovery flags, read from the file each time: an old "deletion in progress" would delete
    /// copies made since the other session finished it.
    fn recovery_flags(&mut self) -> (bool, bool, bool) {
        self.adopt_flags();
        self.store.recovery_flags()
    }

    /// The recovery notice was answered; whether recovery is on stays as the file says.
    fn answer_notice(&mut self) -> bool {
        let known = self.learn_flags() && self.adopt_flags();
        self.store.recovery_notice_seen = true;
        known && self.write_flags()
    }

    /// Set and store the recovery flags. A Turn on or off wins over the file until it is in it; a
    /// finished deletion does not, or it could undo what another session chose since.
    fn set_flags(&mut self, flags: (bool, bool, bool)) -> bool {
        self.flags_known = true; // The user's own choice now, whatever the file could not say.
        self.flags_unsaved |= flags.0 != self.store.recovery_off;
        self.store.set_recovery_flags(flags);
        self.write_flags()
    }

    /// Write the recovery flags. A library that could not be read at the start is not written over:
    /// its file, once readable, keeps everything else as it is. Otherwise a finished deletion would
    /// still be marked as unfinished, and the next start would delete newer copies.
    fn write_flags(&mut self) -> bool {
        if self.writable {
            return self.write();
        }
        let Some(file) = &self.file else {
            return false;
        };
        let (mut found, readable) = library::load(file);
        found.set_recovery_flags(self.store.recovery_flags());
        let written = readable && library::save(file, &found).is_ok();
        self.flags_unsaved &= !written;
        written
    }

    /// Apply a change the user asked for. `Err` when it holds only for this run: a read-only
    /// session (the store was unreadable) or a failed write. The change itself stays in memory.
    fn change(
        &mut self,
        at: u64,
        act: impl FnOnce(&mut Store, u64) -> bool,
    ) -> Result<bool, String> {
        let changed = act(&mut self.store, at);
        if changed && !self.persist() {
            return Err(NOT_SAVED.into());
        }
        Ok(changed)
    }

    /// Record opened files as recent (and, from the library, as seen) unless a Clear came after
    /// the open started: Clear must not be undone by a read that was already in flight.
    fn record_opens(&mut self, started: u64, paths: &[PathBuf], at: u64, seen: bool) -> bool {
        if clears() != started {
            return false;
        }
        for path in paths {
            self.store.opened(path, at);
            if seen {
                self.store.mark_seen(path, at);
            }
        }
        let _ = self.persist();
        true
    }

    /// Whether the recovery flags are known, after asking the file again when it could not be read.
    fn learn_flags(&mut self) -> bool {
        if !self.flags_known {
            let (found, readable) = self.file.as_deref().map(library::load).unwrap_or_default();
            if readable {
                self.store.set_recovery_flags(found.recovery_flags());
                self.flags_known = true;
            }
        }
        self.flags_known
    }

    /// Forget everything. Clearing is an explicit request: it writes even after an unreadable load,
    /// once the recovery flags in the file could be read. A made-up "on" would forget a Turn off
    /// whose deletion was cut short.
    fn clear(&mut self) -> Result<(), String> {
        CLEARS.fetch_add(1, Ordering::AcqRel);
        self.store.clear();
        self.ids.clear();
        if !self.learn_flags() {
            return Err(NOT_CLEARED.into());
        }
        self.writable = true;
        if let Some(file) = &self.file {
            library::remove_leftovers(file);
        }
        if self.persist() {
            Ok(())
        } else {
            Err(NOT_CLEARED.into())
        }
    }
}

const NOT_CLEARED: &str =
    "The library file could not be cleared. Check access to the app's data folder.";
const NOT_SAVED: &str =
    "The library file could not be saved, so this change lasts only until MDviewer closes.";

/// Bumped by every Clear. An open remembers the value it started under (see `record_opens`).
static CLEARS: AtomicU64 = AtomicU64::new(0);
fn clears() -> u64 {
    CLEARS.load(Ordering::Acquire)
}

pub(crate) fn with_library<T>(app: &AppHandle, act: impl FnOnce(&mut Library) -> T) -> T {
    let state = app.state::<DesktopState>();
    let mut slot = state
        .library
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let library = slot.get_or_insert_with(|| {
        Library::load(
            app.path()
                .app_local_data_dir()
                .ok()
                .map(|dir| dir.join("library.json")),
        )
    });
    act(library)
}

/// The opaque ids of files another panel lists, so they open like a library entry.
pub(crate) fn listed<'a>(app: &AppHandle, paths: impl Iterator<Item = &'a Path>) -> Vec<String> {
    with_library(app, |library| {
        paths.map(|path| library.ids.id(path)).collect()
    })
}

/// Record successful opens and saves as recent files. Runs off the open path:
/// the first paint never waits for the library to load or write.
pub(crate) fn remember(app: &AppHandle, paths: impl IntoIterator<Item = PathBuf>, epoch: u64) {
    let paths: Vec<PathBuf> = paths.into_iter().collect();
    if paths.is_empty() {
        return;
    }
    let app = app.clone();
    let at = library::now_ms();
    let started = clears();
    tauri::async_runtime::spawn_blocking(move || {
        with_library(&app, |library| {
            // A page (re)load since the open/save was started must not record its paths.
            if app.state::<DesktopState>().epoch() != epoch {
                return;
            }
            library.record_opens(started, &paths, at, false);
        });
    });
}

#[derive(Serialize)]
pub(crate) struct Entry {
    id: String,
    name: String,
    dir: String,
    path: String,
    at: u64,
}

fn entry(ids: &mut Ids, path: &Path, at: u64) -> Entry {
    Entry {
        id: ids.id(path),
        name: path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default(),
        dir: path
            .parent()
            .map(|d| d.to_string_lossy().into_owned())
            .unwrap_or_default(),
        path: path.to_string_lossy().into_owned(),
        at,
    }
}

#[derive(Serialize)]
pub(crate) struct LibraryView {
    recent: Vec<Entry>,
    pinned: Vec<Entry>,
    projects: Vec<Entry>,
}

#[tauri::command]
pub(crate) fn library_list(app: AppHandle) -> LibraryView {
    with_library(&app, |library| {
        let Library { store, ids, .. } = library;
        let list = |ids: &mut Ids, items: &[library::Stamped]| {
            items.iter().map(|e| entry(ids, &e.path, e.at)).collect()
        };
        LibraryView {
            recent: list(ids, &store.recent),
            pinned: list(ids, &store.pinned_files),
            projects: list(ids, &store.projects),
        }
    })
}

#[derive(Serialize)]
pub(crate) struct ProjectFile {
    id: String,
    name: String,
    relative: String,
    path: String,
    modified: u64,
    agent: bool,
    /// Changed since this file was last opened from the library or marked seen.
    unseen: bool,
}

#[derive(Serialize)]
pub(crate) struct ProjectScan {
    files: Vec<ProjectFile>,
    truncated: bool,
}

#[tauri::command]
pub(crate) async fn library_scan(app: AppHandle, id: String) -> Result<ProjectScan, String> {
    let root = with_library(&app, |library| {
        let path = library.ids.path(&id)?.to_path_buf();
        library
            .store
            .projects
            .iter()
            .any(|p| {
                p.path.to_string_lossy().to_lowercase() == path.to_string_lossy().to_lowercase()
            })
            .then_some(path)
    })
    .ok_or("This project is no longer in the library.")?;
    let scan = tauri::async_runtime::spawn_blocking(move || library::scan(&root))
        .await
        .map_err(|_| "The project folder could not be listed.".to_string())?;
    Ok(with_library(&app, |library| {
        // One case-folded map per scan, not a linear search per file under the lock.
        let seen = library.store.seen_map();
        ProjectScan {
            truncated: scan.truncated,
            files: scan
                .files
                .into_iter()
                .map(|file| ProjectFile {
                    unseen: seen
                        .get(&library::seen_key(&file.path))
                        .is_none_or(|seen| file.modified > *seen),
                    id: library.ids.id(&file.path),
                    name: file
                        .path
                        .file_name()
                        .map(|n| n.to_string_lossy().into_owned())
                        .unwrap_or_default(),
                    path: file.path.to_string_lossy().into_owned(),
                    relative: file.relative,
                    modified: file.modified,
                    agent: file.agent,
                })
                .collect(),
        }
    }))
}

/// Open a library entry (recent, pinned or scanned) like a picked file.
#[tauri::command]
pub(crate) async fn library_open(
    app: AppHandle,
    state: State<'_, DesktopState>,
    id: String,
) -> Result<OpenBatch, String> {
    let epoch = state.epoch();
    let started = clears();
    let path = with_library(&app, |library| library.reachable(&id))
        .ok_or("This library entry is no longer available.")?;
    let mut reservation = crate::commands::pdf::reserve(crate::file_policy::count_pdf_paths(
        std::slice::from_ref(&path),
    ));
    let pdf_slots = reservation.slots();
    let slot = crate::commands::pdf::acquire_read_slot().await;
    let read = path.clone();
    let batch = tauri::async_runtime::spawn_blocking(move || {
        let _slot = slot;
        crate::file_policy::read_batch_with_pdf_limit([read], capture_revision, pdf_slots)
    })
    .await
    .map_err(|_| "The file could not be read. Try opening it again.".to_string())?;
    let opened = !batch.documents.is_empty();
    let batch = OpenBatch::for_page(batch, &state, epoch, Some(&mut reservation));
    if opened {
        let at = library::now_ms();
        with_library(&app, |library| {
            if state.epoch() == epoch {
                library.record_opens(started, std::slice::from_ref(&path), at, true);
            }
        });
    }
    Ok(batch)
}

#[derive(Serialize)]
pub(crate) struct TemplateText {
    name: String,
    text: String,
}

/// The id's path and the pinned projects, read without touching the store.
fn template_target(library: &Library, id: &str) -> Option<(PathBuf, Vec<library::Stamped>)> {
    Some((
        library.ids.path(id)?.to_path_buf(),
        library.store.projects.clone(),
    ))
}

/// Read a pinned project's template to fill a new note (A4). Read-only: the id (as `library_scan`
/// hands out) must name a Markdown file directly inside a pinned project's `templates/` folder;
/// nothing is bound, watched, recorded as recent or seen, or written to `library.json`.
#[tauri::command]
pub(crate) async fn library_read_template(
    app: AppHandle,
    id: String,
) -> Result<TemplateText, String> {
    let (path, projects) = with_library(&app, |library| template_target(library, &id))
        .ok_or("This template is no longer available.")?;
    tauri::async_runtime::spawn_blocking(move || library::read_template(&projects, &path))
        .await
        .map_err(|_| "The template could not be read.".to_string())?
        .map(|(name, text)| TemplateText { name, text })
}

fn mutate(app: &AppHandle, act: impl FnOnce(&mut Store, u64) -> bool) -> Result<bool, String> {
    let at = library::now_ms();
    with_library(app, |library| library.change(at, act))
}

/// Pin an open document by its capability token, or a listed entry by id.
#[tauri::command]
pub(crate) fn library_pin(
    app: AppHandle,
    state: State<'_, DesktopState>,
    token: Option<String>,
    id: Option<String>,
) -> Result<bool, String> {
    let path = match (token.as_deref().and_then(Token::parse), id) {
        (Some(token), _) => state
            .registry
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(&token)
            .map(|binding| binding.path.clone()),
        (None, Some(id)) => with_library(&app, |l| l.reachable(&id)),
        (None, None) => None,
    };
    match path {
        Some(path) => mutate(&app, |store, at| store.pin_file(&path, at)),
        None => Ok(false),
    }
}

#[tauri::command(async)]
pub(crate) fn library_unpin(app: AppHandle, id: String) -> Result<(), String> {
    let Some(path) = with_library(&app, |l| l.path_of(&id)) else {
        return Ok(());
    };
    unpin_then(
        |act| mutate(&app, |store, _| act(store)),
        &path,
        || crate::commands::search::projects_changed(&app),
    )
    .map(|_| ())
}

/// Unpin `path` through `mutate`, then tell the document index only if a project went: a pinned
/// file is not one of its folders, so the indexer is left alone (#414).
fn unpin_then<T>(
    mutate: impl FnOnce(&mut dyn FnMut(&mut Store) -> bool) -> T,
    path: &Path,
    folders_changed: impl FnOnce(),
) -> T {
    let mut project = false;
    let unpinned = mutate(&mut |store| {
        project = store.unpin(path);
        true
    });
    if project {
        folders_changed();
    }
    unpinned
}

#[tauri::command]
pub(crate) fn library_forget(app: AppHandle, id: String) -> Result<(), String> {
    match with_library(&app, |l| l.ids.path(&id).map(Path::to_path_buf)) {
        Some(path) => mutate(&app, |store, _| {
            store.forget(&path);
            true
        })
        .map(|_| ()),
        None => Ok(()),
    }
}

#[tauri::command]
pub(crate) fn library_mark_seen(app: AppHandle, id: String) {
    if let Some(path) = with_library(&app, |l| l.ids.path(&id).map(Path::to_path_buf)) {
        // Bookkeeping, not a claim to the user: a failed write only means "unseen" returns.
        let _ = mutate(&app, |store, at| {
            store.mark_seen(&path, at);
            true
        });
    }
}

/// Why a picked folder cannot be pinned, apart from the pin cap.
fn folder_refusal(folder: &Path) -> Option<&'static str> {
    (!crate::file_policy::is_local_file_path(folder))
        .then_some("Network folders cannot be pinned. Choose a folder on a local drive.")
}

/// Mark every listed entry seen and persist once (`library_mark_seen` writes per call).
/// Unknown ids are skipped; at most `MAX_SEEN` are read.
#[tauri::command]
pub(crate) fn library_mark_seen_many(app: AppHandle, ids: Vec<String>) {
    let paths: Vec<PathBuf> = with_library(&app, |l| {
        ids.iter()
            .take(library::MAX_SEEN)
            .filter_map(|id| l.ids.path(id).map(Path::to_path_buf))
            .collect()
    });
    if !paths.is_empty() {
        // A failed write is ignored, as for `library_mark_seen`: seen marks are a convenience.
        let _ = mutate(&app, |store, at| {
            store.mark_seen_many(&paths, at);
            true
        });
    }
}

/// Pin a project folder chosen in the native folder picker.
#[tauri::command]
pub(crate) async fn library_add_project(
    app: AppHandle,
    state: State<'_, DesktopState>,
) -> Result<Option<String>, String> {
    if state
        .picker_open
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return Err("A file picker is already open.".into());
    }
    let dialog_app = app.clone();
    let chosen = tauri::async_runtime::spawn_blocking(move || {
        let mut picker = rfd::FileDialog::new().set_title("Pin a project folder");
        if let Some(window) = dialog_app.get_webview_window("main") {
            picker = picker.set_parent(&window);
        }
        picker.pick_folder()
    })
    .await;
    state.picker_open.store(false, Ordering::Release);
    let Some(folder) = chosen.map_err(|_| "The folder picker could not complete.".to_string())?
    else {
        return Ok(None);
    };
    if let Some(refusal) = folder_refusal(&folder) {
        return Err(refusal.into());
    }
    if !mutate(&app, |store, at| store.pin_project(&folder, at))? {
        return Err("Unpin a project first: at most 64 can be pinned.".into());
    }
    crate::commands::search::projects_changed(&app);
    Ok(Some(with_library(&app, |l| l.ids.id(&folder))))
}

/// "Clear library": forget every recent file, pin, project and seen stamp, and the document index.
#[tauri::command(async)]
pub(crate) fn library_clear(app: AppHandle) -> Result<(), String> {
    let cleared = with_library(&app, Library::clear);
    crate::commands::search::discard(&app).and(cleared)
}

pub(crate) type LibrarySlot = Mutex<Option<Library>>;

/// Remember which bound files are open (paths only), so the next launch can
/// reopen them. The webview sends tokens; paths come from the registry.
#[tauri::command]
pub(crate) async fn session_record(
    app: AppHandle,
    state: State<'_, DesktopState>,
    tokens: Vec<String>,
    active: Option<String>,
) -> Result<(), String> {
    let epoch = state.epoch();
    let (paths, shown) = {
        let registry = state
            .registry
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let path = |token: &String| {
            let token = Token::parse(token)?;
            registry.get(&token).map(|binding| binding.path.clone())
        };
        let paths: Vec<PathBuf> = tokens.iter().filter_map(path).collect();
        (paths, active.as_ref().and_then(path))
    };
    if state.epoch() != epoch {
        return Ok(());
    }
    let at = library::now_ms();
    // Awaited, so a record sent while the window closes is on disk before exit.
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<DesktopState>();
        with_library(&app, |library| {
            // With reopen off, no session is kept; a record from a page that has since
            // (re)loaded must not overwrite the new page's session.
            if state.epoch() != epoch || library.store.restore_off {
                return;
            }
            library.store.record_session(&paths, at);
            library.store.record_active(shown, !paths.is_empty());
            let _ = library.persist();
        });
    })
    .await
    .map_err(|_| "The session could not be recorded.".to_string())
}

/// True when the file was deleted from a folder that is still there (not an unplugged drive).
fn is_gone(path: &Path) -> bool {
    matches!(std::fs::metadata(path), Err(error) if error.kind() == std::io::ErrorKind::NotFound)
        && path.parent().is_some_and(Path::is_dir)
}

/// Reopen the last session's files that are not already open (setting on by default).
#[tauri::command]
pub(crate) async fn session_restore(
    app: AppHandle,
    state: State<'_, DesktopState>,
) -> Result<OpenBatch, String> {
    let epoch = state.epoch();
    let (open, free) = {
        let registry = state
            .registry
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let open = registry.paths();
        // Never restore more files than can stay bound to their capability.
        (
            open,
            crate::file_policy::MAX_BATCH_FILES.saturating_sub(registry.len()),
        )
    };
    let (restore, shown) = {
        let app = app.clone();
        tauri::async_runtime::spawn_blocking(move || {
            with_library(&app, |library| {
                let mut restore = library.store.session_to_restore(&open);
                restore.truncate(free);
                (restore, library.store.session_active.clone())
            })
        })
        .await
        .map_err(|_| "The last session could not be read.".to_string())?
    };
    let attempted = restore.clone();
    let mut reservation =
        crate::commands::pdf::reserve(crate::file_policy::count_pdf_paths(&attempted));
    let pdf_slots = reservation.slots();
    let slot = crate::commands::pdf::acquire_read_slot().await;
    let batch = tauri::async_runtime::spawn_blocking(move || {
        let _slot = slot;
        crate::file_policy::read_batch_with_pdf_limit(restore, capture_revision, pdf_slots)
    })
    .await
    .map_err(|_| "The last session could not be reopened.".to_string())?;
    let reopened: Vec<PathBuf> = batch.documents.iter().map(|doc| doc.path.clone()).collect();
    with_library(&app, |library| {
        if state.epoch() == epoch {
            library.store.settle_restore(&attempted, &reopened, is_gone);
        }
    });
    Ok(OpenBatch::for_page(batch, &state, epoch, Some(&mut reservation)).showing(shown.as_deref()))
}

#[derive(Serialize)]
pub(crate) struct SessionSetting {
    restore: bool,
    /// False when the preference could not be written (it then lasts this run only).
    persisted: bool,
}

/// Read or change "Reopen last session on launch".
#[tauri::command]
pub(crate) fn session_setting(app: AppHandle, restore: Option<bool>) -> SessionSetting {
    with_library(&app, |library| {
        let mut persisted = true;
        if let Some(restore) = restore {
            library.store.restore_off = !restore;
            if !restore {
                library.store.session.clear();
                library.store.session_active = None;
                library.store.unrestored.clear();
            }
            persisted = library.persist();
        }
        SessionSetting {
            restore: !library.store.restore_off,
            persisted,
        }
    })
}

/// Whether `library.json` could be read, so the crash-recovery flags are the user's and not defaults.
pub(crate) fn recovery_flags_known(app: &AppHandle) -> bool {
    with_library(app, Library::learn_flags)
}

/// The crash-recovery flags (#197): off, notice answered, deletion in progress.
pub(crate) fn recovery_flags(app: &AppHandle) -> (bool, bool, bool) {
    with_library(app, Library::recovery_flags)
}

/// Record that the recovery notice was answered, leaving the other flags as they are.
pub(crate) fn set_recovery_notice_seen(app: &AppHandle) -> bool {
    with_library(app, Library::answer_notice)
}

/// Store the crash-recovery flags; `false` when `library.json` could not be written.
pub(crate) fn set_recovery_flags(
    app: &AppHandle,
    off: bool,
    notice_seen: bool,
    deleting: bool,
) -> bool {
    with_library(app, |library| {
        library.set_flags((off, notice_seen, deleting))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_unpinning_a_project_tells_the_document_index() {
        let dir = tempfile::tempdir().unwrap();
        let (file, project) = (dir.path().join("note.md"), dir.path().join("work"));
        let mut store = Store::default();
        store.pin_file(&file, 1);
        store.pin_project(&project, 1);
        let mut told = 0;
        let mut unpin =
            |path: &Path, told: &mut i32| unpin_then(|act| act(&mut store), path, || *told += 1);
        assert!(unpin(&file, &mut told));
        assert_eq!(told, 0, "a pinned file is not a folder of the index");
        assert!(unpin(&project, &mut told));
        assert_eq!(told, 1, "the index walks its folders again");
    }

    #[test]
    fn reading_a_template_leaves_the_library_untouched() {
        let dir = tempfile::tempdir().unwrap();
        let project = dir.path().join("project");
        fs_write(&project.join("templates").join("t.md"), "# T\n");
        let file = dir.path().join("library.json");
        let mut store = Store::default();
        store.pin_project(&project, 1);
        library::save(&file, &store).unwrap();
        let before = std::fs::read(&file).unwrap();
        let mut library = Library::load(Some(file.clone()));
        let id = library.ids.id(&project.join("templates").join("t.md"));
        let (path, projects) = template_target(&library, &id).unwrap();
        let (name, text) = library::read_template(&projects, &path).unwrap();
        assert_eq!((name.as_str(), text.as_str()), ("t.md", "# T\n"));
        assert_eq!(
            std::fs::read(&file).unwrap(),
            before,
            "library.json is byte-identical"
        );
        assert!(library.store.recent.is_empty() && library.store.seen.is_empty());
        assert_eq!(template_target(&library, "l999"), None);
    }

    #[test]
    fn clearing_an_unreadable_library_does_not_make_up_the_recovery_flags() {
        let dir = tempfile::tempdir().unwrap();
        // A folder in its place cannot be read, nor replaced by the cleared library.
        let file = dir.path().join("library.json");
        std::fs::create_dir(&file).unwrap();
        let mut library = Library::load(Some(file.clone()));
        assert!(!library.flags_known);
        assert!(library.clear().is_err());
        assert!(!library.flags_known);
        // Readable again, it says that a Turn off was cut short: Clear keeps that.
        std::fs::remove_dir(&file).unwrap();
        let left = Store {
            recovery_off: true,
            recovery_deleting: true,
            ..Store::default()
        };
        library::save(&file, &left).unwrap();
        // Retry asks the file again.
        assert!(library.learn_flags() && library.store.recovery_off);
        // The finished deletion is stored in it, and the rest of the file stays as it was.
        let mut pinned = left.clone();
        pinned.pin_file(&dir.path().join("a.md"), 1);
        library::save(&file, &pinned).unwrap();
        library.store.recovery_deleting = false;
        assert!(!library.writable && library.write_flags());
        let (stored, _) = library::load(&file);
        assert!(stored.recovery_off && !stored.recovery_deleting);
        assert_eq!(stored.pinned_files.len(), 1);
        library::save(&file, &left).unwrap();
        library.flags_known = false;
        library.clear().unwrap();
        let (kept, _) = library::load(&file);
        assert!(kept.recovery_off && kept.recovery_deleting);
        assert!(Library::load(Some(dir.path().join("none.json"))).flags_known);
    }

    /// Two Windows sessions of one account share `library.json`, each with its own copy in memory.
    #[test]
    fn a_turn_off_in_another_session_survives_this_sessions_next_write() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("library.json");
        library::save(&file, &Store::default()).unwrap();
        let mut here = Library::load(Some(file.clone()));
        let mut there = Library::load(Some(file.clone()));
        assert!(there.set_flags((true, false, true)));

        let note = dir.path().join("a.md");
        assert_eq!(
            here.change(1, |store, at| store.pin_file(&note, at)),
            Ok(true)
        );
        let (stored, _) = library::load(&file);
        assert!(stored.recovery_off && stored.recovery_deleting);
        assert_eq!(
            stored.pinned_files.len(),
            1,
            "and the change itself is stored"
        );
        // The other session finishes the deletion, and later turns recovery on again: nothing here may
        // still take the deletion for unfinished, or it would delete the new copies.
        assert_eq!(here.recovery_flags(), (true, false, true));
        assert!(there.set_flags((true, false, false)));
        assert_eq!(here.recovery_flags(), (true, false, false));
        assert!(there.set_flags((false, false, false)));
        assert_eq!(here.recovery_flags(), (false, false, false));

        // Nor does answering the notice in a session that still holds the older flags.
        assert!(there.set_flags((true, false, false)));
        assert!(!here.store.recovery_off && here.answer_notice());
        let (stored, _) = library::load(&file);
        assert!(stored.recovery_off && stored.recovery_notice_seen);
    }

    #[test]
    fn a_turn_off_here_that_could_not_be_saved_is_not_undone_by_the_older_file() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("library.json");
        library::save(&file, &Store::default()).unwrap();
        let mut library = Library::load(Some(file.clone()));
        // A folder in its place cannot be replaced, so this write fails.
        std::fs::remove_file(&file).unwrap();
        std::fs::create_dir(&file).unwrap();
        assert!(!library.set_flags((true, false, false)));
        // The file is back as it was: recovery on. The user's Turn off is newer.
        std::fs::remove_dir(&file).unwrap();
        library::save(&file, &Store::default()).unwrap();
        let note = dir.path().join("a.md");
        assert_eq!(
            library.change(1, |store, at| store.pin_file(&note, at)),
            Ok(true)
        );
        assert!(library::load(&file).0.recovery_off);
        assert!(
            !library.flags_unsaved,
            "saved now, so the file counts again"
        );
    }

    #[test]
    fn an_answered_notice_that_could_not_be_saved_does_not_undo_a_turn_off_elsewhere() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("library.json");
        library::save(&file, &Store::default()).unwrap();
        let mut here = Library::load(Some(file.clone()));
        // Neither read nor written: nothing is made up, and the library is not claimed as saved.
        std::fs::remove_file(&file).unwrap();
        std::fs::create_dir(&file).unwrap();
        assert!(!here.answer_notice());
        assert!(!here.persist());
        std::fs::remove_dir(&file).unwrap();
        let off = Store {
            recovery_off: true,
            ..Store::default()
        };
        library::save(&file, &off).unwrap();
        assert_eq!(here.recovery_flags(), (true, true, false));
        assert!(here.persist());
        assert_eq!(library::load(&file).0.recovery_flags(), (true, true, false));
    }

    #[test]
    fn a_finished_deletion_that_could_not_be_saved_does_not_undo_a_turn_on_elsewhere() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("library.json");
        let mut store = Store::default();
        store.set_recovery_flags((true, false, true));
        library::save(&file, &store).unwrap();
        let mut here = Library::load(Some(file.clone()));
        std::fs::remove_file(&file).unwrap();
        std::fs::create_dir(&file).unwrap();
        // As `settle` does: deleted, not stored, so marked as unfinished again.
        assert!(!here.set_flags((true, false, false)));
        assert!(!here.set_flags((true, false, true)));
        std::fs::remove_dir(&file).unwrap();
        store.set_recovery_flags((false, false, false));
        library::save(&file, &store).unwrap();
        assert_eq!(here.recovery_flags(), (false, false, false));
    }

    /// A link to itself cannot be read, but a save replaces it.
    #[cfg(unix)]
    #[test]
    fn a_file_that_cannot_be_read_now_is_not_written_over() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("library.json");
        let mut here = Library::load(Some(file.clone()));
        std::os::unix::fs::symlink(&file, &file).unwrap();
        assert!(!here.persist());
        assert!(!here.answer_notice());
        assert!(file.is_symlink(), "nothing was written");
        assert!(here.set_flags((true, false, false)), "a Turn off still is");
    }

    #[test]
    fn a_library_read_only_since_the_start_follows_the_file_once_its_flags_are_saved() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("library.json");
        std::fs::create_dir(&file).unwrap();
        let mut here = Library::load(Some(file.clone()));
        assert!(!here.writable);
        assert!(!here.set_flags((true, true, false)));
        std::fs::remove_dir(&file).unwrap();
        library::save(&file, &Store::default()).unwrap();
        assert!(
            here.set_flags((true, true, false)),
            "saved, so the file counts again"
        );
        let mut on = Store::default();
        on.set_recovery_flags((false, true, false));
        library::save(&file, &on).unwrap();
        assert_eq!(here.recovery_flags(), (false, true, false));
    }

    #[test]
    fn a_change_that_cannot_be_written_is_reported_not_claimed() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("library.json");
        let pin = |store: &mut Store, at| store.pin_file(&dir.path().join("a.md"), at);
        // Read-only session: the store existed but could not be read.
        let mut library = Library::load(Some(file.clone()));
        library.writable = false;
        assert_eq!(library.change(1, pin), Err(NOT_SAVED.to_string()));
        assert_eq!(
            library.store.pinned_files.len(),
            1,
            "it still holds for this run"
        );
        assert!(!file.exists(), "nothing was written");
        // A change that did nothing (the cap) is not a write failure.
        library.store.pinned_files.clear();
        assert_eq!(library.change(2, |_, _| false), Ok(false));
        // A writable session reports success only once the file is on disk.
        let mut library = Library::load(Some(file.clone()));
        assert_eq!(library.change(3, pin), Ok(true));
        assert!(file.exists());
    }

    /// Issue #414: Clear library forgets the read marks and pinned folders, makes the listed ids
    /// unopenable, and deletes the document index with its indexer (`library_clear` does both).
    #[test]
    fn clear_library_forgets_the_documents_panel_too() {
        let dir = tempfile::tempdir().unwrap();
        let docs = dir.path().join("docs");
        let note = docs.join("a.md");
        fs_write(&note, "# A");
        let index = dir.path().join("index.db");
        drop(crate::search::open(&index).unwrap());
        let mut library = Library::load(Some(dir.path().join("library.json")));
        assert!(library.store.pin_project(&docs, 1));
        library.store.mark_seen(&note, 2);
        let id = library.ids.id(&note);
        assert_eq!(library.reachable(&id), Some(note.clone()));
        let slot = crate::commands::search::SearchSlot::default();
        let roots = library.project_paths();
        let opened = std::collections::HashMap::new;
        crate::commands::search::start(&slot, index.clone(), move || roots.clone(), opened);
        library.clear().unwrap();
        crate::commands::search::stop_and_delete(&slot, &index).unwrap();
        assert!(library.opened().is_empty() && library.project_paths().is_empty());
        assert_eq!(library.reachable(&id), None);
        let left: Vec<_> = std::fs::read_dir(dir.path())
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .filter(|name| name.to_string_lossy().starts_with("index.db"))
            .collect();
        assert!(left.is_empty(), "index files left: {left:?}");
    }

    #[test]
    fn clear_wins_over_an_open_that_started_before_it() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("library.json");
        let notes = dir.path().join("notes.md");
        let mut library = Library::load(Some(file));
        // One test, so no parallel test moves the shared Clear counter in between.
        let started = clears();
        assert!(library.record_opens(started, std::slice::from_ref(&notes), 1, true));
        assert_eq!(library.store.recent.len(), 1);
        let in_flight = clears();
        library.clear().unwrap();
        assert!(
            !library.record_opens(in_flight, std::slice::from_ref(&notes), 2, true),
            "an open read before Clear is not written back after it"
        );
        assert!(library.store.recent.is_empty() && library.store.seen.is_empty());
        assert!(library.record_opens(clears(), std::slice::from_ref(&notes), 3, false));
        assert_eq!(
            library.store.recent.len(),
            1,
            "opens after Clear are remembered"
        );
    }

    #[test]
    fn a_network_folder_is_refused_in_its_own_words() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(folder_refusal(dir.path()), None);
        let unc = Path::new(r"\\server\share\project");
        assert!(folder_refusal(unc).is_some_and(|text| text.contains("Network folders")));
    }

    /// Issue #414: an id handed out for a file of a pinned folder stops opening once the folder
    /// is unpinned; library entries themselves keep theirs.
    #[test]
    fn files_of_an_unpinned_folder_no_longer_open_by_their_ids() {
        let dir = tempfile::tempdir().unwrap();
        let project = dir.path().join("project");
        let (inside, recent) = (project.join("docs").join("a.md"), dir.path().join("b.md"));
        fs_write(&inside, "# A");
        let mut library = Library::load(None);
        assert!(library.store.pin_project(&project, 1));
        library.store.opened(&recent, 1);
        let ids = [&inside, &recent, &project].map(|path| library.ids.id(path));
        assert_eq!(library.reachable(&ids[0]), Some(inside.clone()));
        assert_eq!(library.reachable(&ids[1]), Some(recent.clone()));
        assert_eq!(library.reachable(&ids[2]), Some(project.clone()));
        assert!(library.store.unpin(&project), "a project was unpinned");
        assert_eq!(library.reachable(&ids[0]), None);
        assert_eq!(library.reachable(&ids[1]), Some(recent));
        assert_eq!(library.reachable(&ids[2]), None);
        assert_eq!(library.reachable("l999"), None);
    }

    /// Issue #414: an id checks where its file really is when it is opened. A listed folder
    /// replaced by a link or junction to a folder outside the project does not open.
    #[test]
    fn a_listed_folder_replaced_by_a_link_does_not_open_outside() {
        let dir = tempfile::tempdir().unwrap();
        let project = dir.path().join("project");
        let file = project.join("docs").join("a.md");
        fs_write(&file, "# Inside");
        fs_write(&dir.path().join("outside").join("a.md"), "# Outside");
        let mut library = Library::load(None);
        assert!(library.store.pin_project(&project, 1));
        let id = library.ids.id(&file);
        assert_eq!(library.reachable(&id), Some(file.clone()));
        std::fs::remove_dir_all(project.join("docs")).unwrap();
        let (link, target) = (project.join("docs"), dir.path().join("outside"));
        #[cfg(windows)]
        {
            let made = std::process::Command::new("cmd")
                .args(["/C", "mklink", "/J"])
                .args([&link, &target])
                .output()
                .unwrap();
            assert!(made.status.success());
        }
        #[cfg(not(windows))]
        std::os::unix::fs::symlink(&target, &link).unwrap();
        assert!(file.exists(), "the old path now leads outside");
        assert_eq!(library.reachable(&id), None);
    }

    fn fs_write(path: &Path, text: &str) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }
}
