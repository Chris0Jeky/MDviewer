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
//! R1 is not reachable from the product: no Tauri command, capability or frontend uses it,
//! so nothing is persisted until R3 wires it behind the setting. Retention is never
//! automatic: entries carry their snapshot time and are deleted only on request.
#![allow(dead_code)] // R1: exercised only by `cargo test` until R3 adds the commands.

use std::collections::HashSet;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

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
    _file: File,
}

impl RecoveryLock {
    /// Create the directory if needed and lock it. Fails with [`RecoveryError::LockHeld`]
    /// while any other handle holds the lock, and refuses a linked directory.
    pub fn acquire(dir: &Path) -> Result<RecoveryLock, RecoveryError> {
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
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(&path)?;
        match file.try_lock() {
            Ok(()) => Ok(RecoveryLock {
                dir: dir.to_path_buf(),
                _file: file,
            }),
            Err(fs::TryLockError::WouldBlock) => Err(RecoveryError::LockHeld),
            Err(fs::TryLockError::Error(error)) => Err(RecoveryError::Io(error)),
        }
    }

    pub fn dir(&self) -> &Path {
        &self.dir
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

/// Write a new generation and publish it atomically, then remove the files the previous one
/// used. Every bound is checked before anything is written. An error means the previous
/// generation is still the one [`enumerate`] returns; once the manifest is published the
/// result is `Ok`, and cleanup that could not finish is reported in [`Written::leftovers`].
pub fn write_generation(
    lock: &RecoveryLock,
    entries: &[EntryInput<'_>],
) -> Result<Written, RecoveryError> {
    let staged = stage_payloads(lock, entries)?;
    let generation = publish_manifest(lock, staged)?;
    let leftovers = collect_garbage(lock);
    Ok(Written {
        generation,
        leftovers,
    })
}

/// A generation whose payloads are written and flushed but not yet published.
struct Staged {
    generation: u64,
    entries: Vec<ManifestEntry>,
}

fn stage_payloads(
    lock: &RecoveryLock,
    entries: &[EntryInput<'_>],
) -> Result<Staged, RecoveryError> {
    let dir = lock.dir();
    refuse_linked_dir(dir)?;
    if entries.len() > MAX_ENTRIES {
        return Err(RecoveryError::TooManyEntries(entries.len()));
    }
    let total: u64 = entries.iter().map(|entry| entry.source.len() as u64).sum();
    if total > MAX_GENERATION_BYTES {
        return Err(RecoveryError::TooManyBytes(total));
    }
    let mut ids = HashSet::new();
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
    // The cap counts everything already on disk (the published generation, leftovers from an
    // interrupted write) plus this generation and the manifest temporary it will publish.
    let needed = disk_usage(dir)?
        .saturating_add(total)
        .saturating_add(MAX_MANIFEST_BYTES);
    if needed > MAX_DISK_BYTES {
        return Err(RecoveryError::DiskCapExceeded {
            needed,
            cap: MAX_DISK_BYTES,
        });
    }
    let generation = match read_manifest(dir) {
        (ManifestState::Valid { generation }, _) => generation.saturating_add(1),
        _ => 1,
    };
    let mut staged = Vec::with_capacity(entries.len());
    for entry in entries {
        let file = format!("{PAYLOAD_PREFIX}{}{PAYLOAD_SUFFIX}", random_hex()?);
        let mut out = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(dir.join(&file))?;
        out.write_all(entry.source)?;
        out.sync_all()?;
        staged.push(ManifestEntry {
            id: entry.id.to_owned(),
            name: entry.name.to_owned(),
            snapshot_ms: entry.snapshot_ms,
            file,
            length: entry.source.len() as u64,
            sha256: hex(&Sha256::digest(entry.source)),
        });
    }
    Ok(Staged {
        generation,
        entries: staged,
    })
}

fn publish_manifest(lock: &RecoveryLock, staged: Staged) -> Result<u64, RecoveryError> {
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
    let mut out = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temporary)?;
    out.write_all(&bytes)?;
    out.sync_all()?;
    drop(out);
    // A rename over an existing file is atomic on NTFS (MoveFileEx with REPLACE_EXISTING) and
    // on POSIX file systems: readers see the old manifest or the new one.
    if let Err(error) = fs::rename(&temporary, dir.join(MANIFEST)) {
        let _ = fs::remove_file(&temporary);
        return Err(error.into());
    }
    sync_dir(dir);
    Ok(manifest.generation)
}

/// Remove payloads the published manifest does not name and leftover manifest temporaries,
/// returning the names that could not be removed (or every name, if the directory could not
/// be listed). Only this store's own file names are touched; a link is never followed.
fn collect_garbage(lock: &RecoveryLock) -> Vec<String> {
    let dir = lock.dir();
    let keep: HashSet<String> = match read_manifest(dir) {
        (ManifestState::Valid { .. }, Some(manifest)) => manifest
            .entries
            .into_iter()
            .map(|entry| entry.file)
            .collect(),
        // Without a readable manifest nothing is known to be unreferenced: keep everything.
        _ => return Vec::new(),
    };
    let Ok(listing) = fs::read_dir(dir) else {
        return vec![dir.display().to_string()];
    };
    let mut leftovers = Vec::new();
    for item in listing.filter_map(Result::ok) {
        let name = item.file_name().to_string_lossy().into_owned();
        let ours = valid_payload_name(&name) || name.starts_with(TEMP_PREFIX);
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
/// listed in `damaged`; the others still enumerate.
pub fn enumerate(dir: &Path) -> Result<Enumeration, RecoveryError> {
    refuse_linked_dir(dir)?;
    let (state, manifest) = read_manifest(dir);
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
        match read_payload(&dir.join(&entry.file), entry.length) {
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
/// a file that cannot be removed (held open without delete sharing, say) is reported.
pub fn delete_all(lock: &RecoveryLock) -> Result<(), RecoveryError> {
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
        if fs::remove_file(path).is_err() {
            failed.push(
                path.file_name()
                    .map(|name| name.to_string_lossy().into_owned())
                    .unwrap_or_default(),
            );
        }
    }
    sync_dir(dir);
    let left: Vec<String> = fs::read_dir(dir)?
        .filter_map(Result::ok)
        .map(|item| item.file_name().to_string_lossy().into_owned())
        .filter(|name| name != LOCK)
        .collect();
    if !failed.is_empty() || !left.is_empty() {
        let mut names = failed;
        names.extend(left);
        names.sort();
        names.dedup();
        return Err(RecoveryError::NotDeleted(names));
    }
    Ok(())
}

fn read_manifest(dir: &Path) -> (ManifestState, Option<Manifest>) {
    let path = dir.join(MANIFEST);
    let metadata = match fs::symlink_metadata(&path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return (ManifestState::Empty, None)
        }
        Err(_) => return (ManifestState::Damaged, None),
    };
    if is_link(&metadata) || !metadata.is_file() {
        return (ManifestState::Damaged, None);
    }
    let Ok(file) = File::open(&path) else {
        return (ManifestState::Damaged, None);
    };
    let mut bytes = Vec::new();
    if file
        .take(MAX_MANIFEST_BYTES + 1)
        .read_to_end(&mut bytes)
        .is_err()
        || bytes.len() as u64 > MAX_MANIFEST_BYTES
    {
        return (ManifestState::Damaged, None);
    }
    // The version is read first, so a future format is reported as such, not as damage.
    #[derive(Deserialize)]
    struct Version {
        version: u32,
    }
    match serde_json::from_slice::<Version>(&bytes) {
        Ok(Version { version }) if version != FORMAT_VERSION => {
            return (ManifestState::UnknownVersion(version), None)
        }
        Ok(_) => {}
        Err(_) => return (ManifestState::Damaged, None),
    }
    match serde_json::from_slice::<Manifest>(&bytes) {
        Ok(manifest) => (
            ManifestState::Valid {
                generation: manifest.generation,
            },
            Some(manifest),
        ),
        Err(_) => (ManifestState::Damaged, None),
    }
}

/// Read exactly `length` bytes, allocating no more than that (already bounded by the caller).
fn read_payload(path: &Path, length: u64) -> Result<Vec<u8>, Damage> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Err(Damage::Missing),
        Err(_) => return Err(Damage::Truncated),
    };
    if is_link(&metadata) || !metadata.is_file() {
        return Err(Damage::Link);
    }
    let file = File::open(path).map_err(|_| Damage::Missing)?;
    let capacity = usize::try_from(length).map_err(|_| Damage::OverBound)?;
    let mut source = Vec::with_capacity(capacity);
    // One byte past the declared length tells a longer file from an exact one.
    file.take(length + 1)
        .read_to_end(&mut source)
        .map_err(|_| Damage::Truncated)?;
    match (source.len() as u64).cmp(&length) {
        std::cmp::Ordering::Less => Err(Damage::Truncated),
        std::cmp::Ordering::Greater => Err(Damage::LengthMismatch),
        std::cmp::Ordering::Equal => Ok(source),
    }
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
        .is_some_and(|hex| {
            hex.len() == 32
                && hex
                    .bytes()
                    .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
        })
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

/// Flush the directory entry for a rename on POSIX; NTFS needs no separate step.
fn sync_dir(dir: &Path) {
    #[cfg(unix)]
    if let Ok(handle) = File::open(dir) {
        let _ = handle.sync_all();
    }
    #[cfg(not(unix))]
    let _ = dir;
}

#[cfg(test)]
#[path = "recovery_tests.rs"]
mod tests;
