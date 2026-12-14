//! Transport bridge, cross-scene content-hashed font cache, and pre-decoded raster image channel.
//! Blitz retains all parser and resource identities.
use blitz_traits::net::{Body, Bytes, Method, NetHandler, NetProvider, Request};
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock, Weak};

#[cfg(any(target_os = "ios", target_os = "android"))]
const MAX_CACHE_ENTRIES: usize = 128;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
const MAX_CACHE_ENTRIES: usize = 512;
#[cfg(any(target_os = "ios", target_os = "android"))]
const MAX_CACHE_BYTES: usize = 16 * 1024 * 1024;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
const MAX_CACHE_BYTES: usize = 128 * 1024 * 1024;

#[cfg(any(target_os = "ios", target_os = "android"))]
const MAX_FONT_CACHE_ENTRIES: usize = 64;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
const MAX_FONT_CACHE_ENTRIES: usize = 256;
#[cfg(any(target_os = "ios", target_os = "android"))]
const MAX_FONT_CACHE_BYTES: usize = 16 * 1024 * 1024;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
const MAX_FONT_CACHE_BYTES: usize = 64 * 1024 * 1024;

const MAX_GLOBAL_DECODED_FONTS: usize = 256;
const MAX_GLOBAL_DECODED_FONT_BYTES: usize = 256 * 1024 * 1024;

/// 128-bit + length content fingerprint for O(1) cross-scene font deduplication.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) struct FontContentKey {
    len: usize,
    hash_a: u64,
    hash_b: u64,
}

impl FontContentKey {
    pub(crate) fn of(bytes: &[u8]) -> Self {
        let mut h1: u64 = 0xcbf29ce484222325;
        let mut h2: u64 = 0x9e3779b97f4a7c15 ^ (bytes.len() as u64);
        let mut chunks = bytes.chunks_exact(8);
        for chunk in &mut chunks {
            let word = u64::from_le_bytes([
                chunk[0], chunk[1], chunk[2], chunk[3], chunk[4], chunk[5], chunk[6], chunk[7],
            ]);
            h1 ^= word;
            h1 = h1.wrapping_mul(0x100000001b3);
            h2 = h2.wrapping_add(word.rotate_left(17)).wrapping_mul(0xbf58476d1ce4e5b9);
        }
        for &b in chunks.remainder() {
            h1 ^= u64::from(b);
            h1 = h1.wrapping_mul(0x100000001b3);
            h2 = (h2 ^ u64::from(b)).wrapping_mul(0x94d049bb133111eb);
        }
        h2 ^= h2 >> 31;
        Self {
            len: bytes.len(),
            hash_a: h1,
            hash_b: h2,
        }
    }
}

#[derive(Default)]
struct GlobalFontDedupState {
    decoded_by_raw_key: HashMap<FontContentKey, Arc<Vec<u8>>>,
    order: VecDeque<FontContentKey>,
    total_bytes: usize,
}

impl GlobalFontDedupState {
    fn get(&self, key: &FontContentKey) -> Option<Arc<Vec<u8>>> {
        self.decoded_by_raw_key.get(key).cloned()
    }

    fn insert(&mut self, key: FontContentKey, decoded: Arc<Vec<u8>>) {
        let size = decoded.len();
        if size > MAX_GLOBAL_DECODED_FONT_BYTES {
            return;
        }
        if let Some(prev) = self.decoded_by_raw_key.insert(key, decoded) {
            self.total_bytes = self.total_bytes.saturating_sub(prev.len());
            if let Some(pos) = self.order.iter().position(|k| k == &key) {
                self.order.remove(pos);
            }
        }
        self.total_bytes = self.total_bytes.saturating_add(size);
        self.order.push_back(key);
        while self.decoded_by_raw_key.len() > MAX_GLOBAL_DECODED_FONTS
            || self.total_bytes > MAX_GLOBAL_DECODED_FONT_BYTES
        {
            let Some(oldest) = self.order.pop_front() else {
                break;
            };
            if let Some(removed) = self.decoded_by_raw_key.remove(&oldest) {
                self.total_bytes = self.total_bytes.saturating_sub(removed.len());
            }
        }
    }
}

static GLOBAL_FONT_DEDUP: OnceLock<Mutex<GlobalFontDedupState>> = OnceLock::new();
static FONT_DECODE_EXECUTIONS: AtomicU64 = AtomicU64::new(0);
static FONT_HASH_DEDUP_HITS: AtomicU64 = AtomicU64::new(0);
static FONT_STATS_BY_KEY: OnceLock<Mutex<HashMap<FontContentKey, (u64, u64)>>> = OnceLock::new();

fn record_key_font_decode(key: FontContentKey) {
    if let Ok(mut map) = FONT_STATS_BY_KEY.get_or_init(|| Mutex::new(HashMap::new())).lock() {
        let entry = map.entry(key).or_insert((0, 0));
        entry.0 += 1;
    }
}

fn record_key_font_hit(key: FontContentKey) {
    if let Ok(mut map) = FONT_STATS_BY_KEY.get_or_init(|| Mutex::new(HashMap::new())).lock() {
        let entry = map.entry(key).or_insert((0, 0));
        entry.1 += 1;
    }
}

fn global_font_dedup() -> &'static Mutex<GlobalFontDedupState> {
    GLOBAL_FONT_DEDUP.get_or_init(|| Mutex::new(GlobalFontDedupState::default()))
}

#[inline]
fn is_uncompressed_sfnt_magic(bytes: &[u8]) -> bool {
    bytes.len() >= 4
        && matches!(
            &bytes[..4],
            b"OTTO" | b"\x00\x01\x00\x00" | b"true" | b"ttcf"
        )
}

