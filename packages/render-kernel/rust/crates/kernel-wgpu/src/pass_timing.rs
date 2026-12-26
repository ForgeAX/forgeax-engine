//! GPU pass timing: one timestamp pair per executed pass, resolved once per frame into a
//! mappable buffer. A frame's result is identified by a ticket and polled like a readback.

use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

type MapStatus = Arc<Mutex<Option<Result<(), wgpu::BufferAsyncError>>>>;

pub const PASS_KIND_RASTER: u32 = 0;
pub const PASS_KIND_COMPUTE: u32 = 1;

// This physical pass includes an overlay outside the logical graph's label table.
#[cfg(feature = "vello-gpu")]
pub(crate) const OVERLAY_LABEL_ID: u32 = u32::MAX;
#[cfg(feature = "vello-gpu")]
pub(crate) const OVERLAY_LABEL: &str = "kernel.fullscreen + kernel.ui-compositor.quads";

const TICK_BYTES: u64 = 8;

struct Slot {
    query_set: wgpu::QuerySet,
    resolve: wgpu::Buffer,
    readback: wgpu::Buffer,
    /// `(label id, pass kind)` in execution order; pass `i` owns queries `2i` and `2i + 1`.
    passes: Vec<(u32, u32)>,
    dropped: u32,
    /// 0 while the slot is free.
    ticket: u32,
    map_status: Option<MapStatus>,
}

/// A fixed pool of timing slots, one per frame in flight.
pub struct PassTiming {
    slots: Vec<Slot>,
    max_passes: u32,
    active: Option<usize>,
    pub(super) next_ticket: u32,
    last_ticket: u32,
    period_ns: f32,
}

impl PassTiming {
    pub fn new(
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        max_passes: u32,
        max_frames: u32,
    ) -> Self {
        let max_passes = max_passes.clamp(1, 2048);
        let bytes = u64::from(max_passes) * 2 * TICK_BYTES;
        let slots = (0..max_frames.clamp(1, 8))
            .map(|_| Slot {
                query_set: device.create_query_set(&wgpu::QuerySetDescriptor {
                    label: Some("kernel.pass-timing"),
                    ty: wgpu::QueryType::Timestamp,
                    count: max_passes * 2,
                }),
                resolve: device.create_buffer(&wgpu::BufferDescriptor {
                    label: Some("kernel.pass-timing.resolve"),
                    size: bytes,
                    usage: wgpu::BufferUsages::QUERY_RESOLVE | wgpu::BufferUsages::COPY_SRC,
                    mapped_at_creation: false,
                }),
                readback: device.create_buffer(&wgpu::BufferDescriptor {
                    label: Some("kernel.pass-timing.readback"),
                    size: bytes,
                    usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
                    mapped_at_creation: false,
                }),
                passes: Vec::with_capacity(max_passes as usize),
                dropped: 0,
                ticket: 0,
                map_status: None,
            })
            .collect();
        Self {
            slots,
            max_passes,
            active: None,
            next_ticket: 1,
            last_ticket: 0,
            period_ns: queue.get_timestamp_period(),
        }
    }

    pub fn period_ns(&self) -> f32 {
        self.period_ns
    }

    pub fn max_passes(&self) -> u32 {
        self.max_passes
    }

    /// Claims a free slot for the frame being encoded; the frame goes untimed when none is free.
    pub fn begin_frame(&mut self) {
        self.last_ticket = 0;
        self.active = self.slots.iter().position(|slot| slot.ticket == 0);
        if let Some(index) = self.active {
            let slot = &mut self.slots[index];
            slot.passes.clear();
            slot.dropped = 0;
        }
    }

    /// Reserves the timestamp pair of the next pass; returns its query set and first index.
    pub fn pass_writes(&mut self, label_id: u32, kind: u32) -> Option<(wgpu::QuerySet, u32)> {
        let slot = &mut self.slots[self.active?];
        if slot.passes.len() as u32 >= self.max_passes {
            slot.dropped += 1;
            return None;
        }
        let first = slot.passes.len() as u32 * 2;
        slot.passes.push((label_id, kind));
        Some((slot.query_set.clone(), first))
    }

