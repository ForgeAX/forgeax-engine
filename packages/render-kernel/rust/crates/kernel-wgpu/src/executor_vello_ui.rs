//! Vello GPU UI pass encoding and decoupled backdrop-filter blur integration for `WgpuKernelExecutor`.

use super::*;

/// High-bit tag in `PendingVelloGpuUi::canvas_textures` distinguishing a `DynamicTextureId`
/// (`self.dynamic_textures`) from a static/render-target `TextureId` (`self.textures`), whose
/// numeric ID namespaces both start at 1.
#[cfg(feature = "vello-gpu")]
pub const VELLO_DYNAMIC_TEXTURE_BIT: u32 = 1 << 31;

impl WgpuKernelExecutor {
    #[cfg(feature = "vello-gpu")]
    pub(super) fn vello_gpu_render_settings_for_mobile(is_mobile: bool) -> vello_gpu::RenderSettings {
        let mut settings = vello_gpu::RenderSettings::default();
        if is_mobile {
            // `ui-blitz` binds external images/canvases through `ext_textures`, leaving
            // `vello_gpu`'s internal `image_atlas` primarily for glyph caches. The upstream
            // default (4096x4096 = 64 MiB per page) consumes 64-192 MiB of unified Metal/Vulkan
            // RAM on first HUD reveal; 1024x1024 (4 MiB/page, up to 8 pages) cuts atlas footprint
            // by 16x per page while preserving auto-grow capacity for CJK + Latin UI text.
            settings.memory_settings.image_atlas_config = vello_common::multi_atlas::AtlasConfig {
                initial_atlas_count: 0,
                max_atlases: 8,
                atlas_size: (1024, 1024),
                auto_grow: true,
                ..Default::default()
            };
        }
        settings
    }

    #[cfg(feature = "vello-gpu")]
    pub fn init_vello_gpu_pool(
        &mut self,
        width: u32,
        height: u32,
        slots: usize,
    ) -> Vec<(vello_gpu::Scene, vello_gpu::Resources)> {
        let is_mobile = cfg!(any(target_os = "ios", target_os = "android", target_arch = "wasm32"));
        let settings = Self::vello_gpu_render_settings_for_mobile(is_mobile);
        self.init_vello_gpu_pool_with_settings(width, height, slots, settings)
    }

    /// Initializes (or reuses) the single-authority `vello_gpu::Renderer` + `vello_gpu::Resources`
    /// with `.atlas_cache(true)` enabled, pooling `slots` independent `vello_gpu::Scene` buffers
    /// that all coordinate glyph-atlas allocations through the single shared `Resources` authority.
    #[cfg(feature = "vello-gpu")]
    pub fn init_vello_gpu_pool_with_settings(
        &mut self,
        width: u32,
        height: u32,
        slots: usize,
        settings: vello_gpu::RenderSettings,
    ) -> Vec<(vello_gpu::Scene, vello_gpu::Resources)> {
        let w16 = width.clamp(1, 4096) as u16;
        let h16 = height.clamp(1, 4096) as u16;
        let max_tex_dim = u16::try_from(self.device.limits().max_texture_dimension_2d)
            .unwrap_or(u16::MAX);
        let req_atlas_cfg = settings.memory_settings.image_atlas_config;
        let expected_atlas_size = (
            req_atlas_cfg.atlas_size.0.min(max_tex_dim),
            req_atlas_cfg.atlas_size.1.min(max_tex_dim),
        );

        let resources = match self.vello_gpu_host.as_mut() {
            Some(host)
                if host.renderer.image_atlas_config().atlas_size == expected_atlas_size
                    && host.renderer.image_atlas_config().max_atlases
                        == req_atlas_cfg.max_atlases
                    && host.renderer.image_atlas_config().auto_grow == req_atlas_cfg.auto_grow =>
            {
                host.renderer.shared_resources()
            }
            _ => {
                if let Some(mut old_host) = self.vello_gpu_host.take() {
                    if let Some(old_backdrop) = old_host.backdrop.take() {
                        old_backdrop.destroy();
                    }
                    for (_, (tex, ..)) in old_host.ext_textures.drain() {
                        tex.destroy();
                    }
                }
                let target_cfg = vello_gpu::RenderTargetConfig {
                    format: wgpu::TextureFormat::Rgba8Unorm,
                    width: w16,
                    height: h16,
                };
                let (renderer, mut resources) =
                    vello_gpu::Renderer::new_with(&self.device, &target_cfg, settings);
                resources.set_atlas_cache_enabled(true);
                self.vello_gpu_host = Some(VelloGpuHost {
                    renderer,
                    depth: None,
                    ext_textures: HashMap::new(),
                    backdrop: None,
                    backdrop_view: None,
                    backdrop_is_empty: false,
                });
                resources
            }
        };

        let slot_count = slots.max(1);
        let mut pool = Vec::with_capacity(slot_count);
        for _ in 0..slot_count {
            pool.push((vello_gpu::Scene::new(w16, h16), resources.share()));
        }
        pool
    }

