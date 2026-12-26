use std::sync::atomic::Ordering;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::commands::pdf::PdfReservation;
use crate::file_policy::{
    count_pdf_paths, is_pdf_name, read_batch_with_pdf_limit, skipped_files_error, ReadBatch,
    DATA_EXTENSIONS, MARKDOWN_EXTENSIONS, PDF_EXTENSIONS,
};
use crate::registry::{capture_revision, Binding, Registry, Token};
use crate::DesktopState;

// Paths returned here are display-only. Only OS arguments and native dialogs
// supply paths to the host; the webview cannot supply a filesystem path.
#[derive(Serialize)]
pub(crate) struct OpenDocument {
    name: String,
    text: String,
    bytes: u64,
    token: Option<Token>,
    path: String,
    dir: String,
    encoding: &'static str,
    eol: &'static str,
    /// `"pdf"` for a PDF: its token belongs to the PDF registry (commands/pdf.rs) and its bytes
    /// come from `read_pdf`; absent for text documents.
    #[serde(skip_serializing_if = "Option::is_none")]
    kind: Option<&'static str>,
}

#[derive(Serialize)]
pub(crate) struct OpenError {
    name: String,
    message: String,
}

#[derive(Default, Serialize)]
pub(crate) struct OpenBatch {
    documents: Vec<OpenDocument>,
    errors: Vec<OpenError>,
    canceled: bool,
    /// Session restore: the token of the document that was shown last.
    #[serde(skip_serializing_if = "Option::is_none")]
    active: Option<Token>,
}

impl OpenBatch {
    /// Record the opened files as recent in the library (paths and times only).
    pub(crate) fn remember(self, app: &AppHandle, epoch: u64) -> Self {
        crate::commands::library::remember(
            app,
            self.documents
                .iter()
                .map(|doc| std::path::PathBuf::from(&doc.path)),
            epoch,
        );
        self
    }

    #[cfg(test)]
    pub(crate) fn from_read_batch(batch: ReadBatch, registry: &mut Registry) -> Self {
        let pdfs = batch
            .documents
            .iter()
            .filter(|doc| is_pdf_name(&doc.name))
            .count();
        let mut reservation = crate::commands::pdf::reserve(pdfs);
        Self::build(batch, registry, Some(&mut reservation), true)
    }

    /// Build a batch read for one page generation. Tokens are registered and files are followed
    /// only while `epoch` is still current; the text registry lock keeps a page (re)load from
    /// interleaving between the check and registration. Stale results still carry the opened
    /// documents (without tokens) for the caller that is already gone.
    pub(crate) fn for_page(
        batch: ReadBatch,
        state: &DesktopState,
        epoch: u64,
        reservation: Option<&mut PdfReservation>,
    ) -> Self {
        let mut registry = state
            .registry
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let current = state.epoch() == epoch;
        let batch = Self::build(batch, &mut registry, reservation, current);
        if current {
            // The registry lock is also the reload fence, so FileWatch's first-open setup
            // (notify watcher start) briefly runs while held; later adds are just map inserts.
            for doc in batch.documents.iter().filter(|doc| doc.kind.is_none()) {
                if let Some(token) = &doc.token {
                    state.follow(token, std::path::Path::new(&doc.path));
                }
            }
        }
        batch
    }

    /// Name the document at `path`, if it is in the batch, as the one to show.
    pub(crate) fn showing(mut self, path: Option<&std::path::Path>) -> Self {
        self.active = path.and_then(|path| {
            self.documents
                .iter()
                .find(|doc| crate::library::same(std::path::Path::new(&doc.path), path))
                .and_then(|doc| doc.token.clone())
        });
        self
    }

    fn build(
        batch: ReadBatch,
        registry: &mut Registry,
        mut reservation: Option<&mut PdfReservation>,
        allow_tokens: bool,
    ) -> Self {
        Self {
            documents: batch
                .documents
                .into_iter()
                .map(|doc| {
                    let path = doc.path.to_string_lossy().into_owned();
                    let dir = doc
                        .path
                        .parent()
                        .unwrap_or_else(|| std::path::Path::new(""))
                        .to_string_lossy()
                        .into_owned();
                    let pdf = is_pdf_name(&doc.name);
                    let binding = Binding {
                        path: doc.path,
                        identity: doc.identity,
                        digest: doc.digest,
                        len: doc.bytes,
                        encoding: doc.encoding,
                        eol: doc.eol,
                        eol_state: doc.eol_state,
                        generation: 0,
                    };
                    // A PDF's token lives in its own registry, so no text command
                    // (save, patch, reload) can ever resolve it.
                    let token = if !allow_tokens {
                        None
                    } else if pdf {
                        reservation
                            .as_deref_mut()
                            .and_then(|reservation| reservation.register(binding))
                    } else {
                        registry.register(binding).ok()
                    };
                    OpenDocument {
                        name: doc.name,
                        text: doc.text,
                        bytes: doc.bytes,
                        token,
                        path,
                        dir,
                        encoding: doc.encoding.as_str(),
                        eol: doc.eol.as_str(),
                        kind: pdf.then_some("pdf"),
                    }
                })
                .collect(),
            errors: batch
                .errors
                .into_iter()
                .map(|error| OpenError {
                    name: error.name,
                    message: error.message,
                })
                .collect(),
            canceled: false,
            active: None,
        }
    }
}

