//! GPU memory reclamation, transient target trimming, VRAM accounting, shader module budget
//! enforcement, staging flush drainage, and pipeline prewarm helpers for `WgpuKernelExecutor`.

use super::executor_pipelines::{AuxiliaryPrewarmRequest, RenderPrewarmRequest};
use super::executor_types::{NativeTex, PsoEntry, PsoLayoutKind};
#[cfg(not(target_arch = "wasm32"))]
use super::MAX_GPU_SUBMISSIONS_IN_FLIGHT;
use super::{
    apple_autoreleasepool, purge_native_allocator, FrameExecBreakdown, GpuResourceCounts,
    WgpuKernelExecutor,
};
use crate::types::{bytes_per_pixel, decode_format_code, NativeKernelError};
use forgeax_render_kernel_core::planner::{
    PHYS_BEGIN_RENDER_PASS, PHYS_DISPATCH, PHYS_DISPATCH_INDIRECT, PHYS_DRAW, PHYS_DRAW_FULLSCREEN,
    PHYS_DRAW_INDEXED, PHYS_DRAW_INDIRECT, PHYS_DRAW_OCCLUDED, PHYS_END_RENDER_PASS,
    PHYS_ENSURE_POOL_TEX, PHYS_RETIRE_POOL_TEX, PHYS_SET_BIND_GROUP, PHYS_SET_PSO, PHYS_SET_VB,
    TEMP_TEXTURE_TAG_BIT,
};
use forgeax_render_kernel_core::pso::{
    PsoKey, BGL_SLOT_MATERIAL, BGL_SLOT_VIEW, LAYOUT_FAMILY_SCENE_4BGL, PASS_TAG_FORWARD_OPAQUE,
    PASS_TAG_FORWARD_TRANSPARENT, SURFACE_SWAPCHAIN_HANDLE,
};
use std::collections::{HashMap, HashSet};

/// Reusable scratch buffers for `prewarm_stream_pipelines_with_reclaim` so steady-state
/// frames perform zero heap allocations and deduplicate `(pso_words, split_layout_id)` checks
/// inline per render pass.
#[derive(Default)]
pub(crate) struct PrewarmScratch {
    pub(super) jobs: Vec<RenderPrewarmRequest>,
    pub(super) seen_jobs: HashSet<(
        [u32; 4],
        u32,
        u32,
        Vec<wgpu::TextureFormat>,
        Option<wgpu::TextureFormat>,
    )>,
    pub(super) aux_jobs: Vec<AuxiliaryPrewarmRequest>,
    pub(super) seen_aux_jobs: HashSet<AuxiliaryPrewarmRequest>,
    pub(super) active_color_formats: Vec<wgpu::TextureFormat>,
    pub(super) pool_samples: HashMap<u32, u32>,
    pub(super) pool_formats: HashMap<u32, wgpu::TextureFormat>,
    pub(super) seen_split_pass_keys: HashMap<([u32; 4], u32), bool>,
    pub(super) seen_render_pass_keys: HashSet<([u32; 4], u32)>,
}

impl PrewarmScratch {
    #[inline]
    fn clear_frame(&mut self) {
        self.jobs.clear();
        self.seen_jobs.clear();
        self.aux_jobs.clear();
        self.seen_aux_jobs.clear();
        self.active_color_formats.clear();
        self.pool_samples.clear();
        self.pool_formats.clear();
        self.seen_split_pass_keys.clear();
        self.seen_render_pass_keys.clear();
    }
}

/// Cap accumulated `wgpu::Queue::write_*` staging buffers during bulk first-frame uploads
/// (e.g. hundreds of scene textures/meshes before the first render submit) so unified-memory
/// mobile devices stay well below Jetsam limits while steady-state frames never flush early.
const UPLOAD_STAGING_FLUSH_BUDGET_BYTES: u64 = 16 * 1024 * 1024;
#[cfg(any(target_os = "android", target_os = "ios"))]
const ACTIVE_UPLOAD_STAGING_FLUSH_BUDGET_BYTES: u64 = 16 * 1024 * 1024;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
const ACTIVE_UPLOAD_STAGING_FLUSH_BUDGET_BYTES: u64 = 64 * 1024 * 1024;

/// Once destroyed GPU textures/meshes/buffers reach this threshold, trigger a non-blocking
/// `device.poll(Poll)` so wgpu frees completed deferred-destruction resources promptly instead
/// of letting scene-leave teardown accumulate until the next frame submit.
const DESTROY_RECLAIM_BUDGET_BYTES: u64 = 8 * 1024 * 1024;

/// Once cumulative destroyed GPU/upload bytes reach this threshold, ask the OS allocator to
/// release unused heap pages back to the system (critical on iOS/Android unified memory).
const DESTROY_PURGE_BUDGET_BYTES: u64 = 64 * 1024 * 1024;

impl WgpuKernelExecutor {
    #[inline]
    pub(super) fn poll_device_on(device: &wgpu::Device) {
        #[cfg(not(target_arch = "wasm32"))]
        let _ = device.poll(wgpu::PollType::wait_indefinitely());
        #[cfg(target_arch = "wasm32")]
        let _ = device.poll(wgpu::PollType::Poll);
    }

    #[inline]
    pub(crate) fn poll_device_sync(&self) {
        Self::poll_device_on(&self.device);
    }

    #[inline]
    pub(crate) fn note_staging_write(&mut self, bytes: u64) {
        self.pending_staging_bytes = self.pending_staging_bytes.saturating_add(bytes);
        let budget = if self.executed_frame_count == 0 {
            UPLOAD_STAGING_FLUSH_BUDGET_BYTES
        } else {
            ACTIVE_UPLOAD_STAGING_FLUSH_BUDGET_BYTES
        };
        if self.pending_staging_bytes >= budget {
            self.flush_pending_staging();
        }
    }

    #[inline]
    pub(crate) fn note_destroyed_gpu_bytes(&mut self, bytes: u64) {
        self.pending_destroy_bytes = self.pending_destroy_bytes.saturating_add(bytes);
        self.pending_purge_bytes = self.pending_purge_bytes.saturating_add(bytes);
        if self.pending_destroy_bytes >= DESTROY_RECLAIM_BUDGET_BYTES {
            self.pending_destroy_bytes = 0;
            apple_autoreleasepool(|| {
                let _ = self.device.poll(wgpu::PollType::Poll);
            });
        }
        if self.pending_purge_bytes >= DESTROY_PURGE_BUDGET_BYTES {
            self.pending_purge_bytes = 0;
            purge_native_allocator();
        }
    }

    #[inline]
    pub(crate) fn should_sync_drain_before_rt_alloc(
        pending_destroy_bytes: u64,
        usage: wgpu::TextureUsages,
        is_mobile: bool,
    ) -> bool {
        is_mobile
            && pending_destroy_bytes > 0
            && usage.contains(wgpu::TextureUsages::RENDER_ATTACHMENT)
    }

    pub(super) fn drain_pending_destroys_for_rt_alloc(&mut self) {
        apple_autoreleasepool(|| {
            self.poll_device_sync();
        });
        #[cfg(not(target_arch = "wasm32"))]
        self.in_flight_submissions.clear();
        self.pending_destroy_bytes = 0;
        self.pending_purge_bytes = 0;
        purge_native_allocator();
    }

    #[inline]
    pub(crate) fn should_sync_drain_staging(executed_frame_count: u64, is_mobile: bool) -> bool {
        executed_frame_count == 0 || is_mobile
    }

