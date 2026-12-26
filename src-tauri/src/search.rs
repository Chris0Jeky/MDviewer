//! The document index: one list and one search box over every Markdown file in the pinned
//! project folders. A derived, rebuildable SQLite FTS5 database (`index.db` in the app's local
//! data folder) that exists only after the reader turns it on. It stores paths, titles, times and
//! a word index, never a document's text: the FTS table is contentless, and snippets are read
//! from the live files. Nothing here touches Tauri; `commands/search.rs` owns the thread and IPC.

use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, UNIX_EPOCH};

use rusqlite::{
    params, Connection, OpenFlags, OptionalExtension, Result, Transaction, TransactionBehavior,
};
use sha2::{Digest, Sha256};

use crate::library::{is_markdown, now_ms, seen_key};

/// Bump on any change to the tables or to how text becomes words: the index is then rebuilt.
/// An index of the three versions before is migrated instead (`migrate`), keeping what was read.
const SCHEMA: i64 = 5;
/// Version 4 took titles and headings from `#` lines only, also those in front matter: every
/// document is read again at the next walk (`RETITLE`).
const TITLED_BY_MARKS: i64 = 4;
/// Version 3 did not know which texts were read, only (in `library.json`) which paths.
const READ_BY_PATH: i64 = 3;
/// Version 2 hashed only the first `MAX_TEXT` bytes, so its hashes of longer files differ from
/// the hashes of the same text now: those files are read again at the next walk.
const PREFIX_HASHED: i64 = 2;
/// The time in `files.modified` of a file that must be read again: no file has it.
const READ_AGAIN: i64 = -1;
/// The same, of the file that stands for a document whose words are still there: no other copy
/// takes its place, because that one may never have been opened and would be listed as new.
const RETITLE: i64 = -2;
/// Only this much of a file is indexed. Longer Markdown is generated output.
const MAX_TEXT: u64 = 2_000_000;
/// The content hash covers this much of a file, so an edit past `MAX_TEXT` still marks the
/// document changed (#414). Beyond it the size stands for the rest. Bounded reading per changed
/// file; the reader opens at most 25 MB anyway.
const MAX_HASHED: u64 = 32 * 1024 * 1024;
/// Files committed together, and how often the caller may pause the work.
const BATCH: usize = 50;
/// A first index looks this long for something to show before it walks every folder (`glimpse`).
const GLIMPSE: Duration = Duration::from_secs(2);
/// ... and reads this many of the files it met.
const GLIMPSED: usize = 200;
/// Stands in `state.roots` while the index holds only those; no folder has this name.
const PROVISIONAL: &str = "?";
/// Folders that hold copies, dependencies, build output or archives. Compared in lower case and
/// only below a pinned folder, so pinning one of these on purpose still works.
#[rustfmt::skip]
const SKIPPED: [&str; 34] = [
    ".git", "node_modules", "bower_components", "site-packages", "target", "dist", "build", "out",
    "coverage", "vendor", "venv", ".venv", "env", "__pycache__", ".tox", ".cache", ".next",
    ".nuxt", ".gradle", ".cargo", ".rustup", ".npm", "worktrees", ".worktrees", "archive",
    "archives", "_archive", ".archive", "backup", "backups", "appdata", ".trash", "$recycle.bin",
    "system volume information",
];

/// What the caller lets the walk and the indexer do: stop, report progress, give way.
pub struct Control<'a> {
    pub stop: &'a AtomicBool,
    /// Files done and files to read.
    pub progress: &'a dyn Fn(usize, usize),
    /// Called between batches; may sleep while the PC is busy.
    pub pause: &'a dyn Fn(),
}

impl Control<'_> {
    fn stopped(&self) -> bool {
        self.stop.load(Ordering::Acquire)
    }
}

/// Open the index for writing; create it, or rebuild one that is damaged or of another version.
pub fn open(file: &Path) -> Result<Connection> {
    let connect = || -> Result<(Connection, i64)> {
        let db = Connection::open(file)?;
        db.busy_timeout(Duration::from_secs(5))?;
        db.execute_batch(
            "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA cache_size=-4096;
             PRAGMA secure_delete=ON;",
        )?;
        let version = db.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        Ok((db, version))
    };
    let mut db = match connect() {
        Ok((db, SCHEMA)) => return Ok(db),
        Ok((mut db, PREFIX_HASHED | READ_BY_PATH | TITLED_BY_MARKS)) => {
            migrate(&mut db)?;
            return Ok(db);
        }
        Ok((db, 0)) => db,
        Err(error) if !is_damaged(&error) => return Err(error),
        // Everything in it can be derived again.
        other => {
            drop(other);
            remove(file).map_err(|_| rusqlite::Error::InvalidPath(file.to_path_buf()))?;
            connect()?.0
        }
    };
    let tx = write(&mut db)?;
    tx.execute_batch(
        "CREATE TABLE docs(id INTEGER PRIMARY KEY, hash BLOB NOT NULL UNIQUE, title TEXT NOT NULL,
                           changed INTEGER NOT NULL, report INTEGER NOT NULL,
                           -- The `files.key` whose name and folder stand for the document.
                           key TEXT NOT NULL,
                           -- What was read under a path that no longer holds this text
                           -- (`leave`): 0 nothing, `OLDER_READ` or `THIS_READ`.
                           read INTEGER NOT NULL DEFAULT 0);
         CREATE INDEX docs_changed ON docs(changed);
         CREATE TABLE files(id INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE, path TEXT NOT NULL,
                            size INTEGER NOT NULL, modified INTEGER NOT NULL,
                            doc INTEGER NOT NULL, twin INTEGER NOT NULL,
                            -- When this copy's text was written (`version`), to choose among clones.
                            version INTEGER NOT NULL,
                            -- The earliest this path can have held this text (`store`): opened
                            -- before that, it was opened with another one.
                            since INTEGER NOT NULL DEFAULT 0);
         CREATE INDEX files_doc ON files(doc);
         CREATE INDEX files_twin ON files(twin);
         CREATE TABLE state(baseline INTEGER NOT NULL,
                            -- The folders at the last walk, one per line.
                            roots TEXT NOT NULL DEFAULT '',
                            -- Words or paths of an unpinned folder, or of a removed or
                            -- rewritten document, may still be in the file until `tidy`.
                            leftover INTEGER NOT NULL DEFAULT 0,
                            -- When the last walk that came to its end began. Below zero: no walk
                            -- was noted before the update to this version, at minus this time.
                            walked INTEGER NOT NULL DEFAULT 0);
         CREATE VIRTUAL TABLE words USING fts5(name, title, heads, place, body, content='',
             contentless_delete=1, tokenize='porter unicode61 remove_diacritics 2');",
    )?;
    tx.execute_batch(GONE)?;
    tx.execute("INSERT INTO state(baseline) VALUES(?)", [now_ms() as i64])?;
    tx.pragma_update(None, "user_version", SCHEMA)?;
    tx.commit()?;
    Ok(db)
}

/// Documents whose last file went, until a later walk has ended: the same text under another name
/// is the same document, renamed or moved (#414). Neither names nor words, only the hash and times.
const GONE: &str = "CREATE TABLE gone(hash BLOB PRIMARY KEY, changed INTEGER NOT NULL,
                                      read INTEGER NOT NULL, at INTEGER NOT NULL)";
/// `docs.read`: only an older text was read at a path this text had. It is changed, not new.
const OLDER_READ: i64 = 1;
/// `docs.read`: this very text was read.
const THIS_READ: i64 = 2;

/// Bring an index of one of the three versions before up to this one. Whoever opens it first does,
/// the indexer or the panel.
fn migrate(db: &mut Connection) -> Result<()> {
    let tx = write(db)?;
    let version: i64 = tx.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    if version == PREFIX_HASHED {
        // Their documents keep the time their text changed, so what was read stays read.
        tx.execute(
            "UPDATE files SET modified=? WHERE size>=?",
            [READ_AGAIN, MAX_TEXT as i64],
        )?;
    }
    if [PREFIX_HASHED, READ_BY_PATH].contains(&version) {
        // Removed paths may be in the file since before `rewrite` existed. When a path got its text
        // was not noted: at the latest of the times known, so an older look does not count for it.
        // A file dated ahead got it by now.
        tx.execute_batch(
            "ALTER TABLE docs ADD COLUMN read INTEGER NOT NULL DEFAULT 0;
             ALTER TABLE files ADD COLUMN since INTEGER NOT NULL DEFAULT 0;
             UPDATE files SET since=max(modified, (SELECT changed FROM docs WHERE id=doc));
             ALTER TABLE state ADD COLUMN walked INTEGER NOT NULL DEFAULT 0;",
        )?;
        let now = now_ms() as i64;
        tx.execute("UPDATE files SET since=min(since, ?)", [now])?;
        tx.execute("UPDATE state SET leftover=1, walked=?", [-now])?;
        tx.execute_batch(GONE)?;
    }
    if [PREFIX_HASHED, READ_BY_PATH, TITLED_BY_MARKS].contains(&version) {
        // The file that stands for a document gives the title and the words (`store`). Until the
        // indexer has read it, the old ones stay. A document without words takes any copy.
        tx.execute(
            "UPDATE files SET modified=?1 WHERE modified<>?2 AND key IN (SELECT key FROM docs)",
            [RETITLE, READ_AGAIN],
        )?;
        tx.pragma_update(None, "user_version", SCHEMA)?;
    }
    tx.commit()
}

/// A write transaction that takes the write lock when it begins. A deferred one reads first and
/// asks for the lock at its first write, and fails then if another connection wrote in between
/// ("Mark all as read" from the panel): the indexer would stop (#414). Other writers wait.
pub(crate) fn write(db: &mut Connection) -> Result<Transaction<'_>> {
    db.transaction_with_behavior(TransactionBehavior::Immediate)
}

pub fn is_damaged(error: &rusqlite::Error) -> bool {
    use rusqlite::ErrorCode::{DatabaseCorrupt, NotADatabase};
    matches!(
        error.sqlite_error_code(),
        Some(DatabaseCorrupt | NotADatabase)
    )
}

