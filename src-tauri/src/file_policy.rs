//! The native input boundary. This module deliberately needs only the standard library,
//! so its real file/encoding/bounds tests can also run without a graphical runtime.

use std::ffi::OsString;
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

pub const MAX_FILE_BYTES: u64 = 25_000_000;

/// Markdown documents. With [`DATA_EXTENSIONS`], every extension MDviewer opens and saves.
pub const MARKDOWN_EXTENSIONS: &[&str] = &["md", "markdown"];
/// Data, text, HTML, source-code, diff, XML, subtitle, notebook and config documents (docs/design/READABLE_DATA.md):
/// read and saved as raw text under the same path, size and encoding rules; the webview derives their view.
pub const DATA_EXTENSIONS: &[&str] = &[
    "json",
    "jsonc",
    "jsonl",
    "ndjson",
    "txt",
    "log",
    "yaml",
    "yml",
    "toml",
    "csv",
    "tsv",
    "html",
    "htm",
    "ts",
    "tsx",
    "js",
    "jsx",
    "mjs",
    "cjs",
    "py",
    "rs",
    "go",
    "java",
    "c",
    "h",
    "cc",
    "cpp",
    "hpp",
    "cs",
    "php",
    "rb",
    "kt",
    "kts",
    "swift",
    "scala",
    "sh",
    "bash",
    "zsh",
    "ps1",
    "sql",
    "css",
    "vue",
    "svelte",
    "graphql",
    "gql",
    "r",
    "tex",
    "latex",
    "mk",
    "tf",
    "hcl",
    "nginx",
    "dockerfile",
    "diff",
    "patch",
    "xml",
    "srt",
    "vtt",
    "ipynb",
    "env",
    "ini",
    "properties",
    "conf",
];
/// Append-only data kinds (#329): live reload may follow a matching prefix and read only the tail.
pub const APPEND_ONLY_EXTENSIONS: &[&str] = &["log", "jsonl", "ndjson"];

/// True when `name` is an append-only data kind allowed to use the digest-checked tail read.
pub fn is_append_only_name(name: &str) -> bool {
    name.rsplit_once('.').is_some_and(|(_, extension)| {
        APPEND_ONLY_EXTENSIONS.contains(&extension.to_ascii_lowercase().as_str())
    })
}

pub fn is_append_only_path(path: &Path) -> bool {
    path.file_name()
        .and_then(|name| name.to_str())
        .is_some_and(is_append_only_name)
}

/// The lower-case extension of `name` when it is one MDviewer opens, else None.
pub fn document_extension(name: &str) -> Option<String> {
    let extension = name.rsplit_once('.')?.1.to_ascii_lowercase();
    MARKDOWN_EXTENSIONS
        .iter()
        .chain(DATA_EXTENSIONS)
        .any(|known| *known == extension)
        .then_some(extension)
}
pub const MAX_BATCH_FILES: usize = 32;

/// PDFs (docs/design/PDF_WORKBENCH.md): opened as bytes, never decoded as text, with their own cap.
pub const PDF_EXTENSIONS: &[&str] = &["pdf"];
pub const MAX_PDF_BYTES: u64 = 200_000_000;
/// Mirrors the frontend PDF tab cap (`MAX_PDF_TABS` in `src/desktop/pdfs.ts`).
pub const MAX_PDF_TABS: usize = 16;
pub const PDF_TAB_LIMIT_MESSAGE: &str = "Close a PDF first — at most 16 PDFs can be open.";

pub fn is_pdf_name(name: &str) -> bool {
    name.rsplit_once('.').is_some_and(|(_, extension)| {
        PDF_EXTENSIONS.contains(&extension.to_ascii_lowercase().as_str())
    })
}

fn is_pdf_path(path: &Path) -> bool {
    path.file_name()
        .and_then(|name| name.to_str())
        .is_some_and(is_pdf_name)
}

/// Number of `.pdf` names in the first `MAX_BATCH_FILES` paths, so an open can reserve exactly
/// as many PDF tab slots as it may need before reading anything.
pub fn count_pdf_paths(paths: &[PathBuf]) -> usize {
    paths
        .iter()
        .take(MAX_BATCH_FILES)
        .filter(|path| is_pdf_path(path))
        .count()
}

/// `%PDF-` must start within the first 1,024 bytes (ISO 32000-2, 7.5.2); the five-byte marker
/// may end up to four bytes after that boundary.
const PDF_SIGNATURE_SCAN: usize = 1024 + 4;

/// A PDF's `%PDF-` header starts within its first 1,024 bytes.
pub fn has_pdf_signature(bytes: &[u8]) -> bool {
    bytes[..bytes.len().min(PDF_SIGNATURE_SCAN)]
        .windows(5)
        .any(|window| window == b"%PDF-")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Encoding {
    Utf8,
    Utf8Bom,
    Utf16Le,
    Utf16Be,
}

impl Encoding {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Utf8 => "utf-8",
            Self::Utf8Bom => "utf-8-bom",
            Self::Utf16Le => "utf-16le",
            Self::Utf16Be => "utf-16be",
        }
    }

    pub fn detect(bytes: &[u8]) -> Self {
        if bytes.starts_with(&[0xef, 0xbb, 0xbf]) {
            Self::Utf8Bom
        } else if bytes.starts_with(&[0xff, 0xfe]) {
            Self::Utf16Le
        } else if bytes.starts_with(&[0xfe, 0xff]) {
            Self::Utf16Be
        } else {
            Self::Utf8
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Eol {
    Lf,
    Crlf,
    Cr,
    Mixed,
    None,
}

impl Eol {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Lf => "lf",
            Self::Crlf => "crlf",
            Self::Cr => "cr",
            Self::Mixed => "mixed",
            Self::None => "none",
        }
    }

    #[cfg(test)]
    pub fn detect(text: &str) -> Self {
        EolState::from_text(text).eol()
    }
}