    pub(crate) fn flush_pending_staging(&mut self) {
        if self.pending_staging_bytes == 0 {
            return;
        }
        self.pending_staging_bytes = 0;
        let is_mobile = cfg!(any(target_os = "ios", target_os = "android"));
        if Self::should_sync_drain_staging(self.executed_frame_count, is_mobile) {
            // Bulk pre-first-frame upload AND mobile (>=16 MiB) bulk-upload flushes (including
            // mid-session scene switches such as prison -> miami where executed_frame_count > 0):
            // drain synchronously and purge allocator caches so unified-memory mobile devices
            // stay well below Jetsam limits. Steady mobile gameplay uploads << 16 MiB per frame
            // (reset at each execute_frame), so normal frames stay pipelined.
            apple_autoreleasepool(|| {
                self.queue.submit(std::iter::empty());
                self.poll_device_sync();
            });
            #[cfg(not(target_arch = "wasm32"))]
            self.in_flight_submissions.clear();
            purge_native_allocator();
            return;
        }
        // During active rendering, flush staged copies to the GPU without a full wait_indefinitely
        // pipeline drain; bound in-flight submissions using the same pipelined fence as frames.
        let sub_idx = apple_autoreleasepool(|| self.queue.submit(std::iter::empty()));
        #[cfg(not(target_arch = "wasm32"))]
        {
            self.in_flight_submissions.push_back(sub_idx);
            while self.in_flight_submissions.len() > MAX_GPU_SUBMISSIONS_IN_FLIGHT {
                if let Some(oldest) = self.in_flight_submissions.pop_front() {
                    apple_autoreleasepool(|| {
                        let _ = self.device.poll(wgpu::PollType::Wait {
                            submission_index: Some(oldest),
                            timeout: None,
                        });
                    });
                }
            }
        }
        #[cfg(target_arch = "wasm32")]
        let _ = sub_idx;
    }

    pub(crate) fn estimate_texture_vram_bytes(
        width: u32,
        height: u32,
        format: wgpu::TextureFormat,
        samples: u32,
        mip_level_count: u32,
        array_layer_count: u32,
        is_3d: bool,
    ) -> u64 {
        let (bw, bh) = format.block_dimensions();
        let bw = bw.max(1) as u64;
        let bh = bh.max(1) as u64;
        let block_bytes = format
            .block_copy_size(None)
            .unwrap_or_else(|| bytes_per_pixel(format)) as u64;
        let samples = samples.max(1) as u64;
        let mips = mip_level_count.max(1);
        let layers = array_layer_count.max(1);
        let mut total = 0u64;
        for mip in 0..mips {
            let mw = (width >> mip).max(1) as u64;
            let mh = (height >> mip).max(1) as u64;
            let depth_or_layers = if is_3d {
                (layers >> mip).max(1) as u64
            } else {
                layers as u64
            };
            let blocks_x = mw.div_ceil(bw);
            let blocks_y = mh.div_ceil(bh);
            let mip_bytes = blocks_x
                .saturating_mul(blocks_y)
                .saturating_mul(block_bytes)
                .saturating_mul(samples)
                .saturating_mul(depth_or_layers);
            total = total.saturating_add(mip_bytes);
        }
        total
    }

    pub(super) fn tex_bytes(t: &NativeTex) -> u64 {
        Self::estimate_texture_vram_bytes(
            t.width,
            t.height,
            t.format,
            t.samples,
            t.mip_level_count,
            t.array_layer_count,
            t.is_3d,
        )
    }

    /// Counts unique live render/compute pipelines without double-counting `pso_by_slot` lookup
    /// mirrors or empty `None` entries in the sparse slot vector.
    pub(crate) fn live_pso_count(&self) -> usize {
        let shader_psos: usize = self
            .shaders
            .values()
            .map(|s| {
                usize::from(s.fullscreen_pipeline.is_some())
                    + usize::from(s.fullscreen_pipeline_msaa.is_some())
                    + s.fullscreen_pipelines_fmt.len()
                    + s.split_pso_variants.values().map(Vec::len).sum::<usize>()
                    + usize::from(s.compute_pipeline.is_some())
            })
            .sum();
        self.pso_by_key.len() + self.pso_by_key_msaa.len() + self.pso_by_key_fmt.len() + shader_psos
    }

    /// Clears secondary `pso_by_slot` lookup mirrors (rebuilt in O(1) from `pso_by_key` without
    /// GPU recompilation), removes orphaned PSOs, and on mobile evicts stale scene PSOs that are
    /// no longer referenced by live materials (e.g. previous-scene PSOs after scene leave) while
    /// keeping active-scene PSOs hot.
    pub(crate) fn evict_stale_psos_for_trim(&mut self, is_mobile: bool) -> usize {
        self.pso_by_slot.clear();
        self.pso_by_slot.shrink_to_fit();
        self.pso_by_slot_overflow.clear();
        self.pso_by_slot_overflow.shrink_to_fit();
        self.pso_by_slot_msaa.clear();
        self.pso_by_slot_msaa.shrink_to_fit();
        self.pso_by_slot_msaa_overflow.clear();
        self.pso_by_slot_msaa_overflow.shrink_to_fit();

        let before = self.pso_by_key.len() + self.pso_by_key_msaa.len() + self.pso_by_key_fmt.len();
        let shaders = &self.shaders;
        if !is_mobile {
            self.pso_by_key.retain(|k, _| {
                shaders.contains_key(&Self::shader_map_key(PsoKey::shader_program_id(*k)))
            });
            self.pso_by_key_msaa.retain(|k, _| {
                shaders.contains_key(&Self::shader_map_key(PsoKey::shader_program_id(*k)))
            });
            self.pso_by_key_fmt.retain(|(k, _, _, _), _| {
                shaders.contains_key(&Self::shader_map_key(PsoKey::shader_program_id(*k)))
            });
        } else {
            const MOBILE_PSO_IDLE_EVICT_FRAMES: u64 = 60;
            let live_mat_shaders: std::collections::HashSet<u32> = self
                .materials
                .values()
                .map(|m| Self::shader_map_key(m.shader_program_id))
                .collect();
            let scene_empty = live_mat_shaders.is_empty();
            let now = self.executed_frame_count;
            let keep = |k: &[u32; 4], entry: &PsoEntry| -> bool {
                let shader_key = Self::shader_map_key(PsoKey::shader_program_id(*k));
                if !shaders.contains_key(&shader_key) {
                    return false;
                }
                if scene_empty {
                    return false;
                }
                live_mat_shaders.contains(&shader_key)
                    || now.saturating_sub(entry.last_used_frame()) < MOBILE_PSO_IDLE_EVICT_FRAMES
            };
            self.pso_by_key.retain(|k, e| keep(k, e));
            self.pso_by_key_msaa.retain(|k, e| keep(k, e));
            self.pso_by_key_fmt.retain(|(k, _, _, _), e| keep(k, e));
            if scene_empty {
                self.pso_by_key.shrink_to_fit();
                self.pso_by_key_msaa.shrink_to_fit();
                self.pso_by_key_fmt.shrink_to_fit();
            }
        }
        let after = self.pso_by_key.len() + self.pso_by_key_msaa.len() + self.pso_by_key_fmt.len();
        before.saturating_sub(after)
    }

    #[inline]
    pub(crate) fn should_sync_drain_post_trim_frame(&mut self, is_mobile: bool) -> bool {
        if is_mobile && self.mobile_post_trim_sync_frames > 0 {
            self.mobile_post_trim_sync_frames -= 1;
            true
        } else {
            false
        }
    }

    pub fn pool_memory_bytes(&self) -> u64 {
        self.pool_textures.values().map(Self::tex_bytes).sum()
    }

    #[inline]
    pub fn peak_mesh_retiring_bytes(&self) -> u64 {
        self.peak_mesh_retiring_bytes
    }

    #[inline]
    pub(crate) fn record_mesh_retiring_bytes(&mut self, simultaneous_bytes: u64) {
        if simultaneous_bytes > self.peak_mesh_retiring_bytes {
            self.peak_mesh_retiring_bytes = simultaneous_bytes;
        }
    }

    pub fn last_exec_breakdown(&self) -> FrameExecBreakdown {
        self.last_exec_breakdown
    }