#[inline]
fn is_woff_magic(bytes: &[u8]) -> bool {
    bytes.len() >= 4 && matches!(&bytes[..4], b"wOF2" | b"wOFF")
}

/// Validates minimal SFNT / TrueType Collection directory headers so truncated or corrupted
/// payloads with coincidental 4-byte prefixes are never pinned in the persistent font cache.
fn is_valid_sfnt_or_ttc(bytes: &[u8]) -> bool {
    if !is_uncompressed_sfnt_magic(bytes) || bytes.len() < 12 {
        return false;
    }
    if &bytes[..4] == b"ttcf" {
        if bytes.len() < 16 {
            return false;
        }
        let num_fonts = u32::from_be_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]) as usize;
        num_fonts > 0 && 12usize.saturating_add(num_fonts.saturating_mul(4)) <= bytes.len()
    } else {
        let num_tables = u16::from_be_bytes([bytes[4], bytes[5]]) as usize;
        num_tables > 0 && 12usize.saturating_add(num_tables.saturating_mul(16)) <= bytes.len()
    }
}

/// Resolves raw uncompressed (TTF/OTF/TTC) or compressed (WOFF/WOFF2) font bytes into a single
/// process-wide interned `Arc<Vec<u8>>` keyed by content hash, registering into Canvas2D once.
/// Returns `None` if `raw_bytes` is not a valid SFNT/WOFF/WOFF2 font.
fn resolve_persistent_font_by_hash(raw_bytes: &[u8]) -> Option<(FontContentKey, Arc<Vec<u8>>)> {
    let is_sfnt = is_uncompressed_sfnt_magic(raw_bytes);
    let is_woff = is_woff_magic(raw_bytes);
    if !is_sfnt && !is_woff {
        return None;
    }
    let raw_key = FontContentKey::of(raw_bytes);
    if let Ok(guard) = global_font_dedup().lock() {
        if let Some(existing) = guard.get(&raw_key) {
            FONT_HASH_DEDUP_HITS.fetch_add(1, Ordering::Relaxed);
            drop(guard);
            record_key_font_hit(raw_key);
            crate::canvas2d::register_canvas_font_shared(existing.clone());
            return Some((raw_key, existing));
        }
    }
    let decoded_vec = if is_sfnt {
        if !is_valid_sfnt_or_ttc(raw_bytes) {
            return None;
        }
        raw_bytes.to_vec()
    } else {
        let cow = blitz_dom::decode_font_bytes(raw_bytes);
        if !is_valid_sfnt_or_ttc(&cow) {
            return None;
        }
        cow.into_owned()
    };
    FONT_DECODE_EXECUTIONS.fetch_add(1, Ordering::Relaxed);
    record_key_font_decode(raw_key);
    let decoded_key = FontContentKey::of(&decoded_vec);
    let shared = crate::canvas2d::intern_shared_font_bytes(decoded_vec);
    crate::canvas2d::register_canvas_font_shared(shared.clone());
    if let Ok(mut guard) = global_font_dedup().lock() {
        guard.insert(raw_key, shared.clone());
        if decoded_key != raw_key {
            guard.insert(decoded_key, shared.clone());
        }
    }
    Some((raw_key, shared))
}

#[derive(Clone)]
struct DecodedRasterImage {
    width: u32,
    height: u32,
    rgba: Arc<Vec<u8>>,
}

struct ReadyDecodedImage {
    epoch: u64,
    url: String,
    width: u32,
    height: u32,
    rgba: Arc<Vec<u8>>,
}

struct Waiter {
    request: Request,
    handler: Box<dyn NetHandler>,
}

struct Pending {
    url: String,
    cacheable: bool,
    waiters: Vec<Waiter>,
}

struct AsyncInFlight {
    epoch: u64,
    cacheable: bool,
    waiters: Vec<Waiter>,
}

#[derive(Default)]
struct Queue {
    next: u32,
    pending: BTreeMap<u32, Pending>,
    in_flight_by_url: HashMap<String, u32>,
    async_decoding_by_url: HashMap<String, AsyncInFlight>,
    unreported: Vec<u32>,
    /// Transient per-scene URL cache (CSS, HTML, SVG) cleared on `clear_cache()`.
    cache: HashMap<String, Bytes>,
    cache_order: VecDeque<String>,
    cache_bytes: usize,
    /// Transient per-scene decoded RGBA raster image cache cleared on `clear_cache()`.
    decoded_image_cache: HashMap<String, DecodedRasterImage>,
    decoded_image_order: VecDeque<String>,
    decoded_image_bytes: usize,
    /// Persistent validated font URL cache retained across `clear_cache()` scene switches.
    font_cache: HashMap<String, Bytes>,
    font_cache_order: VecDeque<String>,
    font_cache_bytes: usize,
    /// Fonts registered via `add_font` / bootstrap on this document (survives `clear_cache()`).
    registered_doc_fonts: HashSet<(FontContentKey, Option<String>)>,
    /// Completed background raster decodes awaiting zero-copy `BaseDocument::load_resource`.
    ready_images: Vec<ReadyDecodedImage>,
}

