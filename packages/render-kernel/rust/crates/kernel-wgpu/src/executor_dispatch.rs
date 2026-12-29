//! Physical command stream dispatch and pass execution for `WgpuKernelExecutor`.

#[allow(unused_imports)]
use super::*;
use super::executor_pipelines::{SplitStreamBinding, MAX_SPLIT_VERTEX_STREAMS};

// Like UE 5.9's D3D12StateCache, compare the physical state at the last step.
// The logical PSO, stream selection and validation state can change even
// when wgpu resolves to the same pipeline. Only elide the final encoder call.
// Keep the last physical binding local to one pass, including fullscreen and
// split-stream switches. wgpu handle equality compares backend identities.
#[inline]
fn bind_pipeline<P: Clone + Eq>(last: &mut Option<P>, next: &P, set: impl FnOnce(&P)) {
    if last.as_ref() != Some(next) {
        set(next);
        *last = Some(next.clone());
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum BoundVbKey {
    RawBuf(u32, u64),
    MeshVb(u32, u64),
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum BoundIbKey {
    RawBuf(u32, u64, bool),
    MeshIb(u32, u64, bool),
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum BoundGroup3 {
    Scene4Bgl {
        visible_surface: bool,
        rows_source: u32,
    },
    Custom {
        bg_idx: usize,
        dyn_len: u8,
        dyn_offsets: [u32; 4],
    },
}

#[cfg(test)]
#[path = "__tests__/pass_pipeline.rs"]
mod pipeline_tests;

/// Match only a single fullscreen draw followed directly by an in-place UI overlay.
/// Additional viewport, scissor, copy, background or resolve commands are boundaries.
#[cfg(feature = "vello-gpu")]
fn fullscreen_overlay(words: &[u32]) -> Option<u32> {
    use forgeax_render_kernel_core::planner::cmd_header;
    let [draw, _, _, _, _, end, overlay, surface, output, ..] = words else {
        return None;
    };
    (*draw == cmd_header(PHYS_DRAW_FULLSCREEN, 5)
        && *end == cmd_header(PHYS_END_RENDER_PASS, 1)
        && *overlay == cmd_header(PHYS_RASTER_NATIVE_UI, 3)
        && *surface == SURFACE_SWAPCHAIN_HANDLE)
        .then_some(*output)
}

// A prefix submission on Android GL waits for the GPU. Keep that pressure
// bound on long streams, but let the mandatory final submit own the last pass.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum RenderChunks {
    Bounded(u32),
    QueuedGlDisplay,
}

impl RenderChunks {
    fn android_gl(
        submitted: u64,
        compiled: u32,
        post_trim: u8,
        in_batch: bool,
        display: bool,
    ) -> Self {
        if submitted == 0 || compiled != 0 || post_trim != 0 || in_batch {
            Self::Bounded(1)
        } else if display {
            Self::QueuedGlDisplay
        } else {
            Self::Bounded(4)
        }
    }

    fn split_after(self, ops: u32, last: bool) -> bool {
        match self {
            Self::Bounded(limit) => ops >= limit,
            Self::QueuedGlDisplay => ops >= 8 && !last,
        }
    }

    #[cfg(feature = "vello-gpu")]
    fn reserve_ui(self, pending: bool) -> bool {
        pending
            || (self != Self::QueuedGlDisplay
                && cfg!(any(
                    target_os = "android",
                    target_os = "ios",
                    target_arch = "wasm32"
                )))
    }
}

// Keep steady-state multi-pass frames (Deferred + Lumen HWRT + SLW + Front-Layer + Volumetric Fog
// + TSR, ~130-250 passes + accel ops) in a single unblocked queue.submit() without triggering a
// mid-frame synchronous `poll_device_on` drain, while staying well below Metal's 4096 uncommitted
// MTLCommandBuffer cap (wgpu-hal allocates 1-2 per pass). Frame-0 mipgen bursts remain separately
// bounded by `max_mipgen_passes_per_submit` (32, or 4 on Android GL).
pub(super) fn encoder_op_limit(android_gl_chunked: bool, is_metal_backend: bool) -> u32 {
    if android_gl_chunked {
        1
    } else if is_metal_backend {
        512
    } else {
        1024
    }
}

#[cfg(all(test, not(target_arch = "wasm32")))]
#[test]
fn display_acknowledgement_respects_drain_and_observation_boundaries() {
    let Ok(mut executor) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    assert!(executor.can_acknowledge_display(false));
    assert!(!executor.can_acknowledge_display(true));
    executor.mobile_post_trim_sync_frames = 2;
    assert!(!executor.can_acknowledge_display(false));
    assert_eq!(executor.mobile_post_trim_sync_frames, 2);
    executor.mobile_post_trim_sync_frames = 0;
    if executor.enable_pass_timing(8, 1) {
        assert!(!executor.can_acknowledge_display(false));
        executor.disable_pass_timing();
    }
    assert!(executor.can_acknowledge_display(false));
    let mut replied = false;
    executor.begin_rhi_capture_frame_scope();
    let result =
        executor.execute_scoped_stream(&[], &[], None, None, Some(&mut |_| replied = true));
    executor.end_rhi_capture_frame_scope();
    assert!(result.is_ok());
    assert!(!replied, "headless work has no presentation to overlap");
    #[cfg(feature = "rhi-debug")]
    {
        executor.arm_rhi_capture(r#"{"frames":1}"#).unwrap();
        assert!(!executor.can_acknowledge_display(false));
    }
}

#[cfg(test)]
#[path = "__tests__/render_chunks.rs"]
mod render_chunk_tests;

#[test]
fn encoder_op_limit_keeps_steady_desktop_frames_unblocked() {
    assert_eq!(encoder_op_limit(true, false), 1);
    assert_eq!(encoder_op_limit(false, true), 512);
    assert_eq!(encoder_op_limit(false, false), 1024);
}

#[cfg(not(target_arch = "wasm32"))]
#[derive(Default)]
struct ChunkTimings {
    finish_ns: u64,
    submit_ns: u64,
    wait_ns: u64,
}

#[cfg(not(target_arch = "wasm32"))]
impl ChunkTimings {
    fn attribute(self, mut frame: FrameExecBreakdown) -> FrameExecBreakdown {
        frame.encode_ns = frame
            .encode_ns
            .saturating_sub(self.finish_ns + self.submit_ns + self.wait_ns);
        frame.hal_encode_ns += self.finish_ns;
        frame.submit_ns += self.submit_ns;
        frame.gpu_wait_ns += self.wait_ns;
        frame
    }
}

#[cfg(all(test, not(target_arch = "wasm32")))]
#[test]
fn prefix_submissions_move_out_of_encode_without_changing_elapsed_time() {
    let frame = FrameExecBreakdown {
        encode_ns: 290,
        hal_encode_ns: 1,
        submit_ns: 2,
        gpu_wait_ns: 3,
        present_ns: 11,
        ..Default::default()
    };
    assert_eq!(ChunkTimings::default().attribute(frame).encode_ns, 290);
    let measured = ChunkTimings {
        finish_ns: 2,
        submit_ns: 13,
        wait_ns: 265,
    }
    .attribute(frame);
    assert_eq!(measured.encode_ns, 10);
    assert_eq!(measured.hal_encode_ns, 3);
    assert_eq!(measured.submit_ns, 15);
    assert_eq!(measured.gpu_wait_ns, 268);
    assert_eq!(measured.present_ns, 11);
}

impl WgpuKernelExecutor {
    #[inline]
    fn record_vb_bind(&self) {
        #[cfg(test)]
        {
            let (vb, ib, g3) = self.debug_bind_counts.get();
            self.debug_bind_counts.set((vb.saturating_add(1), ib, g3));
        }
    }

    #[inline]
    fn record_ib_bind(&self) {
        #[cfg(test)]
        {
            let (vb, ib, g3) = self.debug_bind_counts.get();
            self.debug_bind_counts.set((vb, ib.saturating_add(1), g3));
        }
    }

    #[inline]
    fn record_g3_bind(&self) {
        #[cfg(test)]
        {
            let (vb, ib, g3) = self.debug_bind_counts.get();
            self.debug_bind_counts.set((vb, ib, g3.saturating_add(1)));
        }
    }

    /// Ensures the active render pipeline (interleaved or split-stream) and split vertex stream
    /// bindings match the current `PHYS_SET_PSO` and `PHYS_SET_VB` state before issuing a draw.
    /// Returns `true` when a valid pipeline is bound on `rpass`.
    #[allow(clippy::too_many_arguments)]
    fn prepare_draw_pipeline(
        &self,
        rpass: &mut wgpu::RenderPass<'_>,
        active_pso_cmd: Option<[u32; 5]>,
        active_vb0_split: Option<(u32, u32)>,
        active_pso_split_layout: &mut Option<u32>,
        active_split_bindings: &mut ([SplitStreamBinding; MAX_SPLIT_VERTEX_STREAMS], usize),
        active_vb0_split_stream_sig: &mut u64,
        active_vb0_split_slots_mask: &mut u32,
        bound_vbs: &mut [Option<BoundVbKey>; 8],
        pipeline_bound: &mut bool,
        last_pipeline: &mut Option<wgpu::RenderPipeline>,
        pass_sample_count: u32,
        pass_color_formats: &[wgpu::TextureFormat],
        pass_depth_format: Option<wgpu::TextureFormat>,
    ) -> bool {
        let Some([w0, w1, w2, w3, pso_slot]) = active_pso_cmd else {
            return false;
        };
        let active_vb0_split_layout = active_vb0_split.map(|(_, lid)| lid);
        if !*pipeline_bound
            || active_vb0_split_layout != *active_pso_split_layout
            || (active_vb0_split.is_some() && *active_vb0_split_stream_sig == 0)
        {
            if let Some((split_mesh_id, split_layout_id)) = active_vb0_split {
                // O(1) layout-ID fast hit: when the bound split PSO already matches this mesh's
                // interned `split_layout_id`, skip shader/variant/vertex_streams lookups and
                // rebind only the new mesh's vertex stream buffer slices.
                if *pipeline_bound && *active_pso_split_layout == Some(split_layout_id) {
                    if *active_vb0_split_stream_sig == 0 {
                        if let Some(mesh) = self.meshes.get(&split_mesh_id) {
                            let (bindings, binding_count) = *active_split_bindings;
                            let mut sig: u64 = 0xcbf2_9ce4_8422_2325 ^ (split_mesh_id as u64);
                            let mut slots_mask: u32 = 0;
                            let vb_size = mesh.vb.size();
                            for b in &bindings[..binding_count] {
                                sig = sig.wrapping_mul(0x0000_0100_0000_01b3)
                                    ^ (((b.gpu_slot as u64) << 32) | (b.stream_index as u64));
                                if b.gpu_slot < 32 {
                                    slots_mask |= 1u32 << b.gpu_slot;
                                }
                                if let Some(&(offset, size)) =
                                    mesh.split_stream_ranges.get(b.stream_index)
                                {
                                    let end = offset.saturating_add(size).min(vb_size);
                                    if offset <= end {
                                        rpass.set_vertex_buffer(
                                            b.gpu_slot,
                                            mesh.vb.slice(offset..end),
                                        );
                                        self.record_vb_bind();
                                        if (b.gpu_slot as usize) < bound_vbs.len() {
                                            bound_vbs[b.gpu_slot as usize] = None;
                                        }
                                    }
                                }
                            }
                            if sig == 0 {
                                sig = 1;
                            }
                            *active_vb0_split_stream_sig = sig;
                            *active_vb0_split_slots_mask = slots_mask;
                        }
                    }
                    return true;
                }
                let mut resolved_split = false;
                if let Some(mesh) = self.meshes.get(&split_mesh_id) {
                    if let Some((variant, bindings, binding_count)) = self
                        .resolve_split_stream_pso_by_layout(
                            w0,
                            w1,
                            w2,
                            w3,
                            pass_sample_count,
                            pass_color_formats,
                            pass_depth_format,
                            split_layout_id,
                            Some(split_mesh_id),
                            None,
                        )
                    {
                        bind_pipeline(last_pipeline, &variant.pipeline, |p| {
                            rpass.set_pipeline(p);
                        });
                        *pipeline_bound = true;
                        *active_pso_split_layout = Some(split_layout_id);
                        *active_split_bindings = (bindings, binding_count);
                        resolved_split = true;
                        let mut sig: u64 = 0xcbf2_9ce4_8422_2325 ^ (split_mesh_id as u64);
                        let mut slots_mask: u32 = 0;
                        for b in &bindings[..binding_count] {
                            sig = sig.wrapping_mul(0x0000_0100_0000_01b3)
                                ^ (((b.gpu_slot as u64) << 32) | (b.stream_index as u64));
                            if b.gpu_slot < 32 {
                                slots_mask |= 1u32 << b.gpu_slot;
                            }
                        }
                        if sig == 0 {
                            sig = 1;
                        }
                        if sig != *active_vb0_split_stream_sig {
                            let vb_size = mesh.vb.size();
                            for b in &bindings[..binding_count] {
                                if let Some(&(offset, size)) =
                                    mesh.split_stream_ranges.get(b.stream_index)
                                {
                                    let end = offset.saturating_add(size).min(vb_size);
                                    if offset <= end {
                                        rpass.set_vertex_buffer(
                                            b.gpu_slot,
                                            mesh.vb.slice(offset..end),
                                        );
                                        self.record_vb_bind();
                                        if (b.gpu_slot as usize) < bound_vbs.len() {
                                            bound_vbs[b.gpu_slot as usize] = None;
                                        }
                                    }
                                }
                            }
                            *active_vb0_split_stream_sig = sig;
                            *active_vb0_split_slots_mask = slots_mask;
                        }
                    }
                }
                if !resolved_split {
                    let shader_id = Self::shader_map_key(PsoKey::shader_program_id([w0, w1, w2, w3]));
                    let fallback_ok_bind_vb0: Option<bool> =
                        self.shaders.get(&shader_id).and_then(|shader| {
                            let vertex_slots = shader
                                .desc
                                .vertex_buffer_layouts
                                .iter()
                                .filter(|vb| vb.step_mode.as_deref() != Some("instance"))
                                .count();
                            if vertex_slots == 0 {
                                // Procedural or instance-only shader: base.pipeline reads no VB0.
                                return Some(false);
                            }
                            if vertex_slots == 1 {
                                let vb0 = shader.desc.vertex_buffer_layouts.first()?;
                                if vb0.step_mode.as_deref() == Some("instance") {
                                    return None;
                                }
                                let streams = self.meshes.vertex_streams.get(&split_mesh_id)?;
                                if !streams.is_empty()
                                    && streams[0].offset == 0
                                    && streams[0].array_stride == vb0.array_stride
                                    && vb0.attributes.iter().all(|req| {
                                        streams[0].attributes.iter().any(|a| {
                                            a.shader_location == req.shader_location
                                                && a.offset == req.offset
                                                && a.format == req.format
                                        })
                                    })
                                {
                                    return Some(true);
                                }
                            }
                            // Multi-stream planar `mesh.vb` is incompatible with interleaved `base.pipeline`:
                            // fail closed rather than drawing with an unbound, stale, or planar VB0.
                            None
                        });
                    if let Some(bind_vb0) = fallback_ok_bind_vb0 {
                        if let Some(base) = self.resolve_pso_for_pass(
                            w0,
                            w1,
                            w2,
                            w3,
                            pso_slot,
                            pass_sample_count,
                            pass_color_formats,
                            pass_depth_format,
                        ) {
                            if !*pipeline_bound || active_pso_split_layout.is_some() {
                                bind_pipeline(last_pipeline, &base.pipeline, |p| {
                                    rpass.set_pipeline(p);
                                });
                            }
                            if bind_vb0 {
                                if let Some(mesh) = self.meshes.get(&split_mesh_id) {
                                    if let Some(&(_offset0, size0)) = mesh.split_stream_ranges.first()
                                    {
                                        let fallback_sig = 0x8000_0000_0000_0000u64
                                            | ((split_mesh_id as u64) << 1)
                                            | 1;
                                        if *active_vb0_split_stream_sig != fallback_sig {
                                            let vb_size = mesh.vb.size();
                                            let end = size0.min(vb_size);
                                            rpass.set_vertex_buffer(0, mesh.vb.slice(0..end));
                                            self.record_vb_bind();
                                            bound_vbs[0] = None;
                                            *active_vb0_split_stream_sig = fallback_sig;
                                            *active_vb0_split_slots_mask = 1u32;
                                        }
                                    }
                                }
                            }
                            *pipeline_bound = true;
                            *active_pso_split_layout = None;
                            active_split_bindings.1 = 0;
                        } else {
                            *pipeline_bound = false;
                            *active_pso_split_layout = None;
                            active_split_bindings.1 = 0;
                        }
                    } else {
                        *pipeline_bound = false;
                        *active_pso_split_layout = None;
                        active_split_bindings.1 = 0;
                    }
                }
            } else if !*pipeline_bound || active_pso_split_layout.is_some() {
                if let Some(base) = self.resolve_pso_for_pass(
                    w0,
                    w1,
                    w2,
                    w3,
                    pso_slot,
                    pass_sample_count,
                    pass_color_formats,
                    pass_depth_format,
                ) {
                    bind_pipeline(last_pipeline, &base.pipeline, |p| {
                        rpass.set_pipeline(p);
                    });
                    *pipeline_bound = true;
                    *active_pso_split_layout = None;
                    active_split_bindings.1 = 0;
                } else {
                    *pipeline_bound = false;
                    *active_pso_split_layout = None;
                    active_split_bindings.1 = 0;
                }
            }
        }
        *pipeline_bound
    }

    /// Encodes deferred GPU skinning, Custom Surface WPO deformation, raw-VB dynamic triangle
    /// updates (Morph/Cloth/Dynamic CPU VB), and BLAS/TLAS builds right before the first RT pass.
    fn flush_pending_scene_accel(
        &mut self,
        encoder: &mut wgpu::CommandEncoder,
        ops_in_encoder: &mut u32,
    ) {
        #[cfg(not(target_arch = "wasm32"))]
        {
            if self.scene_accel.has_pending_skinning() {
                let wpo_sids = self.scene_accel.pending_wpo_shader_ids();
                for sid in wpo_sids {
                    self.ensure_compute_pipeline(sid);
                }
                let (skin_buf, skin_ver) = match self.scene_4bgl.as_ref() {
                    Some(s4) => (Some(s4.skin_joints_buffer()), s4.skin_joints_buffer_version()),
                    None => (None, 0),
                };
                self.scene_accel.encode_pending_skinning(
                    &self.device,
                    encoder,
                    &self.meshes,
                    &self.buffers,
                    &self.materials,
                    &self.shaders,
                    skin_buf,
                    skin_ver,
                );
                *ops_in_encoder = ops_in_encoder.saturating_add(4);
            }
            if self.scene_accel.has_pending_gpu_build() {
                self.scene_accel
                    .encode_pending_builds(encoder, &self.meshes, &self.buffers);
                *ops_in_encoder = ops_in_encoder.saturating_add(4);
            }
        }
        #[cfg(target_arch = "wasm32")]
        let _ = (encoder, ops_in_encoder);
    }

    /// Executes one resolved physical command stream and submits a single `wgpu::CommandBuffer`.
    /// When the stream targets `SURFACE_SWAPCHAIN_HANDLE`, acquires and presents the attached
    /// native `wgpu::Surface` directly on this render thread.
    pub fn execute_physical_stream(
        &mut self,
        phys_cmds: &[u32],
        uniform_data: &[u8],
    ) -> Result<u32, NativeKernelError> {
        self.execute_physical_stream_with_targets(phys_cmds, uniform_data, None, None)
    }

    pub fn execute_physical_stream_with_target(
        &mut self,
        phys_cmds: &[u32],
        uniform_data: &[u8],
        external_swapchain_view: Option<&wgpu::TextureView>,
    ) -> Result<u32, NativeKernelError> {
        self.execute_physical_stream_with_targets(
            phys_cmds,
            uniform_data,
            external_swapchain_view,
            None,
        )
    }

    pub fn begin_frame_batch(&mut self) {
        if self.frame_batch.depth == 0 {
            self.begin_rhi_capture_frame_scope();
        }
        self.frame_batch.depth = self.frame_batch.depth.saturating_add(1);
    }

    pub fn end_frame_batch(&mut self) {
        if self.frame_batch.depth == 0 {
            return;
        }
        self.frame_batch.depth -= 1;
        if self.frame_batch.depth > 0 {
            return;
        }
        self.flush_frame_binding_retirements();
        let compiled_psos = std::mem::take(&mut self.frame_batch.compiled_psos);
        let surface_unavailable = std::mem::take(&mut self.frame_batch.surface_unavailable_seen);
        let has_hzb_commit = std::mem::take(&mut self.frame_batch.has_hzb_commit);
        let timing_active = std::mem::take(&mut self.frame_batch.timing_active);
        let mut command_buffers = std::mem::take(&mut self.frame_batch.command_buffers);
        let mut swapchain_frames = std::mem::take(&mut self.frame_batch.swapchain_frames);
        let mut deferred_textures = std::mem::take(&mut self.frame_batch.deferred_destroy_textures);
        let mut deferred_buffers = std::mem::take(&mut self.frame_batch.deferred_destroy_buffers);
        let mut upload_slots = std::mem::take(&mut self.frame_batch.upload_ring_slots);

        if !command_buffers.is_empty() {
            if timing_active {
                if let Some(timing) = self.pass_timing.as_mut() {
                    let mut resolve_enc = self.device.create_command_encoder(
                        &wgpu::CommandEncoderDescriptor {
                            label: Some("forgeax-kernel-batch-timing-resolve"),
                        },
                    );
                    timing.resolve(&mut resolve_enc);
                    command_buffers.push(resolve_enc.finish());
                }
            }
            if has_hzb_commit {
                if let Some(ref hzb) = self.hzb_occlusion {
                    hzb.upload_before_submit(&self.queue);
                }
            }
            self.pending_staging_bytes = 0;
            // On Android OpenGL ES fallback GPUs (e.g. Qualcomm Adreno 610..615), submitting
            // dozens of cold-compile or burst passes in one `glFlush()` / KGSL IB1 batch can
            // exceed Qualcomm KGSL's 2000ms per-batch hardware TDR (`errno 35 EDEADLK`).
            let submission_index = if self.backend_name.eq_ignore_ascii_case("gl")
                && cfg!(target_os = "android")
                && command_buffers.len() > 1
            {
                let mut last_idx = None;
                for cb in command_buffers {
                    let idx = self.queue.submit(std::iter::once(cb));
                    let _ = self.device.poll(wgpu::PollType::Wait {
                        submission_index: Some(idx.clone()),
                        timeout: None,
                    });
                    last_idx = Some(idx);
                }
                last_idx.expect("non-empty command_buffers")
            } else {
                apple_autoreleasepool(|| self.queue.submit(command_buffers))
            };
            if has_hzb_commit {
                if let Some(ref mut hzb) = self.hzb_occlusion {
                    hzb.commit_submitted_frame();
                }
            }
            self.hzb_two_phase_pending = None;
            for tex in deferred_textures.drain(..) {
                tex.destroy();
            }
            for buf in deferred_buffers.drain(..) {
                buf.destroy();
            }
            for slot in upload_slots.drain(..) {
                self.frame_uploads.finish_submit(Some(slot));
            }
            self.frame_uploads.reset_batch();
            if timing_active {
                if let Some(timing) = self.pass_timing.as_mut() {
                    timing.after_submit();
                }
            }
            self.scene_accel.mark_frame_submitted();
            #[cfg(not(target_arch = "wasm32"))]
            self.surface_cache.after_feedback_submit();
            self.scene_accel_requested_this_frame = false;
            self.executed_frame_count = self.executed_frame_count.wrapping_add(1);
            let is_mobile = cfg!(any(target_os = "ios", target_os = "android"));
            let mobile_pso_burst = is_mobile && compiled_psos >= 4;
            if !mobile_pso_burst {
                let reclaim_cadence = if is_mobile { 4 } else { 30 };
                if self.executed_frame_count % reclaim_cadence == 0 && !self.shaders.is_empty() {
                    self.reclaim_idle_shader_modules();
                }
            }
            #[cfg(not(target_arch = "wasm32"))]
            if self.executed_frame_count % 30 == 0 {
                if let Some(ref mut pc) = self.pipeline_cache {
                    pc.maybe_flush_async();
                }
            }
            let did_present = !swapchain_frames.is_empty();
            for frame in swapchain_frames.drain(..) {
                self.queue.present(frame);
                self.surface_presents += 1;
            }
            #[cfg(not(target_arch = "wasm32"))]
            {
                let post_trim_sync = self.should_sync_drain_post_trim_frame(is_mobile);
                if mobile_pso_burst || post_trim_sync {
                    apple_autoreleasepool(|| {
                        self.poll_device_sync();
                    });
                    self.in_flight_submissions.clear();
                    if mobile_pso_burst {
                        let _ = self.reclaim_compiled_shader_modules_now();
                        self.pending_destroy_bytes = 0;
                        self.pending_purge_bytes = 0;
                        purge_native_allocator();
                    }
                } else if did_present || self.surface.is_none() || surface_unavailable {
                    self.in_flight_submissions.push_back(submission_index);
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
            }
            #[cfg(target_arch = "wasm32")]
            {
                let _ = (submission_index, did_present, surface_unavailable);
            }
        } else {
            for tex in deferred_textures.drain(..) {
                tex.destroy();
            }
            for buf in deferred_buffers.drain(..) {
                buf.destroy();
            }
            for slot in upload_slots.drain(..) {
                self.frame_uploads.finish_submit(Some(slot));
            }
            self.frame_uploads.reset_batch();
            if timing_active {
                if let Some(timing) = self.pass_timing.as_mut() {
                    timing.abandon_frame();
                }
            }
            #[cfg(not(target_arch = "wasm32"))]
            self.surface_cache.abort_pending_feedback_copies();
        }
        self.end_rhi_capture_frame_scope();
    }

    pub fn abort_frame_batch(&mut self) {
        self.flush_frame_binding_retirements();
        #[cfg(not(target_arch = "wasm32"))]
        self.surface_cache.abort_pending_feedback_copies();
        let had_batch = self.frame_batch.depth > 0;
        self.frame_batch.depth = 0;
        if had_batch {
            self.end_rhi_capture_frame_scope();
        }
        self.frame_batch.compiled_psos = 0;
        self.frame_batch.surface_unavailable_seen = false;
        self.frame_batch.has_hzb_commit = false;
        self.frame_batch.command_buffers.clear();
        self.frame_batch.swapchain_frames.clear();
        for tex in self.frame_batch.deferred_destroy_textures.drain(..) {
            tex.destroy();
        }
        for buf in self.frame_batch.deferred_destroy_buffers.drain(..) {
            buf.destroy();
        }
        for slot in self.frame_batch.upload_ring_slots.drain(..) {
            self.frame_uploads.finish_submit(Some(slot));
        }
        self.frame_uploads.discard_batch();
        if let Some(ref mut s4) = self.scene_4bgl {
            s4.invalidate_gpu_upload_caches();
        }
        if std::mem::take(&mut self.frame_batch.timing_active) {
            if let Some(timing) = self.pass_timing.as_mut() {
                timing.abandon_frame();
            }
        }
        self.hzb_two_phase_pending = None;
    }

    /// Lazily acquires the swapchain drawable right before the first pass/command that touches
    /// `SURFACE_SWAPCHAIN_HANDLE` (Swapchain Late Acquire), so shadow/forward/offscreen passes can
    /// record without blocking on `[CAMetalLayer nextDrawable]` / `vkAcquireNextImageKHR`.
    fn acquire_swapchain_frame_if_needed(
        &mut self,
        external_swapchain_view: Option<&wgpu::TextureView>,
        swapchain_frame: &mut Option<(wgpu::SurfaceTexture, wgpu::TextureView)>,
        swapchain_acquire_attempted: &mut bool,
        swapchain_unavailable: &mut bool,
        acquire_ns: &mut u64,
    ) -> Result<(), NativeKernelError> {
        if external_swapchain_view.is_some()
            || *swapchain_acquire_attempted
            || *swapchain_unavailable
        {
            return Ok(());
        }
        *swapchain_acquire_attempted = true;
        #[cfg(not(target_arch = "wasm32"))]
        let t_acquire = std::time::Instant::now();
        let acquired = if let Some(s) = self.surface.as_ref() {
            if s.config.width == 0 || s.config.height == 0 {
                *swapchain_unavailable = true;
                None
            } else {
                match s.surface.get_current_texture() {
                    wgpu::CurrentSurfaceTexture::Success(f)
                    | wgpu::CurrentSurfaceTexture::Suboptimal(f) => Some(f),
                    wgpu::CurrentSurfaceTexture::Timeout
                    | wgpu::CurrentSurfaceTexture::Occluded => {
                        *swapchain_unavailable = true;
                        None
                    }
                    wgpu::CurrentSurfaceTexture::Lost | wgpu::CurrentSurfaceTexture::Outdated => {
                        self.poll_device_sync();
                        let reconfig_res = {
                            #[cfg(not(target_arch = "wasm32"))]
                            let _scope_guard = self.shader_compiler.lock_error_scope();
                            Self::configure_surface_checked(&self.device, &s.surface, &s.config)
                        };
                        if reconfig_res.is_err() {
                            self.surface_suspended = true;
                            *swapchain_unavailable = true;
                            None
                        } else {
                            match s.surface.get_current_texture() {
                                wgpu::CurrentSurfaceTexture::Success(f)
                                | wgpu::CurrentSurfaceTexture::Suboptimal(f) => Some(f),
                                wgpu::CurrentSurfaceTexture::Timeout
                                | wgpu::CurrentSurfaceTexture::Occluded => {
                                    *swapchain_unavailable = true;
                                    None
                                }
                                wgpu::CurrentSurfaceTexture::Lost
                                | wgpu::CurrentSurfaceTexture::Outdated => {
                                    self.surface_suspended = true;
                                    *swapchain_unavailable = true;
                                    None
                                }
                                other => {
                                    return Err(NativeKernelError::SurfaceError(format!(
                                        "swapchain re-acquire failed: {other:?}"
                                    )));
                                }
                            }
                        }
                    }
                    other => {
                        return Err(NativeKernelError::SurfaceError(format!(
                            "swapchain acquire failed: {other:?}"
                        )));
                    }
                }
            }
        } else {
            *swapchain_unavailable = true;
            None
        };
        #[cfg(not(target_arch = "wasm32"))]
        {
            *acquire_ns = acquire_ns.saturating_add(t_acquire.elapsed().as_nanos() as u64);
        }
        #[cfg(target_arch = "wasm32")]
        {
            let _ = acquire_ns;
        }
        if let Some(frame) = acquired {
            let view = frame
                .texture
                .create_view(&wgpu::TextureViewDescriptor::default());
            *swapchain_frame = Some((frame, view));
        }
        Ok(())
    }

    pub fn execute_physical_stream_with_targets(
        &mut self,
        phys_cmds: &[u32],
        uniform_data: &[u8],
        external_swapchain_view: Option<&wgpu::TextureView>,
        external_depth_view: Option<&wgpu::TextureView>,
    ) -> Result<u32, NativeKernelError> {
        self.begin_rhi_capture_frame_scope();
        let result = self.execute_scoped_stream(
            phys_cmds,
            uniform_data,
            external_swapchain_view,
            external_depth_view,
            None,
        );
        self.end_rhi_capture_frame_scope();
        result
    }

    fn can_acknowledge_display(&self, mobile_pso_burst: bool) -> bool {
        #[cfg(all(feature = "rhi-debug", not(target_arch = "wasm32")))]
        if self
            .rhi_tape_recorder
            .as_ref()
            .is_some_and(|rec| !rec.is_idle())
        {
            return false;
        }
        !mobile_pso_burst
            && self.mobile_post_trim_sync_frames == 0
            && self.pass_timing.is_none()
            && self.pending_readbacks.is_empty()
    }

    /// The caller owns the capture scope. Only queued display frames can acknowledge
    /// the final queue submission while this thread still owns presentation.
    pub(crate) fn execute_scoped_stream(
        &mut self,
        phys_cmds: &[u32],
        uniform_data: &[u8],
        external_swapchain_view: Option<&wgpu::TextureView>,
        external_depth_view: Option<&wgpu::TextureView>,
        on_display_submitted: Option<&mut dyn FnMut(u32)>,
    ) -> Result<u32, NativeKernelError> {
        #[cfg(not(target_arch = "wasm32"))]
        let t_frame_start = std::time::Instant::now();
        #[cfg(feature = "vello-gpu")]
        {
            self.frame_vello_ui_ns = 0;
        }
        let mut draw_count = 0u32;
        self.upload_frame_uniforms_ring(uniform_data);
        if let Some(ref mut s4) = self.scene_4bgl {
            s4.upload_frame_uniforms(
                &self.device,
                &mut self.frame_uploads,
                self.frame_batch.deferred_buffers_mut(),
                uniform_data,
            );
        }

        self.frame_binding_sets.clear();
        if self.frame_bg_cache.len() >= 4096 {
            self.invalidate_frame_bg_cache();
        } else {
            self.flush_frame_binding_retirements();
        }
        let in_batch = self.frame_batch.depth > 0;
        if let Some(timing) = self.pass_timing.as_mut() {
            if !in_batch || !self.frame_batch.timing_active {
                timing.begin_frame();
                if in_batch {
                    self.frame_batch.timing_active = true;
                }
            }
        }
        self.compiled_psos_this_frame = 0;
        #[cfg(test)]
        {
            self.debug_bind_counts.set((0, 0, 0));
            self.debug_compute_bg_binds.set(0);
        }
        self.prewarm_stream_pipelines(phys_cmds)?;

        // Fast non-blocking structural availability check at frame top; actual `get_current_texture()`
        // is deferred to the first pass/command targeting `SURFACE_SWAPCHAIN_HANDLE` (Late Acquire).
        let mut swapchain_unavailable = false;
        if stream_uses_swapchain(phys_cmds) && external_swapchain_view.is_none() {
            match self.surface.as_ref() {
                Some(s) if s.config.width == 0 || s.config.height == 0 => {
                    swapchain_unavailable = true;
                }
                Some(_) => {}
                None if self.surface_suspended => {
                    swapchain_unavailable = true;
                }
                None => {
                    return Err(NativeKernelError::SurfaceError(
                        "command stream targets SURFACE_SWAPCHAIN_HANDLE but no surface is attached"
                            .to_owned(),
                    ));
                }
            }
        }
        if swapchain_unavailable && !stream_has_persistent_side_effects(phys_cmds) {
            self.frame_uploads.flush_via_queue(&self.queue);
            return Ok(0);
        }
        let mut swapchain_frame: Option<(wgpu::SurfaceTexture, wgpu::TextureView)> = None;
        let mut swapchain_acquire_attempted = false;
        let mut acquire_ns = 0u64;

        if !in_batch {
            let _ = self.pre_reclaim_resizing_pool_textures(phys_cmds);
        }

        // Metal's MTLCommandQueue caps uncommitted command buffers (4096 in wgpu-hal),
        // and wgpu-core allocates 1-2 Metal command buffers per render/compute/copy pass
        // inside CommandEncoder::finish(). Chunking heavy load-burst frames (e.g. hundreds of
        // frame-0 mipgen passes) and draining the GPU between burst chunks keeps steady-state
        // frames at a single unblocked queue.submit() while preventing Metal IOAccelerator
        // transient memory spikes on unified-memory devices.
        let is_gl_backend = self.backend_name.eq_ignore_ascii_case("gl");
        let is_metal_backend = self.backend_name.eq_ignore_ascii_case("metal");
        let android_gl_chunked = is_gl_backend && cfg!(target_os = "android");
        let max_ops_per_encoder: u32 = encoder_op_limit(android_gl_chunked, is_metal_backend);
        let render_chunks = if android_gl_chunked {
            let display = on_display_submitted.is_some()
                && !swapchain_unavailable
                && self.can_acknowledge_display(false);
            #[cfg(not(target_arch = "wasm32"))]
            let display = display && self.surface_cache.feedback_compacted_buffer().is_none();
            RenderChunks::android_gl(
                self.executed_frame_count,
                self.compiled_psos_this_frame,
                self.mobile_post_trim_sync_frames,
                in_batch,
                display,
            )
        } else {
            RenderChunks::Bounded(max_ops_per_encoder)
        };
        let max_mipgen_passes_per_submit: u32 = if android_gl_chunked { 4 } else { 32 };
        let mut batch_overflow_command_buffers: Vec<wgpu::CommandBuffer> = Vec::new();
        // Prefix command buffers finish, submit and drain inside the encode interval.
        // Record them here so the frame accounts for each interval exactly once.
        #[cfg(not(target_arch = "wasm32"))]
        let mut chunks = ChunkTimings::default();
        #[cfg_attr(target_arch = "wasm32", allow(unused_mut))]
        let mut flush_encoder =
            |device: &wgpu::Device,
             queue: &wgpu::Queue,
             enc: &mut wgpu::CommandEncoder,
             ops: &mut u32,
             deferred_tex: &mut Vec<wgpu::Texture>,
             batch_overflow: &mut Vec<wgpu::CommandBuffer>| {
                let finished = std::mem::replace(
                    enc,
                    device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
                        label: Some("forgeax-kernel-frame"),
                    }),
                );
                if in_batch {
                    batch_overflow.push(finished.finish());
                } else {
                    apple_autoreleasepool(|| {
                        #[cfg(not(target_arch = "wasm32"))]
                        let t_finish = std::time::Instant::now();
                        let cmd = finished.finish();
                        #[cfg(not(target_arch = "wasm32"))]
                        let t_submit = std::time::Instant::now();
                        let idx = queue.submit(std::iter::once(cmd));
                        #[cfg(not(target_arch = "wasm32"))]
                        let t_wait = std::time::Instant::now();
                        if android_gl_chunked {
                            let _ = device.poll(wgpu::PollType::Wait {
                                submission_index: Some(idx),
                                timeout: None,
                            });
                        } else {
                            Self::poll_device_on(device);
                        }
                        #[cfg(not(target_arch = "wasm32"))]
                        {
                            chunks.wait_ns += t_wait.elapsed().as_nanos() as u64;
                            chunks.submit_ns += t_wait.duration_since(t_submit).as_nanos() as u64;
                            chunks.finish_ns += t_submit.duration_since(t_finish).as_nanos() as u64;
                        }
                    });
                    for dt in deferred_tex.drain(..) {
                        dt.destroy();
                    }
                }
                *ops = 0;
            };
        let mut mipgen_passes_in_encoder = 0u32;
        let mut deferred_destroy_textures: Vec<wgpu::Texture> = Vec::new();
        #[cfg(not(target_arch = "wasm32"))]
        let mut deferred_destroy_buffers: Vec<wgpu::Buffer> = Vec::new();

        let mut encoder = self
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("forgeax-kernel-frame"),
            });
        let mut ops_in_encoder = 0u32;
        if self.scene_accel_requested_this_frame || stream_requests_scene_accel(phys_cmds) {
            if !self.ray_query_supported() {
                self.scene_accel_requested_this_frame = false;
                self.frame_uploads.flush_via_queue(&self.queue);
                return Err(NativeKernelError::CoreError(
                    "scene acceleration structure binding requires EXPERIMENTAL_RAY_QUERY on the active GPU device"
                        .to_owned(),
                ));
            }
        }
        let indirect_first_instance = self.supports_indirect_first_instance();
        if let Some(scene) = &mut self.scene_4bgl {
            scene.prepare_instance_frustum(
                &self.device,
                indirect_first_instance,
                phys_cmds,
                &mut self.frame_uploads,
            );
        }
        let upload_ring_slot = self.frame_uploads.encode_into_batched(
            &self.device,
            &self.queue,
            &mut encoder,
            in_batch,
            self.frame_batch.deferred_buffers_mut(),
        );
        if let Some(scene) = &self.scene_4bgl {
            scene.encode_instance_frustum(&mut encoder);
        }
        let scene_accel_needed =
            self.scene_accel_requested_this_frame || stream_requests_scene_accel(phys_cmds);
        let mut scene_accel_flushed = !scene_accel_needed;
        // Compositing retained UI later does not imply a Vello raster at frame start.
        #[cfg(feature = "vello-gpu")]
        if render_chunks.reserve_ui(self.pending_vello_ui.is_some()) {
            self.encode_pending_vello_ui(&mut encoder)?;
            ops_in_encoder = ops_in_encoder.saturating_add(32);
        }
        let mut cursor = 0usize;
        let mut executed_passes = 0u32;
        if let Some(ref mut hzb) = self.hzb_occlusion {
            hzb.cancel_frame();
        }
        let mut pending_hzb_late_cull = false;
        let mut active_hzb_depth_view: Option<wgpu::TextureView> = None;
        let mut active_hzb_bounds_mode = 1u32;
        #[cfg(not(target_arch = "wasm32"))]
        let mut stream_ran_sc_feedback = false;

        while cursor < phys_cmds.len() {
            let hdr = phys_cmds[cursor];
            let opcode = (hdr & 0xFFFF) as u16;
            let word_len = (hdr >> 16) as usize;
            if word_len == 0 || cursor + word_len > phys_cmds.len() {
                self.flush_frame_binding_retirements();
                return Err(NativeKernelError::MalformedPhysicalStream(
                    "command word length out of bounds".to_owned(),
                ));
            }

            match opcode {
                PHYS_ENSURE_POOL_TEX => {
                    let slot_id = phys_cmds[cursor + 1];
                    let fsd = phys_cmds[cursor + 2];
                    let format = decode_format_code((fsd & 0xFF) as u8);
                    let is_3d = ((fsd >> 24) & 1) != 0;
                    let samples = if is_3d { 1 } else { ((fsd >> 8) & 0xFF).max(1) };
                    let width = phys_cmds[cursor + 3].max(1);
                    let height = phys_cmds[cursor + 4].max(1);
                    let layers = (phys_cmds[cursor + 5] & 0xFFFF).max(1);
                    let mips = ((phys_cmds[cursor + 5] >> 16) & 0xFFFF).max(1);
                    let usage =
                        pool_texture_usages(phys_cmds[cursor + 6], is_3d, samples, mips, is_gl_backend);

                    let needs_alloc = match self.pool_textures.get(&slot_id) {
                        Some(existing) => {
                            existing.width != width
                                || existing.height != height
                                || existing.format != format
                                || existing.samples != samples
                                || existing.mip_level_count != mips
                                || existing.array_layer_count != layers
                                || existing.is_3d != is_3d
                                || !existing.texture.usage().contains(usage)
                        }
                        None => true,
                    };
                    if needs_alloc {
                        let texture = self.device.create_texture(&wgpu::TextureDescriptor {
                            label: Some("kernel-pool-tex"),
                            size: wgpu::Extent3d {
                                width,
                                height,
                                depth_or_array_layers: layers,
                            },
                            mip_level_count: mips,
                            sample_count: samples,
                            dimension: if is_3d {
                                wgpu::TextureDimension::D3
                            } else {
                                wgpu::TextureDimension::D2
                            },
                            format,
                            usage,
                            view_formats: &[],
                        });
                        let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
                        let cube_view = if !is_3d && samples == 1 && layers >= 6 && width == height {
                            Some(texture.create_view(&wgpu::TextureViewDescriptor {
                                dimension: Some(wgpu::TextureViewDimension::Cube),
                                base_array_layer: 0,
                                array_layer_count: Some(6),
                                base_mip_level: 0,
                                mip_level_count: Some(mips),
                                ..Default::default()
                            }))
                        } else {
                            None
                        };
                        let cube_array_view = if !is_3d
                            && samples == 1
                            && layers >= 6
                            && layers % 6 == 0
                            && width == height
                            && self.supports_cube_array_depth()
                        {
                            Some(texture.create_view(&wgpu::TextureViewDescriptor {
                                dimension: Some(wgpu::TextureViewDimension::CubeArray),
                                base_array_layer: 0,
                                array_layer_count: Some(layers),
                                base_mip_level: 0,
                                mip_level_count: Some(mips),
                                ..Default::default()
                            }))
                        } else {
                            None
                        };
                        let array_view = if !is_3d && samples == 1 {
                            Some(texture.create_view(&wgpu::TextureViewDescriptor {
                                dimension: Some(wgpu::TextureViewDimension::D2Array),
                                base_array_layer: 0,
                                array_layer_count: Some(layers),
                                base_mip_level: 0,
                                mip_level_count: Some(mips),
                                ..Default::default()
                            }))
                        } else {
                            None
                        };
                        if let Some(old) = self.pool_textures.insert(
                            slot_id,
                            NativeTex {
                                texture,
                                view,
                                cube_view,
                                cube_array_view,
                                array_view,
                                width,
                                height,
                                format,
                                samples,
                                mip_level_count: mips,
                                array_layer_count: layers,
                                is_3d,
                                label: None,
                                avg_linear_rgb: [1.0, 1.0, 1.0],
                            },
                        ) {
                            let bytes = Self::tex_bytes(&old);
                            deferred_destroy_textures.push(old.texture);
                            self.note_destroyed_gpu_bytes(bytes);
                        }
                        self.retire_frame_texture_bindings(TEMP_TEXTURE_TAG_BIT | slot_id);
                        if let Some(ref mut s4) = self.scene_4bgl {
                            s4.clear_bound_texture(&self.device, TEMP_TEXTURE_TAG_BIT | slot_id);
                        }
                    }
                }
                PHYS_RETIRE_POOL_TEX => {
                    let slot_id = phys_cmds[cursor + 1];
                    if let Some(old) = self.pool_textures.remove(&slot_id) {
                        let bytes = Self::tex_bytes(&old);
                        deferred_destroy_textures.push(old.texture);
                        self.note_destroyed_gpu_bytes(bytes);
                        self.retire_frame_texture_bindings(TEMP_TEXTURE_TAG_BIT | slot_id);
                        if let Some(ref mut s4) = self.scene_4bgl {
                            s4.clear_bound_texture(&self.device, TEMP_TEXTURE_TAG_BIT | slot_id);
                        }
                    }
                }
                PHYS_DEF_BINDING_SET => {
                    if word_len < 3 {
                        return Err(NativeKernelError::MalformedPhysicalStream(
                            "PHYS_DEF_BINDING_SET truncated header".to_owned(),
                        ));
                    }
                    let set_id = phys_cmds[cursor + 1];
                    let count = phys_cmds[cursor + 2] as usize;
                    if 3usize.saturating_add(count.saturating_mul(3)) > word_len {
                        return Err(NativeKernelError::MalformedPhysicalStream(
                            "PHYS_DEF_BINDING_SET count exceeds command length".to_owned(),
                        ));
                    }
                    let entries = self.frame_binding_sets.entry(set_id).or_default();
                    entries.clear();
                    entries.reserve(count);
                    for i in 0..count {
                        let b = cursor + 3 + i * 3;
                        let sk = phys_cmds[b];
                        let kind = sk >> 16;
                        entries.push(FrameBindingEntry {
                            slot: sk & 0xFFFF,
                            kind,
                            handle: phys_cmds[b + 1],
                            offset: phys_cmds[b + 2],
                        });
                    }
                }
                PHYS_BEGIN_RENDER_PASS => {
                    let label_id = phys_cmds[cursor + 1];
                    let meta = phys_cmds[cursor + 2];
                    let color_count = (meta & 0xFF) as usize;
                    let has_depth = ((meta >> 8) & 1) != 0;
                    let multiview_mask = (meta >> 16) & 0xFF;

                    let mut color_specs: Vec<(u32, u32, u32, u32, u32, u32, [f64; 4])> =
                        Vec::with_capacity(color_count);
                    let mut owned_att_views: Vec<wgpu::TextureView> = Vec::new();
                    let mut color_view_indices: Vec<(Option<usize>, Option<usize>)> =
                        Vec::with_capacity(color_count);
                    let mut pass_targets_swapchain = false;
                    for c in 0..color_count {
                        let base = cursor + 3 + c * 8;
                        let tex_handle = phys_cmds[base];
                        let resolve_handle = phys_cmds[base + 1];
                        if tex_handle == SURFACE_SWAPCHAIN_HANDLE
                            || resolve_handle == SURFACE_SWAPCHAIN_HANDLE
                        {
                            pass_targets_swapchain = true;
                        }
                        let mip_layer = phys_cmds[base + 2];
                        let mip = mip_layer & 0xFFFF;
                        let layer = (mip_layer >> 16) & 0xFFFF;
                        let ls = phys_cmds[base + 3];
                        let load_op = ls & 0xFF;
                        let store_op = (ls >> 8) & 0xFF;
                        let clear = [
                            f32::from_bits(phys_cmds[base + 4]) as f64,
                            f32::from_bits(phys_cmds[base + 5]) as f64,
                            f32::from_bits(phys_cmds[base + 6]) as f64,
                            f32::from_bits(phys_cmds[base + 7]) as f64,
                        ];
                        let sub_idx = if tex_handle != SURFACE_SWAPCHAIN_HANDLE {
                            self.resolve_tex(tex_handle)
                                .and_then(|t| create_attachment_subresource_view(t, mip, layer))
                                .map(|v| {
                                    let idx = owned_att_views.len();
                                    owned_att_views.push(v);
                                    idx
                                })
                        } else {
                            None
                        };
                        let res_idx = if resolve_handle != 0
                            && resolve_handle != SURFACE_SWAPCHAIN_HANDLE
                        {
                            self.resolve_tex(resolve_handle)
                                .and_then(|t| create_attachment_subresource_view(t, mip, layer))
                                .map(|v| {
                                    let idx = owned_att_views.len();
                                    owned_att_views.push(v);
                                    idx
                                })
                        } else {
                            None
                        };
                        color_view_indices.push((sub_idx, res_idx));
                        color_specs.push((
                            tex_handle,
                            resolve_handle,
                            mip,
                            layer,
                            load_op,
                            store_op,
                            clear,
                        ));
                    }

                    let mut depth_view_idx: Option<usize> = None;
                    let depth_spec = if has_depth {
                        let base = cursor + 3 + color_count * 8;
                        let tex_handle = phys_cmds[base];
                        let mip_layer = phys_cmds[base + 1];
                        let mip = mip_layer & 0xFFFF;
                        let layer = (mip_layer >> 16) & 0xFFFF;
                        let lsr = phys_cmds[base + 2];
                        let load_op = lsr & 0xFF;
                        let store_op = (lsr >> 8) & 0xFF;
                        let read_only = ((lsr >> 16) & 1) != 0;
                        let clear_val = f32::from_bits(phys_cmds[base + 3]);
                        // Stencil bits of the load/store word: 17 present, 18 load, 19 discard,
                        // 20 read-only, 24..31 clear value. Absent bits clear to 0 and store.
                        let stencil_ops = if tex_handle != SURFACE_DEPTH_SWAPCHAIN_HANDLE {
                            self.resolve_tex(tex_handle)
                                .filter(|t| t.format.has_stencil_aspect())
                                .filter(|_| ((lsr >> 20) & 1) == 0)
                                .map(|_| {
                                    let present = ((lsr >> 17) & 1) != 0;
                                    wgpu::Operations {
                                        load: if present && ((lsr >> 18) & 1) != 0 {
                                            wgpu::LoadOp::Load
                                        } else {
                                            let clear =
                                                if present { (lsr >> 24) & 0xFF } else { 0 };
                                            wgpu::LoadOp::Clear(clear)
                                        },
                                        store: if present && ((lsr >> 19) & 1) != 0 {
                                            wgpu::StoreOp::Discard
                                        } else {
                                            wgpu::StoreOp::Store
                                        },
                                    }
                                })
                        } else {
                            None
                        };
                        depth_view_idx = if tex_handle != SURFACE_DEPTH_SWAPCHAIN_HANDLE {
                            self.resolve_tex(tex_handle)
                                .and_then(|t| create_attachment_subresource_view(t, mip, layer))
                                .map(|v| {
                                    let idx = owned_att_views.len();
                                    owned_att_views.push(v);
                                    idx
                                })
                        } else {
                            None
                        };
                        Some((tex_handle, load_op, store_op, read_only, clear_val, stencil_ops))
                    } else {
                        None
                    };

                    cursor += word_len;

                    if pass_targets_swapchain {
                        self.acquire_swapchain_frame_if_needed(
                            external_swapchain_view,
                            &mut swapchain_frame,
                            &mut swapchain_acquire_attempted,
                            &mut swapchain_unavailable,
                            &mut acquire_ns,
                        )?;
                    }
                    let swapchain_view = external_swapchain_view
                        .or_else(|| swapchain_frame.as_ref().map(|(_, v)| v));
                    if pass_targets_swapchain && swapchain_view.is_none() {
                        // Swapchain drawable was unavailable (Occluded/Timeout/minimized/suspended):
                        // skip only the swapchain-targeting pass while preserving persistent passes.
                        while cursor < phys_cmds.len() {
                            let chdr = phys_cmds[cursor];
                            let cop = (chdr & 0xFFFF) as u16;
                            let clen = (chdr >> 16) as usize;
                            if clen == 0 || cursor + clen > phys_cmds.len() {
                                return Err(NativeKernelError::MalformedPhysicalStream(
                                    "render pass inner command out of bounds".to_owned(),
                                ));
                            }
                            cursor += clen;
                            if cop == PHYS_END_RENDER_PASS {
                                break;
                            }
                        }
                        continue;
                    }
                    executed_passes += 1;

                    if !scene_accel_flushed
                        && pass_uses_scene_accel(
                            phys_cmds,
                            cursor,
                            PHYS_END_RENDER_PASS,
                            &self.frame_binding_sets,
                        )
                    {
                        self.flush_pending_scene_accel(&mut encoder, &mut ops_in_encoder);
                        scene_accel_flushed = true;
                    }

                    let pass_sample_count: u32 = {
                        let first_h = color_specs
                            .first()
                            .map(|c| c.0)
                            .or_else(|| depth_spec.map(|d| d.0));
                        let s = first_h
                            .and_then(|h| {
                                if h == SURFACE_SWAPCHAIN_HANDLE
                                    || h == SURFACE_DEPTH_SWAPCHAIN_HANDLE
                                {
                                    Some(1)
                                } else {
                                    self.resolve_tex(h).map(|t| t.samples)
                                }
                            })
                            .unwrap_or(1);
                        if s > 1 { 4 } else { 1 }
                    };

                    let pass_color_formats: Vec<wgpu::TextureFormat> = {
                        let mut fmts = Vec::with_capacity(color_specs.len());
                        let mut all_resolved = !color_specs.is_empty();
                        for (tex_h, ..) in &color_specs {
                            let fmt = if *tex_h == SURFACE_SWAPCHAIN_HANDLE {
                                Some(self.swapchain_format())
                            } else {
                                self.resolve_tex(*tex_h).map(|t| t.format)
                            };
                            if let Some(f) = fmt {
                                fmts.push(f);
                            } else {
                                all_resolved = false;
                            }
                        }
                        if all_resolved {
                            fmts
                        } else {
                            Vec::new()
                        }
                    };

                    let pass_depth_format: Option<wgpu::TextureFormat> = depth_spec.and_then(
                        |(tex_h, ..)| {
                            if tex_h == SURFACE_DEPTH_SWAPCHAIN_HANDLE {
                                None
                            } else {
                                self.resolve_tex(tex_h).map(|t| t.format)
                            }
                        },
                    );

                    // Populate persistent BindGroup caches before borrowing `self` immutably for the pass.
                    self.prepare_render_pass_bind_groups(
                        phys_cmds,
                        cursor,
                        pass_sample_count,
                        &pass_color_formats,
                        pass_depth_format,
                    );

                    // Only the default surface and an unmodified fullscreen draw are eligible.
                    // The compositor decides whether its retained content needs its own pass.
                    #[cfg(feature = "vello-gpu")]
                    let overlay = if !has_depth
                        && multiview_mask == 0
                        && matches!(color_specs.as_slice(),
                            [(SURFACE_SWAPCHAIN_HANDLE, 0, 0, 0, _, store, _)] if *store != STORE_OP_DISCARD)
                    {
                        fullscreen_overlay(&phys_cmds[cursor..]).and_then(|id| {
                            let target = swapchain_view?.texture();
                            if self.pending_vello_ui.as_ref().is_some_and(|ui| ui.tex_id == id)
                                || self.vello_gpu_host.is_none()
                                || target.format() != self.swapchain_format()
                                || target.sample_count() != 1
                                || target.mip_level_count() != 1
                                || target.depth_or_array_layers() != 1
                            {
                                return None;
                            }
                            #[cfg(not(target_arch = "wasm32"))]
                            let start = std::time::Instant::now();
                            let draws = self.ui_compositor.prepare_overlay(
                                &self.device,
                                &self.queue,
                                id,
                                target,
                                &self.dynamic_textures,
                                &self.textures,
                            );
                            #[cfg(not(target_arch = "wasm32"))]
                            {
                                self.frame_vello_ui_ns += start.elapsed().as_nanos() as u64;
                            }
                            draws
                        })
                    } else {
                        None
                    };
                    let pass_labels = self.pass_labels.clone();
                    let pass_label = pass_labels
                        .get(label_id as usize)
                        .map_or("kernel-raster-pass", String::as_str);
                    #[cfg(feature = "vello-gpu")]
                    let (label_id, pass_label) = if overlay.is_some() {
                        (crate::pass_timing::OVERLAY_LABEL_ID, crate::pass_timing::OVERLAY_LABEL)
                    } else {
                        (label_id, pass_label)
                    };
                    let timing_writes = self.pass_timing.as_mut().and_then(|timing| {
                        timing.pass_writes(label_id, crate::pass_timing::PASS_KIND_RASTER)
                    });

                    let mut active_pass_is_hzb_early = false;
                    let mut active_pass_is_hzb_late = false;
                    if let (
                        Some(tp),
                        Some((depth_h, depth_load_op, depth_store_op, depth_read_only, _, _)),
                    ) = (self.hzb_two_phase_pending.as_ref(), depth_spec)
                    {
                        if !depth_read_only
                            && depth_h != SURFACE_DEPTH_SWAPCHAIN_HANDLE
                            && self.scene_4bgl.is_some()
                        {
                            let matches_target = if tp.require_visible_surface_target {
                                color_count == 8
                                    && pass_color_formats.get(6)
                                        == Some(&wgpu::TextureFormat::Rgba32Uint)
                            } else {
                                color_count >= 1 && depth_store_op != STORE_OP_DISCARD
                            };
                            if matches_target {
                                let is_early_clear = depth_load_op != LOAD_OP_LOAD;
                                let depth_sample_view = self.resolve_tex(depth_h).map(|t| {
                                    let aspect = if t.format.has_stencil_aspect() {
                                        wgpu::TextureAspect::DepthOnly
                                    } else {
                                        wgpu::TextureAspect::All
                                    };
                                    t.texture.create_view(&wgpu::TextureViewDescriptor {
                                        label: Some("kernel.hzb.depth-sample"),
                                        format: None,
                                        dimension: Some(wgpu::TextureViewDimension::D2),
                                        usage: None,
                                        aspect,
                                        base_mip_level: 0,
                                        mip_level_count: Some(1),
                                        base_array_layer: 0,
                                        array_layer_count: Some(1),
                                    })
                                });
                                if is_early_clear {
                                    if let Some(dview) = depth_sample_view {
                                        let tp_cloned = tp.clone();
                                        let hzb = self
                                            .hzb_occlusion
                                            .get_or_insert_with(HzbOcclusionController::new);
                                        let has_bounds = if tp_cloned.bounds_mode == 0 {
                                            self.scene_4bgl
                                                .as_ref()
                                                .and_then(|s4| {
                                                    s4.visible_surface_prev_objects_buffer()
                                                })
                                                .is_some()
                                        } else {
                                            hzb.object_bounds_buffer().is_some()
                                        };
                                        if has_bounds
                                            && hzb.prepare_frame(
                                                &self.device,
                                                self.frame_batch.deferred_textures_mut(),
                                                &tp_cloned,
                                            )
                                        {
                                            if let Some(ref s4) = self.scene_4bgl {
                                                let ext_bounds = if tp_cloned.bounds_mode == 0 {
                                                    s4.visible_surface_prev_objects_buffer()
                                                } else {
                                                    None
                                                };
                                                hzb.encode_early_cull(
                                                    &self.device,
                                                    &mut encoder,
                                                    s4.scene_objects_buffer(),
                                                    s4.instance_rows_buffer(),
                                                    ext_bounds,
                                                );
                                                active_pass_is_hzb_early = true;
                                                active_hzb_depth_view = Some(dview);
                                                active_hzb_bounds_mode = tp_cloned.bounds_mode;
                                            }
                                        }
                                    }
                                } else if self
                                    .hzb_occlusion
                                    .as_ref()
                                    .is_some_and(|h| h.is_active_in_frame())
                                {
                                    if let Some(dview) = depth_sample_view {
                                        active_pass_is_hzb_late = true;
                                        active_hzb_depth_view = Some(dview);
                                    }
                                }
                            }
                        }
                    }

                    {
                        let mut rpass = {
                            let color_attachments: Vec<Option<wgpu::RenderPassColorAttachment<'_>>> =
                                color_specs
                                    .iter()
                                    .enumerate()
                                    .map(
                                        |(
                                            i,
                                            (tex_h, res_h, _mip, layer, load_op, store_op, clear),
                                        )| {
                                            let (sub_idx, res_idx) = color_view_indices[i];
                                            // WebGPU requires the slice of a 3D colour attachment.
                                            let depth_slice = self
                                                .resolve_tex(*tex_h)
                                                .filter(|tex| tex.is_3d)
                                                .map(|_| *layer);
                                            let target_view: Option<&wgpu::TextureView> =
                                                if *tex_h == SURFACE_SWAPCHAIN_HANDLE {
                                                    swapchain_view
                                                } else if let Some(idx) = sub_idx {
                                                    Some(&owned_att_views[idx])
                                                } else {
                                                    self.resolve_tex(*tex_h).map(|pt| &pt.view)
                                                };
                                            target_view.map(|view| {
                                                let resolve_target =
                                                    if *res_h == SURFACE_SWAPCHAIN_HANDLE {
                                                        swapchain_view
                                                    } else if let Some(idx) = res_idx {
                                                        Some(&owned_att_views[idx])
                                                    } else {
                                                        self.resolve_tex(*res_h).map(|rt| &rt.view)
                                                    };
                                                wgpu::RenderPassColorAttachment {
                                                    view,
                                                    depth_slice,
                                                    resolve_target,
                                                    ops: wgpu::Operations {
                                                        load: if *load_op == LOAD_OP_LOAD {
                                                            wgpu::LoadOp::Load
                                                        } else {
                                                            wgpu::LoadOp::Clear(wgpu::Color {
                                                                r: clear[0],
                                                                g: clear[1],
                                                                b: clear[2],
                                                                a: clear[3],
                                                            })
                                                        },
                                                        store: if *store_op == STORE_OP_DISCARD {
                                                            wgpu::StoreOp::Discard
                                                        } else {
                                                            wgpu::StoreOp::Store
                                                        },
                                                    },
                                                }
                                            })
                                        },
                                    )
                                    .collect();

                            let depth_attachment = depth_spec.and_then(
                                |(tex_h, load_op, store_op, read_only, clear_val, stencil_ops)| {
                                    let dview = if tex_h == SURFACE_DEPTH_SWAPCHAIN_HANDLE {
                                        external_depth_view
                                    } else if let Some(idx) = depth_view_idx {
                                        Some(&owned_att_views[idx])
                                    } else {
                                        self.resolve_tex(tex_h).map(|dt| &dt.view)
                                    };
                                    dview.map(|view| wgpu::RenderPassDepthStencilAttachment {
                                        view,
                                        depth_ops: if read_only {
                                            None
                                        } else {
                                            Some(wgpu::Operations {
                                                load: if load_op == LOAD_OP_LOAD {
                                                    wgpu::LoadOp::Load
                                                } else {
                                                    wgpu::LoadOp::Clear(clear_val)
                                                },
                                                store: if store_op == STORE_OP_DISCARD {
                                                    wgpu::StoreOp::Discard
                                                } else {
                                                    wgpu::StoreOp::Store
                                                },
                                            })
                                        },
                                        stencil_ops,
                                    })
                                },
                            );

                            encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                                label: Some(pass_label),
                                color_attachments: &color_attachments,
                                depth_stencil_attachment: depth_attachment,
                                timestamp_writes: timing_writes.as_ref().map(
                                    |(query_set, first)| wgpu::RenderPassTimestampWrites {
                                        query_set,
                                        beginning_of_pass_write_index: Some(*first),
                                        end_of_pass_write_index: Some(*first + 1),
                                    },
                                ),
                                occlusion_query_set: None,
                                multiview_mask: std::num::NonZeroU32::new(multiview_mask),
                            })
                        };

                        let mut bg_cursor = 0usize;
                        let mut shadow_bg_cursor = 0usize;
                        let mut fss_view_bg_cursor = 0usize;
                        let mut custom_bg_cursor = 0usize;
                        let mut active_shadow_bg_idx: Option<usize> = None;
                        let mut active_fss_view_bg_idx: Option<usize> = None;
                        let mut active_pso_cmd: Option<[u32; 5]> = None;
                        let mut active_pso_split_layout: Option<u32> = None;
                        let mut active_split_bindings: (
                            [SplitStreamBinding; MAX_SPLIT_VERTEX_STREAMS],
                            usize,
                        ) = (
                            [SplitStreamBinding {
                                gpu_slot: 0,
                                stream_index: 0,
                            }; MAX_SPLIT_VERTEX_STREAMS],
                            0,
                        );
                        let mut active_vb0_split: Option<(u32, u32)> = None;
                        let mut active_vb0_split_stream_sig: u64 = 0;
                        let mut active_vb0_split_slots_mask: u32 = 0;
                        let mut bound_vbs: [Option<BoundVbKey>; 8] = [None; 8];
                        let mut bound_ib: Option<BoundIbKey> = None;
                        let mut bound_group3: Option<BoundGroup3> = None;
                        let mut active_pso_layout_kind = PsoLayoutKind::Custom;
                        let mut active_pso_has_custom_mat_layout = false;
                        let mut active_pso_custom_mat_layout_idx: Option<usize> = None;
                        let mut pipeline_bound = false;
                        let mut last_pipeline = None;
                        let mut bound_scene_groups = false;
                        let mut bound_view_offset: Option<u32> = None;
                        let mut bound_material: Option<(u32, Option<usize>, PsoLayoutKind)> = None;
                        let mut current_view_offset = 0u32;
                        let mut current_material_id = 0u32;
                        let mut active_rows_source = 0u32;
                        let hzb_first_instance = (active_pass_is_hzb_early
                            || active_pass_is_hzb_late)
                            && indirect_first_instance;
                        while cursor < phys_cmds.len() {
                            let chdr = phys_cmds[cursor];
                            let cop = (chdr & 0xFFFF) as u16;
                            let clen = (chdr >> 16) as usize;
                            if clen == 0 || cursor + clen > phys_cmds.len() {
                                return Err(NativeKernelError::MalformedPhysicalStream(
                                    "render pass inner command out of bounds".to_owned(),
                                ));
                            }
                            match cop {
                                PHYS_END_RENDER_PASS => {
                                    cursor += clen;
                                    break;
                                }
                                PHYS_SET_PSO => {
                                    let w0 = phys_cmds[cursor + 1];
                                    let w1 = phys_cmds[cursor + 2];
                                    let w2 = phys_cmds[cursor + 3];
                                    let w3 = phys_cmds[cursor + 4];
                                    let slot_id = phys_cmds[cursor + 5];
                                    active_pso_split_layout = None;
                                    active_split_bindings.1 = 0;
                                    let base_entry = self.resolve_pso_for_pass(
                                        w0,
                                        w1,
                                        w2,
                                        w3,
                                        slot_id,
                                        pass_sample_count,
                                        &pass_color_formats,
                                        pass_depth_format,
                                    );
                                    let meta_entry = base_entry.or_else(|| {
                                        self.resolve_any_split_stream_pso_for_pass(
                                            w0,
                                            w1,
                                            w2,
                                            w3,
                                            pass_sample_count,
                                            &pass_color_formats,
                                            pass_depth_format,
                                        )
                                    });
                                    if let Some(entry) = meta_entry {
                                        if let Some(base) = base_entry {
                                            bind_pipeline(&mut last_pipeline, &base.pipeline, |p| {
                                                rpass.set_pipeline(p);
                                            });
                                            pipeline_bound = true;
                                        } else {
                                            pipeline_bound = false;
                                        }
                                        active_pso_cmd = Some([w0, w1, w2, w3, slot_id]);
                                        let prev_kind = active_pso_layout_kind;
                                        active_pso_layout_kind =
                                            self.resolve_pso_layout_kind(w0, w1, w2, w3);
                                        active_pso_has_custom_mat_layout =
                                            entry.has_custom_mat_layout;
                                        active_pso_custom_mat_layout_idx =
                                            entry.custom_mat_layout_idx;
                                        if let Some(&(pos, bg_idx)) =
                                            self.pass_fss_view_bgs.get(fss_view_bg_cursor)
                                        {
                                            if pos == cursor {
                                                if active_fss_view_bg_idx != Some(bg_idx) {
                                                    bound_view_offset = None;
                                                }
                                                active_fss_view_bg_idx = Some(bg_idx);
                                                fss_view_bg_cursor += 1;
                                            }
                                        }
                                        if prev_kind != active_pso_layout_kind {
                                            bound_scene_groups = false;
                                            bound_view_offset = None;
                                            bound_material = None;
                                            bound_group3 = None;
                                        }
                                        if active_pso_layout_kind.uses_4bgl_pass_groups() {
                                            if let Some(ref s4) = self.scene_4bgl {
                                                if bound_view_offset != Some(current_view_offset) {
                                                    let view_bg = if active_pso_layout_kind
                                                        == PsoLayoutKind::ForwardScreenShadow
                                                    {
                                                        match active_fss_view_bg_idx {
                                                            Some(idx) => {
                                                                s4.forward_screen_shadow_view_bg(
                                                                    idx,
                                                                )
                                                            }
                                                            None => &s4.view_bind_group,
                                                        }
                                                    } else {
                                                        &s4.view_bind_group
                                                    };
                                                    rpass.set_bind_group(
                                                        0,
                                                        view_bg,
                                                        &[current_view_offset],
                                                    );
                                                    bound_view_offset = Some(current_view_offset);
                                                }
                                                if active_pso_layout_kind.uses_4bgl_material_slot()
                                                {
                                                    let wanted_mat = (
                                                        current_material_id,
                                                        active_pso_custom_mat_layout_idx,
                                                        active_pso_layout_kind,
                                                    );
                                                    if current_material_id != 0
                                                        && bound_material != Some(wanted_mat)
                                                    {
                                                        let bg = if active_pso_layout_kind
                                                            == PsoLayoutKind::DepthPositionOnly
                                                        {
                                                            s4.depth_pos_only_mat_bg(
                                                                current_material_id,
                                                            )
                                                        } else {
                                                            self.materials
                                                                .get(&current_material_id)
                                                                .and_then(|mat| {
                                                                    if active_pso_has_custom_mat_layout
                                                                    {
                                                                        active_pso_custom_mat_layout_idx
                                                                            .and_then(|idx| {
                                                                                mat.override_custom_bind_groups
                                                                                    .get(&idx)
                                                                            })
                                                                            .or(mat
                                                                                .custom_bind_group
                                                                                .as_ref())
                                                                            .or(mat
                                                                                .bind_group
                                                                                .as_ref())
                                                                    } else {
                                                                        mat.bind_group.as_ref()
                                                                    }
                                                                })
                                                        };
                                                        if let Some(bg) = bg {
                                                            rpass.set_bind_group(1, bg, &[]);
                                                            bound_material = Some(wanted_mat);
                                                        }
                                                    }
                                                }
                                                if !bound_scene_groups {
                                                    let g2 = match active_pso_layout_kind {
                                                        PsoLayoutKind::DepthPositionOnly => s4
                                                            .depth_pos_only_scene_bg()
                                                            .unwrap_or(&s4.mesh_scene_bind_group),
                                                        PsoLayoutKind::ForwardScreenShadow => s4
                                                            .forward_screen_shadow_scene_bg()
                                                            .unwrap_or(&s4.mesh_scene_bind_group),
                                                        _ => match active_shadow_bg_idx {
                                                            Some(idx) => s4.shadow_bg(idx),
                                                            None => &s4.mesh_scene_bind_group,
                                                        },
                                                    };
                                                    let visible_surface = active_pso_layout_kind
                                                        == PsoLayoutKind::DeferredVisibleSurface;
                                                    rpass.set_bind_group(2, g2, &[]);
                                                    let g3_key = BoundGroup3::Scene4Bgl {
                                                        visible_surface,
                                                        rows_source: active_rows_source,
                                                    };
                                                    if bound_group3 != Some(g3_key) {
                                                        let g3 = s4.group3_bind_group(
                                                            visible_surface,
                                                            active_rows_source,
                                                        );
                                                        rpass.set_bind_group(3, g3, &[]);
                                                        self.record_g3_bind();
                                                        bound_group3 = Some(g3_key);
                                                    }
                                                    bound_scene_groups = true;
                                                }
                                            }
                                        } else {
                                            bound_scene_groups = false;
                                            bound_view_offset = None;
                                            bound_material = None;
                                            bound_group3 = None;
                                        }
                                    } else {
                                        pipeline_bound = false;
                                        active_pso_cmd = None;
                                        active_pso_layout_kind = PsoLayoutKind::Custom;
                                        active_pso_has_custom_mat_layout = false;
                                        active_pso_custom_mat_layout_idx = None;
                                        bound_view_offset = None;
                                        bound_material = None;
                                        bound_group3 = None;
                                    }
                                }
                                PHYS_SET_BIND_GROUP => {
                                    let slot = phys_cmds[cursor + 1];
                                    let set_id = phys_cmds[cursor + 2];
                                    let mut handled_custom = false;
                                    let allow_custom_bg = !active_pso_layout_kind
                                        .uses_4bgl_pass_groups()
                                        || (active_pso_layout_kind
                                            == PsoLayoutKind::DeferredLighting
                                            && slot == BGL_SLOT_MATERIAL)
                                        || (active_pso_layout_kind.uses_4bgl_pass_groups()
                                            && slot == BGL_SLOT_INSTANCES
                                            && set_id != 0);
                                    if allow_custom_bg {
                                        if let Some(&(pos, bg_slot, bg_idx)) =
                                            self.pass_custom_bgs.get(custom_bg_cursor)
                                        {
                                            if pos == cursor {
                                                if active_pso_layout_kind
                                                    == PsoLayoutKind::ForwardShadowProject
                                                {
                                                    if let Some(ref s4) = self.scene_4bgl {
                                                        if bg_slot == 0 {
                                                            let (mut view_off, mut proj_off) =
                                                                (0u32, 0u32);
                                                            if let Some(entries) =
                                                                self.frame_binding_sets.get(&set_id)
                                                            {
                                                                for e in entries {
                                                                    if e.slot == 1
                                                                        && e.kind
                                                                            == BINDING_KIND_UNIFORM_SLICE
                                                                    {
                                                                        proj_off = e.handle;
                                                                    } else if e.slot == 2
                                                                        && e.kind
                                                                            == BINDING_KIND_UNIFORM_SLICE
                                                                    {
                                                                        view_off = e.handle;
                                                                    }
                                                                }
                                                            }
                                                            rpass.set_bind_group(
                                                                0,
                                                                s4.forward_shadow_project_view_bg(
                                                                    bg_idx,
                                                                ),
                                                                &[view_off, proj_off],
                                                            );
                                                        } else if bg_slot == 1 {
                                                            rpass.set_bind_group(
                                                                1,
                                                                s4.forward_shadow_project_depth_bg(
                                                                    bg_idx,
                                                                ),
                                                                &[],
                                                            );
                                                        }
                                                    }
                                                } else {
                                                    let dyn_len = if clen >= 4 {
                                                        phys_cmds[cursor + 3] as usize
                                                    } else {
                                                        0
                                                    };
                                                    let dyn_slice = if dyn_len > 0
                                                        && cursor + 4 + dyn_len <= phys_cmds.len()
                                                    {
                                                        &phys_cmds
                                                            [cursor + 4..cursor + 4 + dyn_len]
                                                    } else {
                                                        &[]
                                                    };
                                                    if bg_slot == BGL_SLOT_INSTANCES {
                                                        if dyn_slice.len() <= 4 {
                                                            let mut dyn_offsets = [0u32; 4];
                                                            dyn_offsets[..dyn_slice.len()]
                                                                .copy_from_slice(dyn_slice);
                                                            let g3_key = BoundGroup3::Custom {
                                                                bg_idx,
                                                                dyn_len: dyn_slice.len() as u8,
                                                                dyn_offsets,
                                                            };
                                                            if bound_group3 != Some(g3_key) {
                                                                rpass.set_bind_group(
                                                                    bg_slot,
                                                                    &self.frame_bg_cache[bg_idx],
                                                                    dyn_slice,
                                                                );
                                                                self.record_g3_bind();
                                                                bound_group3 = Some(g3_key);
                                                            }
                                                        } else {
                                                            rpass.set_bind_group(
                                                                bg_slot,
                                                                &self.frame_bg_cache[bg_idx],
                                                                dyn_slice,
                                                            );
                                                            self.record_g3_bind();
                                                            bound_group3 = None;
                                                        }
                                                    } else {
                                                        rpass.set_bind_group(
                                                            bg_slot,
                                                            &self.frame_bg_cache[bg_idx],
                                                            dyn_slice,
                                                        );
                                                    }
                                                }
                                                custom_bg_cursor += 1;
                                                handled_custom = true;
                                            }
                                        }
                                    }
                                    if !handled_custom {
                                        if slot == BGL_SLOT_VIEW {
                                            if clen >= 5 {
                                                current_view_offset = phys_cmds[cursor + 4];
                                            }
                                            if let Some(&(pos, bg_idx)) =
                                                self.pass_shadow_bgs.get(shadow_bg_cursor)
                                            {
                                                if pos == cursor {
                                                    active_shadow_bg_idx = Some(bg_idx);
                                                    shadow_bg_cursor += 1;
                                                    bound_scene_groups = false;
                                                }
                                            } else if set_id == 0 && active_shadow_bg_idx.is_some()
                                            {
                                                active_shadow_bg_idx = None;
                                                bound_scene_groups = false;
                                            }
                                            if let Some(&(pos, bg_idx)) =
                                                self.pass_fss_view_bgs.get(fss_view_bg_cursor)
                                            {
                                                if pos == cursor {
                                                    active_fss_view_bg_idx = Some(bg_idx);
                                                    fss_view_bg_cursor += 1;
                                                    if active_pso_layout_kind
                                                        == PsoLayoutKind::ForwardScreenShadow
                                                    {
                                                        bound_view_offset = None;
                                                    }
                                                }
                                            }
                                            if clen >= 5
                                                && active_pso_layout_kind.uses_4bgl_pass_groups()
                                            {
                                                if let Some(ref s4) = self.scene_4bgl {
                                                    if bound_view_offset
                                                        != Some(current_view_offset)
                                                    {
                                                        let view_bg = if active_pso_layout_kind
                                                            == PsoLayoutKind::ForwardScreenShadow
                                                        {
                                                            match active_fss_view_bg_idx {
                                                                Some(idx) => s4
                                                                    .forward_screen_shadow_view_bg(
                                                                        idx,
                                                                    ),
                                                                None => &s4.view_bind_group,
                                                            }
                                                        } else {
                                                            &s4.view_bind_group
                                                        };
                                                        rpass.set_bind_group(
                                                            0,
                                                            view_bg,
                                                            &[current_view_offset],
                                                        );
                                                        bound_view_offset =
                                                            Some(current_view_offset);
                                                    }
                                                    if !bound_scene_groups {
                                                        let g2 = match active_pso_layout_kind {
                                                            PsoLayoutKind::DepthPositionOnly => s4
                                                                .depth_pos_only_scene_bg()
                                                                .unwrap_or(
                                                                    &s4.mesh_scene_bind_group,
                                                                ),
                                                            PsoLayoutKind::ForwardScreenShadow => {
                                                                s4.forward_screen_shadow_scene_bg()
                                                                    .unwrap_or(
                                                                        &s4.mesh_scene_bind_group,
                                                                    )
                                                            }
                                                            _ => match active_shadow_bg_idx {
                                                                Some(idx) => s4.shadow_bg(idx),
                                                                None => &s4.mesh_scene_bind_group,
                                                            },
                                                        };
                                                        let visible_surface =
                                                            active_pso_layout_kind
                                                                == PsoLayoutKind::DeferredVisibleSurface;
                                                        rpass.set_bind_group(2, g2, &[]);
                                                        let g3_key = BoundGroup3::Scene4Bgl {
                                                            visible_surface,
                                                            rows_source: active_rows_source,
                                                        };
                                                        if bound_group3 != Some(g3_key) {
                                                            let g3 = s4.group3_bind_group(
                                                                visible_surface,
                                                                active_rows_source,
                                                            );
                                                            rpass.set_bind_group(3, g3, &[]);
                                                            self.record_g3_bind();
                                                            bound_group3 = Some(g3_key);
                                                        }
                                                        bound_scene_groups = true;
                                                    }
                                                }
                                            }
                                        } else if slot == BGL_SLOT_MATERIAL && clen >= 3 {
                                            current_material_id = set_id;
                                            let wanted_mat = (
                                                current_material_id,
                                                active_pso_custom_mat_layout_idx,
                                                active_pso_layout_kind,
                                            );
                                            if active_pso_layout_kind.uses_4bgl_material_slot()
                                                && bound_material != Some(wanted_mat)
                                            {
                                                let bg = if active_pso_layout_kind
                                                    == PsoLayoutKind::DepthPositionOnly
                                                {
                                                    self.scene_4bgl.as_ref().and_then(|s4| {
                                                        s4.depth_pos_only_mat_bg(
                                                            current_material_id,
                                                        )
                                                    })
                                                } else {
                                                    self.materials
                                                        .get(&current_material_id)
                                                        .and_then(|mat| {
                                                            if active_pso_has_custom_mat_layout {
                                                                active_pso_custom_mat_layout_idx
                                                                    .and_then(|idx| {
                                                                        mat.override_custom_bind_groups
                                                                            .get(&idx)
                                                                    })
                                                                    .or(mat
                                                                        .custom_bind_group
                                                                        .as_ref())
                                                                    .or(mat.bind_group.as_ref())
                                                            } else {
                                                                mat.bind_group.as_ref()
                                                            }
                                                        })
                                                };
                                                if let Some(bg) = bg {
                                                    rpass.set_bind_group(1, bg, &[]);
                                                    bound_material = Some(wanted_mat);
                                                }
                                            }
                                        } else if slot == BGL_SLOT_INSTANCES
                                            && set_id == 0
                                            && active_pso_layout_kind.uses_4bgl_pass_groups()
                                        {
                                            if let Some(ref s4) = self.scene_4bgl {
                                                let visible_surface = active_pso_layout_kind
                                                    == PsoLayoutKind::DeferredVisibleSurface;
                                                let g3_key = BoundGroup3::Scene4Bgl {
                                                    visible_surface,
                                                    rows_source: active_rows_source,
                                                };
                                                if bound_group3 != Some(g3_key) {
                                                    let g3 = s4.group3_bind_group(
                                                        visible_surface,
                                                        active_rows_source,
                                                    );
                                                    rpass.set_bind_group(3, g3, &[]);
                                                    self.record_g3_bind();
                                                    bound_group3 = Some(g3_key);
                                                }
                                            }
                                        }
                                    }
                                }
                                PHYS_SET_VB => {
                                    let raw_slot = phys_cmds[cursor + 1];
                                    let is_buf = (raw_slot & 0x8000_0000) != 0;
                                    let slot = raw_slot & 0x7fff_ffff;
                                    let mesh_or_buf = phys_cmds[cursor + 2];
                                    let off = phys_cmds[cursor + 3] as u64;
                                    if is_buf {
                                        if slot == 0 {
                                            active_vb0_split = None;
                                            active_vb0_split_stream_sig = 0;
                                            active_vb0_split_slots_mask = 0;
                                        } else if slot < 32
                                            && (active_vb0_split_slots_mask & (1u32 << slot)) != 0
                                        {
                                            active_vb0_split_stream_sig = 0;
                                        }
                                        let vb_key = BoundVbKey::RawBuf(mesh_or_buf, off);
                                        let cached = (slot as usize) < bound_vbs.len()
                                            && bound_vbs[slot as usize] == Some(vb_key);
                                        if !cached {
                                            if let Some(buf) = self.buffers.get(&mesh_or_buf) {
                                                rpass.set_vertex_buffer(slot, buf.slice(off..));
                                                self.record_vb_bind();
                                                if (slot as usize) < bound_vbs.len() {
                                                    bound_vbs[slot as usize] = Some(vb_key);
                                                }
                                            }
                                        }
                                    } else if let Some(&ext_bid) =
                                        if slot == 0 && !self.meshes.external_vb.is_empty() {
                                            self.meshes.external_vb.get(&mesh_or_buf)
                                        } else {
                                            None
                                        }
                                    {
                                        active_vb0_split = None;
                                        active_vb0_split_stream_sig = 0;
                                        active_vb0_split_slots_mask = 0;
                                        let vb_key = BoundVbKey::RawBuf(ext_bid, off);
                                        if bound_vbs[0] != Some(vb_key) {
                                            if let Some(ext_buf) = self.buffers.get(&ext_bid) {
                                                rpass.set_vertex_buffer(0, ext_buf.slice(off..));
                                                self.record_vb_bind();
                                                bound_vbs[0] = Some(vb_key);
                                            }
                                        }
                                    } else if let Some(mesh) = self.meshes.get(&mesh_or_buf) {
                                        if slot == 0 && off == 0 && mesh.split_layout_id != 0 {
                                            // Keep bound split-stream slices across repeated binds of the exact same mesh.
                                            let same_split = active_vb0_split
                                                == Some((mesh_or_buf, mesh.split_layout_id))
                                                && active_vb0_split_stream_sig != 0;
                                            if !same_split {
                                                active_vb0_split =
                                                    Some((mesh_or_buf, mesh.split_layout_id));
                                                active_vb0_split_stream_sig = 0;
                                                active_vb0_split_slots_mask = 0;
                                            }
                                        } else {
                                            if slot == 0 {
                                                active_vb0_split = None;
                                                active_vb0_split_stream_sig = 0;
                                                active_vb0_split_slots_mask = 0;
                                            } else if slot < 32
                                                && (active_vb0_split_slots_mask & (1u32 << slot))
                                                    != 0
                                            {
                                                active_vb0_split_stream_sig = 0;
                                            }
                                            let vb_key = BoundVbKey::MeshVb(mesh_or_buf, off);
                                            let cached = (slot as usize) < bound_vbs.len()
                                                && bound_vbs[slot as usize] == Some(vb_key);
                                            if !cached {
                                                rpass.set_vertex_buffer(slot, mesh.vb.slice(off..));
                                                self.record_vb_bind();
                                                if (slot as usize) < bound_vbs.len() {
                                                    bound_vbs[slot as usize] = Some(vb_key);
                                                }
                                            }
                                        }
                                    } else {
                                        if slot == 0 {
                                            active_vb0_split = None;
                                            active_vb0_split_stream_sig = 0;
                                            active_vb0_split_slots_mask = 0;
                                        } else if slot < 32
                                            && (active_vb0_split_slots_mask & (1u32 << slot)) != 0
                                        {
                                            active_vb0_split_stream_sig = 0;
                                        }
                                        let vb_key = BoundVbKey::RawBuf(mesh_or_buf, off);
                                        let cached = (slot as usize) < bound_vbs.len()
                                            && bound_vbs[slot as usize] == Some(vb_key);
                                        if !cached {
                                            if let Some(buf) = self.buffers.get(&mesh_or_buf) {
                                                rpass.set_vertex_buffer(slot, buf.slice(off..));
                                                self.record_vb_bind();
                                                if (slot as usize) < bound_vbs.len() {
                                                    bound_vbs[slot as usize] = Some(vb_key);
                                                }
                                            }
                                        }
                                    }
                                }
                                PHYS_SET_IB => {
                                    let mesh_or_buf = phys_cmds[cursor + 1];
                                    let flags = phys_cmds[cursor + 2];
                                    let is_raw_buf = (flags & 0x8000_0000) != 0;
                                    let is_u32 = (flags & 1) != 0;
                                    let off = phys_cmds[cursor + 3] as u64;
                                    let fmt = if is_u32 {
                                        wgpu::IndexFormat::Uint32
                                    } else {
                                        wgpu::IndexFormat::Uint16
                                    };
                                    if is_raw_buf {
                                        let ib_key = BoundIbKey::RawBuf(mesh_or_buf, off, is_u32);
                                        if bound_ib != Some(ib_key) {
                                            if let Some(buf) = self.buffers.get(&mesh_or_buf) {
                                                rpass.set_index_buffer(buf.slice(off..), fmt);
                                                self.record_ib_bind();
                                                bound_ib = Some(ib_key);
                                            }
                                        }
                                    } else if let Some(Some(ib)) =
                                        self.meshes.get(&mesh_or_buf).map(|m| m.ib.as_ref())
                                    {
                                        let ib_key = BoundIbKey::MeshIb(mesh_or_buf, off, is_u32);
                                        if bound_ib != Some(ib_key) {
                                            rpass.set_index_buffer(ib.slice(off..), fmt);
                                            self.record_ib_bind();
                                            bound_ib = Some(ib_key);
                                        }
                                    } else {
                                        let ib_key = BoundIbKey::RawBuf(mesh_or_buf, off, is_u32);
                                        if bound_ib != Some(ib_key) {
                                            if let Some(buf) = self.buffers.get(&mesh_or_buf) {
                                                rpass.set_index_buffer(buf.slice(off..), fmt);
                                                self.record_ib_bind();
                                                bound_ib = Some(ib_key);
                                            }
                                        }
                                    }
                                }
                                PHYS_DRAW => {
                                    if self.prepare_draw_pipeline(
                                        &mut rpass,
                                        active_pso_cmd,
                                        active_vb0_split,
                                        &mut active_pso_split_layout,
                                        &mut active_split_bindings,
                                        &mut active_vb0_split_stream_sig,
                                        &mut active_vb0_split_slots_mask,
                                        &mut bound_vbs,
                                        &mut pipeline_bound,
                                        &mut last_pipeline,
                                        pass_sample_count,
                                        &pass_color_formats,
                                        pass_depth_format,
                                    ) {
                                        let vc = phys_cmds[cursor + 1];
                                        let ic = phys_cmds[cursor + 2];
                                        let fv = phys_cmds[cursor + 3];
                                        let raw_fi = phys_cmds[cursor + 4];
                                        let fi = if (raw_fi & BATCH_INSTANCE_BIT) != 0 {
                                            let base = self
                                                .scene_4bgl
                                                .as_ref()
                                                .map_or(0, |s4| s4.batch_instance_rows_base());
                                            base + (raw_fi & !BATCH_INSTANCE_BIT)
                                        } else {
                                            raw_fi
                                        };
                                        rpass.draw(fv..fv + vc, fi..fi + ic);
                                        draw_count = draw_count.saturating_add(1);
                                    }
                                }
                                PHYS_DRAW_INDEXED => {
                                    if self.prepare_draw_pipeline(
                                        &mut rpass,
                                        active_pso_cmd,
                                        active_vb0_split,
                                        &mut active_pso_split_layout,
                                        &mut active_split_bindings,
                                        &mut active_vb0_split_stream_sig,
                                        &mut active_vb0_split_slots_mask,
                                        &mut bound_vbs,
                                        &mut pipeline_bound,
                                        &mut last_pipeline,
                                        pass_sample_count,
                                        &pass_color_formats,
                                        pass_depth_format,
                                    ) {
                                        let icount = phys_cmds[cursor + 1];
                                        let inst = phys_cmds[cursor + 2];
                                        let fi = phys_cmds[cursor + 3];
                                        let bv = phys_cmds[cursor + 4] as i32;
                                        let raw_finst = phys_cmds[cursor + 5];
                                        let finst = if (raw_finst & BATCH_INSTANCE_BIT) != 0 {
                                            let base = self
                                                .scene_4bgl
                                                .as_ref()
                                                .map_or(0, |s4| s4.batch_instance_rows_base());
                                            base + (raw_finst & !BATCH_INSTANCE_BIT)
                                        } else {
                                            raw_finst
                                        };
                                        let can_indirect = finst == 0 || hzb_first_instance;
                                        let mut handled_by_hzb = false;
                                        if active_pass_is_hzb_early
                                            && self
                                                .hzb_occlusion
                                                .as_ref()
                                                .is_some_and(|h| h.is_active_in_frame())
                                        {
                                            if can_indirect {
                                                let byte_off = self.hzb_occlusion.as_mut().and_then(
                                                    |h| {
                                                        h.record_early_draw(
                                                            icount, inst, fi, bv, finst,
                                                        )
                                                    },
                                                );
                                                if let (Some(off), Some(buf)) = (
                                                    byte_off,
                                                    self.hzb_occlusion
                                                        .as_ref()
                                                        .and_then(|h| h.early_indirect_buffer()),
                                                ) {
                                                    rpass.draw_indexed_indirect(buf, off);
                                                    draw_count = draw_count.saturating_add(1);
                                                    handled_by_hzb = true;
                                                }
                                            }
                                        } else if active_pass_is_hzb_late
                                            && self
                                                .hzb_occlusion
                                                .as_ref()
                                                .is_some_and(|h| h.is_active_in_frame())
                                        {
                                            // Non-indirect draws were already rendered directly in the early pass.
                                            handled_by_hzb = true;
                                            if can_indirect {
                                                let byte_off = self
                                                    .hzb_occlusion
                                                    .as_mut()
                                                    .and_then(|h| h.record_late_draw());
                                                if let (Some(off), Some(buf)) = (
                                                    byte_off,
                                                    self.hzb_occlusion
                                                        .as_ref()
                                                        .and_then(|h| h.late_indirect_buffer()),
                                                ) {
                                                    rpass.draw_indexed_indirect(buf, off);
                                                    draw_count = draw_count.saturating_add(1);
                                                }
                                            }
                                        }
                                        if !handled_by_hzb {
                                            let compacted = clen == forgeax_render_kernel_core::planner::INDEXED_BATCH_VIEW_WORDS as usize
                                                && active_rows_source == 0
                                                && !active_pass_is_hzb_early
                                                && !active_pass_is_hzb_late
                                                && matches!(active_pso_layout_kind,
                                                    PsoLayoutKind::Scene4Bgl
                                                        | PsoLayoutKind::ForwardScreenShadow
                                                        | PsoLayoutKind::DepthPositionOnly
                                                        | PsoLayoutKind::DeferredVisibleSurface)
                                                && self.scene_4bgl.as_ref().is_some_and(|scene| {
                                                    scene.draw_visible_instances(
                                                        &mut rpass,
                                                        cursor,
                                                        active_pso_layout_kind == PsoLayoutKind::DeferredVisibleSurface,
                                                    )
                                                });
                                            if compacted {
                                                // `draw_visible_instances` rebinds Group 3 internally;
                                                // clear cache so any subsequent Group 3 bind stays coherent.
                                                bound_group3 = None;
                                            } else {
                                                rpass.draw_indexed(
                                                    fi..fi + icount,
                                                    bv,
                                                    finst..finst + inst,
                                                );
                                            }
                                            draw_count = draw_count.saturating_add(1);
                                        }
                                    }
                                }
                                PHYS_DRAW_INDIRECT => {
                                    if self.prepare_draw_pipeline(
                                        &mut rpass,
                                        active_pso_cmd,
                                        active_vb0_split,
                                        &mut active_pso_split_layout,
                                        &mut active_split_bindings,
                                        &mut active_vb0_split_stream_sig,
                                        &mut active_vb0_split_slots_mask,
                                        &mut bound_vbs,
                                        &mut pipeline_bound,
                                        &mut last_pipeline,
                                        pass_sample_count,
                                        &pass_color_formats,
                                        pass_depth_format,
                                    ) {
                                        let buf_id = phys_cmds[cursor + 1];
                                        let raw_off = phys_cmds[cursor + 2];
                                        let is_indexed = (raw_off & 0x8000_0000) != 0;
                                        let off = (raw_off & 0x7fff_ffff) as u64;
                                        if let Some(buf) = self.buffers.get(&buf_id) {
                                            if is_indexed {
                                                rpass.draw_indexed_indirect(buf, off);
                                            } else {
                                                rpass.draw_indirect(buf, off);
                                            }
                                            draw_count = draw_count.saturating_add(1);
                                        }
                                    }
                                }
                                PHYS_SET_VIEWPORT => {
                                    let x = f32::from_bits(phys_cmds[cursor + 1]);
                                    let y = f32::from_bits(phys_cmds[cursor + 2]);
                                    let w = f32::from_bits(phys_cmds[cursor + 3]);
                                    let h = f32::from_bits(phys_cmds[cursor + 4]);
                                    let min_d = f32::from_bits(phys_cmds[cursor + 5]);
                                    let max_d = f32::from_bits(phys_cmds[cursor + 6]);
                                    rpass.set_viewport(x, y, w, h, min_d, max_d);
                                }
                                PHYS_SET_SCISSOR => {
                                    let x = phys_cmds[cursor + 1];
                                    let y = phys_cmds[cursor + 2];
                                    let w = phys_cmds[cursor + 3];
                                    let h = phys_cmds[cursor + 4];
                                    rpass.set_scissor_rect(x, y, w, h);
                                }
                                PHYS_SET_STENCIL_REF => {
                                    rpass.set_stencil_reference(phys_cmds[cursor + 1]);
                                }
                                PHYS_SET_ROWS_SOURCE => {
                                    active_rows_source = phys_cmds[cursor + 1];
                                    if active_pso_layout_kind.uses_4bgl_pass_groups() {
                                        if let Some(s4) = self.scene_4bgl.as_ref() {
                                            let visible_surface = active_pso_layout_kind
                                                == PsoLayoutKind::DeferredVisibleSurface;
                                            let g3_key = BoundGroup3::Scene4Bgl {
                                                visible_surface,
                                                rows_source: active_rows_source,
                                            };
                                            if bound_group3 != Some(g3_key) {
                                                let g3 = s4.group3_bind_group(
                                                    visible_surface,
                                                    active_rows_source,
                                                );
                                                rpass.set_bind_group(3, g3, &[]);
                                                self.record_g3_bind();
                                                bound_group3 = Some(g3_key);
                                            }
                                        }
                                    }
                                }
                                PHYS_DRAW_OCCLUDED => {
                                    let args = self
                                        .scene_4bgl
                                        .as_ref()
                                        .and_then(|s4| {
                                            s4.occlusion_phase_args_buffer(phys_cmds[cursor + 2])
                                        });
                                    if let Some(args) = args {
                                        if self.prepare_draw_pipeline(
                                            &mut rpass,
                                            active_pso_cmd,
                                            active_vb0_split,
                                            &mut active_pso_split_layout,
                                            &mut active_split_bindings,
                                            &mut active_vb0_split_stream_sig,
                                            &mut active_vb0_split_slots_mask,
                                            &mut bound_vbs,
                                            &mut pipeline_bound,
                                            &mut last_pipeline,
                                            pass_sample_count,
                                            &pass_color_formats,
                                            pass_depth_format,
                                        ) {
                                            let offset = phys_cmds[cursor + 1] as u64
                                                * crate::scene_gpu::OCCLUSION_ARG_STRIDE_BYTES
                                                    as u64;
                                            rpass.draw_indexed_indirect(args, offset);
                                            draw_count = draw_count.saturating_add(1);
                                        }
                                    }
                                }
                                PHYS_DRAW_FULLSCREEN => {
                                    let shader_id = phys_cmds[cursor + 1];
                                    if let Some(pso) = self.resolve_fullscreen_pipeline(
                                        shader_id,
                                        pass_sample_count,
                                        &pass_color_formats,
                                        pass_depth_format,
                                    ) {
                                        active_pso_cmd = None;
                                        active_pso_split_layout = None;
                                        active_split_bindings.1 = 0;
                                        pipeline_bound = false;
                                        active_pso_layout_kind = PsoLayoutKind::Custom;
                                        active_pso_has_custom_mat_layout = false;
                                        active_pso_custom_mat_layout_idx = None;
                                        bound_scene_groups = false;
                                        bound_group3 = None;
                                        bind_pipeline(&mut last_pipeline, pso, |p| {
                                            rpass.set_pipeline(p);
                                        });
                                        if let Some(&(pos, bg_idx)) =
                                            self.pass_fullscreen_bgs.get(bg_cursor)
                                        {
                                            if pos == cursor {
                                                rpass.set_bind_group(
                                                    0,
                                                    &self.frame_bg_cache[bg_idx],
                                                    &[],
                                                );
                                                bg_cursor += 1;
                                            }
                                        }
                                        rpass.draw(0..3, 0..1);
                                        draw_count = draw_count.saturating_add(1);
                                    }
                                }
                                _ => {}
                            }
                            cursor += clen;
                        }
                        #[cfg(feature = "vello-gpu")]
                        if let Some(draws) = overlay {
                            #[cfg(not(target_arch = "wasm32"))]
                            let start = std::time::Instant::now();
                            self.ui_compositor.draw_quads(&mut rpass, pass_color_formats[0], draws);
                            #[cfg(not(target_arch = "wasm32"))]
                            {
                                self.frame_vello_ui_ns += start.elapsed().as_nanos() as u64;
                            }
                            // Consume just the immediately following in-place UI command.
                            cursor += (phys_cmds[cursor] >> 16) as usize;
                            ops_in_encoder = ops_in_encoder.saturating_add(32);
                        }
                    }
                    if active_pass_is_hzb_early
                        && self
                            .hzb_occlusion
                            .as_ref()
                            .is_some_and(|h| h.is_active_in_frame())
                        && active_hzb_depth_view.is_some()
                        && self.scene_4bgl.is_some()
                    {
                        pending_hzb_late_cull = true;
                    } else if active_pass_is_hzb_late
                        && self
                            .hzb_occlusion
                            .as_ref()
                            .is_some_and(|h| h.is_active_in_frame())
                    {
                        if let (Some(ref mut hzb), Some(ref dview)) =
                            (self.hzb_occlusion.as_mut(), active_hzb_depth_view.as_ref())
                        {
                            hzb.encode_update_prev_hzb(&self.device, &mut encoder, dview);
                        }
                        active_hzb_depth_view = None;
                        self.hzb_two_phase_pending = None;
                    } else {
                        active_hzb_depth_view = None;
                    }
                    ops_in_encoder += 1;
                    let hzb_active = self
                        .hzb_occlusion
                        .as_ref()
                        .is_some_and(|h| h.is_active_in_frame());
                    let last = cursor == phys_cmds.len()
                        && scene_accel_flushed
                        && swapchain_frame.is_some();
                    if !hzb_active && render_chunks.split_after(ops_in_encoder, last) {
                        flush_encoder(
                            &self.device,
                            &self.queue,
                            &mut encoder,
                            &mut ops_in_encoder,
                            &mut deferred_destroy_textures,
                            &mut batch_overflow_command_buffers,
                        );
                    }
                    continue;
                }
                PHYS_BEGIN_COMPUTE_PASS => {
                    if pending_hzb_late_cull {
                        pending_hzb_late_cull = false;
                        executed_passes += 1;
                        cursor += word_len;
                        while cursor < phys_cmds.len() {
                            let chdr = phys_cmds[cursor];
                            let cop = (chdr & 0xFFFF) as u16;
                            let clen = (chdr >> 16) as usize;
                            if clen == 0 || cursor + clen > phys_cmds.len() {
                                return Err(NativeKernelError::MalformedPhysicalStream(
                                    "compute pass inner command out of bounds".to_owned(),
                                ));
                            }
                            cursor += clen;
                            if cop == PHYS_END_COMPUTE_PASS {
                                break;
                            }
                        }
                        if let (Some(ref mut hzb), Some(ref dview), Some(ref s4)) = (
                            self.hzb_occlusion.as_mut(),
                            active_hzb_depth_view.as_ref(),
                            self.scene_4bgl.as_ref(),
                        ) {
                            if hzb.is_active_in_frame() {
                                let ext_bounds = if active_hzb_bounds_mode == 0 {
                                    s4.visible_surface_prev_objects_buffer()
                                } else {
                                    None
                                };
                                hzb.encode_build_curr_hzb_and_late_cull(
                                    &self.device,
                                    &mut encoder,
                                    dview,
                                    s4.scene_objects_buffer(),
                                    s4.instance_rows_buffer(),
                                    ext_bounds,
                                );
                            }
                        }
                        ops_in_encoder += 1;
                        continue;
                    }
                    let pass_labels = self.pass_labels.clone();
                    let pass_label = pass_labels
                        .get(phys_cmds[cursor + 1] as usize)
                        .map_or("kernel-compute-pass", String::as_str);
                    let timing_writes = self.pass_timing.as_mut().and_then(|timing| {
                        timing.pass_writes(
                            phys_cmds[cursor + 1],
                            crate::pass_timing::PASS_KIND_COMPUTE,
                        )
                    });
                    executed_passes += 1;
                    cursor += word_len;
                    if !scene_accel_flushed
                        && pass_uses_scene_accel(
                            phys_cmds,
                            cursor,
                            PHYS_END_COMPUTE_PASS,
                            &self.frame_binding_sets,
                        )
                    {
                        self.flush_pending_scene_accel(&mut encoder, &mut ops_in_encoder);
                        scene_accel_flushed = true;
                    }
                    self.prepare_compute_pass_bind_groups(phys_cmds, cursor);

                    {
                        let mut cpass = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
                            label: Some(pass_label),
                            timestamp_writes: timing_writes.as_ref().map(|(query_set, first)| {
                                wgpu::ComputePassTimestampWrites {
                                    query_set,
                                    beginning_of_pass_write_index: Some(*first),
                                    end_of_pass_write_index: Some(*first + 1),
                                }
                            }),
                        });
                        let mut bg_cursor = 0usize;
                        let mut last_pipeline = None;
                        let mut last_compute_bg: Option<(u32, usize)> = None;
                        while cursor < phys_cmds.len() {
                            let chdr = phys_cmds[cursor];
                            let cop = (chdr & 0xFFFF) as u16;
                            let clen = (chdr >> 16) as usize;
                            if clen == 0 || cursor + clen > phys_cmds.len() {
                                return Err(NativeKernelError::MalformedPhysicalStream(
                                    "compute pass inner command out of bounds".to_owned(),
                                ));
                            }
                            match cop {
                                PHYS_END_COMPUTE_PASS => {
                                    cursor += clen;
                                    break;
                                }
                                PHYS_DISPATCH => {
                                    let shader_id = phys_cmds[cursor + 1];
                                    let shader_key = Self::shader_map_key(shader_id);
                                    #[cfg(not(target_arch = "wasm32"))]
                                    let binding_set_id = phys_cmds[cursor + 2];
                                    let gx = phys_cmds[cursor + 5];
                                    let gy = phys_cmds[cursor + 6];
                                    let gz = phys_cmds[cursor + 7];
                                    if let Some(pso) = self
                                        .shaders
                                        .get(&shader_key)
                                        .and_then(|s| s.compute_pipeline.as_ref())
                                    {
                                        if last_pipeline.as_ref() != Some(pso) {
                                            last_compute_bg = None;
                                        }
                                        bind_pipeline(&mut last_pipeline, pso, |p| {
                                            cpass.set_pipeline(p);
                                        });
                                        if let Some(&(pos, bg_idx)) =
                                            self.pass_compute_bgs.get(bg_cursor)
                                        {
                                            if pos == cursor {
                                                if last_compute_bg != Some((shader_key, bg_idx)) {
                                                    cpass.set_bind_group(
                                                        0,
                                                        &self.frame_bg_cache[bg_idx],
                                                        &[],
                                                    );
                                                    last_compute_bg = Some((shader_key, bg_idx));
                                                    #[cfg(test)]
                                                    self.debug_compute_bg_binds.set(
                                                        self.debug_compute_bg_binds
                                                            .get()
                                                            .saturating_add(1),
                                                    );
                                                }
                                                bg_cursor += 1;
                                            }
                                        }
                                        cpass.dispatch_workgroups(gx, gy, gz);
                                        #[cfg(not(target_arch = "wasm32"))]
                                        if gx > 0
                                            && gy > 0
                                            && gz > 0
                                            && compute_dispatch_writes_sc_feedback(
                                                binding_set_id,
                                                &self.frame_binding_sets,
                                            )
                                        {
                                            stream_ran_sc_feedback = true;
                                        }
                                    }
                                }
                                PHYS_DISPATCH_INDIRECT => {
                                    let shader_id = phys_cmds[cursor + 1];
                                    let shader_key = Self::shader_map_key(shader_id);
                                    #[cfg(not(target_arch = "wasm32"))]
                                    let binding_set_id = phys_cmds[cursor + 2];
                                    let buf_id = phys_cmds[cursor + 3];
                                    let off = phys_cmds[cursor + 4] as u64;
                                    if let (Some(pso), Some(buf)) = (
                                        self.shaders
                                            .get(&shader_key)
                                            .and_then(|s| s.compute_pipeline.as_ref()),
                                        self.buffers.get(&buf_id),
                                    ) {
                                        if last_pipeline.as_ref() != Some(pso) {
                                            last_compute_bg = None;
                                        }
                                        bind_pipeline(&mut last_pipeline, pso, |p| {
                                            cpass.set_pipeline(p);
                                        });
                                        if let Some(&(pos, bg_idx)) =
                                            self.pass_compute_bgs.get(bg_cursor)
                                        {
                                            if pos == cursor {
                                                if last_compute_bg != Some((shader_key, bg_idx)) {
                                                    cpass.set_bind_group(
                                                        0,
                                                        &self.frame_bg_cache[bg_idx],
                                                        &[],
                                                    );
                                                    last_compute_bg = Some((shader_key, bg_idx));
                                                    #[cfg(test)]
                                                    self.debug_compute_bg_binds.set(
                                                        self.debug_compute_bg_binds
                                                            .get()
                                                            .saturating_add(1),
                                                    );
                                                }
                                                bg_cursor += 1;
                                            }
                                        }
                                        cpass.dispatch_workgroups_indirect(buf, off);
                                        #[cfg(not(target_arch = "wasm32"))]
                                        if compute_dispatch_writes_sc_feedback(
                                            binding_set_id,
                                            &self.frame_binding_sets,
                                        ) {
                                            stream_ran_sc_feedback = true;
                                        }
                                    }
                                }
                                _ => {}
                            }
                            cursor += clen;
                        }
                    }
                    ops_in_encoder += 1;
                    if ops_in_encoder >= max_ops_per_encoder {
                        flush_encoder(
                            &self.device,
                            &self.queue,
                            &mut encoder,
                            &mut ops_in_encoder,
                            &mut deferred_destroy_textures,
                            &mut batch_overflow_command_buffers,
                        );
                    }
                    continue;
                }
                #[cfg(feature = "vello-gpu")]
                PHYS_RASTER_NATIVE_UI => {
                    if word_len != 3 && word_len != 4 {
                        return Err(NativeKernelError::MalformedPhysicalStream("native UI pass".into()));
                    }
                    let handle = phys_cmds[cursor + 1];
                    if handle == SURFACE_SWAPCHAIN_HANDLE {
                        self.acquire_swapchain_frame_if_needed(
                            external_swapchain_view,
                            &mut swapchain_frame,
                            &mut swapchain_acquire_attempted,
                            &mut swapchain_unavailable,
                            &mut acquire_ns,
                        )?;
                    }
                    let swapchain_view = external_swapchain_view
                        .or_else(|| swapchain_frame.as_ref().map(|(_, v)| v));
                    if handle == SURFACE_SWAPCHAIN_HANDLE && swapchain_view.is_none() {
                        cursor += word_len;
                        continue;
                    }
                    let source = if handle == SURFACE_SWAPCHAIN_HANDLE {
                        swapchain_view.map(|view| view.texture().clone())
                    } else {
                        self.resolve_tex(handle).map(|tex| tex.texture.clone())
                    };
                    let bg_view = if word_len == 4 {
                        let bg_h = phys_cmds[cursor + 3];
                        if bg_h != 0 {
                            self.resolve_tex(bg_h).map(|tex| tex.view.clone())
                        } else {
                            None
                        }
                    } else {
                        None
                    };
                    if self.encode_native_ui_pass(
                        &mut encoder,
                        phys_cmds[cursor + 2],
                        source,
                        bg_view.as_ref(),
                    )? {
                        ops_in_encoder = ops_in_encoder.saturating_add(32);
                    }
                }
                PHYS_COPY_TEXTURE => {
                    let src_h = phys_cmds[cursor + 1];
                    let src_mip = phys_cmds[cursor + 2] & 0xFFFF;
                    let src_layer = (phys_cmds[cursor + 2] >> 16) & 0xFFFF;
                    let dst_h = phys_cmds[cursor + 3];
                    let dst_meta = phys_cmds[cursor + 4];
                    let w = phys_cmds[cursor + 5].max(1);
                    let h = phys_cmds[cursor + 6].max(1);
                    if (dst_meta & COPY_TEX_TO_BUFFER_FLAG) != 0 {
                        let bytes_per_row = dst_meta & 0x7fff_ffff;
                        if let (Some(src), Some(dst_buf)) =
                            (self.resolve_tex(src_h), self.buffers.get(&dst_h))
                        {
                            encoder.copy_texture_to_buffer(
                                wgpu::TexelCopyTextureInfo {
                                    texture: &src.texture,
                                    mip_level: src_mip,
                                    origin: wgpu::Origin3d {
                                        x: 0,
                                        y: 0,
                                        z: src_layer,
                                    },
                                    aspect: wgpu::TextureAspect::All,
                                },
                                wgpu::TexelCopyBufferInfo {
                                    buffer: dst_buf,
                                    layout: wgpu::TexelCopyBufferLayout {
                                        offset: 0,
                                        bytes_per_row: Some(bytes_per_row),
                                        rows_per_image: Some(h),
                                    },
                                },
                                wgpu::Extent3d {
                                    width: w,
                                    height: h,
                                    depth_or_array_layers: 1,
                                },
                            );
                            ops_in_encoder += 1;
                            if ops_in_encoder >= max_ops_per_encoder {
                                flush_encoder(
                                    &self.device,
                                    &self.queue,
                                    &mut encoder,
                                    &mut ops_in_encoder,
                                    &mut deferred_destroy_textures,
                                    &mut batch_overflow_command_buffers,
                                );
                            }
                        }
                    } else {
                        let dst_mip = dst_meta & 0xFFFF;
                        let dst_layer = (dst_meta >> 16) & 0xFFFF;
                        let d = phys_cmds[cursor + 7].max(1);
                        let (src_origin, dst_origin) = if word_len >= 10 {
                            (phys_cmds[cursor + 8], phys_cmds[cursor + 9])
                        } else {
                            (0, 0)
                        };
                        if dst_h == SURFACE_SWAPCHAIN_HANDLE {
                            self.acquire_swapchain_frame_if_needed(
                                external_swapchain_view,
                                &mut swapchain_frame,
                                &mut swapchain_acquire_attempted,
                                &mut swapchain_unavailable,
                                &mut acquire_ns,
                            )?;
                        }
                        let dst_tex: Option<&wgpu::Texture> = if dst_h == SURFACE_SWAPCHAIN_HANDLE {
                            swapchain_frame.as_ref().map(|(f, _)| &f.texture)
                        } else {
                            self.resolve_tex(dst_h).map(|t| &t.texture)
                        };
                        if let (Some(src), Some(dst)) = (self.resolve_tex(src_h), dst_tex) {
                            encoder.copy_texture_to_texture(
                                wgpu::TexelCopyTextureInfo {
                                    texture: &src.texture,
                                    mip_level: src_mip,
                                    origin: wgpu::Origin3d {
                                        x: src_origin & 0xFFFF,
                                        y: (src_origin >> 16) & 0xFFFF,
                                        z: src_layer,
                                    },
                                    aspect: wgpu::TextureAspect::All,
                                },
                                wgpu::TexelCopyTextureInfo {
                                    texture: dst,
                                    mip_level: dst_mip,
                                    origin: wgpu::Origin3d {
                                        x: dst_origin & 0xFFFF,
                                        y: (dst_origin >> 16) & 0xFFFF,
                                        z: dst_layer,
                                    },
                                    aspect: wgpu::TextureAspect::All,
                                },
                                wgpu::Extent3d {
                                    width: w,
                                    height: h,
                                    depth_or_array_layers: d,
                                },
                            );
                            ops_in_encoder += 1;
                            if ops_in_encoder >= max_ops_per_encoder {
                                flush_encoder(
                                    &self.device,
                                    &self.queue,
                                    &mut encoder,
                                    &mut ops_in_encoder,
                                    &mut deferred_destroy_textures,
                                    &mut batch_overflow_command_buffers,
                                );
                            }
                        }
                    }
                }
                PHYS_COPY_BUFFER => {
                    let src_h = phys_cmds[cursor + 1];
                    let src_off = phys_cmds[cursor + 2] as u64;
                    let dst_h = phys_cmds[cursor + 3];
                    let dst_off = phys_cmds[cursor + 4] as u64;
                    let size = phys_cmds[cursor + 5] as u64;
                    if let (Some(src), Some(dst)) = (self.buffers.get(&src_h), self.buffers.get(&dst_h)) {
                        encoder.copy_buffer_to_buffer(src, src_off, dst, dst_off, size);
                        ops_in_encoder += 1;
                        if ops_in_encoder >= max_ops_per_encoder {
                            flush_encoder(
                                &self.device,
                                &self.queue,
                                &mut encoder,
                                &mut ops_in_encoder,
                                &mut deferred_destroy_textures,
                                &mut batch_overflow_command_buffers,
                            );
                        }
                    }
                }
                PHYS_GENERATE_MIPS => {
                    let requested_layer_range = match word_len {
                        2 => None,
                        4 => Some((phys_cmds[cursor + 2], phys_cmds[cursor + 3])),
                        _ => {
                            self.flush_frame_binding_retirements();
                            return Err(NativeKernelError::MalformedPhysicalStream(format!(
                                "PHYS_GENERATE_MIPS invalid word_len {word_len}"
                            )));
                        }
                    };
                    let tex_h = phys_cmds[cursor + 1];
                    if let Some((fmt, mip_count, layer_count, is_3d, is_cube, tex_w, tex_h_px)) =
                        self.resolve_tex(tex_h).map(|t| {
                            (
                                t.format,
                                t.mip_level_count,
                                t.array_layer_count,
                                t.is_3d,
                                t.cube_view.is_some() && t.array_layer_count == 6,
                                t.width,
                                t.height,
                            )
                        })
                    {
                        if mip_count > 1 {
                            // Explicit per-slice mipgen (4-word command) always uses per-slice 2D
                            // views matching FRDGTextureSRVDesc::CreateForSlice so 6-layer 2D
                            // arrays and targeted cubemap slice updates never sample sibling faces.
                            let use_cube_mipgen =
                                !is_3d && is_cube && requested_layer_range.is_none();
                            let (layer_start, layer_end) =
                                if let Some((base, count)) = requested_layer_range {
                                    let start = base.min(layer_count);
                                    (start, start.saturating_add(count).min(layer_count))
                                } else {
                                    (0, layer_count)
                                };
                            if !is_3d && !use_cube_mipgen && layer_start >= layer_end {
                                cursor += word_len;
                                continue;
                            }
                            let mip_kind = if is_3d {
                                MipgenKind::Volume
                            } else if use_cube_mipgen {
                                MipgenKind::Cube
                            } else {
                                MipgenKind::D2
                            };
                            self.ensure_mipgen_pipeline(mip_kind, fmt);
                            if let (Some(tex), Some(pso), Some(smp)) = (
                                self.resolve_tex(tex_h),
                                self.mipgen_pipelines.get(&(mip_kind, fmt)),
                                self.mipgen_sampler.as_ref(),
                            ) {
                                let layout = pso.get_bind_group_layout(0);
                                if is_3d {
                                    for mip in 1..mip_count {
                                        let src_view = tex.texture.create_view(
                                            &wgpu::TextureViewDescriptor {
                                                label: Some("kernel.mipgen.3d.src"),
                                                format: None,
                                                dimension: Some(wgpu::TextureViewDimension::D3),
                                                usage: None,
                                                aspect: wgpu::TextureAspect::All,
                                                base_mip_level: mip - 1,
                                                mip_level_count: Some(1),
                                                base_array_layer: 0,
                                                array_layer_count: None,
                                            },
                                        );
                                        let dst_view = tex.texture.create_view(
                                            &wgpu::TextureViewDescriptor {
                                                label: Some("kernel.mipgen.3d.dst"),
                                                format: None,
                                                dimension: Some(wgpu::TextureViewDimension::D3),
                                                usage: None,
                                                aspect: wgpu::TextureAspect::All,
                                                base_mip_level: mip,
                                                mip_level_count: Some(1),
                                                base_array_layer: 0,
                                                array_layer_count: None,
                                            },
                                        );
                                        let bg = self.device.create_bind_group(
                                            &wgpu::BindGroupDescriptor {
                                                label: Some("kernel.mipgen.3d.bg"),
                                                layout: &layout,
                                                entries: &[
                                                    wgpu::BindGroupEntry {
                                                        binding: 0,
                                                        resource:
                                                            wgpu::BindingResource::TextureView(
                                                                &src_view,
                                                            ),
                                                    },
                                                    wgpu::BindGroupEntry {
                                                        binding: 1,
                                                        resource: wgpu::BindingResource::Sampler(
                                                            smp,
                                                        ),
                                                    },
                                                ],
                                            },
                                        );
                                        let dst_depth = (layer_count >> mip).max(1);
                                        for slice in 0..dst_depth {
                                            {
                                                let mut pass = encoder.begin_render_pass(
                                                    &wgpu::RenderPassDescriptor {
                                                        label: Some("kernel.mipgen.3d.pass"),
                                                        color_attachments: &[Some(
                                                            wgpu::RenderPassColorAttachment {
                                                                view: &dst_view,
                                                                depth_slice: Some(slice),
                                                                resolve_target: None,
                                                                ops: wgpu::Operations {
                                                                    load: wgpu::LoadOp::Clear(
                                                                        wgpu::Color::TRANSPARENT,
                                                                    ),
                                                                    store: wgpu::StoreOp::Store,
                                                                },
                                                            },
                                                        )],
                                                        depth_stencil_attachment: None,
                                                        timestamp_writes: None,
                                                        occlusion_query_set: None,
                                                        multiview_mask: None,
                                                    },
                                                );
                                                pass.set_pipeline(pso);
                                                pass.set_bind_group(0, &bg, &[]);
                                                pass.draw(0..3, slice..slice + 1);
                                            }
                                            executed_passes += 1;
                                            ops_in_encoder += 1;
                                            mipgen_passes_in_encoder += 1;
                                            if mipgen_passes_in_encoder
                                                >= max_mipgen_passes_per_submit
                                                || ops_in_encoder >= max_ops_per_encoder
                                            {
                                                flush_encoder(
                                                    &self.device,
                                                    &self.queue,
                                                    &mut encoder,
                                                    &mut ops_in_encoder,
                                                    &mut deferred_destroy_textures,
                                                    &mut batch_overflow_command_buffers,
                                                );
                                                mipgen_passes_in_encoder = 0;
                                            }
                                        }
                                    }
                                } else if use_cube_mipgen {
                                    // WebGL2 / GLES rejects sampling mip M-1 while attaching mip M
                                    // of the same cubemap (texture feedback loop, leaving mips 1..N
                                    // cleared to black on strict drivers); render each face into a
                                    // disjoint 2D scratch texture and copy back, deferring scratch
                                    // destruction until after submit.
                                    let scratch_tex = if is_gl_backend {
                                        Some(self.device.create_texture(&wgpu::TextureDescriptor {
                                            label: Some("kernel.mipgen.cube.webgl2-scratch"),
                                            size: wgpu::Extent3d {
                                                width: (tex_w >> 1).max(1),
                                                height: (tex_h_px >> 1).max(1),
                                                depth_or_array_layers: 1,
                                            },
                                            mip_level_count: mip_count - 1,
                                            sample_count: 1,
                                            dimension: wgpu::TextureDimension::D2,
                                            format: fmt,
                                            usage: wgpu::TextureUsages::RENDER_ATTACHMENT
                                                | wgpu::TextureUsages::COPY_SRC,
                                            view_formats: &[],
                                        }))
                                    } else {
                                        None
                                    };
                                    for mip in 1..mip_count {
                                        let src_view = tex.texture.create_view(
                                            &wgpu::TextureViewDescriptor {
                                                label: Some("kernel.mipgen.cube.src"),
                                                format: None,
                                                dimension: Some(wgpu::TextureViewDimension::Cube),
                                                usage: None,
                                                aspect: wgpu::TextureAspect::All,
                                                base_mip_level: mip - 1,
                                                mip_level_count: Some(1),
                                                base_array_layer: 0,
                                                array_layer_count: Some(6),
                                            },
                                        );
                                        let bg = self.device.create_bind_group(
                                            &wgpu::BindGroupDescriptor {
                                                label: Some("kernel.mipgen.cube.bg"),
                                                layout: &layout,
                                                entries: &[
                                                    wgpu::BindGroupEntry {
                                                        binding: 0,
                                                        resource:
                                                            wgpu::BindingResource::TextureView(
                                                                &src_view,
                                                            ),
                                                    },
                                                    wgpu::BindGroupEntry {
                                                        binding: 1,
                                                        resource: wgpu::BindingResource::Sampler(
                                                            smp,
                                                        ),
                                                    },
                                                ],
                                            },
                                        );
                                        for face in 0..6u32 {
                                            let dst_view = if let Some(ref st) = scratch_tex {
                                                st.create_view(&wgpu::TextureViewDescriptor {
                                                    label: Some("kernel.mipgen.cube.scratch.dst"),
                                                    format: None,
                                                    dimension: Some(wgpu::TextureViewDimension::D2),
                                                    usage: None,
                                                    aspect: wgpu::TextureAspect::All,
                                                    base_mip_level: mip - 1,
                                                    mip_level_count: Some(1),
                                                    base_array_layer: 0,
                                                    array_layer_count: Some(1),
                                                })
                                            } else {
                                                tex.texture.create_view(
                                                    &wgpu::TextureViewDescriptor {
                                                        label: Some("kernel.mipgen.cube.dst"),
                                                        format: None,
                                                        dimension: Some(
                                                            wgpu::TextureViewDimension::D2,
                                                        ),
                                                        usage: None,
                                                        aspect: wgpu::TextureAspect::All,
                                                        base_mip_level: mip,
                                                        mip_level_count: Some(1),
                                                        base_array_layer: face,
                                                        array_layer_count: Some(1),
                                                    },
                                                )
                                            };
                                            {
                                                let mut pass = encoder.begin_render_pass(
                                                    &wgpu::RenderPassDescriptor {
                                                        label: Some("kernel.mipgen.cube.pass"),
                                                        color_attachments: &[Some(
                                                            wgpu::RenderPassColorAttachment {
                                                                view: &dst_view,
                                                                depth_slice: None,
                                                                resolve_target: None,
                                                                ops: wgpu::Operations {
                                                                    load: wgpu::LoadOp::Clear(
                                                                        wgpu::Color::TRANSPARENT,
                                                                    ),
                                                                    store: wgpu::StoreOp::Store,
                                                                },
                                                            },
                                                        )],
                                                        depth_stencil_attachment: None,
                                                        timestamp_writes: None,
                                                        occlusion_query_set: None,
                                                        multiview_mask: None,
                                                    },
                                                );
                                                pass.set_pipeline(pso);
                                                pass.set_bind_group(0, &bg, &[]);
                                                pass.draw(0..3, face..face + 1);
                                            }
                                            if let Some(ref st) = scratch_tex {
                                                encoder.copy_texture_to_texture(
                                                    wgpu::TexelCopyTextureInfo {
                                                        texture: st,
                                                        mip_level: mip - 1,
                                                        origin: wgpu::Origin3d::ZERO,
                                                        aspect: wgpu::TextureAspect::All,
                                                    },
                                                    wgpu::TexelCopyTextureInfo {
                                                        texture: &tex.texture,
                                                        mip_level: mip,
                                                        origin: wgpu::Origin3d {
                                                            x: 0,
                                                            y: 0,
                                                            z: face,
                                                        },
                                                        aspect: wgpu::TextureAspect::All,
                                                    },
                                                    wgpu::Extent3d {
                                                        width: (tex_w >> mip).max(1),
                                                        height: (tex_h_px >> mip).max(1),
                                                        depth_or_array_layers: 1,
                                                    },
                                                );
                                            }
                                            executed_passes += 1;
                                            ops_in_encoder += 1;
                                            mipgen_passes_in_encoder += 1;
                                            if mipgen_passes_in_encoder
                                                >= max_mipgen_passes_per_submit
                                                || ops_in_encoder >= max_ops_per_encoder
                                            {
                                                flush_encoder(
                                                    &self.device,
                                                    &self.queue,
                                                    &mut encoder,
                                                    &mut ops_in_encoder,
                                                    &mut deferred_destroy_textures,
                                                    &mut batch_overflow_command_buffers,
                                                );
                                                mipgen_passes_in_encoder = 0;
                                            }
                                        }
                                    }
                                    if let Some(st) = scratch_tex {
                                        deferred_destroy_textures.push(st);
                                    }
                                } else {
                                    // WebGL2 rejects sampling mip M-1 while attaching mip M of the
                                    // same texture; render into a disjoint scratch texture and copy
                                    // back, deferring scratch destruction until after submit.
                                    let scratch_tex = if is_gl_backend {
                                        Some(self.device.create_texture(&wgpu::TextureDescriptor {
                                            label: Some("kernel.mipgen.webgl2-scratch"),
                                            size: wgpu::Extent3d {
                                                width: (tex_w >> 1).max(1),
                                                height: (tex_h_px >> 1).max(1),
                                                depth_or_array_layers: 1,
                                            },
                                            mip_level_count: mip_count - 1,
                                            sample_count: 1,
                                            dimension: wgpu::TextureDimension::D2,
                                            format: fmt,
                                            usage: wgpu::TextureUsages::RENDER_ATTACHMENT
                                                | wgpu::TextureUsages::COPY_SRC,
                                            view_formats: &[],
                                        }))
                                    } else {
                                        None
                                    };
                                    for layer in layer_start..layer_end {
                                        for mip in 1..mip_count {
                                            // Explicit per-slice 2D SRV/RTV views matching
                                            // FRDGTextureSRVDesc::CreateForSlice(Texture, SliceIndex).
                                            let src_view = tex.texture.create_view(
                                                &wgpu::TextureViewDescriptor {
                                                    label: Some("kernel.mipgen.src"),
                                                    format: None,
                                                    dimension: Some(wgpu::TextureViewDimension::D2),
                                                    usage: None,
                                                    aspect: wgpu::TextureAspect::All,
                                                    base_mip_level: mip - 1,
                                                    mip_level_count: Some(1),
                                                    base_array_layer: layer,
                                                    array_layer_count: Some(1),
                                                },
                                            );
                                            let dst_view = if let Some(ref st) = scratch_tex {
                                                st.create_view(&wgpu::TextureViewDescriptor {
                                                    label: Some("kernel.mipgen.scratch.dst"),
                                                    format: None,
                                                    dimension: Some(wgpu::TextureViewDimension::D2),
                                                    usage: None,
                                                    aspect: wgpu::TextureAspect::All,
                                                    base_mip_level: mip - 1,
                                                    mip_level_count: Some(1),
                                                    base_array_layer: 0,
                                                    array_layer_count: Some(1),
                                                })
                                            } else {
                                                tex.texture.create_view(
                                                    &wgpu::TextureViewDescriptor {
                                                        label: Some("kernel.mipgen.dst"),
                                                        format: None,
                                                        dimension: Some(
                                                            wgpu::TextureViewDimension::D2,
                                                        ),
                                                        usage: None,
                                                        aspect: wgpu::TextureAspect::All,
                                                        base_mip_level: mip,
                                                        mip_level_count: Some(1),
                                                        base_array_layer: layer,
                                                        array_layer_count: Some(1),
                                                    },
                                                )
                                            };
                                            let bg = self.device.create_bind_group(
                                                &wgpu::BindGroupDescriptor {
                                                    label: Some("kernel.mipgen.bg"),
                                                    layout: &layout,
                                                    entries: &[
                                                        wgpu::BindGroupEntry {
                                                            binding: 0,
                                                            resource:
                                                                wgpu::BindingResource::TextureView(
                                                                    &src_view,
                                                                ),
                                                        },
                                                        wgpu::BindGroupEntry {
                                                            binding: 1,
                                                            resource:
                                                                wgpu::BindingResource::Sampler(smp),
                                                        },
                                                    ],
                                                },
                                            );
                                            {
                                                let mut pass = encoder.begin_render_pass(
                                                    &wgpu::RenderPassDescriptor {
                                                        label: Some("kernel.mipgen.pass"),
                                                        color_attachments: &[Some(
                                                            wgpu::RenderPassColorAttachment {
                                                                view: &dst_view,
                                                                depth_slice: None,
                                                                resolve_target: None,
                                                                ops: wgpu::Operations {
                                                                    load: wgpu::LoadOp::Clear(
                                                                        wgpu::Color::TRANSPARENT,
                                                                    ),
                                                                    store: wgpu::StoreOp::Store,
                                                                },
                                                            },
                                                        )],
                                                        depth_stencil_attachment: None,
                                                        timestamp_writes: None,
                                                        occlusion_query_set: None,
                                                        multiview_mask: None,
                                                    },
                                                );
                                                pass.set_pipeline(pso);
                                                pass.set_bind_group(0, &bg, &[]);
                                                pass.draw(0..3, 0..1);
                                            }
                                            if let Some(ref st) = scratch_tex {
                                                encoder.copy_texture_to_texture(
                                                    wgpu::TexelCopyTextureInfo {
                                                        texture: st,
                                                        mip_level: mip - 1,
                                                        origin: wgpu::Origin3d::ZERO,
                                                        aspect: wgpu::TextureAspect::All,
                                                    },
                                                    wgpu::TexelCopyTextureInfo {
                                                        texture: &tex.texture,
                                                        mip_level: mip,
                                                        origin: wgpu::Origin3d {
                                                            x: 0,
                                                            y: 0,
                                                            z: layer,
                                                        },
                                                        aspect: wgpu::TextureAspect::All,
                                                    },
                                                    wgpu::Extent3d {
                                                        width: (tex_w >> mip).max(1),
                                                        height: (tex_h_px >> mip).max(1),
                                                        depth_or_array_layers: 1,
                                                    },
                                                );
                                            }
                                            executed_passes += 1;
                                            ops_in_encoder += 1;
                                            mipgen_passes_in_encoder += 1;
                                            if mipgen_passes_in_encoder
                                                >= max_mipgen_passes_per_submit
                                                || ops_in_encoder >= max_ops_per_encoder
                                            {
                                                flush_encoder(
                                                    &self.device,
                                                    &self.queue,
                                                    &mut encoder,
                                                    &mut ops_in_encoder,
                                                    &mut deferred_destroy_textures,
                                                    &mut batch_overflow_command_buffers,
                                                );
                                                mipgen_passes_in_encoder = 0;
                                            }
                                        }
                                    }
                                    if let Some(st) = scratch_tex {
                                        deferred_destroy_textures.push(st);
                                    }
                                }
                            }
                        }
                    }
                }
                PHYS_REQUEST_READBACK => {
                    let tex_h = phys_cmds[cursor + 1];
                    let ticket_id = phys_cmds[cursor + 2];
                    let layer_mip = phys_cmds[cursor + 3];
                    let mip = layer_mip & 0xFFFF;
                    let layer = (layer_mip >> 16) & 0xFFFF;
                    if let Some(tex) = self.resolve_tex(tex_h) {
                        let w = (tex.width >> mip).max(1);
                        let h = (tex.height >> mip).max(1);
                        let bpp = bytes_per_pixel(tex.format);
                        let unpadded_row = w * bpp;
                        let align = wgpu::COPY_BYTES_PER_ROW_ALIGNMENT;
                        let padded_row = ((unpadded_row + align - 1) / align) * align;
                        let buffer_size = (padded_row as u64) * (h as u64);
                        let staging = self.device.create_buffer(&wgpu::BufferDescriptor {
                            label: Some("kernel.ticket-readback"),
                            size: buffer_size.max(4),
                            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
                            mapped_at_creation: false,
                        });
                        encoder.copy_texture_to_buffer(
                            wgpu::TexelCopyTextureInfo {
                                texture: &tex.texture,
                                mip_level: mip,
                                origin: wgpu::Origin3d {
                                    x: 0,
                                    y: 0,
                                    z: layer,
                                },
                                aspect: wgpu::TextureAspect::All,
                            },
                            wgpu::TexelCopyBufferInfo {
                                buffer: &staging,
                                layout: wgpu::TexelCopyBufferLayout {
                                    offset: 0,
                                    bytes_per_row: Some(padded_row),
                                    rows_per_image: Some(h),
                                },
                            },
                            wgpu::Extent3d {
                                width: w,
                                height: h,
                                depth_or_array_layers: 1,
                            },
                        );
                        self.pending_readbacks.insert(
                            ticket_id,
                            PendingReadback::Texture {
                                staging,
                                width: w,
                                height: h,
                                unpadded_row,
                                padded_row,
                                format: tex.format,
                                map_status: None,
                            },
                        );
                        ops_in_encoder += 1;
                        if ops_in_encoder >= max_ops_per_encoder {
                            flush_encoder(
                                &self.device,
                                &self.queue,
                                &mut encoder,
                                &mut ops_in_encoder,
                                &mut deferred_destroy_textures,
                                &mut batch_overflow_command_buffers,
                            );
                        }
                    }
                }
                PHYS_PREPARE_SURFACE_CACHE => {
                    #[cfg(not(target_arch = "wasm32"))]
                    {
                        self.encode_surface_cache_captures(
                            &mut encoder,
                            &mut deferred_destroy_buffers,
                        );
                        ops_in_encoder = ops_in_encoder.saturating_add(4);
                    }
                }
                _ => {}
            }

            cursor += word_len;
            // The planner emits runs of pool allocations and retirements.
            // Flush once at the end of a run, before any lookup or early exit.
            if matches!(opcode, PHYS_ENSURE_POOL_TEX | PHYS_RETIRE_POOL_TEX)
                && !matches!(
                    phys_cmds.get(cursor).map(|header| *header as u16),
                    Some(PHYS_ENSURE_POOL_TEX | PHYS_RETIRE_POOL_TEX)
                )
            {
                self.flush_frame_binding_retirements();
            }
        }

        if !scene_accel_flushed {
            self.flush_pending_scene_accel(&mut encoder, &mut ops_in_encoder);
        }

        #[cfg(not(target_arch = "wasm32"))]
        if stream_ran_sc_feedback {
            self.surface_cache.encode_feedback_readback(&mut encoder);
        }

        if in_batch {
            self.frame_batch
                .command_buffers
                .extend(batch_overflow_command_buffers);
            self.frame_batch.command_buffers.push(encoder.finish());
            self.frame_batch
                .deferred_destroy_textures
                .extend(deferred_destroy_textures);
            #[cfg(not(target_arch = "wasm32"))]
            self.frame_batch
                .deferred_destroy_buffers
                .extend(deferred_destroy_buffers);
            if let Some(slot) = upload_ring_slot {
                self.frame_batch.upload_ring_slots.push(slot);
            }
            if let Some((frame, _view)) = swapchain_frame {
                self.frame_batch.swapchain_frames.push(frame);
            }
            if self.hzb_occlusion.is_some() {
                self.frame_batch.has_hzb_commit = true;
            }
            self.frame_batch.compiled_psos = self
                .frame_batch
                .compiled_psos
                .saturating_add(self.compiled_psos_this_frame);
            self.frame_batch.surface_unavailable_seen |= swapchain_unavailable;
            self.hzb_two_phase_pending = None;
            return Ok(executed_passes);
        }

        if let Some(timing) = self.pass_timing.as_mut() {
            timing.resolve(&mut encoder);
        }
        if let Some(ref hzb) = self.hzb_occlusion {
            hzb.upload_before_submit(&self.queue);
        }
        self.pending_staging_bytes = 0;
        #[cfg(not(target_arch = "wasm32"))]
        let t_hal_encode_start = std::time::Instant::now();
        #[cfg(not(target_arch = "wasm32"))]
        let pre_hal_ns = t_hal_encode_start.duration_since(t_frame_start).as_nanos() as u64;
        let cmd_buf = apple_autoreleasepool(|| encoder.finish());
        #[cfg(not(target_arch = "wasm32"))]
        let t_submit_start = std::time::Instant::now();
        #[cfg(not(target_arch = "wasm32"))]
        let hal_encode_ns = t_submit_start
            .duration_since(t_hal_encode_start)
            .as_nanos() as u64;
        let submission_index =
            apple_autoreleasepool(|| self.queue.submit(std::iter::once(cmd_buf)));
        if let Some(ref mut hzb) = self.hzb_occlusion {
            hzb.commit_submitted_frame();
        }
        self.hzb_two_phase_pending = None;
        for tex in deferred_destroy_textures.drain(..) {
            tex.destroy();
        }
        #[cfg(not(target_arch = "wasm32"))]
        for buf in deferred_destroy_buffers.drain(..) {
            buf.destroy();
        }
        self.frame_uploads.finish_submit(upload_ring_slot);
        if let Some(timing) = self.pass_timing.as_mut() {
            timing.after_submit();
        }
        #[cfg(not(target_arch = "wasm32"))]
        let submit_ns = t_submit_start.elapsed().as_nanos() as u64;
        self.scene_accel.mark_frame_submitted();
        #[cfg(not(target_arch = "wasm32"))]
        self.surface_cache.after_feedback_submit();
        self.scene_accel_requested_this_frame = false;
        self.executed_frame_count = self.executed_frame_count.wrapping_add(1);
        let is_mobile = cfg!(any(target_os = "ios", target_os = "android"));
        let mobile_pso_burst = is_mobile && self.compiled_psos_this_frame >= 4;
        if !mobile_pso_burst {
            let reclaim_cadence = if is_mobile { 4 } else { 30 };
            if self.executed_frame_count % reclaim_cadence == 0 && !self.shaders.is_empty() {
                self.reclaim_idle_shader_modules();
            }
        }
        #[cfg(not(target_arch = "wasm32"))]
        if self.executed_frame_count % 30 == 0 {
            if let Some(ref mut pc) = self.pipeline_cache {
                pc.maybe_flush_async();
            }
        }
        // No fallible frame operations remain after the final queue.submit. Keep the
        // surface, presentation and all in-flight limits on this thread.
        if let Some(submitted) = on_display_submitted {
            if swapchain_frame.is_some() && self.can_acknowledge_display(mobile_pso_burst) {
                submitted(executed_passes);
            }
        }
        #[cfg(not(target_arch = "wasm32"))]
        let t_present_start = std::time::Instant::now();
        let did_present = if let Some((frame, _view)) = swapchain_frame {
            self.queue.present(frame);
            self.surface_presents += 1;
            true
        } else {
            false
        };
        #[cfg(not(target_arch = "wasm32"))]
        let present_ns = if did_present {
            t_present_start.elapsed().as_nanos() as u64
        } else {
            0
        };
        #[cfg(not(target_arch = "wasm32"))]
        let mut gpu_wait_ns = 0u64;
        #[cfg(not(target_arch = "wasm32"))]
        let post_trim_sync = self.should_sync_drain_post_trim_frame(cfg!(any(
            target_os = "ios",
            target_os = "android"
        )));
        #[cfg(not(target_arch = "wasm32"))]
        if mobile_pso_burst || post_trim_sync {
            // Heavy mobile PSO-compilation burst (e.g. scene first-frame GPU) OR the first 2
            // mobile frames immediately after `trim_pool_textures()` (e.g. settle frames right
            // before scene reveal): drain synchronously so unified-memory GPUs do not overlap
            // 2 full TBDR frames while transient pool/Vello/shadow targets are freshly reallocated.
            let t_wait = std::time::Instant::now();
            apple_autoreleasepool(|| {
                self.poll_device_sync();
            });
            self.in_flight_submissions.clear();
            gpu_wait_ns = t_wait.elapsed().as_nanos() as u64;
            if mobile_pso_burst {
                let _ = self.reclaim_compiled_shader_modules_now();
                self.pending_destroy_bytes = 0;
                self.pending_purge_bytes = 0;
                purge_native_allocator();
            }
        } else if did_present || self.surface.is_none() || swapchain_unavailable {
            self.in_flight_submissions.push_back(submission_index);
            while self.in_flight_submissions.len() > MAX_GPU_SUBMISSIONS_IN_FLIGHT {
                if let Some(oldest) = self.in_flight_submissions.pop_front() {
                    let t_wait = std::time::Instant::now();
                    apple_autoreleasepool(|| {
                        let _ = self.device.poll(wgpu::PollType::Wait {
                            submission_index: Some(oldest),
                            timeout: None,
                        });
                    });
                    gpu_wait_ns = gpu_wait_ns.saturating_add(t_wait.elapsed().as_nanos() as u64);
                }
            }
        }
        #[cfg(not(target_arch = "wasm32"))]
        {
            #[cfg(feature = "vello-gpu")]
            let vello_ui_ns = self.frame_vello_ui_ns;
            #[cfg(not(feature = "vello-gpu"))]
            let vello_ui_ns = 0u64;
            self.last_exec_breakdown = chunks.attribute(FrameExecBreakdown {
                encode_ns: pre_hal_ns
                    .saturating_sub(vello_ui_ns)
                    .saturating_sub(acquire_ns),
                vello_ui_ns,
                acquire_ns,
                hal_encode_ns,
                submit_ns,
                present_ns,
                gpu_wait_ns,
                gpu_in_flight_count: self.in_flight_submissions.len() as u32,
                pass_count: executed_passes,
                draw_count,
            });
        }
        #[cfg(target_arch = "wasm32")]
        {
            let _ = (submission_index, acquire_ns);
            self.last_exec_breakdown = FrameExecBreakdown {
                encode_ns: 0,
                vello_ui_ns: 0,
                acquire_ns: 0,
                hal_encode_ns: 0,
                submit_ns: 0,
                present_ns: 0,
                gpu_wait_ns: 0,
                gpu_in_flight_count: 0,
                pass_count: executed_passes,
                draw_count,
            };
        }
        Ok(executed_passes)
    }
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn compute_dispatch_writes_sc_feedback(
    binding_set_id: u32,
    frame_binding_sets: &std::collections::HashMap<u32, Vec<FrameBindingEntry>>,
) -> bool {
    if binding_set_id == 0 {
        return false;
    }
    frame_binding_sets.get(&binding_set_id).is_some_and(|entries| {
        entries
            .iter()
            .any(|e| e.kind == BINDING_KIND_SCENE_SC_FEEDBACK_COMPACTED)
    })
}

