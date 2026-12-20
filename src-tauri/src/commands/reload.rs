//! Live reload (companion push S1c). The watcher tells the webview only which
//! tokens changed; the webview then asks here what happened to each file.

use std::fs::{self, File};
use std::io::Read;
use std::path::Path;
use std::sync::Mutex;

use serde::Serialize;
use sha2::{Digest, Sha256};
use tauri::State;

use crate::file_policy::{
    decode_appended, is_append_only_path, is_local_file_path, read_markdown, Document, Encoding,
    EolState, FileIdentity, MAX_FILE_BYTES,
};
use crate::registry::{capture_revision, file_identity, Binding, Registry, Token};
use crate::DesktopState;

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(tag = "outcome", rename_all = "kebab-case")]
pub(crate) enum ReadResult {
    /// The bytes are the ones this binding last read or saved (e.g. our own save).
    Unchanged,
    /// Different bytes are on disk. `text` is present only when adopted.
    Changed {
        text: Option<String>,
        generation: u64,
        encoding: &'static str,
        eol: &'static str,
    },
    /// An append-only file (`.log`, `.jsonl`, `.ndjson`) grew with the same prefix as the
    /// bytes this binding read. `appended` is only the new tail, never the whole file.
    Appended {
        appended: String,
        generation: u64,
        encoding: &'static str,
        eol: &'static str,
        size: u64,
    },
    /// The file was moved or deleted. The open text is untouched.
    Missing,
    Failed {
        code: &'static str,
    },
}

/// Result of the digest-checked tail read for an append-only file.
#[derive(Debug)]
struct AppendedDocument {
    text: String,
    bytes: u64,
    digest: [u8; 32],
    identity: Option<FileIdentity>,
    eol_state: EolState,
}

enum Fetched {
    Full(Document),
    Appended(AppendedDocument),
}

fn lock(registry: &Mutex<Registry>) -> std::sync::MutexGuard<'_, Registry> {
    registry
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Re-read the bound file. With `adopt`, the binding moves to the new bytes, so a
/// later Save compares against them; without it, the binding keeps the old read
/// and a Save of the open text still conflicts (nothing is overwritten silently).
///
/// `seen` is the generation the webview holds. If the binding moved on without the
/// webview applying it (an adopt it then refused because edits were typed), a
/// re-read with `adopt` returns the text again instead of "unchanged".
pub(crate) fn reread(
    registry: &Mutex<Registry>,
    token: &Token,
    adopt: bool,
    seen: u64,
    tail: bool,
) -> ReadResult {
    reread_with(registry, token, adopt, seen, |path, binding| {
        if tail && adopt && binding.generation == seen {
            match read_appended(path, binding) {
                Ok(Some(appended)) => return Ok(Fetched::Appended(appended)),
                Ok(None) => {}
                Err(()) => return Err(()),
            }
        }
        read_markdown(path, MAX_FILE_BYTES, capture_revision)
            .map(Fetched::Full)
            .map_err(|_| ())
    })
}

/// The full read rejects decoded text over 25 MB. A UTF-16 file can decode to 1.5x its raw
/// bytes in UTF-8, so only tail-read one when the whole file cannot cross that decoded cap.
fn within_decoded_cap(encoding: Encoding, bytes: u64) -> bool {
    match encoding {
        Encoding::Utf8 | Encoding::Utf8Bom => bytes <= MAX_FILE_BYTES,
        Encoding::Utf16Le | Encoding::Utf16Be => bytes.saturating_mul(3) <= MAX_FILE_BYTES * 2,
    }
}

/// Read the bytes after the bound prefix, hashing them and keeping the total within the raw
/// and decoded caps. A file that grows while it is read can cross either cap here.
fn read_tail(
    file: &mut impl Read,
    buffer: &mut [u8],
    hasher: &mut Sha256,
    len: u64,
    encoding: Encoding,
) -> Result<Option<Vec<u8>>, ()> {
    let mut tail = Vec::new();
    loop {
        let read = file.read(buffer).map_err(|_| ())?;
        if read == 0 {
            break;
        }
        if len
            .saturating_add(tail.len() as u64)
            .saturating_add(read as u64)
            > MAX_FILE_BYTES
        {
            return Ok(None);
        }
        hasher.update(&buffer[..read]);
        tail.extend_from_slice(&buffer[..read]);
    }
    let bytes = len.saturating_add(tail.len() as u64);
    if tail.is_empty() || !within_decoded_cap(encoding, bytes) {
        return Ok(None);
    }
    Ok(Some(tail))
}