    pub fn gpu_resource_counts(&self) -> GpuResourceCounts {
        GpuResourceCounts {
            meshes: self.meshes.values().count() as u32,
            textures: (self.textures.len() + self.dynamic_textures.len()) as u32,
            materials: self.materials.values().count() as u32,
            pool_textures: self.pool_textures.len() as u32,
            frame_bg_cache_len: self.frame_bg_cache.len() as u32,
            #[cfg(feature = "vello-gpu")]
            vello_ui_raster_count: self.vello_ui_raster_count,
            #[cfg(not(feature = "vello-gpu"))]
            vello_ui_raster_count: 0,
        }
    }

    #[cfg(feature = "vello-gpu")]
    pub(crate) fn vello_gpu_memory_bytes(&self) -> u64 {
        let comp_bytes = self
            .ui_compositor
            .total_vram_bytes()
            .saturating_add(self.ui_backdrop_blur.estimated_vram_bytes());
        let Some(host) = self.vello_gpu_host.as_ref() else {
            return comp_bytes;
        };
        let mut total = host.renderer.gpu_memory_bytes();
        for texture in [
            host.depth.as_ref().map(|d| d.view.texture()),
            host.backdrop.as_ref(),
        ]
        .into_iter()
        .flatten()
        {
            total = total.saturating_add(
                u64::from(texture.width())
                    * u64::from(texture.height())
                    * u64::from(bytes_per_pixel(texture.format())),
            );
        }
        for (_, _, iw, ih, _) in host.ext_textures.values() {
            total = total.saturating_add(
                u64::from(*iw)
                    .saturating_mul(u64::from(*ih))
                    .saturating_mul(4),
            );
        }
        total.saturating_add(comp_bytes)
    }

    #[cfg(not(feature = "vello-gpu"))]
    #[inline]
    pub(crate) fn vello_gpu_memory_bytes(&self) -> u64 {
        0
    }

    pub fn gpu_memory_bytes(&self) -> u64 {
        let mesh_bytes: u64 = self
            .meshes
            .values()
            .map(|m| m.vb.size() + m.ib.as_ref().map_or(0, |b| b.size()))
            .sum();
        let tex_bytes: u64 = self
            .textures
            .iter()
            .filter(|(id, _)| !self.borrowed_textures.contains(id))
            .map(|(_, tex)| Self::tex_bytes(tex))
            .sum();
        let dyn_tex_bytes: u64 = self.dynamic_textures.values().map(Self::tex_bytes).sum();
        let buf_bytes: u64 = self.buffers.values().map(|b| b.size()).sum();
        let deferred_buf_bytes: u64 = self
            .frame_batch
            .deferred_destroy_buffers
            .iter()
            .map(|b| b.size())
            .sum();
        let mat_bytes: u64 = self.materials.values().map(|m| m.uniform_size).sum();
        let accel_stats = self.scene_accel.stats();
        let accel_bytes = accel_stats.instance_buffer_bytes + accel_stats.triangle_buffer_bytes;
        #[cfg(not(target_arch = "wasm32"))]
        let rt_extra_bytes = self
            .surface_cache
            .stats()
            .estimated_atlas_vram_bytes
            .saturating_add(self.scene_accel.skinned_stats().skinned_vb_bytes)
            .saturating_add(
                self.scene_accel
                    .far_field_instance_buffer()
                    .map_or(0, |b| b.size()),
            );
        #[cfg(target_arch = "wasm32")]
        let rt_extra_bytes = 0u64;
        let hzb_bytes = self
            .hzb_occlusion
            .as_ref()
            .map_or(0, |h| h.gpu_memory_bytes());
        mesh_bytes
            + tex_bytes
            + dyn_tex_bytes
            + buf_bytes
            + deferred_buf_bytes
            + mat_bytes
            + accel_bytes
            + rt_extra_bytes
            + hzb_bytes
            + self.scene_4bgl.as_ref().map_or(0, |scene| scene.instance_frustum_bytes())
            + self.pool_memory_bytes()
            + self.vello_gpu_memory_bytes()
    }

