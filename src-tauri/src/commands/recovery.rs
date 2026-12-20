//! Crash-recovery commands (#197, slice R3 of docs/design/RECOVERY_IMPLEMENTATION_PLAN.md).
//!
//! The webview decides *what* to keep and *when* (`src/desktop/recovery/policy.ts`); this
//! module owns *where* and *whether*. It keeps the setting in `recovery.json` beside
//! `library.json`, holds the exclusive lock on the recovery directory for this process, and
//! writes each generation in two steps: [`recovery_stage`] writes and flushes the payloads, the
//! webview asks its policy whether that generation still stands, and [`recovery_publish`]
//! publishes or abandons it. An epoch, bumped by every start and every turn-off, rejects a
//! late stage or publish from before. The webview never sends a path: entries carry an opaque
//! id, a display name and the source text, and the directory is fixed here.
//!
//! While the setting is off nothing here creates the directory or writes document bytes;
//! turning it off revokes the epoch first, then deletes the directory and checks that it is
//! gone. A turn-off interrupted by a crash finishes at the next start.

use std::fs;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use crate::recovery::{self, EntryInput, ManifestState, RecoveryError, RecoveryLock, Staged};
use crate::DesktopState;

const SETTINGS_FILE: &str = "recovery.json";
const DIRECTORY: &str = "recovery";
const SETTINGS_VERSION: u32 = 1;
/// The settings file is a few dozen bytes; anything larger is not ours.
const MAX_SETTINGS_BYTES: u64 = 4096;

/// What `recovery.json` holds: the switch and whether the one-time notice was answered.
/// Never a path, a name or document text.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SettingsFile {
    version: u32,
    off: bool,
    notice_seen: bool,
}

/// The setting as read. A missing file means the default: on, notice not yet shown (owner
/// decision 1, 2026-12-20). An unreadable or unknown file keeps recovery off without deleting
/// anything, so a damaged file can neither turn recovery on nor destroy kept copies.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Setting {
    Default,
    Stored(SettingsFile),
    Unreadable,
}

impl Setting {
    fn enabled(self) -> bool {
        match self {
            Setting::Default => true,
            Setting::Stored(file) => !file.off,
            Setting::Unreadable => false,
        }
    }

    fn notice_seen(self) -> bool {
        match self {
            Setting::Default => false,
            Setting::Stored(file) => file.notice_seen,
            Setting::Unreadable => true,
        }
    }

    /// Only an explicit, readable "off" asks for the directory to be deleted.
    fn explicitly_off(self) -> bool {
        matches!(self, Setting::Stored(SettingsFile { off: true, .. }))
    }
}

/// The paths this module uses, fixed from the app's local data folder.
#[derive(Debug, Clone)]
pub(crate) struct RecoveryPaths {
    settings: PathBuf,
    dir: PathBuf,
}

impl RecoveryPaths {
    pub(crate) fn under(data: &Path) -> RecoveryPaths {
        RecoveryPaths {
            settings: data.join(SETTINGS_FILE),
            dir: data.join(DIRECTORY),
        }
    }

    fn read_setting(&self) -> Setting {
        let file = match fs::File::open(&self.settings) {
            Ok(file) => file,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Setting::Default,
            Err(_) => return Setting::Unreadable,
        };
        let mut bytes = Vec::new();
        if file
            .take(MAX_SETTINGS_BYTES + 1)
            .read_to_end(&mut bytes)
            .is_err()
            || bytes.len() as u64 > MAX_SETTINGS_BYTES
        {
            return Setting::Unreadable;
        }
        match serde_json::from_slice::<SettingsFile>(&bytes) {
            Ok(file) if file.version == SETTINGS_VERSION => Setting::Stored(file),
            _ => Setting::Unreadable,
        }
    }

    fn write_setting(&self, file: SettingsFile) -> io::Result<()> {
        use std::io::Write;
        let parent = self.settings.parent().ok_or(io::ErrorKind::InvalidInput)?;
        fs::create_dir_all(parent)?;
        let mut temporary = tempfile::Builder::new()
            .prefix(".recovery-")
            .tempfile_in(parent)?;
        temporary.write_all(&serde_json::to_vec(&file).map_err(io::Error::other)?)?;
        temporary.as_file().sync_all()?;
        temporary
            .persist(&self.settings)
            .map_err(|error| error.error)?;
        Ok(())
    }
}