#[cfg(all(test, not(target_arch = "wasm32")))]
mod bug08_sc_feedback_tests {
    use super::*;
    use std::collections::HashMap;

    #[test]
    fn compute_dispatch_sc_feedback_only_triggers_when_compacted_buffer_is_bound() {
        let mut sets: HashMap<u32, Vec<FrameBindingEntry>> = HashMap::new();
        sets.insert(
            1,
            vec![FrameBindingEntry {
                slot: 4,
                kind: BINDING_KIND_SCENE_SC_FEEDBACK_RAW,
                handle: 0,
                offset: 0,
            }],
        );
        sets.insert(
            2,
            vec![FrameBindingEntry {
                slot: 6,
                kind: BINDING_KIND_SCENE_SC_FEEDBACK_COMPACTED,
                handle: 0,
                offset: 0,
            }],
        );
        assert!(!compute_dispatch_writes_sc_feedback(0, &sets));
        assert!(!compute_dispatch_writes_sc_feedback(99, &sets));
        assert!(!compute_dispatch_writes_sc_feedback(1, &sets));
        assert!(compute_dispatch_writes_sc_feedback(2, &sets));
    }
}

#[cfg(all(feature = "vello-gpu", test))]
#[path = "__tests__/fullscreen_overlay.rs"]
mod fullscreen_overlay_tests;