    /// Drops all cached transient render-target pool textures, cached bind groups, idle parsed
    /// WGSL shader modules (rebuilt lazily on future PSO misses), Vello backdrop/layer/scratch/image
    /// caches, and unused CPU ray-tracing tables, returning the pool texture bytes freed.
    pub fn trim_pool_textures(&mut self) -> u64 {
        apple_autoreleasepool(|| {
            self.poll_device_sync();
            let mut freed = self.pool_memory_bytes();
            let vello_before = self.vello_gpu_memory_bytes();
            self.invalidate_frame_bg_cache();
            if let Some(ref mut s4) = self.scene_4bgl {
                freed = freed.saturating_add(s4.instance_frustum_bytes());
                s4.trim_transient_caches();
            }
            if let Some(ref mut hzb) = self.hzb_occlusion {
                freed = freed.saturating_add(hzb.trim());
            }
            self.hzb_two_phase_pending = None;
            for tex in self.pool_textures.values() {
                tex.texture.destroy();
            }
            self.pool_textures.clear();
            self.frame_uploads.clear_and_destroy();
            self.frame_binding_sets.clear();
            self.frame_binding_sets.shrink_to_fit();
            self.pass_fullscreen_bgs.clear();
            self.pass_fullscreen_bgs.shrink_to_fit();
            self.pass_shadow_bgs.clear();
            self.pass_shadow_bgs.shrink_to_fit();
            self.pass_fss_view_bgs.clear();
            self.pass_fss_view_bgs.shrink_to_fit();
            self.pass_custom_bgs.clear();
            self.pass_custom_bgs.shrink_to_fit();
            self.pass_compute_bgs.clear();
            self.pass_compute_bgs.shrink_to_fit();
            #[cfg(feature = "vello-gpu")]
            let mut freed_vello_transient = 0u64;
            #[cfg(not(feature = "vello-gpu"))]
            let freed_vello_transient = 0u64;
            #[cfg(feature = "vello-gpu")]
            {
                self.ui_backdrop_blur.clear_and_destroy();
                freed_vello_transient =
                    freed_vello_transient.saturating_add(self.ui_compositor.trim_transient());
                if let Some(host) = self.vello_gpu_host.as_mut() {
                    if let Some(old_backdrop) = host.backdrop.take() {
                        old_backdrop.destroy();
                    }
                    host.depth = None;
                    host.backdrop_view = None;
                    host.backdrop_is_empty = false;
                    for (_, (tex, ..)) in host.ext_textures.drain() {
                        tex.destroy();
                    }
                    freed_vello_transient = freed_vello_transient
                        .saturating_add(host.renderer.trim_transient_textures(&self.device));
                }
                if let Some(retained) = self.retained_vello_ui.as_mut() {
                    for (_, _, _, _, bytes) in &mut retained.ext_images {
                        *bytes = Vec::new();
                    }
                }
                // If the retained UI frame has not been rasterized yet or relies on live Vello
                // backdrop re-rasterization against now-cleared ext_textures, recycle it so the
                // next paint_into_kernel uploads fresh textures cleanly.
                if self.retained_vello_ui.as_ref().is_some_and(|ui| {
                    !self.retained_vello_ui_rasterized
                        || self.retained_vello_ui_had_live_backdrop
                        || ui.scene.has_backdrop_filter()
                }) {
                    if let Some(old) = self.retained_vello_ui.take() {
                        let _ = old.recycle_tx.send((old.scene, old.resources));
                    }
                    self.retained_vello_ui_rasterized = false;
                    self.retained_vello_ui_had_live_backdrop = false;
                }
            }
            let is_mobile = cfg!(any(target_os = "ios", target_os = "android"));
            let evicted_psos = self.evict_stale_psos_for_trim(is_mobile);
            if is_mobile {
                // Synchronously drain the first 2 frames after trim (e.g. settle frames right
                // before scene reveal) so unified-memory mobile GPUs do not overlap 2 full TBDR
                // frames while transient pool/Vello/shadow targets are freshly reallocated.
                self.mobile_post_trim_sync_frames = 2;
            }
            for shader in self.shaders.values_mut() {
                shader.module = None;
                shader.fragment_module = None;
            }
            self.mipgen_shader = None;
            self.mipgen_pipelines.clear();
            #[cfg(not(target_arch = "wasm32"))]
            if !self.scene_accel_ever_used && self.scene_accel.stats().blas_count == 0 {
                for mesh in self.meshes.values_mut() {
                    mesh.rt_indices = None;
                    mesh.rt_triangles = None;
                }
            }
            #[cfg(not(target_arch = "wasm32"))]
            if let Some(ref mut pc) = self.pipeline_cache {
                pc.flush_to_disk(false);
            }
            self.poll_device_sync();
            #[cfg(not(target_arch = "wasm32"))]
            self.in_flight_submissions.clear();
            self.pending_destroy_bytes = 0;
            self.pending_purge_bytes = 0;
            purge_native_allocator();
            let vello_after = self.vello_gpu_memory_bytes();
            let freed_vello = vello_before
                .saturating_sub(vello_after)
                .max(freed_vello_transient);
            let mesh_bytes: u64 = self
                .meshes
                .values()
                .map(|m| m.vb.size() + m.ib.as_ref().map_or(0, |b| b.size()))
                .sum();
            let tex_bytes: u64 = self.textures.values().map(Self::tex_bytes).sum();
            let dyn_tex_bytes: u64 = self.dynamic_textures.values().map(Self::tex_bytes).sum();
            let buf_bytes: u64 = self.buffers.values().map(|b| b.size()).sum();
            let mat_bytes: u64 = self.materials.values().map(|m| m.uniform_size).sum();
            let pso_count = self.live_pso_count();
            let to_mib = |b: u64| b as f64 / (1024.0 * 1024.0);
            let live_gpu = mesh_bytes
                .saturating_add(tex_bytes)
                .saturating_add(dyn_tex_bytes)
                .saturating_add(buf_bytes)
                .saturating_add(mat_bytes)
                .saturating_add(vello_after);
            let mut top_tex: Vec<(u64, &str, u32, u32, u32)> = self
                .textures
                .values()
                .map(|t| {
                    (
                        Self::tex_bytes(t),
                        t.label.as_deref().unwrap_or("tex"),
                        t.width,
                        t.height,
                        t.array_layer_count,
                    )
                })
                .collect();
            top_tex.sort_unstable_by(|a, b| b.0.cmp(&a.0));
            top_tex.truncate(3);
            let top_tex_str = if top_tex.is_empty() {
                String::new()
            } else {
                let parts: Vec<String> = top_tex
                    .into_iter()
                    .map(|(b, lbl, w, h, l)| {
                        if l > 1 {
                            format!("{lbl}({w}x{h}x{l}):{:.1}M", to_mib(b))
                        } else {
                            format!("{lbl}({w}x{h}):{:.1}M", to_mib(b))
                        }
                    })
                    .collect();
                format!(" top_tex=[{}]", parts.join(", "))
            };
            let mut comp_tex_bytes = 0u64;
            let mut comp_tex_count = 0usize;
            let mut raw_tex_bytes = 0u64;
            let mut raw_tex_count = 0usize;
            for t in self.textures.values() {
                let b = Self::tex_bytes(t);
                let (bw, bh) = t.format.block_dimensions();
                if bw > 1 || bh > 1 {
                    comp_tex_bytes = comp_tex_bytes.saturating_add(b);
                    comp_tex_count += 1;
                } else {
                    raw_tex_bytes = raw_tex_bytes.saturating_add(b);
                    raw_tex_count += 1;
                }
            }
            crate::platform_log::log_info(
                "ForgeaxWgpu",
                &format!(
                    "[kernel-wgpu] trim_pool_textures freed_pool={:.1}MiB freed_vello={:.1}MiB live_gpu={:.1}MiB (mesh={:.1}/{} tex={:.1}/{}[comp={:.1}/{} raw={:.1}/{}] dyn={:.1} buf={:.1} mat={:.1} vello={:.1} shaders={} psos={} evicted_psos={}){}",
                    to_mib(freed),
                    to_mib(freed_vello),
                    to_mib(live_gpu),
                    to_mib(mesh_bytes),
                    self.meshes.values().count(),
                    to_mib(tex_bytes),
                    self.textures.len(),
                    to_mib(comp_tex_bytes),
                    comp_tex_count,
                    to_mib(raw_tex_bytes),
                    raw_tex_count,
                    to_mib(dyn_tex_bytes),
                    to_mib(buf_bytes),
                    to_mib(mat_bytes),
                    to_mib(vello_after),
                    self.shaders.len(),
                    pso_count,
                    evicted_psos,
                    top_tex_str,
                ),
            );
            freed
        })
    }

    /// Live shader handles occupy distinct 20-bit slots, so masking to 24 bits is collision-free
    /// across live shaders and prevents silent draw drops when a slot reaches generation >= 16.
    #[inline]
    pub(crate) const fn shader_map_key(shader_id: u32) -> u32 {
        shader_id & 0x00FF_FFFF
    }

