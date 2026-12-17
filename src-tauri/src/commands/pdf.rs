//! PDF bytes for the PDF workbench (docs/design/PDF_WORKBENCH.md, P1b). PDFs are opened through
//! the ordinary open paths (picker, launch, Library) under `file_policy`; their capability tokens
//! live in this module's own registry, apart from text documents, so save, patch and reload can
//! never resolve a PDF token. The webview never sends a path.

use std::path::PathBuf;
use std::sync::{Arc, LazyLock, Mutex, MutexGuard};

use tauri::async_runtime::{channel, Mutex as AsyncMutex, Receiver, Sender};
use tauri::ipc::Response;

use crate::file_policy::{read_markdown, MAX_PDF_BYTES, MAX_PDF_TABS};
use crate::registry::{capture_revision, Binding, Registry, Token};

struct PdfState {
    registry: Registry,
    /// Tab slots promised to in-flight opens that have not registered their token yet.
    reserved: usize,
    /// Bumped by `clear`; stale reservations then neither consume capacity nor register tokens.
    generation: u64,
}

impl PdfState {
    fn free(&self) -> usize {
        MAX_PDF_TABS.saturating_sub(self.registry.len() + self.reserved)
    }
}

struct PdfStore {
    state: Mutex<PdfState>,
}

impl PdfStore {
    fn new() -> Self {
        Self {
            state: Mutex::new(PdfState {
                registry: Registry::with_capacity(MAX_PDF_TABS),
                reserved: 0,
                generation: 0,
            }),
        }
    }

    fn lock(&self) -> MutexGuard<'_, PdfState> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Reserve up to `limit` of the currently free PDF tab slots before any file is read.
    fn reserve(self: &Arc<Self>, limit: usize) -> PdfReservation {
        let mut state = self.lock();
        let slots = limit.min(state.free());
        state.reserved += slots;
        PdfReservation {
            store: Arc::clone(self),
            slots,
            generation: state.generation,
        }
    }

    fn clear(&self) {
        let mut state = self.lock();
        state.registry.clear();
        state.reserved = 0;
        state.generation = state.generation.wrapping_add(1);
    }

    fn revoke(&self, token: &Token) {
        self.lock().registry.revoke(token);
    }

    fn lookup(&self, token: &Token) -> Option<(PathBuf, [u8; 32])> {
        let state = self.lock();
        state
            .registry
            .get(token)
            .map(|binding| (binding.path.clone(), binding.digest))
    }

    #[cfg(test)]
    fn free_slots(&self) -> usize {
        self.lock().free()
    }
}

/// Tab slots reserved for one PDF open batch. Dropping it returns every unspent slot; a reload's
/// `clear` bumps the store generation so an old batch's reservation never touches the new page.
pub(crate) struct PdfReservation {
    store: Arc<PdfStore>,
    slots: usize,
    generation: u64,
}

impl PdfReservation {
    pub(crate) fn slots(&self) -> usize {
        self.slots
    }

    /// Register a PDF that consumes one reserved slot. Fails without registering when the
    /// reservation is exhausted, stale after a reload, or secure randomness is unavailable.
    pub(crate) fn register(&mut self, binding: Binding) -> Option<Token> {
        if self.slots == 0 {
            return None;
        }
        let mut state = self.store.lock();
        if state.generation != self.generation {
            return None;
        }
        let token = state.registry.register(binding).ok();
        // The slot was already counted as reserved; release the reservation whether or not
        // registration succeeded so the count always equals live tokens plus open reservations.
        state.reserved = state.reserved.saturating_sub(1);
        self.slots -= 1;
        token
    }
}

impl Drop for PdfReservation {
    fn drop(&mut self) {
        if self.slots == 0 {
            return;
        }
        let mut state = self.store.lock();
        if state.generation == self.generation {
            state.reserved = state.reserved.saturating_sub(self.slots);
        }
        self.slots = 0;
    }
}

