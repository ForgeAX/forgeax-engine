#![cfg(not(target_arch = "wasm32"))]
//! `forgeax-rhi-tape-recorder` — Pure Rust zero-overhead idle / full-fidelity armed `.rhitape` v7
//! frame capture engine backed by `wgpu::Device::set_trace`.
//!
//! State machine:
//! - `Idle`: `make_binary` returns empty `Data::Binary(kind, Vec::new())` (`0` binary payload copies!);
//!   only `DataKind::Wgsl` retains WGSL strings and `ResourceTable` tracks live descriptors + last AS builds.
//! - `Armed`: set via `RhiTapeRecorderController::arm(options)`; transitions to `Recording` at the next
//!   top-level `on_frame_begin(&device, &queue)` after snapshotting live pre-capture GPU buffers & textures
//!   under an `in_internal_snapshot` re-entrancy guard.
//! - `Recording`: translates all `wgpu-core` `Action` & `Command` items into `.rhitape` v7 `RhiCallEvent`s,
//!   defers and deduplicates `Drop*`/`Destroy*` until after `Submit` so `validateTape` never sees premature
//!   retirements, and finalizes a self-contained `.rhitape` v7 binary on the target `on_frame_end()`.

pub mod canonical_json;
pub mod resource_table;
pub mod sha256;
pub mod snapshot;
pub mod texel_layout;
pub mod translate;
pub mod v7_codec;

use std::collections::{HashMap, HashSet};
use std::fs;
use std::num::NonZeroUsize;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::sync::Arc;

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use wgpu::wgc;
use wgpu::wgc::command::{
    BasePass, Command, ComputeCommand, DrawCommandFamily, PointerReferences, RenderCommand,
    ResolvedPassChannel,
};
use wgpu::wgc::device::trace::{Action, Data, DataKind, Trace};
use wgpu::wgt;

use crate::resource_table::{
    BufferMeta, EntryId, ResourceNamespace, ResourceTable, SnapshotSeed, StoredAsBuild,
    StoredRenderBundle, SurfaceConfigInfo, TextureMeta,
};
use crate::snapshot::capture_pre_frame_snapshots;
use crate::translate::*;
use crate::v7_codec::{encode_v7_tape, BlobPool, TapeCompressionMode};

const STATE_IDLE: u8 = 0;
const STATE_ARMED: u8 = 1;
const STATE_RECORDING: u8 = 2;

pub const DEFAULT_MAX_RESOURCE_BYTES: u64 = 64 * 1024 * 1024;
pub const DEFAULT_BYTE_BUDGET: u64 = 256 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RhiCaptureOptions {
    #[serde(default = "default_frames")]
    pub frames: u32,
    #[serde(default = "default_max_resource_bytes")]
    pub max_resource_bytes: u64,
    #[serde(default = "default_byte_budget")]
    pub byte_budget: u64,
    #[serde(default)]
    pub compression: TapeCompressionMode,
    #[serde(default)]
    pub output_path: Option<String>,
}

fn default_frames() -> u32 {
    1
}
fn default_max_resource_bytes() -> u64 {
    DEFAULT_MAX_RESOURCE_BYTES
}
fn default_byte_budget() -> u64 {
    DEFAULT_BYTE_BUDGET
}

impl Default for RhiCaptureOptions {
    fn default() -> Self {
        Self {
            frames: 1,
            max_resource_bytes: DEFAULT_MAX_RESOURCE_BYTES,
            byte_budget: DEFAULT_BYTE_BUDGET,
            compression: TapeCompressionMode::Auto,
            output_path: None,
        }
    }
}

#[inline]
fn ptr_raw<T: wgc::id::Marker>(id: wgc::id::PointerId<T>) -> NonZeroUsize {
    let wgc::id::PointerId::PointerId(raw, _) = id;
    raw
}

struct ActiveCapture {
    capture_id: u64,
    options: RhiCaptureOptions,
    captured_frames: u32,
    snapshots: HashMap<EntryId, SnapshotSeed>,
    blob_pool: BlobPool,
    events: Vec<RecordedEventItem>,
    /// Pre-capture (`!created_during_capture`) `EntryId`s referenced by non-destroy events.
    referenced_pre_capture: HashSet<EntryId>,
    /// `EntryId`s whose `Drop*` or `Destroy*` arrived before `Submit` and await post-submit emission.
    pending_destroys: Vec<EntryId>,
    kept_blob_hashes: HashSet<String>,
}

enum RecordedEventItem {
    Regular(Value),
    /// Emitted for a pre-capture resource only if that resource was also referenced by non-destroy work.
    Destroy {
        entry_id: EntryId,
        created_during_capture: bool,
        event: Value,
    },
}

impl ActiveCapture {
    fn new(capture_id: u64, options: RhiCaptureOptions) -> Self {
        Self {
            capture_id,
            options,
            captured_frames: 0,
            snapshots: HashMap::new(),
            blob_pool: BlobPool::new(),
            events: Vec::new(),
            referenced_pre_capture: HashSet::new(),
            pending_destroys: Vec::new(),
            kept_blob_hashes: HashSet::new(),
        }
    }

    fn note_use(&mut self, table: &ResourceTable, entry_id: EntryId) {
        if let Some(entry) = table.entries.get(&entry_id) {
            if !entry.created_during_capture {
                self.referenced_pre_capture.insert(entry_id);
            }
        }
    }

    fn push_event(&mut self, ev: Value) {
        self.events.push(RecordedEventItem::Regular(ev));
    }
}

struct RecorderInner {
    next_capture_id: u64,
    device_features: wgt::Features,
    canvas_format: wgt::TextureFormat,
    table: ResourceTable,
    armed: Option<(u64, RhiCaptureOptions)>,
    recording: Option<ActiveCapture>,
    completed: HashMap<u64, Result<Vec<u8>, String>>,
}

struct RecorderShared {
    state_tag: AtomicU8,
    in_internal_snapshot: AtomicBool,
    inner: Mutex<RecorderInner>,
}

struct SnapshotGuard<'a> {
    flag: &'a AtomicBool,
}

impl<'a> SnapshotGuard<'a> {
    fn enter(flag: &'a AtomicBool) -> Self {
        flag.store(true, Ordering::SeqCst);
        Self { flag }
    }
}

impl Drop for SnapshotGuard<'_> {
    fn drop(&mut self) {
        self.flag.store(false, Ordering::SeqCst);
    }
}

struct RhiTapeTraceSink {
    shared: Arc<RecorderShared>,
}

#[derive(Clone)]
pub struct RhiTapeRecorderController {
    shared: Arc<RecorderShared>,
}

impl RhiTapeRecorderController {
    /// Installs a new `.rhitape` v7 trace sink on `device` in `Idle` mode.
    pub fn install(device: &wgpu::Device, default_canvas_format: wgt::TextureFormat) -> Self {
        let shared = Arc::new(RecorderShared {
            state_tag: AtomicU8::new(STATE_IDLE),
            in_internal_snapshot: AtomicBool::new(false),
            inner: Mutex::new(RecorderInner {
                next_capture_id: 0,
                device_features: device.features(),
                canvas_format: default_canvas_format,
                table: ResourceTable::new(),
                armed: None,
                recording: None,
                completed: HashMap::new(),
            }),
        });
        let sink = Box::new(RhiTapeTraceSink {
            shared: Arc::clone(&shared),
        });
        let _ = device.set_trace(Some(sink));
        Self { shared }
    }

    /// Re-attaches this controller's trace sink onto a freshly recovered `wgpu::Device`,
    /// resetting previous device resources cleanly.
    pub fn reinstall_after_recovery(
        &self,
        device: &wgpu::Device,
        default_canvas_format: wgt::TextureFormat,
    ) {
        {
            let mut guard = self.shared.inner.lock();
            if let Some((cid, _)) = guard.armed.take() {
                guard.completed.insert(
                    cid,
                    Err("device recovered while RHI capture was armed".to_owned()),
                );
            }
            if let Some(active) = guard.recording.take() {
                guard.completed.insert(
                    active.capture_id,
                    Err("device recovered during active RHI capture".to_owned()),
                );
            }
            guard.device_features = device.features();
            guard.canvas_format = default_canvas_format;
            guard.table = ResourceTable::new();
            self.shared.state_tag.store(STATE_IDLE, Ordering::Release);
        }
        let sink = Box::new(RhiTapeTraceSink {
            shared: Arc::clone(&self.shared),
        });
        let _ = device.set_trace(Some(sink));
    }

    #[inline]
    pub fn is_idle(&self) -> bool {
        self.shared.state_tag.load(Ordering::Acquire) == STATE_IDLE
    }

    /// Arms a frame capture starting on the next top-level `on_frame_begin`.
    pub fn arm(&self, mut options: RhiCaptureOptions) -> Result<u64, String> {
        if options.frames == 0 {
            options.frames = 1;
        }
        let mut guard = self.shared.inner.lock();
        if guard.armed.is_some() || guard.recording.is_some() {
            return Err("an RHI frame capture is already armed or recording".to_owned());
        }
        guard.next_capture_id += 1;
        let capture_id = guard.next_capture_id;
        guard.armed = Some((capture_id, options));
        self.shared.state_tag.store(STATE_ARMED, Ordering::Release);
        Ok(capture_id)
    }

    pub fn arm_from_json(&self, options_json: &str) -> Result<u64, String> {
        let trimmed = options_json.trim();
        let opts = if trimmed.is_empty() || trimmed == "{}" {
            RhiCaptureOptions::default()
        } else {
            serde_json::from_str::<RhiCaptureOptions>(trimmed)
                .map_err(|e| format!("invalid RHI capture options JSON: {e}"))?
        };
        self.arm(opts)
    }

    /// Non-blocking poll for a completed capture:
    /// - `None` if `capture_id` is still `Armed` or `Recording`
    /// - `Some(Ok(bytes))` once finalized (removes the stored buffer from memory)
    /// - `Some(Err(reason))` if `capture_id` is unknown or failed
    pub fn take_capture(&self, capture_id: u64) -> Option<Result<Vec<u8>, String>> {
        let mut guard = self.shared.inner.lock();
        if let Some(res) = guard.completed.remove(&capture_id) {
            return Some(res);
        }
        if guard.armed.as_ref().map(|(id, _)| *id) == Some(capture_id)
            || guard.recording.as_ref().map(|c| c.capture_id) == Some(capture_id)
        {
            return None;
        }
        Some(Err(format!(
            "unknown or already consumed RHI capture id {capture_id}"
        )))
    }

    /// Top-level frame entry hook. Fast single-atomic check in `Idle` (`0` locks, `0` allocations).
    pub fn on_frame_begin(&self, device: &wgpu::Device, queue: &wgpu::Queue) {
        if self.shared.state_tag.load(Ordering::Acquire) != STATE_ARMED {
            return;
        }
        let armed = {
            let mut guard = self.shared.inner.lock();
            guard.armed.take()
        };
        let Some((capture_id, options)) = armed else {
            return;
        };

        let mut active = ActiveCapture::new(capture_id, options.clone());
        {
            let _snap_guard = SnapshotGuard::enter(&self.shared.in_internal_snapshot);
            // Snapshot live buffers and textures while `in_internal_snapshot == true` so all
            // internal staging allocations, copies, blits, and submissions bypass `RhiTapeTraceSink`.
            // Note: we must NOT hold `self.shared.inner` while calling `wgpu::Device` methods because
            // `wgpu-core` acquires `device.trace.lock()` and calls `Trace::add`, which returns immediately
            // on `in_internal_snapshot == true` without touching `self.shared.inner`.
            let table_snapshot_result = {
                // Clone lightweight metadata view or run snapshot with temporary table borrow?
                // Since `in_internal_snapshot == true`, `RhiTapeTraceSink` will NOT lock `inner`!
                // Still, running on the render thread means no concurrent mutator touches `device`;
                // locking `inner` briefly after or around non-reentrant table access is completely safe
                // because `RhiTapeTraceSink` checks `in_internal_snapshot` BEFORE `inner.lock()`!
                let guard = self.shared.inner.lock();
                capture_pre_frame_snapshots(
                    device,
                    queue,
                    &guard.table,
                    options.max_resource_bytes,
                    options.byte_budget,
                    &mut active.blob_pool,
                )
            };
            active.snapshots = table_snapshot_result;
        }

        let mut guard = self.shared.inner.lock();
        guard.recording = Some(active);
        self.shared
            .state_tag
            .store(STATE_RECORDING, Ordering::Release);
    }

    /// Top-level frame exit hook. Fast single-atomic check when not `Recording`.
    pub fn on_frame_end(&self) {
        if self.shared.state_tag.load(Ordering::Acquire) != STATE_RECORDING {
            return;
        }
        let mut guard = self.shared.inner.lock();
        let should_finalize = if let Some(active) = guard.recording.as_mut() {
            let frame_idx = active.captured_frames;
            active.push_event(json!({
                "kind": "frameMark",
                "frameIdx": frame_idx,
            }));
            active.captured_frames += 1;
            active.captured_frames >= active.options.frames
        } else {
            false
        };

        if !should_finalize {
            return;
        }

        let Some(mut active) = guard.recording.take() else {
            self.shared.state_tag.store(STATE_IDLE, Ordering::Release);
            return;
        };
        self.shared.state_tag.store(STATE_IDLE, Ordering::Release);

        flush_pending_destroys(&mut guard.table, &mut active);

        let result = finalize_active_capture(&guard, &mut active);
        guard.table.finish_capture_cleanup();
        guard.completed.insert(active.capture_id, result);
    }
}

fn atomic_write_file(path_str: &str, bytes: &[u8]) -> Result<(), String> {
    let target = Path::new(path_str);
    if let Some(parent) = target.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|e| {
                format!(
                    "failed to create capture parent dir {}: {e}",
                    parent.display()
                )
            })?;
        }
    }
    let pid = std::process::id();
    let tmp_name = format!(
        ".{}.tmp-{pid}",
        target
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("capture.rhitape")
    );
    let tmp_path = target.with_file_name(tmp_name);
    fs::write(&tmp_path, bytes).map_err(|e| {
        format!(
            "failed to write temporary capture {}: {e}",
            tmp_path.display()
        )
    })?;
    fs::rename(&tmp_path, target).map_err(|e| {
        let _ = fs::remove_file(&tmp_path);
        format!(
            "failed to atomically rename {} -> {}: {e}",
            tmp_path.display(),
            target.display()
        )
    })
}

fn strip_blas_input_buffer_usage(ev: &mut Value) {
    if ev.get("kind").and_then(|v| v.as_str()) != Some("createBuffer") {
        return;
    }
    let Some(desc) = ev.get_mut("desc").and_then(|v| v.as_object_mut()) else {
        return;
    };
    let Some(usage_u64) = desc.get("usage").and_then(|v| v.as_u64()) else {
        return;
    };
    let mut stripped = (usage_u64 as u32) & !0x0400;
    if stripped == 0 {
        stripped = 0x000c;
    }
    desc.insert("usage".to_owned(), json!(stripped));
}