/// One process's recovery state: the lock while it writes, the epoch and at most one staged
/// generation.
#[derive(Default)]
pub(crate) struct Recovery {
    lock: Option<RecoveryLock>,
    epoch: u64,
    stage_sequence: u64,
    staged: Option<(u64, u64, Staged)>,
}

pub(crate) type RecoverySlot = Mutex<Recovery>;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SettingView {
    enabled: bool,
    notice_seen: bool,
    /// False when the change could not be written, so it lasts only until MDviewer closes.
    persisted: bool,
    /// After a turn-off: whether the directory is gone ("done") or still there ("failed").
    deletion: Deletion,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum Deletion {
    None,
    Done,
    Failed,
}

/// An entry already on disk, as the webview's policy needs it: its id and size. No name, text
/// or path; the restore panel (R4) reads those separately.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KeptEntry {
    id: String,
    bytes: u64,
    snapshot_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "state", rename_all = "kebab-case")]
pub(crate) enum StartView {
    /// The setting is off; `deletion` reports a turn-off finished from an earlier run.
    Off {
        deletion: Deletion,
    },
    /// Recovery cannot write in this process; `reason` says why.
    Paused {
        reason: Paused,
    },
    Ready {
        epoch: u64,
        entries: Vec<KeptEntry>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum Paused {
    /// Another MDviewer process holds the directory.
    LockHeld,
    /// Kept copies are damaged, or written by a newer MDviewer; nothing is written over them.
    Damaged,
    /// The directory could not be opened or read.
    Failed,
}

/// One document to keep, as the webview sends it.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DocumentIn {
    id: String,
    name: String,
    snapshot_ms: u64,
    text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Published {
    published: bool,
    /// Old files that could not be removed yet (held open, say); a later write retries.
    leftovers: usize,
}

/// Errors the webview tells apart. Messages never include document text or names.
pub(crate) const STALE: &str = "stale";
pub(crate) const CAPACITY: &str = "capacity";
pub(crate) const DAMAGED: &str = "damaged";
pub(crate) const FAILED: &str = "failed";

impl Recovery {
    /// Read the setting. Touches no recovery file.
    pub(crate) fn setting(&self, paths: &RecoveryPaths) -> SettingView {
        let setting = paths.read_setting();
        SettingView {
            enabled: setting.enabled(),
            notice_seen: setting.notice_seen(),
            persisted: true,
            deletion: Deletion::None,
        }
    }

    /// Change the setting. Turning it off revokes the epoch and abandons any staged generation
    /// first, writes "off" so an interrupted deletion resumes at the next start, then deletes
    /// the directory and checks that it is gone.
    pub(crate) fn set(
        &mut self,
        paths: &RecoveryPaths,
        enabled: Option<bool>,
        notice_seen: Option<bool>,
    ) -> SettingView {
        let current = paths.read_setting();
        let mut next = SettingsFile {
            version: SETTINGS_VERSION,
            off: !current.enabled(),
            notice_seen: current.notice_seen(),
        };
        if let Some(enabled) = enabled {
            next.off = !enabled;
            // Choosing either way answers the one-time notice too.
            next.notice_seen = true;
        }
        if let Some(seen) = notice_seen {
            next.notice_seen = next.notice_seen || seen;
        }
        let mut deletion = Deletion::None;
        if next.off {
            self.revoke();
        }
        let persisted = paths.write_setting(next).is_ok();
        if enabled == Some(false) {
            deletion = self.delete_directory(paths);
        }
        SettingView {
            enabled: !next.off,
            notice_seen: next.notice_seen,
            persisted,
            deletion,
        }
    }

    /// Start writing in this process: take the lock and list what is already kept. While the
    /// setting is off this only finishes a turn-off an earlier run could not complete.
    pub(crate) fn start(&mut self, paths: &RecoveryPaths) -> StartView {
        let setting = paths.read_setting();
        if !setting.enabled() {
            self.revoke();
            let deletion = if setting.explicitly_off() && present(&paths.dir) {
                self.delete_directory(paths)
            } else {
                Deletion::None
            };
            return StartView::Off { deletion };
        }
        self.revoke();
        if self.lock.is_none() {
            match RecoveryLock::acquire(&paths.dir) {
                Ok(lock) => self.lock = Some(lock),
                Err(RecoveryError::LockHeld) => {
                    return StartView::Paused {
                        reason: Paused::LockHeld,
                    }
                }
                Err(_) => {
                    return StartView::Paused {
                        reason: Paused::Failed,
                    }
                }
            }
        }
        let found = match recovery::enumerate(&paths.dir) {
            Ok(found) => found,
            Err(_) => {
                return StartView::Paused {
                    reason: Paused::Failed,
                }
            }
        };
        if !found.damaged.is_empty()
            || matches!(
                found.manifest,
                ManifestState::Damaged | ManifestState::UnknownVersion(_)
            )
        {
            return StartView::Paused {
                reason: Paused::Damaged,
            };
        }
        StartView::Ready {
            epoch: self.epoch,
            entries: found
                .entries
                .iter()
                .map(|entry| KeptEntry {
                    id: entry.id.clone(),
                    bytes: entry.source.len() as u64,
                    snapshot_ms: entry.snapshot_ms,
                })
                .collect(),
        }
    }

    /// Write and flush one generation's payloads: `documents` from the webview and `carried`
    /// entries copied unchanged from the published generation. Returns a stage id for
    /// [`Recovery::publish`]. Replaces (and removes) any generation still staged.
    pub(crate) fn stage(
        &mut self,
        paths: &RecoveryPaths,
        epoch: u64,
        documents: &[DocumentIn],
        carried: &[String],
    ) -> Result<u64, &'static str> {
        if epoch != self.epoch || !paths.read_setting().enabled() {
            return Err(STALE);
        }
        let lock = self.lock.as_ref().ok_or(STALE)?;
        if let Some((_, _, staged)) = self.staged.take() {
            let _ = recovery::abandon(lock, staged);
        }
        let kept = if carried.is_empty() {
            Vec::new()
        } else {
            let found = recovery::enumerate(lock.dir()).map_err(|_| FAILED)?;
            if !found.damaged.is_empty() {
                return Err(DAMAGED);
            }
            let mut kept = Vec::with_capacity(carried.len());
            for id in carried {
                let entry = found
                    .entries
                    .iter()
                    .find(|entry| &entry.id == id)
                    .ok_or(DAMAGED)?;
                kept.push(entry.clone());
            }
            kept
        };
        let mut entries: Vec<EntryInput<'_>> = documents
            .iter()
            .map(|doc| EntryInput {
                id: &doc.id,
                name: &doc.name,
                snapshot_ms: doc.snapshot_ms,
                source: doc.text.as_bytes(),
            })
            .collect();
        entries.extend(kept.iter().map(|entry| EntryInput {
            id: &entry.id,
            name: &entry.name,
            snapshot_ms: entry.snapshot_ms,
            source: &entry.source,
        }));
        let staged = recovery::stage(lock, &entries).map_err(|error| match error {
            RecoveryError::TooManyEntries(_)
            | RecoveryError::TooManyBytes(_)
            | RecoveryError::DiskCapExceeded { .. } => CAPACITY,
            RecoveryError::UnknownVersion(_) => DAMAGED,
            _ => FAILED,
        })?;
        self.stage_sequence += 1;
        self.staged = Some((self.stage_sequence, epoch, staged));
        Ok(self.stage_sequence)
    }

    /// Publish (`publish`) or abandon a staged generation. A stage from an older epoch, or one
    /// replaced since, is never published. `finish` marks the clean-exit generation: when it
    /// keeps nothing, the directory is deleted instead, and the lock is released either way.
    pub(crate) fn publish(
        &mut self,
        paths: &RecoveryPaths,
        epoch: u64,
        stage: u64,
        publish: bool,
        finish: bool,
    ) -> Result<Published, &'static str> {
        let current = matches!(self.staged, Some((id, at, _)) if id == stage && at == epoch);
        if !current {
            return Err(STALE);
        }
        let Some((_, _, staged)) = self.staged.take() else {
            return Err(STALE);
        };
        let lock = self.lock.as_ref().ok_or(STALE)?;
        let live = epoch == self.epoch && paths.read_setting().enabled();
        if !publish || !live {
            let _ = recovery::abandon(lock, staged);
            return if live {
                Ok(Published {
                    published: false,
                    leftovers: 0,
                })
            } else {
                Err(STALE)
            };
        }
        if finish && staged.is_empty() {
            let _ = recovery::abandon(lock, staged);
            return match self.delete_directory(paths) {
                Deletion::Done | Deletion::None => Ok(Published {
                    published: true,
                    leftovers: 0,
                }),
                Deletion::Failed => Err(FAILED),
            };
        }
        let result = recovery::publish(lock, staged);
        if finish {
            // Nothing may write after the clean-exit generation.
            self.epoch += 1;
            self.lock = None;
        }
        match result {
            Ok(written) => Ok(Published {
                published: true,
                leftovers: written.leftovers.len(),
            }),
            Err(RecoveryError::TooManyEntries(_)) | Err(RecoveryError::TooManyBytes(_)) => {
                Err(CAPACITY)
            }
            Err(_) => Err(FAILED),
        }
    }