impl Queue {
    fn trim_transient_caches(&mut self) {
        while (self.cache.len() + self.decoded_image_cache.len()) > MAX_CACHE_ENTRIES
            || (self.cache_bytes + self.decoded_image_bytes) > MAX_CACHE_BYTES
        {
            if let Some(oldest_img) = self.decoded_image_order.pop_front() {
                if let Some(removed) = self.decoded_image_cache.remove(&oldest_img) {
                    self.decoded_image_bytes =
                        self.decoded_image_bytes.saturating_sub(removed.rgba.len());
                    continue;
                }
            }
            let Some(oldest) = self.cache_order.pop_front() else {
                break;
            };
            if let Some(removed) = self.cache.remove(&oldest) {
                self.cache_bytes = self.cache_bytes.saturating_sub(removed.len());
            }
        }
    }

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
        self.trim_transient_caches();
    }

    fn insert_decoded_image_cache(&mut self, url: String, image: DecodedRasterImage) {
        let size = image.rgba.len();
        if size > MAX_CACHE_BYTES {
            return;
        }
        if let Some(prev) = self.decoded_image_cache.insert(url.clone(), image) {
            self.decoded_image_bytes = self.decoded_image_bytes.saturating_sub(prev.rgba.len());
            if let Some(pos) = self.decoded_image_order.iter().position(|u| u == &url) {
                self.decoded_image_order.remove(pos);
            }
        }
        self.decoded_image_bytes = self.decoded_image_bytes.saturating_add(size);
        self.decoded_image_order.push_back(url);
        self.trim_transient_caches();
    }

    fn insert_font_cache(&mut self, url: String, payload: Bytes) {
        let size = payload.len();
        if size > MAX_FONT_CACHE_BYTES {
            return;
        }
        if let Some(prev) = self.font_cache.insert(url.clone(), payload) {
            self.font_cache_bytes = self.font_cache_bytes.saturating_sub(prev.len());
            if let Some(pos) = self.font_cache_order.iter().position(|u| u == &url) {
                self.font_cache_order.remove(pos);
            }
        }
        self.font_cache_bytes = self.font_cache_bytes.saturating_add(size);
        self.font_cache_order.push_back(url);
        while self.font_cache.len() > MAX_FONT_CACHE_ENTRIES
            || self.font_cache_bytes > MAX_FONT_CACHE_BYTES
        {
            let Some(oldest) = self.font_cache_order.pop_front() else {
                break;
            };
            if let Some(removed) = self.font_cache.remove(&oldest) {
                self.font_cache_bytes = self.font_cache_bytes.saturating_sub(removed.len());
            }
        }
    }
}

pub(crate) struct Resources {
    queue: Mutex<Queue>,
    styled_metadata_mask: AtomicU32,
    cached_deliveries: AtomicBool,
    async_ready_deliveries: AtomicBool,
    scene_epoch: AtomicU64,
    in_flight_async_count: AtomicUsize,
    async_wait_lock: Mutex<()>,
    async_condvar: Condvar,
}

impl Default for Resources {
    fn default() -> Self {
        Self {
            queue: Mutex::new(Queue::default()),
            styled_metadata_mask: AtomicU32::new(0),
            cached_deliveries: AtomicBool::new(false),
            async_ready_deliveries: AtomicBool::new(false),
            scene_epoch: AtomicU64::new(1),
            in_flight_async_count: AtomicUsize::new(0),
            async_wait_lock: Mutex::new(()),
            async_condvar: Condvar::new(),
        }
    }
}

