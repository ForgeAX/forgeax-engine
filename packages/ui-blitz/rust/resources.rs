//! Transport bridge only: Blitz retains all parser and resource identities.
use blitz_traits::net::{Bytes, NetHandler, NetProvider, Request};
use std::collections::BTreeMap;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU32, Ordering};

struct Pending {
    request: Request,
    handler: Box<dyn NetHandler>,
}

#[derive(Default)]
struct Queue {
    next: u32,
    pending: BTreeMap<u32, Pending>,
    unreported: Vec<u32>,
}

#[derive(Default)]
pub(crate) struct Resources {
    queue: Mutex<Queue>,
    styled_metadata_mask: AtomicU32,
}

fn is_likely_binary_media(bytes: &[u8]) -> bool {
    if bytes.len() < 4 {
        return false;
    }
    matches!(
        &bytes[..4],
        b"\x89PNG" | b"GIF8" | b"RIFF" | b"OTTO" | b"\x00\x01\x00\x00" | b"true" | b"ttcf"
            | b"wOF2" | b"wOFF"
    ) || (bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF)
}

impl NetProvider for Resources {
    fn fetch(&self, _doc_id: usize, request: Request, handler: Box<dyn NetHandler>) {
        // The same standard data URL produced from verified asset bytes works
        // in browsers and this native provider; no package or GUID registry lives here.
        if request.url.scheme() == "data" {
            let url = request.url.to_string();
            if url.len() > 45 * 1024 * 1024 {
                handler.failed(url, "UI data resource exceeds 32 MiB".into());
                return;
            }
            let decoded = data_url::DataUrl::process(&url)
                .map_err(|error| format!("Invalid data URL: {error:?}"))
                .and_then(|data| {
                    data.decode_to_vec()
                        .map_err(|error| format!("Invalid data URL bytes: {error:?}"))
                });
            match decoded {
                Ok((bytes, _)) if bytes.len() <= 32 * 1024 * 1024 => {
                    if !is_likely_binary_media(&bytes) {
                        let mask = crate::scan_css_metadata_attr_mask(&bytes);
                        if mask != 0 {
                            self.styled_metadata_mask.fetch_or(mask, Ordering::Relaxed);
                        }
                    }
                    handler.bytes(url, Bytes::from(bytes))
                }
                Ok(_) => handler.failed(url, "UI data resource exceeds 32 MiB".into()),
                Err(message) => handler.failed(url, message),
            }
            return;
        }
        let mut queue = self.queue.lock().unwrap();
        if queue.pending.len() >= 4096 || queue.next == u32::MAX {
            drop(queue);
            handler.failed(
                request.url.to_string(),
                "UI resource request limit exceeded".into(),
            );
            return;
        }
        queue.next += 1;
        let id = queue.next;
        queue.pending.insert(id, Pending { request, handler });
        queue.unreported.push(id);
    }
}

impl Resources {
    pub fn styled_metadata_mask(&self) -> u32 {
        self.styled_metadata_mask.load(Ordering::Relaxed)
    }

    pub fn take_requests(&self) -> Vec<u32> {
        std::mem::take(&mut self.queue.lock().unwrap().unreported)
    }

    pub fn url(&self, id: u32) -> Result<String, String> {
        self.queue
            .lock()
            .unwrap()
            .pending
            .get(&id)
            .map(|pending| pending.request.url.to_string())
            .ok_or_else(|| "ui-stale-resource: request is no longer pending".into())
    }

    pub fn complete(&self, id: u32, result: Result<Vec<u8>, String>) -> Result<(), String> {
        let pending = self
            .queue
            .lock()
            .unwrap()
            .pending
            .remove(&id)
            .ok_or_else(|| "ui-stale-resource: request is no longer pending".to_string())?;
        if pending
            .request
            .signal
            .as_ref()
            .is_some_and(|signal| signal.aborted())
        {
            return Ok(());
        }
        let url = pending.request.url.to_string();
        // Parsers can synchronously enqueue nested @import or @font-face work:
        // never hold the transport mutex while invoking a handler.
        match result {
            Ok(bytes) => {
                // Intern uncompressed TTF/OTF font payloads by content hash so @font-face files
                // identical to preloaded system/CJK fonts share a single Arc<Vec<u8>> without
                // duplicating RAM, and mirror loaded @font-face fonts into the shared Canvas2D
                // font registry so Canvas2D fillText/strokeText can render even when no standalone
                // startup font file is staged. Compressed WOFF/WOFF2 streams are left intact for
                // FontFaceHandler to decompress and discard.
                let is_uncompressed_font = bytes.len() >= 4
                    && matches!(
                        &bytes[..4],
                        b"OTTO" | b"\x00\x01\x00\x00" | b"true" | b"ttcf"
                    );
                let is_woff_font =
                    bytes.len() >= 4 && matches!(&bytes[..4], b"wOF2" | b"wOFF");
                let payload = if is_uncompressed_font {
                    let shared = crate::canvas2d::intern_shared_font_bytes(bytes);
                    crate::canvas2d::register_canvas_font_shared(shared.clone());
                    Bytes::from_owner(crate::canvas2d::SharedFontBytes(shared))
                } else {
                    if is_woff_font {
                        crate::canvas2d::register_canvas_font_slice(&bytes);
                    } else if !is_likely_binary_media(&bytes) {
                        let mask = crate::scan_css_metadata_attr_mask(&bytes);
                        if mask != 0 {
                            self.styled_metadata_mask.fetch_or(mask, Ordering::Relaxed);
                        }
                    }
                    Bytes::from(bytes)
                };
                pending.handler.bytes(url, payload)
            }
            Err(message) => pending.handler.failed(url, message),
        }
        Ok(())
    }
}
