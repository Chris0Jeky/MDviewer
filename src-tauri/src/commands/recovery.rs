//! Crash recovery commands (#197, slice R3; docs/design/RECOVERY.md).
//!
//! The webview's admission policy (`src/desktop/recovery/policy.ts`) decides what to keep and
//! when; these commands own the folder. The webview sends opaque recovery ids, display names,
//! snapshot times and source text, never a path, and gets back metadata only (ids, sizes,
//! times). Every write goes through the R1 store (`crate::recovery`): stage the payloads,
//! then publish or abandon once the policy says whether the generation is still current.
//!
//! Ordering (RECOVERY.md "Lifetime, consent and deletion"): turning recovery off bumps the
//! epoch first, so a stage or commit from before is refused, then persists "off, deleting"
//! before any file is removed, then deletes and verifies, and only then clears "deleting".
//! An interrupted deletion therefore resumes at the next status call, before anything is
//! admitted. A folder another MDviewer process holds is never written or deleted.
//! All disk work runs on a blocking task, off WebView2's UI thread. The persisted flags are
//! read and written only while the slot is held, so commands never act on a stale setting.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use crate::commands::library::{
    recovery_flags, recovery_flags_known, set_recovery_flags, set_recovery_notice_seen,
};
use crate::recovery::{self, EntryInput, RecoveryError, RecoveryLock, StagedGeneration};
use crate::DesktopState;

/// The recovery folder's state for this process. One writer, at most one staged generation.
#[derive(Default)]
pub(crate) struct RecoverySlot(Mutex<Inner>);

#[derive(Default)]
struct Inner {
    lock: Option<RecoveryLock>,
    /// The generation the last lock knew: an older manifest found later was put back, and is refused.
    generation: u64,
    /// Bumped by every change of the setting; a stage or commit from before is refused.
    epoch: u64,
    staged: Option<Pending>,
    next_stage: u64,
    /// The clean-exit generation was staged: a later ordinary stage, still in flight from
    /// before, must never replace it and bring this run's saved or discarded text back.
    closed: bool,
}

struct Pending {
    id: u64,
    epoch: u64,
    generation: StagedGeneration,
}

