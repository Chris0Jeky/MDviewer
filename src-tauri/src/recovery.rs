//! Crash-recovery store, slice R1 (#197, docs/design/RECOVERY_IMPLEMENTATION_PLAN.md).
//!
//! One app-owned directory holds the latest *generation* of recovery copies: a versioned
//! `manifest.json` plus one payload file per entry under a random name. A generation is
//! written as payloads first (each flushed), then the manifest is published atomically by
//! renaming a flushed temporary over it, so a crash at any point leaves either the previous
//! generation or the new one, never a mix. Reading trusts nothing in the directory: the
//! manifest and every payload are read through bounds that do not depend on the manifest's
//! own sizes, links and reparse points are refused, and a damaged entry is reported without
//! hiding the others. Writing and deleting need a [`RecoveryLock`], an exclusive lock on the
//! directory, so a second process can never write or delete under the first.
//!
//! R3 (`commands/recovery.rs`) drives it behind the Keep recovery copies setting: stage,
//! then publish or abandon as the admission policy decides. Retention is never automatic:
//! entries carry their snapshot time and are deleted only on request.
#![allow(dead_code)] // Entry names, sources and damage details are read by R4's restore UI.

use std::cell::Cell;
use std::collections::HashSet;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// Manifest format version; any other value is reported as damaged, never guessed at.
pub const FORMAT_VERSION: u32 = 1;
/// Documents in one generation (RECOVERY.md "Storage bounds").
pub const MAX_ENTRIES: usize = 32;
/// Source bytes in one generation, all entries together.
pub const MAX_GENERATION_BYTES: u64 = 25_000_000;
/// Bytes the directory may hold on disk, temporary and leftover files included.
pub const MAX_DISK_BYTES: u64 = 80 * 1024 * 1024;
/// Longest display name kept, in UTF-8 bytes.
pub const MAX_NAME_BYTES: usize = 1024;
/// Largest manifest read. 32 entries with the longest names and ids fit well inside it.
pub const MAX_MANIFEST_BYTES: u64 = 256 * 1024;
/// Longest entry id, in ASCII characters.
pub const MAX_ID_LEN: usize = 64;

const MANIFEST: &str = "manifest.json";
const LOCK: &str = "recovery.lock";
const PAYLOAD_PREFIX: &str = "p-";
const PAYLOAD_SUFFIX: &str = ".bin";
const TEMP_PREFIX: &str = "manifest.tmp-";

#[derive(Debug)]
pub enum RecoveryError {
    /// Another process (or another handle in this one) holds the directory lock.
    LockHeld,
    /// The directory, or a file in it, is a link or reparse point; nothing was read or deleted.
    LinkRefused(PathBuf),
    /// A generation over a bound was refused before anything was written.
    TooManyEntries(usize),
    TooManyBytes(u64),
    DiskCapExceeded {
        needed: u64,
        cap: u64,
    },
    InvalidEntry(String),
    /// The published manifest has a format this build does not know (a newer build wrote it,
    /// then the app was rolled back). Nothing is written over it, so its entries survive.
    UnknownVersion(u32),
    /// The new manifest was renamed into place but the directory could not be flushed, so it
    /// may not survive a power cut. Nothing was collected; the previous files are still there.
    NotDurable {
        generation: u64,
    },
    /// Delete-all could not remove everything; the remaining names are listed.
    NotDeleted(Vec<String>),
    /// Something in the directory is not a file this store writes (a folder, say).
    Unexpected(PathBuf),
    Io(io::Error),
}

impl From<io::Error> for RecoveryError {
    fn from(error: io::Error) -> Self {
        RecoveryError::Io(error)
    }
}

