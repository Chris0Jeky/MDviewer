//! Documents IPC: the list and the search box over every pinned project folder.
//!
//! Nothing here runs at launch. The index exists only after the reader turns it on, and the
//! indexing thread starts when the Documents panel is first shown, or a project is pinned or
//! unpinned, in a run. The webview gets display text and opaque library ids; it never sends a path.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use rusqlite::Connection;
use serde::Serialize;
use tauri::{AppHandle, Manager, State};

use crate::commands::library::{listed, with_library};
use crate::library::{self, now_ms, seen_key};
use crate::search::{self, Control, Hit, Query, Snippet};
use crate::DesktopState;

/// The folders are walked again after this long while the panel is on screen, and when it is
/// shown again: the OS can drop change notices (a busy tree, a renamed folder), and Windows does
/// not always say so.
const RECHECK: Duration = Duration::from_secs(10 * 60);
/// Words of removed or edited documents leave the file once the indexer has had nothing to do for
/// `IDLE`, at most once per `TIDY_GAP`: a merge rewrites the whole word index.
const IDLE: Duration = Duration::from_secs(30);
const TIDY_GAP: Duration = Duration::from_secs(10 * 60);
/// Changes are collected until it has been quiet this long, but never longer than `GATHER`.
const QUIET: Duration = Duration::from_secs(2);
const GATHER: Duration = Duration::from_secs(10);
/// Above this share of CPU in use the indexer gives way: at most as long as it worked, and up to
/// `YIELD` at a time, so it still finishes soon on a PC that is always busy.
const BUSY_PERCENT: u64 = 85;
const YIELD: Duration = Duration::from_millis(1_500);
const MAX_LIST: usize = 2_000;
const MAX_SNIPPETS: usize = 30;
const MAX_QUERY: usize = 500;

const FAILED: &str = "The document list could not be read. Turn it off and on again to rebuild it.";

enum Message {
    Changed(PathBuf),
    Recheck,
    Stop,
}

#[derive(Default)]
struct Progress {
    indexing: AtomicBool,
    done: AtomicUsize,
    total: AtomicUsize,
    /// Bumped whenever the documents changed, so the panel knows when to ask again.
    version: AtomicU64,
    failed: AtomicBool,
    /// The OS dropped change notices: walk the folders when the panel is next shown.
    missed: AtomicBool,
}

struct Worker {
    sender: Sender<Message>,
    stop: Arc<AtomicBool>,
    thread: JoinHandle<()>,
    checked: Arc<Mutex<Option<Instant>>>,
}

/// The indexing thread and the connection that answers questions; both made on first use.
#[derive(Default)]
pub(crate) struct SearchSlot {
    worker: Mutex<Option<Worker>>,
    reader: Mutex<Option<Connection>>,
    progress: Arc<Progress>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn index_file(app: &AppHandle) -> Option<PathBuf> {
    Some(app.path().app_local_data_dir().ok()?.join("index.db"))
}

fn roots(app: &AppHandle) -> Vec<PathBuf> {
    with_library(app, |library| library.project_paths())
}

fn opened(app: &AppHandle) -> HashMap<String, u64> {
    with_library(app, |library| library.opened())
}

/// Start the indexing thread unless it runs. Does nothing while the index is turned off.
pub(crate) fn start(
    slot: &SearchSlot,
    file: PathBuf,
    roots: impl Fn() -> Vec<PathBuf> + Send + 'static,
    opened: impl Fn() -> HashMap<String, u64> + Send + 'static,
) {
    start_on(slot, file, roots, opened, std::thread::Builder::new());
}

/// `start` on a given thread builder; a thread that cannot be made is reported as a failure, so
/// the panel does not say it is indexing for ever (#414).
fn start_on(
    slot: &SearchSlot,
    file: PathBuf,
    roots: impl Fn() -> Vec<PathBuf> + Send + 'static,
    opened: impl Fn() -> HashMap<String, u64> + Send + 'static,
    builder: std::thread::Builder,
) {
    let mut worker = lock(&slot.worker);
    // Looked at under the lock `stop_and_delete` holds: a list turned off a moment ago stays off.
    if worker.as_ref().is_some_and(|w| !w.thread.is_finished()) || !file.is_file() {
        return;
    }
    let (sender, receiver) = mpsc::channel();
    let stop = Arc::new(AtomicBool::new(false));
    let checked = Arc::new(Mutex::new(None));
    let progress = slot.progress.clone();
    progress.failed.store(false, Ordering::Release);
    progress.missed.store(false, Ordering::Release);
    progress.indexing.store(true, Ordering::Release);
    let thread = {
        let (sender, stop, checked) = (sender.clone(), stop.clone(), checked.clone());
        builder.name("document-index".into()).spawn(move || {
            lower_priority();
            let work = Work {
                roots: &roots,
                opened: &opened,
                sender,
                receiver,
                stop: &stop,
                checked: &checked,
                progress: &progress,
                idle: IDLE,
            };
            let result = work.run(&file);
            progress.indexing.store(false, Ordering::Release);
            progress.failed.store(result.is_err(), Ordering::Release);
        })
    };
    match thread {
        Ok(thread) => {
            *worker = Some(Worker {
                sender,
                stop,
                thread,
                checked,
            })
        }
        Err(_) => {
            slot.progress.indexing.store(false, Ordering::Release);
            slot.progress.failed.store(true, Ordering::Release);
        }
    }
}

fn start_for(app: &AppHandle, file: PathBuf) {
    let (folders, reading) = (app.clone(), app.clone());
    start(
        &app.state::<DesktopState>().search,
        file,
        move || roots(&folders),
        move || opened(&reading),
    );
}

/// Blocks until the thread has finished the batch in hand.
pub(crate) fn stop_and_delete(slot: &SearchSlot, file: &Path) -> Result<(), String> {
    let mut running = lock(&slot.worker);
    if let Some(worker) = running.take() {
        worker.stop.store(true, Ordering::Release);
        let _ = worker.sender.send(Message::Stop);
        let _ = worker.thread.join();
    }
    let mut reader = lock(&slot.reader);
    reader.take();
    search::remove(file).map_err(|_| {
        "The document index could not be deleted. Close other copies of MDviewer and try again."
            .to_string()
    })
}

/// Turn the index off and delete it. Also part of "Clear library": it names every document.
pub(crate) fn discard(app: &AppHandle) -> Result<(), String> {
    match index_file(app) {
        Some(file) => stop_and_delete(&app.state::<DesktopState>().search, &file),
        None => Ok(()),
    }
}

/// A project was pinned or unpinned: look at the folders again. An index not used yet in this run
/// is started for it, so an unpinned folder does not stay in the file.
pub(crate) fn projects_changed(app: &AppHandle) {
    let Some(file) = index_file(app) else { return };
    let (folders, reading) = (app.clone(), app.clone());
    folders_changed(
        &app.state::<DesktopState>().search,
        file,
        move || roots(&folders),
        move || opened(&reading),
    );
}

/// `projects_changed` for one slot: a running indexer walks again, an idle one is started.
fn folders_changed(
    slot: &SearchSlot,
    file: PathBuf,
    roots: impl Fn() -> Vec<PathBuf> + Send + 'static,
    opened: impl Fn() -> HashMap<String, u64> + Send + 'static,
) {
    if let Some(worker) = lock(&slot.worker).as_ref() {
        if !worker.thread.is_finished() {
            let _ = worker.sender.send(Message::Recheck);
            return;
        }
    }
    start(slot, file, roots, opened);
}

struct Work<'a> {
    roots: &'a dyn Fn() -> Vec<PathBuf>,
    /// When each path was last opened, so that a text that was read stays read when it moves.
    opened: &'a dyn Fn() -> HashMap<String, u64>,
    sender: Sender<Message>,
    receiver: Receiver<Message>,
    stop: &'a AtomicBool,
    checked: &'a Mutex<Option<Instant>>,
    progress: &'a Arc<Progress>,
    /// How long nothing must happen before the word index is tidied.
    idle: Duration,
}