/// The persisted flags (in `library.json`, beside the session-restore preference).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
struct Flags {
    off: bool,
    notice_seen: bool,
    deleting: bool,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct EntryMeta {
    id: String,
    /// The display name the webview gave when it was written (never a path).
    name: String,
    bytes: u64,
    snapshot_ms: u64,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RecoveryStatus {
    /// The setting: on unless the user turned it off.
    enabled: bool,
    /// `ready`, `off`, `locked` (another MDviewer process holds the folder),
    /// `deletion-failed` (turning off could not delete every copy; recovery stays off) or
    /// `unavailable` (no app-data folder, or it could not be opened).
    state: &'static str,
    epoch: u64,
    notice_seen: bool,
    /// Whether the last change of the setting reached `library.json`.
    persisted: bool,
    /// Undecided entries already on disk (from an earlier run): ids, sizes and times only.
    entries: Vec<EntryMeta>,
    damaged: usize,
    /// Ids counted in `damaged` that are on disk but could not be read now: carried on, never dropped,
    /// until the user discards them.
    unreadable: Vec<String>,
}

/// One undecided entry's text, for Restore (R4).
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RecoveredText {
    name: String,
    text: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StageDocument {
    id: String,
    name: String,
    snapshot_ms: u64,
    text: String,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(tag = "outcome", rename_all = "kebab-case")]
pub(crate) enum StageResult {
    Staged {
        stage: u64,
    },
    /// Not written: `off`, `stale` (an older epoch), `locked`, `capacity` (over a bound) or
    /// `unknown-version` (a newer build's folder). The previous generation stands.
    Refused {
        code: &'static str,
    },
    /// The write failed (disk full, access denied); the previous generation stands.
    Failed,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(tag = "outcome", rename_all = "kebab-case")]
pub(crate) enum CommitResult {
    Published {
        leftovers: usize,
    },
    Abandoned,
    /// The manifest is in place but the folder could not be flushed.
    NotDurable,
    /// Nothing to commit for this stage (superseded, or the epoch moved on).
    Stale,
    Failed,
}

fn recovery_dir(app: &AppHandle) -> Option<PathBuf> {
    Some(app.path().app_local_data_dir().ok()?.join("recovery"))
}

fn read_flags(app: &AppHandle) -> Flags {
    let (off, notice_seen, deleting) = recovery_flags(app);
    Flags {
        off,
        notice_seen,
        deleting,
    }
}

fn write_flags(app: &AppHandle, flags: Flags) -> bool {
    set_recovery_flags(app, flags.off, flags.notice_seen, flags.deleting)
}

/// Delete every recovery file and the folder itself, and verify it. A folder another
/// process holds is left alone.
fn delete_folder(dir: &Path, inner: &mut Inner) -> Result<(), RecoveryError> {
    if let Some(pending) = inner.staged.take() {
        if let Some(lock) = &inner.lock {
            recovery::abandon(lock, pending.generation);
        }
    }
    match fs::symlink_metadata(dir) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            inner.lock = None;
            inner.generation = 0;
            return Ok(());
        }
        // A folder that cannot be looked at is not a deleted one.
        found => found?,
    };
    // Another program may be looking at a file for a moment. One allowance for the whole deletion.
    let mut patience = recovery::Patience::short();
    let lock = match inner.lock.take() {
        Some(lock) => lock,
        None => RecoveryLock::acquire_within(dir, &mut patience)?,
    };
    if let Err(error) = recovery::delete_all_within(&lock, &mut patience) {
        inner.lock = Some(lock);
        return Err(error);
    }
    drop(lock);
    inner.generation = 0;
    recovery::while_held(&mut patience, || fs::remove_file(dir.join("recovery.lock")))?;
    recovery::while_held(&mut patience, || fs::remove_dir(dir))?;
    Ok(())
}

/// Settle the folder with the flags: resume an interrupted deletion, release it when off,
/// lock and enumerate it when on. Returns the state, the entries on
/// disk, how many are damaged, and the ids of those that only could not be read now.
fn settle(
    dir: Option<&Path>,
    inner: &mut Inner,
    flags: &mut Flags,
    persist: &mut dyn FnMut(Flags) -> bool,
) -> (&'static str, Vec<EntryMeta>, usize, Vec<String>) {
    let Some(dir) = dir else {
        return ("unavailable", Vec::new(), 0, Vec::new());
    };
    if flags.deleting {
        if delete_folder(dir, inner).is_err() {
            return ("deletion-failed", Vec::new(), 0, Vec::new());
        }
        flags.deleting = false;
        if !persist(*flags) {
            // Still marked as unfinished on disk: the next start would delete copies made before that.
            flags.deleting = true;
            persist(*flags);
            if !flags.off {
                return ("deletion-failed", Vec::new(), 0, Vec::new());
            }
        }
    }
    if flags.off {
        inner.lock = None;
        return ("off", Vec::new(), 0, Vec::new());
    }
    if inner.lock.is_none() {
        match RecoveryLock::acquire(dir) {
            Ok(lock) => {
                lock.remember(inner.generation);
                recovery::collect_unpublished(&lock);
                inner.lock = Some(lock);
            }
            Err(RecoveryError::LockHeld) => return ("locked", Vec::new(), 0, Vec::new()),
            Err(_) => return ("unavailable", Vec::new(), 0, Vec::new()),
        }
    }
    let Some(lock) = &inner.lock else {
        return ("unavailable", Vec::new(), 0, Vec::new());
    };
    let found = recovery::enumerate(lock);
    inner.generation = lock.generation();
    match found {
        Ok(found) => {
            let unreadable = found
                .damaged
                .iter()
                .filter(|entry| entry.damage == recovery::Damage::Unreadable)
                .map(|entry| entry.id.clone())
                .collect();
            let entries = found
                .entries
                .iter()
                .map(|entry| EntryMeta {
                    id: entry.id.clone(),
                    name: entry.name.clone(),
                    bytes: entry.source.len() as u64,
                    snapshot_ms: entry.snapshot_ms,
                })
                .collect();
            let damaged = found.damaged.len()
                + usize::from(!matches!(
                    found.manifest,
                    recovery::ManifestState::Valid { .. } | recovery::ManifestState::Empty
                ));
            ("ready", entries, damaged, unreadable)
        }
        Err(_) => {
            // What is in the folder is not known, so nothing may be written over it either.
            inner.lock = None;
            ("unavailable", Vec::new(), 0, Vec::new())
        }
    }
}

fn status_of(
    dir: Option<&Path>,
    inner: &mut Inner,
    flags: &mut Flags,
    persisted: bool,
    persist: &mut dyn FnMut(Flags) -> bool,
) -> RecoveryStatus {
    let (state, entries, damaged, unreadable) = settle(dir, inner, flags, persist);
    RecoveryStatus {
        enabled: !flags.off,
        state,
        epoch: inner.epoch,
        notice_seen: flags.notice_seen,
        persisted,
        entries,
        damaged,
        unreadable,
    }
}

/// Change the setting. Off revokes the epoch, persists "off, deleting", then deletes.
fn set_enabled(
    dir: Option<&Path>,
    inner: &mut Inner,
    flags: &mut Flags,
    enabled: bool,
    persist: &mut dyn FnMut(Flags) -> bool,
) -> RecoveryStatus {
    inner.epoch += 1;
    if enabled {
        flags.off = false;
    } else {
        flags.off = true;
        flags.deleting = true;
    }
    let persisted = persist(*flags);
    status_of(dir, inner, flags, persisted, persist)
}

fn stage_documents(
    dir: Option<&Path>,
    inner: &mut Inner,
    flags: Flags,
    epoch: u64,
    documents: &[StageDocument],
    carried: &[String],
    last: bool,
) -> StageResult {
    let refused = |code| StageResult::Refused { code };
    if flags.off || flags.deleting || dir.is_none() {
        return refused("off");
    }
    if epoch != inner.epoch || (inner.closed && !last) {
        return refused("stale");
    }
    let Some(lock) = &inner.lock else {
        return refused("locked");
    };
    if let Some(previous) = inner.staged.take() {
        recovery::abandon(lock, previous.generation);
    }
    if last {
        inner.closed = true;
    }
    let entries: Vec<EntryInput<'_>> = documents
        .iter()
        .map(|doc| EntryInput {
            id: &doc.id,
            name: &doc.name,
            snapshot_ms: doc.snapshot_ms,
            source: doc.text.as_bytes(),
        })
        .collect();
    match recovery::stage(lock, &entries, carried) {
        Ok(generation) => {
            inner.next_stage += 1;
            let id = inner.next_stage;
            inner.staged = Some(Pending {
                id,
                epoch,
                generation,
            });
            StageResult::Staged { stage: id }
        }
        Err(
            RecoveryError::TooManyEntries(_)
            | RecoveryError::TooManyBytes(_)
            | RecoveryError::DiskCapExceeded { .. },
        ) => refused("capacity"),
        Err(RecoveryError::UnknownVersion(_)) => refused("unknown-version"),
        Err(RecoveryError::InvalidEntry(_)) => refused("invalid"),
        Err(_) => StageResult::Failed,
    }
}

/// Read one entry of the published generation, verified like every read (R1 `enumerate`).
/// Nothing while recovery is off or the folder is not ours; `None` for an unknown, damaged
/// or non-UTF-8 entry, which is never opened.
fn read_entry(inner: &Inner, flags: Flags, id: &str) -> Option<RecoveredText> {
    if flags.off || flags.deleting {
        return None;
    }
    let lock = inner.lock.as_ref()?;
    let found = recovery::enumerate(lock).ok()?;
    let entry = found.entries.into_iter().find(|entry| entry.id == id)?;
    let text = String::from_utf8(entry.source).ok()?;
    Some(RecoveredText {
        name: entry.name,
        text,
    })
}

fn commit_stage(inner: &mut Inner, stage: u64, publish: bool) -> CommitResult {
    let Some(pending) = inner.staged.take() else {
        return CommitResult::Stale;
    };
    let Some(lock) = &inner.lock else {
        return CommitResult::Stale;
    };
    if pending.id != stage {
        // Not ours to decide; keep the newer stage.
        inner.staged = Some(pending);
        return CommitResult::Stale;
    }
    if !publish || pending.epoch != inner.epoch {
        recovery::abandon(lock, pending.generation);
        return if publish {
            CommitResult::Stale
        } else {
            CommitResult::Abandoned
        };
    }
    match recovery::publish(lock, pending.generation) {
        Ok(written) => CommitResult::Published {
            leftovers: written.leftovers.len(),
        },
        Err(RecoveryError::NotDurable { .. }) => CommitResult::NotDurable,
        Err(_) => CommitResult::Failed,
    }
}

async fn blocking<T: Send + 'static>(
    app: AppHandle,
    work: impl FnOnce(&AppHandle) -> T + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(move || work(&app))
        .await
        .map_err(|error| error.to_string())
}