/// A second connection for questions, so a search never waits for the indexer.
pub fn open_reader(file: &Path) -> Result<Connection> {
    let mut db = Connection::open_with_flags(
        file,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    db.busy_timeout(Duration::from_secs(5))?;
    let version: i64 = db.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    if [PREFIX_HASHED, READ_BY_PATH, TITLED_BY_MARKS].contains(&version) {
        migrate(&mut db)?;
    }
    db.execute_batch("PRAGMA cache_size=-8192;")?;
    Ok(db)
}

/// Delete the index and its side files. A missing file is fine; a locked one is an error.
pub fn remove(file: &Path) -> std::io::Result<()> {
    for suffix in ["", "-wal", "-shm"] {
        let mut name = file.as_os_str().to_owned();
        name.push(suffix);
        match fs::remove_file(PathBuf::from(name)) {
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => return Err(error),
            _ => {}
        }
    }
    Ok(())
}

/// A git checkout. Two clones of one repository share `origin`, so the same file in both is one
/// document in the list (the newest version).
#[derive(Debug)]
struct Repo {
    root: PathBuf,
    origin: String,
    head: Option<Head>,
}

enum Git {
    /// `git worktree add` made this folder: another copy of a repository.
    LinkedWorktree,
    Repo(Option<Arc<Repo>>),
}

/// The start of a small git file; empty for a link, which may lead out of the folder.
fn git_text(path: &Path) -> String {
    String::from_utf8_lossy(&git_bytes(path, 0, 64 * 1024).unwrap_or_default()).into_owned()
}

/// Up to `limit` bytes of a git file from `offset`; `None` for a link or a missing file.
fn git_bytes(path: &Path, offset: u64, limit: u64) -> Option<Vec<u8>> {
    if !fs::symlink_metadata(path).ok()?.is_file() || linked_in_git(path) {
        return None;
    }
    let mut file = File::open(path).ok()?;
    file.seek(SeekFrom::Start(offset)).ok()?;
    let mut bytes = Vec::new();
    file.take(limit).read_to_end(&mut bytes).ok()?;
    Some(bytes)
}

/// Whether a folder on the way from the checkout's `.git` down to `path` is a link or a junction,
/// which could lead out of the pinned folder. The checkout itself was reached without one.
fn linked_in_git(path: &Path) -> bool {
    // The `.git` file of a linked worktree, in the checkout itself.
    if path.file_name().is_some_and(|name| name == ".git") {
        return false;
    }
    for folder in path.ancestors().skip(1) {
        match fs::symlink_metadata(folder) {
            Ok(metadata) if metadata.file_type().is_symlink() => return true,
            Ok(_) => {}
            Err(_) => return true,
        }
        if folder.file_name().is_some_and(|name| name == ".git") {
            return false;
        }
    }
    // Every git file is below a `.git` folder.
    true
}

/// What git says about a checkout: when its current commit was made, and when the checkout last
/// moved (a clone, a checkout, a pull, a commit). Git gives each file it writes the time it
/// writes it, so a file not changed since the last move holds the text of that commit, and its
/// own time says only when it was checked out.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Head {
    /// Milliseconds since 1970, like file times.
    commit: i64,
    moved: i64,
    /// Bytes in an object name: 20, or 32 in a SHA-256 repository.
    hash: usize,
}

/// A checkout writes its files before it records the move, which keeps whole seconds only.
const CHECKOUT_SLACK: i64 = 60_000;
/// A commit is a few hundred bytes; one larger than this is not read.
const MAX_COMMIT: u64 = 1 << 20;

/// `None` when any part is missing or unusual (a commit stored as a change to another object, a
/// shared object store): the file times then decide, as before.
fn head(dir: &Path) -> Option<Head> {
    let git = dir.join(".git");
    let commit = head_commit(&git)?;
    let objects = git.join("objects");
    let text = loose_object(&objects, &commit).or_else(|| packed_object(&objects, &commit))?;
    Some(Head {
        commit: signed_at(&text, "committer ")?,
        moved: last_move(&git)?,
        hash: commit.len() / 2,
    })
}

/// The time (seconds and nanoseconds) and size git's index recorded for each Markdown file it
/// tracks, by its path inside the checkout with `/`. Git records them when it writes or stages a
/// file, so a file whose time and size still match was not changed since.
type Staged = HashMap<String, (u32, u32, u32)>;

/// A large repository's index runs to megabytes.
const MAX_INDEX: u64 = 64 << 20;
/// A path git would never write, and how much of the index's paths are kept: an index whose
/// compressed paths (version 4) would expand beyond these is not used, and file times decide.
const MAX_PATH: usize = 4_096;
const MAX_KEPT: usize = 16 << 20;

/// Bytes of parsed indexes kept between files: a pinned folder of many large repositories must
/// not hold them all at once. The least recently used go first.
const STAGED_BUDGET: usize = 32 << 20;

/// The least an entry counts against the budget, so that many small or empty indexes are dropped
/// too.
const MIN_COST: usize = 4_096;

/// One index as last read: the file's size and time then, its cost, when it was last used, and
/// what it said. `None` too is kept, so a damaged or oversized index is not read again for every
/// file while it stays the same; a file that could not be read is not kept.
struct Parsed {
    stamp: (u64, std::time::SystemTime),
    cost: usize,
    used: u64,
    staged: Option<Arc<Staged>>,
}

/// Indexes as last read, by checkout, with a clock for least recently used.
#[derive(Default)]
struct ParsedCache {
    state: Mutex<CacheState>,
}

#[derive(Default)]
struct CacheState {
    clock: u64,
    /// How many times an index file was read, for the tests.
    reads: usize,
    parsed: HashMap<PathBuf, Parsed>,
}

fn global_cache() -> &'static ParsedCache {
    static CACHE: OnceLock<ParsedCache> = OnceLock::new();
    CACHE.get_or_init(Default::default)
}

/// The index of the checkout at `root`, read once for each version of the file: a run of change
/// notices must not read it again for every file. An entry over `budget` is not kept.
fn staged_in(cache: &ParsedCache, budget: usize, root: &Path, hash: usize) -> Option<Arc<Staged>> {
    staged_read(cache, budget, root, hash, &|file| {
        git_bytes(file, 0, MAX_INDEX)
    })
}

/// `staged_in` with the file read by `read`. A file that could not be read (locked by git a
/// moment, a link) is not remembered: only what was read and refused is.
fn staged_read(
    cache: &ParsedCache,
    budget: usize,
    root: &Path,
    hash: usize,
    read: &dyn Fn(&Path) -> Option<Vec<u8>>,
) -> Option<Arc<Staged>> {
    let file = root.join(".git").join("index");
    let metadata = fs::symlink_metadata(&file).ok()?;
    let stamp = (metadata.len(), metadata.modified().ok()?);
    {
        let mut state = cache.state.lock().ok()?;
        let state = &mut *state;
        state.clock += 1;
        if let Some(known) = state
            .parsed
            .get_mut(root)
            .filter(|known| known.stamp == stamp)
        {
            known.used = state.clock;
            return known.staged.clone();
        }
        state.reads += 1;
    }
    let staged = read_index(&read(&file)?, hash).map(Arc::new);
    let size = staged.as_ref().map_or(0, |staged| {
        staged.keys().map(|name| name.len() + 64).sum::<usize>()
    });
    let cost = size.max(MIN_COST);
    let mut state = cache.state.lock().ok()?;
    let state = &mut *state;
    state.parsed.remove(root);
    if cost > budget {
        return staged;
    }
    while state.parsed.values().map(|known| known.cost).sum::<usize>() + cost > budget {
        let Some(oldest) = state.parsed.iter().min_by_key(|(_, known)| known.used) else {
            break;
        };
        let oldest = oldest.0.clone();
        state.parsed.remove(&oldest);
    }
    let parsed = Parsed {
        stamp,
        cost,
        used: state.clock,
        staged: staged.clone(),
    };
    state.parsed.insert(root.to_path_buf(), parsed);
    staged
}

/// Git's index file, versions 2 to 4: a header, then for each file its stat data, object name,
/// flags and path.
fn read_index(bytes: &[u8], hash: usize) -> Option<Staged> {
    let number = |at: usize| -> Option<u32> {
        Some(u32::from_be_bytes(bytes.get(at..at + 4)?.try_into().ok()?))
    };
    if bytes.get(..4)? != b"DIRC" {
        return None;
    }
    let version = number(4)?;
    if !(2..=4).contains(&version) {
        return None;
    }
    let mut files = Staged::new();
    let (mut at, mut previous, mut kept) = (12, Vec::new(), 0);
    for _ in 0..number(8)? {
        let start = at;
        let (seconds, nanos, size) = (number(at + 8)?, number(at + 12)?, number(at + 36)?);
        at += 40 + hash;
        let flags = u16::from_be_bytes(bytes.get(at..at + 2)?.try_into().ok()?);
        at += 2;
        if version >= 3 && flags & 0x4000 != 0 {
            at += 2;
        }
        let end = at + bytes.get(at..)?.iter().position(|b| *b == 0)?;
        let name = if version == 4 {
            // How many bytes of the previous path to drop, then the rest of this one.
            let mut byte = *bytes.get(at)?;
            let (mut drop, mut used) = (u64::from(byte & 0x7f), 1);
            while byte & 0x80 != 0 {
                byte = *bytes.get(at + used)?;
                drop = drop.checked_add(1)?.checked_shl(7)? | u64::from(byte & 0x7f);
                used += 1;
            }
            let end = at + used + bytes.get(at + used..)?.iter().position(|b| *b == 0)?;
            let keep = previous.len().checked_sub(usize::try_from(drop).ok()?)?;
            if keep + (end - at - used) > MAX_PATH {
                return None;
            }
            let mut name = previous[..keep].to_vec();
            name.extend_from_slice(&bytes[at + used..end]);
            at = end + 1;
            name
        } else {
            // Padded with NULs to a multiple of eight bytes.
            let name = bytes[at..end].to_vec();
            at = start + ((end - start + 8) & !7);
            name
        };
        // Stage 0: not part of a merge conflict.
        if flags & 0x3000 == 0 {
            if let Ok(text) = std::str::from_utf8(&name) {
                if is_markdown(Path::new(text)) {
                    kept += text.len();
                    if kept > MAX_KEPT {
                        return None;
                    }
                    files.insert(text.to_string(), (seconds, nanos, size));
                }
            }
        }
        previous = name;
    }
    Some(files)
}

/// A full object name in hex, in lower case.
fn object_name(text: &str) -> Option<String> {
    let text = text.trim();
    (matches!(text.len(), 40 | 64) && text.bytes().all(|b| b.is_ascii_hexdigit()))
        .then(|| text.to_ascii_lowercase())
}

/// The commit `HEAD` names, directly or through a branch.
fn head_commit(git: &Path) -> Option<String> {
    let head = git_text(&git.join("HEAD"));
    let Some(name) = head.trim().strip_prefix("ref:") else {
        return object_name(&head);
    };
    let name = name.trim();
    // A name read from a file must not lead out of the folder.
    let parts_ok = name
        .split('/')
        .all(|part| !part.is_empty() && part != "." && part != "..");
    if !name.starts_with("refs/") || !parts_ok || name.contains(['\\', ':']) {
        return None;
    }
    object_name(&git_text(&git.join(name))).or_else(|| {
        let packed = git_bytes(&git.join("packed-refs"), 0, 16 << 20)?;
        String::from_utf8_lossy(&packed).lines().find_map(|line| {
            let (commit, rest) = line.split_once(' ')?;
            (rest.trim_end() == name).then(|| object_name(commit))?
        })
    })
}

fn inflate(bytes: &[u8]) -> Option<Vec<u8>> {
    miniz_oxide::inflate::decompress_to_vec_zlib_with_limit(bytes, MAX_COMMIT as usize).ok()
}

/// A commit stored as a file of its own, without its `commit <size>` header.
fn loose_object(objects: &Path, name: &str) -> Option<Vec<u8>> {
    let bytes = git_bytes(&objects.join(&name[..2]).join(&name[2..]), 0, MAX_COMMIT)?;
    let object = inflate(&bytes)?;
    let rest = object.strip_prefix(b"commit ")?;
    let end = rest.iter().position(|b| *b == 0)?;
    Some(rest[end + 1..].to_vec())
}

/// A commit in a pack, which is how a fresh clone holds it.
fn packed_object(objects: &Path, name: &str) -> Option<Vec<u8>> {
    let id: Vec<u8> = (0..name.len())
        .step_by(2)
        .map(|at| u8::from_str_radix(&name[at..at + 2], 16).ok())
        .collect::<Option<_>>()?;
    let packs = objects.join("pack");
    // A repository that is repacked now and then holds a few packs: a folder of thousands is
    // not looked through.
    let indexes = fs::read_dir(packs)
        .ok()?
        .take(1_024)
        .flatten()
        .map(|entry| entry.path());
    let mut indexes = indexes.filter(|path| path.extension().is_some_and(|end| end == "idx"));
    indexes.by_ref().take(64).find_map(|index| {
        let offset = pack_offset(&index, &id)?;
        pack_commit(&index.with_extension("pack"), offset)
    })
}