#[tauri::command]
pub(crate) async fn open_files(
    app: AppHandle,
    state: State<'_, DesktopState>,
) -> Result<OpenBatch, String> {
    let epoch = state.epoch();
    if state
        .picker_open
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return Err("A file picker is already open.".into());
    }
    let dialog_app = app.clone();
    let selected = tauri::async_runtime::spawn_blocking(move || {
        let every: Vec<&str> = MARKDOWN_EXTENSIONS
            .iter()
            .chain(DATA_EXTENSIONS)
            .chain(PDF_EXTENSIONS)
            .copied()
            .collect();
        let mut picker = rfd::FileDialog::new()
            .set_title("Open")
            .add_filter("Supported documents", &every)
            .add_filter("Markdown documents", MARKDOWN_EXTENSIONS)
            .add_filter("PDF documents", PDF_EXTENSIONS)
            .add_filter(
                "Data, text, HTML, source code, diff, XML, subtitles, notebooks and config",
                DATA_EXTENSIONS,
            );
        if let Some(window) = dialog_app.get_webview_window("main") {
            picker = picker.set_parent(&window);
        }
        picker.pick_files()
    })
    .await;
    state.picker_open.store(false, Ordering::Release);
    let selected = selected.map_err(|_| {
        "The file picker could not complete. Try opening the file again.".to_string()
    })?;
    let Some(selected) = selected else {
        return Ok(OpenBatch {
            canceled: true,
            ..OpenBatch::default()
        });
    };
    // Reserve the PDF tab slots before reading: concurrent opens cannot over-commit the cap.
    let mut reservation = crate::commands::pdf::reserve(count_pdf_paths(&selected));
    let pdf_slots = reservation.slots();
    let slot = crate::commands::pdf::acquire_read_slot().await;
    let batch = tauri::async_runtime::spawn_blocking(move || {
        let _slot = slot;
        read_batch_with_pdf_limit(selected, capture_revision, pdf_slots)
    })
    .await
    .map_err(|_| "The selected files could not be read. Try opening them again.".to_string())?;
    let batch = OpenBatch::for_page(batch, &state, epoch, Some(&mut reservation));
    Ok(batch.remember(&app, epoch))
}