impl Work<'_> {
    fn run(&self, file: &Path) -> rusqlite::Result<()> {
        let mut db = search::open(file)?;
        loop {
            let roots = (self.roots)();
            // Watch before walking, so a change during the walk is not missed.
            let _watcher = watch(&roots, self.sender.clone(), self.progress.clone());
            self.check(&mut db, &roots)?;
            if !self.follow(&mut db, &roots)? {
                return Ok(());
            }
        }
    }

    fn check(&self, db: &mut Connection, roots: &[PathBuf]) -> rusqlite::Result<()> {
        let progress = self.progress;
        progress.indexing.store(true, Ordering::Release);
        progress.total.store(0, Ordering::Release);
        let busy = Busy::default();
        let changed = search::sync_opened(
            db,
            roots,
            &Control {
                stop: self.stop,
                progress: &|done, total| {
                    progress.done.store(done, Ordering::Release);
                    progress.total.store(total, Ordering::Release);
                    if done > 0 {
                        progress.version.fetch_add(1, Ordering::AcqRel);
                    }
                },
                pause: &|| busy.give_way(self.stop),
            },
            self.opened,
        )?;
        if changed > 0 {
            progress.version.fetch_add(1, Ordering::AcqRel);
        }
        *lock(self.checked) = Some(Instant::now());
        progress.indexing.store(false, Ordering::Release);
        Ok(())
    }

    /// Apply reported changes until the folders must be walked again (`true`) or work ends. Tidy
    /// the word index when idle.
    fn follow(&self, db: &mut Connection, roots: &[PathBuf]) -> rusqlite::Result<bool> {
        let mut tidy_after = Instant::now();
        loop {
            let mut paths = HashSet::new();
            let message = if search::is_tidy(db)? {
                self.receiver.recv().ok()
            } else {
                let wait = self
                    .idle
                    .max(tidy_after.saturating_duration_since(Instant::now()));
                match self.receiver.recv_timeout(wait) {
                    Ok(message) => Some(message),
                    Err(RecvTimeoutError::Disconnected) => None,
                    Err(RecvTimeoutError::Timeout) => {
                        let busy = Busy::default();
                        let control = Control {
                            stop: self.stop,
                            progress: &|_, _| {},
                            pause: &|| busy.give_way(self.stop),
                        };
                        search::tidy(db, &control)?;
                        tidy_after = Instant::now() + TIDY_GAP;
                        continue;
                    }
                }
            };
            match message {
                Some(Message::Changed(path)) => paths.insert(path),
                Some(Message::Recheck) => return Ok(true),
                Some(Message::Stop) | None => return Ok(false),
            };
            let end = Instant::now() + GATHER;
            let mut recheck = false;
            while !recheck && Instant::now() < end {
                match self.receiver.recv_timeout(QUIET) {
                    Ok(Message::Changed(path)) => {
                        paths.insert(path);
                    }
                    Ok(Message::Recheck) => recheck = true,
                    Ok(Message::Stop) | Err(RecvTimeoutError::Disconnected) => return Ok(false),
                    Err(RecvTimeoutError::Timeout) => break,
                }
            }
            let busy = Busy::default();
            let control = Control {
                stop: self.stop,
                progress: &|_, _| {},
                pause: &|| busy.give_way(self.stop),
            };
            if search::touch_opened(db, &paths, roots, &control, self.opened)? > 0 {
                self.progress.version.fetch_add(1, Ordering::AcqRel);
            }
            if recheck {
                return Ok(true);
            }
        }
    }
}

/// Follow Markdown changes below the pinned folders. A folder that cannot be watched is still
/// walked whenever the panel is shown again.
fn watch(
    roots: &[PathBuf],
    sender: Sender<Message>,
    progress: Arc<Progress>,
) -> Option<RecommendedWatcher> {
    let mut watcher = notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
        let event = match event {
            Ok(event) if !event.need_rescan() => event,
            _ => return progress.missed.store(true, Ordering::Release),
        };
        if event.kind.is_access() {
            return;
        }
        for path in event.paths {
            if library::is_markdown(&path) {
                let _ = sender.send(Message::Changed(path));
            }
        }
    })
    .ok()?;
    for root in roots {
        // A folder inside another pinned folder is covered by it.
        if !roots
            .iter()
            .any(|other| other != root && root.starts_with(other))
        {
            let _ = watcher.watch(root, RecursiveMode::Recursive);
        }
    }
    Some(watcher)
}

/// Gives way to other work while the PC is busy, for as long as it worked since it last did and
/// never longer than `YIELD`: on a PC that is always busy the index takes about twice as long,
/// not thirty times (#414).
#[derive(Default)]
pub(crate) struct Busy {
    last: std::cell::Cell<Option<(u64, u64)>>,
    worked_since: std::cell::Cell<Option<Instant>>,
}

impl Busy {
    pub(crate) fn give_way(&self, stop: &AtomicBool) {
        self.wait(stop, &|| self.is_busy());
        self.worked_since.set(Some(Instant::now()));
    }
    fn wait(&self, stop: &AtomicBool, busy: &dyn Fn() -> bool) {
        const STEP: Duration = Duration::from_millis(250);
        let now = Instant::now();
        let worked = self.worked_since.get().map(|since| now - since);
        let until = now + worked.unwrap_or(STEP).min(YIELD);
        while busy() && !stop.load(Ordering::Acquire) {
            let left = until.saturating_duration_since(Instant::now());
            if left.is_zero() {
                break;
            }
            std::thread::sleep(left.min(STEP));
        }
    }
    fn is_busy(&self) -> bool {
        let now = cpu_times();
        let last = self.last.replace(now);
        match (last, now) {
            (Some(last), Some(now)) => busy_share(last, now) >= BUSY_PERCENT,
            _ => false,
        }
    }
}

/// Percent of CPU time in use between two `(idle, total)` readings.
fn busy_share(last: (u64, u64), now: (u64, u64)) -> u64 {
    let total = now.1.saturating_sub(last.1);
    let idle = now.0.saturating_sub(last.0).min(total);
    (total - idle) * 100 / total.max(1)
}

#[cfg(windows)]
fn cpu_times() -> Option<(u64, u64)> {
    use windows_sys::Win32::Foundation::FILETIME;
    use windows_sys::Win32::System::Threading::GetSystemTimes;
    let mut times = [FILETIME::default(); 3];
    let [idle, kernel, user] = &mut times;
    // SAFETY: three valid, writable FILETIME values for the duration of the call.
    if unsafe { GetSystemTimes(idle, kernel, user) } == 0 {
        return None;
    }
    let ticks = |t: FILETIME| u64::from(t.dwHighDateTime) << 32 | u64::from(t.dwLowDateTime);
    // Kernel time includes idle time.
    Some((ticks(times[0]), ticks(times[1]) + ticks(times[2])))
}
#[cfg(not(windows))]
fn cpu_times() -> Option<(u64, u64)> {
    None
}

/// Every other thread, the window's first of all, runs before this one.
fn lower_priority() {
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::Threading::{
            GetCurrentThread, SetThreadPriority, THREAD_PRIORITY_LOWEST,
        };
        // SAFETY: the pseudo handle of the calling thread is always valid.
        unsafe { SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_LOWEST) };
    }
}

#[derive(Serialize)]
pub(crate) struct Status {
    on: bool,
    indexing: bool,
    done: usize,
    total: usize,
    version: u64,
    failed: bool,
}

/// Walk the folders again when the last walk was `RECHECK` ago or the OS said it lost notices.
/// The panel asks for the status every few seconds while it is on screen, and only then.
fn recheck_if_due(slot: &SearchSlot, now: Instant) {
    let worker = lock(&slot.worker);
    let Some(worker) = worker.as_ref() else {
        return;
    };
    let mut checked = lock(&worker.checked);
    let missed = || slot.progress.missed.swap(false, Ordering::AcqRel);
    if checked.is_some_and(|at| now.saturating_duration_since(at) > RECHECK || missed()) {
        *checked = None;
        let _ = worker.sender.send(Message::Recheck);
    }
}