    /// Resolves the frame's queries into the slot's readback buffer.
    pub fn resolve(&mut self, encoder: &mut wgpu::CommandEncoder) {
        let Some(index) = self.active else {
            return;
        };
        let slot = &self.slots[index];
        let count = slot.passes.len() as u32 * 2;
        if count == 0 {
            return;
        }
        encoder.resolve_query_set(&slot.query_set, 0..count, &slot.resolve, 0);
        encoder.copy_buffer_to_buffer(
            &slot.resolve,
            0,
            &slot.readback,
            0,
            u64::from(count) * TICK_BYTES,
        );
    }

    /// Releases an in-progress slot without mapping when a batched frame is aborted before submit.
    pub fn abandon_frame(&mut self) {
        self.active = None;
    }

    /// Starts mapping the submitted frame's result and makes its ticket the latest one.
    pub fn after_submit(&mut self) {
        let Some(index) = self.active.take() else {
            return;
        };
        let slot = &mut self.slots[index];
        if slot.passes.is_empty() && slot.dropped == 0 {
            return;
        }
        slot.ticket = self.next_ticket;
        self.next_ticket = self.next_ticket.wrapping_add(1).max(1);
        self.last_ticket = slot.ticket;
        if slot.passes.is_empty() {
            return;
        }
        let status: MapStatus = Arc::new(Mutex::new(None));
        let status_cb = Arc::clone(&status);
        let bytes = slot.passes.len() as u64 * 2 * TICK_BYTES;
        slot.readback
            .slice(..bytes)
            .map_async(wgpu::MapMode::Read, move |res| {
                if let Ok(mut guard) = status_cb.lock() {
                    *guard = Some(res);
                }
            });
        slot.map_status = Some(status);
    }

    /// The ticket of the frame submitted last, or 0 when it was not timed. Read once per frame.
    pub fn take_last_ticket(&mut self) -> u32 {
        std::mem::take(&mut self.last_ticket)
    }

    /// Returns `[dropped, label, kind, begin, end, ...]` for a ticket, or `None` while its map
    /// is outstanding. The slot is freed once it yields a result or an error.
    pub fn poll(&mut self, ticket: u32) -> Result<Option<Vec<u64>>, String> {
        let index = self
            .slots
            .iter()
            .position(|slot| slot.ticket == ticket && ticket != 0)
            .ok_or_else(|| format!("pass timing ticket {ticket} is not live"))?;
        let slot = &mut self.slots[index];
        let mut out = Vec::with_capacity(1 + slot.passes.len() * 4);
        out.push(u64::from(slot.dropped));
        if let Some(status) = slot.map_status.as_ref() {
            let Some(mapped) = status.lock().ok().and_then(|mut guard| guard.take()) else {
                return Ok(None);
            };
            slot.map_status = None;
            if let Err(error) = mapped {
                slot.ticket = 0;
                return Err(format!("pass timing map failed: {error}"));
            }
            let bytes = slot.passes.len() as u64 * 2 * TICK_BYTES;
            let view = match slot.readback.slice(..bytes).get_mapped_range() {
                Ok(view) => view,
                Err(error) => {
                    slot.readback.unmap();
                    slot.ticket = 0;
                    return Err(format!("pass timing mapped range failed: {error}"));
                }
            };
            for (i, (label, kind)) in slot.passes.iter().enumerate() {
                let tick = |query: usize| {
                    let at = query * TICK_BYTES as usize;
                    let mut raw = [0u8; 8];
                    raw.copy_from_slice(&view[at..at + 8]);
                    u64::from_le_bytes(raw)
                };
                out.extend([u64::from(*label), u64::from(*kind), tick(i * 2), tick(i * 2 + 1)]);
            }
            drop(view);
            slot.readback.unmap();
        }
        slot.ticket = 0;
        Ok(Some(out))
    }