    #[cfg(feature = "vello-gpu")]
    #[inline]
    pub(super) fn match_vello_backdrop<'a>(
        backdrop: Option<&'a wgpu::Texture>,
        width: u32,
        height: u32,
    ) -> Option<&'a wgpu::Texture> {
        backdrop.filter(|texture| {
            texture.width() == width
                && texture.height() == height
                && texture.sample_count() == 1
                && texture.usage().contains(wgpu::TextureUsages::COPY_SRC)
        })
    }

    /// Queues a `vello_gpu` UI scene to be encoded into the next frame's main `CommandEncoder`,
    /// coalescing any superseded un-encoded UI frame and immediately recycling its buffers.
    #[cfg(feature = "vello-gpu")]
    pub fn queue_vello_gpu_ui(&mut self, pending: PendingVelloGpuUi) {
        self.ui_compositor.retire_for_texture(pending.tex_id);
        if let Some(old) = self.pending_vello_ui.replace(pending) {
            let _ = old.recycle_tx.send((old.scene, old.resources));
        }
    }

    /// The early encode path recycles its scene immediately. Its depth can outlive the scene.
    #[cfg(feature = "vello-gpu")]
    pub(super) fn retire_full_ui_output(&mut self, tex_id: u32) {
        for slot in [&mut self.pending_vello_ui, &mut self.retained_vello_ui] {
            if slot.as_ref().is_some_and(|ui| ui.tex_id == tex_id) {
                if let Some(ui) = slot.take() {
                    let _ = ui.recycle_tx.send((ui.scene, ui.resources));
                }
            }
        }
        if self.retained_vello_ui.is_none() {
            self.retained_vello_ui_rasterized = false;
            self.retained_vello_ui_had_live_backdrop = false;
        }
        if let Some(host) = self.vello_gpu_host.as_mut() {
            if host.depth.as_ref().is_some_and(|depth| depth.output == tex_id) {
                host.depth = None;
                if let Some(old) = host.backdrop.take() {
                    self.frame_batch.defer_or_destroy_texture(old);
                }
                host.backdrop_view = None;
                host.backdrop_is_empty = false;
            }
        }
    }

    #[cfg(feature = "vello-gpu")]
    fn begin_ui_compositor(&mut self, tex_id: u32) {
        if self.ui_compositor.has_work_for(tex_id) {
            return;
        }
        self.retire_full_ui_output(tex_id);
        // The compositor owns the ID now. Only a standalone encode needs a color target.
        // Subsequent layer updates must keep any such target and its cached pixels intact.
        if let Some(cur) = self.dynamic_textures.get(&tex_id) {
            if cur.width != 1 || cur.height != 1 {
                self.allocate_dynamic_texture(
                    tex_id,
                    1,
                    1,
                    cur.format,
                    "kernel.ui-compositor.handle",
                );
                self.invalidate_frame_bg_cache();
            }
        }
    }

    /// Queues an L2-B sparse tile / L3 vector-layer dirty raster batch and compositor plan.
    #[cfg(feature = "vello-gpu")]
    pub fn queue_vello_compositor_raster(
        &mut self,
        pending: crate::ui_compositor::PendingUiCompositorRaster,
    ) {
        self.begin_ui_compositor(pending.tex_id);
        self.ui_compositor.queue_raster(pending);
    }

    /// Applies a 0-Vello-raster L3 Property Tree update (`transform` / `opacity` / `scroll` only).
    #[cfg(feature = "vello-gpu")]
    pub fn queue_vello_compositor_only_update(
        &mut self,
        tex_id: u32,
        plan: crate::ui_compositor::UiCompositorPlan,
    ) {
        self.begin_ui_compositor(tex_id);
        self.ui_compositor.queue_compositor_only_update(tex_id, plan);
    }

    #[cfg(feature = "vello-gpu")]
    pub fn vello_ui_raster_count(&self) -> u64 {
        self.vello_ui_raster_count
    }

    #[cfg(feature = "vello-gpu")]
    pub fn ui_compositor_tile_vram_bytes(&self) -> u64 {
        self.ui_compositor.tile_vram_bytes()
    }

    #[cfg(feature = "vello-gpu")]
    pub fn ui_compositor_layer_vram_bytes(&self) -> u64 {
        self.ui_compositor.layer_vram_bytes()
    }

    #[cfg(feature = "vello-gpu")]
    pub fn ui_compositor_active_tile_count(&self) -> usize {
        self.ui_compositor.active_tile_count()
    }

    #[cfg(feature = "vello-gpu")]
    pub fn ui_compositor_active_layer_count(&self) -> usize {
        self.ui_compositor.active_layer_count()
    }

    #[cfg(feature = "vello-gpu")]
    pub fn ui_compositor_epoch(&self) -> u64 {
        self.ui_compositor.compositor_epoch()
    }

    /// Executes `encode_native_ui_pass` against an optional `backdrop_tex_id` dynamic texture and
    /// reads back tight RGBA8 pixels from `readback_tex_id` for headless GPU Golden Oracle &
    /// L2-B/L3 compositor pixel verification.
    #[cfg(feature = "vello-gpu")]
    pub fn run_native_ui_pass_and_readback_rgba8(
        &mut self,
        ui_tex_id: u32,
        backdrop_tex_id: Option<u32>,
        readback_tex_id: u32,
    ) -> Result<(bool, u32, u32, Vec<u8>), NativeKernelError> {
        let source = backdrop_tex_id
            .and_then(|id| self.dynamic_textures.get(&id).map(|t| t.texture.clone()));
        let mut encoder = self
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("kernel.ui-compositor.test-readback"),
            });
        let did_work = self.encode_native_ui_pass(&mut encoder, ui_tex_id, source, None)?;
        let target = self.dynamic_textures.get(&readback_tex_id).ok_or_else(|| {
            NativeKernelError::ResourceNotFound(format!("dynamic texture {readback_tex_id}"))
        })?;
        let w = target.width.max(1);
        let h = target.height.max(1);
        let unpadded_bpr = w * 4;
        let padded_bpr = unpadded_bpr.div_ceil(256) * 256;
        let readback = self.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("kernel.ui-compositor.readback-buf"),
            size: u64::from(padded_bpr) * u64::from(h),
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });
        encoder.copy_texture_to_buffer(
            target.texture.as_image_copy(),
            wgpu::TexelCopyBufferInfo {
                buffer: &readback,
                layout: wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(padded_bpr),
                    rows_per_image: Some(h),
                },
            },
            wgpu::Extent3d {
                width: w,
                height: h,
                depth_or_array_layers: 1,
            },
        );
        self.queue.submit(std::iter::once(encoder.finish()));
        let slice = readback.slice(..);
        let (tx, rx) = std::sync::mpsc::channel();
        slice.map_async(wgpu::MapMode::Read, move |res| {
            let _ = tx.send(res);
        });
        let _ = self.device.poll(wgpu::PollType::wait_indefinitely());
        rx.recv()
            .map_err(|e| NativeKernelError::CoreError(format!("readback channel error: {e}")))?
            .map_err(|e| NativeKernelError::CoreError(format!("readback map error: {e}")))?;
        let mapped = slice.get_mapped_range().map_err(|e| NativeKernelError::CoreError(format!("get_mapped_range: {e}")))?;
        let mut out = vec![0u8; (unpadded_bpr * h) as usize];
        for row in 0..h as usize {
            let src_off = row * padded_bpr as usize;
            let dst_off = row * unpadded_bpr as usize;
            out[dst_off..dst_off + unpadded_bpr as usize]
                .copy_from_slice(&mapped[src_off..src_off + unpadded_bpr as usize]);
        }
        drop(mapped);
        readback.unmap();
        Ok((did_work, w, h, out))
    }


    #[cfg(feature = "vello-gpu")]
    pub(super) fn encode_pending_vello_ui(
        &mut self,
        encoder: &mut wgpu::CommandEncoder,
    ) -> Result<(), NativeKernelError> {
        if self.pending_vello_ui.as_ref().is_some_and(|ui| {
            ui.scene.has_backdrop_filter()
                || !ui.backdrop_blur_rects.is_empty()
                || !ui.canvas_textures.is_empty()
        }) {
            return Ok(());
        }
        let Some(mut pending) = self.pending_vello_ui.take() else {
            return Ok(());
        };
        if let Some(old) = self.retained_vello_ui.take() {
            let _ = old.recycle_tx.send((old.scene, old.resources));
            self.retained_vello_ui_rasterized = false;
            self.retained_vello_ui_had_live_backdrop = false;
            if let Some(host) = self.vello_gpu_host.as_mut() {
                if let Some(old_tex) = host.backdrop.take() {
                    self.frame_batch.defer_or_destroy_texture(old_tex);
                }
                host.backdrop_view = None;
                host.backdrop_is_empty = false;
            }
        }
        let result = self.encode_vello_ui(encoder, &mut pending, None, true).map(|rasterized| {
            if rasterized {
                self.vello_ui_raster_count += 1;
            }
        });
        let _ = pending.recycle_tx.send((pending.scene, pending.resources));
        result
    }

    #[cfg(feature = "vello-gpu")]
    pub(super) fn encode_native_ui_pass(
        &mut self,
        encoder: &mut wgpu::CommandEncoder,
        output: u32,
        source: Option<wgpu::Texture>,
        bg_scene_view: Option<&wgpu::TextureView>,
    ) -> Result<bool, NativeKernelError> {
        if self.ui_compositor.has_work_for(output)
            && !self
                .pending_vello_ui
                .as_ref()
                .is_some_and(|ui| ui.tex_id == output)
        {
            #[cfg(not(target_arch = "wasm32"))]
            let t_comp = std::time::Instant::now();
            if source.is_none() {
                if let Some((uw, uh)) = self.ui_compositor.target_dimensions_for(output) {
                    if let Some(cur) = self.dynamic_textures.get(&output) {
                        if cur.width != uw || cur.height != uh {
                            let fmt = cur.format;
                            self.allocate_dynamic_texture(
                                output,
                                uw,
                                uh,
                                fmt,
                                "kernel.dynamic-tex.ui-compositor",
                            );
                            self.invalidate_frame_bg_cache();
                        }
                    }
                }
            }
            if self.vello_gpu_host.is_none() {
                let _ = self.init_vello_gpu_pool(512, 512, 1);
            }
            let Some(host) = self.vello_gpu_host.as_mut() else {
                return Err(NativeKernelError::CoreError(
                    "vello_gpu host not initialized".into(),
                ));
            };
            self.ui_backdrop_blur.set_unclustered_full_oracle(self.ui_oracle_config.disable_clustered_backdrop_blur);
            let (deferred_bufs, deferred_texs) = if self.frame_batch.depth > 0 {
                (
                    Some(&mut self.frame_batch.deferred_destroy_buffers),
                    Some(&mut self.frame_batch.deferred_destroy_textures),
                )
            } else {
                (None, None)
            };
            let res = self.ui_compositor.encode_pass(
                &self.device,
                &self.queue,
                encoder,
                &mut host.renderer,
                &mut host.ext_textures,
                &self.dynamic_textures,
                &self.textures,
                &mut self.ui_backdrop_blur,
                deferred_bufs,
                deferred_texs,
                output,
                source.as_ref(),
                bg_scene_view,
            );
            #[cfg(not(target_arch = "wasm32"))]
            {
                self.frame_vello_ui_ns = self
                    .frame_vello_ui_ns
                    .saturating_add(t_comp.elapsed().as_nanos() as u64);
            }
            let (did_work, rasters) = res?;
            self.vello_ui_raster_count = self.vello_ui_raster_count.saturating_add(rasters);
            return Ok(did_work);
        }
        if let (Some(src), Some(bg_view)) = (source.as_ref(), bg_scene_view) {
            self.ui_compositor
                .encode_background_only(&self.device, &self.queue, encoder, src, bg_view);
        }
        let ui_updated = self.pending_vello_ui.as_ref().is_some_and(|ui| ui.tex_id == output);
        if ui_updated {
            if let Some(old) = self.retained_vello_ui.take() {
                let _ = old.recycle_tx.send((old.scene, old.resources));
            }
            self.retained_vello_ui = self.pending_vello_ui.take();
            self.retained_vello_ui_rasterized = false;
        }
        let Some(mut ui) = self.retained_vello_ui.take() else {
            return Ok(false);
        };
        let Some(current) = self.dynamic_textures.get(&ui.tex_id) else {
            self.retained_vello_ui = Some(ui);
            return Ok(false);
        };
        if ui.tex_id != output {
            self.retained_vello_ui = Some(ui);
            return Ok(false);
        }
        let width = ui.width.clamp(1, 4096);
        let height = ui.height.clamp(1, 4096);
        let target_needs_realloc = ui.reallocated || current.width != width || current.height != height;
        let matched_backdrop = Self::match_vello_backdrop(source.as_ref(), width, height);
        let has_live_backdrop = ui.scene.has_backdrop_filter() && matched_backdrop.is_some();
        // Skip redundant full-resolution vello_gpu re-rasterization when the retained UI scene
        // has already been rasterized into the target and no live Vello backdrop filter is active.
        // Decoupled CSS `backdrop-filter: blur(...)` regions execute directly against `source`
        // below via `ui_backdrop_blur` without re-rasterizing the vector UI.
        self.ui_backdrop_blur.set_unclustered_full_oracle(self.ui_oracle_config.disable_clustered_backdrop_blur);
        let needs_raster = ui_updated
            || !self.retained_vello_ui_rasterized
            || target_needs_realloc
            || has_live_backdrop
            || self.retained_vello_ui_had_live_backdrop
            || self.ui_oracle_config.force_full_viewport_clear
            || self.ui_oracle_config.disable_compositor_layer_cache;
        let maintain_atlas = ui_updated || !self.retained_vello_ui_rasterized;
        let mut ran_work = false;
        if needs_raster {
            match self.encode_vello_ui(encoder, &mut ui, matched_backdrop, maintain_atlas) {
                Ok(true) => {
                    self.retained_vello_ui_rasterized = true;
                    self.retained_vello_ui_had_live_backdrop = has_live_backdrop;
                    self.vello_ui_raster_count += 1;
                    ran_work = true;
                }
                Ok(false) => {}
                Err(err) => {
                    self.retained_vello_ui = Some(ui);
                    return Err(err);
                }
            }
        }
        if !ui.backdrop_blur_rects.is_empty() {
            if let Some(ref target_tex) = source {
                let (deferred_bufs, deferred_texs) = if self.frame_batch.depth > 0 {
                    (
                        Some(&mut self.frame_batch.deferred_destroy_buffers),
                        Some(&mut self.frame_batch.deferred_destroy_textures),
                    )
                } else {
                    (None, None)
                };
                if self.ui_backdrop_blur.encode(
                    &self.device,
                    &self.queue,
                    encoder,
                    deferred_bufs,
                    deferred_texs,
                    target_tex,
                    width,
                    height,
                    &ui.backdrop_blur_rects,
                ) {
                    ran_work = true;
                }
            }
        }
        self.retained_vello_ui = Some(ui);
        Ok(ran_work)
    }

    #[cfg(feature = "vello-gpu")]
    pub(super) fn encode_vello_ui(
        &mut self,
        encoder: &mut wgpu::CommandEncoder,
        pending: &mut PendingVelloGpuUi,
        backdrop: Option<&wgpu::Texture>,
        maintain_caches: bool,
    ) -> Result<bool, NativeKernelError> {
        #[cfg(not(target_arch = "wasm32"))]
        let t_vello = std::time::Instant::now();
        let res = self.encode_vello_ui_inner(encoder, pending, backdrop, maintain_caches);
        #[cfg(not(target_arch = "wasm32"))]
        {
            self.frame_vello_ui_ns = self
                .frame_vello_ui_ns
                .saturating_add(t_vello.elapsed().as_nanos() as u64);
        }
        res
    }

    #[cfg(feature = "vello-gpu")]
    pub(super) fn encode_vello_ui_inner(
        &mut self,
        encoder: &mut wgpu::CommandEncoder,
        pending: &mut PendingVelloGpuUi,
        backdrop: Option<&wgpu::Texture>,
        maintain_caches: bool,
    ) -> Result<bool, NativeKernelError> {
        // A resize or disposal may retire a preview or dynamic media texture before this queued UI scene is encoded.
        if pending.canvas_textures.iter().any(|&tagged| {
            if (tagged & VELLO_DYNAMIC_TEXTURE_BIT) != 0 {
                !self
                    .dynamic_textures
                    .contains_key(&(tagged & !VELLO_DYNAMIC_TEXTURE_BIT))
            } else {
                !self.textures.contains_key(&tagged)
            }
        }) {
            return Ok(false);
        }
        let width = pending.width.clamp(1, 4096);
        let height = pending.height.clamp(1, 4096);
        let w16 = width as u16;
        let h16 = height as u16;
        let Some(current) = self.dynamic_textures.get(&pending.tex_id) else {
            return Err(NativeKernelError::ResourceNotFound(format!(
                "dynamic texture {}",
                pending.tex_id
            )));
        };
        if pending.reallocated || current.width != width || current.height != height {
            self.allocate_dynamic_texture(
                pending.tex_id,
                width,
                height,
                current.format,
                "kernel.dynamic-tex.vello-gpu",
            );
            pending.reallocated = false;
            self.invalidate_frame_bg_cache();
        }
        if self.vello_gpu_host.is_none() {
            let _ = self.init_vello_gpu_pool(width, height, 1);
        }
        let host = match self.vello_gpu_host.as_mut() {
            Some(h) => h,
            None => {
                    return Err(NativeKernelError::CoreError(
                    "vello_gpu host not initialized".into(),
                ));
            }
        };
        let mut bindings = vello_gpu::TextureBindings::new();
        if pending.scene.has_backdrop_filter() {
            let source = Self::match_vello_backdrop(backdrop, width, height);
            let format = source.map_or(wgpu::TextureFormat::Rgba8Unorm, wgpu::Texture::format);
            if host.backdrop.as_ref().is_none_or(|texture| {
                texture.width() != width || texture.height() != height || texture.format() != format
            }) {
                let tex = self.device.create_texture(&wgpu::TextureDescriptor {
                    label: Some("kernel.native-ui.backdrop"),
                    size: wgpu::Extent3d { width, height, depth_or_array_layers: 1 },
                    mip_level_count: 1,
                    sample_count: 1,
                    dimension: wgpu::TextureDimension::D2,
                    format,
                    usage: wgpu::TextureUsages::COPY_DST | wgpu::TextureUsages::TEXTURE_BINDING
                        | wgpu::TextureUsages::RENDER_ATTACHMENT,
                    view_formats: &[],
                });
                let view = tex.create_view(&Default::default());
                if let Some(old) = host.backdrop.replace(tex) {
                    self.frame_batch.defer_or_destroy_texture(old);
                }
                host.backdrop_view = Some(view);
                host.backdrop_is_empty = false;
            }
            let scratch = host.backdrop.as_ref().unwrap();
            let scratch_view = host.backdrop_view.as_ref().unwrap();
            if let Some(source) = source {
                encoder.copy_texture_to_texture(
                    source.as_image_copy(), scratch.as_image_copy(), scratch.size(),
                );
                host.backdrop_is_empty = false;
            } else if !host.backdrop_is_empty {
                drop(encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                    label: Some("kernel.native-ui.empty-backdrop"),
                    color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                        view: scratch_view,
                        depth_slice: None,
                        resolve_target: None,
                        ops: wgpu::Operations {
                            load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT),
                            store: wgpu::StoreOp::Store,
                        },
                    })],
                    ..Default::default()
                }));
                host.backdrop_is_empty = true;
            }
            bindings.insert(vello_gpu::FRAME_BACKDROP_TEXTURE, scratch_view.clone());
            bindings.set_backdrop_empty(host.backdrop_is_empty);
        }
        for &tagged in &pending.canvas_textures {
            let tex_opt = if (tagged & VELLO_DYNAMIC_TEXTURE_BIT) != 0 {
                self.dynamic_textures
                    .get(&(tagged & !VELLO_DYNAMIC_TEXTURE_BIT))
            } else {
                self.textures.get(&tagged)
            };
            if let Some(texture) = tex_opt {
                bindings.insert(
                    vello_common::TextureId((1u64 << 32) | u64::from(tagged)),
                    texture.view.clone(),
                );
            }
        }
        for (img_id, blob_id, iw, ih, rgba) in &pending.ext_images {
            let iw = (*iw).max(1);
            let ih = (*ih).max(1);
            let mut need_upload = true;
            let recreate = match host.ext_textures.get(img_id) {
                Some((_, _, ew, eh, eblob)) => {
                    if *ew == iw && *eh == ih {
                        if *eblob == *blob_id && *blob_id != 0 {
                            need_upload = false;
                        }
                        false
                    } else {
                        true
                    }
                }
                None => true,
            };
            if recreate {
                let t = self.device.create_texture(&wgpu::TextureDescriptor {
                    label: Some("vello-gpu.ext-image"),
                    size: wgpu::Extent3d {
                        width: iw,
                        height: ih,
                        depth_or_array_layers: 1,
                    },
                    mip_level_count: 1,
                    sample_count: 1,
                    dimension: wgpu::TextureDimension::D2,
                    format: wgpu::TextureFormat::Rgba8Unorm,
                    usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
                    view_formats: &[],
                });
                let v = t.create_view(&wgpu::TextureViewDescriptor::default());
                if let Some((old_t, ..)) = host.ext_textures.insert(*img_id, (t, v, iw, ih, 0)) {
                    self.frame_batch.defer_or_destroy_texture(old_t);
                }
                need_upload = true;
            }
            if let Some((t, v, _, _, stored_blob)) = host.ext_textures.get_mut(img_id) {
                if need_upload && !rgba.is_empty() {
                    self.queue.write_texture(
                        wgpu::TexelCopyTextureInfo {
                            texture: t,
                            mip_level: 0,
                            origin: wgpu::Origin3d::ZERO,
                            aspect: wgpu::TextureAspect::All,
                        },
                        rgba,
                        wgpu::TexelCopyBufferLayout {
                            offset: 0,
                            bytes_per_row: Some(iw * 4),
                            rows_per_image: Some(ih),
                        },
                        wgpu::Extent3d {
                            width: iw,
                            height: ih,
                            depth_or_array_layers: 1,
                        },
                    );
                    *stored_blob = *blob_id;
                }
                bindings.insert(vello_common::TextureId(u64::from(*img_id)), v.clone());
            }
        }

        let target_view = match self.dynamic_textures.get(&pending.tex_id) {
            Some(t) => &t.view,
            None => {
                    return Err(NativeKernelError::ResourceNotFound(format!(
                    "dynamic texture {}",
                    pending.tex_id
                )));
            }
        };
        let render_size = vello_gpu::RenderSize {
            width: w16,
            height: h16,
        };
        match &mut host.depth {
            Some(depth)
                if depth.view.texture().width() == width
                    && depth.view.texture().height() == height =>
            {
                depth.output = pending.tex_id;
            }
            slot => {
                *slot = Some(VelloUiDepth {
                    output: pending.tex_id,
                    view: vello_gpu::Renderer::create_depth_texture_view(&self.device, &render_size),
                });
            }
        }
        let mut auth_resources = host.renderer.shared_resources();
        let resources_ref = if pending.resources.ptr_eq(&auth_resources) {
            &mut auth_resources
        } else {
            &mut pending.resources
        };
        let res = host
            .renderer
            .render_with_maintain(
                &pending.scene,
                resources_ref,
                &self.device,
                &self.queue,
                encoder,
                &render_size,
                target_view,
                host.depth.as_ref().map(|depth| &depth.view),
                &bindings,
                vello_gpu::TargetInit::Clear(vello_gpu::ClearSettings::default()),
                maintain_caches,
            )
            .map_err(|e| NativeKernelError::CoreError(format!("vello_gpu render error: {e:?}")));
        if res.is_ok() {
            // Release CPU RGBA upload scratch immediately after encoding into `host.ext_textures`
            // so `retained_vello_ui` does not pin multi-megabyte decoded UI bitmaps across frames.
            for (_, _, _, _, bytes) in &mut pending.ext_images {
                *bytes = Vec::new();
            }
        }
        res.map(|()| true)
    }

}