    /// Bounds the number of shaders simultaneously retaining parsed `wgpu::ShaderModule`
    /// (Naga IR + Metal `MTLLibrary` ~1.5–3 MiB each) so bulk scene shader registrations
    /// on unified-memory mobile devices never accumulate 100+ modules in RAM before PSOs compile.
    #[cfg_attr(
        not(any(target_os = "ios", target_os = "android", test)),
        allow(dead_code)
    )]
    pub(crate) fn enforce_live_shader_module_budget(
        &mut self,
        max_live: usize,
        preserve_key: Option<u32>,
    ) -> usize {
        let live_count = self.shaders.values().filter(|s| s.module.is_some()).count();
        if live_count <= max_live {
            return 0;
        }
        let mut to_evict = live_count - max_live;
        let mut evicted = 0usize;
        // Phase 1: prefer evicting shaders that have already compiled at least one PSO.
        for (&k, shader) in self.shaders.iter_mut() {
            if to_evict == 0 {
                break;
            }
            if preserve_key == Some(k) || !shader.has_compiled_pso || shader.module.is_none() {
                continue;
            }
            shader.module = None;
            shader.fragment_module = None;
            to_evict -= 1;
            evicted += 1;
        }
        // Phase 2: if bulk registrations still exceed the budget before PSO compilation,
        // drop the oldest uncompiled modules (rebuilt lazily on demand from `desc.code`).
        if to_evict > 0 {
            let mut candidates: Vec<(u64, u32)> = self
                .shaders
                .iter()
                .filter_map(|(&k, s)| {
                    if preserve_key == Some(k) || s.module.is_none() {
                        None
                    } else {
                        Some((s.last_module_use_frame, k))
                    }
                })
                .collect();
            candidates.sort_unstable_by_key(|&(frame, k)| (frame, k));
            for (_, k) in candidates.into_iter().take(to_evict) {
                if let Some(shader) = self.shaders.get_mut(&k) {
                    shader.module = None;
                    shader.fragment_module = None;
                    evicted += 1;
                }
            }
        }
        if evicted > 0 {
            // Track estimated ~1.5 MiB per reclaimed Naga/MTLLibrary module toward allocator purge.
            let est_bytes = (evicted as u64).saturating_mul(1_536 * 1024);
            self.pending_purge_bytes = self.pending_purge_bytes.saturating_add(est_bytes);
            if evicted >= 4 || self.pending_purge_bytes >= 12 * 1024 * 1024 {
                self.pending_purge_bytes = 0;
                apple_autoreleasepool(purge_native_allocator);
            }
        }
        evicted
    }

    /// Immediately drops the parsed `wgpu::ShaderModule` + Naga/MTLLibrary IR for one shader.
    #[inline]
    pub(crate) fn reclaim_shader_module_now(&mut self, shader_id: u32) -> bool {
        let key = Self::shader_map_key(shader_id);
        if let Some(shader) = self.shaders.get_mut(&key) {
            if shader.module.is_some() || shader.fragment_module.is_some() {
                shader.module = None;
                shader.fragment_module = None;
                return true;
            }
        }
        false
    }

    pub(crate) fn ensure_shader_module(&mut self, shader_id: u32) -> bool {
        let key = Self::shader_map_key(shader_id);
        let (needs_rebuild, raw_label, desc_clone) = {
            let Some(shader) = self.shaders.get_mut(&key) else {
                return false;
            };
            shader.last_module_use_frame = self.executed_frame_count;
            if shader.module.is_some() {
                return true;
            }
            let raw_label = shader
                .desc
                .label
                .as_deref()
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| format!("kernel.shader.{shader_id}"));
            (true, raw_label, shader.desc.clone())
        };
        if !needs_rebuild {
            return true;
        }
        let module_label = crate::shader_label::sanitize_shader_module_label(&raw_label);
        let Ok((module, fragment_module)) = self.create_shader_modules_for_desc(
            &raw_label,
            module_label.as_ref(),
            &desc_clone,
            false,
        ) else {
            return false;
        };
        if let Some(shader) = self.shaders.get_mut(&key) {
            shader.module = Some(module);
            shader.fragment_module = fragment_module;
        }
        #[cfg(any(target_os = "ios", target_os = "android"))]
        {
            const MAX_MOBILE_LIVE_SHADER_MODULES: usize = 4;
            let _ =
                self.enforce_live_shader_module_budget(MAX_MOBILE_LIVE_SHADER_MODULES, Some(key));
        }
        true
    }

    /// Reclaims `wgpu::ShaderModule` (and its retained `naga::Module` + validator IR) for
    /// shaders that have already compiled at least one PSO and have been idle for at least
    /// `idle_frames`. Shaders registered for off-frustum materials whose first PSO has not yet
    /// been built stay hot until `trim_pool_textures` to avoid mid-pan WGSL recompilation stalls.
    pub(crate) fn reclaim_idle_shader_modules_with_window(
        &mut self,
        idle_frames: u64,
        purge_threshold: usize,
    ) -> usize {
        let now = self.executed_frame_count;
        let mut reclaimed = 0usize;
        for shader in self.shaders.values_mut() {
            if shader.has_compiled_pso
                && shader.module.is_some()
                && now.saturating_sub(shader.last_module_use_frame) >= idle_frames
            {
                shader.module = None;
                shader.fragment_module = None;
                reclaimed += 1;
            }
        }
        // Amortized OS heap release after reclaiming a batch of Naga IR modules (~1-2 MiB of
        // small allocations per shader) so macOS/iOS/Android reclaimable pages drop promptly.
        if reclaimed >= purge_threshold {
            self.pending_purge_bytes = 0;
            purge_native_allocator();
        }
        reclaimed
    }

    /// Immediately drops `wgpu::ShaderModule` + Naga/MTLLibrary IR for every shader that already
    /// compiled at least one PSO (used on mobile after heavy first-frame / scene-load PSO bursts
    /// so ~100+ shader modules do not coexist with newly built PSOs and RTs under Jetsam).
    pub(crate) fn reclaim_compiled_shader_modules_now(&mut self) -> usize {
        self.reclaim_idle_shader_modules_with_window(0, 1)
    }

    pub(super) fn reclaim_idle_shader_modules(&mut self) {
        #[cfg(any(target_os = "ios", target_os = "android"))]
        const POST_PSO_IDLE_SHADER_MODULE_FRAMES: u64 = 2;
        #[cfg(not(any(target_os = "ios", target_os = "android")))]
        const POST_PSO_IDLE_SHADER_MODULE_FRAMES: u64 = 60;
        #[cfg(any(target_os = "ios", target_os = "android"))]
        const PURGE_THRESHOLD: usize = 2;
        #[cfg(not(any(target_os = "ios", target_os = "android")))]
        const PURGE_THRESHOLD: usize = 8;
        let _ = self.reclaim_idle_shader_modules_with_window(
            POST_PSO_IDLE_SHADER_MODULE_FRAMES,
            PURGE_THRESHOLD,
        );
    }

    /// Pre-scans `PHYS_ENSURE_POOL_TEX` and `PHYS_RETIRE_POOL_TEX` before frame encoding so
    /// resolution / format transitions (e.g. dynamic renderScale 0.90 -> 0.80 or window resize)
    /// destroy all replaced/retired old pool textures, clear referencing bind groups, and drain
    /// in-flight GPU work BEFORE allocating the new-resolution render targets (eliminating the
    /// transient 2x RT memory peak). Without a new pool allocation, desktop native retirement
    /// can use the normal dispatch path, which defers destruction until after submission.
    pub(crate) fn pre_reclaim_resizing_pool_textures(&mut self, phys_cmds: &[u32]) -> (usize, u64) {
        if self.pool_textures.is_empty() || phys_cmds.is_empty() {
            return (0, 0);
        }
        let mut needs_pool_allocation = false;
        let mut stale_slots: Vec<u32> = Vec::new();
        let mut cursor = 0usize;
        while cursor < phys_cmds.len() {
            let hdr = phys_cmds[cursor];
            let opcode = (hdr & 0xFFFF) as u16;
            let word_len = (hdr >> 16) as usize;
            if word_len == 0 || cursor + word_len > phys_cmds.len() {
                break;
            }
            if opcode == PHYS_ENSURE_POOL_TEX && word_len >= 7 {
                let slot_id = phys_cmds[cursor + 1];
                if let Some(existing) = self.pool_textures.get(&slot_id) {
                    let fsd = phys_cmds[cursor + 2];
                    let format = decode_format_code((fsd & 0xFF) as u8);
                    let is_3d = ((fsd >> 24) & 1) != 0;
                    let samples = if is_3d { 1 } else { ((fsd >> 8) & 0xFF).max(1) };
                    let width = phys_cmds[cursor + 3].max(1);
                    let height = phys_cmds[cursor + 4].max(1);
                    let layers = (phys_cmds[cursor + 5] & 0xFFFF).max(1);
                    let mips = ((phys_cmds[cursor + 5] >> 16) & 0xFFFF).max(1);
                    let usage = if is_3d {
                        wgpu::TextureUsages::from_bits_truncate(phys_cmds[cursor + 6])
                            | wgpu::TextureUsages::COPY_SRC
                            | wgpu::TextureUsages::TEXTURE_BINDING
                    } else if samples > 1 {
                        wgpu::TextureUsages::from_bits_truncate(phys_cmds[cursor + 6])
                            | wgpu::TextureUsages::RENDER_ATTACHMENT
                    } else {
                        wgpu::TextureUsages::from_bits_truncate(phys_cmds[cursor + 6])
                            | wgpu::TextureUsages::COPY_SRC
                            | wgpu::TextureUsages::RENDER_ATTACHMENT
                    };
                    if existing.width != width
                        || existing.height != height
                        || existing.format != format
                        || existing.samples != samples
                        || existing.mip_level_count != mips
                        || existing.array_layer_count != layers
                        || existing.is_3d != is_3d
                        || !existing.texture.usage().contains(usage)
                    {
                        needs_pool_allocation = true;
                        stale_slots.push(slot_id);
                    }
                } else {
                    needs_pool_allocation = true;
                }
            } else if opcode == PHYS_RETIRE_POOL_TEX && word_len >= 2 {
                let slot_id = phys_cmds[cursor + 1];
                if self.pool_textures.contains_key(&slot_id) {
                    stale_slots.push(slot_id);
                }
            }
            cursor += word_len;
        }
        if stale_slots.is_empty() {
            return (0, 0);
        }
        let is_mobile = cfg!(any(target_os = "ios", target_os = "android"));
        // RETIRE alone does not imply a resize. Keep the original drain on mobile,
        // WebAssembly and GL (whose mip chains have additional usage requirements).
        if !needs_pool_allocation
            && !is_mobile
            && !cfg!(target_arch = "wasm32")
            && !self.backend_name.eq_ignore_ascii_case("gl")
        {
            return (0, 0);
        }
        self.invalidate_frame_bg_cache();
        if let Some(ref mut s4) = self.scene_4bgl {
            s4.invalidate_shadow_bgs();
        }
        let mut reclaimed_count = 0usize;
        let mut freed_bytes = 0u64;
        for slot_id in stale_slots {
            if let Some(old) = self.pool_textures.remove(&slot_id) {
                let bytes = Self::tex_bytes(&old);
                old.texture.destroy();
                drop(old);
                reclaimed_count += 1;
                freed_bytes = freed_bytes.saturating_add(bytes);
            }
        }
        const SYNC_DRAIN_RESIZE_BYTES: u64 = 4 * 1024 * 1024;
        if freed_bytes >= SYNC_DRAIN_RESIZE_BYTES || (is_mobile && reclaimed_count > 0) {
            apple_autoreleasepool(|| {
                self.poll_device_sync();
            });
            #[cfg(not(target_arch = "wasm32"))]
            self.in_flight_submissions.clear();
            self.pending_destroy_bytes = 0;
            self.pending_purge_bytes = 0;
            purge_native_allocator();
            if is_mobile {
                // Drain the resize frame once on mobile so unified-memory GPUs do not overlap
                // two full TBDR frames while freshly warming the new-resolution render targets.
                self.mobile_post_trim_sync_frames = self.mobile_post_trim_sync_frames.max(1);
            }
            if freed_bytes >= SYNC_DRAIN_RESIZE_BYTES {
                crate::platform_log::log_info(
                    "ForgeaxWgpu",
                    &format!(
                        "[kernel-wgpu] pre_reclaim_resizing_pool_textures reclaimed={} freed={:.1}MiB",
                        reclaimed_count,
                        freed_bytes as f64 / (1024.0 * 1024.0),
                    ),
                );
            }
        } else if freed_bytes > 0 {
            self.note_destroyed_gpu_bytes(freed_bytes);
        }
        (reclaimed_count, freed_bytes)
    }

    /// Pre-warms every pipeline referenced inside a physical command stream so the
    /// render/compute pass recording borrows `self` immutably with zero borrow conflicts.
    pub(super) fn prewarm_stream_pipelines(
        &mut self,
        phys_cmds: &[u32],
    ) -> Result<(), NativeKernelError> {
        let eager_reclaim = cfg!(any(target_os = "ios", target_os = "android"));
        self.prewarm_stream_pipelines_with_reclaim(phys_cmds, eager_reclaim)
    }

    /// Scans `phys_cmds[start..]` and counts how many pipeline-using commands reference each
    /// 24-bit `shader_key`. Invoked lazily ONLY on cold/first frames when a mobile PSO burst
    /// actually compiles a new pipeline so steady frames do zero allocations.
    fn count_remaining_stream_shader_uses(
        phys_cmds: &[u32],
        start: usize,
        mut active_sk: Option<u32>,
    ) -> HashMap<u32, u32> {
        let mut counts: HashMap<u32, u32> = HashMap::new();
        let mut c = start;
        while c < phys_cmds.len() {
            let hdr = phys_cmds[c];
            let op = (hdr & 0xFFFF) as u16;
            let wl = (hdr >> 16) as usize;
            if wl == 0 || c + wl > phys_cmds.len() {
                break;
            }
            let shader_key = match op {
                PHYS_BEGIN_RENDER_PASS | PHYS_END_RENDER_PASS => {
                    active_sk = None;
                    None
                }
                PHYS_SET_PSO if wl >= 6 => {
                    active_sk = Some(Self::shader_map_key(phys_cmds[c + 2]));
                    None
                }
                PHYS_SET_BIND_GROUP if wl >= 3 => active_sk,
                PHYS_DRAW | PHYS_DRAW_INDEXED | PHYS_DRAW_INDIRECT | PHYS_DRAW_OCCLUDED => {
                    active_sk
                }
                PHYS_DRAW_FULLSCREEN if wl >= 3 => {
                    active_sk = None;
                    Some(Self::shader_map_key(phys_cmds[c + 1]))
                }
                PHYS_DISPATCH | PHYS_DISPATCH_INDIRECT if wl >= 3 => {
                    Some(Self::shader_map_key(phys_cmds[c + 1]))
                }
                _ => None,
            };
            if let Some(sk) = shader_key {
                *counts.entry(sk).or_insert(0) += 1;
            }
            c += wl;
        }
        counts
    }

    pub(crate) fn prewarm_stream_pipelines_with_reclaim(
        &mut self,
        phys_cmds: &[u32],
        eager_reclaim: bool,
    ) -> Result<(), NativeKernelError> {
        let parallel = self.can_parallel_prewarm(eager_reclaim);
        let mut scratch = std::mem::take(&mut self.prewarm_scratch);
        scratch.clear_frame();
        let mut cursor = 0usize;
        let mut active_sample_count: u32 = 1;
        let mut active_depth_format: Option<wgpu::TextureFormat> = None;
        let mut active_pso_cmd: Option<[u32; 5]> = None;
        let mut active_vb0_split: Option<(u32, u32)> = None;
        let mut last_checked_split: Option<([u32; 4], u32, bool)> = None;
        let mut last_checked_render: Option<([u32; 4], u32)> = None;
        let mut remaining_shader_uses: Option<HashMap<u32, u32>> = None;
        let mut compiled_in_stream: u32 = 0;
        let mut saw_opaque = false;
        let mut saw_transparent = false;
        let mut stream_err: Option<NativeKernelError> = None;
        while cursor < phys_cmds.len() {
            let hdr = phys_cmds[cursor];
            let opcode = (hdr & 0xFFFF) as u16;
            let word_len = (hdr >> 16) as usize;
            if word_len == 0 || cursor + word_len > phys_cmds.len() {
                stream_err = Some(NativeKernelError::MalformedPhysicalStream(
                    "invalid word length during pipeline prewarm".to_owned(),
                ));
                break;
            }
            let mut compiled_shader_key: Option<u32> = None;
            let mut visited_shader_key: Option<u32> = None;
            match opcode {
                PHYS_ENSURE_POOL_TEX if word_len >= 3 => {
                    let slot_id = phys_cmds[cursor + 1];
                    let fsd = phys_cmds[cursor + 2];
                    let format = decode_format_code((fsd & 0xFF) as u8);
                    let samples = ((fsd >> 8) & 0xFF).max(1);
                    scratch.pool_samples.insert(slot_id, samples);
                    scratch.pool_formats.insert(slot_id, format);
                }
                PHYS_BEGIN_RENDER_PASS if word_len >= 3 => {
                    let color_count = (phys_cmds[cursor + 2] & 0xFF) as usize;
                    let has_depth = ((phys_cmds[cursor + 2] >> 8) & 1) != 0;
                    let probe_handle = if color_count > 0 && cursor + 3 < phys_cmds.len() {
                        Some(phys_cmds[cursor + 3])
                    } else if has_depth && cursor + 3 + color_count * 8 < phys_cmds.len() {
                        Some(phys_cmds[cursor + 3 + color_count * 8])
                    } else {
                        None
                    };
                    let samples = probe_handle
                        .and_then(|h| {
                            if h == SURFACE_SWAPCHAIN_HANDLE {
                                Some(1)
                            } else if (h & TEMP_TEXTURE_TAG_BIT) != 0 {
                                let slot = h & !TEMP_TEXTURE_TAG_BIT;
                                scratch
                                    .pool_samples
                                    .get(&slot)
                                    .copied()
                                    .or_else(|| self.pool_textures.get(&slot).map(|t| t.samples))
                            } else {
                                self.resolve_tex(h).map(|t| t.samples)
                            }
                        })
                        .unwrap_or(1);
                    active_sample_count = if samples > 1 { 4 } else { 1 };
                    scratch.active_color_formats.clear();
                    let mut all_resolved = color_count > 0;
                    for c in 0..color_count {
                        let base = cursor + 3 + c * 8;
                        if base >= phys_cmds.len() {
                            all_resolved = false;
                            break;
                        }
                        let h = phys_cmds[base];
                        let fmt = if h == SURFACE_SWAPCHAIN_HANDLE {
                            Some(self.swapchain_format())
                        } else if (h & TEMP_TEXTURE_TAG_BIT) != 0 {
                            let slot = h & !TEMP_TEXTURE_TAG_BIT;
                            scratch
                                .pool_formats
                                .get(&slot)
                                .copied()
                                .or_else(|| self.pool_textures.get(&slot).map(|t| t.format))
                        } else {
                            self.resolve_tex(h).map(|t| t.format)
                        };
                        if let Some(f) = fmt {
                            scratch.active_color_formats.push(f);
                        } else {
                            all_resolved = false;
                        }
                    }
                    if !all_resolved {
                        scratch.active_color_formats.clear();
                    }
                    active_depth_format = if has_depth {
                        let d_base = cursor + 3 + color_count * 8;
                        if d_base < phys_cmds.len() {
                            let dh = phys_cmds[d_base];
                            if (dh & TEMP_TEXTURE_TAG_BIT) != 0 {
                                let slot = dh & !TEMP_TEXTURE_TAG_BIT;
                                scratch
                                    .pool_formats
                                    .get(&slot)
                                    .copied()
                                    .or_else(|| self.pool_textures.get(&slot).map(|t| t.format))
                            } else {
                                self.resolve_tex(dh).map(|t| t.format)
                            }
                        } else {
                            None
                        }
                    } else {
                        None
                    };
                    active_pso_cmd = None;
                    active_vb0_split = None;
                    last_checked_split = None;
                    last_checked_render = None;
                    scratch.seen_split_pass_keys.clear();
                    scratch.seen_render_pass_keys.clear();
                }
                PHYS_END_RENDER_PASS => {
                    active_sample_count = 1;
                    scratch.active_color_formats.clear();
                    active_depth_format = None;
                    active_pso_cmd = None;
                    active_vb0_split = None;
                    last_checked_split = None;
                    last_checked_render = None;
                    scratch.seen_split_pass_keys.clear();
                    scratch.seen_render_pass_keys.clear();
                }
                PHYS_SET_PSO if word_len >= 6 => {
                    // Direct screen shaders and raw RHI slots also encode tag
                    // zero. Only scene surfaces can supply a forward hint.
                    let [w0, w1, w2, w3, slot] = [
                        phys_cmds[cursor + 1],
                        phys_cmds[cursor + 2],
                        phys_cmds[cursor + 3],
                        phys_cmds[cursor + 4],
                        phys_cmds[cursor + 5],
                    ];
                    let pass_tag = (w0 & 0xFF) as u8;
                    let shader_declares_explicit_targets = w1 != 0
                        && self
                            .shaders
                            .get(&Self::shader_map_key(w1))
                            .is_some_and(|sh| !sh.desc.color_targets.is_empty());
                    let eligible_forward_attachments = scratch.active_color_formats.len() == 1
                        && super::executor_pipelines::format_supports_blending(
                            scratch.active_color_formats[0],
                            self.device_features,
                        );
                    if eligible_forward_attachments
                        && !shader_declares_explicit_targets
                        && matches!(
                            pass_tag,
                            PASS_TAG_FORWARD_OPAQUE | PASS_TAG_FORWARD_TRANSPARENT
                        )
                        && ((w3 >> 16) == u32::from(LAYOUT_FAMILY_SCENE_4BGL)
                            || (w1 != 0
                                && self.resolve_pso_layout_kind(w0, w1, w2, w3)
                                    == PsoLayoutKind::Scene4Bgl))
                    {
                        let pass_att_id = ((w0 >> 8) & 0xFFFF) as u16;
                        let target_samples = if active_sample_count > 1 { 4 } else { 1 };
                        let slot_opt = match pass_tag {
                            PASS_TAG_FORWARD_OPAQUE => {
                                saw_opaque = true;
                                Some(&mut self.observed_opaque_pass)
                            }
                            PASS_TAG_FORWARD_TRANSPARENT => {
                                saw_transparent = true;
                                Some(&mut self.observed_transparent_pass)
                            }
                            _ => None,
                        };
                        if let Some(slot) = slot_opt {
                            let changed = match slot.as_ref() {
                                Some((id, s, fmts, depth_fmt)) => {
                                    *id != pass_att_id
                                        || *s != target_samples
                                        || fmts.as_slice() != scratch.active_color_formats.as_slice()
                                        || *depth_fmt != active_depth_format
                                }
                                None => true,
                            };
                            if changed {
                                *slot = Some((
                                    pass_att_id,
                                    target_samples,
                                    scratch.active_color_formats.clone(),
                                    active_depth_format,
                                ));
                                self.last_prewarmed_resource_gen = 0;
                            }
                        }
                    }
                    active_pso_cmd = Some([w0, w1, w2, w3, slot]);
                }
                PHYS_SET_BIND_GROUP if word_len >= 3 => {
                    if let Some([w0, w1, w2, w3, pso_slot]) = active_pso_cmd {
                        let sk = Self::shader_map_key(w1);
                        visited_shader_key = Some(sk);
                        let slot = phys_cmds[cursor + 1];
                        let set_id = phys_cmds[cursor + 2];
                        let is_4bgl_draw_list_view_bind =
                            slot == BGL_SLOT_VIEW && word_len == 6 && phys_cmds[cursor + 3] == 2;
                        if set_id != 0 && !is_4bgl_draw_list_view_bind {
                            let words = [w0, w1, w2, w3];
                            if last_checked_render != Some((words, pso_slot))
                                && !scratch.seen_render_pass_keys.contains(&(words, pso_slot))
                            {
                                let layout_kind = self.resolve_pso_layout_kind(w0, w1, w2, w3);
                                if layout_kind == PsoLayoutKind::Custom
                                    || (layout_kind == PsoLayoutKind::DeferredLighting
                                        && slot == BGL_SLOT_MATERIAL)
                                {
                                    let before = self.compiled_psos_this_frame;
                                    self.ensure_render_pipeline(
                                        w0,
                                        w1,
                                        w2,
                                        w3,
                                        pso_slot,
                                        active_sample_count,
                                        &scratch.active_color_formats,
                                        active_depth_format,
                                    );
                                    scratch.seen_render_pass_keys.insert((words, pso_slot));
                                    last_checked_render = Some((words, pso_slot));
                                    if self.compiled_psos_this_frame > before {
                                        compiled_shader_key = Some(sk);
                                    }
                                }
                            }
                        }
                    }
                }
                PHYS_SET_VB if word_len >= 4 => {
                    let raw_slot = phys_cmds[cursor + 1];
                    let is_buf = (raw_slot & 0x8000_0000) != 0;
                    let vb_slot = raw_slot & 0x7fff_ffff;
                    let mesh_id = phys_cmds[cursor + 2];
                    let off = phys_cmds[cursor + 3];
                    if vb_slot == 0 {
                        active_vb0_split = if !is_buf
                            && off == 0
                            && (self.meshes.external_vb.is_empty()
                                || !self.meshes.external_vb.contains_key(&mesh_id))
                        {
                            self.meshes
                                .get(&mesh_id)
                                .map(|m| m.split_layout_id)
                                .filter(|&lid| lid != 0)
                                .map(|lid| (mesh_id, lid))
                        } else {
                            None
                        };
                    }
                }
                PHYS_DRAW | PHYS_DRAW_INDEXED | PHYS_DRAW_INDIRECT | PHYS_DRAW_OCCLUDED => {
                    if let Some([w0, w1, w2, w3, pso_slot]) = active_pso_cmd {
                        let sk = Self::shader_map_key(w1);
                        visited_shader_key = Some(sk);
                        let words = [w0, w1, w2, w3];
                        let before = self.compiled_psos_this_frame;
                        let used_split = if let Some((mesh_id, layout_id)) = active_vb0_split {
                            if let Some((lw, lid, used)) = last_checked_split {
                                if lw == words && lid == layout_id {
                                    used
                                } else if let Some(&used) =
                                    scratch.seen_split_pass_keys.get(&(words, layout_id))
                                {
                                    last_checked_split = Some((words, layout_id, used));
                                    used
                                } else {
                                    let used = self.ensure_split_stream_render_pipeline_for_mesh(
                                        w0,
                                        w1,
                                        w2,
                                        w3,
                                        pso_slot,
                                        active_sample_count,
                                        &scratch.active_color_formats,
                                        active_depth_format,
                                        mesh_id,
                                    );
                                    scratch
                                        .seen_split_pass_keys
                                        .insert((words, layout_id), used);
                                    last_checked_split = Some((words, layout_id, used));
                                    used
                                }
                            } else if let Some(&used) =
                                scratch.seen_split_pass_keys.get(&(words, layout_id))
                            {
                                last_checked_split = Some((words, layout_id, used));
                                used
                            } else {
                                let used = self.ensure_split_stream_render_pipeline_for_mesh(
                                    w0,
                                    w1,
                                    w2,
                                    w3,
                                    pso_slot,
                                    active_sample_count,
                                    &scratch.active_color_formats,
                                    active_depth_format,
                                    mesh_id,
                                );
                                scratch
                                    .seen_split_pass_keys
                                    .insert((words, layout_id), used);
                                last_checked_split = Some((words, layout_id, used));
                                used
                            }
                        } else {
                            false
                        };
                        if !used_split {
                            let need_check = last_checked_render != Some((words, pso_slot))
                                && scratch.seen_render_pass_keys.insert((words, pso_slot));
                            if need_check {
                                last_checked_render = Some((words, pso_slot));
                                if parallel {
                                    if !self.has_compiled_render_pipeline(
                                        words,
                                        pso_slot,
                                        active_sample_count,
                                        &scratch.active_color_formats,
                                        active_depth_format,
                                    ) {
                                        let key = (
                                            words,
                                            pso_slot,
                                            active_sample_count,
                                            scratch.active_color_formats.clone(),
                                            active_depth_format,
                                        );
                                        if scratch.seen_jobs.insert(key) {
                                            scratch.jobs.push(RenderPrewarmRequest {
                                                words,
                                                slot: pso_slot,
                                                samples: active_sample_count,
                                                color_formats: scratch.active_color_formats.clone(),
                                                depth_format: active_depth_format,
                                            });
                                        }
                                    }
                                } else {
                                    self.ensure_render_pipeline(
                                        w0,
                                        w1,
                                        w2,
                                        w3,
                                        pso_slot,
                                        active_sample_count,
                                        &scratch.active_color_formats,
                                        active_depth_format,
                                    );
                                }
                            }
                        }
                        if self.compiled_psos_this_frame > before {
                            compiled_shader_key = Some(sk);
                        }
                    }
                }
                PHYS_DRAW_FULLSCREEN if word_len >= 3 => {
                    active_pso_cmd = None;
                    let sk = Self::shader_map_key(phys_cmds[cursor + 1]);
                    visited_shader_key = Some(sk);
                    if parallel {
                        let request = AuxiliaryPrewarmRequest::Fullscreen {
                            shader_id: phys_cmds[cursor + 1],
                            samples: active_sample_count,
                            color_formats: scratch.active_color_formats.clone(),
                            depth_format: active_depth_format,
                        };
                        if scratch.seen_aux_jobs.insert(request.clone()) {
                            scratch.aux_jobs.push(request);
                        }
                    } else {
                        let before = self.compiled_psos_this_frame;
                        self.ensure_fullscreen_pipeline_for_pass(
                            phys_cmds[cursor + 1],
                            active_sample_count,
                            &scratch.active_color_formats,
                            active_depth_format,
                        );
                        if self.compiled_psos_this_frame > before {
                            compiled_shader_key = Some(sk);
                        }
                    }
                }
                PHYS_DISPATCH | PHYS_DISPATCH_INDIRECT if word_len >= 3 => {
                    let sk = Self::shader_map_key(phys_cmds[cursor + 1]);
                    visited_shader_key = Some(sk);
                    if parallel {
                        let request = AuxiliaryPrewarmRequest::Compute(phys_cmds[cursor + 1]);
                        if scratch.seen_aux_jobs.insert(request.clone()) {
                            scratch.aux_jobs.push(request);
                        }
                    } else {
                        let before = self.compiled_psos_this_frame;
                        self.ensure_compute_pipeline(phys_cmds[cursor + 1]);
                        if self.compiled_psos_this_frame > before {
                            compiled_shader_key = Some(sk);
                        }
                    }
                }
                _ => {}
            }
            if eager_reclaim {
                if let Some(ref mut counts) = remaining_shader_uses {
                    if let Some(sk) = visited_shader_key {
                        if let Some(rem) = counts.get_mut(&sk) {
                            *rem = rem.saturating_sub(1);
                            if *rem == 0 {
                                let _ = self.reclaim_shader_module_now(sk);
                            }
                        }
                    }
                }
                if let Some(sk) = compiled_shader_key {
                    compiled_in_stream = compiled_in_stream.saturating_add(1);
                    if remaining_shader_uses.is_none() {
                        let active_sk = active_pso_cmd.map(|[_, w1, ..]| Self::shader_map_key(w1));
                        let counts = Self::count_remaining_stream_shader_uses(
                            phys_cmds,
                            cursor + word_len,
                            active_sk,
                        );
                        if counts.get(&sk).copied().unwrap_or(0) == 0 {
                            let _ = self.reclaim_shader_module_now(sk);
                        }
                        remaining_shader_uses = Some(counts);
                    }
                    if compiled_in_stream % 4 == 0 {
                        self.pending_purge_bytes = 0;
                        apple_autoreleasepool(purge_native_allocator);
                    }
                }
            }
            cursor += word_len;
        }
        if let Some(err) = stream_err {
            self.prewarm_scratch = scratch;
            return Err(err);
        }
        if eager_reclaim && compiled_in_stream > 0 {
            let _ = self.reclaim_compiled_shader_modules_now();
        }
        // When only one forward pass is visible, use its sample count for
        // speculative prewarming. Keep the hidden pass's own attachment ID
        // and formats: e.g. transparent effects may still require stencil.
        if saw_opaque != saw_transparent {
            if let (Some((_, opaque, ..)), Some((_, transparent, ..))) = (
                &mut self.observed_opaque_pass,
                &mut self.observed_transparent_pass,
            ) {
                if opaque != transparent {
                    if saw_opaque {
                        *transparent = *opaque;
                    } else {
                        *opaque = *transparent;
                    }
                    self.last_prewarmed_resource_gen = 0;
                }
            }
        }
        let jobs = if scratch.jobs.is_empty() {
            Vec::new()
        } else {
            std::mem::take(&mut scratch.jobs)
        };
        let aux_jobs = if scratch.aux_jobs.is_empty() {
            Vec::new()
        } else {
            std::mem::take(&mut scratch.aux_jobs)
        };
        self.prewarm_scratch = scratch;
        if !jobs.is_empty() {
            self.prewarm_render_batch(jobs);
        }
        if !aux_jobs.is_empty() {
            self.prewarm_auxiliary_batch(aux_jobs);
        }
        Ok(())
    }
}

#[cfg(test)]
#[path = "executor_forward_samples_tests.rs"]
mod forward_samples_tests;