/// Where a pack holds the object, from its index (version 2).
fn pack_offset(index: &Path, id: &[u8]) -> Option<u64> {
    let read = |at: u64, length: usize| -> Option<Vec<u8>> {
        git_bytes(index, at, length as u64).filter(|bytes| bytes.len() == length)
    };
    let head = read(0, 8 + 256 * 4)?;
    if head[..8] != [0xff, b't', b'O', b'c', 0, 0, 0, 2] {
        return None;
    }
    let number = |bytes: &[u8]| u64::from(u32::from_be_bytes(bytes.try_into().expect("four")));
    let fan = |n: usize| number(&head[8 + n * 4..12 + n * 4]);
    let count = fan(255);
    let (mut low, mut high) = (
        if id[0] == 0 {
            0
        } else {
            fan(id[0] as usize - 1)
        },
        fan(id[0] as usize),
    );
    if low > high || high > count {
        return None;
    }
    let (names, width) = (8 + 256 * 4, id.len() as u64);
    let found = loop {
        if low >= high {
            return None;
        }
        let middle = low + (high - low) / 2;
        match read(names + middle * width, id.len())?.as_slice().cmp(id) {
            std::cmp::Ordering::Less => low = middle + 1,
            std::cmp::Ordering::Greater => high = middle,
            std::cmp::Ordering::Equal => break middle,
        }
    };
    // After the names come a checksum and a 4-byte offset for each object.
    let offsets = names + count * width + count * 4;
    let offset = number(&read(offsets + found * 4, 4)?);
    if offset & 0x8000_0000 == 0 {
        return Some(offset);
    }
    // Packs over 2 GB keep large offsets in a table of 8-byte numbers after the small ones.
    let large = read(offsets + count * 4 + (offset & 0x7fff_ffff) * 8, 8)?;
    Some(u64::from_be_bytes(large.try_into().expect("eight")))
}

/// The commit at `offset` of a pack. A commit stored as a change to another object is not read.
fn pack_commit(pack: &Path, offset: u64) -> Option<Vec<u8>> {
    let head = git_bytes(pack, offset, 16)?;
    let (kind, mut size, mut shift) = (head.first()? >> 4 & 7, u64::from(head[0] & 15), 4);
    let mut used = 1;
    while head[used - 1] & 0x80 != 0 {
        // A size beyond 64 bits is not a commit's.
        if shift > 57 {
            return None;
        }
        let byte = *head.get(used)?;
        size |= u64::from(byte & 0x7f) << shift;
        (used, shift) = (used + 1, shift + 7);
    }
    // Kind 1 is a commit.
    if kind != 1 || size > MAX_COMMIT {
        return None;
    }
    // Compressed text is at most a little longer than the text.
    let bytes = git_bytes(pack, offset + used as u64, size + size / 8 + 64)?;
    inflate(&bytes).filter(|text| text.len() as u64 == size)
}

/// The time on a `committer` (or reflog) line: `Name <mail> 1700000000 +0100`, in milliseconds.
fn signed_at(text: &[u8], field: &str) -> Option<i64> {
    let text = String::from_utf8_lossy(text);
    let line = text
        .lines()
        .take_while(|line| !line.is_empty())
        .find_map(|line| line.strip_prefix(field))?;
    let mut parts = line.rsplit(' ');
    parts.next()?;
    parts.next()?.parse::<i64>().ok()?.checked_mul(1000)
}

/// When `HEAD` last moved, from the end of its log.
fn last_move(git: &Path) -> Option<i64> {
    const TAIL: u64 = 8 * 1024;
    let log = git.join("logs").join("HEAD");
    let size = fs::symlink_metadata(&log).ok()?.len();
    let tail = git_bytes(&log, size.saturating_sub(TAIL), TAIL)?;
    let tail = String::from_utf8_lossy(&tail);
    let line = tail.lines().rev().find(|line| !line.trim().is_empty())?;
    // `old new Name <mail> 1700000000 +0100<TAB>message`
    let (signed, _) = line.split_once('\t')?;
    signed_at(format!("x {signed}").as_bytes(), "x ")
}

fn git(dir: &Path, marker_is_dir: bool) -> Git {
    let marker = dir.join(".git");
    if !marker_is_dir {
        let link = git_text(&marker);
        return if link.replace('\\', "/").contains("/worktrees/") {
            Git::LinkedWorktree
        } else {
            Git::Repo(None)
        };
    }
    let config = git_text(&marker.join("config"));
    let origin = config
        .lines()
        .map(str::trim)
        .skip_while(|line| *line != "[remote \"origin\"]")
        .skip(1)
        .take_while(|line| !line.starts_with('['))
        .find_map(|line| line.strip_prefix("url")?.trim_start().strip_prefix('='))
        .map(origin_key);
    Git::Repo(origin.map(|origin| {
        Arc::new(Repo {
            root: dir.to_path_buf(),
            origin,
            head: head(dir),
        })
    }))
}

/// `https://host/a/b.git` and `git@host:a/b` name one repository.
fn origin_key(url: &str) -> String {
    let url = url.trim().to_lowercase().replace([':', '\\'], "/");
    let url = url.rsplit_once('@').map_or(url.as_str(), |(_, rest)| rest);
    let url = url.trim_end_matches('/').trim_end_matches(".git");
    let parts: Vec<&str> = url.split('/').filter(|part| !part.is_empty()).collect();
    parts[parts.len().saturating_sub(3)..].join("/")
}

fn skipped(name: &str) -> bool {
    SKIPPED.contains(&name.to_lowercase().as_str())
}

/// A cloud file that is not on this PC: reading it would download it.
#[cfg(windows)]
fn is_remote(metadata: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    // OFFLINE | RECALL_ON_OPEN | RECALL_ON_DATA_ACCESS
    metadata.file_attributes() & (0x1000 | 0x4_0000 | 0x40_0000) != 0
}
#[cfg(not(windows))]
fn is_remote(_: &fs::Metadata) -> bool {
    false
}

struct Found {
    path: PathBuf,
    size: i64,
    modified: i64,
    repo: Option<Arc<Repo>>,
    /// When its text was written, among clones: the file's time until `stamp_versions`.
    version: i64,
}

fn found(path: PathBuf, metadata: &fs::Metadata, repo: Option<Arc<Repo>>) -> Found {
    let modified = metadata
        .modified()
        .ok()
        .and_then(|at| at.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |at| at.as_millis() as i64);
    Found {
        path,
        size: metadata.len() as i64,
        modified,
        repo,
        version: modified.min(now_ms() as i64),
    }
}

/// Visit every Markdown file below `root`. Returns the places that could not be read: what the
/// index knows below them is kept, so an unplugged drive never empties the list.
/// `enough` is asked after each folder and may end the walk early.
fn walk(
    root: &Path,
    control: &Control,
    enough: &dyn Fn() -> bool,
    visit: &mut dyn FnMut(Found),
) -> Vec<PathBuf> {
    let mut unread = Vec::new();
    let mut stack: Vec<(PathBuf, Option<Arc<Repo>>)> = vec![(root.to_path_buf(), None)];
    let mut dirs = 0usize;
    while let Some((dir, mut repo)) = stack.pop() {
        dirs += 1;
        if dirs.is_multiple_of(500) {
            (control.pause)();
        }
        if control.stopped() {
            break;
        }
        let entries: std::io::Result<Vec<_>> = fs::read_dir(&dir).and_then(Iterator::collect);
        let Ok(entries) = entries else {
            unread.push(dir);
            continue;
        };
        // `DirEntry::metadata` costs no extra call on Windows and does not follow links.
        let entries: Vec<_> = entries
            .into_iter()
            .filter_map(|entry| match entry.metadata() {
                Ok(metadata) => Some((entry, metadata)),
                Err(_) => {
                    unread.push(entry.path());
                    None
                }
            })
            .collect();
        if let Some((_, marker)) = entries.iter().find(|(e, _)| e.file_name() == ".git") {
            match git(&dir, marker.is_dir()) {
                Git::LinkedWorktree if dir != root => continue,
                Git::LinkedWorktree => repo = None,
                Git::Repo(found) => repo = found,
            }
        }
        for (entry, metadata) in entries {
            if metadata.is_dir() {
                if !skipped(&entry.file_name().to_string_lossy()) {
                    stack.push((entry.path(), repo.clone()));
                }
            } else if metadata.is_file()
                && is_markdown(Path::new(&entry.file_name()))
                && !is_remote(&metadata)
            {
                visit(found(entry.path(), &metadata, repo.clone()));
            }
        }
        if enough() {
            break;
        }
    }
    unread
}

/// Is this path a document of one of `roots` right now, by the rules of `walk`?
pub fn is_document(path: &Path, roots: &[PathBuf]) -> bool {
    locate(path, roots).is_some()
}

fn locate(path: &Path, roots: &[PathBuf]) -> Option<Found> {
    if !is_markdown(path) {
        return None;
    }
    let metadata = fs::symlink_metadata(path).ok()?;
    if !metadata.is_file() || is_remote(&metadata) {
        return None;
    }
    let repo = roots.iter().find_map(|root| repo_below(root, path))?;
    Some(found(path.to_path_buf(), &metadata, repo))
}

/// `None` when `walk(root)` would not reach `path`; otherwise the checkout it belongs to, if any.
fn repo_below(root: &Path, path: &Path) -> Option<Option<Arc<Repo>>> {
    let below = path.parent()?.strip_prefix(root).ok()?;
    let (mut dir, mut repo) = (root.to_path_buf(), None);
    let mut parts = below.components();
    loop {
        if let Ok(marker) = fs::symlink_metadata(dir.join(".git")) {
            match git(&dir, marker.is_dir()) {
                Git::LinkedWorktree if dir != root => return None,
                Git::LinkedWorktree => repo = None,
                Git::Repo(found) => repo = found,
            }
        }
        let Some(part) = parts.next() else {
            return Some(repo);
        };
        dir.push(part);
        let linked = fs::symlink_metadata(&dir).map_or(true, |m| m.file_type().is_symlink());
        if linked || skipped(&part.as_os_str().to_string_lossy()) {
            return None;
        }
    }
}

/// A file the index knows, during one `sync`.
struct Known {
    id: i64,
    size: i64,
    modified: i64,
    /// Which clones it is compared with: follows the checkout's `origin`.
    twin: i64,
    reached: bool,
}

/// When each path was last opened, by `seen_key`.
struct Opened<'a> {
    ask: &'a dyn Fn() -> HashMap<String, u64>,
    known: HashMap<String, u64>,
    asked: Option<Instant>,
}

impl<'a> Opened<'a> {
    fn new(ask: &'a dyn Fn() -> HashMap<String, u64>) -> Self {
        let (known, asked) = (HashMap::new(), None);
        Self { ask, known, asked }
    }
    /// Ask again, at most once a second. Before a write begins, never during one: whoever answers
    /// may be busy, and others wait for the write.
    fn refresh(&mut self) {
        if self
            .asked
            .is_none_or(|at| at.elapsed() > Duration::from_secs(1))
        {
            self.known = (self.ask)();
            self.asked = Some(Instant::now());
        }
    }
    fn at(&self, key: &str) -> Option<i64> {
        self.known.get(key).map(|at| *at as i64)
    }
}

