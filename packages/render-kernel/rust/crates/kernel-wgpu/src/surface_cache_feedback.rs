//! Surface Cache GPU feedback buffer decoding, priority weighting, and
//! non-blocking 4-slot readback ring owned by `SurfaceCacheState`.

use super::{
    CardOwner, SurfaceCacheState, SC_FEEDBACK_COMPACTED_BYTES, SC_FEEDBACK_MAX_READBACK_BUFFERS,
    SC_FEEDBACK_RAW_BYTES, SC_FEEDBACK_UNIQUE_ELEMENTS, SC_MAX_RES_LEVEL, SC_MIN_RES_LEVEL,
    SC_REALLOC_DISTANCE_PENALTY_M,
};
use crate::executor::create_traceable_buffer;
use std::sync::{
    atomic::{AtomicU8, Ordering},
    Arc,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct DecodedFeedbackEntry {
    pub card_idx: u32,
    pub desired_res_level: u32,
    pub local_px: u32,
    pub local_py: u32,
    pub hits: u32,
}

/// Decodes the compacted GPU feedback buffer laid out by `feedback-compact.wgsl`:
/// `[0]=compacted_count`, `[1]=raw_total`, `[2+2*i]=packed_a`, `[3+2*i]=packed_b`.
pub(crate) fn decode_feedback_compacted(words: &[u32]) -> (u32, Vec<DecodedFeedbackEntry>) {
    if words.len() < 2 {
        return (0, Vec::new());
    }
    let max_entries = ((words.len() - 2) / 2).min(SC_FEEDBACK_UNIQUE_ELEMENTS);
    let count = (words[0] as usize).min(max_entries);
    let raw_total = words[1];
    let mut out = Vec::with_capacity(count);
    for i in 0..count {
        let packed_a = words[2 + i * 2];
        let packed_b = words[3 + i * 2];
        let card_idx = packed_a & 0x00FF_FFFF;
        let desired_res_level = ((packed_a >> 24) & 0xFF).clamp(SC_MIN_RES_LEVEL, SC_MAX_RES_LEVEL);
        let local_px = packed_b & 0xFF;
        let local_py = (packed_b >> 8) & 0xFF;
        let hits = (packed_b >> 16) & 0xFFFF;
        out.push(DecodedFeedbackEntry {
            card_idx,
            desired_res_level,
            local_px,
            local_py,
            hits,
        });
    }
    (raw_total, out)
}

/// Priority distance in SI meters for feedback-driven hi-res upgrades: placed behind locked
/// low-res allocations by `+SC_REALLOC_DISTANCE_PENALTY_M` (`+25 m`) plus an additional penalty
/// up to `+25 m` weighted by `(1 - hits / raw_total)` so heavily sampled pages upgrade first.
pub(crate) fn feedback_priority_distance(card_dist_m: f32, hits: u32, raw_total: u32) -> f32 {
    let frac = if raw_total > 0 {
        (hits as f32 / raw_total as f32).clamp(0.0, 1.0)
    } else {
        0.0
    };
    card_dist_m
        + SC_REALLOC_DISTANCE_PENALTY_M
        + SC_REALLOC_DISTANCE_PENALTY_M * (1.0 - frac)
}

pub(super) enum FeedbackReadbackSlotState {
    Free,
    Copied,
    /// `0` = pending, `1` = mapped ok, `2` = failed.
    Mapping(Arc<AtomicU8>),
}

pub(super) struct FeedbackReadbackSlot {
    pub(super) staging_buf: wgpu::Buffer,
    pub(super) state: FeedbackReadbackSlotState,
    pub(super) frame_id: u64,
    pub(super) card_index_map: Vec<(CardOwner, usize)>,
}

impl SurfaceCacheState {
    pub(super) fn ensure_feedback_buffers(&mut self, device: &wgpu::Device) -> bool {
        if self.feedback_raw_buf.is_some()
            && self.feedback_compacted_buf.is_some()
            && self.feedback_readback_ring.len() == SC_FEEDBACK_MAX_READBACK_BUFFERS
        {
            return false;
        }
        if self.feedback_raw_buf.is_none() {
            self.feedback_raw_buf = Some(create_traceable_buffer(
                device,
                &wgpu::BufferDescriptor {
                    label: Some("kernel.sc.feedback_raw"),
                    size: SC_FEEDBACK_RAW_BYTES,
                    usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
                    mapped_at_creation: false,
                },
            ));
        }
        if self.feedback_compacted_buf.is_none() {
            self.feedback_compacted_buf = Some(create_traceable_buffer(
                device,
                &wgpu::BufferDescriptor {
                    label: Some("kernel.sc.feedback_compacted"),
                    size: SC_FEEDBACK_COMPACTED_BYTES,
                    usage: wgpu::BufferUsages::STORAGE
                        | wgpu::BufferUsages::COPY_SRC
                        | wgpu::BufferUsages::COPY_DST,
                    mapped_at_creation: false,
                },
            ));
        }
        while self.feedback_readback_ring.len() < SC_FEEDBACK_MAX_READBACK_BUFFERS {
            let idx = self.feedback_readback_ring.len();
            let staging_buf = device.create_buffer(&wgpu::BufferDescriptor {
                label: Some(&format!("kernel.sc.feedback_readback.{idx}")),
                size: SC_FEEDBACK_COMPACTED_BYTES,
                usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            });
            self.feedback_readback_ring.push(FeedbackReadbackSlot {
                staging_buf,
                state: FeedbackReadbackSlotState::Free,
                frame_id: 0,
                card_index_map: Vec::new(),
            });
        }
        true
    }

    /// Encodes a non-blocking GPU->staging copy of the compacted feedback buffer into a free slot
    /// of the 4-slot (`SC_FEEDBACK_MAX_READBACK_BUFFERS = 4`) ring. Silently skips if all slots are busy.
    pub fn encode_feedback_readback(&mut self, encoder: &mut wgpu::CommandEncoder) {
        let Some(compacted) = self.feedback_compacted_buf.as_ref() else {
            return;
        };
        if self.feedback_card_index_map.is_empty() {
            return;
        }
        let Some(slot) = self
            .feedback_readback_ring
            .iter_mut()
            .find(|s| matches!(s.state, FeedbackReadbackSlotState::Free))
        else {
            return;
        };
        encoder.copy_buffer_to_buffer(compacted, 0, &slot.staging_buf, 0, SC_FEEDBACK_COMPACTED_BYTES);
        slot.frame_id = self.frame_counter;
        slot.card_index_map.clear();
        slot.card_index_map
            .extend_from_slice(&self.feedback_card_index_map);
        slot.state = FeedbackReadbackSlotState::Copied;
    }

    /// Resets any feedback readback slots copied into an aborted/unsubmitted command buffer back
    /// to `Free` and clears unsubmitted pending captures so aborted batches cannot exhaust the
    /// 4-slot feedback readback ring.
    pub(crate) fn abort_pending_feedback_copies(&mut self) {
        for slot in &mut self.feedback_readback_ring {
            if matches!(slot.state, FeedbackReadbackSlotState::Copied) {
                slot.state = FeedbackReadbackSlotState::Free;
                slot.card_index_map.clear();
            }
        }
        self.pending_captures.clear();
    }

    /// Initiates async `map_async(Read)` on any feedback readback slot copied in the just-submitted
    /// command buffer(s). Must be called right after `queue.submit(...)`.
    pub fn after_feedback_submit(&mut self) {
        for slot in &mut self.feedback_readback_ring {
            if matches!(slot.state, FeedbackReadbackSlotState::Copied) {
                let flag = Arc::new(AtomicU8::new(0));
                let flag_cb = Arc::clone(&flag);
                slot.staging_buf
                    .slice(..)
                    .map_async(wgpu::MapMode::Read, move |res| {
                        flag_cb.store(if res.is_ok() { 1 } else { 2 }, Ordering::Release);
                    });
                slot.state = FeedbackReadbackSlotState::Mapping(flag);
            }
        }
    }

    /// Non-blocking poll of the 4-slot feedback readback ring:
    /// drains all completed readbacks, retains ONLY the newest ready frame, and returns its decoded
    /// entries plus that frame's `card_index_map`.
    pub(super) fn consume_latest_feedback_readback(
        &mut self,
        device: &wgpu::Device,
    ) -> Option<(u32, Vec<DecodedFeedbackEntry>, Vec<(CardOwner, usize)>)> {
        if self.feedback_readback_ring.is_empty() {
            return None;
        }
        let _ = device.poll(wgpu::PollType::Poll);
        let mut best_slot: Option<usize> = None;
        let mut best_frame: u64 = 0;
        let mut ready_indices: Vec<usize> = Vec::new();
        for (i, slot) in self.feedback_readback_ring.iter_mut().enumerate() {
            let status = match &slot.state {
                FeedbackReadbackSlotState::Mapping(flag) => flag.load(Ordering::Acquire),
                _ => 0,
            };
            if status == 1 {
                ready_indices.push(i);
                if best_slot.is_none() || slot.frame_id >= best_frame {
                    best_slot = Some(i);
                    best_frame = slot.frame_id;
                }
            } else if status == 2 {
                slot.state = FeedbackReadbackSlotState::Free;
                slot.card_index_map.clear();
            }
        }
        let mut result = None;
        for idx in ready_indices {
            let slot = &mut self.feedback_readback_ring[idx];
            if Some(idx) == best_slot {
                if let Ok(mapped) = slot.staging_buf.slice(..).get_mapped_range() {
                    let words: Vec<u32> = mapped
                        .chunks_exact(4)
                        .map(|c| u32::from_le_bytes([c[0], c[1], c[2], c[3]]))
                        .collect();
                    drop(mapped);
                    let (raw_total, entries) = decode_feedback_compacted(&words);
                    let map = std::mem::take(&mut slot.card_index_map);
                    result = Some((raw_total, entries, map));
                }
            } else {
                slot.card_index_map.clear();
            }
            slot.staging_buf.unmap();
            slot.state = FeedbackReadbackSlotState::Free;
        }
        result
    }
}