fn is_likely_binary_media(bytes: &[u8]) -> bool {
    if bytes.len() < 4 {
        return false;
    }
    matches!(
        &bytes[..4],
        b"\x89PNG"
            | b"GIF8"
            | b"RIFF"
            | b"OTTO"
            | b"\x00\x01\x00\x00"
            | b"true"
            | b"ttcf"
            | b"wOF2"
            | b"wOFF"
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
                    let payload = if let Some((_, shared)) = resolve_persistent_font_by_hash(&bytes)
                    {
                        if is_uncompressed_sfnt_magic(&bytes) {
                            Bytes::from_owner(crate::canvas2d::SharedFontBytes(shared))
                        } else {
                            Bytes::from(bytes)
                        }
                    } else {
                        if !is_likely_binary_media(&bytes) {
                            let mask = crate::scan_css_metadata_attr_mask(&bytes);
                            if mask != 0 {
                                self.styled_metadata_mask.fetch_or(mask, Ordering::Relaxed);
                            }
                        }
                        Bytes::from(bytes)
                    };
                    handler.bytes(url, payload);
                    self.cached_deliveries.store(true, Ordering::Release);
                }
                Ok(_) => handler.failed(url, "UI data resource exceeds 32 MiB".into()),
                Err(message) => handler.failed(url, message),
            }
            return;
        }
        let url = request.url.to_string();
        let cacheable = request.method == Method::GET && matches!(request.body, Body::Empty);
        let accepts_decoded_raster = handler.accepts_decoded_raster();
        let mut queue = self.queue.lock().unwrap();
        if cacheable {
            // 1. Pre-decoded raster image hit: zero PNG re-decode for HTML/CSS image handlers.
            // Handlers that require raw encoded bytes (e.g. inline `<svg><image href>`) must
            // bypass decoded RGBA cache and receive the original encoded payload.
            if accepts_decoded_raster {
                if let Some(decoded_img) = queue.decoded_image_cache.get(&url).cloned() {
                    if !request.signal.as_ref().is_some_and(|s| s.aborted()) {
                        let epoch = self.scene_epoch.load(Ordering::Acquire);
                        queue.ready_images.push(ReadyDecodedImage {
                            epoch,
                            url,
                            width: decoded_img.width,
                            height: decoded_img.height,
                            rgba: decoded_img.rgba,
                        });
                        self.async_ready_deliveries.store(true, Ordering::Release);
                    }
                    drop(queue);
                    drop(handler);
                    return;
                }
            }
            // 2. Persistent cross-scene font cache hit: survives `clear_cache()`!
            if let Some(cached_font) = queue.font_cache.get(&url).cloned() {
                drop(queue);
                if !request.signal.as_ref().is_some_and(|s| s.aborted()) {
                    handler.bytes(url, cached_font);
                    self.cached_deliveries.store(true, Ordering::Release);
                }
                return;
            }
            // 3. Transient raw resource cache hit (CSS / HTML / SVG / raw image bytes).
            if let Some(cached) = queue.cache.get(&url).cloned() {
                drop(queue);
                if !request.signal.as_ref().is_some_and(|s| s.aborted()) {
                    handler.bytes(url, cached);
                    self.cached_deliveries.store(true, Ordering::Release);
                }
                return;
            }
            // 4. Coalesce with an in-flight background raster decode for the same URL
            //    only when this handler accepts pre-decoded RGBA delivery.
            if accepts_decoded_raster {
                if let Some(async_inflight) = queue.async_decoding_by_url.get_mut(&url) {
                    async_inflight.waiters.push(Waiter { request, handler });
                    return;
                }
            }
            // 5. Coalesce with an in-flight host transport request for the same URL.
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

struct AsyncTicketGuard {
    resources: Weak<Resources>,
    epoch: u64,
    url: String,
    finished: bool,
}

impl AsyncTicketGuard {
    fn complete(mut self, result: Result<(u32, u32, Arc<Vec<u8>>), String>) {
        self.finished = true;
        if let Some(res) = self.resources.upgrade() {
            res.finish_async_raster(self.epoch, std::mem::take(&mut self.url), result);
            res.decrement_async_in_flight();
        }
    }
}

impl Drop for AsyncTicketGuard {
    fn drop(&mut self) {
        if !self.finished {
            if let Some(res) = self.resources.upgrade() {
                res.abort_dropped_async_ticket(self.epoch, std::mem::take(&mut self.url));
                res.decrement_async_in_flight();
            }
        }
    }
}

impl Resources {
    pub fn styled_metadata_mask(&self) -> u32 {
        self.styled_metadata_mask.load(Ordering::Relaxed)
    }

    pub fn take_cached_delivery(&self) -> bool {
        self.cached_deliveries.swap(false, Ordering::AcqRel)
    }

    #[inline]
    pub fn has_async_ready(&self) -> bool {
        self.async_ready_deliveries.load(Ordering::Acquire)
    }

    #[inline]
    pub fn take_async_ready(&self) -> bool {
        self.async_ready_deliveries.swap(false, Ordering::AcqRel)
    }

    #[inline]
    pub fn scene_epoch(&self) -> u64 {
        self.scene_epoch.load(Ordering::Acquire)
    }

    #[inline]
    pub fn in_flight_async_count(&self) -> usize {
        self.in_flight_async_count.load(Ordering::Acquire)
    }

    fn decrement_async_in_flight(&self) {
        let _guard = self
            .async_wait_lock
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        self.in_flight_async_count.fetch_sub(1, Ordering::AcqRel);
        self.async_condvar.notify_all();
    }

    pub fn wait_all_async(&self) {
        if self.in_flight_async_count.load(Ordering::Acquire) == 0 {
            return;
        }
        let mut guard = self
            .async_wait_lock
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        while self.in_flight_async_count.load(Ordering::Acquire) > 0 {
            guard = self
                .async_condvar
                .wait(guard)
                .unwrap_or_else(|e| e.into_inner());
        }
    }

    /// Cancels all in-flight background decodes without clearing persistent font caches.
    pub fn cancel_async_decodes(&self) {
        self.scene_epoch.fetch_add(1, Ordering::AcqRel);
        let mut queue = self.queue.lock().unwrap();
        queue.async_decoding_by_url.clear();
        queue.ready_images.clear();
        self.async_ready_deliveries.store(false, Ordering::Release);
    }

    /// Drops transient URL payloads and decoded scene images (returning freed byte count) while
    /// cancelling stale in-flight background image decodes and preserving validated `@font-face`
    /// caches across scene switches so common large fonts are never re-fetched or re-decompressed.
    pub fn clear_cache(&self) -> usize {
        self.scene_epoch.fetch_add(1, Ordering::AcqRel);
        let mut queue = self.queue.lock().unwrap();
        let freed = queue.cache_bytes.saturating_add(queue.decoded_image_bytes);
        queue.cache.clear();
        queue.cache.shrink_to_fit();
        queue.cache_order.clear();
        queue.cache_order.shrink_to_fit();
        queue.cache_bytes = 0;

        queue.decoded_image_cache.clear();
        queue.decoded_image_cache.shrink_to_fit();
        queue.decoded_image_order.clear();
        queue.decoded_image_order.shrink_to_fit();
        queue.decoded_image_bytes = 0;

        queue.async_decoding_by_url.clear();
        queue.ready_images.clear();
        self.async_ready_deliveries.store(false, Ordering::Release);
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

    fn finish_async_raster(
        &self,
        epoch: u64,
        url: String,
        result: Result<(u32, u32, Arc<Vec<u8>>), String>,
    ) {
        if self.scene_epoch() != epoch {
            return;
        }
        let in_flight = {
            let mut queue = self.queue.lock().unwrap();
            if self.scene_epoch() != epoch {
                return;
            }
            let Some(entry) = queue.async_decoding_by_url.remove(&url) else {
                return;
            };
            if entry.epoch != epoch {
                return;
            }
            entry
        };

        match result {
            Ok((width, height, rgba)) => {
                let any_live_waiter = in_flight.waiters.iter().any(|w| {
                    !w.request
                        .signal
                        .as_ref()
                        .is_some_and(|signal| signal.aborted())
                });
                // Drop ImageHandler waiters without invoking `handler.bytes(...)` so Blitz never
                // runs a second PNG decode on the main thread.
                drop(in_flight.waiters);

                let mut queue = self.queue.lock().unwrap();
                if self.scene_epoch() != epoch {
                    return;
                }
                if in_flight.cacheable {
                    queue.insert_decoded_image_cache(
                        url.clone(),
                        DecodedRasterImage {
                            width,
                            height,
                            rgba: rgba.clone(),
                        },
                    );
                }
                if any_live_waiter {
                    queue.ready_images.push(ReadyDecodedImage {
                        epoch,
                        url,
                        width,
                        height,
                        rgba,
                    });
                    self.async_ready_deliveries.store(true, Ordering::Release);
                }
            }
            Err(message) => {
                if self.scene_epoch() != epoch {
                    return;
                }
                let mut delivered = false;
                for waiter in in_flight.waiters {
                    if waiter
                        .request
                        .signal
                        .as_ref()
                        .is_some_and(|signal| signal.aborted())
                    {
                        continue;
                    }
                    waiter.handler.failed(url.clone(), message.clone());
                    delivered = true;
                }
                if delivered {
                    self.async_ready_deliveries.store(true, Ordering::Release);
                }
            }
        }
    }

    fn abort_dropped_async_ticket(&self, epoch: u64, url: String) {
        if self.scene_epoch() != epoch {
            return;
        }
        let mut queue = self.queue.lock().unwrap();
        if queue
            .async_decoding_by_url
            .get(&url)
            .is_some_and(|entry| entry.epoch == epoch)
        {
            queue.async_decoding_by_url.remove(&url);
        }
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
                // Intern and deduplicate both uncompressed TTF/OTF/TTC and compressed WOFF/WOFF2
                // font payloads by 128-bit content hash across scene switches, sharing a single
                // process-wide `Arc<Vec<u8>>` and skipping redundant WOFF2 decompression and
                // Canvas2D font registration.
                let is_uncompressed_font = is_uncompressed_sfnt_magic(&bytes);
                let resolved_font = resolve_persistent_font_by_hash(&bytes);
                let is_validated_font = resolved_font.is_some();
                let payload = if let Some((_, shared)) = resolved_font {
                    if is_uncompressed_font {
                        Bytes::from_owner(crate::canvas2d::SharedFontBytes(shared))
                    } else {
                        // Preserve WOFF/WOFF2 framing for Stylo `@font-face` `format('woff2')`
                        // handlers while storing in the persistent cross-scene `font_cache`.
                        Bytes::from(bytes)
                    }
                } else {
                    if !is_likely_binary_media(&bytes) {
                        let mask = crate::scan_css_metadata_attr_mask(&bytes);
                        if mask != 0 {
                            self.styled_metadata_mask.fetch_or(mask, Ordering::Relaxed);
                        }
                    }
                    Bytes::from(bytes)
                };
                if pending.cacheable {
                    let mut queue = self.queue.lock().unwrap();
                    if is_validated_font {
                        queue.insert_font_cache(url.clone(), payload.clone());
                    } else {
                        queue.insert_cache(url.clone(), payload.clone());
                    }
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

impl crate::UiDocument {
    /// Returns `true` iff every waiter on pending request `id` can be satisfied by
    /// out-of-band pre-decoded RGBA delivery (`ImageHandler`). Requests that include
    /// any raw-byte consumer (such as inline `<svg><image href>`) return `false` so
    /// callers deliver the original encoded bytes via `resource_response`.
    pub fn pending_accepts_async_raster(&self, id: u32) -> bool {
        let queue = self.resources.queue.lock().unwrap();
        queue.pending.get(&id).is_some_and(|pending| {
            !pending.waiters.is_empty()
                && pending
                    .waiters
                    .iter()
                    .all(|w| w.handler.accepts_decoded_raster())
        })
    }

    /// Claims pending resource request `id` for off-thread raster image decoding and scaling.
    /// Returns `(resolved_url, is_cancelled_check, completion_sink)` using pure `std` types.
    #[allow(clippy::type_complexity)]
    pub fn begin_async_raster_response(
        &mut self,
        id: u32,
    ) -> Result<
        (
            String,
            Arc<dyn Fn() -> bool + Send + Sync>,
            Box<dyn FnOnce(Result<(u32, u32, Arc<Vec<u8>>), String>) + Send>,
        ),
        String,
    > {
        let epoch = self.resources.scene_epoch();
        let url = {
            let mut queue = self.resources.queue.lock().unwrap();
            let pending = queue
                .pending
                .remove(&id)
                .ok_or_else(|| "ui-stale-resource: request is no longer pending".to_string())?;
            if queue.in_flight_by_url.get(&pending.url) == Some(&id) {
                queue.in_flight_by_url.remove(&pending.url);
            }
            let url = pending.url.clone();
            if let Some(existing) = queue.async_decoding_by_url.get_mut(&url) {
                if existing.epoch == epoch {
                    existing.waiters.extend(pending.waiters);
                } else {
                    *existing = AsyncInFlight {
                        epoch,
                        cacheable: pending.cacheable,
                        waiters: pending.waiters,
                    };
                }
            } else {
                queue.async_decoding_by_url.insert(
                    url.clone(),
                    AsyncInFlight {
                        epoch,
                        cacheable: pending.cacheable,
                        waiters: pending.waiters,
                    },
                );
            }
            self.resources
                .in_flight_async_count
                .fetch_add(1, Ordering::AcqRel);
            url
        };

        let weak_cancel = Arc::downgrade(&self.resources);
        let is_cancelled: Arc<dyn Fn() -> bool + Send + Sync> = Arc::new(move || {
            match weak_cancel.upgrade() {
                Some(res) => res.scene_epoch() != epoch,
                None => true,
            }
        });

        let ticket_guard = AsyncTicketGuard {
            resources: Arc::downgrade(&self.resources),
            epoch,
            url: url.clone(),
            finished: false,
        };
        let complete_fn = Box::new(move |res: Result<(u32, u32, Arc<Vec<u8>>), String>| {
            ticket_guard.complete(res);
        });

        Ok((url, is_cancelled, complete_fn))
    }

    /// Non-blocking drain of completed background raster decodes and failure events directly
    /// into `BaseDocument` (`RasterImageData`) with zero PNG re-encoding or second decoding.
    pub fn poll_async_resources(&mut self) -> bool {
        let mut applied_any = false;
        for _ in 0..4 {
            let has_async = self.resources.take_async_ready();
            let has_cached = self.resources.take_cached_delivery();
            if !has_async && !has_cached {
                break;
            }
            let current_epoch = self.resources.scene_epoch();
            let ready_batch = {
                let mut queue = self.resources.queue.lock().unwrap();
                std::mem::take(&mut queue.ready_images)
            };
            let mut applied_this_pass = has_cached;
            for item in ready_batch {
                if item.epoch != current_epoch {
                    continue;
                }
                self.document
                    .load_resource(blitz_dom::net::ResourceLoadResponse {
                        request_id: 0,
                        node_id: None,
                        resolved_url: Some(item.url),
                        result: Ok(blitz_dom::net::Resource::Image(
                            blitz_dom::util::ImageType::Image,
                            item.width,
                            item.height,
                            item.rgba,
                        )),
                    });
                applied_this_pass = true;
            }
            let err_before = self.document.has_pending_critical_resources();
            self.document.handle_messages();
            if applied_this_pass || has_async || err_before != self.document.has_pending_critical_resources() {
                #[cfg(feature = "gpu-wgpu")]
                {
                    self.subtree_cache.clear();
                    self.last_vello_fingerprint = None;
                }
                self.mark_dirty();
                applied_any = true;
            }
        }
        applied_any
    }

    /// Returns a lock-free wait closure that blocks until all in-flight background decodes for
    /// this document have finished (used by synchronous CPU readback without holding `UiEntry`).
    pub fn async_wait_handle(&self) -> Arc<dyn Fn() + Send + Sync> {
        let resources = self.resources.clone();
        Arc::new(move || resources.wait_all_async())
    }

    /// Waits for all in-flight background decodes to complete and applies them to the document.
    pub fn flush_async_resources(&mut self) {
        self.resources.wait_all_async();
        let _ = self.poll_async_resources();
    }

    /// Cancels any in-flight background decodes (e.g. on document disposal or scene switch).
    pub fn cancel_async_resources(&mut self) {
        self.resources.cancel_async_decodes();
    }

    pub fn in_flight_async_resource_count(&self) -> usize {
        self.resources.in_flight_async_count()
    }

    pub fn has_pending_async_deliveries(&self) -> bool {
        self.resources.has_async_ready()
    }

    /// Decompresses (if WOFF/WOFF2) and interns bootstrap font bytes once by content hash across
    /// all documents/scenes, returning a shared `Arc<Vec<u8>>` ready for `Canvas2D` and Blitz.
    pub fn prepare_bootstrap_font(font_bytes: &[u8]) -> Option<Arc<Vec<u8>>> {
        if font_bytes.is_empty() {
            return None;
        }
        resolve_persistent_font_by_hash(font_bytes).map(|(_, arc)| arc)
    }

    /// Marks bootstrap font bytes as already registered in this document under `family_name`
    /// so subsequent `add_font_dedup` calls with identical content hash become O(1) no-ops.
    pub fn record_bootstrap_font(&self, font_bytes: &[u8], family_name: Option<&str>) {
        if font_bytes.is_empty() {
            return;
        }
        let key = FontContentKey::of(font_bytes);
        let fam = family_name.map(str::to_owned);
        let mut queue = self.resources.queue.lock().unwrap();
        queue.registered_doc_fonts.insert((key, fam));
    }

    /// O(1) content-hash deduplicated `add_font` that skips redundant WOFF/WOFF2 decompression,
    /// `Canvas2D` registration, and `FontContext` re-parsing across scene switches.
    pub fn add_font_dedup(
        &mut self,
        font_bytes: &[u8],
        family_name: Option<String>,
    ) -> Result<(), String> {
        if font_bytes.is_empty() {
            return Ok(());
        }
        let raw_key = FontContentKey::of(font_bytes);
        {
            let queue = self.resources.queue.lock().unwrap();
            if queue
                .registered_doc_fonts
                .contains(&(raw_key, family_name.clone()))
            {
                FONT_HASH_DEDUP_HITS.fetch_add(1, Ordering::Relaxed);
                return Ok(());
            }
        }

        let Some((_, shared)) = resolve_persistent_font_by_hash(font_bytes) else {
            return self.add_font(font_bytes.to_vec(), family_name);
        };
        let decoded_key = FontContentKey::of(&shared);
        {
            let queue = self.resources.queue.lock().unwrap();
            if queue
                .registered_doc_fonts
                .contains(&(decoded_key, family_name.clone()))
            {
                FONT_HASH_DEDUP_HITS.fetch_add(1, Ordering::Relaxed);
                return Ok(());
            }
        }

        let _ = self.document.take_resource_errors();
        self.document
            .load_resource(blitz_dom::net::ResourceLoadResponse {
                request_id: 0,
                node_id: None,
                resolved_url: None,
                result: Ok(blitz_dom::net::Resource::Font(
                    blitz_traits::net::Bytes::from_owner(crate::canvas2d::SharedFontBytes(shared)),
                    blitz_dom::net::FontFaceOverrides {
                        family_name: family_name.clone(),
                        ..Default::default()
                    },
                )),
            });
        if let Some((_, msg)) = self.document.take_resource_errors().into_iter().next() {
            return Err(format!("ui-invalid-font: {msg}"));
        }
        {
            let mut queue = self.resources.queue.lock().unwrap();
            queue
                .registered_doc_fonts
                .insert((raw_key, family_name.clone()));
            queue
                .registered_doc_fonts
                .insert((decoded_key, family_name));
        }
        #[cfg(feature = "gpu-wgpu")]
        self.subtree_cache.clear();
        self.mark_dirty();
        Ok(())
    }

    /// Process-wide `(font_decode_executions, font_hash_dedup_hits)` counters for verification.
    pub fn font_dedup_stats() -> (u64, u64) {
        (
            FONT_DECODE_EXECUTIONS.load(Ordering::Relaxed),
            FONT_HASH_DEDUP_HITS.load(Ordering::Relaxed),
        )
    }

    /// Content-keyed `(font_decode_executions, font_hash_dedup_hits)` isolated from parallel tests.
    pub fn font_dedup_stats_for_bytes(raw_bytes: &[u8]) -> (u64, u64) {
        let key = FontContentKey::of(raw_bytes);
        FONT_STATS_BY_KEY
            .get_or_init(|| Mutex::new(HashMap::new()))
            .lock()
            .ok()
            .and_then(|map| map.get(&key).copied())
            .unwrap_or((0, 0))
    }
}

#[cfg(test)]
mod tests {
    use crate::UiDocument;
    use std::sync::Arc;

    fn test_doc(html: &str) -> UiDocument {
        UiDocument::with_resources(
            html,
            160,
            120,
            1.0,
            vec![],
            None,
            Some("https://ui.test/scene/".into()),
        )
        .unwrap()
    }

    #[test]
    fn persistent_font_cache_survives_clear_transient_caches_and_deduplicates_by_content_hash() {
        let mut ttf = include_bytes!(
            "../../../third_party/blitz/packages/blitz-dom/tests/fonts/dejavu-sans-ascii.ttf"
        )
        .to_vec();
        // Append a unique benign trailing byte so this test measures deterministic cold->warm delta
        // independent of parallel tests sharing the process-wide font cache.
        ttf.extend_from_slice(b"W3_FONT_DEDUP_TAG_01");

        let mut doc = test_doc(
            "<div id='s1'></div><div id='s2'></div>\
             <style>@font-face{font-family:SceneFontA;src:url(fonts/common.ttf)}</style>\
             <link rel='stylesheet' href='scene1.css'>",
        );
        let reqs = doc.resource_requests();
        assert_eq!(reqs.len(), 2);

        let (before_decodes, before_hits) = UiDocument::font_dedup_stats_for_bytes(&ttf);
        for id in reqs {
            let url = doc.resource_url(id).unwrap();
            if url.ends_with(".ttf") {
                doc.resource_response(id, ttf.clone()).unwrap();
            } else {
                doc.resource_response(id, b"#s1 { width: 40px; height: 20px }".to_vec())
                    .unwrap();
            }
        }
        assert!(doc.resource_errors().is_empty());
        let (after_first_decodes, _) = UiDocument::font_dedup_stats_for_bytes(&ttf);
        assert_eq!(
            after_first_decodes - before_decodes,
            1,
            "unique font payload must be decoded/interned once"
        );

        // Simulate scene switch (`clear_transient_caches`): transient CSS is freed, persistent font survives!
        let freed = doc.clear_transient_caches();
        assert!(freed > 0, "transient scene CSS bytes must be freed");

        // Re-mounting `@font-face` for the same font URL in Scene 2 must emit ZERO host requests!
        let s2 = doc.query(doc.root(), "#s2").unwrap()[0];
        let shadow2 = doc.attach_shadow(s2).unwrap();
        let style2 = doc.create_element("style").unwrap();
        doc.set_text_content(
            style2,
            "@font-face{font-family:SceneFontB;src:url(fonts/common.ttf)} span{font:18px SceneFontB}",
        )
        .unwrap();
        doc.insert(shadow2, style2, 0).unwrap();
        assert!(
            doc.resource_requests().is_empty(),
            "persistent font URL cache must survive clear_transient_caches across scene switches"
        );

        // Loading the exact same font bytes from a DIFFERENT scene URL + repeated `add_font_dedup`
        // must hit O(1) content-hash deduplication with zero additional decodes!
        let style3 = doc.create_element("style").unwrap();
        doc.set_text_content(
            style3,
            "@font-face{font-family:SceneFontC;src:url(fonts/scene3_copy.ttf)}",
        )
        .unwrap();
        let s1 = s1_id(&mut doc);
        doc.insert(s1, style3, 0).unwrap();
        let copy_reqs = doc.resource_requests();
        assert_eq!(copy_reqs.len(), 1);
        doc.resource_response(copy_reqs[0], ttf.clone()).unwrap();

        doc.add_font_dedup(&ttf, Some("ExplicitHUD".into()))
            .unwrap();
        let layout_v_before = doc.layout_version();
        doc.add_font_dedup(&ttf, Some("ExplicitHUD".into()))
            .unwrap();
        assert_eq!(
            doc.layout_version(),
            layout_v_before,
            "duplicate add_font_dedup must be an O(1) no-op without invalidating layout"
        );

        let (final_decodes, final_hits) = UiDocument::font_dedup_stats_for_bytes(&ttf);
        assert_eq!(
            final_decodes - before_decodes,
            1,
            "identical font bytes across multiple URLs and add_font_dedup must never re-decode"
        );
        assert!(
            final_hits >= before_hits + 2,
            "content-hash dedup counter must record O(1) hits"
        );
    }

    fn s1_id(doc: &mut UiDocument) -> u64 {
        doc.query(doc.root(), "#s1").unwrap()[0]
    }

    #[test]
    fn async_raster_ticket_cancels_cleanly_on_scene_switch_and_injects_direct_rgba() {
        let mut doc = test_doc(
            "<style>body{margin:0}img{display:block;width:20px;height:20px}</style><img src='hero.png'>",
        );
        let req = doc.resource_requests()[0];
        let (_url, is_cancelled, complete) = doc.begin_async_raster_response(req).unwrap();
        assert!(!is_cancelled());
        assert_eq!(doc.in_flight_async_resource_count(), 1);

        // Scene switch while async decode is in flight must cancel the ticket and reject stale pixels.
        let _ = doc.clear_transient_caches();
        assert!(is_cancelled(), "clear_transient_caches must cancel in-flight tickets");
        complete(Ok((1, 1, Arc::new(vec![0, 255, 0, 255]))));
        assert_eq!(doc.in_flight_async_resource_count(), 0);
        assert!(!doc.poll_async_resources(), "cancelled ticket must not inject stale scene pixels");

        // Fresh scene request delivers decoded RGBA8 pixels directly with zero PNG encoding/decoding.
        let img2 = doc.create_element("img").unwrap();
        doc.set_attribute(img2, "src", Some("scene2_hero.png".into()))
            .unwrap();
        let body = doc.query(doc.root(), "body").unwrap()[0];
        doc.insert(body, img2, 0).unwrap();
        let req2 = doc.resource_requests()[0];
        let (_url2, is_cancelled2, complete2) = doc.begin_async_raster_response(req2).unwrap();
        assert!(!is_cancelled2());
        complete2(Ok((1, 1, Arc::new(vec![20, 140, 240, 255]))));
        assert!(doc.has_pending_async_deliveries());
        assert!(doc.poll_async_resources());
        let pixels = doc.paint().unwrap();
        let scene1_px = (10 * 160 + 10) * 4;
        let scene2_px = (30 * 160 + 10) * 4;
        assert_eq!(&pixels[scene1_px..scene1_px + 4], &[0, 0, 0, 0], "cancelled scene-1 image must stay unpainted");
        assert_eq!(&pixels[scene2_px..scene2_px + 4], &[20, 140, 240, 255], "scene-2 direct RGBA image must paint");
    }

    #[test]
    fn inline_svg_external_image_bypasses_async_decoded_raster_cache_and_paints() {
        // 1x1 solid red PNG
        let red_png: Vec<u8> = vec![
            0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48,
            0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00,
            0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x44, 0x41, 0x54, 0x78,
            0x9c, 0x63, 0xf8, 0xcf, 0xc0, 0xf0, 0x1f, 0x00, 0x05, 0x00, 0x01, 0xff, 0x89, 0x99,
            0x3d, 0x1d, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
        ];
        // Warm the same URL first through HTML `<img>` + `begin_async_raster_response`,
        // populating `decoded_image_cache`.
        let mut doc = test_doc(
            "<style>body{margin:0;background:#000}img{display:block;width:20px;height:20px}svg{display:block;width:40px;height:40px}</style><img src='sheet.png'><div id='host'></div>",
        );
        let img_req = doc.resource_requests()[0];
        assert!(
            doc.pending_accepts_async_raster(img_req),
            "HTML <img> request must accept pre-decoded async raster delivery"
        );
        let (_url, _cancel, complete) = doc.begin_async_raster_response(img_req).unwrap();
        complete(Ok((1, 1, Arc::new(vec![255, 0, 0, 255]))));
        assert!(doc.poll_async_resources());

        // Now mount an inline `<svg>` referencing the exact same URL via `<image href>`.
        // `SvgExternalImageHandler` requires raw encoded bytes and must bypass `decoded_image_cache`.
        let host = doc.query(doc.root(), "#host").unwrap()[0];
        doc.set_inner_html(
            host,
            r#"<svg viewBox="0 0 40 40"><svg width="40" height="40" overflow="hidden" viewBox="0 0 40 40"><image href="sheet.png" width="40" height="40"/></svg></svg>"#,
        )
        .unwrap();
        doc.resolve();
        let svg_reqs = doc.resource_requests();
        assert_eq!(
            svg_reqs.len(),
            1,
            "inline <svg><image href> must enqueue raw-byte fetch even when decoded_image_cache holds the URL"
        );
        assert!(
            !doc.pending_accepts_async_raster(svg_reqs[0]),
            "inline <svg><image href> must NOT be claimed by async pre-decoded raster delivery"
        );
        doc.resource_response(svg_reqs[0], red_png).unwrap();
        let pixels = doc.paint().unwrap();
        // Sample inside the `<svg>` below the 20px-tall `<img>` (y=40, x=20 on 160px wide doc).
        let px = &pixels[(40 * 160 + 20) * 4..(40 * 160 + 20) * 4 + 4];
        assert!(
            px[0] > 200 && px[1] < 30 && px[2] < 30,
            "inline <svg><image href> must paint red pixels, got rgba={px:?}"
        );
    }
}