fn finalize_active_capture(
    inner: &RecorderInner,
    active: &mut ActiveCapture,
) -> Result<Vec<u8>, String> {
    let mut bootstrap = inner.table.build_topological_bootstrap(
        &active.referenced_pre_capture,
        &active.snapshots,
        &mut active.kept_blob_hashes,
    );

    let mut final_events = Vec::with_capacity(active.events.len());
    for item in active.events.drain(..) {
        match item {
            RecordedEventItem::Regular(ev) => final_events.push(ev),
            RecordedEventItem::Destroy {
                entry_id,
                created_during_capture,
                event,
            } => {
                // Keep `destroy*` iff created during capture OR actually used during capture (and thus in `bootstrap`).
                if created_during_capture || active.referenced_pre_capture.contains(&entry_id) {
                    final_events.push(event);
                }
            }
        }
    }

    let uses_accel = bootstrap
        .iter()
        .any(|b| b.get("kind").and_then(|v| v.as_str()) == Some("acceleration-structure"))
        || final_events.iter().any(|ev| {
            matches!(
                ev.get("kind").and_then(|v| v.as_str()),
                Some("createBlas" | "createTlas" | "buildAccelerationStructures")
            )
        });
    if !uses_accel {
        for b in &mut bootstrap {
            if let Some(create_ev) = b.get_mut("create") {
                strip_blas_input_buffer_usage(create_ev);
            }
        }
        for ev in &mut final_events {
            strip_blas_input_buffer_usage(ev);
        }
    }

    let rhi_caps = build_rhi_caps_json(inner.device_features, inner.canvas_format);
    let bytes = encode_v7_tape(
        &rhi_caps,
        &bootstrap,
        &final_events,
        &active.blob_pool,
        &active.kept_blob_hashes,
        active.options.compression,
    )?;

    if let Some(ref out_path) = active.options.output_path {
        let trimmed = out_path.trim();
        if !trimmed.is_empty() {
            atomic_write_file(trimmed, &bytes)?;
            let digest = crate::sha256::sha256_prefixed(&bytes);
            let ref_json = json!({
                "kind": "rhi-tape",
                "digest": digest,
                "path": trimmed,
                "bytes": bytes.len(),
            });
            return Ok(ref_json.to_string().into_bytes());
        }
    }
    Ok(bytes)
}

fn flush_pending_destroys(table: &mut ResourceTable, active: &mut ActiveCapture) {
    let pending = std::mem::take(&mut active.pending_destroys);
    for entry_id in pending {
        let Some(entry) = table.entries.get_mut(&entry_id) else {
            continue;
        };
        if entry.destroy_emitted {
            continue;
        }
        let Some(destroy_kind) = entry.namespace.destroy_event_kind() else {
            continue;
        };
        entry.destroy_emitted = true;
        let ev = json!({
            "kind": destroy_kind,
            "handleId": entry.handle_id,
        });
        active.events.push(RecordedEventItem::Destroy {
            entry_id,
            created_during_capture: entry.created_during_capture,
            event: ev,
        });
    }
}

fn queue_deferred_destroy(table: &ResourceTable, active: &mut ActiveCapture, entry_id: EntryId) {
    if let Some(entry) = table.entries.get(&entry_id) {
        if !entry.destroy_emitted
            && entry.namespace.destroy_event_kind().is_some()
            && !active.pending_destroys.contains(&entry_id)
        {
            active.pending_destroys.push(entry_id);
        }
    }
}

impl Trace for RhiTapeTraceSink {
    fn make_binary(&mut self, kind: DataKind, data: &[u8]) -> Data {
        if self.shared.in_internal_snapshot.load(Ordering::Acquire) {
            return Data::Binary(kind, Vec::new());
        }
        // Zero-copy Idle invariant: never copy binary buffer/texture payloads outside `Recording`!
        if self.shared.state_tag.load(Ordering::Acquire) == STATE_RECORDING {
            Data::Binary(kind, data.to_vec())
        } else {
            if kind == DataKind::Wgsl {
                if let Ok(s) = std::str::from_utf8(data) {
                    return Data::String(kind, s.to_owned());
                }
            }
            Data::Binary(kind, Vec::new())
        }
    }

    fn make_string(&mut self, kind: DataKind, data: &str) -> Data {
        if self.shared.in_internal_snapshot.load(Ordering::Acquire) {
            return Data::String(kind, String::new());
        }
        if kind == DataKind::Wgsl
            || self.shared.state_tag.load(Ordering::Acquire) == STATE_RECORDING
        {
            Data::String(kind, data.to_owned())
        } else {
            Data::String(kind, String::new())
        }
    }