#[cfg(test)]
pub fn sync(db: &mut Connection, roots: &[PathBuf], control: &Control) -> Result<usize> {
    sync_opened(db, roots, control, &HashMap::new)
}

/// Bring the index up to date with the folders. Only files whose size or time changed are read,
/// newest first, so the documents that matter most are searchable within seconds. Returns how
/// many files changed. `opened` says when each path was last opened, so that a text that was read
/// counts as read wherever it is found next.
pub fn sync_opened(
    db: &mut Connection,
    roots: &[PathBuf],
    control: &Control,
    opened: &dyn Fn() -> HashMap<String, u64>,
) -> Result<usize> {
    sync_within(db, roots, control, opened, GLIMPSE)
}

fn sync_within(
    db: &mut Connection,
    roots: &[PathBuf],
    control: &Control,
    opened: &dyn Fn() -> HashMap<String, u64>,
    look: Duration,
) -> Result<usize> {
    let started = now_ms() as i64;
    let mut opened = Opened::new(opened);
    glimpse(db, roots, control, &mut opened, look)?;
    // What `glimpse` read, now or in a run that ended before its walk did, is read again: which of
    // several copies stands for a document follows from the order they are read in.
    let mut glimpsed: bool =
        db.query_row("SELECT roots=? FROM state", [PROVISIONAL], |row| row.get(0))?;
    let mut known: HashMap<String, Known> = db
        .prepare("SELECT key, id, size, modified, twin FROM files WHERE NOT ?")?
        .query_map([glimpsed], |row| {
            let known = Known {
                id: row.get(1)?,
                size: row.get(2)?,
                modified: row.get(3)?,
                twin: row.get(4)?,
                reached: false,
            };
            Ok((row.get(0)?, known))
        })?
        .collect::<Result<_>>()?;
    let mut fresh: Vec<Found> = Vec::new();
    let mut added = HashSet::new();
    let mut unread: Vec<String> = Vec::new();
    for root in roots {
        let missed = walk(root, control, &|| false, &mut |file| {
            let key = seen_key(&file.path);
            // Overlapping pinned folders reach one file twice.
            let new = match known.get_mut(&key) {
                Some(entry) => {
                    // A clone whose `origin` changed is compared with other clones from now on,
                    // although its files did not change (#414).
                    let changed = entry.size != file.size
                        || entry.modified != file.modified
                        || entry.twin != twin(&file);
                    !std::mem::replace(&mut entry.reached, true) && changed
                }
                None => added.insert(key),
            };
            if new {
                fresh.push(file);
            }
        });
        unread.extend(missed.iter().map(|dir| seen_key(dir)));
    }
    if control.stopped() {
        return Ok(0);
    }
    let pinned: Vec<String> = roots.iter().map(|root| seen_key(root)).collect();
    let before: String = db.query_row("SELECT roots FROM state", [], |row| row.get(0))?;
    let unpinned = before
        .lines()
        .any(|root| !pinned.iter().any(|now| now == root));
    let pinned = pinned.join("\n");
    if !glimpsed {
        db.execute(
            "UPDATE state SET roots=?1, leftover=(leftover OR ?2)",
            params![pinned, unpinned],
        )?;
    }
    let gone: Vec<i64> = known
        .iter()
        .filter(|(key, file)| {
            !file.reached && !unread.iter().any(|dir| Path::new(key).starts_with(dir))
        })
        .map(|(_, file)| file.id)
        .collect();
    drop((known, added));
    for batch in gone.chunks(BATCH * 10) {
        opened.refresh();
        let tx = write(db)?;
        for id in batch {
            forget(&tx, *id, &opened)?;
        }
        tx.commit()?;
        if control.stopped() {
            return Ok(0);
        }
    }
    // Words of removed documents stay in the file until it is merged, and an unpinned folder must
    // not leave its words behind: before the reading starts, which can take a while.
    tidy(db, control)?;
    fresh.sort_unstable_by_key(|file| std::cmp::Reverse(file.modified));
    stamp_versions(fresh.iter_mut(), global_cache(), STAGED_BUDGET);
    let total = fresh.len();
    (control.progress)(0, total);
    for (n, batch) in fresh.chunks(BATCH).enumerate() {
        if control.stopped() {
            return Ok(0);
        }
        // Replaced in one step, so the list is never empty in between.
        let replace = std::mem::take(&mut glimpsed).then_some(pinned.as_str());
        store_batch(db, batch, &mut opened, replace)?;
        (control.progress)(((n + 1) * BATCH).min(total), total);
        (control.pause)();
    }
    if glimpsed {
        store_batch(db, &[], &mut opened, Some(&pinned))?;
    }
    // What went before this walk and is nowhere now is not a rename any more.
    db.execute("DELETE FROM gone WHERE at<?", [started])?;
    db.execute("UPDATE state SET walked=?", [started])?;
    // Edited files rewrote words. A large first index is merged for speed.
    if total > 2_000 {
        db.execute("UPDATE state SET leftover=1", [])?;
    }
    tidy(db, control)?;
    // A reader may hold the log open; the next run truncates it then.
    let _ = checkpoint(db);
    db.execute_batch("PRAGMA shrink_memory")?;
    Ok(total + gone.len())
}

/// The first index only: walking every folder can take minutes (five for 66,000 folders on a busy
/// PC, #414), and until it ends nothing is known to be the newest. So look for a moment, share the
/// time among the folders, and index the newest of what turned up. The first batch after the walk
/// replaces them. Folders that are walked within the time are left to that walk.
fn glimpse(
    db: &mut Connection,
    roots: &[PathBuf],
    control: &Control,
    opened: &mut Opened,
    look: Duration,
) -> Result<()> {
    // Texts that just went are recognised by the walk when they come back (`gone`): not twice.
    let known = "SELECT EXISTS(SELECT 1 FROM files) OR EXISTS(SELECT 1 FROM gone)";
    if db.query_row(known, [], |row| row.get(0))? {
        return Ok(());
    }
    let start = Instant::now();
    let mut files: HashMap<String, Found> = HashMap::new();
    let cut = std::cell::Cell::new(false);
    let brief = Control {
        stop: control.stop,
        progress: &|_, _| {},
        pause: &|| {},
    };
    for (n, root) in (1u32..).zip(roots) {
        let until = look * n / roots.len() as u32;
        // Asked after each folder, so every pinned folder gives at least its own files.
        let enough = || {
            let late = start.elapsed() >= until;
            cut.set(cut.get() || late);
            late
        };
        walk(root, &brief, &enough, &mut |file| {
            files.entry(seen_key(&file.path)).or_insert(file);
        });
    }
    if !cut.get() || control.stopped() {
        return Ok(());
    }
    let mut files: Vec<Found> = files.into_values().collect();
    files.sort_unstable_by_key(|file| std::cmp::Reverse(file.modified));
    files.truncate(GLIMPSED);
    stamp_versions(files.iter_mut(), global_cache(), STAGED_BUDGET);
    // First, so that no early file can ever be taken for a settled one.
    db.execute("UPDATE state SET roots=?", [PROVISIONAL])?;
    let mut done = 0;
    for batch in files.chunks(BATCH) {
        if control.stopped() {
            break;
        }
        store_batch(db, batch, opened, None)?;
        done += batch.len();
        // How many there are in all is not known yet.
        (control.progress)(done, 0);
        (control.pause)();
    }
    Ok(())
}

/// Read a batch of files and index them in one transaction. With `replace`, the pinned folders,
/// they take the place of all that is there: what `glimpse` read.
fn store_batch(
    db: &mut Connection,
    batch: &[Found],
    opened: &mut Opened,
    replace: Option<&str>,
) -> Result<()> {
    // Read outside the transaction: a slow disk must not hold the write lock.
    let pages: Vec<_> = batch
        .iter()
        .filter_map(|f| Some((f, read(&f.path)?)))
        .collect();
    opened.refresh();
    let tx = write(db)?;
    if let Some(pinned) = replace {
        untidy(&tx)?;
        tx.execute_batch(
            "DELETE FROM files; DELETE FROM docs; INSERT INTO words(words) VALUES('delete-all');",
        )?;
        tx.execute("UPDATE state SET roots=?", [pinned])?;
    }
    for (file, page) in &pages {
        store(&tx, file, page, opened)?;
    }
    tx.commit()
}

/// Write the log into the file, so what was removed is gone from both.
/// `false` when a reader's snapshot kept part of the log, which then still holds what was removed.
fn checkpoint(db: &Connection) -> bool {
    db.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| {
        let (busy, log, done): (i64, i64, i64) = (row.get(0)?, row.get(1)?, row.get(2)?);
        Ok(busy == 0 && log == done)
    })
    .unwrap_or(false)
}

/// Words of removed or rewritten documents stay in the file until the word index is merged, and
/// their paths and titles can stay in the unused part of a page until the file is written anew.
/// Do both when they may be there; `false` when there was nothing to do. The indexer calls
/// this after every walk, and when it has been idle for a while after reported changes.
pub fn tidy(db: &mut Connection, control: &Control) -> Result<bool> {
    if is_tidy(db)? {
        return Ok(false);
    }
    let anew = done(merge(db, control))? && !control.stopped() && rewrite(db)?;
    // Until the log is written into the file and emptied, it still holds the removed words: a
    // search holding a snapshot leaves the index untidy, and the next tidy tries again (merging
    // a merged index costs next to nothing, writing the file anew does not). Also after a failure: on a full disk the log of the
    // attempt would go on filling it.
    if checkpoint(db) && anew {
        done(db.execute("UPDATE state SET leftover=0", []))?;
        checkpoint(db);
    }
    Ok(true)
}

/// `false` when a step of the clean-up could not be done now, as with a busy index or a full
/// disk: the index is as it was and still untidy, and the next tidy tries again.
fn done<T>(step: Result<T>) -> Result<bool> {
    match step {
        Ok(_) => Ok(true),
        Err(error) if is_damaged(&error) => Err(error),
        Err(_) => Ok(false),
    }
}

/// Write the whole file anew, so that only what is stored now is in it. `secure_delete` clears a
/// row where it is deleted, but SQLite does not clear the copy that stays behind when it moves
/// rows to another page to balance them (`rebuildPage`), and such a copy outlives its row (#414).
fn rewrite(db: &Connection) -> Result<bool> {
    done(db.execute_batch("VACUUM"))
}

/// No removed or rewritten words or paths wait in the file.
pub fn is_tidy(db: &Connection) -> Result<bool> {
    db.query_row("SELECT NOT leftover FROM state", [], |row| row.get(0))
}

/// Removed or rewritten words and paths may be in the file until `tidy` runs.
fn untidy(db: &Connection) -> Result<()> {
    db.prepare_cached("UPDATE state SET leftover=1")?
        .execute([])
        .map(|_| ())
}

/// Merge the word index into one segment, in short steps: others can write in between, and it
/// can be stopped.
fn merge(db: &Connection, control: &Control) -> Result<()> {
    let mut pages = -500; // A negative first step also picks up segments a merge would leave.
    while !control.stopped() {
        let before = db.total_changes();
        db.execute("INSERT INTO words(words, rank) VALUES('merge', ?)", [pages])?;
        if db.total_changes() - before < 2 {
            break;
        }
        pages = 500;
        (control.pause)();
    }
    Ok(())
}

#[cfg(test)]
pub fn touch(
    db: &mut Connection,
    paths: &HashSet<PathBuf>,
    roots: &[PathBuf],
    control: &Control,
) -> Result<usize> {
    touch_opened(db, paths, roots, control, &HashMap::new)
}