    /// Reject every later stage and publish from before, and drop a staged generation.
    fn revoke(&mut self) {
        self.epoch += 1;
        if let Some((_, _, staged)) = self.staged.take() {
            if let Some(lock) = &self.lock {
                let _ = recovery::abandon(lock, staged);
            }
        }
    }

    /// Delete every recovery file and the directory itself, then check that it is gone. Needs
    /// the lock: a directory another process holds is never deleted from under it.
    fn delete_directory(&mut self, paths: &RecoveryPaths) -> Deletion {
        self.revoke();
        if !present(&paths.dir) {
            self.lock = None;
            return Deletion::Done;
        }
        let lock = match self.lock.take() {
            Some(lock) => lock,
            None => match RecoveryLock::acquire(&paths.dir) {
                Ok(lock) => lock,
                Err(_) => return Deletion::Failed,
            },
        };
        if recovery::delete_all(&lock).is_err() {
            return Deletion::Failed;
        }
        drop(lock);
        // Only the lock file is left; remove it, then the empty directory.
        let _ = fs::remove_file(paths.dir.join("recovery.lock"));
        let _ = fs::remove_dir(&paths.dir);
        if present(&paths.dir) {
            Deletion::Failed
        } else {
            Deletion::Done
        }
    }
}

fn present(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok()
}