    fn add(&mut self, action: Action<'_, PointerReferences>)
    where
        for<'a> Action<'a, PointerReferences>: serde::Serialize,
    {
        if self.shared.in_internal_snapshot.load(Ordering::Acquire) {
            return;
        }
        let mut guard = self.shared.inner.lock();
        let is_recording = guard.recording.is_some();
        handle_trace_action(&mut guard, action, is_recording);
    }
}

fn handle_trace_action(
    inner: &mut RecorderInner,
    action: Action<'_, PointerReferences>,
    recording: bool,
) {
    use Action as A;
    match action {
        A::Init { desc, .. } => {
            inner.device_features = desc.required_features;
        }
        A::ConfigureSurface(surface_id, config) => {
            let raw = ptr_raw(surface_id);
            inner.canvas_format = config.format;
            inner.table.surfaces.insert(
                raw,
                SurfaceConfigInfo {
                    width: config.width,
                    height: config.height,
                    format: config.format,
                    usage: config.usage,
                    view_formats: config.view_formats,
                },
            );
        }
        A::GetSurfaceTexture { id, parent } => {
            let surf_raw = ptr_raw(parent);
            let tex_raw = ptr_raw(id);
            let cfg = inner
                .table
                .surfaces
                .get(&surf_raw)
                .cloned()
                .unwrap_or(SurfaceConfigInfo {
                    width: 1,
                    height: 1,
                    format: inner.canvas_format,
                    usage: wgt::TextureUsages::RENDER_ATTACHMENT,
                    view_formats: Vec::new(),
                });
            let handle_id = inner.table.alloc_prefixed_id("swapchain");
            let synth_desc = wgc::resource::TextureDescriptor {
                label: Some("swapchain".into()),
                size: wgt::Extent3d {
                    width: cfg.width.max(1),
                    height: cfg.height.max(1),
                    depth_or_array_layers: 1,
                },
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgt::TextureDimension::D2,
                format: cfg.format,
                usage: cfg.usage,
                view_formats: cfg.view_formats,
            };
            if let Some(ev) = translate_create_texture(&handle_id, &synth_desc, true) {
                inner.table.insert_resource(
                    ResourceNamespace::Texture,
                    tex_raw,
                    handle_id,
                    ev.clone(),
                    Vec::new(),
                    recording,
                    None,
                    Some(TextureMeta {
                        width: synth_desc.size.width,
                        height: synth_desc.size.height,
                        depth_or_array_layers: 1,
                        mip_level_count: 1,
                        sample_count: 1,
                        dimension: wgt::TextureDimension::D2,
                        format: synth_desc.format,
                        usage: synth_desc.usage,
                        is_swapchain: true,
                    }),
                    None,
                    None,
                );
                if let Some(active) = inner.recording.as_mut() {
                    active.push_event(ev);
                }
            }
        }
        A::Present(_) | A::DiscardSurfaceTexture(_) | A::ReleaseSurfaceTexture(_) => {}

        A::CreateBuffer(id, desc) => {
            let raw = ptr_raw(id);
            let handle_id = inner
                .table
                .alloc_prefixed_id(ResourceNamespace::Buffer.handle_prefix());
            let ev = translate_create_buffer(&handle_id, &desc);
            inner.table.insert_resource(
                ResourceNamespace::Buffer,
                raw,
                handle_id,
                ev.clone(),
                Vec::new(),
                recording,
                Some(BufferMeta {
                    size: desc.size,
                    usage: desc.usage,
                }),
                None,
                None,
                None,
            );
            if let Some(active) = inner.recording.as_mut() {
                active.push_event(ev);
            }
        }
        A::DestroyBuffer(id) => {
            let raw = ptr_raw(id);
            if let Some(entry_id) = inner
                .table
                .mark_explicit_destroy(ResourceNamespace::Buffer, raw)
            {
                if let Some(active) = inner.recording.as_mut() {
                    queue_deferred_destroy(&inner.table, active, entry_id);
                }
            }
        }
        A::DropBuffer(id) => {
            let raw = ptr_raw(id);
            if let Some(entry_id) =
                inner
                    .table
                    .mark_dropped(ResourceNamespace::Buffer, raw, recording)
            {
                if let Some(active) = inner.recording.as_mut() {
                    queue_deferred_destroy(&inner.table, active, entry_id);
                }
            }
        }

        A::CreateTexture(id, desc) => {
            let raw = ptr_raw(id);
            let handle_id = inner
                .table
                .alloc_prefixed_id(ResourceNamespace::Texture.handle_prefix());
            if let Some(ev) = translate_create_texture(&handle_id, &desc, false) {
                inner.table.insert_resource(
                    ResourceNamespace::Texture,
                    raw,
                    handle_id,
                    ev.clone(),
                    Vec::new(),
                    recording,
                    None,
                    Some(TextureMeta {
                        width: desc.size.width,
                        height: desc.size.height,
                        depth_or_array_layers: desc.size.depth_or_array_layers,
                        mip_level_count: desc.mip_level_count,
                        sample_count: desc.sample_count,
                        dimension: desc.dimension,
                        format: desc.format,
                        usage: desc.usage,
                        is_swapchain: false,
                    }),
                    None,
                    None,
                );
                if let Some(active) = inner.recording.as_mut() {
                    active.push_event(ev);
                }
            }
        }
        A::CreateTextureError(_, _) => {}
        A::DestroyTexture(id) => {
            let raw = ptr_raw(id);
            if let Some(entry_id) = inner
                .table
                .mark_explicit_destroy(ResourceNamespace::Texture, raw)
            {
                if let Some(active) = inner.recording.as_mut() {
                    queue_deferred_destroy(&inner.table, active, entry_id);
                }
            }
        }
        A::DropTexture(id) => {
            let raw = ptr_raw(id);
            if let Some(entry_id) =
                inner
                    .table
                    .mark_dropped(ResourceNamespace::Texture, raw, recording)
            {
                if let Some(active) = inner.recording.as_mut() {
                    queue_deferred_destroy(&inner.table, active, entry_id);
                }
            }
        }

        A::CreateTextureView { id, parent, desc } => {
            let raw = ptr_raw(id);
            let parent_raw = ptr_raw(parent);
            let Some(parent_entry) = inner
                .table
                .lookup_entry(ResourceNamespace::Texture, parent_raw)
            else {
                return;
            };
            let parent_id = parent_entry.entry_id;
            let parent_handle = parent_entry.handle_id.clone();
            let view_fmt = desc
                .format
                .or_else(|| parent_entry.texture_meta.map(|m| m.format));
            let handle_id = inner
                .table
                .alloc_prefixed_id(ResourceNamespace::TextureView.handle_prefix());
            let ev = translate_create_texture_view(&handle_id, &parent_handle, &desc);
            inner.table.insert_resource(
                ResourceNamespace::TextureView,
                raw,
                handle_id,
                ev.clone(),
                vec![parent_id],
                recording,
                None,
                None,
                view_fmt,
                None,
            );
            if let Some(active) = inner.recording.as_mut() {
                active.note_use(&inner.table, parent_id);
                active.push_event(ev);
            }
        }
        A::DropTextureView(id) => {
            let _ =
                inner
                    .table
                    .mark_dropped(ResourceNamespace::TextureView, ptr_raw(id), recording);
        }

        A::CreateExternalTexture { .. }
        | A::DestroyExternalTexture(_)
        | A::DropExternalTexture(_) => {}

        A::CreateSampler(id, desc) => {
            let raw = ptr_raw(id);
            let handle_id = inner
                .table
                .alloc_prefixed_id(ResourceNamespace::Sampler.handle_prefix());
            let ev = translate_create_sampler(&handle_id, &desc);
            inner.table.insert_resource(
                ResourceNamespace::Sampler,
                raw,
                handle_id,
                ev.clone(),
                Vec::new(),
                recording,
                None,
                None,
                None,
                None,
            );
            if let Some(active) = inner.recording.as_mut() {
                active.push_event(ev);
            }
        }
        A::DropSampler(id) => {
            let _ = inner
                .table
                .mark_dropped(ResourceNamespace::Sampler, ptr_raw(id), recording);
        }

        A::CreateBindGroupLayout(id, desc) => {
            let raw = ptr_raw(id);
            let handle_id = inner
                .table
                .alloc_prefixed_id(ResourceNamespace::BindGroupLayout.handle_prefix());
            let ev = translate_create_bind_group_layout(&handle_id, &desc);
            inner.table.insert_resource(
                ResourceNamespace::BindGroupLayout,
                raw,
                handle_id,
                ev.clone(),
                Vec::new(),
                recording,
                None,
                None,
                None,
                None,
            );
            if let Some(active) = inner.recording.as_mut() {
                active.push_event(ev);
            }
        }
        A::GetRenderPipelineBindGroupLayout {
            id,
            pipeline,
            index,
        } => {
            let raw = ptr_raw(id);
            let Some(pipe_entry) = inner
                .table
                .lookup_entry(ResourceNamespace::RenderPipeline, ptr_raw(pipeline))
            else {
                return;
            };
            let pipe_id = pipe_entry.entry_id;
            let pipe_handle = pipe_entry.handle_id.clone();
            let handle_id = inner
                .table
                .alloc_prefixed_id(ResourceNamespace::BindGroupLayout.handle_prefix());
            let ev = json!({
                "kind": "getBindGroupLayout",
                "handleId": handle_id,
                "pipelineHandleId": pipe_handle,
                "index": index,
            });
            inner.table.insert_resource(
                ResourceNamespace::BindGroupLayout,
                raw,
                handle_id,
                ev.clone(),
                vec![pipe_id],
                recording,
                None,
                None,
                None,
                None,
            );
            if let Some(active) = inner.recording.as_mut() {
                active.note_use(&inner.table, pipe_id);
                active.push_event(ev);
            }
        }
        A::GetComputePipelineBindGroupLayout {
            id,
            pipeline,
            index,
        } => {
            let raw = ptr_raw(id);
            let Some(pipe_entry) = inner
                .table
                .lookup_entry(ResourceNamespace::ComputePipeline, ptr_raw(pipeline))
            else {
                return;
            };
            let pipe_id = pipe_entry.entry_id;
            let pipe_handle = pipe_entry.handle_id.clone();
            let handle_id = inner
                .table
                .alloc_prefixed_id(ResourceNamespace::BindGroupLayout.handle_prefix());
            let ev = json!({
                "kind": "getBindGroupLayout",
                "handleId": handle_id,
                "pipelineHandleId": pipe_handle,
                "index": index,
            });
            inner.table.insert_resource(
                ResourceNamespace::BindGroupLayout,
                raw,
                handle_id,
                ev.clone(),
                vec![pipe_id],
                recording,
                None,
                None,
                None,
                None,
            );
            if let Some(active) = inner.recording.as_mut() {
                active.note_use(&inner.table, pipe_id);
                active.push_event(ev);
            }
        }
        A::DropBindGroupLayout(id) => {
            let _ = inner.table.mark_dropped(
                ResourceNamespace::BindGroupLayout,
                ptr_raw(id),
                recording,
            );
        }

        A::CreatePipelineLayout(id, desc) => {
            let raw = ptr_raw(id);
            let mut bgl_handles = Vec::with_capacity(desc.bind_group_layouts.len());
            let mut deps = Vec::with_capacity(desc.bind_group_layouts.len());
            for opt_bgl in desc.bind_group_layouts.iter() {
                let Some(bgl_ptr) = opt_bgl else {
                    return;
                };
                let Some(bgl_entry) = inner
                    .table
                    .lookup_entry(ResourceNamespace::BindGroupLayout, ptr_raw(*bgl_ptr))
                else {
                    return;
                };
                deps.push(bgl_entry.entry_id);
                bgl_handles.push(Value::String(bgl_entry.handle_id.clone()));
            }
            let handle_id = inner
                .table
                .alloc_prefixed_id(ResourceNamespace::PipelineLayout.handle_prefix());
            let ev = json!({
                "kind": "createPipelineLayout",
                "handleId": handle_id,
                "bglHandleIds": bgl_handles,
            });
            inner.table.insert_resource(
                ResourceNamespace::PipelineLayout,
                raw,
                handle_id,
                ev.clone(),
                deps.clone(),
                recording,
                None,
                None,
                None,
                None,
            );
            if let Some(active) = inner.recording.as_mut() {
                for dep in deps {
                    active.note_use(&inner.table, dep);
                }
                active.push_event(ev);
            }
        }
        A::DropPipelineLayout(id) => {
            let _ =
                inner
                    .table
                    .mark_dropped(ResourceNamespace::PipelineLayout, ptr_raw(id), recording);
        }

        A::CreateBindGroup(id, desc) => {
            let raw = ptr_raw(id);
            let Some(layout_entry) = inner
                .table
                .lookup_entry(ResourceNamespace::BindGroupLayout, ptr_raw(desc.layout))
            else {
                return;
            };
            let layout_id = layout_entry.entry_id;
            let layout_handle = layout_entry.handle_id.clone();

            let mut deps = vec![layout_id];
            let mut entries_json = Vec::with_capacity(desc.entries.len());
            let mut resource_handle_ids = Vec::with_capacity(desc.entries.len());

            for entry in desc.entries.iter() {
                use wgc::binding_model::BindingResource as BR;
                match &entry.resource {
                    BR::Buffer(bb) => {
                        let Some(buf_entry) = inner
                            .table
                            .lookup_entry(ResourceNamespace::Buffer, ptr_raw(bb.buffer))
                        else {
                            return;
                        };
                        deps.push(buf_entry.entry_id);
                        resource_handle_ids.push(Value::String(buf_entry.handle_id.clone()));
                        let mut em = Map::new();
                        em.insert("binding".to_owned(), json!(entry.binding));
                        em.insert(
                            "resourceKind".to_owned(),
                            Value::String("buffer".to_owned()),
                        );
                        if bb.offset != 0 {
                            em.insert("bufferOffset".to_owned(), json!(bb.offset));
                        }
                        if let Some(sz) = bb.size {
                            em.insert("bufferSize".to_owned(), json!(sz));
                        }
                        entries_json.push(Value::Object(em));
                    }
                    BR::Sampler(s_ptr) => {
                        let Some(s_entry) = inner
                            .table
                            .lookup_entry(ResourceNamespace::Sampler, ptr_raw(*s_ptr))
                        else {
                            return;
                        };
                        deps.push(s_entry.entry_id);
                        resource_handle_ids.push(Value::String(s_entry.handle_id.clone()));
                        entries_json.push(json!({
                            "binding": entry.binding,
                            "resourceKind": "sampler",
                        }));
                    }
                    BR::TextureView(tv_ptr) => {
                        let Some(tv_entry) = inner
                            .table
                            .lookup_entry(ResourceNamespace::TextureView, ptr_raw(*tv_ptr))
                        else {
                            return;
                        };
                        deps.push(tv_entry.entry_id);
                        resource_handle_ids.push(Value::String(tv_entry.handle_id.clone()));
                        entries_json.push(json!({
                            "binding": entry.binding,
                            "resourceKind": "textureView",
                        }));
                    }
                    BR::AccelerationStructure(tlas_ptr) => {
                        let Some(tlas_entry) = inner
                            .table
                            .lookup_entry(ResourceNamespace::Tlas, ptr_raw(*tlas_ptr))
                        else {
                            return;
                        };
                        deps.push(tlas_entry.entry_id);
                        resource_handle_ids.push(Value::String(tlas_entry.handle_id.clone()));
                        entries_json.push(json!({
                            "binding": entry.binding,
                            "resourceKind": "accelerationStructure",
                        }));
                    }
                    _ => return,
                }
            }

            let handle_id = inner
                .table
                .alloc_prefixed_id(ResourceNamespace::BindGroup.handle_prefix());
            let ev = json!({
                "kind": "createBindGroup",
                "handleId": handle_id,
                "layoutHandleId": layout_handle,
                "entries": entries_json,
                "resourceHandleIds": resource_handle_ids,
            });
            inner.table.insert_resource(
                ResourceNamespace::BindGroup,
                raw,
                handle_id,
                ev.clone(),
                deps.clone(),
                recording,
                None,
                None,
                None,
                None,
            );
            if let Some(active) = inner.recording.as_mut() {
                for dep in deps {
                    active.note_use(&inner.table, dep);
                }
                active.push_event(ev);
            }
        }
        A::DropBindGroup(id) => {
            let _ = inner
                .table
                .mark_dropped(ResourceNamespace::BindGroup, ptr_raw(id), recording);
        }

        A::CreateShaderModule { id, desc: _, data } => {
            let raw = ptr_raw(id);
            let wgsl = match data {
                Data::String(_, s) => s,
                Data::Binary(_, b) => String::from_utf8(b).unwrap_or_default(),
                Data::File(_) => String::new(),
            };
            let handle_id = inner
                .table
                .alloc_prefixed_id(ResourceNamespace::ShaderModule.handle_prefix());
            let ev = json!({
                "kind": "createShaderModule",
                "handleId": handle_id,
                "wgslCode": wgsl,
            });
            inner.table.insert_resource(
                ResourceNamespace::ShaderModule,
                raw,
                handle_id,
                ev.clone(),
                Vec::new(),
                recording,
                None,
                None,
                None,
                None,
            );
            if let Some(active) = inner.recording.as_mut() {
                active.push_event(ev);
            }
        }
        A::CreateShaderModulePassthrough { .. } => {}
        A::DropShaderModule(id) => {
            let _ =
                inner
                    .table
                    .mark_dropped(ResourceNamespace::ShaderModule, ptr_raw(id), recording);
        }

        A::CreateComputePipeline { id, desc } => {
            let raw = ptr_raw(id);
            let mut deps = Vec::new();
            let layout_handle = match desc.layout {
                None => "layout:auto".to_owned(),
                Some(pl_ptr) => {
                    let Some(pl_entry) = inner
                        .table
                        .lookup_entry(ResourceNamespace::PipelineLayout, ptr_raw(pl_ptr))
                    else {
                        return;
                    };
                    deps.push(pl_entry.entry_id);
                    pl_entry.handle_id.clone()
                }
            };
            let Some(sm_entry) = inner
                .table
                .lookup_entry(ResourceNamespace::ShaderModule, ptr_raw(desc.stage.module))
            else {
                return;
            };
            deps.push(sm_entry.entry_id);
            let sm_handle = sm_entry.handle_id.clone();

            let handle_id = inner
                .table
                .alloc_prefixed_id(ResourceNamespace::ComputePipeline.handle_prefix());
            let ev =
                translate_create_compute_pipeline(&handle_id, &layout_handle, &sm_handle, &desc);
            inner.table.insert_resource(
                ResourceNamespace::ComputePipeline,
                raw,
                handle_id,
                ev.clone(),
                deps.clone(),
                recording,
                None,
                None,
                None,
                None,
            );
            if let Some(active) = inner.recording.as_mut() {
                for dep in deps {
                    active.note_use(&inner.table, dep);
                }
                active.push_event(ev);
            }
        }
        A::DropComputePipeline(id) => {
            let _ = inner.table.mark_dropped(
                ResourceNamespace::ComputePipeline,
                ptr_raw(id),
                recording,
            );
        }

        A::CreateGeneralRenderPipeline { id, desc } => {
            let raw = ptr_raw(id);
            let mut deps = Vec::new();
            let layout_handle = match desc.layout {
                None => "layout:auto".to_owned(),
                Some(pl_ptr) => {
                    let Some(pl_entry) = inner
                        .table
                        .lookup_entry(ResourceNamespace::PipelineLayout, ptr_raw(pl_ptr))
                    else {
                        return;
                    };
                    deps.push(pl_entry.entry_id);
                    pl_entry.handle_id.clone()
                }
            };
            let vs_handle = match &desc.vertex {
                wgc::pipeline::RenderPipelineVertexProcessor::Vertex(vs) => {
                    let Some(sm_entry) = inner
                        .table
                        .lookup_entry(ResourceNamespace::ShaderModule, ptr_raw(vs.stage.module))
                    else {
                        return;
                    };
                    deps.push(sm_entry.entry_id);
                    Some(sm_entry.handle_id.clone())
                }
                wgc::pipeline::RenderPipelineVertexProcessor::Mesh(_, _) => return,
            };
            let fs_handle = match &desc.fragment {
                None => None,
                Some(fs) => {
                    let Some(sm_entry) = inner
                        .table
                        .lookup_entry(ResourceNamespace::ShaderModule, ptr_raw(fs.stage.module))
                    else {
                        return;
                    };
                    deps.push(sm_entry.entry_id);
                    Some(sm_entry.handle_id.clone())
                }
            };
            let handle_id = inner
                .table
                .alloc_prefixed_id(ResourceNamespace::RenderPipeline.handle_prefix());
            let Some(ev) = translate_create_render_pipeline(
                &handle_id,
                &layout_handle,
                vs_handle.as_deref(),
                fs_handle.as_deref(),
                &desc,
            ) else {
                return;
            };
            inner.table.insert_resource(
                ResourceNamespace::RenderPipeline,
                raw,
                handle_id,
                ev.clone(),
                deps.clone(),
                recording,
                None,
                None,
                None,
                None,
            );
            if let Some(active) = inner.recording.as_mut() {
                for dep in deps {
                    active.note_use(&inner.table, dep);
                }
                active.push_event(ev);
            }
        }
        A::DropRenderPipeline(id) => {
            let _ =
                inner
                    .table
                    .mark_dropped(ResourceNamespace::RenderPipeline, ptr_raw(id), recording);
        }

        A::CreatePipelineCache { .. } | A::DropPipelineCache(_) => {}

        A::CreateRenderBundle { id, desc: _, base } => {
            let raw = ptr_raw(id);
            let mut deps = Vec::new();
            for cmd in &base.commands {
                collect_render_cmd_deps(&inner.table, cmd, &mut deps);
            }
            let handle_id = inner
                .table
                .alloc_prefixed_id(ResourceNamespace::RenderBundle.handle_prefix());
            inner.table.insert_resource(
                ResourceNamespace::RenderBundle,
                raw,
                handle_id,
                Value::Null,
                deps,
                recording,
                None,
                None,
                None,
                Some(StoredRenderBundle {
                    commands: base.commands,
                    dynamic_offsets: base.dynamic_offsets,
                    string_data: base.string_data,
                }),
            );
        }
        A::DropRenderBundle(id) => {
            let _ =
                inner
                    .table
                    .mark_dropped(ResourceNamespace::RenderBundle, ptr_raw(id), recording);
        }

        A::CreateQuerySet { id, desc } => {
            let raw = ptr_raw(id);
            let q_type = match desc.ty {
                wgt::QueryType::Occlusion => "occlusion",
                wgt::QueryType::Timestamp => "timestamp",
                wgt::QueryType::PipelineStatistics(_) => return,
            };
            let handle_id = inner
                .table
                .alloc_prefixed_id(ResourceNamespace::QuerySet.handle_prefix());
            let mut d = Map::new();
            if let Some(label) = desc.label.as_deref() {
                d.insert("label".to_owned(), Value::String(label.to_owned()));
            }
            d.insert("type".to_owned(), Value::String(q_type.to_owned()));
            d.insert("count".to_owned(), json!(desc.count));
            let ev = json!({
                "kind": "createQuerySet",
                "handleId": handle_id,
                "desc": Value::Object(d),
            });
            inner.table.insert_resource(
                ResourceNamespace::QuerySet,
                raw,
                handle_id,
                ev.clone(),
                Vec::new(),
                recording,
                None,
                None,
                None,
                None,
            );
            if let Some(active) = inner.recording.as_mut() {
                active.push_event(ev);
            }
        }
        A::DestroyQuerySet(id) => {
            let raw = ptr_raw(id);
            if let Some(entry_id) = inner
                .table
                .mark_explicit_destroy(ResourceNamespace::QuerySet, raw)
            {
                if let Some(active) = inner.recording.as_mut() {
                    queue_deferred_destroy(&inner.table, active, entry_id);
                }
            }
        }
        A::DropQuerySet(id) => {
            let raw = ptr_raw(id);
            if let Some(entry_id) =
                inner
                    .table
                    .mark_dropped(ResourceNamespace::QuerySet, raw, recording)
            {
                if let Some(active) = inner.recording.as_mut() {
                    queue_deferred_destroy(&inner.table, active, entry_id);
                }
            }
        }

        A::CreateBlas { id, desc, sizes } => {
            let raw = ptr_raw(id);
            let handle_id = inner
                .table
                .alloc_prefixed_id(ResourceNamespace::Blas.handle_prefix());
            let Some(ev) = translate_create_blas(&handle_id, &desc, &sizes) else {
                return;
            };
            inner.table.insert_resource(
                ResourceNamespace::Blas,
                raw,
                handle_id,
                ev.clone(),
                Vec::new(),
                recording,
                None,
                None,
                None,
                None,
            );
            if let Some(active) = inner.recording.as_mut() {
                active.push_event(ev);
            }
        }
        A::DropBlas(id) => {
            let raw = ptr_raw(id);
            if let Some(entry_id) =
                inner
                    .table
                    .mark_dropped(ResourceNamespace::Blas, raw, recording)
            {
                if let Some(active) = inner.recording.as_mut() {
                    queue_deferred_destroy(&inner.table, active, entry_id);
                }
            }
        }

        A::CreateTlas { id, desc } => {
            let raw = ptr_raw(id);
            let handle_id = inner
                .table
                .alloc_prefixed_id(ResourceNamespace::Tlas.handle_prefix());
            let ev = translate_create_tlas(&handle_id, &desc);
            inner.table.insert_resource(
                ResourceNamespace::Tlas,
                raw,
                handle_id,
                ev.clone(),
                Vec::new(),
                recording,
                None,
                None,
                None,
                None,
            );
            if let Some(active) = inner.recording.as_mut() {
                active.push_event(ev);
            }
        }
        A::DropTlas(id) => {
            let raw = ptr_raw(id);
            if let Some(entry_id) =
                inner
                    .table
                    .mark_dropped(ResourceNamespace::Tlas, raw, recording)
            {
                if let Some(active) = inner.recording.as_mut() {
                    queue_deferred_destroy(&inner.table, active, entry_id);
                }
            }
        }

        A::WriteBuffer {
            id,
            data,
            offset,
            size,
            queued: _,
        } => {
            if !recording {
                return;
            }
            let Some(buf_entry) = inner
                .table
                .lookup_entry(ResourceNamespace::Buffer, ptr_raw(id))
            else {
                return;
            };
            let buf_id = buf_entry.entry_id;
            let buf_handle = buf_entry.handle_id.clone();
            let raw_bytes = match data {
                Data::Binary(_, b) => b,
                Data::String(_, s) => s.into_bytes(),
                Data::File(_) => return,
            };
            let slice_len = (size as usize).min(raw_bytes.len());
            let payload = raw_bytes[..slice_len].to_vec();
            if let Some(active) = inner.recording.as_mut() {
                active.note_use(&inner.table, buf_id);
                let hash = active.blob_pool.insert(payload);
                active.kept_blob_hashes.insert(hash.clone());
                active.push_event(json!({
                    "kind": "writeBuffer",
                    "handleId": buf_handle,
                    "bufferOffset": offset,
                    "dataHash": hash,
                    "size": slice_len,
                }));
            }
        }

        A::WriteTexture {
            to,
            data,
            layout,
            size,
        } => {
            if !recording {
                return;
            }
            let Some(tex_entry) = inner
                .table
                .lookup_entry(ResourceNamespace::Texture, ptr_raw(to.texture))
            else {
                return;
            };
            let tex_id = tex_entry.entry_id;
            let tex_handle = tex_entry.handle_id.clone();
            let raw_bytes = match data {
                Data::Binary(_, b) => b,
                Data::String(_, s) => s.into_bytes(),
                Data::File(_) => return,
            };
            let start = (layout.offset as usize).min(raw_bytes.len());
            let payload = raw_bytes[start..].to_vec();
            let mut dl = Map::new();
            dl.insert("offset".to_owned(), json!(0));
            if let Some(bpr) = layout.bytes_per_row {
                dl.insert("bytesPerRow".to_owned(), json!(bpr));
            }
            if let Some(rpi) = layout.rows_per_image {
                dl.insert("rowsPerImage".to_owned(), json!(rpi));
            }
            if let Some(active) = inner.recording.as_mut() {
                active.note_use(&inner.table, tex_id);
                let hash = active.blob_pool.insert(payload);
                active.kept_blob_hashes.insert(hash.clone());
                active.push_event(json!({
                    "kind": "writeTexture",
                    "destination": {
                        "textureHandleId": tex_handle,
                        "mipLevel": to.mip_level,
                        "origin": {
                            "x": to.origin.x,
                            "y": to.origin.y,
                            "z": to.origin.z,
                        },
                        "aspect": format_texture_aspect(to.aspect),
                    },
                    "dataHash": hash,
                    "dataLayout": Value::Object(dl),
                    "size": {
                        "width": size.width,
                        "height": size.height,
                        "depthOrArrayLayers": size.depth_or_array_layers,
                    },
                }));
            }
        }

        A::Submit(_submit_index, commands) => {
            if !recording {
                // In `Idle` / `Armed`, track `BuildAccelerationStructures` so later `bootstrap`
                // records carry the most recent geometry buffer / TLAS instance list!
                for cmd in &commands {
                    if let Command::BuildAccelerationStructures { blas, tlas } = cmd {
                        record_idle_as_builds(&mut inner.table, blas, tlas);
                    }
                }
                return;
            }
            record_submitted_commands(inner, commands);
        }

        A::FailedCommands { .. } => {}
    }
}

fn collect_render_cmd_deps(
    table: &ResourceTable,
    cmd: &RenderCommand<PointerReferences>,
    deps: &mut Vec<EntryId>,
) {
    match cmd {
        RenderCommand::SetBindGroup {
            bind_group: Some(bg),
            ..
        } => {
            if let Some(id) = table.lookup_entry_id(ResourceNamespace::BindGroup, ptr_raw(*bg)) {
                deps.push(id);
            }
        }
        RenderCommand::SetPipeline(pipe) => {
            if let Some(id) =
                table.lookup_entry_id(ResourceNamespace::RenderPipeline, ptr_raw(*pipe))
            {
                deps.push(id);
            }
        }
        RenderCommand::SetIndexBuffer { buffer, .. }
        | RenderCommand::DrawIndirect { buffer, .. } => {
            if let Some(id) = table.lookup_entry_id(ResourceNamespace::Buffer, ptr_raw(*buffer)) {
                deps.push(id);
            }
        }
        RenderCommand::SetVertexBuffer {
            buffer: Some(buf), ..
        } => {
            if let Some(id) = table.lookup_entry_id(ResourceNamespace::Buffer, ptr_raw(*buf)) {
                deps.push(id);
            }
        }
        _ => {}
    }
}

type TranslatedAsBuild = (EntryId, String, Value, Vec<EntryId>);

fn translate_as_builds(
    table: &ResourceTable,
    blas_list: &[wgc::ray_tracing::OwnedBlasBuildEntry<PointerReferences>],
    tlas_list: &[wgc::ray_tracing::OwnedTlasPackage<PointerReferences>],
) -> (Vec<TranslatedAsBuild>, Vec<TranslatedAsBuild>) {
    let mut blas_out = Vec::new();
    for entry in blas_list {
        let Some(blas_res) = table.lookup_entry(ResourceNamespace::Blas, ptr_raw(entry.blas))
        else {
            continue;
        };
        let wgc::ray_tracing::OwnedBlasGeometries::TriangleGeometries(geoms) = &entry.geometries
        else {
            continue;
        };
        let mut deps = Vec::new();
        let mut geoms_json = Vec::with_capacity(geoms.len());
        let mut valid = true;
        for g in geoms {
            let Some(vb) = table.lookup_entry(ResourceNamespace::Buffer, ptr_raw(g.vertex_buffer))
            else {
                valid = false;
                break;
            };
            deps.push(vb.entry_id);
            let mut gm = Map::new();
            gm.insert(
                "vertexBufferHandleId".to_owned(),
                Value::String(vb.handle_id.clone()),
            );
            if g.first_vertex != 0 {
                gm.insert("firstVertex".to_owned(), json!(g.first_vertex));
            }
            gm.insert("vertexStride".to_owned(), json!(g.vertex_stride));
            if let Some(ib_ptr) = g.index_buffer {
                let Some(ib) = table.lookup_entry(ResourceNamespace::Buffer, ptr_raw(ib_ptr))
                else {
                    valid = false;
                    break;
                };
                deps.push(ib.entry_id);
                let mut im = Map::new();
                im.insert(
                    "bufferHandleId".to_owned(),
                    Value::String(ib.handle_id.clone()),
                );
                if let Some(fi) = g.first_index {
                    if fi != 0 {
                        im.insert("firstIndex".to_owned(), json!(fi));
                    }
                }
                gm.insert("index".to_owned(), Value::Object(im));
            }
            geoms_json.push(Value::Object(gm));
        }
        if valid {
            blas_out.push((
                blas_res.entry_id,
                blas_res.handle_id.clone(),
                Value::Array(geoms_json),
                deps,
            ));
        }
    }

    let mut tlas_out = Vec::new();
    for pkg in tlas_list {
        let Some(tlas_res) = table.lookup_entry(ResourceNamespace::Tlas, ptr_raw(pkg.tlas)) else {
            continue;
        };
        let mut deps = Vec::new();
        let mut insts_json = Vec::new();
        let mut valid = true;
        for inst in pkg.instances.iter().flatten() {
            let Some(b_res) = table.lookup_entry(ResourceNamespace::Blas, ptr_raw(inst.blas))
            else {
                valid = false;
                break;
            };
            deps.push(b_res.entry_id);
            let tf: Vec<Value> = inst.transform.iter().map(|&v| json!(v)).collect();
            insts_json.push(json!({
                "blasHandleId": b_res.handle_id,
                "transform": tf,
                "customIndex": inst.custom_data,
                "mask": inst.mask,
            }));
        }
        if valid {
            tlas_out.push((
                tlas_res.entry_id,
                tlas_res.handle_id.clone(),
                Value::Array(insts_json),
                deps,
            ));
        }
    }

    (blas_out, tlas_out)
}

fn record_idle_as_builds(
    table: &mut ResourceTable,
    blas_list: &[wgc::ray_tracing::OwnedBlasBuildEntry<PointerReferences>],
    tlas_list: &[wgc::ray_tracing::OwnedTlasPackage<PointerReferences>],
) {
    let (blas_builds, tlas_builds) = translate_as_builds(table, blas_list, tlas_list);
    for (blas_id, _, geoms_val, deps) in blas_builds {
        table.update_as_build(
            blas_id,
            StoredAsBuild {
                payload: json!({ "geometries": geoms_val }),
                build_deps: deps,
            },
        );
    }
    for (tlas_id, _, insts_val, deps) in tlas_builds {
        table.update_as_build(
            tlas_id,
            StoredAsBuild {
                payload: json!({ "instances": insts_val }),
                build_deps: deps,
            },
        );
    }
}

fn record_submitted_commands(inner: &mut RecorderInner, commands: Vec<Command<PointerReferences>>) {
    let cmd_handle = inner.table.alloc_prefixed_id("commandEncoder");
    {
        let Some(active) = inner.recording.as_mut() else {
            return;
        };
        active.push_event(json!({
            "kind": "createCommandEncoder",
            "cmdHandleId": cmd_handle,
        }));
    }

    for cmd in commands {
        translate_submitted_command(inner, &cmd_handle, cmd);
    }

    if let Some(active) = inner.recording.as_mut() {
        active.push_event(json!({
            "kind": "finish",
            "cmdHandleId": cmd_handle,
        }));
        active.push_event(json!({
            "kind": "submit",
            "cmdHandleIds": [cmd_handle],
        }));
    }

    if let Some(mut active) = inner.recording.take() {
        flush_pending_destroys(&mut inner.table, &mut active);
        inner.recording = Some(active);
    }
}

fn translate_texel_copy_buffer(
    table: &ResourceTable,
    active: &mut ActiveCapture,
    info: &wgt::TexelCopyBufferInfo<wgc::id::PointerId<wgc::id::markers::Buffer>>,
) -> Option<Value> {
    let buf = table.lookup_entry(ResourceNamespace::Buffer, ptr_raw(info.buffer))?;
    active.note_use(table, buf.entry_id);
    let mut m = Map::new();
    m.insert(
        "bufferHandleId".to_owned(),
        Value::String(buf.handle_id.clone()),
    );
    if info.layout.offset != 0 {
        m.insert("offset".to_owned(), json!(info.layout.offset));
    }
    if let Some(bpr) = info.layout.bytes_per_row {
        m.insert("bytesPerRow".to_owned(), json!(bpr));
    }
    if let Some(rpi) = info.layout.rows_per_image {
        m.insert("rowsPerImage".to_owned(), json!(rpi));
    }
    Some(Value::Object(m))
}

fn translate_texel_copy_texture(
    table: &ResourceTable,
    active: &mut ActiveCapture,
    info: &wgt::TexelCopyTextureInfo<wgc::id::PointerId<wgc::id::markers::Texture>>,
) -> Option<Value> {
    let tex = table.lookup_entry(ResourceNamespace::Texture, ptr_raw(info.texture))?;
    active.note_use(table, tex.entry_id);
    Some(json!({
        "textureHandleId": tex.handle_id,
        "mipLevel": info.mip_level,
        "origin": {
            "x": info.origin.x,
            "y": info.origin.y,
            "z": info.origin.z,
        },
        "aspect": format_texture_aspect(info.aspect),
    }))
}

fn translate_submitted_command(
    inner: &mut RecorderInner,
    cmd_handle: &str,
    cmd: Command<PointerReferences>,
) {
    match cmd {
        Command::CopyBufferToBuffer {
            src,
            src_offset,
            dst,
            dst_offset,
            size,
        } => {
            let (Some(s_ent), Some(d_ent)) = (
                inner
                    .table
                    .lookup_entry(ResourceNamespace::Buffer, ptr_raw(src)),
                inner
                    .table
                    .lookup_entry(ResourceNamespace::Buffer, ptr_raw(dst)),
            ) else {
                return;
            };
            let (sid, sh) = (s_ent.entry_id, s_ent.handle_id.clone());
            let (did, dh) = (d_ent.entry_id, d_ent.handle_id.clone());
            let copy_sz = size.unwrap_or_else(|| {
                s_ent
                    .buffer_meta
                    .map_or(0, |m| m.size.saturating_sub(src_offset))
            });
            if let Some(active) = inner.recording.as_mut() {
                active.note_use(&inner.table, sid);
                active.note_use(&inner.table, did);
                active.push_event(json!({
                    "kind": "copyBufferToBuffer",
                    "cmdHandleId": cmd_handle,
                    "sourceHandleId": sh,
                    "sourceOffset": src_offset,
                    "destinationHandleId": dh,
                    "destinationOffset": dst_offset,
                    "size": copy_sz,
                }));
            }
        }
        Command::CopyBufferToTexture { src, dst, size } => {
            let Some(active) = inner.recording.as_mut() else {
                return;
            };
            let (Some(s_val), Some(d_val)) = (
                translate_texel_copy_buffer(&inner.table, active, &src),
                translate_texel_copy_texture(&inner.table, active, &dst),
            ) else {
                return;
            };
            active.push_event(json!({
                "kind": "copyBufferToTexture",
                "cmdHandleId": cmd_handle,
                "source": s_val,
                "destination": d_val,
                "copySize": {
                    "width": size.width,
                    "height": size.height,
                    "depthOrArrayLayers": size.depth_or_array_layers,
                },
            }));
        }
        Command::CopyTextureToBuffer { src, dst, size } => {
            let Some(active) = inner.recording.as_mut() else {
                return;
            };
            let (Some(s_val), Some(d_val)) = (
                translate_texel_copy_texture(&inner.table, active, &src),
                translate_texel_copy_buffer(&inner.table, active, &dst),
            ) else {
                return;
            };
            active.push_event(json!({
                "kind": "copyTextureToBuffer",
                "cmdHandleId": cmd_handle,
                "source": s_val,
                "destination": d_val,
                "copySize": {
                    "width": size.width,
                    "height": size.height,
                    "depthOrArrayLayers": size.depth_or_array_layers,
                },
            }));
        }
        Command::CopyTextureToTexture { src, dst, size } => {
            let Some(active) = inner.recording.as_mut() else {
                return;
            };
            let (Some(s_val), Some(d_val)) = (
                translate_texel_copy_texture(&inner.table, active, &src),
                translate_texel_copy_texture(&inner.table, active, &dst),
            ) else {
                return;
            };
            active.push_event(json!({
                "kind": "copyTextureToTexture",
                "cmdHandleId": cmd_handle,
                "source": s_val,
                "destination": d_val,
                "copySize": {
                    "width": size.width,
                    "height": size.height,
                    "depthOrArrayLayers": size.depth_or_array_layers,
                },
            }));
        }
        Command::ClearBuffer { dst, offset, size } => {
            let Some(d_ent) = inner
                .table
                .lookup_entry(ResourceNamespace::Buffer, ptr_raw(dst))
            else {
                return;
            };
            let (did, dh) = (d_ent.entry_id, d_ent.handle_id.clone());
            if let Some(active) = inner.recording.as_mut() {
                active.note_use(&inner.table, did);
                let mut ev = Map::new();
                ev.insert("kind".to_owned(), Value::String("clearBuffer".to_owned()));
                ev.insert(
                    "cmdHandleId".to_owned(),
                    Value::String(cmd_handle.to_owned()),
                );
                ev.insert("handleId".to_owned(), Value::String(dh));
                if offset != 0 {
                    ev.insert("offset".to_owned(), json!(offset));
                }
                if let Some(sz) = size {
                    ev.insert("size".to_owned(), json!(sz));
                }
                active.push_event(Value::Object(ev));
            }
        }
        Command::ResolveQuerySet {
            query_set,
            start_query,
            query_count,
            destination,
            destination_offset,
        } => {
            let (Some(q_ent), Some(d_ent)) = (
                inner
                    .table
                    .lookup_entry(ResourceNamespace::QuerySet, ptr_raw(query_set)),
                inner
                    .table
                    .lookup_entry(ResourceNamespace::Buffer, ptr_raw(destination)),
            ) else {
                return;
            };
            let (qid, qh) = (q_ent.entry_id, q_ent.handle_id.clone());
            let (did, dh) = (d_ent.entry_id, d_ent.handle_id.clone());
            if let Some(active) = inner.recording.as_mut() {
                active.note_use(&inner.table, qid);
                active.note_use(&inner.table, did);
                active.push_event(json!({
                    "kind": "resolveQuerySet",
                    "cmdHandleId": cmd_handle,
                    "querySetHandleId": qh,
                    "firstQuery": start_query,
                    "queryCount": query_count,
                    "destinationHandleId": dh,
                    "destinationOffset": destination_offset,
                }));
            }
        }
        Command::PushDebugGroup(label) => {
            if let Some(active) = inner.recording.as_mut() {
                active.push_event(json!({
                    "kind": "pushDebugGroup",
                    "cmdHandleId": cmd_handle,
                    "groupLabel": label,
                }));
            }
        }
        Command::PopDebugGroup => {
            if let Some(active) = inner.recording.as_mut() {
                active.push_event(json!({
                    "kind": "popDebugGroup",
                    "cmdHandleId": cmd_handle,
                }));
            }
        }
        Command::InsertDebugMarker(label) => {
            if let Some(active) = inner.recording.as_mut() {
                active.push_event(json!({
                    "kind": "insertDebugMarker",
                    "cmdHandleId": cmd_handle,
                    "markerLabel": label,
                }));
            }
        }
        Command::BuildAccelerationStructures { blas, tlas } => {
            let (blas_builds, tlas_builds) = translate_as_builds(&inner.table, &blas, &tlas);
            if let Some(active) = inner.recording.as_mut() {
                let mut blas_arr = Vec::with_capacity(blas_builds.len());
                for (bid, bhandle, geoms_val, deps) in &blas_builds {
                    active.note_use(&inner.table, *bid);
                    for &d in deps {
                        active.note_use(&inner.table, d);
                    }
                    blas_arr.push(json!({
                        "blasHandleId": bhandle,
                        "geometries": geoms_val,
                    }));
                }
                let mut tlas_arr = Vec::with_capacity(tlas_builds.len());
                for (tid, thandle, insts_val, deps) in &tlas_builds {
                    active.note_use(&inner.table, *tid);
                    for &d in deps {
                        active.note_use(&inner.table, d);
                    }
                    tlas_arr.push(json!({
                        "tlasHandleId": thandle,
                        "instances": insts_val,
                    }));
                }
                active.push_event(json!({
                    "kind": "buildAccelerationStructures",
                    "cmdHandleId": cmd_handle,
                    "blas": blas_arr,
                    "tlas": tlas_arr,
                }));
            }
            for (blas_id, _, geoms_val, deps) in blas_builds {
                inner.table.update_as_build(
                    blas_id,
                    StoredAsBuild {
                        payload: json!({ "geometries": geoms_val }),
                        build_deps: deps,
                    },
                );
            }
            for (tlas_id, _, insts_val, deps) in tlas_builds {
                inner.table.update_as_build(
                    tlas_id,
                    StoredAsBuild {
                        payload: json!({ "instances": insts_val }),
                        build_deps: deps,
                    },
                );
            }
        }
        Command::RunComputePass {
            pass,
            timestamp_writes,
        } => {
            translate_compute_pass(inner, cmd_handle, pass, timestamp_writes);
        }
        Command::RunRenderPass {
            pass,
            color_attachments,
            depth_stencil_attachment,
            timestamp_writes,
            occlusion_query_set,
            multiview_mask: _,
        } => {
            translate_render_pass(
                inner,
                cmd_handle,
                pass,
                &color_attachments,
                depth_stencil_attachment.as_ref(),
                timestamp_writes,
                occlusion_query_set,
            );
        }
        Command::ClearTexture { .. }
        | Command::WriteTimestamp { .. }
        | Command::TransitionResources { .. } => {}
    }
}

fn translate_timestamp_writes(
    table: &ResourceTable,
    active: &mut ActiveCapture,
    tw: Option<wgc::command::PassTimestampWrites<wgc::id::PointerId<wgc::id::markers::QuerySet>>>,
) -> (Option<String>, Option<Value>) {
    let Some(tw) = tw else {
        return (None, None);
    };
    let Some(qs) = table.lookup_entry(ResourceNamespace::QuerySet, ptr_raw(tw.query_set)) else {
        return (None, None);
    };
    active.note_use(table, qs.entry_id);
    let mut m = Map::new();
    if let Some(b) = tw.beginning_of_pass_write_index {
        m.insert("beginningOfPassWriteIndex".to_owned(), json!(b));
    }
    if let Some(e) = tw.end_of_pass_write_index {
        m.insert("endOfPassWriteIndex".to_owned(), json!(e));
    }
    (Some(qs.handle_id.clone()), Some(Value::Object(m)))
}

fn translate_compute_pass<E>(
    inner: &mut RecorderInner,
    cmd_handle: &str,
    pass: BasePass<ComputeCommand<PointerReferences>, E>,
    timestamp_writes: Option<
        wgc::command::PassTimestampWrites<wgc::id::PointerId<wgc::id::markers::QuerySet>>,
    >,
) {
    let pass_handle = inner.table.alloc_prefixed_id("computePass");
    {
        let Some(active) = inner.recording.as_mut() else {
            return;
        };
        let (ts_handle, ts_desc) =
            translate_timestamp_writes(&inner.table, active, timestamp_writes);
        let mut desc = Map::new();
        if let Some(ref label) = pass.label {
            desc.insert("label".to_owned(), Value::String(label.clone()));
        }
        if let Some(tw_val) = ts_desc {
            desc.insert("timestampWrites".to_owned(), tw_val);
        }
        let mut ev = Map::new();
        ev.insert(
            "kind".to_owned(),
            Value::String("beginComputePass".to_owned()),
        );
        ev.insert(
            "cmdHandleId".to_owned(),
            Value::String(cmd_handle.to_owned()),
        );
        ev.insert(
            "passHandleId".to_owned(),
            Value::String(pass_handle.clone()),
        );
        if !desc.is_empty() {
            ev.insert("desc".to_owned(), Value::Object(desc));
        }
        if let Some(qh) = ts_handle {
            ev.insert("timestampQuerySetHandleId".to_owned(), Value::String(qh));
        }
        active.push_event(Value::Object(ev));
    }

    let mut dyn_cursor = 0usize;
    let mut str_cursor = 0usize;
    for cmd in pass.commands {
        match cmd {
            ComputeCommand::SetPipeline(pipe_ptr) => {
                if let Some(p_ent) = inner
                    .table
                    .lookup_entry(ResourceNamespace::ComputePipeline, ptr_raw(pipe_ptr))
                {
                    let (pid, ph) = (p_ent.entry_id, p_ent.handle_id.clone());
                    if let Some(active) = inner.recording.as_mut() {
                        active.note_use(&inner.table, pid);
                        active.push_event(json!({
                            "kind": "setComputePipeline",
                            "passHandleId": pass_handle,
                            "pipelineHandleId": ph,
                        }));
                    }
                }
            }
            ComputeCommand::SetBindGroup {
                index,
                num_dynamic_offsets,
                bind_group,
            } => {
                let end = (dyn_cursor + num_dynamic_offsets).min(pass.dynamic_offsets.len());
                let offsets = &pass.dynamic_offsets[dyn_cursor..end];
                dyn_cursor = end;
                let Some(bg_ptr) = bind_group else {
                    continue;
                };
                if let Some(bg_ent) = inner
                    .table
                    .lookup_entry(ResourceNamespace::BindGroup, ptr_raw(bg_ptr))
                {
                    let (bid, bh) = (bg_ent.entry_id, bg_ent.handle_id.clone());
                    if let Some(active) = inner.recording.as_mut() {
                        active.note_use(&inner.table, bid);
                        let mut ev = Map::new();
                        ev.insert("kind".to_owned(), Value::String("setBindGroup".to_owned()));
                        ev.insert(
                            "passHandleId".to_owned(),
                            Value::String(pass_handle.clone()),
                        );
                        ev.insert("index".to_owned(), json!(index));
                        ev.insert("bindGroupHandleId".to_owned(), Value::String(bh));
                        if !offsets.is_empty() {
                            ev.insert("dynamicOffsets".to_owned(), json!(offsets));
                        }
                        active.push_event(Value::Object(ev));
                    }
                }
            }
            ComputeCommand::DispatchWorkgroups([x, y, z]) => {
                if let Some(active) = inner.recording.as_mut() {
                    active.push_event(json!({
                        "kind": "dispatchWorkgroups",
                        "passHandleId": pass_handle,
                        "x": x,
                        "y": y,
                        "z": z,
                    }));
                }
            }
            ComputeCommand::DispatchWorkgroupsIndirect { buffer, offset } => {
                if let Some(b_ent) = inner
                    .table
                    .lookup_entry(ResourceNamespace::Buffer, ptr_raw(buffer))
                {
                    let (bid, bh) = (b_ent.entry_id, b_ent.handle_id.clone());
                    if let Some(active) = inner.recording.as_mut() {
                        active.note_use(&inner.table, bid);
                        active.push_event(json!({
                            "kind": "dispatchWorkgroupsIndirect",
                            "passHandleId": pass_handle,
                            "indirectBufferHandleId": bh,
                            "indirectOffset": offset,
                        }));
                    }
                }
            }
            ComputeCommand::PushDebugGroup { len, .. } => {
                let end = (str_cursor + len).min(pass.string_data.len());
                let s = String::from_utf8_lossy(&pass.string_data[str_cursor..end]).into_owned();
                str_cursor = end;
                if let Some(active) = inner.recording.as_mut() {
                    active.push_event(json!({
                        "kind": "passPushDebugGroup",
                        "passHandleId": pass_handle,
                        "groupLabel": s,
                    }));
                }
            }
            ComputeCommand::PopDebugGroup => {
                if let Some(active) = inner.recording.as_mut() {
                    active.push_event(json!({
                        "kind": "passPopDebugGroup",
                        "passHandleId": pass_handle,
                    }));
                }
            }
            ComputeCommand::InsertDebugMarker { len, .. } => {
                let end = (str_cursor + len).min(pass.string_data.len());
                let s = String::from_utf8_lossy(&pass.string_data[str_cursor..end]).into_owned();
                str_cursor = end;
                if let Some(active) = inner.recording.as_mut() {
                    active.push_event(json!({
                        "kind": "passInsertDebugMarker",
                        "passHandleId": pass_handle,
                        "markerLabel": s,
                    }));
                }
            }
            ComputeCommand::SetImmediate { .. }
            | ComputeCommand::WriteTimestamp { .. }
            | ComputeCommand::BeginPipelineStatisticsQuery { .. }
            | ComputeCommand::EndPipelineStatisticsQuery
            | ComputeCommand::TransitionResources { .. } => {}
        }
    }

    if let Some(active) = inner.recording.as_mut() {
        active.push_event(json!({
            "kind": "endComputePass",
            "passHandleId": pass_handle,
        }));
    }
}

#[allow(clippy::too_many_arguments)]
fn translate_render_pass<E>(
    inner: &mut RecorderInner,
    cmd_handle: &str,
    pass: BasePass<RenderCommand<PointerReferences>, E>,
    color_attachments: &[Option<
        wgc::command::RenderPassColorAttachment<wgc::id::PointerId<wgc::id::markers::TextureView>>,
    >],
    depth_stencil_attachment: Option<
        &wgc::command::ResolvedRenderPassDepthStencilAttachment<
            wgc::id::PointerId<wgc::id::markers::TextureView>,
        >,
    >,
    timestamp_writes: Option<
        wgc::command::PassTimestampWrites<wgc::id::PointerId<wgc::id::markers::QuerySet>>,
    >,
    occlusion_query_set: Option<wgc::id::PointerId<wgc::id::markers::QuerySet>>,
) {
    let pass_handle = inner.table.alloc_prefixed_id("renderPass");
    {
        let Some(active) = inner.recording.as_mut() else {
            return;
        };

        let mut color_descs = Vec::with_capacity(color_attachments.len());
        let mut color_views = Vec::with_capacity(color_attachments.len());
        let mut resolve_views = Vec::with_capacity(color_attachments.len());
        let mut has_any_resolve = false;

        for opt_ca in color_attachments {
            let Some(ca) = opt_ca else {
                color_descs.push(Value::Null);
                color_views.push(Value::Null);
                resolve_views.push(Value::Null);
                continue;
            };
            let Some(v_ent) = inner
                .table
                .lookup_entry(ResourceNamespace::TextureView, ptr_raw(ca.view))
            else {
                return;
            };
            active.note_use(&inner.table, v_ent.entry_id);
            color_views.push(Value::String(v_ent.handle_id.clone()));

            if let Some(res_ptr) = ca.resolve_target {
                if let Some(r_ent) = inner
                    .table
                    .lookup_entry(ResourceNamespace::TextureView, ptr_raw(res_ptr))
                {
                    active.note_use(&inner.table, r_ent.entry_id);
                    resolve_views.push(Value::String(r_ent.handle_id.clone()));
                    has_any_resolve = true;
                } else {
                    resolve_views.push(Value::Null);
                }
            } else {
                resolve_views.push(Value::Null);
            }

            let mut cm = Map::new();
            match ca.load_op {
                wgt::LoadOp::Clear(c) => {
                    cm.insert("loadOp".to_owned(), Value::String("clear".to_owned()));
                    cm.insert(
                        "clearValue".to_owned(),
                        json!({ "r": c.r, "g": c.g, "b": c.b, "a": c.a }),
                    );
                }
                wgt::LoadOp::Load => {
                    cm.insert("loadOp".to_owned(), Value::String("load".to_owned()));
                }
                wgt::LoadOp::DontCare(_) => {
                    cm.insert("loadOp".to_owned(), Value::String("clear".to_owned()));
                    cm.insert(
                        "clearValue".to_owned(),
                        json!({ "r": 0.0, "g": 0.0, "b": 0.0, "a": 0.0 }),
                    );
                }
            }
            let store_str = match ca.store_op {
                wgt::StoreOp::Store => "store",
                wgt::StoreOp::Discard => "discard",
            };
            cm.insert("storeOp".to_owned(), Value::String(store_str.to_owned()));
            if let Some(ds) = ca.depth_slice {
                cm.insert("depthSlice".to_owned(), json!(ds));
            }
            color_descs.push(Value::Object(cm));
        }

        let mut ds_view_handle: Option<String> = None;
        let mut ds_desc_val: Option<Value> = None;
        if let Some(dsa) = depth_stencil_attachment {
            let Some(dv_ent) = inner
                .table
                .lookup_entry(ResourceNamespace::TextureView, ptr_raw(dsa.view))
            else {
                return;
            };
            active.note_use(&inner.table, dv_ent.entry_id);
            ds_view_handle = Some(dv_ent.handle_id.clone());
            let fmt = dv_ent
                .view_format
                .unwrap_or(wgt::TextureFormat::Depth32Float);
            let mut dm = Map::new();

            if fmt.has_depth_aspect() {
                match dsa.depth {
                    ResolvedPassChannel::ReadOnly => {
                        dm.insert("depthReadOnly".to_owned(), Value::Bool(true));
                    }
                    ResolvedPassChannel::Operational(ops) => {
                        match ops.load {
                            wgt::LoadOp::Clear(v) => {
                                dm.insert(
                                    "depthLoadOp".to_owned(),
                                    Value::String("clear".to_owned()),
                                );
                                dm.insert("depthClearValue".to_owned(), json!(v));
                            }
                            wgt::LoadOp::Load => {
                                dm.insert(
                                    "depthLoadOp".to_owned(),
                                    Value::String("load".to_owned()),
                                );
                            }
                            wgt::LoadOp::DontCare(_) => {
                                dm.insert(
                                    "depthLoadOp".to_owned(),
                                    Value::String("clear".to_owned()),
                                );
                                dm.insert("depthClearValue".to_owned(), json!(1.0));
                            }
                        }
                        let st = match ops.store {
                            wgt::StoreOp::Store => "store",
                            wgt::StoreOp::Discard => "discard",
                        };
                        dm.insert("depthStoreOp".to_owned(), Value::String(st.to_owned()));
                    }
                }
            }

            if fmt.has_stencil_aspect() {
                match dsa.stencil {
                    ResolvedPassChannel::ReadOnly => {
                        dm.insert("stencilReadOnly".to_owned(), Value::Bool(true));
                    }
                    ResolvedPassChannel::Operational(ops) => {
                        match ops.load {
                            wgt::LoadOp::Clear(v) => {
                                dm.insert(
                                    "stencilLoadOp".to_owned(),
                                    Value::String("clear".to_owned()),
                                );
                                dm.insert("stencilClearValue".to_owned(), json!(v));
                            }
                            wgt::LoadOp::Load => {
                                dm.insert(
                                    "stencilLoadOp".to_owned(),
                                    Value::String("load".to_owned()),
                                );
                            }
                            wgt::LoadOp::DontCare(_) => {
                                dm.insert(
                                    "stencilLoadOp".to_owned(),
                                    Value::String("clear".to_owned()),
                                );
                                dm.insert("stencilClearValue".to_owned(), json!(0));
                            }
                        }
                        let st = match ops.store {
                            wgt::StoreOp::Store => "store",
                            wgt::StoreOp::Discard => "discard",
                        };
                        dm.insert("stencilStoreOp".to_owned(), Value::String(st.to_owned()));
                    }
                }
            }
            ds_desc_val = Some(Value::Object(dm));
        }

        let (ts_handle, ts_desc) =
            translate_timestamp_writes(&inner.table, active, timestamp_writes);
        let occ_handle = occlusion_query_set.and_then(|q_ptr| {
            let q_ent = inner
                .table
                .lookup_entry(ResourceNamespace::QuerySet, ptr_raw(q_ptr))?;
            active.note_use(&inner.table, q_ent.entry_id);
            Some(q_ent.handle_id.clone())
        });

        let mut desc = Map::new();
        if let Some(ref label) = pass.label {
            desc.insert("label".to_owned(), Value::String(label.clone()));
        }
        desc.insert("colorAttachments".to_owned(), Value::Array(color_descs));
        if let Some(dsv) = ds_desc_val {
            desc.insert("depthStencilAttachment".to_owned(), dsv);
        }
        if let Some(twv) = ts_desc {
            desc.insert("timestampWrites".to_owned(), twv);
        }

        let mut ev = Map::new();
        ev.insert(
            "kind".to_owned(),
            Value::String("beginRenderPass".to_owned()),
        );
        ev.insert(
            "cmdHandleId".to_owned(),
            Value::String(cmd_handle.to_owned()),
        );
        ev.insert(
            "passHandleId".to_owned(),
            Value::String(pass_handle.clone()),
        );
        ev.insert("desc".to_owned(), Value::Object(desc));
        ev.insert(
            "colorAttachmentViewHandleIds".to_owned(),
            Value::Array(color_views),
        );
        if has_any_resolve {
            ev.insert(
                "colorAttachmentResolveTargetHandleIds".to_owned(),
                Value::Array(resolve_views),
            );
        }
        if let Some(dvh) = ds_view_handle {
            ev.insert("depthStencilViewHandleId".to_owned(), Value::String(dvh));
        }
        if let Some(occ) = occ_handle {
            ev.insert("occlusionQuerySetHandleId".to_owned(), Value::String(occ));
        }
        if let Some(tsh) = ts_handle {
            ev.insert("timestampQuerySetHandleId".to_owned(), Value::String(tsh));
        }
        active.push_event(Value::Object(ev));
    }

    emit_render_command_stream(
        inner,
        &pass_handle,
        &pass.commands,
        &pass.dynamic_offsets,
        &pass.string_data,
    );

    if let Some(active) = inner.recording.as_mut() {
        active.push_event(json!({
            "kind": "endRenderPass",
            "passHandleId": pass_handle,
        }));
    }
}

fn emit_render_command_stream(
    inner: &mut RecorderInner,
    pass_handle: &str,
    commands: &[RenderCommand<PointerReferences>],
    dynamic_offsets: &[wgt::DynamicOffset],
    string_data: &[u8],
) {
    let mut dyn_cursor = 0usize;
    let mut str_cursor = 0usize;

    for cmd in commands {
        match cmd {
            RenderCommand::SetPipeline(pipe_ptr) => {
                if let Some(p_ent) = inner
                    .table
                    .lookup_entry(ResourceNamespace::RenderPipeline, ptr_raw(*pipe_ptr))
                {
                    let (pid, ph) = (p_ent.entry_id, p_ent.handle_id.clone());
                    if let Some(active) = inner.recording.as_mut() {
                        active.note_use(&inner.table, pid);
                        active.push_event(json!({
                            "kind": "setPipeline",
                            "passHandleId": pass_handle,
                            "pipelineHandleId": ph,
                        }));
                    }
                }
            }
            RenderCommand::SetBindGroup {
                index,
                num_dynamic_offsets,
                bind_group,
            } => {
                let end = (dyn_cursor + *num_dynamic_offsets).min(dynamic_offsets.len());
                let offsets = &dynamic_offsets[dyn_cursor..end];
                dyn_cursor = end;
                let Some(bg_ptr) = bind_group else {
                    continue;
                };
                if let Some(bg_ent) = inner
                    .table
                    .lookup_entry(ResourceNamespace::BindGroup, ptr_raw(*bg_ptr))
                {
                    let (bid, bh) = (bg_ent.entry_id, bg_ent.handle_id.clone());
                    if let Some(active) = inner.recording.as_mut() {
                        active.note_use(&inner.table, bid);
                        let mut ev = Map::new();
                        ev.insert("kind".to_owned(), Value::String("setBindGroup".to_owned()));
                        ev.insert(
                            "passHandleId".to_owned(),
                            Value::String(pass_handle.to_owned()),
                        );
                        ev.insert("index".to_owned(), json!(*index));
                        ev.insert("bindGroupHandleId".to_owned(), Value::String(bh));
                        if !offsets.is_empty() {
                            ev.insert("dynamicOffsets".to_owned(), json!(offsets));
                        }
                        active.push_event(Value::Object(ev));
                    }
                }
            }
            RenderCommand::SetIndexBuffer {
                buffer,
                index_format,
                offset,
                size,
            } => {
                if let Some(b_ent) = inner
                    .table
                    .lookup_entry(ResourceNamespace::Buffer, ptr_raw(*buffer))
                {
                    let (bid, bh) = (b_ent.entry_id, b_ent.handle_id.clone());
                    if let Some(active) = inner.recording.as_mut() {
                        active.note_use(&inner.table, bid);
                        let mut ev = Map::new();
                        ev.insert(
                            "kind".to_owned(),
                            Value::String("setIndexBuffer".to_owned()),
                        );
                        ev.insert(
                            "passHandleId".to_owned(),
                            Value::String(pass_handle.to_owned()),
                        );
                        ev.insert("bufferHandleId".to_owned(), Value::String(bh));
                        ev.insert(
                            "format".to_owned(),
                            Value::String(format_index_format(*index_format).to_owned()),
                        );
                        if *offset != 0 {
                            ev.insert("offset".to_owned(), json!(*offset));
                        }
                        if let Some(sz) = size {
                            ev.insert("size".to_owned(), json!(sz.get()));
                        }
                        active.push_event(Value::Object(ev));
                    }
                }
            }
            RenderCommand::SetVertexBuffer {
                slot,
                buffer,
                offset,
                size,
            } => {
                let Some(buf_ptr) = buffer else {
                    continue;
                };
                if let Some(b_ent) = inner
                    .table
                    .lookup_entry(ResourceNamespace::Buffer, ptr_raw(*buf_ptr))
                {
                    let (bid, bh) = (b_ent.entry_id, b_ent.handle_id.clone());
                    if let Some(active) = inner.recording.as_mut() {
                        active.note_use(&inner.table, bid);
                        let mut ev = Map::new();
                        ev.insert(
                            "kind".to_owned(),
                            Value::String("setVertexBuffer".to_owned()),
                        );
                        ev.insert(
                            "passHandleId".to_owned(),
                            Value::String(pass_handle.to_owned()),
                        );
                        ev.insert("slot".to_owned(), json!(*slot));
                        ev.insert("bufferHandleId".to_owned(), Value::String(bh));
                        if *offset != 0 {
                            ev.insert("offset".to_owned(), json!(*offset));
                        }
                        if let Some(sz) = size {
                            ev.insert("size".to_owned(), json!(sz.get()));
                        }
                        active.push_event(Value::Object(ev));
                    }
                }
            }
            RenderCommand::SetBlendConstant(c) => {
                if let Some(active) = inner.recording.as_mut() {
                    active.push_event(json!({
                        "kind": "setBlendConstant",
                        "passHandleId": pass_handle,
                        "color": { "r": c.r, "g": c.g, "b": c.b, "a": c.a },
                    }));
                }
            }
            RenderCommand::SetStencilReference(r) => {
                if let Some(active) = inner.recording.as_mut() {
                    active.push_event(json!({
                        "kind": "setStencilReference",
                        "passHandleId": pass_handle,
                        "reference": *r,
                    }));
                }
            }
            RenderCommand::SetViewport {
                rect,
                depth_min,
                depth_max,
            } => {
                if let Some(active) = inner.recording.as_mut() {
                    active.push_event(json!({
                        "kind": "setViewport",
                        "passHandleId": pass_handle,
                        "x": rect.x,
                        "y": rect.y,
                        "w": rect.w,
                        "h": rect.h,
                        "minDepth": *depth_min,
                        "maxDepth": *depth_max,
                    }));
                }
            }
            RenderCommand::SetScissor(rect) => {
                if let Some(active) = inner.recording.as_mut() {
                    active.push_event(json!({
                        "kind": "setScissorRect",
                        "passHandleId": pass_handle,
                        "x": rect.x,
                        "y": rect.y,
                        "w": rect.w,
                        "h": rect.h,
                    }));
                }
            }
            RenderCommand::Draw {
                vertex_count,
                instance_count,
                first_vertex,
                first_instance,
            } => {
                if let Some(active) = inner.recording.as_mut() {
                    active.push_event(json!({
                        "kind": "draw",
                        "passHandleId": pass_handle,
                        "vertexCount": *vertex_count,
                        "instanceCount": *instance_count,
                        "firstVertex": *first_vertex,
                        "firstInstance": *first_instance,
                    }));
                }
            }
            RenderCommand::DrawIndexed {
                index_count,
                instance_count,
                first_index,
                base_vertex,
                first_instance,
            } => {
                if let Some(active) = inner.recording.as_mut() {
                    active.push_event(json!({
                        "kind": "drawIndexed",
                        "passHandleId": pass_handle,
                        "indexCount": *index_count,
                        "instanceCount": *instance_count,
                        "firstIndex": *first_index,
                        "baseVertex": *base_vertex,
                        "firstInstance": *first_instance,
                    }));
                }
            }
            RenderCommand::DrawIndirect {
                buffer,
                offset,
                count,
                family,
                ..
            } => {
                if let Some(b_ent) = inner
                    .table
                    .lookup_entry(ResourceNamespace::Buffer, ptr_raw(*buffer))
                {
                    let (bid, bh) = (b_ent.entry_id, b_ent.handle_id.clone());
                    let (kind_str, stride) = match family {
                        DrawCommandFamily::Draw => ("drawIndirect", 16u64),
                        DrawCommandFamily::DrawIndexed => ("drawIndexedIndirect", 20u64),
                        DrawCommandFamily::DrawMeshTasks => continue,
                    };
                    if let Some(active) = inner.recording.as_mut() {
                        active.note_use(&inner.table, bid);
                        for i in 0..(*count).max(1) {
                            active.push_event(json!({
                                "kind": kind_str,
                                "passHandleId": pass_handle,
                                "indirectBufferHandleId": bh,
                                "indirectOffset": *offset + (i as u64) * stride,
                            }));
                        }
                    }
                }
            }
            RenderCommand::PushDebugGroup { len, .. } => {
                let end = (str_cursor + *len).min(string_data.len());
                let s = String::from_utf8_lossy(&string_data[str_cursor..end]).into_owned();
                str_cursor = end;
                if let Some(active) = inner.recording.as_mut() {
                    active.push_event(json!({
                        "kind": "passPushDebugGroup",
                        "passHandleId": pass_handle,
                        "groupLabel": s,
                    }));
                }
            }
            RenderCommand::PopDebugGroup => {
                if let Some(active) = inner.recording.as_mut() {
                    active.push_event(json!({
                        "kind": "passPopDebugGroup",
                        "passHandleId": pass_handle,
                    }));
                }
            }
            RenderCommand::InsertDebugMarker { len, .. } => {
                let end = (str_cursor + *len).min(string_data.len());
                let s = String::from_utf8_lossy(&string_data[str_cursor..end]).into_owned();
                str_cursor = end;
                if let Some(active) = inner.recording.as_mut() {
                    active.push_event(json!({
                        "kind": "passInsertDebugMarker",
                        "passHandleId": pass_handle,
                        "markerLabel": s,
                    }));
                }
            }
            RenderCommand::BeginOcclusionQuery { query_index } => {
                if let Some(active) = inner.recording.as_mut() {
                    active.push_event(json!({
                        "kind": "beginOcclusionQuery",
                        "passHandleId": pass_handle,
                        "queryIndex": *query_index,
                    }));
                }
            }
            RenderCommand::EndOcclusionQuery => {
                if let Some(active) = inner.recording.as_mut() {
                    active.push_event(json!({
                        "kind": "endOcclusionQuery",
                        "passHandleId": pass_handle,
                    }));
                }
            }
            RenderCommand::ExecuteBundle(bundle_ptr) => {
                let bundle = inner
                    .table
                    .lookup_entry(ResourceNamespace::RenderBundle, ptr_raw(*bundle_ptr))
                    .and_then(|e| e.render_bundle.clone());
                if let Some(b) = bundle {
                    if let Some(active) = inner.recording.as_mut() {
                        active.push_event(json!({
                            "kind": "resetRenderState",
                            "passHandleId": pass_handle,
                        }));
                    }
                    emit_render_command_stream(
                        inner,
                        pass_handle,
                        &b.commands,
                        &b.dynamic_offsets,
                        &b.string_data,
                    );
                    if let Some(active) = inner.recording.as_mut() {
                        active.push_event(json!({
                            "kind": "resetRenderState",
                            "passHandleId": pass_handle,
                        }));
                    }
                }
            }
            RenderCommand::SetImmediate { .. }
            | RenderCommand::DrawMeshTasks { .. }
            | RenderCommand::MultiDrawIndirectCount { .. }
            | RenderCommand::WriteTimestamp { .. }
            | RenderCommand::BeginPipelineStatisticsQuery { .. }
            | RenderCommand::EndPipelineStatisticsQuery => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::Value;
    use wgpu::util::DeviceExt;

    use super::{RhiCaptureOptions, RhiTapeRecorderController};
    use crate::v7_codec::{TAPE_FORMAT_VERSION, TAPE_MAGIC};

    fn create_test_device() -> Option<(wgpu::Device, wgpu::Queue)> {
        let instance = wgpu::Instance::default();
        let adapter = pollster::block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
            power_preference: wgpu::PowerPreference::HighPerformance,
            ..Default::default()
        }))
        .ok()?;
        pollster::block_on(adapter.request_device(&wgpu::DeviceDescriptor {
            label: Some("rhi-tape-recorder.test-device"),
            required_features: wgpu::Features::empty(),
            required_limits: wgpu::Limits::default(),
            experimental_features: wgpu::ExperimentalFeatures::disabled(),
            memory_hints: wgpu::MemoryHints::Performance,
            trace: wgpu::Trace::Off,
        }))
        .ok()
    }