// ponytail: one process-wide registry; the app has one window. Move into DesktopState if a
// second window ever opens documents.
static PDFS: LazyLock<Arc<PdfStore>> = LazyLock::new(|| Arc::new(PdfStore::new()));

/// Reserve up to `limit` free PDF tab slots before reading a batch.
pub(crate) fn reserve(limit: usize) -> PdfReservation {
    PDFS.reserve(limit)
}

/// Release every PDF token and stale reservation: a webview page (re)load loses every tab it held.
pub(crate) fn clear() {
    PDFS.clear();
}

/// The frontend reads one PDF at a time; this bounds a compromised webview to two 200 MB reads.
const MAX_CONCURRENT_READS: usize = 2;

struct ReadSlots {
    permits: Sender<()>,
    waiting: AsyncMutex<Receiver<()>>,
}

impl ReadSlots {
    fn new(limit: usize) -> Self {
        let (permits, waiting) = channel(limit);
        for _ in 0..limit {
            let _ = permits.try_send(());
        }
        Self {
            permits,
            waiting: AsyncMutex::new(waiting),
        }
    }

    async fn acquire(&self) -> ReadSlot {
        // One waiter holds the receiver lock at a time; a returned permit wakes it through the
        // channel. Waiting here parks only the caller's future, never a runtime or blocking thread.
        let mut waiting = self.waiting.lock().await;
        let _ = waiting.recv().await;
        ReadSlot {
            release: self.permits.clone(),
        }
    }
}

/// Holds one PDF read slot until dropped, then returns it through the channel.
pub(crate) struct ReadSlot {
    release: Sender<()>,
}

impl Drop for ReadSlot {
    fn drop(&mut self) {
        // A slot is returned at most once, and the channel has capacity for every slot.
        let _ = self.release.try_send(());
    }
}

static READ_SLOTS: LazyLock<ReadSlots> = LazyLock::new(|| ReadSlots::new(MAX_CONCURRENT_READS));

/// Wait for a PDF read slot without blocking a runtime worker or blocking-pool thread. Hold the
/// returned guard until the read finishes (move it into `spawn_blocking` for a blocking read).
pub(crate) async fn acquire_read_slot() -> ReadSlot {
    READ_SLOTS.acquire().await
}

/// The bytes of an opened PDF, re-read through the open policy. Refused with `changed` when the
/// file on disk is no longer the one that was opened (digest compare), and `revoked` for an
/// unknown or released token.
pub(crate) fn read(token: &str) -> Result<Vec<u8>, &'static str> {
    let token = Token::parse(token).ok_or("revoked")?;
    let (path, digest) = PDFS.lookup(&token).ok_or("revoked")?;
    let document =
        read_markdown(&path, MAX_PDF_BYTES, capture_revision).map_err(|_| "unreadable")?;
    if document.digest != digest {
        return Err("changed");
    }
    document.pdf.ok_or("unreadable")
}

#[tauri::command]
pub(crate) async fn read_pdf(token: String) -> Result<Response, String> {
    let slot = acquire_read_slot().await;
    tauri::async_runtime::spawn_blocking(move || {
        let _slot = slot;
        read(&token)
    })
    .await
    .map_err(|_| "unreadable".to_string())?
    .map(Response::new)
    .map_err(str::to_owned)
}