/// Incremental line-ending detector for a file that grows in pieces. Unlike `Eol` alone, it
/// remembers a trailing `\r` so a CRLF split across two reads still counts as one CRLF.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct EolState {
    lf: bool,
    crlf: bool,
    cr: bool,
    trailing_cr: bool,
}

impl EolState {
    pub fn from_text(text: &str) -> Self {
        let mut state = Self::default();
        state.push(text);
        state
    }

    /// Detector state for the uniform bytes `encode_markdown` writes for `text` with `eol`.
    pub fn after_uniform_save(text: &str, eol: Eol) -> Self {
        let mut breaks = 0usize;
        let mut ends_with_break = false;
        let mut bytes = text.bytes().peekable();
        while let Some(byte) = bytes.next() {
            match byte {
                b'\r' if bytes.peek() == Some(&b'\n') => {
                    bytes.next();
                    breaks += 1;
                    ends_with_break = bytes.peek().is_none();
                }
                b'\r' | b'\n' => {
                    breaks += 1;
                    ends_with_break = bytes.peek().is_none();
                }
                _ => {}
            }
        }
        let mut state = Self::default();
        if breaks == 0 {
            return state;
        }
        match eol {
            Eol::Crlf => state.crlf = true,
            Eol::Cr => {
                state.trailing_cr = ends_with_break;
                state.cr = breaks > usize::from(ends_with_break);
            }
            // `encode_markdown` writes LF for Lf, None, and Mixed after consent.
            Eol::Lf | Eol::None | Eol::Mixed => state.lf = true,
        }
        state
    }

    /// Accumulate the next decoded fragment. A leading LF completes a CR pending from the
    /// previous fragment as one CRLF instead of a CR followed by an LF.
    pub fn push(&mut self, text: &str) {
        let mut pending_cr = self.trailing_cr;
        let mut bytes = text.bytes().peekable();
        while let Some(byte) = bytes.next() {
            if pending_cr {
                pending_cr = false;
                if byte == b'\n' {
                    self.crlf = true;
                    continue;
                }
                self.cr = true;
            }
            match byte {
                b'\r' if bytes.peek() == Some(&b'\n') => {
                    bytes.next();
                    self.crlf = true;
                }
                b'\r' => pending_cr = true,
                b'\n' => self.lf = true,
                _ => {}
            }
        }
        self.trailing_cr = pending_cr;
    }

    pub fn eol(self) -> Eol {
        match (self.lf, self.crlf, self.cr || self.trailing_cr) {
            (false, false, false) => Eol::None,
            (true, false, false) => Eol::Lf,
            (false, true, false) => Eol::Crlf,
            (false, false, true) => Eol::Cr,
            _ => Eol::Mixed,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FileIdentity {
    pub volume_serial: u64,
    pub file_id: [u8; 16],
}

// Supplied by the host from the exact raw bytes and open read handle. Keeping the
// capture callback here leaves cryptography and platform FFI outside this module.
#[derive(Debug)]
pub struct ReadRevision {
    pub digest: [u8; 32],
    pub identity: Option<FileIdentity>,
}

#[derive(Debug)]
pub struct Document {
    pub name: String,
    pub text: String,
    pub bytes: u64,
    pub path: PathBuf,
    pub digest: [u8; 32],
    pub identity: Option<FileIdentity>,
    pub encoding: Encoding,
    pub eol: Eol,
    /// Detector state behind `eol`, kept so incremental reads can pair a split CRLF.
    pub eol_state: EolState,
    /// A PDF's raw bytes; `text` is then empty. None for text documents.
    pub pdf: Option<Vec<u8>>,
}

#[derive(Debug)]
pub struct FileError {
    pub name: String,
    pub message: String,
}

#[derive(Debug, Default)]
pub struct ReadBatch {
    pub documents: Vec<Document>,
    pub errors: Vec<FileError>,
}

#[derive(Default)]
pub struct PendingFiles {
    pub paths: Vec<PathBuf>,
    pub skipped: usize,
}

impl PendingFiles {
    pub fn enqueue(&mut self, paths: impl IntoIterator<Item = PathBuf>) {
        for path in paths {
            if self.paths.len() < MAX_BATCH_FILES {
                self.paths.push(path);
            } else {
                self.skipped = self.skipped.saturating_add(1);
            }
        }
    }
}

pub fn resolve_launch_paths(args: impl IntoIterator<Item = OsString>, cwd: &Path) -> Vec<PathBuf> {
    args.into_iter()
        .filter(|arg| arg != "--")
        .map(|arg| {
            let path = PathBuf::from(arg);
            if path.is_absolute() {
                path
            } else {
                cwd.join(path)
            }
        })
        .collect()
}

pub fn read_batch(
    paths: impl IntoIterator<Item = PathBuf>,
    capture: impl Fn(&File, &[u8]) -> ReadRevision,
) -> ReadBatch {
    read_batch_with_pdf_limit(paths, capture, MAX_PDF_TABS)
}

/// Like [`read_batch`], but admits at most `pdf_slots` PDF documents before refusing further
/// `.pdf` names without reading them (the tab cap is checked before the full read).
pub fn read_batch_with_pdf_limit(
    paths: impl IntoIterator<Item = PathBuf>,
    capture: impl Fn(&File, &[u8]) -> ReadRevision,
    mut pdf_slots: usize,
) -> ReadBatch {
    let mut batch = ReadBatch::default();
    let mut remaining = MAX_FILE_BYTES;
    let mut skipped = 0;
    for (index, path) in paths.into_iter().enumerate() {
        if index >= MAX_BATCH_FILES {
            skipped += 1;
            continue;
        }
        let pdf = is_pdf_path(&path);
        if pdf && pdf_slots == 0 {
            batch.errors.push(error_for(&path, PDF_TAB_LIMIT_MESSAGE));
            continue;
        }
        // A crash between the two renames of a save leaves the original aside (#249).
        crate::replace::recover_if_missing(&path);
        match read_markdown(&path, remaining, &capture) {
            Ok(mut document) => {
                // Limit both disk bytes and decoded UTF-8: UTF-16 can grow when decoded.
                // A PDF has its own per-file cap and is re-read on demand (`read_pdf`).
                if document.pdf.take().is_some() {
                    pdf_slots = pdf_slots.saturating_sub(1);
                } else {
                    remaining =
                        remaining.saturating_sub(document.bytes.max(document.text.len() as u64));
                }
                batch.documents.push(document);
            }
            Err(error) => batch.errors.push(error),
        }
    }
    if skipped > 0 {
        batch.errors.push(skipped_files_error(skipped));
    }
    batch
}

pub fn skipped_files_error(count: usize) -> FileError {
    FileError {
        name: "Additional files".into(),
        message: format!("Skipped {count} additional files. Open up to 32 files at a time."),
    }
}

fn filename(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| "Selected file".into())
}

fn error_for(path: &Path, message: &str) -> FileError {
    FileError {
        name: filename(path),
        message: message.into(),
    }
}

/// True for a name Win32 maps to a device instead of a file: CON, PRN, AUX, NUL,
/// CONIN$, CONOUT$, COM0-9 and LPT0-9 including the superscript forms (COM¹, LPT³),
/// with or without an extension, and with spaces before the extension (`NUL .png`),
/// which Win32 strips (#240). The one copy of this rule: open, export and replace use it.
pub fn is_device_name(name: &str) -> bool {
    let stem = name
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end_matches(' ')
        .to_ascii_uppercase();
    if matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) {
        return true;
    }
    let mut chars = stem.chars();
    let port: String = chars.by_ref().take(3).collect();
    (port == "COM" || port == "LPT")
        && matches!(
            (chars.next(), chars.next()),
            (Some('0'..='9' | '¹' | '²' | '³'), None)
        )
}

// Never turn a Markdown open into a device or UNC/network request. Ordinary local
// absolute paths, including Windows' long-path disk prefix, remain supported.
pub fn is_local_file_path(path: &Path) -> bool {
    #[cfg(windows)]
    {
        use std::path::{Component, Prefix};
        if let Some(Component::Prefix(prefix)) = path.components().next() {
            if !matches!(prefix.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)) {
                return false;
            }
        }
        // Drive-relative paths depend on a hidden per-drive working directory and
        // cannot be resolved reliably against a second launch's working directory.
        if path.has_root() && !path.is_absolute() {
            return false;
        }
        for part in path.components() {
            let std::path::Component::Normal(name) = part else {
                continue;
            };
            let name = name.to_string_lossy();
            // `a.md:x.json` names an alternate data stream, not a file (#277).
            if name.contains(':') || is_device_name(&name) {
                return false;
            }
        }
    }
    path.is_absolute()
}