    #[test]
    fn captures_mid_stream_frame_with_preallocated_resources_and_dropped_shader() {
        let Some((device, queue)) = create_test_device() else {
            eprintln!("skipping GPU test: no wgpu adapter available");
            return;
        };

        let controller =
            RhiTapeRecorderController::install(&device, wgpu::TextureFormat::Rgba8Unorm);

        // Pre-capture Frame 0 (Idle): allocate shader, pipeline, vertex buffer, uniform texture,
        // AND drop the ShaderModule + PipelineLayout handles before arming to verify parent recipe retention!
        let pre_vb = device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
            label: Some("pre.vb"),
            contents: &bytemuck_f32s(&[-1.0, -1.0, 3.0, -1.0, -1.0, 3.0]),
            usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_SRC,
        });
        let unused_buf = device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
            label: Some("pre.unused"),
            contents: &[9u8; 64],
            usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_SRC,
        });

        let pre_tex = device.create_texture(&wgpu::TextureDescriptor {
            label: Some("pre.albedo"),
            size: wgpu::Extent3d {
                width: 2,
                height: 2,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba8Unorm,
            usage: wgpu::TextureUsages::TEXTURE_BINDING
                | wgpu::TextureUsages::COPY_DST
                | wgpu::TextureUsages::COPY_SRC,
            view_formats: &[],
        });
        queue.write_texture(
            wgpu::TexelCopyTextureInfo {
                texture: &pre_tex,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            &[
                255, 0, 0, 255, 0, 255, 0, 255, // row 0
                0, 0, 255, 255, 255, 255, 0, 255, // row 1
            ],
            wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(8),
                rows_per_image: Some(2),
            },
            wgpu::Extent3d {
                width: 2,
                height: 2,
                depth_or_array_layers: 1,
            },
        );
        let pre_tex_view = pre_tex.create_view(&wgpu::TextureViewDescriptor::default());
        let bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("pre.bgl"),
            entries: &[wgpu::BindGroupLayoutEntry {
                binding: 0,
                visibility: wgpu::ShaderStages::FRAGMENT,
                ty: wgpu::BindingType::Texture {
                    sample_type: wgpu::TextureSampleType::Float { filterable: true },
                    view_dimension: wgpu::TextureViewDimension::D2,
                    multisampled: false,
                },
                count: None,
            }],
        });
        let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("pre.bg"),
            layout: &bgl,
            entries: &[wgpu::BindGroupEntry {
                binding: 0,
                resource: wgpu::BindingResource::TextureView(&pre_tex_view),
            }],
        });

        let pipeline = {
            let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("pre.shader"),
                source: wgpu::ShaderSource::Wgsl(
                    r#"
                    @group(0) @binding(0) var t_albedo: texture_2d<f32>;
                    @vertex
                    fn vs(@location(0) p: vec2<f32>) -> @builtin(position) vec4<f32> {
                        return vec4<f32>(p, 0.0, 1.0);
                    }
                    @fragment
                    fn fs() -> @location(0) vec4<f32> {
                        return textureLoad(t_albedo, vec2<i32>(0, 0), 0);
                    }
                    "#
                    .into(),
                ),
            });
            let pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
                label: Some("pre.pl"),
                bind_group_layouts: &[Some(&bgl)],
                immediate_size: 0,
            });
            device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some("pre.pipe"),
                layout: Some(&pl),
                vertex: wgpu::VertexState {
                    module: &shader,
                    entry_point: Some("vs"),
                    compilation_options: wgpu::PipelineCompilationOptions::default(),
                    buffers: &[Some(wgpu::VertexBufferLayout {
                        array_stride: 8,
                        step_mode: wgpu::VertexStepMode::Vertex,
                        attributes: &[wgpu::VertexAttribute {
                            format: wgpu::VertexFormat::Float32x2,
                            offset: 0,
                            shader_location: 0,
                        }],
                    })],
                },
                primitive: wgpu::PrimitiveState::default(),
                depth_stencil: None,
                multisample: wgpu::MultisampleState::default(),
                fragment: Some(wgpu::FragmentState {
                    module: &shader,
                    entry_point: Some("fs"),
                    compilation_options: wgpu::PipelineCompilationOptions::default(),
                    targets: &[Some(wgpu::ColorTargetState {
                        format: wgpu::TextureFormat::Rgba8Unorm,
                        blend: None,
                        write_mask: wgpu::ColorWrites::ALL,
                    })],
                }),
                multiview_mask: None,
                cache: None,
            })
            // `shader` and `pl` drop here in Idle!
        };

        let target = device.create_texture(&wgpu::TextureDescriptor {
            label: Some("pre.target"),
            size: wgpu::Extent3d {
                width: 4,
                height: 4,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba8Unorm,
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC,
            view_formats: &[],
        });

        // Run Frame 0 in Idle (unarmed).
        controller.on_frame_begin(&device, &queue);
        {
            let tv = target.create_view(&wgpu::TextureViewDescriptor::default());
            let mut enc = device.create_command_encoder(&wgpu::CommandEncoderDescriptor::default());
            {
                let mut rp = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
                    label: Some("idle.pass"),
                    color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                        view: &tv,
                        depth_slice: None,
                        resolve_target: None,
                        ops: wgpu::Operations {
                            load: wgpu::LoadOp::Clear(wgpu::Color::BLACK),
                            store: wgpu::StoreOp::Store,
                        },
                    })],
                    depth_stencil_attachment: None,
                    timestamp_writes: None,
                    occlusion_query_set: None,
                    multiview_mask: None,
                });
                rp.set_pipeline(&pipeline);
                rp.set_bind_group(0, &bg, &[]);
                rp.set_vertex_buffer(0, pre_vb.slice(..));
                rp.draw(0..3, 0..1);
            }
            queue.submit([enc.finish()]);
        }
        controller.on_frame_end();

        // Arm capture for Frame 1!
        let capture_id = controller.arm(RhiCaptureOptions::default()).expect("arm");
        assert!(controller.take_capture(capture_id).is_none());

        controller.on_frame_begin(&device, &queue);
        {
            // Drop `unused_buf` mid-capture to verify orphaned pre-capture destroy pruning!
            drop(unused_buf);

            // Create `tv` and drop it BEFORE `queue.submit` to verify pre-submit DropTextureView handling!
            let mut enc = device.create_command_encoder(&wgpu::CommandEncoderDescriptor::default());
            {
                let tv = target.create_view(&wgpu::TextureViewDescriptor::default());
                let mut rp = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
                    label: Some("captured.pass"),
                    color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                        view: &tv,
                        depth_slice: None,
                        resolve_target: None,
                        ops: wgpu::Operations {
                            load: wgpu::LoadOp::Clear(wgpu::Color::BLACK),
                            store: wgpu::StoreOp::Store,
                        },
                    })],
                    depth_stencil_attachment: None,
                    timestamp_writes: None,
                    occlusion_query_set: None,
                    multiview_mask: None,
                });
                rp.set_pipeline(&pipeline);
                rp.set_bind_group(0, &bg, &[]);
                rp.set_vertex_buffer(0, pre_vb.slice(..));
                rp.draw(0..3, 0..1);
            }
            queue.submit([enc.finish()]);
        }
        controller.on_frame_end();

        let bytes = controller
            .take_capture(capture_id)
            .expect("capture finished")
            .expect("capture ok");
        assert_eq!(&bytes[0..7], TAPE_MAGIC);
        assert_eq!(
            u32::from_le_bytes(bytes[7..11].try_into().unwrap()),
            TAPE_FORMAT_VERSION
        );
        let json_len = u32::from_le_bytes(bytes[11..15].try_into().unwrap()) as usize;
        let payload_len = u32::from_le_bytes(bytes[15..19].try_into().unwrap()) as usize;
        assert_eq!(19 + json_len + payload_len, bytes.len());

        let index: Value = serde_json::from_slice(&bytes[19..19 + json_len]).expect("json index");
        let bootstrap = index["bootstrap"].as_array().expect("bootstrap array");
        let events = index["events"].as_array().expect("events array");

        // Dropped `shader` and `pl` from Idle Frame 0 must still be present in topological bootstrap!
        assert!(bootstrap.iter().any(|b| b["kind"] == "shader-module"));
        assert!(bootstrap
            .iter()
            .any(|b| b["create"]["kind"] == "createPipelineLayout"));
        assert!(bootstrap
            .iter()
            .any(|b| b["create"]["kind"] == "createRenderPipeline"));
        // Pre-capture VB and 2x2 albedo texture must carry non-empty `initialData` snapshots!
        assert!(bootstrap
            .iter()
            .any(|b| b["kind"] == "buffer" && !b["initialData"].as_array().unwrap().is_empty()));
        assert!(bootstrap.iter().any(|b| {
            b["kind"] == "texture"
                && b["create"]["desc"]["size"]["width"] == 2
                && b["initialData"][0]["byteLength"] == 16
        }));
        // Unused dropped pre-capture buffer must NOT pollute bootstrap or emit orphaned destroyBuffer!
        assert!(!events.iter().any(|e| e["kind"] == "destroyBuffer"));
        assert_eq!(events.last().unwrap()["kind"], "frameMark");
    }

    #[test]
    fn snapshots_non_copy_src_depth32float_and_enforces_byte_budget_and_render_bundles() {
        let Some((device, queue)) = create_test_device() else {
            return;
        };
        let controller =
            RhiTapeRecorderController::install(&device, wgpu::TextureFormat::Rgba8Unorm);

        // 1. Create a Depth32Float texture WITHOUT COPY_SRC (only RENDER_ATTACHMENT | TEXTURE_BINDING)
        //    and clear it to 0.375 on Frame 0 so Frame 1 must snapshot it via internal depth-blit!
        let depth_tex = device.create_texture(&wgpu::TextureDescriptor {
            label: Some("pre.depth-no-copysrc"),
            size: wgpu::Extent3d {
                width: 4,
                height: 4,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Depth32Float,
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::TEXTURE_BINDING,
            view_formats: &[],
        });
        let depth_view = depth_tex.create_view(&wgpu::TextureViewDescriptor::default());

        // 2. Oversized buffer exceeding max_resource_bytes -> must report `seed: "omitted"`, `initialData: []`.
        let oversized_buf = device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
            label: Some("pre.oversized"),
            contents: &[7u8; 512],
            usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_SRC,
        });

        // 3. RenderBundle created in Idle Frame 0 and executed on Frame 1.
        let bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("bundle.bgl"),
            entries: &[
                wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Depth,
                        view_dimension: wgpu::TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 1,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Storage { read_only: true },
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
            ],
        });
        let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("bundle.bg"),
            layout: &bgl,
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: wgpu::BindingResource::TextureView(&depth_view),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: oversized_buf.as_entire_binding(),
                },
            ],
        });
        let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("bundle.shader"),
            source: wgpu::ShaderSource::Wgsl(
                r#"
                @group(0) @binding(0) var d_tex: texture_depth_2d;
                @group(0) @binding(1) var<storage, read> s_buf: array<u32>;
                @vertex
                fn vs(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4<f32> {
                    let x = f32((vi << 1u) & 2u);
                    let y = f32(vi & 2u);
                    return vec4<f32>(x * 2.0 - 1.0, 1.0 - y * 2.0, 0.0, 1.0);
                }
                @fragment
                fn fs() -> @location(0) vec4<f32> {
                    let d = textureLoad(d_tex, vec2<i32>(0, 0), 0);
                    return vec4<f32>(d, f32(s_buf[0] & 1u), 0.0, 1.0);
                }
                "#
                .into(),
            ),
        });
        let pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("bundle.pl"),
            bind_group_layouts: &[Some(&bgl)],
            immediate_size: 0,
        });
        let pipe = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("bundle.pipe"),
            layout: Some(&pl),
            vertex: wgpu::VertexState {
                module: &shader,
                entry_point: Some("vs"),
                compilation_options: Default::default(),
                buffers: &[],
            },
            primitive: Default::default(),
            depth_stencil: None,
            multisample: Default::default(),
            fragment: Some(wgpu::FragmentState {
                module: &shader,
                entry_point: Some("fs"),
                compilation_options: Default::default(),
                targets: &[Some(wgpu::ColorTargetState {
                    format: wgpu::TextureFormat::Rgba8Unorm,
                    blend: None,
                    write_mask: wgpu::ColorWrites::ALL,
                })],
            }),
            multiview_mask: None,
            cache: None,
        });
        let mut rbe = device.create_render_bundle_encoder(&wgpu::RenderBundleEncoderDescriptor {
            label: Some("pre.bundle"),
            color_formats: &[Some(wgpu::TextureFormat::Rgba8Unorm)],
            depth_stencil: None,
            sample_count: 1,
            multiview: None,
        });
        rbe.set_pipeline(&pipe);
        rbe.set_bind_group(0, &bg, &[]);
        rbe.draw(0..3, 0..1);
        let bundle = rbe.finish(&wgpu::RenderBundleDescriptor {
            label: Some("pre.bundle"),
        });

        let color_out = device.create_texture(&wgpu::TextureDescriptor {
            label: Some("pre.color"),
            size: wgpu::Extent3d {
                width: 4,
                height: 4,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba8Unorm,
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC,
            view_formats: &[],
        });

        // Frame 0 (Idle): clear depth to 0.375.
        controller.on_frame_begin(&device, &queue);
        {
            let mut enc = device.create_command_encoder(&Default::default());
            {
                let _rp = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
                    label: Some("clear-depth"),
                    color_attachments: &[],
                    depth_stencil_attachment: Some(wgpu::RenderPassDepthStencilAttachment {
                        view: &depth_view,
                        depth_ops: Some(wgpu::Operations {
                            load: wgpu::LoadOp::Clear(0.375),
                            store: wgpu::StoreOp::Store,
                        }),
                        stencil_ops: None,
                    }),
                    timestamp_writes: None,
                    occlusion_query_set: None,
                    multiview_mask: None,
                });
            }
            queue.submit([enc.finish()]);
        }
        controller.on_frame_end();

        // Arm Frame 1 with max_resource_bytes = 256 so 4x4 Depth32Float (64 B) is seeded via depth-blit,
        // while 512 B `oversized_buf` gets `seed: "omitted"`.
        let cid = controller
            .arm(RhiCaptureOptions {
                frames: 1,
                max_resource_bytes: 256,
                byte_budget: 1024,
                compression: crate::v7_codec::TapeCompressionMode::None,
                output_path: None,
            })
            .expect("arm");

        controller.on_frame_begin(&device, &queue);
        {
            let color_view = color_out.create_view(&Default::default());
            let mut enc = device.create_command_encoder(&Default::default());
            {
                let mut rp = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
                    label: Some("bundle-exec"),
                    color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                        view: &color_view,
                        depth_slice: None,
                        resolve_target: None,
                        ops: wgpu::Operations {
                            load: wgpu::LoadOp::Clear(wgpu::Color::BLACK),
                            store: wgpu::StoreOp::Store,
                        },
                    })],
                    depth_stencil_attachment: None,
                    timestamp_writes: None,
                    occlusion_query_set: None,
                    multiview_mask: None,
                });
                rp.execute_bundles([&bundle]);
            }
            queue.submit([enc.finish()]);
        }
        controller.on_frame_end();

        let bytes = controller.take_capture(cid).unwrap().unwrap();
        let json_len = u32::from_le_bytes(bytes[11..15].try_into().unwrap()) as usize;
        let index: Value = serde_json::from_slice(&bytes[19..19 + json_len]).unwrap();
        let payload = &bytes[19 + json_len..];

        let bootstrap = index["bootstrap"].as_array().unwrap();
        let depth_boot = bootstrap
            .iter()
            .find(|b| b["create"]["desc"]["format"] == "depth32float")
            .expect("depth32float bootstrap");
        assert_eq!(depth_boot["initialData"][0]["byteLength"], 64);
        // Verify actual blitted f32 depth value == 0.375!
        let depth_hash = depth_boot["initialData"][0]["hash"].as_str().unwrap();
        let blob_meta = index["blobs"]
            .as_array()
            .unwrap()
            .iter()
            .find(|b| b["hash"] == depth_hash)
            .unwrap();
        let off = blob_meta["offset"].as_u64().unwrap() as usize;
        let first_f32 = f32::from_le_bytes(payload[off..off + 4].try_into().unwrap());
        assert!(
            (first_f32 - 0.375).abs() < 1e-5,
            "expected 0.375, got {first_f32}"
        );

        let omitted_boot = bootstrap
            .iter()
            .find(|b| b["kind"] == "buffer" && b["create"]["desc"]["size"] == 512)
            .expect("oversized buffer bootstrap");
        assert_eq!(omitted_boot["seed"], "omitted");
        assert!(omitted_boot["initialData"].as_array().unwrap().is_empty());

        let events = index["events"].as_array().unwrap();
        let reset_count = events
            .iter()
            .filter(|e| e["kind"] == "resetRenderState")
            .count();
        assert_eq!(
            reset_count, 2,
            "ExecuteBundle must emit entry + exit resetRenderState"
        );
        assert!(events.iter().any(|e| e["kind"] == "draw"));
    }

    #[test]
    fn captures_pre_built_blas_and_tlas_in_topological_order_when_tlas_created_before_blas() {
        let instance = wgpu::Instance::default();
        let Ok(adapter) =
            pollster::block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
                power_preference: wgpu::PowerPreference::HighPerformance,
                ..Default::default()
            }))
        else {
            return;
        };
        if !adapter
            .features()
            .contains(wgpu::Features::EXPERIMENTAL_RAY_QUERY)
        {
            eprintln!("skipping HWRT BLAS/TLAS trace test: adapter lacks EXPERIMENTAL_RAY_QUERY");
            return;
        }
        let Ok((device, queue)) =
            pollster::block_on(adapter.request_device(&wgpu::DeviceDescriptor {
                label: Some("rhi-tape-recorder.hwrt-device"),
                required_features: wgpu::Features::EXPERIMENTAL_RAY_QUERY,
                required_limits: adapter.limits(),
                experimental_features: unsafe { wgpu::ExperimentalFeatures::enabled() },
                memory_hints: wgpu::MemoryHints::Performance,
                trace: wgpu::Trace::Off,
            }))
        else {
            return;
        };

        let controller =
            RhiTapeRecorderController::install(&device, wgpu::TextureFormat::Rgba8Unorm);

        // Intentionally create TLAS *before* BLAS so plain creation-time ordering would be broken!
        let mut tlas = device.create_tlas(&wgpu::CreateTlasDescriptor {
            label: Some("pre.tlas"),
            max_instances: 2,
            flags: wgpu::AccelerationStructureFlags::PREFER_FAST_TRACE,
            update_mode: wgpu::AccelerationStructureUpdateMode::Build,
        });

        let tri_vb = device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
            label: Some("pre.blas.vb"),
            contents: &bytemuck_f32s(&[0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0]),
            usage: wgpu::BufferUsages::VERTEX
                | wgpu::BufferUsages::BLAS_INPUT
                | wgpu::BufferUsages::COPY_SRC,
        });
        let geom_size = wgpu::BlasTriangleGeometrySizeDescriptor {
            vertex_format: wgpu::VertexFormat::Float32x3,
            vertex_count: 3,
            index_format: None,
            index_count: None,
            flags: wgpu::AccelerationStructureGeometryFlags::OPAQUE,
        };
        let blas = device.create_blas(
            &wgpu::CreateBlasDescriptor {
                label: Some("pre.blas"),
                flags: wgpu::AccelerationStructureFlags::PREFER_FAST_TRACE,
                update_mode: wgpu::AccelerationStructureUpdateMode::Build,
            },
            wgpu::BlasGeometrySizeDescriptors::Triangles {
                descriptors: vec![geom_size.clone()],
            },
        );
        tlas[0] = Some(wgpu::TlasInstance::new(
            &blas,
            [1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0],
            7,
            0xff,
        ));

        // Build BLAS + TLAS during Idle Frame 0!
        controller.on_frame_begin(&device, &queue);
        {
            let mut enc = device.create_command_encoder(&Default::default());
            enc.build_acceleration_structures(
                std::iter::once(&wgpu::BlasBuildEntry {
                    blas: &blas,
                    geometry: wgpu::BlasGeometries::TriangleGeometries(vec![
                        wgpu::BlasTriangleGeometry {
                            size: &geom_size,
                            vertex_buffer: &tri_vb,
                            first_vertex: 0,
                            vertex_stride: 12,
                            index_buffer: None,
                            first_index: None,
                            transform_buffer: None,
                            transform_buffer_offset: None,
                        },
                    ]),
                }),
                std::iter::once(&tlas),
            );
            queue.submit([enc.finish()]);
        }
        controller.on_frame_end();

        let out_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("pre.rt-out"),
            size: 16,
            usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_SRC,
            mapped_at_creation: false,
        });
        let bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("rt.bgl"),
            entries: &[
                wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::AccelerationStructure {
                        vertex_return: false,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 1,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Storage { read_only: false },
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
            ],
        });
        let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("rt.bg"),
            layout: &bgl,
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: tlas.as_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: out_buf.as_entire_binding(),
                },
            ],
        });
        let cs = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("rt.cs"),
            source: wgpu::ShaderSource::Wgsl(
                r#"
                enable wgpu_ray_query;
                @group(0) @binding(0) var acc: acceleration_structure;
                @group(0) @binding(1) var<storage, read_write> out_hit: array<u32>;
                @compute @workgroup_size(1)
                fn main() {
                    var rq: ray_query;
                    rayQueryInitialize(&rq, acc, RayDesc(0u, 0xffu, 0.01, 100.0, vec3<f32>(0.25, 0.25, -1.0), vec3<f32>(0.0, 0.0, 1.0)));
                    rayQueryProceed(&rq);
                    let inter = rayQueryGetCommittedIntersection(&rq);
                    out_hit[0] = inter.kind;
                }
                "#
                .into(),
            ),
        });
        let pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("rt.pl"),
            bind_group_layouts: &[Some(&bgl)],
            immediate_size: 0,
        });
        let cpipe = device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
            label: Some("rt.pipe"),
            layout: Some(&pl),
            module: &cs,
            entry_point: Some("main"),
            compilation_options: Default::default(),
            cache: None,
        });

        // Arm Frame 1 (compute ray query ONLY — no AS build on Frame 1!).
        let cid = controller.arm(RhiCaptureOptions::default()).expect("arm");
        controller.on_frame_begin(&device, &queue);
        {
            let mut enc = device.create_command_encoder(&Default::default());
            {
                let mut cp = enc.begin_compute_pass(&wgpu::ComputePassDescriptor {
                    label: Some("rt.dispatch"),
                    timestamp_writes: None,
                });
                cp.set_pipeline(&cpipe);
                cp.set_bind_group(0, &bg, &[]);
                cp.dispatch_workgroups(1, 1, 1);
            }
            queue.submit([enc.finish()]);
        }
        controller.on_frame_end();

        let bytes = controller.take_capture(cid).unwrap().unwrap();
        let json_len = u32::from_le_bytes(bytes[11..15].try_into().unwrap()) as usize;
        let index: Value = serde_json::from_slice(&bytes[19..19 + json_len]).unwrap();
        let bootstrap = index["bootstrap"].as_array().unwrap();

        let vb_pos = bootstrap
            .iter()
            .position(|b| b["create"]["desc"]["label"] == "pre.blas.vb")
            .expect("blas vb in bootstrap");
        let blas_pos = bootstrap
            .iter()
            .position(|b| b["create"]["kind"] == "createBlas")
            .expect("blas in bootstrap");
        let tlas_pos = bootstrap
            .iter()
            .position(|b| b["create"]["kind"] == "createTlas")
            .expect("tlas in bootstrap");

        assert!(vb_pos < blas_pos, "geometry VB must precede createBlas");
        assert!(
            blas_pos < tlas_pos,
            "createBlas must precede createTlas even when TLAS was allocated earlier!"
        );
        assert_eq!(
            bootstrap[blas_pos]["create"]["build"]["geometries"][0]["vertexStride"],
            12
        );
        assert_eq!(
            bootstrap[tlas_pos]["create"]["build"]["instances"][0]["customIndex"],
            7
        );
    }

    fn bytemuck_f32s(vals: &[f32]) -> Vec<u8> {
        let mut out = Vec::with_capacity(vals.len() * 4);
        for v in vals {
            out.extend_from_slice(&v.to_le_bytes());
        }
        out
    }
}
