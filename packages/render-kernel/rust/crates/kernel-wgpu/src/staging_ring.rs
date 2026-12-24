//! Per-frame dynamic GPU buffer upload coalescing & persistent mapped staging ring.
//!
//! `wgpu::Queue::write_buffer` allocates a fresh HAL `StagingBuffer` (`MTLBuffer` /
//! `ID3D12Resource` / `VkBuffer`) and activates `wgpu-core`'s separate `PendingWrites`
//! command buffer on every call. Coalescing all per-frame dynamic updates (`frame_uniforms`,
//! dirty `scene_objects` rows, `instance_batches`, `scene_lights`, `skin_joints`,
//! `instance_rows`, and dirty material UBOs) into a single pre-mapped `MAP_WRITE | COPY_SRC`
//! ring slot copied at the head of the frame's `CommandEncoder` eliminates 50-200+ transient
//! buffer allocations and the extra per-frame `PendingWrites` submission.

#[cfg(not(target_arch = "wasm32"))]
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};

#[cfg(not(target_arch = "wasm32"))]
const RING_SLOTS: usize = 4;
const MIN_RING_SLOT_BYTES: u64 = 256 * 1024;
const MAX_RING_SLOT_BYTES: u64 = 4 * 1024 * 1024;
const MAX_RETAINED_PENDING_COPIES: usize = 256;

struct PendingBufferCopy {
    dst: wgpu::Buffer,
    dst_offset: u64,
    src_offset: u64,
    len: u64,
}

#[cfg(not(target_arch = "wasm32"))]
struct StagingRingSlot {
    buffer: wgpu::Buffer,
    capacity: u64,
    mapped: Arc<AtomicBool>,
}

/// Coalesces per-frame dynamic GPU buffer writes into a single recycled staging copy batch.
#[derive(Default)]
pub struct FrameUploadStaging {
    pending_bytes: Vec<u8>,
    pending_copies: Vec<PendingBufferCopy>,
    #[cfg(not(target_arch = "wasm32"))]
    slots: Vec<StagingRingSlot>,
    #[cfg(not(target_arch = "wasm32"))]
    pending_remap_slot: Option<usize>,
    fallback_buf: Option<wgpu::Buffer>,
    fallback_cap: u64,
    batch_fallback_offset: u64,
}

#[inline]
pub(crate) fn align4_len(len: usize) -> usize {
    (len + 3) & !3
}

impl FrameUploadStaging {
    pub fn new() -> Self {
        Self::default()
    }

    #[inline]
    pub fn is_empty(&self) -> bool {
        self.pending_copies.is_empty()
    }

    #[inline]
    pub fn pending_bytes_len(&self) -> usize {
        self.pending_bytes.len()
    }

    #[inline]
    pub fn pending_copy_count(&self) -> usize {
        self.pending_copies.len()
    }

    /// Clears staged CPU upload buffers and shrinks back to the steady-state ceiling after
    /// >4 MiB initial-load bursts so transient bulk uploads do not permanently pin host memory.
    fn reset_pending(&mut self) {
        self.pending_bytes.clear();
        if self.pending_bytes.capacity() > MAX_RING_SLOT_BYTES as usize {
            self.pending_bytes.shrink_to(MAX_RING_SLOT_BYTES as usize);
        }
        self.pending_copies.clear();
        if self.pending_copies.capacity() > MAX_RETAINED_PENDING_COPIES {
            self.pending_copies.shrink_to(MAX_RETAINED_PENDING_COPIES);
        }
    }

    /// Stages `data` for copy into `dst` at `dst_offset` (must be 4-byte aligned).
    /// Non-4-byte-aligned lengths are zero-padded to `COPY_BUFFER_ALIGNMENT` (4 bytes).
    pub fn push(&mut self, dst: &wgpu::Buffer, dst_offset: u64, data: &[u8]) {
        if data.is_empty() {
            return;
        }
        debug_assert_eq!(dst_offset % 4, 0, "dst_offset must be 4-byte aligned");
        let src_offset = self.pending_bytes.len() as u64;
        self.pending_bytes.extend_from_slice(data);
        let pad = (4 - (data.len() & 3)) & 3;
        if pad != 0 {
            self.pending_bytes.resize(self.pending_bytes.len() + pad, 0);
        }
        let aligned_len = (data.len() + pad) as u64;
        self.pending_copies.push(PendingBufferCopy {
            dst: dst.clone(),
            dst_offset,
            src_offset,
            len: aligned_len,
        });
    }