pub fn read_markdown(
    path: &Path,
    limit: u64,
    capture: impl FnOnce(&File, &[u8]) -> ReadRevision,
) -> Result<Document, FileError> {
    let pdf = is_pdf_path(path);
    let (limit, too_large) = if pdf {
        (MAX_PDF_BYTES, "PDFs larger than 200 MB cannot be opened.")
    } else {
        (
            limit.min(MAX_FILE_BYTES),
            "This selection exceeds the 25 MB limit. Open fewer or smaller files.",
        )
    };
    if !is_local_file_path(path) {
        return Err(error_for(
            path,
            "Choose a local file with an absolute path.",
        ));
    }
    let supported = path
        .file_name()
        .and_then(|name| name.to_str())
        .and_then(document_extension)
        .is_some()
        || pdf;
    if !supported {
        return Err(error_for(
            path,
            "Only Markdown, PDF, data, text, HTML, source code, diff, XML, subtitle, notebook and config files are supported.",
        ));
    }
    let metadata = fs::metadata(path).map_err(|_| {
        error_for(
            path,
            "Could not read this file. Check that it exists and you have access.",
        )
    })?;
    if !metadata.is_file() {
        return Err(error_for(
            path,
            "Choose a regular file, not a folder or device.",
        ));
    }
    if metadata.len() > limit {
        return Err(error_for(path, too_large));
    }
    let mut file = File::open(path).map_err(|_| {
        error_for(
            path,
            "Could not open this file. Check that you have access.",
        )
    })?;
    // Recheck the opened handle as the path could have changed after the first stat.
    let opened = file
        .metadata()
        .map_err(|_| error_for(path, "Could not inspect the opened file."))?;
    if !opened.is_file() {
        return Err(error_for(
            path,
            "Choose a regular file, not a folder or device.",
        ));
    }
    if opened.len() > limit {
        return Err(error_for(path, too_large));
    }
    if pdf {
        // Refuse a fake `.pdf` from the first 1 KiB, before reading or hashing up to 200 MB.
        let mut head = Vec::with_capacity(PDF_SIGNATURE_SCAN);
        (&file)
            .take(PDF_SIGNATURE_SCAN as u64)
            .read_to_end(&mut head)
            .map_err(|_| {
                error_for(
                    path,
                    "The file could not be read completely. Try opening it again.",
                )
            })?;
        if !has_pdf_signature(&head) {
            return Err(error_for(path, "This file is not a PDF."));
        }
        file.seek(SeekFrom::Start(0)).map_err(|_| {
            error_for(
                path,
                "The file could not be read completely. Try opening it again.",
            )
        })?;
    }
    let raw = read_bounded(&file, limit).map_err(|message| {
        error_for(
            path,
            if pdf && message.contains("25 MB") {
                too_large
            } else {
                message
            },
        )
    })?;
    let bytes = raw.len() as u64;
    let revision = capture(&file, &raw);
    if pdf {
        if !has_pdf_signature(&raw) {
            return Err(error_for(path, "This file is not a PDF."));
        }
        return Ok(Document {
            name: filename(path),
            text: String::new(),
            bytes,
            path: path.to_path_buf(),
            digest: revision.digest,
            identity: revision.identity,
            encoding: Encoding::Utf8,
            eol: Eol::None,
            eol_state: EolState::default(),
            pdf: Some(raw),
        });
    }
    let encoding = Encoding::detect(&raw);
    let text = decode_markdown(raw).map_err(|message| error_for(path, message))?;
    if text.len() as u64 > limit {
        return Err(error_for(
            path,
            "Decoded text exceeds the 25 MB limit. Open fewer or smaller files.",
        ));
    }
    let eol_state = EolState::from_text(&text);
    Ok(Document {
        name: filename(path),
        eol: eol_state.eol(),
        eol_state,
        text,
        bytes,
        path: path.to_path_buf(),
        digest: revision.digest,
        identity: revision.identity,
        encoding,
        pdf: None,
    })
}