/// Read only the bytes appended to an append-only file when the prefix matches this binding.
/// Returns `Ok(None)` whenever the full read must decide (other kinds, truncation/rewrite,
/// unchanged length, decode failure or a cap hit).
fn read_appended(path: &Path, binding: &Binding) -> Result<Option<AppendedDocument>, ()> {
    // An empty file has no established encoding or line endings yet: let the full read
    // detect a BOM and the first content instead of decoding a leading BOM as text.
    if !is_append_only_path(path) || !is_local_file_path(path) || binding.len == 0 {
        return Ok(None);
    }
    let metadata = fs::metadata(path).map_err(|_| ())?;
    if !metadata.is_file() {
        return Err(());
    }
    if metadata.len() <= binding.len || metadata.len() > MAX_FILE_BYTES {
        return Ok(None);
    }
    let mut file = File::open(path).map_err(|_| ())?;
    let opened = file.metadata().map_err(|_| ())?;
    if !opened.is_file() {
        return Err(());
    }
    let expected = opened.len();
    if expected <= binding.len || !within_decoded_cap(binding.encoding, expected) {
        return Ok(None);
    }
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; 64 * 1024];
    let mut prefix = binding.len;
    while prefix > 0 {
        let want = prefix.min(buffer.len() as u64) as usize;
        let read = file.read(&mut buffer[..want]).map_err(|_| ())?;
        if read == 0 {
            return Ok(None);
        }
        hasher.update(&buffer[..read]);
        prefix -= read as u64;
    }
    let prefix_digest: [u8; 32] = hasher.clone().finalize().into();
    if prefix_digest != binding.digest {
        return Ok(None);
    }
    let Some(tail) = read_tail(
        &mut file,
        &mut buffer,
        &mut hasher,
        binding.len,
        binding.encoding,
    )?
    else {
        return Ok(None);
    };
    let bytes = binding.len + tail.len() as u64;
    let digest: [u8; 32] = hasher.finalize().into();
    let identity = file_identity(&file);
    let Ok(text) = decode_appended(tail, binding.encoding) else {
        return Ok(None);
    };
    let mut eol_state = binding.eol_state;
    eol_state.push(&text);
    Ok(Some(AppendedDocument {
        text,
        bytes,
        digest,
        identity,
        eol_state,
    }))
}

/// Reads happen outside the registry lock, so another re-read or a Save can move
/// the binding (its generation) while ours is in flight. A read that started before the binding
/// moved may hold older bytes; adopting it would install stale text as newer
/// (#256). Such a read is retried; after `READ_ATTEMPTS` it reports `busy` and
/// changes nothing (the next file event asks again).
const READ_ATTEMPTS: usize = 3;

fn reread_with(
    registry: &Mutex<Registry>,
    token: &Token,
    adopt: bool,
    seen: u64,
    read: impl Fn(&Path, &Binding) -> Result<Fetched, ()>,
) -> ReadResult {
    for _ in 0..READ_ATTEMPTS {
        let Some((path, before, snapshot)) = lock(registry)
            .get(token)
            .map(|binding| (binding.path.clone(), binding.generation, binding.clone()))
        else {
            return ReadResult::Failed { code: "revoked" };
        };
        crate::replace::recover_if_missing(&path);
        if !path.exists() {
            return ReadResult::Missing;
        }
        let fetched = match read(&path, &snapshot) {
            Ok(fetched) => fetched,
            Err(_) if !path.exists() => return ReadResult::Missing,
            Err(_) => return ReadResult::Failed { code: "unreadable" },
        };
        let mut registry = lock(registry);
        let Some(binding) = registry.get_mut(token) else {
            return ReadResult::Failed { code: "revoked" };
        };
        if binding.generation != before {
            match &fetched {
                Fetched::Appended(_) => continue,
                Fetched::Full(doc) if doc.digest != binding.digest => continue,
                _ => {}
            }
        }
        return match fetched {
            Fetched::Full(doc) => settle(binding, doc, adopt, seen),
            Fetched::Appended(doc) => settle_appended(binding, doc, adopt, seen),
        };
    }
    ReadResult::Failed { code: "busy" }
}