/// Apply changes the OS reported. Returns how many files changed. What they remove from the word
/// index stays in the file until `tidy`. `opened` as in `sync_opened`.
pub fn touch_opened(
    db: &mut Connection,
    paths: &HashSet<PathBuf>,
    roots: &[PathBuf],
    control: &Control,
    opened: &dyn Fn() -> HashMap<String, u64>,
) -> Result<usize> {
    let mut opened = Opened::new(opened);
    let paths: Vec<&PathBuf> = paths.iter().collect();
    let mut changed = 0;
    for batch in paths.chunks(BATCH) {
        if control.stopped() {
            break;
        }
        // A set: a file renamed only in case is reported under two spellings.
        let (mut pages, mut gone) = (Vec::new(), HashSet::new());
        for path in batch {
            let known: Option<(i64, i64, i64)> = db
                .prepare_cached("SELECT id, size, modified FROM files WHERE key=?")?
                .query_row([seen_key(path)], |row| {
                    Ok((row.get(0)?, row.get(1)?, row.get(2)?))
                })
                .optional()?;
            match (locate(path, roots), known) {
                (Some(file), Some((_, size, at))) if size == file.size && at == file.modified => {}
                (Some(file), _) => pages.extend(read(&file.path).map(|page| (file, page))),
                (None, Some((id, ..))) if left(path, roots) => {
                    gone.insert(id);
                }
                _ => {}
            }
        }
        stamp_versions(
            pages.iter_mut().map(|(file, _)| file),
            global_cache(),
            STAGED_BUDGET,
        );
        opened.refresh();
        let tx = write(db)?;
        for id in &gone {
            forget(&tx, *id, &opened)?;
        }
        for (file, page) in &pages {
            store(&tx, file, page, &opened)?;
        }
        tx.commit()?;
        changed += pages.len() + gone.len();
        (control.pause)();
    }
    Ok(changed)
}

/// `locate` found no document at `path`: is that certain, or is its drive unplugged or the file
/// locked? A file still there became a link, or a cloud file no longer on this PC.
fn left(path: &Path, roots: &[PathBuf]) -> bool {
    match fs::symlink_metadata(path) {
        Ok(_) => true,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => roots
            .iter()
            .any(|root| path.starts_with(root) && root.is_dir()),
        Err(_) => false,
    }
}

/// What one file contributes to the index.
struct Page {
    hash: [u8; 32],
    title: String,
    heads: String,
    body: String,
}

/// `None` too for a link, which may lead out of the folder, and a cloud file not on this PC.
fn read_bytes(path: &Path) -> Option<Vec<u8>> {
    let metadata = fs::symlink_metadata(path).ok()?;
    if !metadata.is_file() || is_remote(&metadata) {
        return None;
    }
    let mut bytes = Vec::new();
    File::open(path)
        .ok()?
        .take(MAX_TEXT)
        .read_to_end(&mut bytes)
        .ok()?;
    Some(bytes)
}

/// Search tolerates what the reader refuses: bad bytes become blanks instead of an error.
fn decode(bytes: &[u8]) -> String {
    let wide = |unit: fn([u8; 2]) -> u16| {
        let units = bytes[2..].as_chunks::<2>().0.iter().map(|&pair| unit(pair));
        String::from_utf16_lossy(&units.collect::<Vec<u16>>())
    };
    match bytes {
        [0xff, 0xfe, ..] => wide(u16::from_le_bytes),
        [0xfe, 0xff, ..] => wide(u16::from_be_bytes),
        [0xef, 0xbb, 0xbf, rest @ ..] => String::from_utf8_lossy(rest).into_owned(),
        _ => String::from_utf8_lossy(bytes).into_owned(),
    }
}

/// The first `MAX_TEXT` bytes, and a hash of the first `MAX_HASHED` (and of the size beyond it).
/// Up to `MAX_TEXT` the hash is the SHA-256 of the bytes, as it always was.
fn read_hashed(path: &Path) -> Option<(Vec<u8>, [u8; 32])> {
    let metadata = fs::symlink_metadata(path).ok()?;
    if !metadata.is_file() || is_remote(&metadata) {
        return None;
    }
    let mut file = File::open(path).ok()?;
    let mut bytes = Vec::new();
    (&mut file).take(MAX_TEXT).read_to_end(&mut bytes).ok()?;
    let mut hash = Sha256::new();
    hash.update(&bytes);
    if bytes.len() as u64 == MAX_TEXT {
        let mut rest = (&mut file).take(MAX_HASHED - MAX_TEXT);
        let mut chunk = vec![0; 64 * 1024];
        loop {
            match rest.read(&mut chunk).ok()? {
                0 => break,
                n => hash.update(&chunk[..n]),
            }
        }
        if metadata.len() > MAX_HASHED {
            hash.update(metadata.len().to_le_bytes());
        }
    }
    Some((bytes, hash.finalize().into()))
}

fn read(path: &Path) -> Option<Page> {
    let (bytes, hash) = read_hashed(path)?;
    let text = decode(&bytes);
    let mut headings = headings(&text).into_iter().map(|heading| heading.text);
    let title = headings.next().unwrap_or_default();
    let mut body = String::new();
    // An embedded picture is one endless meaningless word.
    for line in text.lines().filter(|line| !line.contains(";base64,")) {
        body.push_str(line);
        body.push('\n');
    }
    Some(Page {
        hash,
        title: title.chars().take(200).collect(),
        heads: headings.map(|heading| heading + "\n").collect(),
        body,
    })
}

/// A heading and the lines it takes.
struct Heading {
    lines: std::ops::RangeInclusive<usize>,
    text: String,
}

/// The document's title from its front matter, then its headings, as the reader shows them: `#` and
/// underlined ones, not those in front matter or a code fence. The title is the first of all.
/// `tests/fixtures/document-titles.json` holds both sides to the same answers.
fn headings(text: &str) -> Vec<Heading> {
    /// The lines since the last blank one.
    enum Block {
        None,
        /// Starts at this line and byte: a line of `=` or `-` after it makes it a heading.
        Paragraph(usize, usize),
        /// A list, a quote, a table or raw HTML: after it such a line is a rule, or text.
        Other,
    }
    let (skipped, title) = front_matter(text);
    let mut found: Vec<Heading> = title.into_iter().collect();
    let mut block = Block::None;
    // Its mark, how many close it, and the column where the list item around it starts its text.
    let mut fence: Option<(char, usize, usize)> = None;
    for (n, line) in text.lines().enumerate().skip(skipped) {
        let start = line.trim_start_matches([' ', '\t']);
        let indent = &line[..line.len() - start.len()];
        let start = start.trim_end();
        let run = |mark: char| start.len() - start.trim_start_matches(mark).len();
        if let Some((mark, least, item)) = fence {
            // A line further left ends the list item, and the fence with it.
            if start.is_empty() || column(indent) >= item {
                if run(mark) >= least && run(mark) == start.len() {
                    fence = None;
                }
                continue;
            }
        }
        let inner = list_item(start);
        let item = inner.map_or(0, |inner| {
            column(&line[..indent.len() + start.len() - inner.len()])
        });
        fence = opened_fence(inner.unwrap_or(start)).map(|(mark, least)| (mark, least, item));
        if fence.is_some() {
            block = Block::None;
            continue;
        }
        if start.is_empty() {
            block = Block::None;
            continue;
        }
        // Indented code, or more of the block above.
        if indent.len() > 3 || indent.contains('\t') {
            continue;
        }
        let rest = &start[run('#')..];
        if (1..=6).contains(&run('#')) && (rest.is_empty() || rest.starts_with([' ', '\t'])) {
            // Marks at the end close the heading, but not those of "C#".
            let open = rest.trim_end_matches('#');
            let words = if open.ends_with([' ', '\t']) {
                open
            } else {
                rest
            }
            .trim();
            if !words.is_empty() && !open.is_empty() {
                let (lines, text) = (n..=n, words.to_string());
                found.push(Heading { lines, text });
            }
            block = Block::None;
            continue;
        }
        let underline = [run('='), run('-')].contains(&start.len());
        if let (true, Block::Paragraph(first, from)) = (underline, &block) {
            let until = line.as_ptr() as usize - text.as_ptr() as usize;
            let words: Vec<&str> = text[*from..until].split_whitespace().collect();
            let (lines, text) = (*first..=n, words.join(" "));
            found.push(Heading { lines, text });
            block = Block::None;
        } else if is_rule(start) {
            block = Block::None;
        } else if starts_other(start) {
            block = Block::Other;
        } else if matches!(block, Block::None) {
            block = Block::Paragraph(n, line.as_ptr() as usize - text.as_ptr() as usize);
        }
    }
    found
}

/// Where text after this stands: a tab goes to the next multiple of four.
fn column(before: &str) -> usize {
    before.chars().fold(0, |at, c| match c {
        '\t' => at / 4 * 4 + 4,
        _ => at + 1,
    })
}

/// The mark of the code fence this line opens, and how many of them must close it.
fn opened_fence(line: &str) -> Option<(char, usize)> {
    let mark = line.chars().next().filter(|c| ['`', '~'].contains(c))?;
    let info = line.trim_start_matches(mark);
    let marks = line.len() - info.len();
    // Backticks further on make it inline code.
    (marks >= 3 && (mark == '~' || !info.contains('`'))).then_some((mark, marks))
}

/// What a list item holds on its first line, without the bullet or number.
fn list_item(line: &str) -> Option<&str> {
    let number = line.trim_start_matches(|c: char| c.is_ascii_digit());
    let rest = match line.strip_prefix(['-', '*', '+']) {
        None if number.len() < line.len() => number.strip_prefix(['.', ')'])?,
        rest => rest?,
    };
    (rest.is_empty() || rest.starts_with([' ', '\t'])).then(|| rest.trim_start())
}

/// Three or more of `*`, `-` or `_`, with spaces between them or not.
fn is_rule(line: &str) -> bool {
    let marks = line.chars().filter(|c| !c.is_whitespace());
    ['*', '-', '_']
        .into_iter()
        .any(|mark| marks.clone().count() >= 3 && marks.clone().all(|c| c == mark))
}

/// Does this line start or turn its block into something other than a paragraph?
fn starts_other(line: &str) -> bool {
    // The line under a table's first one.
    let table = line.contains('-')
        && line.contains(['|', ':'])
        && line.chars().all(|c| "|:- \t".contains(c));
    let html = line
        .strip_prefix('<')
        .is_some_and(|tag| tag.starts_with(|c: char| "/!?".contains(c) || c.is_ascii_alphabetic()));
    let defines = line.starts_with('[') && line.contains("]:");
    list_item(line).is_some()
        || table
        || html
        || defines
        || line.starts_with(['>', '|'])
        || line.starts_with(":::")
        || line.starts_with("$$")
}