fn read_bounded(reader: impl Read, limit: u64) -> Result<Vec<u8>, &'static str> {
    let mut bytes = Vec::new();
    reader
        .take(limit.saturating_add(1))
        .read_to_end(&mut bytes)
        .map_err(|_| "The file could not be read completely. Try opening it again.")?;
    if bytes.len() as u64 > limit {
        return Err("This selection exceeds the 25 MB limit. Open fewer or smaller files.");
    }
    Ok(bytes)
}

#[derive(Debug, PartialEq, Eq)]
pub enum EncodeError {
    /// The source mixed line endings; they cannot be rebuilt after editing.
    MixedLineEndings,
    TooLarge,
}

/// Encode editor text back to a file's original conventions, byte for byte.
///
/// Any CRLF/CR/LF in `text` is first normalised to LF (a textarea always yields
/// LF), then rewritten with the file's uniform ending. A trailing newline is
/// kept or omitted exactly as `text` has it. Mixed sources need explicit consent
/// (`accept_lf`), after which they are written as LF.
pub fn encode_markdown(
    text: &str,
    encoding: Encoding,
    eol: Eol,
    accept_lf: bool,
) -> Result<Vec<u8>, EncodeError> {
    let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
    let ending = match eol {
        Eol::Crlf => "\r\n",
        Eol::Cr => "\r",
        Eol::Lf | Eol::None => "\n",
        Eol::Mixed if accept_lf => "\n",
        Eol::Mixed => return Err(EncodeError::MixedLineEndings),
    };
    let body = if ending == "\n" {
        normalized
    } else {
        normalized.replace('\n', ending)
    };
    let mut bytes = match encoding {
        Encoding::Utf8 => Vec::with_capacity(body.len()),
        Encoding::Utf8Bom => vec![0xef, 0xbb, 0xbf],
        Encoding::Utf16Le => vec![0xff, 0xfe],
        Encoding::Utf16Be => vec![0xfe, 0xff],
    };
    match encoding {
        Encoding::Utf8 | Encoding::Utf8Bom => bytes.extend_from_slice(body.as_bytes()),
        Encoding::Utf16Le => body
            .encode_utf16()
            .for_each(|unit| bytes.extend_from_slice(&unit.to_le_bytes())),
        Encoding::Utf16Be => body
            .encode_utf16()
            .for_each(|unit| bytes.extend_from_slice(&unit.to_be_bytes())),
    }
    if bytes.len() as u64 > MAX_FILE_BYTES {
        return Err(EncodeError::TooLarge);
    }
    Ok(bytes)
}

/// Decode only bytes appended after an already decoded file. The encoding is the one established
/// by the original file, so its BOM stays with the prefix and is not expected again.
pub fn decode_appended(bytes: Vec<u8>, encoding: Encoding) -> Result<String, &'static str> {
    const ENCODING_ERROR: &str =
        "This file is not valid UTF-8 or UTF-16 text. Save it as UTF-8 and try again.";
    let text = match encoding {
        Encoding::Utf8 | Encoding::Utf8Bom => {
            String::from_utf8(bytes).map_err(|_| ENCODING_ERROR)?
        }
        Encoding::Utf16Le | Encoding::Utf16Be => {
            if !bytes.len().is_multiple_of(2) {
                return Err(ENCODING_ERROR);
            }
            let little_endian = encoding == Encoding::Utf16Le;
            let units = bytes
                .as_chunks::<2>()
                .0
                .iter()
                .map(|&pair| {
                    if little_endian {
                        u16::from_le_bytes(pair)
                    } else {
                        u16::from_be_bytes(pair)
                    }
                })
                .collect::<Vec<_>>();
            String::from_utf16(&units).map_err(|_| ENCODING_ERROR)?
        }
    };
    if text.contains('\0') {
        return Err(ENCODING_ERROR);
    }
    Ok(text)
}