/// What the panel shows around the list. `wake` (the panel was just shown) starts the index for
/// this run. Asked while the panel is on screen, it also walks the folders again when that is due.
#[tauri::command(async)]
pub(crate) fn search_status(app: AppHandle, state: State<'_, DesktopState>, wake: bool) -> Status {
    let file = index_file(&app).filter(|file| file.is_file());
    if let Some(file) = &file {
        if wake {
            start_for(&app, file.clone());
        }
        recheck_if_due(&state.search, Instant::now());
    }
    let progress = &state.search.progress;
    Status {
        on: file.is_some(),
        indexing: progress.indexing.load(Ordering::Acquire),
        done: progress.done.load(Ordering::Acquire),
        total: progress.total.load(Ordering::Acquire),
        version: progress.version.load(Ordering::Acquire),
        failed: progress.failed.load(Ordering::Acquire),
    }
}

/// Create the index (the reader asked for it) or delete it.
#[tauri::command(async)]
pub(crate) fn search_turn(app: AppHandle, on: bool) -> Result<(), String> {
    if !on {
        return discard(&app);
    }
    let file = index_file(&app).ok_or("The app's data folder could not be found.")?;
    let made = {
        // Not while another call is deleting it.
        let state = app.state::<DesktopState>();
        let _turn = lock(&state.search.worker);
        file.parent()
            .is_some_and(|dir| std::fs::create_dir_all(dir).is_ok())
            && search::open(&file).is_ok()
    };
    if !made {
        return Err("The document index could not be created. Check free space and access to the app's data folder.".into());
    }
    start_for(&app, file);
    Ok(())
}

/// Ask the index. A damaged file is reported, never repaired here: the indexer rebuilds it.
fn ask<T>(app: &AppHandle, act: impl Fn(&Connection) -> rusqlite::Result<T>) -> Result<T, String> {
    let slot = &app.state::<DesktopState>().search;
    let mut reader = lock(&slot.reader);
    if reader.is_none() {
        let file = index_file(app)
            .filter(|file| file.is_file())
            .ok_or("The document list is turned off.")?;
        *reader = Some(search::open_reader(&file).map_err(|error| told(&error))?);
    }
    let result = act(reader.as_ref().expect("opened above"));
    result.map_err(|error| {
        if !is_busy(&error) {
            reader.take();
        }
        told(&error)
    })
}

fn is_busy(error: &rusqlite::Error) -> bool {
    error.sqlite_error_code() == Some(rusqlite::ErrorCode::DatabaseBusy)
}

/// What the reader is told. A busy index needs no rebuild, which would forget what was read.
fn told(error: &rusqlite::Error) -> String {
    match is_busy(error) {
        true => "The document list is busy. Try again in a moment.".into(),
        false => FAILED.into(),
    }
}

#[derive(Serialize)]
pub(crate) struct Document {
    id: String,
    name: String,
    title: String,
    /// The pinned folder it belongs to, and its folder inside that.
    project: String,
    folder: String,
    path: String,
    changed: u64,
    /// "new" (never opened), "changed" (since it was last opened) or "".
    mark: &'static str,
}

/// When each document was last looked at, and the time before which everything counts as read.
struct Reading {
    opened: HashMap<String, u64>,
    baseline: u64,
}

impl Reading {
    fn mark(&self, hit: &Hit) -> &'static str {
        match self.opened.get(&seen_key(&hit.path)) {
            _ if hit.changed <= self.baseline => "",
            // Before it was renamed or moved here.
            _ if hit.read => "",
            Some(opened) if hit.since <= *opened => "",
            None if !hit.older_read => "new",
            _ => "changed",
        }
    }
}

/// Which documents the panel asks for; the same words as its filter buttons.
#[derive(Clone, Copy, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Filter {
    Unread,
    Reports,
    All,
}

fn choose(
    db: &Connection,
    text: &str,
    filter: Filter,
    limit: usize,
    opened: &HashMap<String, u64>,
    roots: &[PathBuf],
) -> rusqlite::Result<Vec<(Hit, &'static str)>> {
    let reading = Reading {
        opened: opened.clone(),
        baseline: search::baseline(db)?,
    };
    // An unpinned folder stays in the index until the indexer next runs, which may be in a later
    // run of the app: its files are left out at once, and another copy stands for the document.
    let pins = Some(roots);
    let query = Query::parse(text);
    let hits = if text.trim().is_empty() {
        search::newest(
            db,
            filter == Filter::Reports,
            limit,
            pins,
            |hit| match filter {
                // Newest first: nothing older than the baseline can be unread.
                Filter::Unread if hit.changed <= reading.baseline => None,
                Filter::Unread => Some(!reading.mark(hit).is_empty()),
                _ => Some(true),
            },
        )?
    } else {
        // Every document counts in a search: the filters belong to the list.
        search::find(db, &query, limit, pins)?
    };
    Ok(hits
        .into_iter()
        .map(|hit| {
            let mark = reading.mark(&hit);
            (hit, mark)
        })
        .collect())
}

/// The pinned folder's name and the folder inside it, for the line under a title.
fn placed(path: &Path, roots: &[PathBuf]) -> (String, String) {
    let dir = path.parent().unwrap_or(path);
    let root = roots
        .iter()
        .filter(|root| dir.starts_with(root))
        .max_by_key(|root| root.as_os_str().len());
    let Some(root) = root else {
        return (String::new(), dir.to_string_lossy().into_owned());
    };
    let name = root.file_name().unwrap_or(root.as_os_str());
    let inside = dir.strip_prefix(root).unwrap_or(dir);
    (
        name.to_string_lossy().into_owned(),
        inside.to_string_lossy().into_owned(),
    )
}

/// The newest documents, or the best matches when `text` is not empty.
#[tauri::command(async)]
pub(crate) fn search_documents(
    app: AppHandle,
    text: String,
    filter: Filter,
    limit: usize,
) -> Result<Vec<Document>, String> {
    let text: String = text.chars().take(MAX_QUERY).collect();
    let (opened, roots) = with_library(&app, |library| (library.opened(), library.project_paths()));
    let hits = ask(&app, |db| {
        choose(db, &text, filter, limit.min(MAX_LIST), &opened, &roots)
    })?;
    let ids = listed(&app, hits.iter().map(|(hit, _)| hit.path.as_path()));
    Ok(hits
        .into_iter()
        .zip(ids)
        .map(|((hit, mark), id)| {
            let (project, folder) = placed(&hit.path, &roots);
            Document {
                id,
                name: hit
                    .path
                    .file_name()
                    .map(|name| name.to_string_lossy().into_owned())
                    .unwrap_or_default(),
                title: hit.title,
                project,
                folder,
                path: hit.path.to_string_lossy().into_owned(),
                changed: hit.changed,
                mark,
            }
        })
        .collect())
}

/// The matching line of each listed document, read from the live files. The results are on
/// screen already: a slow disk delays only these lines.
#[tauri::command(async)]
pub(crate) fn search_snippets(
    app: AppHandle,
    ids: Vec<String>,
    text: String,
) -> Vec<Option<Snippet>> {
    let query = Query::parse(&text.chars().take(MAX_QUERY).collect::<String>());
    let (paths, roots): (Vec<Option<PathBuf>>, _) = with_library(&app, |library| {
        let paths = ids.iter().take(MAX_SNIPPETS);
        let paths = paths.map(|id| library.path_of(id)).collect();
        (paths, library.project_paths())
    });
    paths
        .into_iter()
        // Ids outlive an unpinned folder and a file replaced by a link: look again.
        .map(|path| {
            let path = path.filter(|path| search::is_document(path, &roots))?;
            search::snippet(&path, &query)
        })
        .collect()
}