    /// Frees a ticket whose result is not wanted.
    pub fn release(&mut self, ticket: u32) {
        if ticket == 0 {
            return;
        }
        if let Some(slot) = self.slots.iter_mut().find(|slot| slot.ticket == ticket) {
            if slot.map_status.take().is_some() {
                slot.readback.unmap();
            }
            slot.ticket = 0;
        }
    }
}

/// Render-thread tracker that recycles async `PassTiming` tickets across pipelined frames
/// and serializes the latest resolved frame into the exact `gpu.mjs timing` schema `1.0` JSON.
/// Zero-cost when `capacity == 0` (disabled by default).
#[cfg(not(target_arch = "wasm32"))]
#[derive(Default)]
pub struct NativePassTimingTracker {
    labels: Vec<String>,
    capacity: u32,
    pending: VecDeque<(u32, u64)>,
    latest_json: Option<String>,
}

#[cfg(not(target_arch = "wasm32"))]
impl NativePassTimingTracker {
    pub fn set_labels(&mut self, labels: Vec<String>) {
        self.labels = labels;
    }

    pub fn enable(
        &mut self,
        executor: &mut crate::executor::WgpuKernelExecutor,
        max_passes: u32,
        max_frames: u32,
    ) -> bool {
        self.pending.clear();
        self.latest_json = None;
        if max_passes == 0 {
            self.capacity = 0;
            executor.disable_pass_timing();
            return false;
        }
        if executor.enable_pass_timing(max_passes, max_frames.clamp(1, 8)) {
            self.capacity = max_passes.clamp(1, 2048);
            true
        } else {
            self.capacity = 0;
            false
        }
    }

    pub fn reset(&mut self) {
        self.pending.clear();
        self.latest_json = None;
        self.capacity = 0;
    }

    pub fn on_frame_executed(
        &mut self,
        executor: &mut crate::executor::WgpuKernelExecutor,
        frame_id: u64,
        device_generation: u64,
        backend_kind: &str,
    ) {
        if self.capacity == 0 {
            return;
        }
        let ticket = executor.take_pass_timing_ticket();
        if ticket != 0 {
            while self.pending.len() >= 8 {
                if let Some((old_ticket, _)) = self.pending.pop_front() {
                    executor.release_pass_timing(old_ticket);
                }
            }
            self.pending.push_back((ticket, frame_id));
        }
        self.poll_pending(executor, device_generation, backend_kind);
    }

    pub fn take_latest_json(
        &mut self,
        executor: &mut crate::executor::WgpuKernelExecutor,
        device_generation: u64,
        backend_kind: &str,
    ) -> String {
        if self.capacity == 0 {
            return String::new();
        }
        self.poll_pending(executor, device_generation, backend_kind);
        if self.latest_json.is_none() && !self.pending.is_empty() {
            executor.poll_device_sync();
            self.poll_pending(executor, device_generation, backend_kind);
        }
        self.latest_json.take().unwrap_or_default()
    }

    fn poll_pending(
        &mut self,
        executor: &mut crate::executor::WgpuKernelExecutor,
        device_generation: u64,
        backend_kind: &str,
    ) {
        let Some(period_ns) = executor.timestamp_period_ns() else {
            return;
        };
        if !(period_ns.is_finite() && period_ns > 0.0) {
            return;
        }
        while let Some(&(ticket, frame_id)) = self.pending.front() {
            match executor.poll_pass_timing(ticket) {
                Ok(None) => break,
                Ok(Some(raw)) => {
                    self.pending.pop_front();
                    if let Some(json) = format_pass_timing_frame_json(
                        &self.labels,
                        self.capacity,
                        frame_id,
                        device_generation,
                        backend_kind,
                        period_ns,
                        &raw,
                    ) {
                        self.latest_json = Some(json);
                    }
                }
                Err(_) => {
                    self.pending.pop_front();
                }
            }
        }
    }
}