#[tauri::command]
pub(crate) async fn take_pending_files(
    app: AppHandle,
    state: State<'_, DesktopState>,
) -> Result<OpenBatch, String> {
    let epoch = state.epoch();
    let pending = {
        let mut queue = state
            .pending
            .lock()
            .map_err(|_| "The file-open queue is unavailable.".to_string())?;
        std::mem::take(&mut *queue)
    };
    let mut reservation = crate::commands::pdf::reserve(count_pdf_paths(&pending.paths));
    let pdf_slots = reservation.slots();
    let retry = pending.paths.clone();
    let retry_skipped = pending.skipped;
    let slot = crate::commands::pdf::acquire_read_slot().await;
    let batch = tauri::async_runtime::spawn_blocking(move || {
        let _slot = slot;
        let mut batch = read_batch_with_pdf_limit(pending.paths, capture_revision, pdf_slots);
        if pending.skipped > 0 {
            batch.errors.push(skipped_files_error(pending.skipped));
        }
        batch
    })
    .await
    .map_err(|_| "The selected files could not be read. Try opening them again.".to_string())?;
    let batch = OpenBatch::for_page(batch, &state, epoch, Some(&mut reservation));
    if state.epoch() != epoch {
        // The page that drained the queue reloaded while the read was in flight: hand its
        // paths back so the new page's drain sees launched files instead of losing them.
        let mut queue = state
            .pending
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        queue.enqueue(retry);
        queue.skipped = queue.skipped.saturating_add(retry_skipped);
        drop(queue);
        let _ = app.emit("mdviewer:files-pending", ());
        return Ok(batch);
    }
    Ok(batch.remember(&app, epoch))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::file_policy::{read_batch, MAX_BATCH_FILES};

    #[test]
    fn a_pdf_gets_a_pdf_token_no_text_command_can_resolve_and_kind_pdf_on_the_wire() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("report.pdf");
        let bytes = b"%PDF-1.7
1 0 obj
<< >>
endobj
%%EOF
";
        std::fs::write(&path, bytes).unwrap();
        let mut registry = Registry::default();
        let batch = OpenBatch::from_read_batch(read_batch([path], capture_revision), &mut registry);
        assert!(batch.errors.is_empty());
        let doc = &batch.documents[0];
        assert_eq!(doc.kind, Some("pdf"));
        assert!(doc.text.is_empty());
        let token = doc.token.as_ref().unwrap();
        // Save, patch and reload look tokens up in this registry: a PDF token is never in it.
        assert!(registry.get(token).is_none());
        assert_eq!(registry.len(), 0);
        #[derive(serde::Deserialize)]
        struct Wire {
            kind: Option<String>,
            token: Option<String>,
        }
        let wire = tauri::ipc::IpcResponse::body(doc)
            .unwrap()
            .deserialize::<Wire>()
            .unwrap();
        assert_eq!(wire.kind.as_deref(), Some("pdf"));
        let token = wire.token.unwrap();
        assert_eq!(crate::commands::pdf::read(&token).unwrap(), bytes);
        crate::commands::pdf::release_pdf(token);
    }

    #[test]
    fn opened_documents_carry_display_metadata_and_matching_native_bindings() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("a.md");
        std::fs::write(&path, b"\xef\xbb\xbfhello\r\n").unwrap();
        let missing = directory.path().join("missing.md");
        let mut registry = Registry::default();
        let batch = OpenBatch::from_read_batch(
            read_batch([path.clone(), missing], capture_revision),
            &mut registry,
        );
        assert!(!batch.canceled);
        assert_eq!(batch.documents.len(), 1);
        let doc = &batch.documents[0];
        assert_eq!(doc.name, "a.md");
        assert_eq!(doc.text, "hello\r\n");
        assert_eq!(doc.bytes, 10);
        assert_eq!(doc.path, path.to_string_lossy());
        assert_eq!(doc.dir, directory.path().to_string_lossy());
        assert_eq!(doc.encoding, "utf-8-bom");
        assert_eq!(doc.eol, "crlf");
        // Exercise Tauri's actual JSON serialization, including the opaque token.
        let body = tauri::ipc::IpcResponse::body(doc).unwrap();
        let fields = body
            .clone()
            .deserialize::<std::collections::BTreeMap<String, serde::de::IgnoredAny>>()
            .unwrap();
        assert_eq!(
            fields.keys().map(String::as_str).collect::<Vec<_>>(),
            ["bytes", "dir", "encoding", "eol", "name", "path", "text", "token"]
        );
        #[derive(serde::Deserialize)]
        struct WireToken {
            token: Option<String>,
        }
        assert_eq!(
            body.deserialize::<WireToken>()
                .unwrap()
                .token
                .unwrap()
                .len(),
            32
        );
        let binding = registry.get(doc.token.as_ref().unwrap()).unwrap();
        assert_eq!(binding.path, path);
        assert_eq!(binding.len, doc.bytes);
        assert_eq!(binding.encoding.as_str(), doc.encoding);
        assert_eq!(binding.eol.as_str(), doc.eol);
        assert_eq!(binding.generation, 0);
        assert_eq!(batch.errors.len(), 1);
        assert_eq!(batch.errors[0].name, "missing.md");
        assert!(!batch.errors[0].message.contains(&doc.dir));
        // Session restore names the document to show; a path that did not open names none.
        let token = doc.token.clone();
        let batch = batch.showing(Some(path.as_path()));
        assert!(token.is_some() && batch.active == token);
        assert_eq!(batch.showing(Some(directory.path())).active, None);
    }

    #[test]
    fn a_batch_for_an_old_page_registers_no_tokens() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("a.md");
        std::fs::write(&path, b"hello").unwrap();
        let state = DesktopState::default();
        let epoch = state.epoch();
        let batch = OpenBatch::for_page(
            read_batch([path], capture_revision),
            &state,
            epoch.wrapping_add(1),
            None,
        );
        assert_eq!(batch.documents.len(), 1);
        assert_eq!(batch.documents[0].text, "hello");
        assert!(batch.documents[0].token.is_none());
        assert_eq!(state.registry.lock().unwrap().len(), 0);
    }

    #[test]
    fn full_registry_keeps_opening_documents_unbound_without_evicting() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("a.md");
        std::fs::write(&path, b"hello").unwrap();
        let mut registry = Registry::default();
        let first = OpenBatch::from_read_batch(
            read_batch(vec![path.clone(); MAX_BATCH_FILES], capture_revision),
            &mut registry,
        );
        assert!(first.documents.iter().all(|doc| doc.token.is_some()));
        let overflow =
            OpenBatch::from_read_batch(read_batch([path], capture_revision), &mut registry);
        assert!(overflow.errors.is_empty());
        assert_eq!(overflow.documents.len(), 1);
        assert_eq!(overflow.documents[0].text, "hello");
        assert!(overflow.documents[0].token.is_none());
        let tauri::ipc::InvokeResponseBody::Json(wire) =
            tauri::ipc::IpcResponse::body(&overflow).unwrap()
        else {
            panic!("OpenBatch must serialize as JSON");
        };
        assert!(wire.contains("\"token\":null"));
        assert_eq!(registry.len(), MAX_BATCH_FILES);
        assert!(first
            .documents
            .iter()
            .all(|doc| registry.get(doc.token.as_ref().unwrap()).is_some()));
    }
}