/// "Mark all as read".
#[tauri::command(async)]
pub(crate) fn search_mark_read(app: AppHandle) -> Result<(), String> {
    ask(&app, |db| search::set_baseline(db, now_ms()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hit(path: &str, changed: u64) -> Hit {
        Hit {
            path: path.into(),
            title: String::new(),
            changed,
            since: changed,
            read: false,
            older_read: false,
        }
    }

    #[test]
    fn marks_what_changed_since_it_was_read() {
        let reading = Reading {
            opened: HashMap::from([("c:/a.md".into(), 50), ("c:/old.md".into(), 5)]),
            baseline: 10,
        };
        assert_eq!(reading.mark(&hit("C:/A.md", 60)), "changed");
        assert_eq!(reading.mark(&hit("C:/A.md", 50)), "");
        assert_eq!(reading.mark(&hit("C:/b.md", 11)), "new");
        assert_eq!(reading.mark(&hit("C:/b.md", 10)), "");
        assert_eq!(
            reading.mark(&hit("C:/old.md", 9)),
            "",
            "before the baseline"
        );
    }

    #[test]
    fn names_the_innermost_pinned_folder() {
        let root = if cfg!(windows) { "C:/work" } else { "/work" };
        let roots = [PathBuf::from(root), Path::new(root).join("app")];
        let file = Path::new(root).join("app").join("docs").join("a.md");
        assert_eq!(placed(&file, &roots), ("app".into(), "docs".into()));
        let file = Path::new(root).join("a.md");
        assert_eq!(placed(&file, &roots), ("work".into(), String::new()));
    }

    #[test]
    fn busy_is_a_share_of_all_processor_time() {
        assert_eq!(busy_share((0, 0), (10, 100)), 90);
        assert_eq!(busy_share((5, 100), (105, 200)), 0);
        assert_eq!(busy_share((5, 100), (5, 100)), 0);
        #[cfg(windows)]
        assert!(cpu_times().is_some_and(|(idle, total)| idle <= total && total > 0));
    }

    /// Issue #414: a pause of up to `YIELD` after every few files made a first index of 10,000
    /// files take five minutes instead of ten seconds on a busy PC.
    #[test]
    fn a_pause_on_a_busy_pc_is_no_longer_than_the_work_before_it() {
        let start = Instant::now();
        let stop = AtomicBool::new(false);
        let pause = |worked: Duration, busy: &dyn Fn() -> bool| {
            let gives = Busy::default();
            gives.worked_since.set(Instant::now().checked_sub(worked));
            let start = Instant::now();
            gives.wait(&stop, busy);
            start.elapsed()
        };
        let short = pause(Duration::from_millis(100), &|| true);
        assert!(short >= Duration::from_millis(100), "{short:?}");
        assert!(short < Duration::from_millis(900), "{short:?}");
        let long = pause(Duration::from_secs(5), &|| true);
        assert!(long >= YIELD, "{long:?}");
        assert!(long < YIELD * 3, "{long:?}");
        let idle = pause(Duration::from_secs(5), &|| false);
        assert!(idle < Duration::from_millis(200), "{idle:?}");
        // The work is counted from the end of the last pause.
        let gives = Busy::default();
        gives.give_way(&stop);
        let since = gives.worked_since.get();
        assert!(since.is_some_and(|since| since > start && since <= Instant::now()));
    }

    /// The whole life of the thread against a temporary folder: first index, a change noticed by
    /// the OS, and a stop that lets the file be deleted.
    #[test]
    fn the_thread_indexes_follows_changes_and_stops() {
        let dir = tempfile::tempdir().unwrap();
        // The OS reports long paths; a temporary folder may be named by its short form.
        let docs = dunce(&std::fs::canonicalize(dir.path()).unwrap()).join("docs");
        std::fs::create_dir(&docs).unwrap();
        std::fs::write(docs.join("a.md"), "# First").unwrap();
        let file = dir.path().join("index.db");
        let (sender, receiver) = mpsc::channel();
        let (stop, checked) = (AtomicBool::new(false), Mutex::new(None));
        let progress = Arc::new(Progress::default());
        let wait = |what: &str, ready: &dyn Fn() -> bool| {
            let end = Instant::now() + Duration::from_secs(30);
            while !ready() {
                assert!(Instant::now() < end, "waited too long for {what}");
                std::thread::sleep(Duration::from_millis(50));
            }
        };
        std::thread::scope(|scope| {
            let sender_for_work = sender.clone();
            let (roots, file, stop, checked, progress) =
                (vec![docs.clone()], &file, &stop, &checked, &progress);
            let thread = scope.spawn(move || {
                Work {
                    roots: &|| roots.clone(),
                    opened: &HashMap::new,
                    sender: sender_for_work,
                    receiver,
                    stop,
                    checked,
                    progress,
                    idle: IDLE,
                }
                .run(file)
            });
            wait("the first index", &|| lock(checked).is_some());
            let reader = search::open_reader(file).unwrap();
            let finds = |text: &str| {
                !search::find(&reader, &Query::parse(text), 5, None)
                    .unwrap()
                    .is_empty()
            };
            assert!(finds("first "));
            std::fs::write(docs.join("b.md"), "# Second").unwrap();
            wait("the new file", &|| finds("second "));
            assert!(progress.version.load(Ordering::Acquire) >= 2);
            drop(reader);
            stop.store(true, Ordering::Release);
            sender.send(Message::Stop).unwrap();
            thread.join().unwrap().unwrap();
        });
        search::remove(&file).unwrap();
        assert!(!file.exists());
    }

    /// Documents on disk, their index, and when each was opened, to follow the marks through
    /// renames and moves. Times are in seconds.
    struct Shelf {
        dir: tempfile::TempDir,
        db: Connection,
        opened: HashMap<String, u64>,
        /// When the next walk happens, as the index notes it.
        clock: u64,
    }

    impl Shelf {
        fn new() -> Self {
            let dir = tempfile::tempdir().unwrap();
            std::fs::create_dir(dir.path().join("docs")).unwrap();
            let db = search::open(&dir.path().join("index.db")).unwrap();
            search::set_baseline(&db, 1).unwrap();
            let opened = HashMap::new();
            let clock = 0;
            Self {
                dir,
                db,
                opened,
                clock,
            }
        }
        fn path(&self, name: &str) -> PathBuf {
            let docs = self.dir.path().join("docs");
            name.split('/').fold(docs, |path, part| path.join(part))
        }
        fn write(&self, name: &str, text: &str, at: u64) {
            let path = self.path(name);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, text).unwrap();
            let file = std::fs::File::options().write(true).open(&path).unwrap();
            file.set_modified(std::time::UNIX_EPOCH + Duration::from_secs(at))
                .unwrap();
        }
        fn open(&mut self, name: &str, at: u64) {
            self.opened.insert(seen_key(&self.path(name)), at * 1_000);
        }
        fn rename(&self, from: &str, to: &str) {
            let to = self.path(to);
            std::fs::create_dir_all(to.parent().unwrap()).unwrap();
            std::fs::rename(self.path(from), to).unwrap();
        }
        fn remove(&self, name: &str) {
            std::fs::remove_file(self.path(name)).unwrap();
        }
        fn walk_until(&mut self, stop: &AtomicBool, pause: &dyn Fn()) {
            let roots = [self.path("c"), self.path("usb")];
            let control = Control {
                stop,
                progress: &|_, _| {},
                pause,
            };
            let opened = self.opened.clone();
            search::sync_opened(&mut self.db, &roots, &control, &|| opened.clone()).unwrap();
        }
        fn walk(&mut self) {
            self.walk_until(&AtomicBool::new(false), &|| {});
            let clock = self.clock as i64 * 1_000;
            self.db
                .execute("UPDATE state SET walked=?", [clock])
                .unwrap();
        }
        /// As the OS reports changes: these paths, in no order.
        fn touch(&mut self, names: &[&str]) {
            let paths = names.iter().map(|name| self.path(name)).collect();
            let roots = [self.path("c"), self.path("usb")];
            let (stop, opened) = (AtomicBool::new(false), self.opened.clone());
            search::touch_opened(&mut self.db, &paths, &roots, &control(&stop), &|| {
                opened.clone()
            })
            .unwrap();
        }
        fn marks(&self) -> Vec<(String, &'static str)> {
            let roots = [self.path("c"), self.path("usb")];
            let hits = choose(&self.db, "", Filter::All, 1_000, &self.opened, &roots);
            let docs = self.dir.path().join("docs");
            let mut marks: Vec<_> = hits
                .unwrap()
                .into_iter()
                .map(|(hit, mark)| {
                    let name = hit.path.strip_prefix(&docs).unwrap().to_string_lossy();
                    (name.replace(std::path::MAIN_SEPARATOR, "/"), mark)
                })
                .collect();
            marks.sort();
            marks
        }
        #[track_caller]
        fn expect(&self, expected: &[(&str, &str)]) {
            let marks = self.marks();
            let marks: Vec<_> = marks.iter().map(|(name, mark)| (&**name, *mark)).collect();
            assert_eq!(marks, expected);
        }
    }

    /// Issue #414 (owner decision 2026-12-23): what was read stays read under another name.
    #[test]
    fn marks_follow_a_text_to_its_new_name() {
        let mut shelf = Shelf::new();
        for name in ["read", "changed", "new"] {
            shelf.write(&format!("c/{name}.md"), &format!("# {name}"), 50);
        }
        shelf.open("c/read.md", 60);
        shelf.open("c/changed.md", 40);
        shelf.walk();
        shelf.expect(&[
            ("c/changed.md", "changed"),
            ("c/new.md", "new"),
            ("c/read.md", ""),
        ]);
        for name in ["read", "changed", "new"] {
            shelf.rename(&format!("c/{name}.md"), &format!("c/in/{name}-2.md"));
        }
        shelf.walk();
        let moved = [
            ("c/in/changed-2.md", "changed"),
            ("c/in/new-2.md", "new"),
            ("c/in/read-2.md", ""),
        ];
        shelf.expect(&moved);
        // Not only until the next walk, nor only once.
        shelf.walk();
        shelf.expect(&moved);
        shelf.rename("c/in/read-2.md", "c/read-3.md");
        shelf.touch(&["c/in/read-2.md", "c/read-3.md"]);
        // An edit after the move is a change of a document that was read.
        shelf.expect(&[moved[0], moved[1], ("c/read-3.md", "")]);
        shelf.write("c/read-3.md", "# read, edited", 70);
        shelf.walk();
        shelf.expect(&[moved[0], moved[1], ("c/read-3.md", "changed")]);
    }

    /// With the time the index itself notes for a walk, not the shelf's: an unread text moved over
    /// a read one, keeping its older date, is not taken for the text that was read there.
    #[test]
    fn a_look_before_the_last_walk_does_not_count_for_a_text_moved_there_since() {
        let mut shelf = Shelf::new();
        let now = crate::library::now_ms() / 1_000;
        shelf.write("c/plan.md", "# Plan", now - 3_000);
        shelf.write("c/draft.md", "# Draft", now - 2_500);
        shelf.open("c/plan.md", now - 2_000);
        let walk = |shelf: &mut Shelf| shelf.walk_until(&AtomicBool::new(false), &|| {});
        walk(&mut shelf);
        shelf.expect(&[("c/draft.md", "new"), ("c/plan.md", "")]);
        shelf.remove("c/plan.md");
        shelf.rename("c/draft.md", "c/plan.md");
        walk(&mut shelf);
        shelf.expect(&[("c/plan.md", "changed")]);
    }

    /// The first walk after an update from a version that noted no walk: what was opened before it
    /// counts neither for the text an edit replaced nor for one moved over another.
    #[test]
    fn the_first_walk_after_the_update_takes_no_look_for_another_text() {
        let mut shelf = Shelf::new();
        shelf.write("c/copy.md", "# Same", 50);
        shelf.write("c/edited.md", "# Same", 50);
        shelf.write("c/plan.md", "# Plan", 50);
        shelf.write("c/draft.md", "# Draft", 55);
        shelf.walk();
        shelf
            .db
            .execute("UPDATE state SET walked=-900000", [])
            .unwrap();
        // Edited, and only then opened: the copy still holds the text nobody opened.
        shelf.write("c/edited.md", "# Same, edited", 60);
        shelf.open("c/edited.md", 70);
        shelf.open("c/plan.md", 70);
        shelf.remove("c/plan.md");
        shelf.rename("c/draft.md", "c/plan.md");
        shelf.walk();
        let marks = shelf.marks();
        assert_eq!(marks[0], ("c/copy.md".to_owned(), "new"));
        assert!(marks.iter().all(|(_, mark)| !mark.is_empty()), "{marks:?}");
    }

    /// A move that also dates the file anew does not make the text newer.
    #[test]
    fn a_new_date_with_a_new_name_is_not_a_change() {
        let mut shelf = Shelf::new();
        shelf.write("c/old.md", "# Before the list was turned on", 5);
        shelf.write("c/read.md", "# Read", 50);
        shelf.open("c/read.md", 60);
        search::set_baseline(&shelf.db, 10_000).unwrap();
        shelf.walk();
        shelf.remove("c/old.md");
        shelf.remove("c/read.md");
        shelf.write("c/old-2.md", "# Before the list was turned on", 90);
        shelf.write("c/read-2.md", "# Read", 90);
        shelf.walk();
        shelf.expect(&[("c/old-2.md", ""), ("c/read-2.md", "")]);
    }

    /// More files than one batch, in the order the OS reports them, into a folder of reports,
    /// where the new copy stands for the document before the old one is gone.
    #[test]
    fn many_moved_at_once_stay_read() {
        let mut shelf = Shelf::new();
        let names: Vec<_> = (0..120).map(|n| format!("{n}.md")).collect();
        for name in &names {
            shelf.write(&format!("c/{name}"), &format!("# {name}"), 50);
            shelf.open(&format!("c/{name}"), 60);
        }
        shelf.walk();
        let mut paths = Vec::new();
        for name in &names {
            let (from, to) = (format!("c/{name}"), format!("c/reports/{name}"));
            shelf.rename(&from, &to);
            paths.extend([from, to]);
        }
        shelf.touch(&paths.iter().map(String::as_str).collect::<Vec<_>>());
        let marks = shelf.marks();
        assert_eq!(marks.len(), 120);
        assert!(marks.iter().all(|(_, mark)| mark.is_empty()), "{marks:?}");
    }

    /// Closing the app half-way through a renamed folder loses nothing.
    #[test]
    fn an_interrupted_walk_still_knows_what_was_read() {
        let mut shelf = Shelf::new();
        for n in 0..120 {
            shelf.write(&format!("c/old/{n}.md"), &format!("# {n}"), 50);
            shelf.open(&format!("c/old/{n}.md"), 60);
        }
        shelf.walk();
        shelf.rename("c/old", "c/new");
        let stop = AtomicBool::new(false);
        shelf.walk_until(&stop, &|| stop.store(true, Ordering::Release));
        assert!(shelf.marks().len() < 120, "stopped before the end");
        shelf.walk();
        let marks = shelf.marks();
        assert_eq!(marks.len(), 120);
        assert!(marks.iter().all(|(_, mark)| mark.is_empty()), "{marks:?}");
    }

    /// The old name is used again at once, or the new name was in use.
    #[test]
    fn a_name_used_again_does_not_hide_a_move() {
        let mut shelf = Shelf::new();
        shelf.write("c/plan.md", "# First", 50);
        shelf.write("c/other.md", "# Another", 50);
        shelf.open("c/plan.md", 60);
        shelf.walk();
        shelf.rename("c/plan.md", "c/plan-1.md");
        shelf.write("c/plan.md", "# Second", 70);
        shelf.touch(&["c/plan.md", "c/plan-1.md"]);
        shelf.expect(&[
            ("c/other.md", "new"),
            ("c/plan-1.md", ""),
            ("c/plan.md", "changed"),
        ]);
        shelf.remove("c/other.md");
        shelf.rename("c/plan-1.md", "c/other.md");
        shelf.walk();
        shelf.expect(&[("c/other.md", ""), ("c/plan.md", "changed")]);
    }

    /// Any copy left counts as read, however many went with the one that was opened.
    #[test]
    fn the_last_copy_of_a_read_text_stays_read() {
        let mut shelf = Shelf::new();
        for (n, name) in ["a", "b", "z"].iter().enumerate() {
            shelf.write(&format!("c/{name}.md"), "# Same", 50 + n as u64);
        }
        shelf.open("c/a.md", 60);
        shelf.walk();
        shelf.remove("c/a.md");
        shelf.remove("c/b.md");
        shelf.walk();
        shelf.expect(&[("c/z.md", "")]);
    }

    /// Only the text that was read counts: not another one at a path opened before it came
    /// there, and not what a copy out of reach was changed into meanwhile.
    #[test]
    fn a_text_that_was_not_read_is_never_shown_as_read() {
        let mut shelf = Shelf::new();
        shelf.write("c/one.md", "# One", 50);
        shelf.write("c/two.md", "# Two", 50);
        shelf.open("c/one.md", 100);
        shelf.walk();
        shelf.write("c/one.md", "# Two", 200);
        shelf.walk();
        shelf.expect(&[("c/two.md", "new")]);
        for name in ["one", "two"] {
            shelf.rename(&format!("c/{name}.md"), &format!("c/in/{name}.md"));
        }
        shelf.walk();
        let marks = shelf.marks();
        assert_eq!(marks.len(), 1);
        assert_ne!(marks[0].1, "");

        let mut shelf = Shelf::new();
        shelf.write("c/plan.md", "# Plan", 50);
        shelf.write("usb/plan.md", "# Plan", 49);
        shelf.open("c/plan.md", 100);
        shelf.walk();
        std::fs::rename(shelf.path("usb"), shelf.path("away")).unwrap();
        shelf.remove("c/plan.md");
        shelf.walk();
        shelf.expect(&[("usb/plan.md", "")]);
        shelf.write("away/plan.md", "# Another plan", 80);
        std::fs::rename(shelf.path("away"), shelf.path("usb")).unwrap();
        shelf.walk();
        shelf.expect(&[("usb/plan.md", "changed")]);
    }

    /// Which text an opening saw: the one its path held then, as far as that can be known.
    #[test]
    fn an_opening_counts_for_the_text_it_saw() {
        // A branch switched there and back.
        let mut shelf = Shelf::new();
        shelf.write("c/plan.md", "# X", 50);
        shelf.walk();
        shelf.write("c/plan.md", "# Y", 200);
        shelf.walk();
        shelf.open("c/plan.md", 250);
        shelf.expect(&[("c/plan.md", "")]);
        shelf.write("c/plan.md", "# X", 300);
        shelf.walk();
        shelf.expect(&[("c/plan.md", "changed")]);

        // An unread draft takes the name of a read plan, with a new date or with its own.
        for date in [Some(200), None] {
            let mut shelf = Shelf::new();
            shelf.write("c/draft.md", "# Draft", 50);
            shelf.write("c/plan.md", "# Plan", 50);
            shelf.open("c/plan.md", 60);
            shelf.clock = 70;
            shelf.walk();
            match date {
                Some(at) => {
                    shelf.remove("c/draft.md");
                    shelf.write("c/plan.md", "# Draft", at);
                }
                None => shelf.rename("c/draft.md", "c/plan.md"),
            }
            shelf.walk();
            shelf.expect(&[("c/plan.md", "changed")]);
            shelf.rename("c/plan.md", "c/final.md");
            shelf.walk();
            shelf.expect(&[("c/final.md", "changed")]);
        }

        // The new text at the old name is opened before the index looks: the old one is not read.
        let mut shelf = Shelf::new();
        shelf.write("c/plan.md", "# V1", 50);
        shelf.walk();
        shelf.rename("c/plan.md", "c/plan-v1.md");
        shelf.write("c/plan.md", "# V2", 200);
        shelf.open("c/plan.md", 300);
        shelf.walk();
        shelf.expect(&[("c/plan-v1.md", "new"), ("c/plan.md", "")]);
    }

    /// A copy with an older date does not make an older opening count for the text.
    #[test]
    fn an_older_copy_does_not_make_a_text_read() {
        let mut shelf = Shelf::new();
        shelf.write("c/plan.md", "# X", 50);
        shelf.open("c/plan.md", 100);
        shelf.walk();
        shelf.write("c/plan.md", "# Y", 200);
        shelf.walk();
        shelf.rename("c/plan.md", "c/plan-b.md");
        shelf.walk();
        shelf.expect(&[("c/plan-b.md", "changed")]);
        shelf.write("c/a.md", "# Y", 50);
        shelf.walk();
        shelf.expect(&[("c/plan-b.md", "changed")]);
    }

    /// Every empty file has the same text: one that was opened says nothing about another.
    #[test]
    fn an_empty_file_is_no_document_to_recognise() {
        let mut shelf = Shelf::new();
        shelf.write("c/blank.md", "", 50);
        shelf.open("c/blank.md", 60);
        shelf.walk();
        shelf.remove("c/blank.md");
        shelf.write("c/report.md", "", 70);
        shelf.walk();
        shelf.write("c/report.md", "# Report", 80);
        shelf.walk();
        shelf.expect(&[("c/report.md", "new")]);
    }

    /// What went is remembered until a later walk has ended, and no longer.
    #[test]
    fn a_text_gone_for_long_is_forgotten() {
        let mut shelf = Shelf::new();
        shelf.write("c/a.md", "# A", 50);
        shelf.write("c/keep.md", "# Keep", 50);
        shelf.open("c/a.md", 60);
        shelf.walk();
        let gone = |shelf: &Shelf| -> i64 {
            let count = "SELECT count(*) FROM gone";
            shelf.db.query_row(count, [], |row| row.get(0)).unwrap()
        };
        shelf.remove("c/a.md");
        shelf.touch(&["c/a.md"]);
        assert_eq!(gone(&shelf), 1);
        std::thread::sleep(Duration::from_millis(5));
        shelf.walk();
        assert_eq!(gone(&shelf), 0);
        shelf.write("c/b.md", "# A", 50);
        shelf.walk();
        shelf.expect(&[("c/b.md", "new"), ("c/keep.md", "new")]);
    }

    /// Issue #414 (owner decision 2026-12-23): a read document renamed or moved outside MDviewer
    /// stays read. One that was changed or never read keeps its mark too.
    #[test]
    fn a_read_document_renamed_outside_stays_read() {
        let dir = tempfile::tempdir().unwrap();
        let docs = dir.path().join("docs");
        std::fs::create_dir(&docs).unwrap();
        for name in ["read", "changed", "new"] {
            std::fs::write(docs.join(format!("{name}.md")), format!("# Text {name}")).unwrap();
        }
        let file = dir.path().join("index.db");
        let store = Arc::new(Mutex::new(library::Store::default()));
        let slot = SearchSlot::default();
        drop(search::open(&file).unwrap());
        let start = || {
            let (docs, store) = (docs.clone(), store.clone());
            super::start(
                &slot,
                file.clone(),
                move || vec![docs.clone()],
                move || lock(&store).opened_map(),
            );
        };
        let marks = || {
            let db = search::open_reader(&file).unwrap();
            let opened = lock(&store).opened_map();
            let hits = choose(
                &db,
                "",
                Filter::All,
                9,
                &opened,
                std::slice::from_ref(&docs),
            );
            let mut marks: Vec<_> = hits
                .unwrap()
                .into_iter()
                .map(|(hit, mark)| {
                    let name = hit.path.strip_prefix(&docs).unwrap().to_path_buf();
                    (name.to_string_lossy().replace('\\', "/"), mark)
                })
                .collect();
            marks.sort();
            marks
        };
        let wait = |expected: [(&str, &str); 3]| {
            let end = Instant::now() + Duration::from_secs(30);
            let is = |marks: &[(String, &str)]| {
                marks
                    .iter()
                    .map(|(name, mark)| (name.as_str(), *mark))
                    .eq(expected)
            };
            while !is(&marks()) {
                assert!(Instant::now() < end, "{:?} is not {expected:?}", marks());
                std::thread::sleep(Duration::from_millis(50));
            }
        };
        start();
        wait([("changed.md", ""), ("new.md", ""), ("read.md", "")]);
        search::set_baseline(&search::open_reader(&file).unwrap(), 1).unwrap();
        lock(&store).mark_seen(&docs.join("read.md"), now_ms());
        lock(&store).mark_seen(&docs.join("changed.md"), 2);
        wait([
            ("changed.md", "changed"),
            ("new.md", "new"),
            ("read.md", ""),
        ]);
        // Noticed while the app runs.
        for name in ["read", "changed", "new"] {
            let to = docs.join(format!("{name}-2.md"));
            std::fs::rename(docs.join(format!("{name}.md")), to).unwrap();
        }
        wait([
            ("changed-2.md", "changed"),
            ("new-2.md", "new"),
            ("read-2.md", ""),
        ]);
        // And at the next start, after a move while it was closed.
        let worker = lock(&slot.worker).take().unwrap();
        worker.stop.store(true, Ordering::Release);
        worker.sender.send(Message::Stop).unwrap();
        worker.thread.join().unwrap();
        std::fs::create_dir(docs.join("in")).unwrap();
        for name in ["read-2.md", "changed-2.md", "new-2.md"] {
            std::fs::rename(docs.join(name), docs.join("in").join(name)).unwrap();
        }
        start();
        wait([
            ("in/changed-2.md", "changed"),
            ("in/new-2.md", "new"),
            ("in/read-2.md", ""),
        ]);
        stop_and_delete(&slot, &file).unwrap();
    }

    /// Turning the list off deletes the index, and a panel still asking does not bring it back.
    #[test]
    fn turned_off_means_gone_until_turned_on_again() {
        let dir = tempfile::tempdir().unwrap();
        let docs = dir.path().join("docs");
        std::fs::create_dir(&docs).unwrap();
        std::fs::write(docs.join("a.md"), "# First").unwrap();
        let file = dir.path().join("index.db");
        let slot = SearchSlot::default();
        let wake = || {
            let docs = docs.clone();
            start(
                &slot,
                file.clone(),
                move || vec![docs.clone()],
                HashMap::new,
            );
        };
        wake();
        assert!(lock(&slot.worker).is_none(), "never turned on");
        for _ in 0..3 {
            drop(search::open(&file).unwrap());
            wake();
            wake();
            assert!(lock(&slot.worker).is_some());
            *lock(&slot.reader) = Some(search::open_reader(&file).unwrap());
            stop_and_delete(&slot, &file).unwrap();
            wake();
            assert!(lock(&slot.worker).is_none() && lock(&slot.reader).is_none());
            let left = std::fs::read_dir(dir.path()).unwrap().count();
            assert_eq!(left, 1, "only the documents are left");
        }
    }

    /// Issue #414: the Unread filter lists what is New or Changed since it was last opened, and
    /// nothing from before "Mark all as read".
    #[test]
    fn the_unread_filter_lists_new_and_changed_documents_only() {
        let dir = tempfile::tempdir().unwrap();
        let docs = dir.path().join("docs");
        std::fs::create_dir(&docs).unwrap();
        let second = |s: u64| 1_700_000_000_000 + s * 1_000;
        let write = |name: &str, at: u64| {
            let path = docs.join(name);
            std::fs::write(&path, format!("# {name}")).unwrap();
            let time = std::time::UNIX_EPOCH + Duration::from_millis(second(at));
            let file = std::fs::File::options().write(true).open(&path).unwrap();
            file.set_modified(time).unwrap();
            path
        };
        write("before-baseline.md", 1);
        write("never-opened.md", 20);
        let read = write("read-since.md", 30);
        let edited = write("edited-since.md", 40);
        let mut db = search::open(&dir.path().join("index.db")).unwrap();
        search::set_baseline(&db, second(10)).unwrap();
        search::sync(
            &mut db,
            std::slice::from_ref(&docs),
            &control(&AtomicBool::new(false)),
        )
        .unwrap();
        let opened = HashMap::from([
            (seen_key(&read), second(35)),
            (seen_key(&edited), second(35)),
        ]);
        let unread = |filter: Filter| -> Vec<(String, &'static str)> {
            choose(&db, "", filter, 10, &opened, std::slice::from_ref(&docs))
                .unwrap()
                .into_iter()
                .map(|(hit, mark)| (hit.title, mark))
                .collect()
        };
        assert_eq!(
            unread(Filter::Unread),
            [
                ("edited-since.md".to_string(), "changed"),
                ("never-opened.md".to_string(), "new"),
            ]
        );
        assert_eq!(unread(Filter::All).len(), 4);
        search::set_baseline(&db, second(50)).unwrap();
        assert!(unread(Filter::Unread).is_empty(), "all marked as read");
    }

    /// Issue #414: the reader's own Save is recorded as opened right after the write (as Save As
    /// always was), so the Documents panel does not mark the document Changed; an earlier open
    /// still makes an outside edit Changed.
    #[test]
    fn a_document_recorded_after_its_own_save_is_not_changed() {
        let dir = tempfile::tempdir().unwrap();
        let docs = dir.path().join("docs");
        std::fs::create_dir(&docs).unwrap();
        let path = docs.join("a.md");
        let opened = now_ms();
        std::thread::sleep(Duration::from_millis(20));
        std::fs::write(&path, "# Saved").unwrap();
        // What `remember` stamps once the save returns.
        let recorded = now_ms();
        let mut db = search::open(&dir.path().join("index.db")).unwrap();
        search::sync(
            &mut db,
            std::slice::from_ref(&docs),
            &control(&AtomicBool::new(false)),
        )
        .unwrap();
        let hits = search::newest(&db, false, 5, None, |_| Some(true)).unwrap();
        let mark = |at: u64| {
            let mut store = library::Store::default();
            store.opened(&path, at);
            Reading {
                opened: store.opened_map(),
                baseline: 0,
            }
            .mark(&hits[0])
        };
        assert_eq!(
            mark(opened),
            "changed",
            "opened before a write it did not make"
        );
        assert_eq!(mark(recorded), "", "its own save");
    }

    /// Issue #414: pinning or unpinning a project starts an idle indexer, and makes a running one
    /// walk the folders again.
    #[test]
    fn a_changed_project_starts_or_rewalks_the_indexer() {
        let dir = tempfile::tempdir().unwrap();
        let docs = dir.path().join("docs");
        std::fs::create_dir(&docs).unwrap();
        std::fs::write(docs.join("a.md"), "# First").unwrap();
        let file = dir.path().join("index.db");
        let slot = SearchSlot::default();
        let roots = {
            let docs = docs.clone();
            move || vec![docs.clone()]
        };
        folders_changed(&slot, file.clone(), roots.clone(), HashMap::new);
        assert!(
            lock(&slot.worker).is_none(),
            "the index is off: nothing starts"
        );
        drop(search::open(&file).unwrap());
        folders_changed(&slot, file.clone(), roots.clone(), HashMap::new);
        let checked = lock(&slot.worker)
            .as_ref()
            .expect("started")
            .checked
            .clone();
        wait("the first walk", &|| lock(&checked).is_some());
        let first = lock(&checked).unwrap();
        folders_changed(&slot, file.clone(), roots, HashMap::new);
        wait("the walk again", &|| {
            lock(&checked).is_some_and(|at| at > first)
        });
        stop_and_delete(&slot, &file).unwrap();
    }

    /// Issue #414: a thread that cannot be made leaves the panel saying the list failed, not that
    /// it is indexing.
    #[test]
    fn a_thread_that_cannot_start_is_reported_as_failed() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("index.db");
        drop(search::open(&file).unwrap());
        let slot = SearchSlot::default();
        // No stack of this size can be reserved, so the OS refuses the thread.
        let builder = std::thread::Builder::new().stack_size(usize::MAX / 2);
        start_on(&slot, file.clone(), Vec::new, HashMap::new, builder);
        assert!(lock(&slot.worker).is_none());
        assert!(!slot.progress.indexing.load(Ordering::Acquire));
        assert!(slot.progress.failed.load(Ordering::Acquire));
        // A later start that works clears the failure.
        start(&slot, file.clone(), Vec::new, HashMap::new);
        assert!(lock(&slot.worker).is_some());
        assert!(!slot.progress.failed.load(Ordering::Acquire));
        stop_and_delete(&slot, &file).unwrap();
    }

    fn control(stop: &AtomicBool) -> Control<'_> {
        Control {
            stop,
            progress: &|_, _| {},
            pause: &|| {},
        }
    }

    /// Whether `ready` came true within 30 seconds.
    fn until(ready: &dyn Fn() -> bool) -> bool {
        let end = Instant::now() + Duration::from_secs(30);
        while !ready() {
            if Instant::now() > end {
                return false;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        true
    }

    fn wait(what: &str, ready: &dyn Fn() -> bool) {
        assert!(until(ready), "waited too long for {what}");
    }

    /// Issue #414: Windows does not always report lost change notices, so a panel that stays on
    /// screen (it asks for the status every few seconds while visible) walks the folders again
    /// on time alone.
    #[test]
    fn a_panel_on_screen_walks_the_folders_again_when_due() {
        let dir = tempfile::tempdir().unwrap();
        let docs = dir.path().join("docs");
        std::fs::create_dir(&docs).unwrap();
        std::fs::write(docs.join("a.md"), "# First").unwrap();
        let file = dir.path().join("index.db");
        drop(search::open(&file).unwrap());
        let slot = SearchSlot::default();
        start(
            &slot,
            file.clone(),
            move || vec![docs.clone()],
            HashMap::new,
        );
        let checked = lock(&slot.worker).as_ref().unwrap().checked.clone();
        wait("the first walk", &|| lock(&checked).is_some());
        let first = lock(&checked).unwrap();
        recheck_if_due(&slot, Instant::now());
        assert_eq!(*lock(&checked), Some(first), "not due yet");
        recheck_if_due(&slot, first + RECHECK + Duration::from_secs(1));
        wait("the second walk", &|| {
            lock(&checked).is_some_and(|at| at > first)
        });
        stop_and_delete(&slot, &file).unwrap();
    }

    /// Issue #414: words of a document deleted while the app runs leave the file once the
    /// indexer has been idle for a moment, not only at the next unpinning.
    #[test]
    fn the_thread_tidies_the_word_index_once_idle() {
        let dir = tempfile::tempdir().unwrap();
        let docs = dunce(&std::fs::canonicalize(dir.path()).unwrap()).join("docs");
        std::fs::create_dir(&docs).unwrap();
        std::fs::write(docs.join("a.md"), "# First\n\nkookaburra").unwrap();
        std::fs::write(docs.join("b.md"), "# Second").unwrap();
        let file = dir.path().join("index.db");
        let holds = |word: &str| {
            let bytes = std::fs::read(&file).unwrap().to_ascii_lowercase();
            bytes
                .windows(word.len())
                .any(|part| part == word.as_bytes())
        };
        let (sender, receiver) = mpsc::channel();
        let (stop, checked) = (AtomicBool::new(false), Mutex::new(None));
        let progress = Arc::new(Progress::default());
        std::thread::scope(|scope| {
            let sender_for_work = sender.clone();
            let (roots, file, stop, checked, progress) =
                (vec![docs.clone()], &file, &stop, &checked, &progress);
            let thread = scope.spawn(move || {
                Work {
                    roots: &|| roots.clone(),
                    opened: &HashMap::new,
                    sender: sender_for_work,
                    receiver,
                    stop,
                    checked,
                    progress,
                    idle: Duration::from_millis(300),
                }
                .run(file)
            });
            // Waits that fail stop the thread first, or the scope would wait for it for ever.
            let indexed = until(&|| lock(checked).is_some()) && holds("kookaburra");
            let reader = search::open_reader(file).unwrap();
            std::fs::remove_file(docs.join("a.md")).unwrap();
            let removed = indexed
                && until(&|| {
                    search::find(&reader, &Query::parse("kookaburra"), 5, None)
                        .unwrap()
                        .is_empty()
                });
            drop(reader);
            let tidied = removed && until(&|| !holds("kookaburra"));
            stop.store(true, Ordering::Release);
            sender.send(Message::Stop).unwrap();
            thread.join().unwrap().unwrap();
            assert!(indexed && removed, "indexed {indexed}, removed {removed}");
            assert!(tidied, "kookaburra is still in the file");
        });
    }

    /// Issue #414: right after unpinning (the indexer has not run yet, or the app closed), the
    /// folder's documents are neither listed nor found.
    #[test]
    fn lists_and_finds_only_documents_of_folders_still_pinned() {
        let dir = tempfile::tempdir().unwrap();
        let (kept, gone) = (dir.path().join("kept"), dir.path().join("gone"));
        for (folder, name) in [(&kept, "one"), (&gone, "two")] {
            std::fs::create_dir(folder).unwrap();
            std::fs::write(
                folder.join(format!("{name}.md")),
                format!("# {name}\n\nshared"),
            )
            .unwrap();
        }
        // One text in both folders: the copy that stands for it is in the folder to be unpinned.
        let set = |path: &Path, at: u64| {
            std::fs::write(path, "# copied\n\nshared").unwrap();
            let at = std::time::UNIX_EPOCH + Duration::from_secs(at);
            let file = std::fs::File::options().write(true).open(path).unwrap();
            file.set_modified(at).unwrap();
        };
        set(&gone.join("copied.md"), 2_000_000_000);
        set(&kept.join("copied.md"), 1_000_000_000);
        // More matches in the folder to be unpinned than a search looks at.
        for n in 0..40 {
            std::fs::write(gone.join(format!("zebu{n}.md")), format!("# zebu {n}")).unwrap();
        }
        std::fs::write(kept.join("note.md"), "# note\n\nOne zebu.").unwrap();
        let mut db = search::open(&dir.path().join("index.db")).unwrap();
        let both = [kept.clone(), gone.clone()];
        search::sync(&mut db, &both, &control(&AtomicBool::new(false))).unwrap();
        let names = |text: &str, roots: &[PathBuf]| -> Vec<String> {
            let mut names: Vec<String> = choose(&db, text, Filter::All, 10, &HashMap::new(), roots)
                .unwrap()
                .into_iter()
                .map(|(hit, _)| hit.title)
                .collect();
            names.sort();
            names
        };
        assert_eq!(names("shared", &both), ["copied", "one", "two"]);
        let still = [kept.clone()];
        assert_eq!(names("", &still), ["copied", "note", "one"]);
        assert_eq!(names("shared", &still), ["copied", "one"]);
        assert_eq!(names("zebu", &still), ["note"]);
        assert!(names("", &[]).is_empty());
    }

    /// `\\?\C:\x` as `C:\x`.
    fn dunce(path: &Path) -> PathBuf {
        let text = path.to_string_lossy();
        text.strip_prefix(r"\\?\").unwrap_or(&text).into()
    }
}