#[cfg(not(target_arch = "wasm32"))]
fn push_json_str(out: &mut String, s: &str) {
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\x08' => out.push_str("\\b"),
            '\x0c' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                use std::fmt::Write as _;
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

#[cfg(not(target_arch = "wasm32"))]
fn format_pass_timing_frame_json(
    labels: &[String],
    pass_capacity: u32,
    frame_id: u64,
    device_generation: u64,
    backend_kind: &str,
    period_ns: f32,
    raw: &[u64],
) -> Option<String> {
    use std::fmt::Write as _;
    let dropped_pass_count = *raw.first()? as u32;
    let period_f64 = f64::from(period_ns);
    let mut passes_json = String::with_capacity(512);
    passes_json.push('[');
    let mut pass_count = 0u32;
    let mut measured_count = 0u32;
    let mut measured_sum_ns = 0.0f64;
    for (idx, chunk) in raw[1..].chunks_exact(4).enumerate() {
        if pass_count > 0 {
            passes_json.push(',');
        }
        pass_count += 1;
        let label_id = chunk[0] as usize;
        let kind = chunk[1] as u32;
        let begin_tick = chunk[2];
        let end_tick = chunk[3];
        let pass_name = labels
            .get(label_id)
            .filter(|s| !s.is_empty())
            .cloned()
            .unwrap_or_else(|| {
                if kind == PASS_KIND_COMPUTE {
                    format!("compute-pass-{label_id}")
                } else {
                    format!("raster-pass-{label_id}")
                }
            });
        #[cfg(feature = "vello-gpu")]
        let pass_name = if label_id == OVERLAY_LABEL_ID as usize && kind == PASS_KIND_RASTER {
            OVERLAY_LABEL
        } else {
            pass_name.as_str()
        };
        let pass_kind = if kind == PASS_KIND_COMPUTE {
            "compute"
        } else {
            "raster"
        };
        passes_json.push_str("{\"passName\":");
        push_json_str(&mut passes_json, &pass_name);
        let _ = write!(
            passes_json,
            ",\"passKind\":\"{pass_kind}\",\"executionIndex\":{idx}"
        );
        if end_tick >= begin_tick {
            let duration_ns = ((end_tick - begin_tick) as f64) * period_f64;
            if duration_ns.is_finite() {
                measured_count += 1;
                measured_sum_ns += duration_ns;
                let _ = write!(
                    passes_json,
                    ",\"status\":\"measured\",\"measurementSource\":\"pass-boundary\",\"beginningTick\":\"{begin_tick}\",\"endTick\":\"{end_tick}\",\"durationNanoseconds\":{duration_ns}}}"
                );
                continue;
            }
        }
        passes_json.push_str(
            ",\"status\":\"unmeasured\",\"reason\":{\"code\":\"inverted-or-nonfinite-ticks\"}}",
        );
    }
    passes_json.push(']');
    let executed_pass_count = pass_count.saturating_add(dropped_pass_count);
    let mut doc = String::with_capacity(passes_json.len() + 256);
    let _ = write!(
        doc,
        "{{\"schemaVersion\":\"1.0\",\"frameId\":{frame_id},\"deviceGeneration\":{device_generation},\"graphGeneration\":0,\"backendKind\":"
    );
    push_json_str(&mut doc, backend_kind);
    let _ = write!(
        doc,
        ",\"timestampPeriodNanoseconds\":{period_f64},\"passCapacity\":{pass_capacity},\"executedPassCount\":{executed_pass_count},\"measuredPassCount\":{measured_count},\"droppedPassCount\":{dropped_pass_count},\"measuredPassNanoseconds\":{measured_sum_ns},\"passes\":{passes_json}}}"
    );
    Some(doc)
}