fn paths(app: &AppHandle) -> Result<RecoveryPaths, String> {
    app.path()
        .app_local_data_dir()
        .map(|data| RecoveryPaths::under(&data))
        .map_err(|_| FAILED.to_string())
}

/// Run `act` on this process's recovery state off the UI thread.
async fn with_recovery<T: Send + 'static>(
    app: AppHandle,
    act: impl FnOnce(&mut Recovery, &RecoveryPaths) -> T + Send + 'static,
) -> Result<T, String> {
    let paths = paths(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<DesktopState>();
        let mut recovery = state
            .recovery
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        act(&mut recovery, &paths)
    })
    .await
    .map_err(|_| FAILED.to_string())
}

/// Read or change **Keep recovery copies of unsaved edits**. `enabled: false` deletes every
/// kept copy and reports whether the directory is gone.
#[tauri::command]
pub(crate) async fn recovery_setting(
    app: AppHandle,
    enabled: Option<bool>,
    notice_seen: Option<bool>,
) -> Result<SettingView, String> {
    with_recovery(app, move |recovery, paths| {
        if enabled.is_none() && notice_seen.is_none() {
            recovery.setting(paths)
        } else {
            recovery.set(paths, enabled, notice_seen)
        }
    })
    .await
}

/// Take the lock and list kept entries (ids and sizes only), or finish an interrupted turn-off.
#[tauri::command]
pub(crate) async fn recovery_start(app: AppHandle) -> Result<StartView, String> {
    with_recovery(app, |recovery, paths| recovery.start(paths)).await
}

/// Write one generation's payloads; nothing is published until `recovery_publish`.
#[tauri::command]
pub(crate) async fn recovery_stage(
    app: AppHandle,
    epoch: u64,
    documents: Vec<DocumentIn>,
    carried: Vec<String>,
) -> Result<u64, String> {
    with_recovery(app, move |recovery, paths| {
        recovery
            .stage(paths, epoch, &documents, &carried)
            .map_err(str::to_string)
    })
    .await?
}

/// Publish or abandon the staged generation the policy just ruled on.
#[tauri::command]
pub(crate) async fn recovery_publish(
    app: AppHandle,
    epoch: u64,
    stage: u64,
    publish: bool,
    finish: bool,
) -> Result<Published, String> {
    with_recovery(app, move |recovery, paths| {
        recovery
            .publish(paths, epoch, stage, publish, finish)
            .map_err(str::to_string)
    })
    .await?
}

#[cfg(test)]
#[path = "recovery_tests.rs"]
mod tests;