/// One document to keep: an opaque id from the caller (never a path or a token), its display
/// name, its snapshot time in Unix milliseconds and its source bytes.
pub struct EntryInput<'a> {
    pub id: &'a str,
    pub name: &'a str,
    pub snapshot_ms: u64,
    pub source: &'a [u8],
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ManifestEntry {
    id: String,
    name: String,
    snapshot_ms: u64,
    file: String,
    length: u64,
    sha256: String,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    version: u32,
    generation: u64,
    entries: Vec<ManifestEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecoveredEntry {
    pub id: String,
    pub name: String,
    pub snapshot_ms: u64,
    pub source: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Damage {
    Truncated,
    LengthMismatch,
    DigestMismatch,
    DuplicateId,
    BadName,
    OverBound,
    Link,
    Missing,
    /// There, but the system would not open or read it now (held by another program, access denied).
    Unreadable,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DamagedEntry {
    pub id: String,
    pub name: String,
    pub damage: Damage,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ManifestState {
    /// No manifest: nothing has been kept.
    Empty,
    Valid {
        generation: u64,
    },
    /// Unreadable, over the bound, not JSON, a link, or the wrong shape.
    Damaged,
    UnknownVersion(u32),
}

#[derive(Debug)]
pub struct Enumeration {
    pub manifest: ManifestState,
    pub entries: Vec<RecoveredEntry>,
    pub damaged: Vec<DamagedEntry>,
}

/// The exclusive lock on the recovery directory. Writing and deleting take it by reference,
/// so they cannot run without it; dropping it releases the lock.
pub struct RecoveryLock {
    dir: PathBuf,
    /// The generation last read or published under this lock. Nobody else publishes meanwhile, so an
    /// older manifest was put back (by a backup, say): it is not written over, and nothing is
    /// collected by it.
    generation: Cell<u64>,
    _file: File,
}

impl RecoveryLock {
    /// Create the directory if needed and lock it. Fails with [`RecoveryError::LockHeld`]
    /// while any other handle holds the lock, and refuses a linked directory.
    pub fn acquire(dir: &Path) -> Result<RecoveryLock, RecoveryError> {
        Self::acquire_within(dir, &mut Patience::short())
    }

    pub fn acquire_within(
        dir: &Path,
        patience: &mut Patience,
    ) -> Result<RecoveryLock, RecoveryError> {
        if fs::symlink_metadata(dir).is_err() {
            fs::create_dir_all(dir)?;
        }
        refuse_linked_dir(dir)?;
        let path = dir.join(LOCK);
        if let Ok(metadata) = fs::symlink_metadata(&path) {
            if is_link(&metadata) || !metadata.is_file() {
                return Err(RecoveryError::LinkRefused(path));
            }
        }
        let mut options = OpenOptions::new();
        options.read(true).write(true).create(true).truncate(false);
        no_follow(&mut options);
        let file = while_held(patience, || options.open(&path))?;
        if !opened_regular(&file, &path) {
            return Err(RecoveryError::LinkRefused(path));
        }
        match file.try_lock() {
            Ok(()) => Ok(RecoveryLock {
                dir: dir.to_path_buf(),
                generation: Cell::new(0),
                _file: file,
            }),
            Err(fs::TryLockError::WouldBlock) => Err(RecoveryError::LockHeld),
            Err(fs::TryLockError::Error(error)) => Err(RecoveryError::Io(error)),
        }
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// The generation this lock knows; [`RecoveryLock::remember`] hands it to the next lock.
    pub fn generation(&self) -> u64 {
        self.generation.get()
    }

    pub fn remember(&self, generation: u64) {
        self.generation.set(generation);
    }

    /// The published manifest; an error when the one this lock knows is gone or an older one is there.
    /// It may come back, so nothing is written meanwhile.
    fn manifest(&self) -> io::Result<(ManifestState, Option<Manifest>)> {
        self.manifest_within(&mut Patience::short())
    }

    fn manifest_within(
        &self,
        patience: &mut Patience,
    ) -> io::Result<(ManifestState, Option<Manifest>)> {
        let read = read_manifest(&self.dir, patience)?;
        if read.0 == ManifestState::Empty && self.generation.get() > 0 {
            return Err(io::ErrorKind::NotFound.into());
        }
        if let ManifestState::Valid { generation } = read.0 {
            if generation < self.generation.get() {
                return Err(io::ErrorKind::NotFound.into());
            }
            self.generation.set(generation);
        }
        Ok(read)
    }
}

/// A published generation, and the files of earlier ones that could not be removed yet.
#[derive(Debug, PartialEq, Eq)]
pub struct Written {
    pub generation: u64,
    /// Unreferenced files left behind (held open, say). They still count against the disk
    /// cap and the next write or [`delete_all`] tries again; the caller can report them.
    pub leftovers: Vec<String>,
}

/// Write a new generation and publish it atomically and durably, then remove the files the
/// previous one used. Every bound is checked before anything is written, and a manifest of an
/// unknown version is never written over. Any error other than
/// [`RecoveryError::NotDurable`] means the previous generation is still the one [`enumerate`]
/// returns. Once the manifest is published and flushed the result is `Ok`, and cleanup that
/// could not finish is reported in [`Written::leftovers`]. Old files are collected only when
/// the previous manifest was valid (or there was none): after a damaged one, nothing is known
/// to be unreferenced, so its files stay until [`delete_all`].
pub fn write_generation(
    lock: &RecoveryLock,
    entries: &[EntryInput<'_>],
) -> Result<Written, RecoveryError> {
    let staged = stage(lock, entries, &[])?;
    publish(lock, staged)
}

/// A generation whose payloads are written and flushed but whose manifest is not yet
/// published. The writer (R3) stages, asks the admission policy whether the generation is
/// still current, then calls [`publish`] or [`abandon`].
pub struct StagedGeneration {
    staged: Staged,
    previous: ManifestState,
}

/// Check every bound and write the payloads of a generation; nothing is published yet. The published
/// entries named in `carried` stay exactly as they are, files included, without being read: another
/// program holding one can neither stop the write nor cost the text.
pub fn stage(
    lock: &RecoveryLock,
    entries: &[EntryInput<'_>],
    carried: &[String],
) -> Result<StagedGeneration, RecoveryError> {
    let (staged, previous) = stage_payloads(lock, entries, carried)?;
    Ok(StagedGeneration { staged, previous })
}

/// Publish a staged generation atomically and durably (see [`write_generation`]).
pub fn publish(lock: &RecoveryLock, staged: StagedGeneration) -> Result<Written, RecoveryError> {
    // Gone or replaced since the stage: it may come back, so it is not written over.
    let mut patience = Patience::to_write();
    if let Err(error) = lock.manifest_within(&mut patience) {
        abandon(lock, staged);
        return Err(report("reading the list", error).into());
    }
    let generation = publish_manifest(lock, staged.staged, &mut patience)?;
    let leftovers = match staged.previous {
        ManifestState::Valid { .. } | ManifestState::Empty => collect_garbage(lock),
        ManifestState::Damaged | ManifestState::UnknownVersion(_) => Vec::new(),
    };
    Ok(Written {
        generation,
        leftovers,
    })
}

/// Drop a staged generation: remove its payloads, returning those that could not be removed
/// (they are unreferenced and the next published write collects them).
pub fn abandon(lock: &RecoveryLock, staged: StagedGeneration) -> Vec<String> {
    let dir = lock.dir();
    let mut leftovers = staged.staged.written;
    leftovers.retain(|file| fs::remove_file(dir.join(file)).is_err());
    leftovers
}

/// A generation whose payloads are written and flushed but not yet published.
struct Staged {
    generation: u64,
    entries: Vec<ManifestEntry>,
    /// The payload files this stage created; the others belong to the published generation.
    written: Vec<String>,
}

fn stage_payloads(
    lock: &RecoveryLock,
    entries: &[EntryInput<'_>],
    carried: &[String],
) -> Result<(Staged, ManifestState), RecoveryError> {
    let dir = lock.dir();
    refuse_linked_dir(dir)?;
    // A newer build's manifest (a rollback) is left alone with all of its payloads.
    let mut patience = Patience::to_write();
    let (mut previous, published) = lock
        .manifest_within(&mut patience)
        .map_err(|error| report("reading the list", error))?;
    if let ManifestState::UnknownVersion(version) = previous {
        return Err(RecoveryError::UnknownVersion(version));
    }
    let published = published.map_or_else(Vec::new, |manifest| manifest.entries);
    // The manifest that named an undecided copy is gone. It may come back, so nothing is collected
    // or written over it: that would drop the copy.
    if carried
        .iter()
        .any(|id| !published.iter().any(|entry| entry.id == *id))
    {
        return Err(io::Error::from(io::ErrorKind::NotFound).into());
    }
    // A payload that is missing now stays listed too: it may come back as well.
    let kept: Vec<ManifestEntry> = published
        .iter()
        .filter(|entry| {
            carried.contains(&entry.id)
                && valid_id(&entry.id)
                && valid_payload_name(&entry.file)
                && entry.name.len() <= MAX_NAME_BYTES
        })
        .cloned()
        .collect();
    let count = entries.len() + kept.len();
    if count > MAX_ENTRIES {
        return Err(RecoveryError::TooManyEntries(count));
    }
    let new: u64 = entries.iter().map(|entry| entry.source.len() as u64).sum();
    let total = kept
        .iter()
        .fold(new, |sum, entry| sum.saturating_add(entry.length));
    if total > MAX_GENERATION_BYTES {
        return Err(RecoveryError::TooManyBytes(total));
    }
    let mut ids = HashSet::new();
    for entry in &kept {
        if !ids.insert(entry.id.as_str()) {
            return Err(RecoveryError::InvalidEntry(format!(
                "duplicate id {:?}",
                entry.id
            )));
        }
    }
    for entry in entries {
        if !valid_id(entry.id) || !ids.insert(entry.id) {
            return Err(RecoveryError::InvalidEntry(format!(
                "bad or duplicate id {:?}",
                entry.id
            )));
        }
        if entry.name.len() > MAX_NAME_BYTES {
            return Err(RecoveryError::InvalidEntry(format!(
                "name of {} bytes",
                entry.name.len()
            )));
        }
    }
    // A process that died while writing leaves payloads no manifest names. They go before the cap
    // is checked: otherwise a few crashes during large writes fill it and recovery stays paused.
    collect_unpublished(lock);
    // The cap counts everything already on disk (the published generation, files that could not be
    // collected) plus the new payloads and the manifest temporary it will publish.
    let needed = disk_usage(dir)?
        .saturating_add(new)
        .saturating_add(MAX_MANIFEST_BYTES);
    if needed > MAX_DISK_BYTES {
        return Err(RecoveryError::DiskCapExceeded {
            needed,
            cap: MAX_DISK_BYTES,
        });
    }
    // A new folder gets an empty manifest first, so a crash in its very first write is collected too.
    if previous == ManifestState::Empty && !holds_payloads(dir)? {
        let empty = Staged {
            generation: 0,
            entries: Vec::new(),
            written: Vec::new(),
        };
        let generation = publish_manifest(lock, empty, &mut patience)?;
        previous = ManifestState::Valid { generation };
    }
    // Also over a damaged manifest the number only grows, so an earlier one put back is always older.
    let generation = lock.generation().saturating_add(1);
    let mut written = Vec::new();
    match write_payloads(dir, entries, &published, &mut written, &mut patience) {
        Ok(mut entries) => {
            entries.extend(kept);
            Ok((
                Staged {
                    generation,
                    entries,
                    written,
                },
                previous,
            ))
        }
        Err(error) => {
            // A full disk is the likely cause: do not keep the half-written payloads on it.
            for file in written {
                let _ = fs::remove_file(dir.join(file));
            }
            Err(error)
        }
    }
}

/// Write and flush the payloads, returning the manifest entries; `written` gets the files created,
/// also when it fails. An entry
/// the published generation already holds with the same bytes keeps its file: typing in a small
/// note beside a large undecided copy must not write the large one again at every snapshot.
fn write_payloads(
    dir: &Path,
    entries: &[EntryInput<'_>],
    published: &[ManifestEntry],
    written: &mut Vec<String>,
    patience: &mut Patience,
) -> Result<Vec<ManifestEntry>, RecoveryError> {
    let mut listed = Vec::with_capacity(entries.len());
    for entry in entries {
        let length = entry.source.len() as u64;
        let sha256 = hex(&Sha256::digest(entry.source));
        let kept = published.iter().find(|old| {
            old.id == entry.id
                && old.length == length
                && old.sha256 == sha256
                && valid_payload_name(&old.file)
                // Compared with the file itself: a damaged one is replaced, never carried on.
                && matches!(read_payload(&dir.join(&old.file), length, &mut Patience::none()),
                    Ok(Ok(on_disk)) if on_disk == entry.source)
        });
        let file = match kept {
            Some(old) => old.file.clone(),
            None => {
                let file = format!("{PAYLOAD_PREFIX}{}{PAYLOAD_SUFFIX}", random_hex()?);
                let mut out = create_file(&dir.join(&file), patience)
                    .map_err(|error| report("creating a copy", error))?;
                written.push(file.clone());
                out.write_all(entry.source)
                    .and_then(|()| out.sync_all())
                    .map_err(|error| report("writing a copy", error))?;
                file
            }
        };
        listed.push(ManifestEntry {
            id: entry.id.to_owned(),
            name: entry.name.to_owned(),
            snapshot_ms: entry.snapshot_ms,
            file,
            length,
            sha256,
        });
    }
    Ok(listed)
}

fn publish_manifest(
    lock: &RecoveryLock,
    staged: Staged,
    patience: &mut Patience,
) -> Result<u64, RecoveryError> {
    let dir = lock.dir();
    let manifest = Manifest {
        version: FORMAT_VERSION,
        generation: staged.generation,
        entries: staged.entries,
    };
    let bytes = serde_json::to_vec(&manifest).map_err(io::Error::other)?;
    if bytes.len() as u64 > MAX_MANIFEST_BYTES {
        return Err(RecoveryError::InvalidEntry(format!(
            "manifest of {} bytes",
            bytes.len()
        )));
    }
    let temporary = dir.join(format!("{TEMP_PREFIX}{}", random_hex()?));
    let mut out = create_file(&temporary, patience)
        .map_err(|error| report("creating the new list", error))?;
    out.write_all(&bytes)
        .and_then(|()| out.sync_all())
        .map_err(|error| report("writing the new list", error))?;
    drop(out);
    // The payloads' and the temporary's directory entries must be durable before the manifest
    // names them; a failure here leaves the previous generation in place.
    if let Err(error) = sync_dir(dir, SyncPoint::BeforePublish) {
        let _ = fs::remove_file(&temporary);
        return Err(report("flushing the folder", error).into());
    }
    // A rename over an existing file is atomic on NTFS and on POSIX file systems: readers see
    // the old manifest or the new one.
    if let Err(error) = replace_manifest(lock, &temporary, patience) {
        let _ = fs::remove_file(&temporary);
        return Err(error.into());
    }
    lock.generation.set(manifest.generation);
    sync_dir(dir, SyncPoint::AfterPublish).map_err(|_| RecoveryError::NotDurable {
        generation: manifest.generation,
    })?;
    Ok(manifest.generation)
}

/// Create a payload or the temporary the new manifest is written to.
fn create_file(path: &Path, patience: &mut Patience) -> io::Result<File> {
    loop {
        #[cfg(test)]
        let created = match REFUSE_CREATE.get() {
            (prefix, left)
                if left > 0
                    && path
                        .file_name()
                        .is_some_and(|name| name.to_string_lossy().starts_with(prefix)) =>
            {
                REFUSE_CREATE.set((prefix, left - 1));
                Err(io::Error::from_raw_os_error(5))
            }
            _ => OpenOptions::new().write(true).create_new(true).open(path),
        };
        #[cfg(not(test))]
        let created = OpenOptions::new().write(true).create_new(true).open(path);
        match created {
            Err(error) if replace_refused(&error) && patience.wait() => {}
            result => return result,
        }
    }
}

/// Rename the flushed temporary over the manifest. Windows refuses that while any other program has
/// the manifest open, even one that only reads and shares it fully, so it is tried again for a
/// moment. The old manifest stays in place until the rename succeeds.
fn replace_manifest(
    lock: &RecoveryLock,
    temporary: &Path,
    patience: &mut Patience,
) -> io::Result<()> {
    loop {
        match replace_durably(temporary, &lock.dir().join(MANIFEST)) {
            Err(error) if replace_refused(&error) && patience.wait() => {
                // Gone or replaced by an older one meanwhile: not written over (see `publish`).
                lock.manifest_within(patience)
                    .map_err(|error| report("checking the list", error))?;
            }
            result => return result.map_err(|error| report("replacing the list", error)),
        }
    }
}

/// At launch and before a stage: remove what the published manifest does not name (a crashed write,
/// or a discarded copy another program was holding). Without a readable manifest everything stays,
/// because it may only have been moved away for a moment, and so it does while the manifest cannot
/// be flushed: until then a power cut could bring back the previous one and its payloads.
pub fn collect_unpublished(lock: &RecoveryLock) {
    let dir = lock.dir();
    let published = matches!(lock.manifest(), Ok((ManifestState::Valid { .. }, _)));
    if published && sync_dir(dir, SyncPoint::BeforeCollect).is_ok() {
        collect_garbage(lock);
    }
}

/// Remove payloads the published manifest does not name and leftover manifest temporaries,
/// returning the names that could not be removed (or every name, if the directory could not
/// be listed). Only this store's own file names are touched; a link is never followed.
fn collect_garbage(lock: &RecoveryLock) -> Vec<String> {
    let dir = lock.dir();
    let keep: HashSet<String> = match lock.manifest() {
        Ok((ManifestState::Valid { .. }, Some(manifest))) => manifest
            .entries
            .into_iter()
            .map(|entry| entry.file)
            .collect(),
        // Without a readable manifest nothing is known to be unreferenced: keep everything.
        _ => return Vec::new(),
    };
    remove_unreferenced(dir, &keep)
}

fn holds_payloads(dir: &Path) -> io::Result<bool> {
    for item in fs::read_dir(dir)? {
        if valid_payload_name(&item?.file_name().to_string_lossy()) {
            return Ok(true);
        }
    }
    Ok(false)
}

fn remove_unreferenced(dir: &Path, keep: &HashSet<String>) -> Vec<String> {
    let Ok(listing) = fs::read_dir(dir) else {
        return vec![dir.display().to_string()];
    };
    let mut leftovers = Vec::new();
    for item in listing {
        // An entry the listing could not read is reported, never silently skipped.
        let Ok(item) = item else {
            leftovers.push(String::from("(unreadable directory entry)"));
            continue;
        };
        let name = item.file_name().to_string_lossy().into_owned();
        let ours =
            valid_payload_name(&name) || name.strip_prefix(TEMP_PREFIX).is_some_and(is_random_hex);
        if !ours || keep.contains(&name) {
            continue;
        }
        match fs::symlink_metadata(item.path()) {
            Ok(metadata) if is_link(&metadata) || !metadata.is_file() => continue,
            Ok(_) if fs::remove_file(item.path()).is_ok() => {}
            _ => leftovers.push(name),
        }
    }
    leftovers.sort();
    leftovers
}

/// Read the published generation. Nothing in the directory is trusted: the manifest is read
/// up to [`MAX_MANIFEST_BYTES`], each payload up to its declared length (itself bounded by
/// [`MAX_GENERATION_BYTES`] across the generation, damaged ones included), and links are refused. A damaged entry is
/// listed in `damaged`; the others still enumerate. One that is there but cannot be opened or read now is
/// listed as [`Damage::Unreadable`]: its text may be intact, so the caller carries it on. A manifest
/// in that state is an error, because nothing is known without it; so is one that is gone while
/// payloads are there (every payload is written after a manifest), because it may come back.
pub fn enumerate(lock: &RecoveryLock) -> Result<Enumeration, RecoveryError> {
    refuse_linked_dir(lock.dir())?;
    enumerate_from(lock.dir(), lock.manifest()?)
}

/// [`enumerate`] without the lock: what a test finds on disk.
#[cfg(test)]
pub fn on_disk(dir: &Path) -> Result<Enumeration, RecoveryError> {
    refuse_linked_dir(dir)?;
    enumerate_from(dir, read_manifest(dir, &mut Patience::short())?)
}

fn enumerate_from(
    dir: &Path,
    (state, manifest): (ManifestState, Option<Manifest>),
) -> Result<Enumeration, RecoveryError> {
    if state == ManifestState::Empty && holds_payloads(dir)? {
        return Err(io::Error::from(io::ErrorKind::NotFound).into());
    }
    let mut result = Enumeration {
        manifest: state,
        entries: Vec::new(),
        damaged: Vec::new(),
    };
    let Some(manifest) = manifest else {
        return Ok(result);
    };
    let mut seen: HashSet<&str> = HashSet::new();
    let duplicates: HashSet<&str> = manifest
        .entries
        .iter()
        .filter(|entry| !seen.insert(entry.id.as_str()))
        .map(|entry| entry.id.as_str())
        .collect();
    let mut budget = MAX_GENERATION_BYTES;
    // Shared by all entries, so many held files cost no more than one.
    let mut patience = Patience::short();
    for (index, entry) in manifest.entries.iter().enumerate() {
        let damaged = |damage| DamagedEntry {
            id: entry.id.clone(),
            name: entry.name.clone(),
            damage,
        };
        if index >= MAX_ENTRIES {
            result.damaged.push(damaged(Damage::OverBound));
            continue;
        }
        if duplicates.contains(entry.id.as_str()) {
            result.damaged.push(damaged(Damage::DuplicateId));
            continue;
        }
        if !valid_payload_name(&entry.file)
            || !valid_id(&entry.id)
            || entry.name.len() > MAX_NAME_BYTES
        {
            result.damaged.push(damaged(Damage::BadName));
            continue;
        }
        if entry.length > budget {
            result.damaged.push(damaged(Damage::OverBound));
            continue;
        }
        // Reserved before reading: a payload that turns out damaged still counts, so a
        // manifest can never make one enumeration read past the generation bound in total.
        budget -= entry.length;
        match read_payload(&dir.join(&entry.file), entry.length, &mut patience)
            .unwrap_or(Err(Damage::Unreadable))
        {
            Ok(source) => {
                if hex(&Sha256::digest(&source)) != entry.sha256 {
                    result.damaged.push(damaged(Damage::DigestMismatch));
                    continue;
                }
                result.entries.push(RecoveredEntry {
                    id: entry.id.clone(),
                    name: entry.name.clone(),
                    snapshot_ms: entry.snapshot_ms,
                    source,
                });
            }
            Err(damage) => result.damaged.push(damaged(damage)),
        }
    }
    Ok(result)
}

/// Delete every file in the directory except the lock, then verify that nothing else is left.
/// A link or a folder in the directory refuses the whole deletion before anything is removed;
/// a file that cannot be removed (still held open without delete sharing after a short wait, say) is
/// reported.
pub fn delete_all(lock: &RecoveryLock) -> Result<(), RecoveryError> {
    delete_all_within(lock, &mut Patience::short())
}

/// The patience is shared by all files, so many held ones cost no more than one.
pub fn delete_all_within(
    lock: &RecoveryLock,
    patience: &mut Patience,
) -> Result<(), RecoveryError> {
    let dir = lock.dir();
    refuse_linked_dir(dir)?;
    let mut targets = Vec::new();
    for item in fs::read_dir(dir)? {
        let item = item?;
        if item.file_name() == LOCK {
            continue;
        }
        let metadata = fs::symlink_metadata(item.path())?;
        if is_link(&metadata) {
            return Err(RecoveryError::LinkRefused(item.path()));
        }
        if !metadata.is_file() {
            return Err(RecoveryError::Unexpected(item.path()));
        }
        targets.push(item.path());
    }
    let mut failed = Vec::new();
    for path in &targets {
        if while_held(patience, || fs::remove_file(path)).is_err() {
            failed.push(
                path.file_name()
                    .map(|name| name.to_string_lossy().into_owned())
                    .unwrap_or_default(),
            );
        }
    }
    sync_dir(dir, SyncPoint::AfterDelete)?;
    // Every listing error propagates: a partial listing must not pass as an empty directory.
    let mut left = Vec::new();
    for item in fs::read_dir(dir)? {
        let name = item?.file_name().to_string_lossy().into_owned();
        if name != LOCK {
            left.push(name);
        }
    }
    if !failed.is_empty() || !left.is_empty() {
        let mut names = failed;
        names.extend(left);
        names.sort();
        names.dedup();
        return Err(RecoveryError::NotDeleted(names));
    }
    lock.remember(0);
    Ok(())
}

/// `Err` only when the file is there and the system refuses to open or read it now.
fn read_manifest(
    dir: &Path,
    patience: &mut Patience,
) -> io::Result<(ManifestState, Option<Manifest>)> {
    let file = match open_regular(&dir.join(MANIFEST), patience) {
        Ok(file) => file,
        Err(Opened::Missing) => return Ok((ManifestState::Empty, None)),
        Err(Opened::Refused) => return Ok((ManifestState::Damaged, None)),
        Err(Opened::Unreadable(error)) => return Err(error),
    };
    let mut bytes = Vec::new();
    file.take(MAX_MANIFEST_BYTES + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_MANIFEST_BYTES {
        return Ok((ManifestState::Damaged, None));
    }
    // The version is read first, so a future format is reported as such, not as damage.
    #[derive(Deserialize)]
    struct Version {
        version: u32,
    }
    match serde_json::from_slice::<Version>(&bytes) {
        Ok(Version { version }) if version != FORMAT_VERSION => {
            return Ok((ManifestState::UnknownVersion(version), None))
        }
        Ok(_) => {}
        Err(_) => return Ok((ManifestState::Damaged, None)),
    }
    Ok(match serde_json::from_slice::<Manifest>(&bytes) {
        Ok(manifest) => (
            ManifestState::Valid {
                generation: manifest.generation,
            },
            Some(manifest),
        ),
        Err(_) => (ManifestState::Damaged, None),
    })
}

/// Read exactly `length` bytes into a buffer of exactly that size (already bounded by the
/// caller), then probe one byte to tell a longer file from an exact one. The outer error means the
/// file is there and the system refuses to open or read it now, which says nothing about its bytes.
fn read_payload(
    path: &Path,
    length: u64,
    patience: &mut Patience,
) -> io::Result<Result<Vec<u8>, Damage>> {
    let mut file = match open_regular(path, patience) {
        Ok(file) => file,
        Err(Opened::Missing) => return Ok(Err(Damage::Missing)),
        Err(Opened::Refused) => return Ok(Err(Damage::Link)),
        Err(Opened::Unreadable(error)) => return Err(error),
    };
    let Ok(size) = usize::try_from(length) else {
        return Ok(Err(Damage::OverBound));
    };
    let mut source = vec![0u8; size];
    match file.read_exact(&mut source) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => {
            return Ok(Err(Damage::Truncated))
        }
        Err(error) => return Err(error),
    }
    let mut probe = [0u8; 1];
    Ok(match file.read(&mut probe)? {
        0 => Ok(source),
        _ => Err(Damage::LengthMismatch),
    })
}

enum Opened {
    Missing,
    /// A link or reparse point, something other than a regular file, or swapped under us.
    Refused,
    /// It is there, and the system would not open it: held by another program, access denied.
    Unreadable(io::Error),
}

/// How often one operation still waits 100 ms for a file another program (a virus scanner, a backup)
/// holds. What waits here holds the slot every recovery command needs, so more urgent work ends it:
/// see [`Signals`].
pub struct Patience {
    tries: u32,
    /// Ends as soon as recovery is being turned off.
    long: bool,
    /// Made after the app began to close.
    last: bool,
}

impl Patience {
    const SHORT: u32 = 5;
    /// A reader that keeps the manifest for two seconds must not pause the copies.
    const LONG: u32 = 30;

    pub fn none() -> Self {
        Self::new(0, false)
    }

    pub fn short() -> Self {
        Self::new(Self::SHORT, false)
    }

    /// To write a generation.
    fn to_write() -> Self {
        Self::new(Self::LONG, true)
    }

    fn new(tries: u32, long: bool) -> Self {
        let last = signals().closing.load(Ordering::Acquire);
        Patience { tries, long, last }
    }

    /// Wait once; false when there is no more time.
    fn wait(&mut self) -> bool {
        let signals = signals();
        if self.tries == 0 || (self.long && signals.turning_off.load(Ordering::Acquire) > 0) {
            return false;
        }
        if signals.closing.load(Ordering::Acquire) {
            let left = |tries: u32| tries.checked_sub(1);
            let tries = &signals.closing_tries;
            if !self.last
                || tries
                    .fetch_update(Ordering::AcqRel, Ordering::Acquire, left)
                    .is_err()
            {
                return false;
            }
        }
        self.tries -= 1;
        #[cfg(test)]
        if let Some(act) = ON_WAIT.take() {
            act();
            return true;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
        true
    }
}

/// What ends the wait of a write under way.
struct Signals {
    /// The app closes, once and for good. The clean exit has two seconds in all: what waits then
    /// stops, and everything after it, the final write included, shares `closing_tries`.
    closing: AtomicBool,
    closing_tries: AtomicU32,
    /// How many requests to turn recovery off are waiting or at work.
    turning_off: AtomicU32,
}

impl Signals {
    const fn new() -> Self {
        Signals {
            closing: AtomicBool::new(false),
            closing_tries: AtomicU32::new(Patience::SHORT),
            turning_off: AtomicU32::new(0),
        }
    }
}

#[cfg(not(test))]
fn signals() -> &'static Signals {
    static SIGNALS: Signals = Signals::new();
    &SIGNALS
}

#[cfg(test)]
fn signals() -> &'static Signals {
    SIGNALS.with(|signals| *signals)
}

pub fn set_closing() {
    signals().closing.store(true, Ordering::Release);
}

/// Held while recovery is being turned off, from before the slot is asked for.
pub struct TurningOff(&'static Signals);

impl TurningOff {
    pub fn begin() -> Self {
        let signals = signals();
        signals.turning_off.fetch_add(1, Ordering::AcqRel);
        TurningOff(signals)
    }
}

impl Drop for TurningOff {
    fn drop(&mut self) {
        self.0.turning_off.fetch_sub(1, Ordering::AcqRel);
    }
}

/// Say on stderr which step failed and the system's error code, never a name or a path.
fn report(step: &str, error: io::Error) -> io::Error {
    let _ = writeln!(io::stderr(), "{}", failure(step, &error));
    error
}

fn failure(step: &str, error: &io::Error) -> String {
    match error.raw_os_error() {
        Some(code) => format!("MDviewer recovery: {step} failed, system error {code}"),
        None => format!("MDviewer recovery: {step} failed, {:?}", error.kind()),
    }
}

/// Do `act`, again for as long as `patience` lasts while another program holds the file.
pub fn while_held<T>(
    patience: &mut Patience,
    mut act: impl FnMut() -> io::Result<T>,
) -> io::Result<T> {
    loop {
        match act() {
            Err(error) if held_elsewhere(&error) && patience.wait() => {}
            result => return result,
        }
    }
}

/// Open a regular file for reading without following a link at its final component. On
/// Windows the open itself does not follow reparse points; on Unix the opened handle must be
/// the very file the path named before the open, so a swap in between is caught.
fn open_regular(path: &Path, patience: &mut Patience) -> Result<File, Opened> {
    let before = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Err(Opened::Missing),
        Err(error) => return Err(Opened::Unreadable(error)),
    };
    if is_link(&before) || !before.is_file() {
        return Err(Opened::Refused);
    }
    let mut options = OpenOptions::new();
    options.read(true);
    no_follow(&mut options);
    let file = match while_held(patience, || options.open(path)) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Err(Opened::Missing),
        Err(error) => return Err(Opened::Unreadable(error)),
    };
    if !same_file(&before, &file) || !opened_regular(&file, path) {
        return Err(Opened::Refused);
    }
    Ok(file)
}

/// `ERROR_SHARING_VIOLATION`: another program has the file open without sharing it.
fn held_elsewhere(error: &io::Error) -> bool {
    cfg!(windows) && error.raw_os_error() == Some(32)
}

/// A rename over an open file fails with `ERROR_ACCESS_DENIED` when its holder shares it, and with a
/// sharing violation otherwise. A folder that really denies access answers the same; it only waits
/// in vain.
fn replace_refused(error: &io::Error) -> bool {
    held_elsewhere(error) || (cfg!(windows) && error.raw_os_error() == Some(5))
}

/// On Windows, open a reparse point itself rather than its target.
fn no_follow(options: &mut OpenOptions) {
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    #[cfg(not(windows))]
    let _ = options;
}

/// The opened handle is a regular file and not a link, and (on Unix) the path still names it.
fn opened_regular(file: &File, path: &Path) -> bool {
    let Ok(handle) = file.metadata() else {
        return false;
    };
    if is_link(&handle) || !handle.is_file() {
        return false;
    }
    match fs::symlink_metadata(path) {
        Ok(now) => !is_link(&now) && same_file(&now, file),
        Err(_) => false,
    }
}

#[cfg(unix)]
fn same_file(metadata: &fs::Metadata, file: &File) -> bool {
    use std::os::unix::fs::MetadataExt;
    file.metadata()
        .is_ok_and(|handle| handle.dev() == metadata.dev() && handle.ino() == metadata.ino())
}

/// Windows opens with `FILE_FLAG_OPEN_REPARSE_POINT`, so a swapped-in link is the handle
/// itself and `opened_regular` refuses it by its attributes.
#[cfg(not(unix))]
fn same_file(_: &fs::Metadata, _: &File) -> bool {
    true
}

fn disk_usage(dir: &Path) -> Result<u64, RecoveryError> {
    let mut total = 0u64;
    for item in fs::read_dir(dir)? {
        let metadata = fs::symlink_metadata(item?.path())?;
        if metadata.is_file() {
            total = total.saturating_add(metadata.len());
        }
    }
    Ok(total)
}

fn refuse_linked_dir(dir: &Path) -> Result<(), RecoveryError> {
    let metadata = fs::symlink_metadata(dir)?;
    if is_link(&metadata) || !metadata.is_dir() {
        return Err(RecoveryError::LinkRefused(dir.to_path_buf()));
    }
    Ok(())
}

/// A symlink anywhere, and on Windows any reparse point (a junction or mount point included).
fn is_link(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return true;
        }
    }
    metadata.file_type().is_symlink()
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= MAX_ID_LEN
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

/// `p-` + 32 lower-case hex digits + `.bin`: a bare file name, never a path.
fn valid_payload_name(name: &str) -> bool {
    name.strip_prefix(PAYLOAD_PREFIX)
        .and_then(|rest| rest.strip_suffix(PAYLOAD_SUFFIX))
        .is_some_and(is_random_hex)
}

/// What [`random_hex`] makes: the part of a file name that marks it as this store's own.
fn is_random_hex(hex: &str) -> bool {
    hex.len() == 32
        && hex
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

fn random_hex() -> Result<String, RecoveryError> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes)
        .map_err(|error| RecoveryError::Io(io::Error::other(error.to_string())))?;
    Ok(hex(&bytes))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum SyncPoint {
    BeforeCollect,
    BeforePublish,
    AfterPublish,
    AfterDelete,
}

#[cfg(test)]
thread_local! {
    /// Tests share one process: each has its own signals.
    static SIGNALS: &'static Signals = Box::leak(Box::new(Signals::new()));
    /// How many times creating a file with that prefix is refused.
    static REFUSE_CREATE: std::cell::Cell<(&'static str, u32)> = const { std::cell::Cell::new(("", 0)) };
    /// Tests act (let go of a file, say) at the first wait for a held file, in place of its sleep.
    static ON_WAIT: std::cell::Cell<Option<Box<dyn FnOnce()>>> = const { std::cell::Cell::new(None) };
    /// Tests make one sync point fail to prove its error is not swallowed.
    static FAIL_SYNC: std::cell::Cell<Option<SyncPoint>> = const { std::cell::Cell::new(None) };
}

/// Flush the directory's entries (creates, renames, removes) to disk. On POSIX this is an
/// `fsync` of the directory, and its error is returned. NTFS journals directory metadata in
/// order, and the manifest rename is issued with `MOVEFILE_WRITE_THROUGH`, which returns only
/// once the journal holds it and every earlier entry change, so there is no separate step.
fn sync_dir(dir: &Path, point: SyncPoint) -> io::Result<()> {
    #[cfg(test)]
    if FAIL_SYNC.with(std::cell::Cell::get) == Some(point) {
        return Err(io::Error::other("injected directory sync failure"));
    }
    #[cfg(not(test))]
    let _ = point;
    #[cfg(unix)]
    File::open(dir)?.sync_all()?;
    #[cfg(not(unix))]
    let _ = dir;
    Ok(())
}

/// Replace `to` with `from` in one rename, durably on Windows (`MOVEFILE_WRITE_THROUGH`).
#[cfg(windows)]
fn replace_durably(from: &Path, to: &Path) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
    };
    let wide = |path: &Path| {
        path.as_os_str()
            .encode_wide()
            .chain(Some(0))
            .collect::<Vec<u16>>()
    };
    let (from, to) = (wide(from), wide(to));
    // SAFETY: both arguments are NUL-terminated UTF-16 paths that outlive the call.
    let moved = unsafe {
        MoveFileExW(
            from.as_ptr(),
            to.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    };
    if moved == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(not(windows))]
fn replace_durably(from: &Path, to: &Path) -> io::Result<()> {
    fs::rename(from, to)
}

#[cfg(test)]
#[path = "recovery_tests.rs"]
mod tests;