fn decode_markdown(bytes: Vec<u8>) -> Result<String, &'static str> {
    const ENCODING_ERROR: &str =
        "This file is not valid UTF-8 or UTF-16 text. Save it as UTF-8 and try again.";
    if bytes.starts_with(&[0xff, 0xfe, 0, 0]) || bytes.starts_with(&[0, 0, 0xfe, 0xff]) {
        return Err(ENCODING_ERROR);
    }
    let text = if bytes.starts_with(&[0xff, 0xfe]) || bytes.starts_with(&[0xfe, 0xff]) {
        let little_endian = bytes[0] == 0xff;
        let payload = &bytes[2..];
        if !payload.len().is_multiple_of(2) {
            return Err(ENCODING_ERROR);
        }
        let units = payload
            .as_chunks::<2>()
            .0
            .iter()
            .map(|&pair| {
                if little_endian {
                    u16::from_le_bytes(pair)
                } else {
                    u16::from_be_bytes(pair)
                }
            })
            .collect::<Vec<_>>();
        String::from_utf16(&units).map_err(|_| ENCODING_ERROR)?
    } else {
        let utf8 = if bytes.starts_with(&[0xef, 0xbb, 0xbf]) {
            bytes[3..].to_vec()
        } else {
            bytes
        };
        String::from_utf8(utf8).map_err(|_| ENCODING_ERROR)?
    };
    if text.contains('\0') {
        return Err(ENCODING_ERROR);
    }
    Ok(text)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::io::Cursor;
    use std::sync::atomic::{AtomicU64, Ordering};

    // The standalone policy suite tests reads without linking host dependencies.
    fn policy_revision(_: &File, _: &[u8]) -> ReadRevision {
        ReadRevision {
            digest: [0; 32],
            identity: None,
        }
    }

    fn read_markdown(path: &Path, limit: u64) -> Result<Document, FileError> {
        super::read_markdown(path, limit, policy_revision)
    }

    fn read_batch(paths: impl IntoIterator<Item = PathBuf>) -> ReadBatch {
        super::read_batch(paths, policy_revision)
    }

    static NEXT_ID: AtomicU64 = AtomicU64::new(0);

    struct TestDirectory(PathBuf);

    impl TestDirectory {
        fn new() -> Self {
            let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
            let path =
                std::env::temp_dir().join(format!("mdviewer-policy-{}-{id}", std::process::id()));
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }

        fn write(&self, name: &str, bytes: &[u8]) -> PathBuf {
            let path = self.0.join(name);
            fs::write(&path, bytes).unwrap();
            path
        }
    }

    impl Drop for TestDirectory {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn owned_saves_round_trip_every_encoding_and_uniform_line_ending_byte_for_byte() {
        let dir = TestDirectory::new();
        for encoding in [
            Encoding::Utf8,
            Encoding::Utf8Bom,
            Encoding::Utf16Le,
            Encoding::Utf16Be,
        ] {
            for text in [
                "",
                "caf\u{e9} \u{1f4c4}",
                "a\nb\n",
                "a\r\nb\r\n",
                "a\rb\r",
                "a\nb",
                "a\r\nb",
                "\r\n",
            ] {
                // Write the source in its real convention first, then read it back.
                let source = encode_markdown(text, encoding, Eol::detect(text), false).unwrap();
                let path = dir.write("round-trip.md", &source);
                let doc = read_markdown(&path, MAX_FILE_BYTES).unwrap();
                assert_eq!((doc.encoding, doc.eol), (encoding, Eol::detect(text)));
                // A textarea edit yields LF; saving restores the original bytes.
                let edited = doc.text.replace("\r\n", "\n").replace('\r', "\n");
                assert_eq!(
                    encode_markdown(&edited, doc.encoding, doc.eol, false).unwrap(),
                    source,
                    "{encoding:?} {text:?}"
                );
                assert_eq!(
                    encode_markdown(&doc.text, doc.encoding, doc.eol, false).unwrap(),
                    source
                );
            }
        }
    }

    #[test]
    fn mixed_line_endings_need_consent_and_then_become_lf() {
        assert_eq!(
            encode_markdown("a\r\nb\n", Encoding::Utf8, Eol::Mixed, false),
            Err(EncodeError::MixedLineEndings)
        );
        assert_eq!(
            encode_markdown("a\r\nb\nc\r", Encoding::Utf8Bom, Eol::Mixed, true).unwrap(),
            b"\xef\xbb\xbfa\nb\nc\n"
        );
        assert_eq!(
            encode_markdown(
                &"x".repeat(MAX_FILE_BYTES as usize + 1),
                Encoding::Utf8,
                Eol::None,
                false
            ),
            Err(EncodeError::TooLarge)
        );
    }

    #[test]
    fn captures_each_encoding_and_original_line_ending_style_without_normalizing() {
        let dir = TestDirectory::new();
        for (encoding, wire_encoding) in [
            (Encoding::Utf8, "utf-8"),
            (Encoding::Utf8Bom, "utf-8-bom"),
            (Encoding::Utf16Le, "utf-16le"),
            (Encoding::Utf16Be, "utf-16be"),
        ] {
            for (text, eol, wire_eol) in [
                ("", Eol::None, "none"),
                ("caf\u{e9}", Eol::None, "none"),
                ("a\nb\n", Eol::Lf, "lf"),
                ("a\r\nb\r\n", Eol::Crlf, "crlf"),
                ("a\rb\r", Eol::Cr, "cr"),
                ("a\r\nb\n", Eol::Mixed, "mixed"),
                ("a\nb\r", Eol::Mixed, "mixed"),
                ("a\rb\r\n", Eol::Mixed, "mixed"),
                ("a\r\nb\nc\rd", Eol::Mixed, "mixed"),
                ("a\nb", Eol::Lf, "lf"),
            ] {
                let mut raw = match encoding {
                    Encoding::Utf8 => vec![],
                    Encoding::Utf8Bom => vec![0xef, 0xbb, 0xbf],
                    Encoding::Utf16Le => vec![0xff, 0xfe],
                    Encoding::Utf16Be => vec![0xfe, 0xff],
                };
                match encoding {
                    Encoding::Utf8 | Encoding::Utf8Bom => raw.extend_from_slice(text.as_bytes()),
                    Encoding::Utf16Le | Encoding::Utf16Be => {
                        for unit in text.encode_utf16() {
                            raw.extend_from_slice(&if encoding == Encoding::Utf16Le {
                                unit.to_le_bytes()
                            } else {
                                unit.to_be_bytes()
                            });
                        }
                    }
                }
                let path = dir.write("metadata.md", &raw);
                let doc = read_markdown(&path, MAX_FILE_BYTES).unwrap();
                assert_eq!(doc.encoding, encoding);
                assert_eq!(doc.encoding.as_str(), wire_encoding);
                assert_eq!(doc.eol, eol);
                assert_eq!(doc.eol.as_str(), wire_eol);
                assert_eq!(doc.text, text);
                assert_eq!(doc.bytes, raw.len() as u64);
                assert_eq!(doc.path, path);
            }
        }
    }

    #[test]
    fn revision_capture_observes_the_read_handle_and_exact_raw_bytes() {
        let dir = TestDirectory::new();
        let path = dir.write("capture.md", b"\xef\xbb\xbfabc");
        let document = super::read_markdown(&path, MAX_FILE_BYTES, |file, raw| {
            assert_eq!(file.metadata().unwrap().len(), 6);
            assert_eq!(raw, b"\xef\xbb\xbfabc");
            ReadRevision {
                digest: [42; 32],
                identity: Some(FileIdentity {
                    volume_serial: 7,
                    file_id: [8; 16],
                }),
            }
        })
        .unwrap();
        assert_eq!(document.digest, [42; 32]);
        assert_eq!(
            document.identity,
            Some(FileIdentity {
                volume_serial: 7,
                file_id: [8; 16]
            })
        );
    }

    #[test]
    fn preserves_unicode_and_line_endings_with_a_bom_and_uppercase_extension() {
        let dir = TestDirectory::new();
        let path = dir.write("My résumé.MD", b"\xef\xbb\xbf# Caf\xc3\xa9\r\n\r\n");
        let document = read_markdown(&path, 25_000_000).unwrap();
        assert_eq!(document.name, "My résumé.MD");
        assert_eq!(document.text, "# Café\r\n\r\n");
        assert_eq!(document.bytes, 14);
    }

    #[test]
    fn opens_data_and_text_documents_under_the_same_rules() {
        let dir = TestDirectory::new();
        for name in [
            "a.json",
            "b.JSONC",
            "c.jsonl",
            "d.ndjson",
            "e.txt",
            "f.LOG",
            "g.yaml",
            "h.YML",
            "p.html",
            "q.HTM",
            "i.toml",
            "j.csv",
            "k.TSV",
            "r.ts",
            "s.PY",
            "t.patch",
            "u.DIFF",
            "v.cpp",
            "w.nginx",
            "x.dockerfile",
            "y.XML",
            "z.srt",
            "aa.VTT",
            "bb.IPYNB",
            "cc.ENV",
            "dd.INI",
            "ee.properties",
            "ff.conf",
        ] {
            let path = dir.write(name, b"{\"k\": 1}\r\n");
            let document = read_markdown(&path, 25_000_000).unwrap();
            assert_eq!(document.text, "{\"k\": 1}\r\n", "{name}");
        }
        // The same encoding and size rules: NUL bytes are refused, the limit holds.
        assert!(read_markdown(&dir.write("bin.json", b"{\0}"), 25_000_000).is_err());
        assert!(read_markdown(&dir.write("big.txt", b"12345"), 4).is_err());
        assert_eq!(document_extension("x.Json").as_deref(), Some("json"));
        assert_eq!(document_extension("x.YML").as_deref(), Some("yml"));
        assert_eq!(document_extension("x.TS").as_deref(), Some("ts"));
        assert_eq!(document_extension("x.patch").as_deref(), Some("patch"));
        assert_eq!(document_extension("x.xml").as_deref(), Some("xml"));
        assert_eq!(document_extension("x.SRT").as_deref(), Some("srt"));
        assert_eq!(document_extension("x.vtt").as_deref(), Some("vtt"));
        assert_eq!(document_extension("x.ipynb").as_deref(), Some("ipynb"));
        assert_eq!(document_extension("x.IPYNB").as_deref(), Some("ipynb"));
        assert_eq!(document_extension("x.env").as_deref(), Some("env"));
        assert_eq!(document_extension("x.ini").as_deref(), Some("ini"));
        assert_eq!(document_extension("x.INI").as_deref(), Some("ini"));
        assert_eq!(
            document_extension("x.properties").as_deref(),
            Some("properties")
        );
        assert_eq!(document_extension("x.conf").as_deref(), Some("conf"));
        assert_eq!(document_extension("x.svg"), None);
    }

    #[test]
    fn append_only_names_are_log_and_json_lines_in_any_case() {
        for name in [
            "busy.log",
            "a.LOG",
            "events.jsonl",
            "events.JSONL",
            "lines.ndjson",
            "a.NdJson",
        ] {
            assert!(is_append_only_name(name), "{name}");
        }
        for name in ["notes.md", "notes.txt", "status.json", "log", "a.log.bak"] {
            assert!(!is_append_only_name(name), "{name}");
        }
        assert!(is_append_only_path(Path::new("C:\\logs\\busy.log")));
        assert!(!is_append_only_path(Path::new("C:\\logs\\busy.txt")));
    }

    #[test]
    fn appended_bytes_decode_without_the_prefix_bom() {
        let utf16 = {
            let mut bytes =
                encode_markdown("appended", Encoding::Utf16Le, Eol::None, true).unwrap();
            bytes.drain(..2);
            bytes
        };
        assert_eq!(
            decode_appended(utf16, Encoding::Utf16Le).unwrap(),
            "appended"
        );
        assert_eq!(
            decode_appended(b"more\n".to_vec(), Encoding::Utf8).unwrap(),
            "more\n"
        );
        // A BOM that starts the tail is a character, not a prefix marker.
        assert_eq!(
            decode_appended(b"\xef\xbb\xbfmore".to_vec(), Encoding::Utf8Bom).unwrap(),
            "\u{feff}more"
        );
        assert!(decode_appended(vec![0xc3], Encoding::Utf8).is_err());
        assert!(decode_appended(vec![b'a'], Encoding::Utf16Le).is_err());
        assert!(decode_appended(vec![0, 0], Encoding::Utf16Be).is_err());
    }

    #[test]
    fn incremental_line_ending_state_pairs_a_split_crlf_and_stays_mixed_once_mixed() {
        let mut state = EolState::from_text("a\r\n");
        assert_eq!(state.eol(), Eol::Crlf);
        state.push("b\r");
        assert_eq!(state.eol(), Eol::Mixed);
        state.push("\n");
        assert_eq!(state.eol(), Eol::Crlf);

        let mut state = EolState::from_text("a\r");
        assert_eq!(state.eol(), Eol::Cr);
        state.push("\n");
        assert_eq!(state.eol(), Eol::Crlf);

        let mut state = EolState::from_text("a\r\n");
        state.push("b\n");
        assert_eq!(state.eol(), Eol::Mixed);
        state.push("c\r\n");
        assert_eq!(state.eol(), Eol::Mixed);

        let mut state = EolState::from_text("");
        state.push("x");
        assert_eq!(state.eol(), Eol::None);
        state.push("\r");
        assert_eq!(state.eol(), Eol::Cr);
        state.push("\n");
        assert_eq!(state.eol(), Eol::Crlf);
    }

    #[test]
    fn saved_file_state_tracks_the_written_endings() {
        let mut state = EolState::after_uniform_save("a\r\nb\r\n", Eol::Crlf);
        assert_eq!(state.eol(), Eol::Crlf);
        state.push("c\r");
        assert_eq!(state.eol(), Eol::Mixed);
        state.push("\n");
        assert_eq!(state.eol(), Eol::Crlf);

        let mut state = EolState::after_uniform_save("a\nb\n", Eol::Cr);
        assert_eq!(state.eol(), Eol::Cr);
        state.push("\n");
        assert_eq!(state.eol(), Eol::Mixed);

        let mut state = EolState::after_uniform_save("a\n", Eol::Cr);
        assert_eq!(state.eol(), Eol::Cr);
        state.push("\n");
        assert_eq!(state.eol(), Eol::Crlf);

        assert_eq!(
            EolState::after_uniform_save("a", Eol::Crlf).eol(),
            Eol::None
        );
        assert_eq!(
            EolState::after_uniform_save("a\n", Eol::Mixed).eol(),
            Eol::Lf
        );
    }

    #[test]
    fn accepts_an_empty_markdown_file() {
        let dir = TestDirectory::new();
        let path = dir.write("empty.markdown", b"");
        let document = read_markdown(&path, 25_000_000).unwrap();
        assert_eq!(document.text, "");
        assert_eq!(document.bytes, 0);
    }

    #[test]
    fn allows_the_exact_byte_limit_and_bounds_utf16_expansion() {
        let dir = TestDirectory::new();
        let exact = dir.write("exact.md", b"1234");
        assert_eq!(read_markdown(&exact, 4).unwrap().text, "1234");
        // Three Chinese UTF-16 units become nine UTF-8 bytes, despite an
        // eight-byte file including its BOM.
        let expanded = dir.write(
            "expanded.md",
            &[0xff, 0xfe, 0x60, 0x4f, 0x60, 0x4f, 0x60, 0x4f],
        );
        assert!(read_markdown(&expanded, 8).is_err());
    }

    #[test]
    fn decodes_utf16_only_with_an_explicit_bom() {
        assert_eq!(
            decode_markdown(vec![0xff, 0xfe, 0x23, 0, 0x20, 0, 0xe9, 0]).unwrap(),
            "# é"
        );
        assert_eq!(
            decode_markdown(vec![0xfe, 0xff, 0, 0x23, 0, 0x20, 0, 0xe9]).unwrap(),
            "# é"
        );
        assert_eq!(
            decode_markdown(vec![0xff, 0xfe, 0x3d, 0xd8, 0, 0xde]).unwrap(),
            "😀"
        );
    }

    #[test]
    fn rejects_invalid_text_instead_of_replacing_bytes() {
        for bytes in [
            vec![0xff],
            vec![0xc3, 0x28],
            vec![0xff, 0xfe, 0x23],
            vec![0xfe, 0xff, 0xd8, 0],
            vec![0xff, 0xfe, 0, 0, 0x23, 0, 0, 0],
            vec![b'#', 0, b'x'],
        ] {
            assert!(decode_markdown(bytes).is_err());
        }
    }

    #[test]
    fn rejects_non_markdown_files_and_directories() {
        let dir = TestDirectory::new();
        for name in ["notes.svg", "notes.md.exe", "notes.json.bak", "notes"] {
            let path = dir.write(name, b"# Valid text");
            assert!(read_markdown(&path, 25_000_000).is_err());
        }
        let path = dir.0.join("folder.md");
        fs::create_dir(&path).unwrap();
        assert!(read_markdown(&path, 25_000_000).is_err());
    }

    #[test]
    fn refuses_oversize_metadata_before_allocating_the_file() {
        let dir = TestDirectory::new();
        let path = dir.write("large.md", b"");
        fs::OpenOptions::new()
            .write(true)
            .open(&path)
            .unwrap()
            .set_len(25_000_001)
            .unwrap();
        let error = read_markdown(&path, 25_000_000).unwrap_err();
        assert_eq!(error.name, "large.md");
        assert!(error.message.contains("25 MB"));
        assert!(read_markdown(&path, u64::MAX).is_err());
    }

    #[test]
    fn bounds_the_actual_read_even_when_metadata_was_stale() {
        let mut reader = Cursor::new(b"123456789".as_slice());
        assert!(read_bounded(&mut reader, 4).is_err());
        assert_eq!(reader.position(), 5);
        assert_eq!(read_bounded(Cursor::new(b"1234"), 4).unwrap(), b"1234");
    }

    #[test]
    fn refuses_a_fake_pdf_from_the_first_kib_before_hashing_the_full_file() {
        let dir = TestDirectory::new();
        // A header starting at byte 1,024 is outside the first 1 KiB; it must be refused without
        // reading or hashing the rest of the file.
        let mut late = vec![b'x'; 1024];
        late.extend_from_slice(b"%PDF-1.7\n");
        let fake = dir.write("fake.pdf", &late);
        let captured = std::cell::Cell::new(0);
        let error = super::read_markdown(&fake, MAX_PDF_BYTES, |file, raw| {
            captured.set(captured.get() + 1);
            policy_revision(file, raw)
        })
        .unwrap_err();
        assert_eq!(error.message, "This file is not a PDF.");
        assert_eq!(captured.get(), 0, "refused before hashing");
        // A header starting at byte 1,023 is the last one inside the first 1 KiB and is admitted.
        let mut valid = vec![b'x'; 1023];
        valid.extend_from_slice(b"%PDF-1.7\n");
        let path = dir.write("valid.pdf", &valid);
        let captured = std::cell::Cell::new(0);
        let document = super::read_markdown(&path, MAX_PDF_BYTES, |file, raw| {
            captured.set(captured.get() + 1);
            policy_revision(file, raw)
        })
        .unwrap();
        assert_eq!(captured.get(), 1);
        assert_eq!(document.bytes as usize, valid.len());
        assert_eq!(document.pdf.unwrap(), valid);
    }

    #[test]
    fn counts_pdf_paths_only_in_the_batch_window() {
        let mut paths: Vec<std::path::PathBuf> = (0..MAX_BATCH_FILES)
            .map(|index| std::path::PathBuf::from(format!("{index}.pdf")))
            .collect();
        paths.extend((0..5).map(|index| std::path::PathBuf::from(format!("extra{index}.PDF"))));
        assert_eq!(super::count_pdf_paths(&paths), MAX_BATCH_FILES);
        assert_eq!(super::count_pdf_paths(&paths[..3]), 3);
        assert_eq!(
            super::count_pdf_paths(&[std::path::PathBuf::from("note.md")]),
            0
        );
    }

    #[test]
    fn keeps_each_launch_argument_intact_and_uses_the_callers_working_directory() {
        let cwd = std::env::temp_dir().join("caller directory");
        let absolute = cwd.join("already absolute.md");
        let paths = resolve_launch_paths(
            [
                OsString::from("--"),
                OsString::from("My file.md"),
                absolute.clone().into_os_string(),
            ],
            &cwd,
        );
        assert_eq!(paths, vec![cwd.join("My file.md"), absolute]);
    }

    #[test]
    fn a_bad_file_does_not_hide_the_other_selected_documents() {
        let dir = TestDirectory::new();
        let good = dir.write("good.md", b"# Hello");
        let bad = dir.write("bad.md", &[0xff]);
        let batch = read_batch([bad, good]);
        assert_eq!(batch.documents.len(), 1);
        assert_eq!(batch.documents[0].text, "# Hello");
        assert_eq!(batch.errors.len(), 1);
        assert_eq!(batch.errors[0].name, "bad.md");
    }

    #[test]
    fn a_batch_cannot_expand_the_read_limit_by_selecting_many_small_files() {
        let dir = TestDirectory::new();
        let first = dir.write("first.md", &vec![b'x'; 13_000_000]);
        let second = dir.write("second.md", &vec![b'y'; 13_000_000]);
        let batch = read_batch([first, second]);
        assert_eq!(batch.documents.len(), 1);
        assert_eq!(batch.errors.len(), 1);
        assert_eq!(batch.errors[0].name, "second.md");
    }

    #[test]
    fn limits_one_batch_to_32_files_and_reports_the_remainder() {
        let dir = TestDirectory::new();
        let paths = (0..34)
            .map(|i| dir.write(&format!("{i}.md"), b"# One"))
            .collect::<Vec<_>>();
        let batch = read_batch(paths);
        assert_eq!(batch.documents.len(), 32);
        assert_eq!(batch.errors.len(), 1);
        assert!(batch.errors[0].message.contains('2'));
    }

    #[test]
    fn the_pending_queue_drains_once_and_does_not_grow_without_bound() {
        let mut queue = PendingFiles::default();
        queue.enqueue((0..35).map(|i| PathBuf::from(format!("{i}.md"))));
        let drained = std::mem::take(&mut queue);
        assert_eq!(drained.paths.len(), 32);
        assert_eq!(drained.skipped, 3);
        assert!(queue.paths.is_empty());
        assert_eq!(queue.skipped, 0);
    }

    #[test]
    fn device_names_cover_win32_aliases() {
        for name in [
            "NUL",
            "nul.md",
            "NUL .png",
            "COM1.md",
            "com9",
            "COM0.txt",
            "LPT³.md",
            "COM¹.png",
            "CONIN$",
            "conout$.json",
            "AUX . md",
        ] {
            assert!(is_device_name(name), "{name:?}");
        }
        for name in [
            "NULL.md",
            "COM10.md",
            "COM.md",
            "LPT⁴.md",
            "notes.md",
            "CONSOLE.md",
            "a NUL.md",
        ] {
            assert!(!is_device_name(name), "{name:?}");
        }
    }

    #[cfg(windows)]
    #[test]
    fn windows_paths_allow_local_disks_but_not_devices_or_unc_requests() {
        for path in [r"C:\notes with spaces.md", r"\\?\C:\long folder\notes.md"] {
            assert!(is_local_file_path(Path::new(path)));
        }
        for path in [
            r"\\server\share\notes.md",
            r"\\?\UNC\server\share\notes.md",
            r"\\.\NUL.md",
            r"C:relative.md",
            r"C:\CON.md",
            r"C:\LPT1.md",
            r"C:\x\a.md:evil.json",
            r"C:\x\a.md:x.md",
            r"C:\x:y\a.md",
            r"C:\NUL .png",
            r"C:\COM1 .md",
            r"C:\COM¹.png",
            r"C:\LPT³.md",
            r"C:\CON\a.md",
            r"C:\conout$.md",
        ] {
            assert!(!is_local_file_path(Path::new(path)), "{path}");
        }
    }
}