fn with_slot<T>(app: &AppHandle, act: impl FnOnce(&mut Inner) -> T) -> T {
    let state = app.state::<DesktopState>();
    let mut inner = state
        .recovery
        .0
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    act(&mut inner)
}

/// The setting, the folder's state and the undecided entries on disk. Resumes an
/// interrupted deletion first.
#[tauri::command]
pub(crate) async fn recovery_status(app: AppHandle) -> Result<RecoveryStatus, String> {
    blocking(app, |app| {
        // With an unreadable `library.json` nobody knows whether recovery was turned off: it pauses,
        // and what is in the folder is neither offered nor added to.
        let dir = recovery_dir(app).filter(|_| recovery_flags_known(app));
        with_slot(app, |inner| {
            let mut flags = read_flags(app);
            status_of(dir.as_deref(), inner, &mut flags, true, &mut |flags| {
                write_flags(app, flags)
            })
        })
    })
    .await
}

/// Turn recovery on or off. Off deletes every copy and verifies it.
#[tauri::command]
pub(crate) async fn recovery_set(app: AppHandle, enabled: bool) -> Result<RecoveryStatus, String> {
    // Before asking for the slot: a write may hold it while it waits for a held file.
    let turning_off = (!enabled).then(recovery::TurningOff::begin);
    blocking(app, move |app| {
        let _turning_off = turning_off;
        let dir = recovery_dir(app);
        let known = recovery_flags_known(app);
        with_slot(app, |inner| {
            let mut flags = read_flags(app);
            if enabled && !known {
                // A Turn off that was cut short must not be forgotten: pause until the file says.
                return status_of(None, inner, &mut flags, false, &mut |_| false);
            }
            set_enabled(dir.as_deref(), inner, &mut flags, enabled, &mut |flags| {
                write_flags(app, flags)
            })
        })
    })
    .await
}