/// How many lines the text's front matter ends after, and the title in it. By the rules of
/// `readFrontMatter` in `src/render/frontmatter.ts`, so that the reader and the list agree.
fn front_matter(text: &str) -> (usize, Option<Heading>) {
    let fence = |line: &str, marks: &[&str]| marks.contains(&line.trim_end_matches([' ', '\t']));
    let none = (0, None);
    let empty = |line: &&str| line.trim().is_empty();
    let before = text.lines().take_while(empty).count();
    let mut lines = text.lines().skip(before);
    let toml = match lines.next() {
        Some(line) if fence(line, &["---"]) => false,
        Some(line) if fence(line, &["+++"]) => true,
        _ => return none,
    };
    let ends: &[&str] = if toml { &["+++"] } else { &["---", "..."] };
    let Some(count) = lines.position(|line| fence(line, ends)) else {
        return none;
    };
    let inner: Vec<&str> = text.lines().skip(before + 1).take(count).collect();
    let first = inner
        .iter()
        .find(|line| !line.trim().is_empty() && !line.trim_start().starts_with('#'));
    // Hugo's TOML is shown as written, so its title is not read either.
    if toml {
        if first.is_some_and(|line| toml_line(line)) {
            return (before + count + 2, None);
        }
        return none;
    }
    // Between two rules can stand anything. A first `key:` line settles it, on line 1.
    let plain = before == 0 && first.is_some_and(|line| key_line(line).is_some());
    if !plain && !all_fields(&inner, before > 0) {
        return none;
    }
    let title = inner.iter().enumerate().find_map(|(at, line)| {
        let (_, value) = key_line(line).filter(|(key, _)| *key == "title")?;
        let next = inner[at + 1..].iter();
        let more = next.take_while(|line| line.trim().is_empty() || line.starts_with(' '));
        let more = more.count();
        let text = yaml_text(value, &inner[at + 1..][..more].join(" "))?;
        let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
        let lines = before + at + 1..=before + at + 1 + more;
        (!text.is_empty()).then_some(Heading { lines, text })
    });
    (before + count + 2, title)
}

/// The key and the value of a `key: value` line at the top level.
fn key_line(line: &str) -> Option<(&str, &str)> {
    let quote = line.chars().next().filter(|c| ['"', '\''].contains(c));
    let (key, rest) = match quote {
        Some(quote) => line[1..].split_once(quote)?,
        None => {
            let part = |c: char| c.is_alphanumeric() || "_.-".contains(c);
            let end = line.find(|c| !part(c)).unwrap_or(line.len());
            line.split_at(end)
        }
    };
    let named = quote.is_some() || !(key.is_empty() || key.starts_with(['.', '-']));
    let value = rest.trim_start_matches([' ', '\t']).strip_prefix(':')?;
    let ends = value.is_empty() || value.starts_with([' ', '\t']);
    (named && ends).then(|| (key, value.trim()))
}

/// The key of a `key: value` line, also one such as `date created: x`, `$schema: x` or `a/b: x`:
/// up to four words, without the marks of Markdown or of a sentence, and not a numbered item.
/// `KEY_LINE` in `frontmatter.ts` has the same rules.
fn any_key(line: &str) -> Option<&str> {
    if let Some((key, _)) = key_line(line) {
        return Some(key);
    }
    let (key, value) = line.split_once(':')?;
    let key = key.trim_end_matches([' ', '\t']);
    let sign = |c: char| {
        matches!(c, '_' | '$' | '/' | '\u{2300}'..='\u{23FF}' | '\u{2600}'..='\u{27BF}'
            | '\u{2B00}'..='\u{2BFF}' | '\u{1F000}'..='\u{1FAFF}')
    };
    let bad = |c: char| (c.is_whitespace() && c != ' ') || "`*[]<>|{}\"\\#,;!".contains(c);
    let digits = key.trim_start_matches(|c: char| c.is_ascii_digit());
    let numbered =
        digits.len() < key.len() && (digits.starts_with(". ") || digits.starts_with(") "));
    let named = key.starts_with(|c: char| c.is_alphanumeric() || sign(c));
    let ends = value.is_empty() || value.starts_with([' ', '\t']);
    let words = key.split(' ').filter(|word| !word.is_empty()).count();
    (named && ends && !numbered && words <= 4 && !key.contains(bad)).then_some(key)
}

/// Whether every line is a field, a list item or an indented line, with enough fields that it is no
/// heading underlined with `---` ("Part one: the start"). `isYaml` in `frontmatter.ts`.
fn all_fields(inner: &[&str], below: bool) -> bool {
    let mut keys = inner.iter().filter_map(|line| any_key(line));
    let spaced = keys.next().is_some_and(|key| key.contains(' '));
    let enough = !(below || spaced) || keys.next().is_some();
    let part = |line: &&str| {
        let indented = line.starts_with(char::is_whitespace) && !line.trim().is_empty();
        indented || line.starts_with("- ") || any_key(line).is_some()
    };
    let first = inner.first().and_then(|line| any_key(line));
    enough && first.is_some() && inner.iter().all(part)
}

/// A `key = value` or `[table]` line of TOML. `TOML_START` in `frontmatter.ts`.
fn toml_line(line: &str) -> bool {
    let line = line.trim_start();
    if let Some(table) = line.strip_prefix('[') {
        let Some((_, rest)) = table.split_once(']') else {
            return false;
        };
        let rest = rest.strip_prefix(']').unwrap_or(rest);
        let rest = rest.trim_start_matches([' ', '\t']);
        return rest.is_empty() || rest.starts_with('#');
    }
    let rest = match line.chars().next().filter(|c| ['"', '\''].contains(c)) {
        Some(quote) => line[1..].split_once(quote).map(|(_, rest)| rest),
        None => {
            let part = |c: char| c.is_ascii_alphanumeric() || "_.-".contains(c);
            Some(line.trim_start_matches(part)).filter(|rest| rest.len() < line.len())
        }
    };
    rest.is_some_and(|rest| rest.trim_start_matches([' ', '\t']).starts_with('='))
}

/// A YAML value that is text; `more` are the indented lines after it, which belong to it.
fn yaml_text(value: &str, more: &str) -> Option<String> {
    let whole = format!("{value} {more}");
    let mut chars = whole.chars();
    match chars.next().filter(|_| !value.is_empty())? {
        '|' | '>'
            if value[1..]
                .chars()
                .all(|c| "+-".contains(c) || c.is_ascii_digit()) =>
        {
            Some(more.to_string())
        }
        quote @ ('"' | '\'') => {
            let mut text = String::new();
            while let Some(c) = chars.next() {
                match c {
                    '\\' if quote == '"' => match chars.next()? {
                        'n' | 't' => text.push(' '),
                        c => text.push(c),
                    },
                    c if c == quote => {
                        let rest = chars.as_str();
                        if quote == '"' || !rest.starts_with(quote) {
                            // Only a comment may follow.
                            let comment = rest.starts_with([' ', '\t']);
                            let rest = rest.trim_start();
                            return (rest.is_empty() || (comment && rest.starts_with('#')))
                                .then_some(text);
                        }
                        text.push(chars.next()?);
                    }
                    c => text.push(c),
                }
            }
            None
        }
        '#' | '[' | '{' | '&' | '*' | '!' | '%' | '@' | '`' => None,
        _ => {
            let comment = [" #", "\t#"].iter().filter_map(|mark| whole.find(mark));
            Some(whole[..comment.min().unwrap_or(whole.len())].to_string())
        }
    }
}

/// When the text of this copy was written, to choose among clones: for a file git wrote and
/// nobody changed since, the time of its commit (or its own, if older); otherwise its own time.
fn version(file: &Found, cache: &ParsedCache, budget: usize) -> i64 {
    let at = file.modified.min(now_ms() as i64);
    let Some((repo, head)) = file.repo.as_ref().and_then(|r| Some((r, r.head?))) else {
        return at;
    };
    // Staged later than the last checkout: newer than its commit.
    if file.modified > head.moved.saturating_add(CHECKOUT_SLACK) {
        return at;
    }
    let staged = staged_in(cache, budget, &repo.root, head.hash);
    let inside = file.path.strip_prefix(&repo.root).ok().map(|inside| {
        let parts: Vec<_> = inside.iter().map(|part| part.to_string_lossy()).collect();
        parts.join("/")
    });
    let recorded = staged
        .as_ref()
        .zip(inside)
        .and_then(|(staged, inside)| staged.get(&inside).copied());
    // Git keeps the size in 32 bits, and some builds keep whole seconds only.
    let unchanged = recorded.is_some_and(|(seconds, nanos, size)| {
        let written = i64::from(seconds) * 1_000 + i64::from(nanos / 1_000_000);
        size == file.size as u32
            && if nanos == 0 {
                file.modified.div_euclid(1_000) == i64::from(seconds)
            } else {
                file.modified == written
            }
    });
    if unchanged {
        head.commit.min(at)
    } else {
        at
    }
}

/// Set the version of each file, one checkout after another, so that each index is read once
/// however the files' times interleave.
fn stamp_versions<'a>(
    files: impl Iterator<Item = &'a mut Found>,
    cache: &ParsedCache,
    budget: usize,
) {
    let mut files: Vec<&mut Found> = files.collect();
    files.sort_by(|a, b| {
        let root = |file: &Found| file.repo.as_ref().map(|repo| repo.root.clone());
        root(a).cmp(&root(b))
    });
    for file in files {
        file.version = version(file, cache, budget);
    }
}

/// The same file in two clones of a repository gets one number, any other file its own.
fn twin(file: &Found) -> i64 {
    let name = match &file.repo {
        Some(repo) => {
            let inside = file.path.strip_prefix(&repo.root).unwrap_or(&file.path);
            format!("{}\n{}", repo.origin, seen_key(inside))
        }
        None => seen_key(&file.path),
    };
    let digest: [u8; 32] = Sha256::digest(name.as_bytes()).into();
    i64::from_le_bytes(digest[..8].try_into().expect("eight bytes"))
}

/// The text of `doc` leaves the path `key`, which held it from `since` on, and until `next` if
/// another text came: note whether it was read there, so that it counts as read under any other
/// path (#414). Only what is certain: of a look at `next` or later, which text it saw is not known.
/// An empty file is no document to recognise.
fn leave(
    db: &Connection,
    doc: i64,
    key: &str,
    since: i64,
    next: Option<i64>,
    opened: &Opened,
) -> Result<()> {
    let read = match opened.at(key) {
        Some(at) if at < since => OLDER_READ,
        Some(at) if next.is_none_or(|next| at < next) => THIS_READ,
        _ => return Ok(()),
    };
    let empty: [u8; 32] = Sha256::digest(b"").into();
    db.prepare_cached("UPDATE docs SET read=max(read, ?2) WHERE id=?1 AND hash<>?3")?
        .execute(params![doc, read, &empty[..]])
        .map(|_| ())
}

