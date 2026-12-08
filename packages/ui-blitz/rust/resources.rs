//! Transport bridge only: Blitz retains all parser and resource identities.
use blitz_traits::net::{Body, Bytes, Method, NetHandler, NetProvider, Request};
use std::collections::{BTreeMap, HashMap, VecDeque};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};

#[cfg(any(target_os = "ios", target_os = "android"))]
const MAX_CACHE_ENTRIES: usize = 128;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
const MAX_CACHE_ENTRIES: usize = 512;
#[cfg(any(target_os = "ios", target_os = "android"))]
const MAX_CACHE_BYTES: usize = 16 * 1024 * 1024;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
const MAX_CACHE_BYTES: usize = 128 * 1024 * 1024;

struct Waiter {
    request: Request,
    handler: Box<dyn NetHandler>,
}

struct Pending {
    url: String,
    cacheable: bool,
    waiters: Vec<Waiter>,
}

#[derive(Default)]
struct Queue {
    next: u32,
    pending: BTreeMap<u32, Pending>,
    in_flight_by_url: HashMap<String, u32>,
    unreported: Vec<u32>,
    cache: HashMap<String, Bytes>,
    cache_order: VecDeque<String>,
    cache_bytes: usize,
}

impl Queue {
    fn insert_cache(&mut self, url: String, payload: Bytes) {
        let size = payload.len();
        if size > MAX_CACHE_BYTES {
            return;
        }
        if let Some(prev) = self.cache.insert(url.clone(), payload) {
            self.cache_bytes = self.cache_bytes.saturating_sub(prev.len());
            if let Some(pos) = self.cache_order.iter().position(|u| u == &url) {
                self.cache_order.remove(pos);
            }
        }
        self.cache_bytes = self.cache_bytes.saturating_add(size);
        self.cache_order.push_back(url);
        while self.cache.len() > MAX_CACHE_ENTRIES || self.cache_bytes > MAX_CACHE_BYTES {
            let Some(oldest) = self.cache_order.pop_front() else {
                break;
            };
            if let Some(removed) = self.cache.remove(&oldest) {
                self.cache_bytes = self.cache_bytes.saturating_sub(removed.len());
            }
        }
    }
}

#[derive(Default)]
pub(crate) struct Resources {
    queue: Mutex<Queue>,
    styled_metadata_mask: AtomicU32,
    cached_deliveries: AtomicBool,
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
                    handler.bytes(url, Bytes::from(bytes));
                    self.cached_deliveries.store(true, Ordering::Release);
                }
                Ok(_) => handler.failed(url, "UI data resource exceeds 32 MiB".into()),
                Err(message) => handler.failed(url, message),
            }
            return;
        }
        let url = request.url.to_string();
        let cacheable = request.method == Method::GET && matches!(request.body, Body::Empty);
        let mut queue = self.queue.lock().unwrap();
        if cacheable {
            if let Some(cached) = queue.cache.get(&url).cloned() {
                drop(queue);
                if !request.signal.as_ref().is_some_and(|s| s.aborted()) {
                    handler.bytes(url, cached);
                    self.cached_deliveries.store(true, Ordering::Release);
                }
                return;
            }
            if let Some(&existing_id) = queue.in_flight_by_url.get(&url) {
                if let Some(pending) = queue.pending.get_mut(&existing_id) {
                    pending.waiters.push(Waiter { request, handler });
                    return;
                }
            }
        }
        if queue.pending.len() >= 4096 || queue.next == u32::MAX {
            drop(queue);
            handler.failed(url, "UI resource request limit exceeded".into());
            return;
        }
        queue.next += 1;
        let id = queue.next;
        if cacheable {
            queue.in_flight_by_url.insert(url.clone(), id);
        }
        queue.pending.insert(
            id,
            Pending {
                url,
                cacheable,
                waiters: vec![Waiter { request, handler }],
            },
        );
        queue.unreported.push(id);
    }
}

impl Resources {
    pub fn styled_metadata_mask(&self) -> u32 {
        self.styled_metadata_mask.load(Ordering::Relaxed)
    }

    pub fn take_cached_delivery(&self) -> bool {
        self.cached_deliveries.swap(false, Ordering::AcqRel)
    }

    /// Drops all cached raw URL resource payloads (returning freed byte count) so scene switches
    /// and OS memory-pressure trims do not pin previous-screen images/fonts in RAM.
    pub fn clear_cache(&self) -> usize {
        let mut queue = self.queue.lock().unwrap();
        let freed = queue.cache_bytes;
        queue.cache.clear();
        queue.cache.shrink_to_fit();
        queue.cache_order.clear();
        queue.cache_order.shrink_to_fit();
        queue.cache_bytes = 0;
        freed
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
            .map(|pending| pending.url.clone())
            .ok_or_else(|| "ui-stale-resource: request is no longer pending".into())
    }

    pub fn complete(&self, id: u32, result: Result<Vec<u8>, String>) -> Result<(), String> {
        let pending = {
            let mut queue = self.queue.lock().unwrap();
            let pending = queue
                .pending
                .remove(&id)
                .ok_or_else(|| "ui-stale-resource: request is no longer pending".to_string())?;
            if queue.in_flight_by_url.get(&pending.url) == Some(&id) {
                queue.in_flight_by_url.remove(&pending.url);
            }
            pending
        };
        let url = pending.url;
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
                if pending.cacheable {
                    self.queue
                        .lock()
                        .unwrap()
                        .insert_cache(url.clone(), payload.clone());
                }
                for waiter in pending.waiters {
                    if waiter
                        .request
                        .signal
                        .as_ref()
                        .is_some_and(|signal| signal.aborted())
                    {
                        continue;
                    }
                    waiter.handler.bytes(url.clone(), payload.clone());
                }
            }
            Err(message) => {
                for waiter in pending.waiters {
                    if waiter
                        .request
                        .signal
                        .as_ref()
                        .is_some_and(|signal| signal.aborted())
                    {
                        continue;
                    }
                    waiter.handler.failed(url.clone(), message.clone());
                }
            }
        }
        Ok(())
    }
}