/// The one-time notice was answered (OK or Turn off).
#[tauri::command]
pub(crate) async fn recovery_notice_seen(app: AppHandle) -> Result<bool, String> {
    // Only this flag changes, under the slot, so it can never undo a concurrent turn-off.
    blocking(app, |app| with_slot(app, |_| set_recovery_notice_seen(app))).await
}

/// Write a generation's payloads; nothing is published until [`recovery_commit`].
#[tauri::command]
pub(crate) async fn recovery_stage(
    app: AppHandle,
    epoch: u64,
    documents: Vec<StageDocument>,
    carried: Vec<String>,
    last: Option<bool>,
) -> Result<StageResult, String> {
    if last == Some(true) {
        // Before asking for the slot: an ordinary write may hold it while it waits for a held file.
        recovery::set_closing();
    }
    blocking(app, move |app| {
        let dir = recovery_dir(app);
        with_slot(app, |inner| {
            let flags = read_flags(app);
            stage_documents(
                dir.as_deref(),
                inner,
                flags,
                epoch,
                &documents,
                &carried,
                last.unwrap_or(false),
            )
        })
    })
    .await
}

/// The text of one undecided entry, for Restore. The entry stays on disk until the restored
/// document is saved or discarded (the policy keeps it under the same id).
#[tauri::command]
pub(crate) async fn recovery_read(
    app: AppHandle,
    id: String,
) -> Result<Option<RecoveredText>, String> {
    blocking(app, move |app| {
        with_slot(app, |inner| read_entry(inner, read_flags(app), &id))
    })
    .await
}