fn settle_appended(
    binding: &mut Binding,
    doc: AppendedDocument,
    adopt: bool,
    seen: u64,
) -> ReadResult {
    // The tail read is only attempted for a clean webview at this binding's generation.
    if !adopt || binding.generation != seen {
        return ReadResult::Failed { code: "busy" };
    }
    binding.identity = doc.identity;
    binding.digest = doc.digest;
    binding.len = doc.bytes;
    binding.eol_state = doc.eol_state;
    binding.eol = binding.eol_state.eol();
    binding.generation += 1;
    ReadResult::Appended {
        appended: doc.text,
        generation: binding.generation,
        encoding: binding.encoding.as_str(),
        eol: binding.eol.as_str(),
        size: doc.bytes,
    }
}

fn settle(binding: &mut Binding, doc: Document, adopt: bool, seen: u64) -> ReadResult {
    // Compare with the binding as it is now, not as it was before the read: a save
    // of ours that finished meanwhile must not look like an outside change.
    if doc.digest == binding.digest {
        // Same bytes (our own save echoing, or a rewrite with identical content):
        // follow a new identity silently so the next Save does not see "replaced".
        binding.identity = doc.identity;
        // A webview behind the binding is still out of date: never "unchanged".
        if binding.generation != seen {
            return ReadResult::Changed {
                text: adopt.then_some(doc.text),
                generation: binding.generation,
                encoding: binding.encoding.as_str(),
                eol: binding.eol.as_str(),
            };
        }
        return ReadResult::Unchanged;
    }
    if !adopt {
        return ReadResult::Changed {
            text: None,
            generation: binding.generation,
            encoding: binding.encoding.as_str(),
            eol: binding.eol.as_str(),
        };
    }
    binding.identity = doc.identity;
    binding.digest = doc.digest;
    binding.len = doc.bytes;
    binding.encoding = doc.encoding;
    binding.eol = doc.eol;
    binding.eol_state = doc.eol_state;
    binding.generation += 1;
    ReadResult::Changed {
        text: Some(doc.text),
        generation: binding.generation,
        encoding: binding.encoding.as_str(),
        eol: binding.eol.as_str(),
    }
}