    /// Resets the per-batch fallback staging cursor after the batch submits.
    pub fn reset_batch(&mut self) {
        self.batch_fallback_offset = 0;
    }

    /// Discards any un-encoded staged writes and resets the per-batch cursor on abnormal batch
    /// abort without issuing GPU writes (authoritative scene caches are invalidated instead).
    pub fn discard_batch(&mut self) {
        self.reset_pending();
        self.batch_fallback_offset = 0;
    }

    /// Encodes all staged writes into `encoder` before render/compute passes begin.
    /// Returns the ring slot index (if a mapped ring slot was used) which MUST be passed to
    /// [`Self::finish_submit`] immediately after `queue.submit(...)` (or on early error exit)
    /// so the slot is re-mapped for future frames.
    pub fn encode_into(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        encoder: &mut wgpu::CommandEncoder,
    ) -> Option<usize> {
        self.encode_into_batched(device, queue, encoder, false, None)
    }

    /// Variant of [`Self::encode_into`] that preserves earlier sub-frames' staged uploads in the
    /// same frame batch by advancing a bump cursor within `fallback_buf` instead of overwriting
    /// offset 0 before `queue.submit(...)`.
    pub fn encode_into_batched(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        encoder: &mut wgpu::CommandEncoder,
        batched: bool,
        deferred_buffers: Option<&mut Vec<wgpu::Buffer>>,
    ) -> Option<usize> {
        if self.pending_copies.is_empty() {
            self.reset_pending();
            return None;
        }
        let total_len = self.pending_bytes.len() as u64;

        #[cfg(not(target_arch = "wasm32"))]
        if !batched {
            if let Some(abandoned) = self.pending_remap_slot.take() {
                self.finish_submit(Some(abandoned));
            }
        }

        #[cfg(not(target_arch = "wasm32"))]
        if total_len <= MAX_RING_SLOT_BYTES {
            if let Some(slot_idx) = self.acquire_mapped_slot(device, total_len) {
                let mapped_ok = {
                    let slot = &self.slots[slot_idx];
                    match slot.buffer.slice(0..total_len).get_mapped_range_mut() {
                        Ok(mut view) => {
                            view.copy_from_slice(&self.pending_bytes);
                            drop(view);
                            slot.buffer.unmap();
                            slot.mapped.store(false, Ordering::Release);
                            for copy in &self.pending_copies {
                                encoder.copy_buffer_to_buffer(
                                    &slot.buffer,
                                    copy.src_offset,
                                    &copy.dst,
                                    copy.dst_offset,
                                    copy.len,
                                );
                            }
                            true
                        }
                        Err(_) => {
                            slot.mapped.store(false, Ordering::Release);
                            false
                        }
                    }
                };
                if mapped_ok {
                    self.reset_pending();
                    if !batched {
                        self.pending_remap_slot = Some(slot_idx);
                    }
                    return Some(slot_idx);
                }
            }
        }

        // Fallback (wasm32, rare >4 MiB initial bulk upload, or all 4 ring slots in flight):
        // coalesce all pending writes into a single queue.write_buffer + copy_buffer_to_buffer.
        // Inside a frame batch, advance `batch_fallback_offset` so earlier sub-frames' staged
        // slices in `fallback_buf` remain intact until `queue.submit(...)` runs on batch end.
        let base_offset = if batched { self.batch_fallback_offset } else { 0 };
        let end_offset = base_offset.saturating_add(total_len);
        if end_offset <= MAX_RING_SLOT_BYTES {
            if base_offset == 0 && (self.fallback_buf.is_none() || self.fallback_cap < end_offset) {
                if let Some(old) = self.fallback_buf.take() {
                    if let Some(list) = deferred_buffers {
                        list.push(old);
                    } else {
                        old.destroy();
                    }
                }
                let cap = end_offset
                    .next_power_of_two()
                    .clamp(MIN_RING_SLOT_BYTES, MAX_RING_SLOT_BYTES);
                self.fallback_buf = Some(device.create_buffer(&wgpu::BufferDescriptor {
                    label: Some("kernel.frame-upload.fallback"),
                    size: cap,
                    usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::COPY_SRC,
                    mapped_at_creation: false,
                }));
                self.fallback_cap = cap;
            }
            if let Some(src) = self
                .fallback_buf
                .as_ref()
                .filter(|_| self.fallback_cap >= end_offset)
            {
                queue.write_buffer(src, base_offset, &self.pending_bytes);
                for copy in &self.pending_copies {
                    encoder.copy_buffer_to_buffer(
                        src,
                        base_offset + copy.src_offset,
                        &copy.dst,
                        copy.dst_offset,
                        copy.len,
                    );
                }
                if batched {
                    self.batch_fallback_offset = (end_offset + 3) & !3;
                }
            } else {
                // Earlier sub-frames in this batch already referenced `fallback_buf`; allocate a
                // transient buffer so we neither destroy nor overwrite an in-flight staging slice.
                let transient = device.create_buffer(&wgpu::BufferDescriptor {
                    label: Some("kernel.frame-upload.batch-overflow"),
                    size: total_len,
                    usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::COPY_SRC,
                    mapped_at_creation: false,
                });
                queue.write_buffer(&transient, 0, &self.pending_bytes);
                for copy in &self.pending_copies {
                    encoder.copy_buffer_to_buffer(
                        &transient,
                        copy.src_offset,
                        &copy.dst,
                        copy.dst_offset,
                        copy.len,
                    );
                }
            }
        } else {
            let transient = device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("kernel.frame-upload.burst"),
                size: total_len,
                usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::COPY_SRC,
                mapped_at_creation: false,
            });
            queue.write_buffer(&transient, 0, &self.pending_bytes);
            for copy in &self.pending_copies {
                encoder.copy_buffer_to_buffer(
                    &transient,
                    copy.src_offset,
                    &copy.dst,
                    copy.dst_offset,
                    copy.len,
                );
            }
        }

        self.reset_pending();
        None
    }

    /// Requests asynchronous re-mapping of the ring slot used by the just-submitted encoder.
    pub fn finish_submit(&mut self, slot_idx: Option<usize>) {
        #[cfg(not(target_arch = "wasm32"))]
        if let Some(idx) = slot_idx {
            if self.pending_remap_slot == Some(idx) {
                self.pending_remap_slot = None;
            }
            if let Some(slot) = self.slots.get(idx) {
                let flag = Arc::clone(&slot.mapped);
                slot.buffer
                    .slice(..)
                    .map_async(wgpu::MapMode::Write, move |res| {
                        if res.is_ok() {
                            flag.store(true, Ordering::Release);
                        }
                    });
            }
        }
        #[cfg(target_arch = "wasm32")]
        let _ = slot_idx;
    }

    /// Drains any staged writes via `queue.write_buffer` when a frame exits before encoding
    /// (for example when the swapchain is occluded/suspended), guaranteeing no stale buffer
    /// references are retained across frames and no dirty updates are lost.
    pub fn flush_via_queue(&mut self, queue: &wgpu::Queue) {
        if self.pending_copies.is_empty() {
            self.reset_pending();
            return;
        }
        for copy in self.pending_copies.drain(..) {
            let start = copy.src_offset as usize;
            let end = start + copy.len as usize;
            queue.write_buffer(&copy.dst, copy.dst_offset, &self.pending_bytes[start..end]);
        }
        self.reset_pending();
    }

    /// Drops and destroys all ring & fallback GPU buffers (used on device recovery or trim).
    pub fn clear_and_destroy(&mut self) {
        self.pending_bytes.clear();
        self.pending_bytes.shrink_to_fit();
        self.pending_copies.clear();
        self.pending_copies.shrink_to_fit();
        #[cfg(not(target_arch = "wasm32"))]
        {
            self.pending_remap_slot = None;
            for slot in self.slots.drain(..) {
                if slot.mapped.load(Ordering::Acquire) {
                    slot.buffer.unmap();
                }
                slot.buffer.destroy();
            }
        }
        if let Some(buf) = self.fallback_buf.take() {
            buf.destroy();
        }
        self.fallback_cap = 0;
    }

    #[cfg(not(target_arch = "wasm32"))]
    fn acquire_mapped_slot(&mut self, device: &wgpu::Device, needed: u64) -> Option<usize> {
        let mut ready = self
            .slots
            .iter()
            .position(|s| s.mapped.load(Ordering::Acquire));
        if ready.is_none() && !self.slots.is_empty() {
            let _ = device.poll(wgpu::PollType::Poll);
            ready = self
                .slots
                .iter()
                .position(|s| s.mapped.load(Ordering::Acquire));
        }
        if let Some(idx) = ready {
            if self.slots[idx].capacity < needed {
                let cap = needed
                    .next_power_of_two()
                    .clamp(MIN_RING_SLOT_BYTES, MAX_RING_SLOT_BYTES);
                let old = &self.slots[idx];
                if old.mapped.load(Ordering::Acquire) {
                    old.buffer.unmap();
                }
                old.buffer.destroy();
                self.slots[idx] = Self::alloc_mapped_slot(device, cap, idx);
            }
            return Some(idx);
        }
        if self.slots.len() < RING_SLOTS {
            let cap = needed
                .next_power_of_two()
                .clamp(MIN_RING_SLOT_BYTES, MAX_RING_SLOT_BYTES);
            let idx = self.slots.len();
            self.slots.push(Self::alloc_mapped_slot(device, cap, idx));
            return Some(idx);
        }
        None
    }

    #[cfg(not(target_arch = "wasm32"))]
    fn alloc_mapped_slot(device: &wgpu::Device, capacity: u64, idx: usize) -> StagingRingSlot {
        let label = format!("kernel.frame-upload.ring.{idx}");
        let buffer = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some(&label),
            size: capacity,
            usage: wgpu::BufferUsages::MAP_WRITE | wgpu::BufferUsages::COPY_SRC,
            mapped_at_creation: true,
        });
        StagingRingSlot {
            buffer,
            capacity,
            mapped: Arc::new(AtomicBool::new(true)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn align4_len_pads_to_webgpu_copy_alignment() {
        assert_eq!(align4_len(0), 0);
        assert_eq!(align4_len(1), 4);
        assert_eq!(align4_len(3), 4);
        assert_eq!(align4_len(4), 4);
        assert_eq!(align4_len(5), 8);
        assert_eq!(align4_len(64), 64);
    }

    #[test]
    fn empty_staging_reports_empty_and_clear_is_idempotent() {
        let mut s = FrameUploadStaging::new();
        assert!(s.is_empty());
        assert_eq!(s.pending_bytes_len(), 0);
        assert_eq!(s.pending_copy_count(), 0);
        s.clear_and_destroy();
        assert!(s.is_empty());
    }

    #[test]
    fn reset_pending_shrinks_burst_capacity_and_preserves_steady_state() {
        let mut s = FrameUploadStaging::new();

        // Steady-state capacity (<= 4 MiB) is retained without reallocating.
        s.pending_bytes.resize(1024 * 1024, 0xAB);
        let steady_cap = s.pending_bytes.capacity();
        s.reset_pending();
        assert_eq!(s.pending_bytes.len(), 0);
        assert_eq!(s.pending_bytes.capacity(), steady_cap);

        // Post-burst (> 4 MiB, e.g. initial scene load) shrinks back to the 4 MiB ceiling.
        s.pending_bytes.resize((MAX_RING_SLOT_BYTES as usize) + 2 * 1024 * 1024, 0xCD);
        assert!(s.pending_bytes.capacity() > MAX_RING_SLOT_BYTES as usize);
        s.reset_pending();
        assert_eq!(s.pending_bytes.len(), 0);
        assert!(
            s.pending_bytes.capacity() <= MAX_RING_SLOT_BYTES as usize,
            "burst capacity {} must shrink to <= {} bytes",
            s.pending_bytes.capacity(),
            MAX_RING_SLOT_BYTES
        );

        // Full teardown releases all retained host memory.
        s.clear_and_destroy();
        assert_eq!(s.pending_bytes.capacity(), 0);
        assert_eq!(s.pending_copies.capacity(), 0);
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn staging_ring_coalesces_and_recycles_across_multiple_frames_on_gpu() {
        let instance = wgpu::Instance::new(wgpu::InstanceDescriptor::new_without_display_handle());
        let Ok(adapter) = pollster::block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
            power_preference: wgpu::PowerPreference::HighPerformance,
            compatible_surface: None,
            force_fallback_adapter: false,
            ..Default::default()
        })) else {
            return;
        };
        let Ok((device, queue)) =
            pollster::block_on(adapter.request_device(&wgpu::DeviceDescriptor::default()))
        else {
            return;
        };

        let dst_a = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("test.dst_a"),
            size: 64,
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::COPY_SRC,
            mapped_at_creation: false,
        });
        let dst_b = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("test.dst_b"),
            size: 64,
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::COPY_SRC,
            mapped_at_creation: false,
        });
        let readback = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("test.readback"),
            size: 64,
            usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });

        let mut staging = FrameUploadStaging::new();
        // Run 6 frames (> RING_SLOTS = 4) to exercise slot creation, recycling, and coalescing.
        for frame in 1u32..=6 {
            let mut a_bytes = [0u8; 16];
            a_bytes[0..4].copy_from_slice(&frame.to_le_bytes());
            let mut b_bytes = [0u8; 12];
            b_bytes[0..4].copy_from_slice(&(frame * 100).to_le_bytes());
            // Also test non-4-byte-aligned payload padding (5 bytes -> padded to 8).
            let c_bytes = [frame as u8, 1, 2, 3, 4];

            staging.push(&dst_a, 0, &a_bytes);
            staging.push(&dst_b, 16, &b_bytes);
            staging.push(&dst_a, 32, &c_bytes);
            assert_eq!(staging.pending_copy_count(), 3);

            let mut encoder =
                device.create_command_encoder(&wgpu::CommandEncoderDescriptor::default());
            let slot = staging.encode_into(&device, &queue, &mut encoder);
            assert!(slot.is_some(), "expected mapped ring slot on frame {frame}");
            assert!(staging.is_empty());

            if frame == 6 {
                encoder.copy_buffer_to_buffer(&dst_a, 0, &readback, 0, 40);
                encoder.copy_buffer_to_buffer(&dst_b, 16, &readback, 40, 12);
            }
            let sub = queue.submit(std::iter::once(encoder.finish()));
            staging.finish_submit(slot);
            let _ = device.poll(wgpu::PollType::Wait {
                submission_index: Some(sub),
                timeout: None,
            });
        }
        assert!(
            staging.slots.len() <= RING_SLOTS,
            "ring slot count must stay bounded"
        );

        let done = Arc::new(AtomicBool::new(false));
        let done_cb = Arc::clone(&done);
        readback.slice(..).map_async(wgpu::MapMode::Read, move |r| {
            assert!(r.is_ok());
            done_cb.store(true, Ordering::Release);
        });
        let _ = device.poll(wgpu::PollType::wait_indefinitely());
        assert!(done.load(Ordering::Acquire));
        {
            let data = readback
                .slice(..)
                .get_mapped_range()
                .expect("mapped readback buffer");
            assert_eq!(u32::from_le_bytes(data[0..4].try_into().unwrap()), 6);
            assert_eq!(&data[32..37], &[6, 1, 2, 3, 4]);
            assert_eq!(u32::from_le_bytes(data[40..44].try_into().unwrap()), 600);
        }
        readback.unmap();
        staging.clear_and_destroy();
        assert!(staging.slots.is_empty());
    }
}