fn store(db: &Connection, file: &Found, page: &Page, opened: &Opened) -> Result<()> {
    // A clock that runs ahead must not pin a document to the top of the list.
    let written = file.modified.min(now_ms() as i64);
    let key = seen_key(&file.path);
    let before: Option<(i64, i64)> = db
        .prepare_cached("SELECT doc, since FROM files WHERE key=?")?
        .query_row([&key], |row| Ok((row.get(0)?, row.get(1)?)))
        .optional()?;
    let known: Option<(i64, bool, String)> = db
        .prepare_cached("SELECT id, report, key FROM docs WHERE hash=?")?
        .query_row([&page.hash[..]], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?))
        })
        .optional()?;
    let known_id = known.as_ref().map(|(doc, ..)| *doc);
    let replaced = before.filter(|(old, ..)| Some(*old) != known_id);
    // The text of a file that went a moment ago: renamed or moved, not new and not newer.
    let gone: Option<(i64, i64)> = db
        .prepare_cached("DELETE FROM gone WHERE hash=? RETURNING changed, read")?
        .query_row([&page.hash[..]], |row| Ok((row.get(0)?, row.get(1)?)))
        .optional()?;
    // A file that is moved keeps its date, so the date can be from before the text came here. At
    // the last walk this path held another text, or this text was elsewhere. When that walk was not
    // noted, the new text counts from the update on, and the old one only until the new one's date.
    let (mut since, mut until) = (written, written);
    if replaced.is_some() || gone.is_some() {
        let walked: i64 = db
            .prepare_cached("SELECT walked FROM state")?
            .query_row([], |row| row.get(0))?;
        since = since.max(walked.abs());
        until = until.max(walked);
    }
    // An edit of a text that was read, here or before it came here, is a change, not new.
    let mut read = 0;
    if let Some((old, from)) = replaced {
        leave(db, old, &key, from, Some(until), opened)?;
        let old: i64 = db
            .prepare_cached("SELECT read FROM docs WHERE id=?")?
            .query_row([old], |row| row.get(0))?;
        read = old.min(OLDER_READ);
    }
    let doc = match known {
        // A copy, a fresh clone or a touched file is not a change of the document.
        Some((doc, report, stands)) => {
            db.prepare_cached("UPDATE docs SET changed=min(changed, ?2) WHERE id=?1")?
                .execute([doc, written])?;
            // Of several copies, one named or filed as a report stands for the document. If the one
            // that stands could not be read (`settle`), the first that can gives its words now.
            let marked: Option<i64> = db
                .prepare_cached("SELECT modified FROM files WHERE key=?")?
                .query_row([&stands], |row| row.get(0))
                .optional()?;
            let owed = marked == Some(READ_AGAIN) || (marked == Some(RETITLE) && key == stands);
            if owed || (!report && is_report(&file.path)) {
                untidy(db)?;
                describe(db, doc, &file.path, Some(page))?;
            }
            doc
        }
        None => {
            let (changed, read) = match gone {
                Some((changed, read)) => (changed.min(written), read),
                None => (written, read),
            };
            db.prepare_cached(
                "INSERT INTO docs(hash,title,changed,report,key,read) VALUES(?,?,?,0,'',?)",
            )?
            .execute(params![&page.hash[..], page.title, changed, read])?;
            let doc = db.last_insert_rowid();
            describe(db, doc, &file.path, Some(page))?;
            doc
        }
    };
    db.prepare_cached(
        "INSERT INTO files(key,path,size,modified,doc,twin,version,since)
             VALUES(?,?,?,?,?,?,?,?)
         ON CONFLICT(key) DO UPDATE SET path=excluded.path, size=excluded.size,
             modified=excluded.modified, doc=excluded.doc, twin=excluded.twin,
             version=excluded.version,
             since=CASE WHEN doc=excluded.doc THEN since ELSE excluded.since END",
    )?
    .execute(params![
        key,
        file.path.to_string_lossy(),
        file.size,
        file.modified,
        doc,
        twin(file),
        file.version,
        since
    ])?;
    match replaced {
        Some((old, ..)) => settle(db, old),
        None => Ok(()),
    }
}

/// Let the file at `path` stand for the document: its name and folder are listed and searched.
/// Without a page (no copy could be read) it is listed without words, because those there are name
/// the file that stood for it before, and the next walk that reaches any copy reads it.
fn describe(db: &Connection, doc: i64, path: &Path, page: Option<&Page>) -> Result<()> {
    db.prepare_cached("UPDATE docs SET key=?2, report=?3 WHERE id=?1")?
        .execute(params![doc, seen_key(path), is_report(path)])?;
    db.prepare_cached("DELETE FROM words WHERE rowid=?")?
        .execute([doc])?;
    let Some(page) = page else {
        db.prepare_cached("UPDATE files SET modified=?2 WHERE doc=?1")?
            .execute([doc, READ_AGAIN])?;
        return Ok(());
    };
    let name = path.file_stem().unwrap_or_default().to_string_lossy();
    let folder = path.parent().unwrap_or(Path::new(""));
    let folders: Vec<_> = folder
        .components()
        .map(|part| part.as_os_str().to_string_lossy())
        .collect();
    let place = folders[folders.len().saturating_sub(5)..].join(" ");
    // The same text can have another title than an earlier version of MDviewer gave it.
    db.prepare_cached("UPDATE docs SET title=?2 WHERE id=?1")?
        .execute(params![doc, page.title])?;
    db.prepare_cached("INSERT INTO words(rowid,name,title,heads,place,body) VALUES(?,?,?,?,?,?)")?
        .execute(params![doc, name, page.title, page.heads, place, page.body])?;
    Ok(())
}

fn forget(db: &Connection, file: i64, opened: &Opened) -> Result<()> {
    // Its path can stay behind even when another copy keeps the document.
    untidy(db)?;
    let (doc, key, since): (i64, String, i64) = db
        .prepare_cached("DELETE FROM files WHERE id=? RETURNING doc, key, since")?
        .query_row([file], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?;
    leave(db, doc, &key, since, None, opened)?;
    settle(db, doc)
}

/// A file no longer holds this document: drop it with its last file, or let another copy stand
/// for it when the one that did is gone.
fn settle(db: &Connection, doc: i64) -> Result<()> {
    let copies: Vec<(String, PathBuf)> = db
        .prepare_cached("SELECT key, path FROM files WHERE doc=? ORDER BY id")?
        .query_map([doc], |row| {
            Ok((row.get(0)?, row.get::<_, String>(1)?.into()))
        })?
        .collect::<Result<_>>()?;
    if copies.is_empty() {
        untidy(db)?;
        db.prepare_cached(
            "INSERT OR REPLACE INTO gone(hash, changed, read, at)
                 SELECT hash, changed, read, ?2 FROM docs WHERE id=?1",
        )?
        .execute([doc, now_ms() as i64])?;
        db.prepare_cached("DELETE FROM docs WHERE id=?")?
            .execute([doc])?;
        db.prepare_cached("DELETE FROM words WHERE rowid=?")?
            .execute([doc])?;
        return Ok(());
    }
    let (hash, key): (Vec<u8>, String) = db
        .prepare_cached("SELECT hash, key FROM docs WHERE id=?")?
        .query_row([doc], |row| Ok((row.get(0)?, row.get(1)?)))?;
    if copies.iter().any(|(copy, _)| *copy == key) {
        return Ok(());
    }
    // One named or filed as a report first, then the oldest; of those, one that can be read.
    let mut paths: Vec<&PathBuf> = copies.iter().map(|(_, path)| path).collect();
    paths.sort_by_key(|path| !is_report(path));
    let same = |path: &&PathBuf| {
        let page = read(path).filter(|page| page.hash[..] == hash[..])?;
        Some(((*path).clone(), page))
    };
    untidy(db)?;
    match paths.iter().find_map(same) {
        Some((path, page)) => describe(db, doc, &path, Some(&page)),
        // None can be read, or all were edited since: their own change is on the way.
        None => describe(db, doc, paths[0], None),
    }
}

/// What agents write for a person to read: reports, plans, reviews and the like, by the words in
/// the file name and its folder.
pub fn is_report(path: &Path) -> bool {
    #[rustfmt::skip]
    const WORDS: [&str; 34] = [
        "report", "reports", "plan", "plans", "handoff", "handoffs", "handover", "audit", "audits",
        "review", "reviews", "summary", "summaries", "findings", "decision", "decisions", "adr",
        "proposal", "proposals", "recommendation", "recommendations", "research", "analysis",
        "spec", "specs", "design", "roadmap", "retro", "postmortem", "brief", "briefs", "strategy",
        "investigation", "evaluation",
    ];
    let named = |text: &std::ffi::OsStr| {
        text.to_string_lossy()
            .to_lowercase()
            .split(|c: char| !c.is_alphanumeric())
            .any(|word| WORDS.contains(&word))
    };
    path.file_stem().is_some_and(named)
        || path.parent().and_then(Path::file_name).is_some_and(named)
}

/// One document of the list or of a search.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Hit {
    pub path: PathBuf,
    pub title: String,
    /// When this text first appeared on this PC, not when a copy of it was made.
    pub changed: u64,
    /// The earliest its path can have held this text: opened before that, it was another one.
    pub since: u64,
    /// This text was read under a path that no longer holds it.
    pub read: bool,
    /// Only an older text was.
    pub older_read: bool,
}

/// Each document once, at the file that stands for it, among the files inside the pinned folders
/// `:pins` names (all files when it is NULL). A file of which another clone has a newer version is
/// outdated; a document with only outdated files is left out. Newer is by `version`, not by the
/// document's `changed`: a fresh clone of older text has new files.
const HIT: &str = "d.title, d.changed, f.path, f.since, d.read
    FROM docs d JOIN files f ON f.id=(
        SELECT id FROM (
            SELECT m.id, m.key<>d.key AS other FROM files m
            WHERE m.doc=d.id AND (PINNED m) AND NOT EXISTS(
                SELECT 1 FROM files g
                WHERE g.twin=m.twin AND g.doc<>m.doc AND (PINNED g)
                    AND (g.version, g.doc)>(m.version, m.doc)))
        ORDER BY other, id LIMIT 1)";

/// `PINNED x`: the file `x` is inside one of the folders `:pins` names, a JSON list of `seen_key`
/// prefixes that end in a separator.
fn pinned_sql(sql: &str) -> String {
    let mut out = sql.to_string();
    for alias in ["m", "g"] {
        out = out.replace(
            &format!("PINNED {alias}"),
            &format!(
                ":pins IS NULL OR EXISTS(SELECT 1 FROM json_each(:pins) p
                     WHERE substr({alias}.key, 1, length(p.value))=p.value)"
            ),
        );
    }
    out
}

/// The pinned folders as `:pins`: `None` lists every file of the index.
fn pins_param(pins: Option<&[PathBuf]>) -> Option<String> {
    pins.map(|roots| {
        let prefixes: Vec<String> = roots
            .iter()
            .map(|root| {
                let mut key = seen_key(root);
                if !key.ends_with(std::path::is_separator) {
                    key.push(std::path::MAIN_SEPARATOR);
                }
                key
            })
            .collect();
        serde_json::to_string(&prefixes).expect("a list of strings")
    })
}

fn hit(row: &rusqlite::Row) -> Result<Hit> {
    Ok(Hit {
        title: row.get(0)?,
        changed: row.get::<_, i64>(1)?.max(0) as u64,
        path: row.get::<_, String>(2)?.into(),
        since: row.get::<_, i64>(3)?.max(0) as u64,
        read: row.get::<_, i64>(4)? == THIS_READ,
        older_read: row.get::<_, i64>(4)? == OLDER_READ,
    })
}

/// Documents by the time their text last changed, newest first, each once, of those with a file in
/// `pins` (`None`: all). `keep` filters; `None` from it ends the list.
pub fn newest(
    db: &Connection,
    reports_only: bool,
    limit: usize,
    pins: Option<&[PathBuf]>,
    mut keep: impl FnMut(&Hit) -> Option<bool>,
) -> Result<Vec<Hit>> {
    let filter = if reports_only { "WHERE d.report" } else { "" };
    let mut query = db.prepare_cached(&pinned_sql(&format!(
        "SELECT {HIT} {filter} ORDER BY d.changed DESC, d.id"
    )))?;
    let mut rows = query.query(rusqlite::named_params! {":pins": pins_param(pins)})?;
    let mut hits = Vec::new();
    while hits.len() < limit {
        let Some(row) = rows.next()? else { break };
        let hit = hit(row)?;
        match keep(&hit) {
            Some(true) => hits.push(hit),
            Some(false) => {}
            None => break,
        }
    }
    Ok(hits)
}

/// Words too common to look for, unless nothing else was typed.
const STOP: &str = " a an and are as at be but by can did do does for from had has have how i if in into is it its just me my not of on or our so than that the their them then there these they this to up was we were what when where which who why will with would you your about ";