#[tauri::command]
pub(crate) fn release_pdf(token: String) {
    if let Some(token) = Token::parse(&token) {
        PDFS.revoke(&token);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::file_policy::{
        read_batch, read_batch_with_pdf_limit, read_markdown, MAX_FILE_BYTES, PDF_TAB_LIMIT_MESSAGE,
    };
    use std::sync::mpsc;
    use std::time::Duration;

    struct Dir(std::path::PathBuf);
    impl Dir {
        // One folder per test: the tests run in parallel and each removes its own on drop.
        fn new(test: &str) -> Self {
            let path = std::env::temp_dir().join(format!("mdv-pdf-{}-{test}", std::process::id()));
            std::fs::create_dir_all(&path).unwrap();
            Self(path)
        }
    }
    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    const PDF: &[u8] =
        b"%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n";

    fn text(token: &Token) -> String {
        serde_json::to_value(token)
            .unwrap()
            .as_str()
            .unwrap()
            .to_owned()
    }

    fn binding(document: &crate::file_policy::Document) -> Binding {
        Binding {
            path: document.path.clone(),
            identity: document.identity,
            digest: document.digest,
            len: document.bytes,
            encoding: document.encoding,
            eol: document.eol,
            eol_state: document.eol_state,
            generation: 0,
        }
    }

    #[test]
    fn a_pdf_opens_as_bytes_outside_the_text_budget_and_reads_back_until_it_changes() {
        let dir = Dir::new("reads");
        let path = dir.0.join("Report.PDF");
        std::fs::write(&path, PDF).unwrap();
        let batch = read_batch([path.clone()], capture_revision);
        assert!(batch.errors.is_empty(), "{:?}", batch.errors);
        let document = &batch.documents[0];
        assert!(document.text.is_empty());
        assert!(
            document.pdf.is_none(),
            "read_batch drops the bytes; read_pdf re-reads them"
        );
        let mut reservation = reserve(1);
        let token = reservation.register(binding(document)).unwrap();
        assert_eq!(read(&text(&token)).unwrap(), PDF);

        std::fs::write(&path, b"%PDF-1.7\nchanged\n").unwrap();
        assert_eq!(read(&text(&token)), Err("changed"));
        release_pdf(text(&token));
        assert_eq!(read(&text(&token)), Err("revoked"));
        assert_eq!(read("not-a-token"), Err("revoked"));
    }

    #[test]
    fn a_file_named_pdf_without_the_signature_is_refused() {
        let dir = Dir::new("signature");
        let path = dir.0.join("fake.pdf");
        std::fs::write(&path, b"# not a pdf").unwrap();
        let batch = read_batch([path], capture_revision);
        assert_eq!(batch.documents.len(), 0);
        assert_eq!(batch.errors[0].message, "This file is not a PDF.");
    }

    #[test]
    fn pdfs_past_the_tab_cap_are_refused_before_reading() {
        let dir = Dir::new("tab-cap");
        let mut paths: Vec<_> = (0..MAX_PDF_TABS)
            .map(|index| {
                let path = dir.0.join(format!("{index}.pdf"));
                std::fs::write(&path, PDF).unwrap();
                path
            })
            .collect();
        // The extra file is not a PDF: if it were read, the error would be the signature message.
        let extra = dir.0.join("extra.pdf");
        std::fs::write(&extra, b"not a pdf").unwrap();
        paths.push(extra);
        let batch = read_batch_with_pdf_limit(paths, capture_revision, MAX_PDF_TABS);
        assert_eq!(batch.documents.len(), MAX_PDF_TABS);
        assert_eq!(batch.errors.len(), 1);
        assert_eq!(batch.errors[0].name, "extra.pdf");
        assert_eq!(batch.errors[0].message, PDF_TAB_LIMIT_MESSAGE);
        // The plain batch path enforces the same 16-tab ceiling by default.
        let capped = read_batch(
            (0..MAX_PDF_TABS)
                .map(|index| dir.0.join(format!("{index}.pdf")))
                .chain(std::iter::once(dir.0.join("extra.pdf"))),
            capture_revision,
        );
        assert_eq!(capped.documents.len(), MAX_PDF_TABS);
        assert_eq!(capped.errors[0].message, PDF_TAB_LIMIT_MESSAGE);
    }

    #[test]
    fn read_slots_admit_two_reads_and_release_wakes_a_waiter() {
        let slots = Arc::new(ReadSlots::new(MAX_CONCURRENT_READS));
        let first = tauri::async_runtime::block_on(slots.acquire());
        let second = tauri::async_runtime::block_on(slots.acquire());
        let (entered, entered_rx) = mpsc::channel();
        let (acquired, acquired_rx) = mpsc::channel();
        let waiting = Arc::clone(&slots);
        tauri::async_runtime::spawn(async move {
            entered.send(()).unwrap();
            let _slot = waiting.acquire().await;
            acquired.send(()).unwrap();
        });
        entered_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("waiting task started");
        assert!(
            acquired_rx
                .recv_timeout(Duration::from_millis(100))
                .is_err(),
            "a third read waits while both slots are held"
        );
        drop(first);
        acquired_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("released slot wakes the waiter");
        drop(second);
    }

    #[test]
    fn reservations_count_against_the_tab_cap_and_return_unused_slots() {
        let store = Arc::new(PdfStore::new());
        let dir = Dir::new("reservations");
        let path = dir.0.join("a.pdf");
        std::fs::write(&path, PDF).unwrap();
        let document = read_markdown(&path, MAX_PDF_BYTES, capture_revision).unwrap();
        let mut first = store.reserve(MAX_PDF_TABS - 1);
        assert_eq!(first.slots(), MAX_PDF_TABS - 1);
        assert_eq!(store.free_slots(), 1);
        let second = store.reserve(3);
        assert_eq!(second.slots(), 1, "only the remaining slot is promised");
        assert_eq!(store.free_slots(), 0);
        let token = first.register(binding(&document)).unwrap();
        assert!(store.lookup(&token).is_some());
        assert_eq!(
            store.free_slots(),
            0,
            "a registered token replaces its reservation"
        );
        drop(first);
        assert_eq!(store.free_slots(), MAX_PDF_TABS - 2);
        drop(second);
        assert_eq!(store.free_slots(), MAX_PDF_TABS - 1);
        store.revoke(&token);
        assert_eq!(store.free_slots(), MAX_PDF_TABS);
    }

    #[test]
    fn clear_invalidates_reservations_from_an_older_page_and_frees_every_slot() {
        let store = Arc::new(PdfStore::new());
        let dir = Dir::new("clear");
        let path = dir.0.join("live.pdf");
        std::fs::write(&path, PDF).unwrap();
        let document = read_markdown(&path, MAX_PDF_BYTES, capture_revision).unwrap();
        let mut old = store.reserve(MAX_PDF_TABS);
        assert_eq!(store.free_slots(), 0);
        let token = old.register(binding(&document)).unwrap();
        assert!(store.lookup(&token).is_some());
        store.clear();
        assert!(store.lookup(&token).is_none());
        assert_eq!(store.free_slots(), MAX_PDF_TABS);
        assert!(
            old.register(binding(&document)).is_none(),
            "an old page's reservation cannot register after clear"
        );
        let fresh = store.reserve(MAX_PDF_TABS);
        assert_eq!(fresh.slots(), MAX_PDF_TABS);
        drop(old);
        assert_eq!(
            store.free_slots(),
            0,
            "dropping the stale reservation does not release the new page's slots"
        );
        drop(fresh);
        assert_eq!(store.free_slots(), MAX_PDF_TABS);
    }

    #[test]
    fn a_pdf_is_admitted_beside_text_without_spending_the_text_limit() {
        let dir = Dir::new("budget");
        let pdf = dir.0.join("big.pdf");
        let mut bytes = PDF.to_vec();
        bytes.resize(MAX_FILE_BYTES as usize + 1, b' ');
        std::fs::write(&pdf, &bytes).unwrap();
        let note = dir.0.join("note.md");
        std::fs::write(&note, "# Note").unwrap();
        let batch = read_batch([pdf, note], capture_revision);
        assert!(batch.errors.is_empty(), "{:?}", batch.errors);
        assert_eq!(batch.documents.len(), 2);
        assert_eq!(batch.documents[0].bytes, MAX_FILE_BYTES + 1);
        assert_eq!(batch.documents[1].text, "# Note");
    }
}