#[tauri::command]
pub(crate) async fn read_document(
    state: State<'_, DesktopState>,
    token: String,
    adopt: bool,
    generation: u64,
    tail: bool,
) -> Result<ReadResult, String> {
    let Some(token) = Token::parse(&token) else {
        return Ok(ReadResult::Failed { code: "revoked" });
    };
    let registry = state.registry.clone();
    tauri::async_runtime::spawn_blocking(move || reread(&registry, &token, adopt, generation, tail))
        .await
        .map_err(|_| "The file could not be read again.".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(windows)]
    use crate::commands::save::save_bound;
    use crate::file_policy::{read_batch, Eol};

    fn open(registry: &Mutex<Registry>, path: &std::path::Path) -> Token {
        let doc = read_batch([path.to_path_buf()], capture_revision)
            .documents
            .pop()
            .unwrap();
        lock(registry)
            .register(Binding {
                path: doc.path,
                identity: doc.identity,
                digest: doc.digest,
                len: doc.bytes,
                encoding: doc.encoding,
                eol: doc.eol,
                eol_state: doc.eol_state,
                generation: 0,
            })
            .unwrap()
    }

    fn gen(registry: &Mutex<Registry>, token: &Token) -> u64 {
        lock(registry)
            .get(token)
            .map_or(0, |binding| binding.generation)
    }

    #[test]
    fn a_webview_behind_the_binding_gets_the_text_again_on_reload() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("live.md");
        std::fs::write(
            &path, b"one
",
        )
        .unwrap();
        let registry = Mutex::new(Registry::default());
        let token = open(&registry, &path);
        std::fs::write(
            &path,
            b"outside
",
        )
        .unwrap();
        // Adopted, but the webview refused to apply it (edits typed meanwhile).
        assert!(matches!(
            reread(&registry, &token, true, 0, false),
            ReadResult::Changed {
                text: Some(_),
                generation: 1,
                ..
            }
        ));
        // An explicit Reload from generation 0 still receives the text.
        assert_eq!(
            reread(&registry, &token, true, 0, false),
            ReadResult::Changed {
                text: Some(
                    "outside
"
                    .into()
                ),
                generation: 1,
                encoding: "utf-8",
                eol: "lf"
            }
        );
        assert_eq!(
            reread(&registry, &token, true, 1, false),
            ReadResult::Unchanged
        );
        assert!(
            matches!(
                reread(&registry, &token, false, 0, false),
                ReadResult::Changed {
                    text: None,
                    generation: 1,
                    ..
                }
            ),
            "a dirty document behind the binding stays marked changed"
        );
    }

    #[test]
    fn our_own_save_is_not_an_outside_change_and_outside_edits_are_adopted_only_on_request() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("live.md");
        std::fs::write(&path, b"one\r\n").unwrap();
        let registry = Mutex::new(Registry::default());
        let token = open(&registry, &path);
        assert_eq!(
            reread(&registry, &token, true, gen(&registry, &token), false),
            ReadResult::Unchanged
        );
        #[cfg(windows)]
        {
            assert!(matches!(
                save_bound(&registry, &token, 0, "two\n", false),
                crate::commands::save::SaveResult::Saved { .. }
            ));
            assert_eq!(
                reread(&registry, &token, false, gen(&registry, &token), false),
                ReadResult::Unchanged,
                "no echo"
            );
        }
        let generation = lock(&registry).get(&token).unwrap().generation;
        std::fs::write(&path, b"outside\n").unwrap();
        // Dirty document: report the change, keep the old read so Save conflicts.
        assert!(matches!(
            reread(&registry, &token, false, gen(&registry, &token), false),
            ReadResult::Changed { text: None, .. }
        ));
        assert_eq!(lock(&registry).get(&token).unwrap().generation, generation);
        // Clean document (or Reload): adopt the new bytes.
        assert_eq!(
            reread(&registry, &token, true, gen(&registry, &token), false),
            ReadResult::Changed {
                text: Some("outside\n".into()),
                generation: generation + 1,
                encoding: "utf-8",
                eol: "lf"
            }
        );
        assert_eq!(
            reread(&registry, &token, true, gen(&registry, &token), false),
            ReadResult::Unchanged
        );
        std::fs::remove_file(&path).unwrap();
        assert_eq!(
            reread(&registry, &token, true, gen(&registry, &token), false),
            ReadResult::Missing
        );
        lock(&registry).revoke(&token);
        assert_eq!(
            reread(&registry, &token, true, gen(&registry, &token), false),
            ReadResult::Failed { code: "revoked" }
        );
    }

    #[test]
    fn a_read_overtaken_by_a_newer_adopt_never_installs_the_older_bytes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("live.md");
        std::fs::write(
            &path, b"one
",
        )
        .unwrap();
        let registry = Mutex::new(Registry::default());
        let token = open(&registry, &path);
        std::fs::write(
            &path,
            b"version A
",
        )
        .unwrap();
        let reads = std::cell::Cell::new(0);
        // Read A captures "version A", then (before it takes the lock) read B sees
        // "version B" on disk and adopts it.
        let result = reread_with(&registry, &token, true, 0, |p, _| {
            let doc = read_markdown(p, MAX_FILE_BYTES, capture_revision);
            if reads.replace(reads.get() + 1) == 0 {
                std::fs::write(
                    p,
                    b"version B
",
                )
                .unwrap();
                assert!(matches!(
                    reread(&registry, &token, true, 0, false),
                    ReadResult::Changed { generation: 1, .. }
                ));
            }
            doc.map(Fetched::Full).map_err(|_| ())
        });
        assert_eq!(reads.get(), 2, "the overtaken read was retried");
        assert_eq!(
            result,
            ReadResult::Changed {
                text: Some(
                    "version B
"
                    .into()
                ),
                generation: 1,
                encoding: "utf-8",
                eol: "lf"
            },
            "A must not be installed over B"
        );
        assert_eq!(
            reread(&registry, &token, true, 1, false),
            ReadResult::Unchanged
        );
    }

    fn append_bytes(path: &std::path::Path, bytes: &[u8]) {
        use std::io::Write;
        let mut file = std::fs::OpenOptions::new().append(true).open(path).unwrap();
        file.write_all(bytes).unwrap();
    }

    fn encoded_tail(text: &str, encoding: Encoding) -> Vec<u8> {
        let mut bytes =
            crate::file_policy::encode_markdown(text, encoding, Eol::detect(text), true).unwrap();
        let bom = match encoding {
            Encoding::Utf8 => 0,
            Encoding::Utf8Bom => 3,
            Encoding::Utf16Le | Encoding::Utf16Be => 2,
        };
        bytes.drain(..bom);
        bytes
    }

    #[test]
    fn an_append_only_log_reads_only_the_new_tail_and_advances_the_binding() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("busy.log");
        std::fs::write(&path, b"one\n").unwrap();
        let registry = Mutex::new(Registry::default());
        let token = open(&registry, &path);
        append_bytes(&path, b"two\n");
        assert_eq!(
            reread(&registry, &token, true, 0, true),
            ReadResult::Appended {
                appended: "two\n".into(),
                generation: 1,
                encoding: "utf-8",
                eol: "lf",
                size: 8,
            }
        );
        {
            let binding = lock(&registry);
            let binding = binding.get(&token).unwrap();
            assert_eq!(binding.len, 8);
            assert_eq!(
                binding.digest,
                <[u8; 32]>::from(Sha256::digest(b"one\ntwo\n"))
            );
        }
        append_bytes(&path, b"three\n");
        assert_eq!(
            reread(&registry, &token, true, 1, true),
            ReadResult::Appended {
                appended: "three\n".into(),
                generation: 2,
                encoding: "utf-8",
                eol: "lf",
                size: 14,
            }
        );
        // An explicit Reload (`tail: false`) still receives the whole file.
        append_bytes(&path, b"four\n");
        assert_eq!(
            reread(&registry, &token, true, 2, false),
            ReadResult::Changed {
                text: Some("one\ntwo\nthree\nfour\n".into()),
                generation: 3,
                encoding: "utf-8",
                eol: "lf",
            }
        );
        // A dirty document is never offered an incremental tail and keeps the old binding.
        append_bytes(&path, b"five\n");
        assert!(matches!(
            reread(&registry, &token, false, 3, true),
            ReadResult::Changed {
                text: None,
                generation: 3,
                ..
            }
        ));
        assert_eq!(gen(&registry, &token), 3);
    }

    #[test]
    fn append_only_kinds_accept_upper_case_extensions() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("BUSY.LOG");
        std::fs::write(&path, b"one\n").unwrap();
        let registry = Mutex::new(Registry::default());
        let token = open(&registry, &path);
        append_bytes(&path, b"two\n");
        assert!(matches!(
            reread(&registry, &token, true, 0, true),
            ReadResult::Appended { .. }
        ));
    }

    #[test]
    fn a_rewritten_truncated_or_other_kind_file_falls_back_to_a_full_read() {
        let dir = tempfile::tempdir().unwrap();
        let registry = Mutex::new(Registry::default());
        let path = dir.path().join("notes.log");
        std::fs::write(&path, b"alpha\nbeta\n").unwrap();
        let token = open(&registry, &path);
        // Longer file with a different prefix: the digest check fails.
        std::fs::write(&path, b"rewritten line\n").unwrap();
        assert_eq!(
            reread(&registry, &token, true, 0, true),
            ReadResult::Changed {
                text: Some("rewritten line\n".into()),
                generation: 1,
                encoding: "utf-8",
                eol: "lf",
            }
        );
        // Truncation (smaller than the binding) is a change, never an append.
        std::fs::write(&path, b"short").unwrap();
        assert_eq!(
            reread(&registry, &token, true, 1, true),
            ReadResult::Changed {
                text: Some("short".into()),
                generation: 2,
                encoding: "utf-8",
                eol: "none",
            }
        );
        // Same-size rewrite.
        std::fs::write(&path, b"other").unwrap();
        assert_eq!(
            reread(&registry, &token, true, 2, true),
            ReadResult::Changed {
                text: Some("other".into()),
                generation: 3,
                encoding: "utf-8",
                eol: "none",
            }
        );
        // Only log and JSON Lines/NDJSON use the tail path.
        for name in ["notes.md", "notes.txt", "notes.json", "notes.csv"] {
            let path = dir.path().join(name);
            std::fs::write(&path, b"one\n").unwrap();
            let token = open(&registry, &path);
            append_bytes(&path, b"two\n");
            assert!(
                matches!(
                    reread(&registry, &token, true, 0, true),
                    ReadResult::Changed {
                        text: Some(_),
                        generation: 1,
                        ..
                    }
                ),
                "{name} must full-read"
            );
        }
    }

    #[test]
    fn appended_tail_keeps_encoding_and_merges_line_endings() {
        for (encoding, initial, appended) in [
            (Encoding::Utf8Bom, "caf\u{e9}\r\n", "more\n"),
            (Encoding::Utf16Le, "caf\u{e9}\r\n", "more\n"),
            (Encoding::Utf16Be, "caf\u{e9}\r\n", "more\n"),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("data.log");
            let source =
                crate::file_policy::encode_markdown(initial, encoding, Eol::Crlf, true).unwrap();
            std::fs::write(&path, &source).unwrap();
            let registry = Mutex::new(Registry::default());
            let token = open(&registry, &path);
            let tail = encoded_tail(appended, encoding);
            append_bytes(&path, &tail);
            assert_eq!(
                reread(&registry, &token, true, 0, true),
                ReadResult::Appended {
                    appended: appended.into(),
                    generation: 1,
                    encoding: encoding.as_str(),
                    eol: "mixed",
                    size: (source.len() + tail.len()) as u64,
                },
                "{encoding:?}"
            );
        }
    }

    #[test]
    fn a_crlf_pair_split_across_reads_stays_crlf() {
        let dir = tempfile::tempdir().unwrap();
        let registry = Mutex::new(Registry::default());
        let path = dir.path().join("busy.log");
        std::fs::write(&path, b"one\r\n").unwrap();
        let token = open(&registry, &path);
        // The writer appended "two\r" and the watcher read before the "\n".
        append_bytes(&path, b"two\r");
        assert_eq!(
            reread(&registry, &token, true, 0, true),
            ReadResult::Appended {
                appended: "two\r".into(),
                generation: 1,
                encoding: "utf-8",
                eol: "mixed",
                size: 9,
            }
        );
        append_bytes(&path, b"\n");
        assert_eq!(
            reread(&registry, &token, true, 1, true),
            ReadResult::Appended {
                appended: "\n".into(),
                generation: 2,
                encoding: "utf-8",
                eol: "crlf",
                size: 10,
            }
        );
        // Later uniform CRLF tails stay CRLF instead of sticking at mixed.
        append_bytes(&path, b"three\r\n");
        assert_eq!(
            reread(&registry, &token, true, 2, true),
            ReadResult::Appended {
                appended: "three\r\n".into(),
                generation: 3,
                encoding: "utf-8",
                eol: "crlf",
                size: 17,
            }
        );
        {
            let binding = lock(&registry);
            let binding = binding.get(&token).unwrap();
            assert_eq!(binding.eol, Eol::Crlf);
            assert_eq!(binding.eol_state.eol(), Eol::Crlf);
            assert_eq!(binding.len, 17);
        }
        assert_eq!(std::fs::read(&path).unwrap(), b"one\r\ntwo\r\nthree\r\n");
        assert_eq!(Eol::detect("one\r\ntwo\r\nthree\r\n"), Eol::Crlf);

        // An initial read that caught a trailing CR also pairs with a leading LF in the tail.
        let path = dir.path().join("initial.log");
        std::fs::write(&path, b"one\r").unwrap();
        let token = open(&registry, &path);
        append_bytes(&path, b"\ntwo\r\n");
        assert_eq!(
            reread(&registry, &token, true, 0, true),
            ReadResult::Appended {
                appended: "\ntwo\r\n".into(),
                generation: 1,
                encoding: "utf-8",
                eol: "crlf",
                size: 10,
            }
        );
        assert_eq!(lock(&registry).get(&token).unwrap().eol, Eol::Crlf);
    }

    #[test]
    fn the_first_append_to_an_empty_log_full_reads_to_detect_a_bom() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("fresh.log");
        std::fs::write(&path, b"").unwrap();
        let registry = Mutex::new(Registry::default());
        let token = open(&registry, &path);
        assert_eq!(
            lock(&registry).get(&token).unwrap().encoding,
            Encoding::Utf8
        );
        append_bytes(&path, b"\xef\xbb\xbfone\r\n");
        assert_eq!(
            reread(&registry, &token, true, 0, true),
            ReadResult::Changed {
                text: Some("one\r\n".into()),
                generation: 1,
                encoding: "utf-8-bom",
                eol: "crlf",
            }
        );
        let binding = lock(&registry);
        let binding = binding.get(&token).unwrap();
        assert_eq!(
            (binding.len, binding.encoding, binding.eol),
            (8, Encoding::Utf8Bom, Eol::Crlf)
        );
    }

    #[test]
    fn an_over_cap_file_skips_the_tail_read_and_the_full_read_fails() {
        assert!(within_decoded_cap(Encoding::Utf8, MAX_FILE_BYTES));
        assert!(!within_decoded_cap(Encoding::Utf8, MAX_FILE_BYTES + 1));
        assert!(within_decoded_cap(Encoding::Utf16Le, 16_666_666));
        assert!(!within_decoded_cap(Encoding::Utf16Le, 16_666_668));
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("big.log");
        std::fs::write(&path, b"one\n").unwrap();
        let registry = Mutex::new(Registry::default());
        let token = open(&registry, &path);
        // Already over MAX_FILE_BYTES before the tail read starts: `read_appended` declines at
        // its metadata guard, and the over-cap full-read fallback fails without moving the binding.
        std::fs::OpenOptions::new()
            .write(true)
            .open(&path)
            .unwrap()
            .set_len(MAX_FILE_BYTES + 1)
            .unwrap();
        assert_eq!(
            reread(&registry, &token, true, 0, true),
            ReadResult::Failed { code: "unreadable" }
        );
        let binding = lock(&registry);
        let binding = binding.get(&token).unwrap();
        assert_eq!((binding.len, binding.generation), (4, 0));
    }

    #[test]
    fn a_utf16_tail_crossing_the_decoded_cap_falls_back_to_a_full_read() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("big-utf16.log");
        let mut prefix = vec![0xff, 0xfe];
        for unit in "one\r\n".encode_utf16() {
            prefix.extend_from_slice(&unit.to_le_bytes());
        }
        std::fs::write(&path, &prefix).unwrap();
        let registry = Mutex::new(Registry::default());
        let token = open(&registry, &path);
        // The raw length crosses within_decoded_cap's conservative UTF-16 estimate but stays
        // under MAX_FILE_BYTES, and ASCII content keeps the real decoded text under 25 MB.
        let target = 16_666_668u64;
        assert!(within_decoded_cap(Encoding::Utf16Le, target - 2));
        assert!(!within_decoded_cap(Encoding::Utf16Le, target));
        assert!(target <= MAX_FILE_BYTES);
        let mut left = target - prefix.len() as u64;
        let chunk = [b'a', 0].repeat(4096);
        let mut file = std::fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .unwrap();
        use std::io::Write;
        while left > 0 {
            let count = left.min(chunk.len() as u64) as usize;
            file.write_all(&chunk[..count]).unwrap();
            left -= count as u64;
        }
        drop(file);
        let result = reread(&registry, &token, true, 0, true);
        let ReadResult::Changed {
            text: Some(text),
            generation: 1,
            encoding: "utf-16le",
            eol: "crlf",
        } = result
        else {
            panic!("expected a full read, got {result:?}");
        };
        assert_eq!(text.len(), 8_333_333);
        assert!(text.starts_with("one\r\naaa"));
        let binding = lock(&registry);
        let binding = binding.get(&token).unwrap();
        assert_eq!(
            (
                binding.len,
                binding.generation,
                binding.encoding,
                binding.eol
            ),
            (target, 1, Encoding::Utf16Le, Eol::Crlf)
        );
    }

    struct RepeatedBytes {
        remaining: u64,
    }

    impl Read for RepeatedBytes {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            if self.remaining == 0 {
                return Ok(0);
            }
            let count = (buf.len() as u64).min(self.remaining) as usize;
            buf[..count].fill(b'x');
            self.remaining -= count as u64;
            Ok(count)
        }
    }

    #[test]
    fn a_file_that_grows_past_either_cap_during_the_tail_read_falls_back() {
        let mut buffer = vec![0u8; 64 * 1024];
        // Two bytes past the raw cap, as if the writer grew the file after opened.len() was checked.
        let raw_limit = read_tail(
            &mut RepeatedBytes { remaining: 2 },
            &mut buffer,
            &mut Sha256::new(),
            MAX_FILE_BYTES - 1,
            Encoding::Utf8,
        );
        assert!(matches!(raw_limit, Ok(None)));
        // Two UTF-16 bytes can cross the decoded cap while the raw total is still under 25 MB.
        let len = 16_666_666;
        assert!(within_decoded_cap(Encoding::Utf16Le, len));
        assert!(!within_decoded_cap(Encoding::Utf16Le, len + 2));
        let decoded_limit = read_tail(
            &mut RepeatedBytes { remaining: 2 },
            &mut buffer,
            &mut Sha256::new(),
            len,
            Encoding::Utf16Le,
        );
        assert!(matches!(decoded_limit, Ok(None)));
    }

    /// #329 measurement: a 20.0 MB busy `.log` (100-byte lines) with one line appended before each
    /// of 10 reloads (run with `--ignored --nocapture`).
    /// Full reread each time: average 87.1 ms, max 96.8 ms, 200,005,500 chars returned over 10 reads.
    /// Digest-checked tail read: average 48.5 ms, max 63.0 ms, 1,000 chars returned over 10 reads.
    /// The remaining cost is reading the 20 MB prefix to verify its SHA-256, not decoding or copying it.
    #[test]
    #[ignore = "measurement; run with --ignored --nocapture"]
    fn measure_busy_log_reload() {
        use std::io::Write;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("busy.log");
        let line = format!("{}\n", "x".repeat(99));
        let count = 20_000_000 / line.len();
        std::fs::write(&path, line.repeat(count)).unwrap();
        let registry = Mutex::new(Registry::default());
        let token = open(&registry, &path);
        let mut seen = gen(&registry, &token);
        let mut times = Vec::new();
        let mut received = 0usize;
        let mut appended_reads = 0usize;
        let mut full_reads = 0usize;
        for _ in 0..10 {
            let mut file = std::fs::OpenOptions::new()
                .append(true)
                .open(&path)
                .unwrap();
            file.write_all(line.as_bytes()).unwrap();
            drop(file);
            let started = std::time::Instant::now();
            let result = reread(&registry, &token, true, seen, true);
            times.push(started.elapsed());
            match result {
                ReadResult::Changed {
                    text: Some(text),
                    generation,
                    ..
                } => {
                    received += text.len();
                    full_reads += 1;
                    seen = generation;
                }
                ReadResult::Appended {
                    appended,
                    generation,
                    ..
                } => {
                    received += appended.len();
                    appended_reads += 1;
                    seen = generation;
                }
                other => panic!("unexpected {other:?}"),
            }
        }
        let average = times.iter().sum::<std::time::Duration>() / times.len() as u32;
        let max = times.iter().max().unwrap();
        eprintln!(
            "busy log reload: file={} bytes, reads={}, appended_reads={appended_reads}, full_reads={full_reads}, average={average:?}, max={max:?}, received_total={received}",
            std::fs::metadata(&path).unwrap().len(),
            times.len()
        );
    }

    #[test]
    fn a_read_that_keeps_being_overtaken_gives_up_without_changing_anything() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("live.md");
        std::fs::write(
            &path, b"one
",
        )
        .unwrap();
        let registry = Mutex::new(Registry::default());
        let token = open(&registry, &path);
        let n = std::cell::Cell::new(0);
        let result = reread_with(&registry, &token, true, 0, |p, _| {
            let doc = read_markdown(p, MAX_FILE_BYTES, capture_revision);
            n.set(n.get() + 1);
            std::fs::write(
                p,
                format!(
                    "v{}
",
                    n.get()
                ),
            )
            .unwrap();
            let _ = reread(&registry, &token, true, 0, false);
            doc.map(Fetched::Full).map_err(|_| ())
        });
        assert_eq!(result, ReadResult::Failed { code: "busy" });
        assert_eq!(gen(&registry, &token), READ_ATTEMPTS as u64);
    }
}