/// Publish (`publish: true`) or abandon a staged generation.
#[tauri::command]
pub(crate) async fn recovery_commit(
    app: AppHandle,
    stage: u64,
    publish: bool,
) -> Result<CommitResult, String> {
    blocking(app, move |app| {
        with_slot(app, |inner| commit_stage(inner, stage, publish))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn doc(id: &str, text: &str) -> StageDocument {
        StageDocument {
            id: id.to_owned(),
            name: format!("{id}.md"),
            snapshot_ms: 7,
            text: text.to_owned(),
        }
    }

    struct World {
        _root: tempfile::TempDir,
        dir: PathBuf,
        inner: Inner,
        flags: Flags,
        saved: Vec<Flags>,
    }

    impl World {
        fn new() -> Self {
            let root = tempfile::tempdir().unwrap();
            let dir = root.path().join("recovery");
            World {
                _root: root,
                dir,
                inner: Inner::default(),
                flags: Flags::default(),
                saved: Vec::new(),
            }
        }
        fn status(&mut self) -> RecoveryStatus {
            let saved = &mut self.saved;
            status_of(
                Some(&self.dir),
                &mut self.inner,
                &mut self.flags,
                true,
                &mut |flags| {
                    saved.push(flags);
                    true
                },
            )
        }
        fn set(&mut self, enabled: bool) -> RecoveryStatus {
            let saved = &mut self.saved;
            set_enabled(
                Some(&self.dir),
                &mut self.inner,
                &mut self.flags,
                enabled,
                &mut |flags| {
                    saved.push(flags);
                    true
                },
            )
        }
        fn stage(&mut self, documents: &[StageDocument], carried: &[&str]) -> StageResult {
            let carried: Vec<String> = carried.iter().map(|id| (*id).to_owned()).collect();
            let epoch = self.inner.epoch;
            stage_documents(
                Some(&self.dir),
                &mut self.inner,
                self.flags,
                epoch,
                documents,
                &carried,
                false,
            )
        }
        fn write(&mut self, documents: &[StageDocument], carried: &[&str]) -> CommitResult {
            match self.stage(documents, carried) {
                StageResult::Staged { stage } => commit_stage(&mut self.inner, stage, true),
                other => panic!("not staged: {other:?}"),
            }
        }
        fn on_disk(&self) -> Vec<(String, Vec<u8>)> {
            recovery::on_disk(&self.dir)
                .unwrap()
                .entries
                .into_iter()
                .map(|entry| (entry.id, entry.source))
                .collect()
        }
    }

    #[test]
    fn recovery_is_on_by_default_and_a_published_generation_is_listed_by_status() {
        let mut world = World::new();
        let status = world.status();
        assert!(status.enabled);
        assert_eq!(status.state, "ready");
        assert!(status.entries.is_empty());
        assert_eq!(
            world.write(&[doc("a", "caf\u{e9}\r\n")], &[]),
            CommitResult::Published { leftovers: 0 }
        );
        // A later launch (a fresh slot) sees the entry as undecided.
        world.inner = Inner::default();
        let status = world.status();
        assert_eq!(
            status.entries,
            [EntryMeta {
                id: "a".into(),
                name: "a.md".into(),
                bytes: 7,
                snapshot_ms: 7
            }]
        );
    }

    #[test]
    fn restore_reads_an_entry_back_exactly_and_nothing_while_off() {
        let mut world = World::new();
        world.status();
        world.write(&[doc("a", "caf\u{e9}\r\n"), doc("b", "two")], &[]);
        world.inner = Inner::default();
        world.status();
        assert_eq!(
            read_entry(&world.inner, world.flags, "a"),
            Some(RecoveredText {
                name: "a.md".into(),
                text: "caf\u{e9}\r\n".into()
            })
        );
        assert_eq!(read_entry(&world.inner, world.flags, "missing"), None);
        // Not ours (no lock) or turned off: nothing is read.
        assert_eq!(read_entry(&Inner::default(), world.flags, "a"), None);
        world.set(false);
        assert_eq!(read_entry(&world.inner, world.flags, "a"), None);
    }

    #[test]
    fn restore_never_opens_a_damaged_entry() {
        let mut world = World::new();
        world.status();
        world.write(&[doc("a", "intact"), doc("b", "will be damaged")], &[]);
        // Corrupt b's payload in place: same length, different bytes, so its digest fails.
        let mut corrupted = false;
        for path in fs::read_dir(&world.dir).unwrap().map(|e| e.unwrap().path()) {
            if path.extension().is_some_and(|x| x == "bin")
                && fs::read(&path).unwrap() == b"will be damaged"
            {
                fs::write(&path, b"WILL BE DAMAGED").unwrap();
                corrupted = true;
            }
        }
        assert!(corrupted);
        world.inner = Inner::default();
        let status = world.status();
        assert_eq!(status.damaged, 1);
        assert_eq!(read_entry(&world.inner, world.flags, "b"), None);
        assert!(read_entry(&world.inner, world.flags, "a").is_some());
    }

    #[test]
    fn an_abandoned_stage_leaves_the_previous_generation() {
        let mut world = World::new();
        world.status();
        world.write(&[doc("a", "kept")], &[]);
        let StageResult::Staged { stage } = world.stage(&[doc("a", "dropped")], &[]) else {
            panic!("not staged")
        };
        assert_eq!(
            commit_stage(&mut world.inner, stage, false),
            CommitResult::Abandoned
        );
        assert_eq!(world.on_disk(), [("a".to_owned(), b"kept".to_vec())]);
    }

    #[test]
    fn carried_entries_are_kept_with_their_bytes_and_others_are_dropped() {
        let mut world = World::new();
        world.status();
        world.write(&[doc("old", "from the crash"), doc("gone", "x")], &[]);
        world.write(&[doc("new", "typed now")], &["old"]);
        assert_eq!(
            world.on_disk(),
            [
                ("new".to_owned(), b"typed now".to_vec()),
                ("old".to_owned(), b"from the crash".to_vec())
            ]
        );
    }

    /// Held by another program is not damage: the copy is neither left out nor deleted.
    #[cfg(windows)]
    #[test]
    fn a_copy_that_cannot_be_opened_now_is_never_dropped() {
        use std::os::windows::fs::OpenOptionsExt;
        for prefix in ["p-", "manifest.json"] {
            let mut world = World::new();
            world.status();
            world.write(&[doc("old", "the only copy")], &[]);
            let path = fs::read_dir(&world.dir)
                .unwrap()
                .map(|item| item.unwrap().path())
                .find(|path| {
                    let name = path.file_name().unwrap().to_string_lossy().into_owned();
                    name.starts_with(prefix)
                })
                .unwrap();
            let hold = || {
                let mut options = fs::OpenOptions::new();
                options.read(true).share_mode(0).open(&path).unwrap()
            };
            world.inner = Inner::default();
            let held = hold();
            let status = world.status();
            let staged = world.stage(&[doc("new", "typed now")], &["old"]);
            if prefix == "p-" {
                // Counted, not offered, and carried into the next generation without being read.
                assert_eq!((status.state, status.damaged), ("ready", 1));
                assert_eq!(status.unreadable, ["old"]);
                let StageResult::Staged { stage } = staged else {
                    panic!("not staged: {staged:?}")
                };
                let committed = commit_stage(&mut world.inner, stage, true);
                assert_eq!(committed, CommitResult::Published { leftovers: 0 });
            } else {
                // Without the manifest nothing is known, so nothing is written or removed.
                assert_eq!((status.state, status.damaged), ("unavailable", 0));
                assert_eq!(staged, StageResult::Refused { code: "locked" });
            }
            drop(held);
            let old = ("old".to_owned(), b"the only copy".to_vec());
            assert!(world.on_disk().contains(&old), "{prefix}");
            assert_eq!(world.status().unreadable, [""; 0], "{prefix}");
        }
    }

    /// Another program can block a deletion: the next launch finishes it.
    #[cfg(windows)]
    #[test]
    fn a_discarded_copy_that_was_held_is_deleted_at_the_next_launch() {
        use std::os::windows::fs::OpenOptionsExt;
        let mut world = World::new();
        world.status();
        world.write(&[doc("old", "discarded text")], &[]);
        let payloads = |world: &World| -> Vec<PathBuf> {
            fs::read_dir(&world.dir)
                .unwrap()
                .map(|item| item.unwrap().path())
                .filter(|path| path.extension().is_some_and(|end| end == "bin"))
                .collect()
        };
        let mut options = fs::OpenOptions::new();
        let held = options
            .read(true)
            .share_mode(1)
            .open(&payloads(&world)[0])
            .unwrap();
        assert_eq!(
            world.write(&[], &[]),
            CommitResult::Published { leftovers: 1 }
        );
        drop(held);
        assert_eq!(payloads(&world).len(), 1);
        // A manifest that was never published goes too; a file that only looks like one stays.
        let unpublished = world.dir.join(format!("manifest.tmp-{}", "a".repeat(32)));
        let notes = world.dir.join("manifest.tmp-notes");
        fs::write(&unpublished, "{}").unwrap();
        fs::write(&notes, "not ours").unwrap();
        world.inner = Inner::default();
        assert!(world.status().entries.is_empty());
        assert!(payloads(&world).is_empty());
        assert!(!unpublished.exists() && notes.exists());

        // Without a manifest a launch pauses and deletes nothing: a backup may still be putting it back.
        world.write(&[doc("kept", "restored text")], &[]);
        let manifest = world.dir.join("manifest.json");
        let bytes = fs::read(&manifest).unwrap();
        fs::remove_file(&manifest).unwrap();
        world.inner = Inner::default();
        assert_eq!(world.status().state, "unavailable");
        for last in [false, true] {
            let refused = stage_documents(
                Some(&world.dir),
                &mut world.inner,
                world.flags,
                0,
                &[],
                &[],
                last,
            );
            assert_eq!(refused, StageResult::Refused { code: "locked" });
        }
        fs::write(&manifest, bytes).unwrap();
        assert_eq!(world.status().entries.len(), 1);
        assert_eq!(
            world.on_disk(),
            [("kept".to_owned(), b"restored text".to_vec())]
        );
    }

    #[test]
    fn turning_off_revokes_first_then_deletes_and_verifies() {
        let mut world = World::new();
        world.status();
        world.write(&[doc("a", "text")], &[]);
        let StageResult::Staged { stage } = world.stage(&[doc("a", "late")], &[]) else {
            panic!("not staged")
        };
        let status = world.set(false);
        assert!(!status.enabled);
        assert_eq!(status.state, "off");
        // "Off, deleting" was persisted before anything was removed, then "deleting" cleared.
        assert_eq!(
            world.saved,
            [
                Flags {
                    off: true,
                    notice_seen: false,
                    deleting: true
                },
                Flags {
                    off: true,
                    notice_seen: false,
                    deleting: false
                }
            ]
        );
        assert!(!world.dir.exists(), "the folder is gone");
        // A late commit from before cannot recreate anything.
        assert_eq!(
            commit_stage(&mut world.inner, stage, true),
            CommitResult::Stale
        );
        assert!(!world.dir.exists());
        // And nothing can be staged while off.
        assert_eq!(
            world.stage(&[doc("a", "x")], &[]),
            StageResult::Refused { code: "off" }
        );
    }

    #[test]
    fn an_interrupted_deletion_resumes_before_anything_is_admitted() {
        let mut world = World::new();
        world.status();
        world.write(&[doc("a", "text")], &[]);
        // As if the process died after persisting "off, deleting" and before deleting.
        world.inner = Inner::default();
        world.flags = Flags {
            off: true,
            notice_seen: true,
            deleting: true,
        };
        let status = world.status();
        assert_eq!(status.state, "off");
        assert!(!world.dir.exists());
        assert!(!world.flags.deleting);
        // Turning it back on starts an empty folder.
        let status = world.set(true);
        assert_eq!(status.state, "ready");
        assert!(status.entries.is_empty());
    }

    /// Otherwise the next start would delete the copies made after turning it on again.
    #[test]
    fn a_finished_deletion_that_cannot_be_stored_admits_nothing() {
        let mut world = World::new();
        world.flags.deleting = true;
        let status = status_of(
            Some(&world.dir),
            &mut world.inner,
            &mut world.flags,
            true,
            &mut |_| false,
        );
        assert_eq!(status.state, "deletion-failed");
        let refused = StageResult::Refused { code: "off" };
        assert_eq!(world.stage(&[doc("a", "x")], &[]), refused);
        assert_eq!(world.status().state, "ready");
        // The same while recovery is off, and then turned on.
        world.set(false);
        world.flags.deleting = true;
        for enabled in [false, true] {
            let state = set_enabled(
                Some(&world.dir),
                &mut world.inner,
                &mut world.flags,
                enabled,
                &mut |_| false,
            )
            .state;
            let expected = if enabled { "deletion-failed" } else { "off" };
            assert_eq!((state, world.flags.deleting), (expected, true));
        }
    }

    /// A page reload, or a manifest that was away for a moment, must not make the app forget which one is newest.
    #[test]
    fn an_older_manifest_put_back_is_refused_across_a_reload() {
        let mut world = World::new();
        world.status();
        let manifest = world.dir.join("manifest.json");
        world.write(&[doc("a", "first")], &[]);
        let old = fs::read(&manifest).unwrap();
        world.write(&[doc("a", "first"), doc("b", "second")], &[]);
        assert_eq!(world.status().entries.len(), 2);
        let new = fs::read(&manifest).unwrap();
        for away in [false, true] {
            if away {
                fs::remove_file(&manifest).unwrap();
                assert_eq!(world.status().state, "unavailable");
            }
            fs::write(&manifest, &old).unwrap();
            assert_eq!(world.status().state, "unavailable");
            fs::write(&manifest, &new).unwrap();
            assert_eq!(world.status().entries.len(), 2);
        }
    }

    #[test]
    fn a_stage_from_an_older_epoch_is_refused() {
        let mut world = World::new();
        world.status();
        let old = world.inner.epoch;
        world.set(false);
        world.set(true);
        let result = stage_documents(
            Some(&world.dir),
            &mut world.inner,
            world.flags,
            old,
            &[doc("a", "x")],
            &[],
            false,
        );
        assert_eq!(result, StageResult::Refused { code: "stale" });
    }

    #[test]
    fn an_ordinary_stage_after_the_clean_exit_stage_is_refused_and_never_replaces_it() {
        let mut world = World::new();
        world.status();
        world.write(&[doc("a", "this run")], &[]);
        let epoch = world.inner.epoch;
        let last = stage_documents(
            Some(&world.dir),
            &mut world.inner,
            world.flags,
            epoch,
            &[],
            &[],
            true,
        );
        let StageResult::Staged { stage } = last else {
            panic!("not staged: {last:?}")
        };
        // An ordinary stage still in flight from before the exit arrives late.
        let late = stage_documents(
            Some(&world.dir),
            &mut world.inner,
            world.flags,
            epoch,
            &[doc("a", "late")],
            &[],
            false,
        );
        assert_eq!(late, StageResult::Refused { code: "stale" });
        assert!(matches!(
            commit_stage(&mut world.inner, stage, true),
            CommitResult::Published { .. }
        ));
        assert!(world.on_disk().is_empty());
    }

    #[test]
    fn a_folder_another_process_holds_is_paused_and_never_deleted() {
        let mut world = World::new();
        world.status();
        world.write(&[doc("a", "text")], &[]);
        // A second process: its own slot, the same folder.
        let mut second = Inner::default();
        let mut flags = Flags::default();
        let status = status_of(Some(&world.dir), &mut second, &mut flags, true, &mut |_| {
            true
        });
        assert_eq!(status.state, "locked");
        let status = set_enabled(
            Some(&world.dir),
            &mut second,
            &mut flags,
            false,
            &mut |_| true,
        );
        assert_eq!(status.state, "deletion-failed");
        assert!(!status.enabled);
        assert_eq!(world.on_disk(), [("a".to_owned(), b"text".to_vec())]);
    }

    #[test]
    fn a_folder_that_cannot_be_looked_at_is_not_called_deleted() {
        // A name the system refuses stands in for a folder it denies access to.
        let status = set_enabled(
            Some(Path::new("recovery\0")),
            &mut Inner::default(),
            &mut Flags::default(),
            false,
            &mut |_| true,
        );
        assert_eq!(status.state, "deletion-failed");
    }

    #[test]
    fn a_generation_over_a_bound_is_refused_as_capacity() {
        let mut world = World::new();
        world.status();
        let docs: Vec<StageDocument> = (0..33).map(|n| doc(&format!("d{n}"), "x")).collect();
        let refused = StageResult::Refused { code: "capacity" };
        assert_eq!(world.stage(&docs, &[]), refused);
        // Entries carried on count too: 32 documents and 25,000,000 bytes in all.
        world.write(&docs[..32], &[]);
        let carried: Vec<String> = (0..32).map(|n| format!("d{n}")).collect();
        let carried: Vec<&str> = carried.iter().map(String::as_str).collect();
        assert_eq!(world.stage(&docs[32..], &carried), refused);
        assert!(matches!(
            world.stage(&docs[32..], &carried[1..]),
            StageResult::Staged { .. }
        ));
        let half = "x".repeat(12_500_001);
        world.write(&[doc("large", &half)], &[]);
        assert_eq!(world.stage(&[doc("other", &half)], &["large"]), refused);
        assert!(matches!(
            world.stage(&[doc("other", &half[2..])], &["large"]),
            StageResult::Staged { .. }
        ));
    }
}