/// Accents and other marks that stand after their letter, as text from a Mac has them.
fn is_mark(c: char) -> bool {
    ('\u{300}'..='\u{36f}').contains(&c)
}

/// Part of a word, to the index too.
fn in_word(c: char) -> bool {
    c.is_alphanumeric() || is_mark(c)
}

/// The word in lower case and without accents, as the index has it: "Café" is "cafe".
fn fold(word: &str) -> String {
    /// What SQLite makes of each accented Latin letter, asked once: "é" is "e", but "ø" stays.
    fn plain() -> Result<HashMap<char, char>> {
        let mut db = Connection::open_in_memory()?;
        let tx = db.transaction()?;
        tx.execute_batch(
            "CREATE VIRTUAL TABLE letters USING fts5(letter, tokenize='unicode61 remove_diacritics 2');
             CREATE VIRTUAL TABLE plain USING fts5vocab(letters, instance);",
        )?;
        for letter in ('\u{c0}'..='\u{24f}').chain('\u{1e00}'..='\u{1eff}') {
            tx.prepare_cached("INSERT INTO letters(rowid, letter) VALUES(?, ?)")?
                .execute(params![letter as u32, letter.to_string()])?;
        }
        let mut terms = tx.prepare("SELECT doc, term FROM plain")?;
        let pairs = terms.query_map([], |row| Ok((row.get(0)?, row.get::<_, String>(1)?)))?;
        let pairs: Vec<(u32, String)> = pairs.collect::<Result<_>>()?;
        let pair =
            |(letter, term): (u32, String)| Some((char::from_u32(letter)?, term.chars().next()?));
        Ok(pairs.into_iter().filter_map(pair).collect())
    }
    static PLAIN: OnceLock<HashMap<char, char>> = OnceLock::new();
    let lower = word.to_lowercase();
    if lower.is_ascii() {
        return lower;
    }
    let plain = PLAIN.get_or_init(|| plain().unwrap_or_default());
    let letters = lower.chars().filter(|c| !is_mark(*c));
    letters.map(|c| *plain.get(&c).unwrap_or(&c)).collect()
}

/// The typed text as terms: `"quoted words"` stay together, the last word may be unfinished.
#[derive(Debug, PartialEq, Eq)]
pub struct Query {
    terms: Vec<String>,
    open_ended: bool,
}

impl Query {
    pub fn parse(text: &str) -> Self {
        let mut terms: Vec<(String, bool)> = Vec::new();
        for (n, part) in text.split('"').enumerate() {
            let words: Vec<String> = part
                .split(|c: char| !in_word(c))
                .filter(|word| !word.is_empty())
                .map(str::to_lowercase)
                .collect();
            if n % 2 == 1 && !words.is_empty() {
                terms.push((words.join(" "), true));
            } else {
                terms.extend(words.into_iter().map(|word| (word, false)));
            }
        }
        let mut open_ended = text.ends_with(in_word)
            && terms
                .last()
                .is_some_and(|(term, quoted)| !quoted && term.chars().count() >= 2);
        let common =
            |(term, quoted): &(String, bool)| !quoted && STOP.contains(&format!(" {term} "));
        if !terms.iter().all(common) {
            open_ended &= !terms.last().is_some_and(common);
            terms.retain(|term| !common(term));
        }
        let terms = terms.into_iter().map(|(term, _)| term).take(32).collect();
        Self { terms, open_ended }
    }

    pub fn is_empty(&self) -> bool {
        self.terms.is_empty()
    }

    /// FTS5 syntax. Terms hold only letters, digits and single spaces, so quoting is enough.
    fn expression(&self) -> String {
        let mut parts: Vec<String> = self.terms.iter().map(|t| format!("\"{t}\"")).collect();
        if self.open_ended {
            if let Some(last) = parts.last_mut() {
                last.push('*');
            }
        }
        parts.join(" OR ")
    }
}

/// The ids of the `limit` best matches, best first, and whether each has a file in `pins`.
/// `only_inside` ranks only those that do.
fn best(
    db: &Connection,
    query: &Query,
    limit: i64,
    pins: &Option<String>,
    only_inside: bool,
) -> Result<(Vec<i64>, bool)> {
    let filter = if only_inside {
        "AND EXISTS(SELECT 1 FROM files m WHERE m.doc=words.rowid AND (PINNED m))"
    } else {
        ""
    };
    // Words in the name and title count most, then headings, then folders and the text.
    let mut statement = db.prepare_cached(&pinned_sql(&format!(
        "WITH best AS MATERIALIZED (SELECT rowid AS id, bm25(words,10,10,3,2,1) AS score
             FROM words WHERE words MATCH :query {filter} ORDER BY score LIMIT :limit)
         SELECT id, EXISTS(SELECT 1 FROM files m WHERE m.doc=best.id AND (PINNED m))
             FROM best ORDER BY score"
    )))?;
    let rows = statement.query_map(
        rusqlite::named_params! {
            ":query": query.expression(), ":limit": limit, ":pins": pins,
        },
        |row| Ok((row.get::<_, i64>(0)?, row.get::<_, bool>(1)?)),
    )?;
    let rows: Vec<(i64, bool)> = rows.collect::<Result<_>>()?;
    let inside = rows.iter().all(|(_, inside)| *inside);
    Ok((rows.into_iter().map(|(id, _)| id).collect(), inside))
}

/// The best matches first, each document once, of those with a file in `pins` (`None`: all).
pub fn find(
    db: &Connection,
    query: &Query,
    limit: usize,
    pins: Option<&[PathBuf]>,
) -> Result<Vec<Hit>> {
    if query.is_empty() {
        return Ok(Vec::new());
    }
    // More than asked for: outdated versions among them drop out.
    let wanted = (limit * 3) as i64;
    let pins = pins_param(pins);
    // One view of the index for all questions below: the indexer may write in between, and a
    // number it frees can be given to another document. Ends when it is dropped.
    let db = db.unchecked_transaction()?;
    // Looking up the folder of every match costs more than ranking them (#414), so the best of
    // the whole index are taken first. They are the best of the pinned folders too when all of
    // them are inside; otherwise documents outside must be left out before the best are chosen,
    // so that they take no place among them.
    let best = match best(&db, query, wanted, &pins, false)? {
        (ids, true) => ids,
        (_, false) => best(&db, query, wanted, &pins, true)?.0,
    };
    let mut statement = db.prepare_cached(&pinned_sql(&format!(
        "SELECT {HIT} JOIN json_each(:best) b ON b.value=d.id ORDER BY b.key"
    )))?;
    let best = serde_json::to_string(&best).expect("a list of numbers");
    let hits = statement.query_map(rusqlite::named_params! {":best": best, ":pins": pins}, hit)?;
    hits.take(limit).collect()
}

#[cfg(test)]
fn count(db: &Connection) -> Result<usize> {
    db.query_row("SELECT count(*) FROM docs", [], |row| row.get::<_, i64>(0))
        .map(|count| count as usize)
}

/// Everything that changed before this counts as read.
pub fn baseline(db: &Connection) -> Result<u64> {
    db.query_row("SELECT baseline FROM state", [], |row| row.get::<_, i64>(0))
        .map(|at| at.max(0) as u64)
}

pub fn set_baseline(db: &Connection, at: u64) -> Result<()> {
    db.execute("UPDATE state SET baseline=?", [at as i64])
        .map(|_| ())
}

/// A word without its common endings ("plans", "planned"), roughly as the index stems.
/// Used only to mark words in a snippet; the index does the finding.
fn stem(word: &str) -> &str {
    let without = |word: &'_ str, end: &str, least: usize| {
        word.strip_suffix(end)
            .filter(|rest| rest.chars().count() >= least)
            .map(str::len)
    };
    let cut = ["ing", "ed", "s"]
        .iter()
        .find_map(|end| without(word, end, 3));
    let word = &word[..cut.unwrap_or(word.len())];
    // "cache", "caches" and "caching"; then "plan" and "planned".
    let word = &word[..without(word, "e", 4).unwrap_or(word.len())];
    let mut ends = word.char_indices().rev();
    match (ends.next(), ends.next()) {
        (Some((at, last)), Some((_, before))) if last == before && at > 2 => &word[..at],
        _ => word,
    }
}

/// Text cut into pieces; `true` marks a matched word.
pub type Snippet = Vec<(String, bool)>;

/// The line of a live file that holds the most of the query, with its matches marked.
pub fn snippet(path: &Path, query: &Query) -> Option<Snippet> {
    /// Characters shown, and how many of them may stand before the first match.
    const SHOWN: usize = 180;
    const LEAD: usize = 60;
    let text = decode(&read_bytes(path)?);
    let terms = query.terms.iter().flat_map(|t| t.split(' '));
    let terms: Vec<String> = terms.map(fold).collect();
    let matched = |word: &str| {
        let word = fold(word);
        terms.iter().enumerate().position(|(n, term)| {
            let unfinished = query.open_ended && n + 1 == terms.len();
            (unfinished && word.starts_with(term.as_str())) || stem(&word) == stem(term)
        })
    };
    let mut best: Option<(usize, &str)> = None;
    // The title is shown above the snippet already, also when front matter and a heading have it.
    // Not more than those two: every line is compared with them.
    let all = headings(&text);
    let titles = all.iter().take(2);
    let titles = titles.filter(|heading| heading.text == all[0].text);
    let titles: Vec<&Heading> = titles.collect();
    for (n, line) in text.lines().enumerate() {
        if titles.iter().any(|title| title.lines.contains(&n)) {
            continue;
        }
        let words = line.split(|c: char| !in_word(c));
        let score = words.filter_map(matched).collect::<HashSet<_>>().len();
        if score > best.map_or(0, |(score, _)| score) {
            best = Some((score, line));
            if score == terms.len() {
                break;
            }
        }
    }
    let line = best?
        .1
        .trim_start_matches(['#', '>', '-', '*', '|', ' ', '\t'])
        .trim_end();
    // Each piece is a word and the one character after it.
    let pieces = |text: &str| -> Vec<(String, String, bool)> {
        text.split_inclusive(|c: char| !in_word(c))
            .map(|piece| {
                let word = piece.trim_end_matches(|c: char| !in_word(c));
                let hit = !word.is_empty() && matched(word).is_some();
                (word.to_string(), piece[word.len()..].to_string(), hit)
            })
            .collect()
    };
    let all = pieces(line);
    let length = |piece: &(String, String, bool)| piece.0.chars().count() + piece.1.chars().count();
    let first = all.iter().position(|piece| piece.2).unwrap_or(0);
    let (mut from, mut lead) = (first, 0);
    while from > 0 && lead + length(&all[from - 1]) <= LEAD {
        from -= 1;
        lead += length(&all[from]);
    }
    let mut out: Snippet = Vec::new();
    let mut push = |text: &str, hit: bool| match out.last_mut() {
        _ if text.is_empty() => {}
        Some((last, marked)) if *marked == hit => last.push_str(text),
        _ => out.push((text.to_string(), hit)),
    };
    if from > 0 {
        push("… ", false);
    }
    let mut shown = 0;
    for piece in &all[from..] {
        if shown > 0 && shown + length(piece) > SHOWN {
            push("…", false);
            break;
        }
        shown += length(piece);
        // One endless word (a hash, a link) is cut too.
        push(&piece.0.chars().take(SHOWN).collect::<String>(), piece.2);
        push(&piece.1, false);
    }
    Some(out)
}

#[cfg(test)]
#[path = "search_scale_tests.rs"]
mod scale_tests;
#[cfg(test)]
#[path = "search_tests.rs"]
mod tests;
