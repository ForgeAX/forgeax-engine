//! Vello GPU UI pass encoding and decoupled backdrop-filter blur integration for `WgpuKernelExecutor`.

use super::*;

/// High-bit tag in `PendingVelloGpuUi::canvas_textures` distinguishing a `DynamicTextureId`
/// (`self.dynamic_textures`) from a static/render-target `TextureId` (`self.textures`), whose
/// numeric ID namespaces both start at 1.
#[cfg(feature = "vello-gpu")]
pub(super) const VELLO_DYNAMIC_TEXTURE_BIT: u32 = 1 << 31;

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
        let w16 = width.clamp(1, 4096) as u16;
        let h16 = height.clamp(1, 4096) as u16;
        let target_cfg = vello_gpu::RenderTargetConfig {
            format: wgpu::TextureFormat::Rgba8Unorm,
            width: w16,
            height: h16,
        };
        let is_mobile = cfg!(any(target_os = "ios", target_os = "android"));
        let settings = Self::vello_gpu_render_settings_for_mobile(is_mobile);
        let (renderer, resources) =
            vello_gpu::Renderer::new_with(&self.device, &target_cfg, settings);
        let depth_view = vello_gpu::Renderer::create_depth_texture_view(
            &self.device,
            &vello_gpu::RenderSize {
                width: w16,
                height: h16,
            },
        );
        let mut pool = vec![(vello_gpu::Scene::new(w16, h16), resources)];
        for _ in 1..slots {
            pool.push((vello_gpu::Scene::new(w16, h16), renderer.create_recording_resources()));
        }
        self.vello_gpu_host = Some(VelloGpuHost {
            renderer,
            depth_view,
            width: w16,
            height: h16,
            ext_textures: HashMap::new(),
            backdrop: None,
            backdrop_view: None,
            backdrop_is_empty: false,
        });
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
        if let Some(old) = self.pending_vello_ui.replace(pending) {
            let _ = old.recycle_tx.send((old.scene, old.resources));
        }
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
                    old_tex.destroy();
                }
                host.backdrop_view = None;
                host.backdrop_is_empty = false;
            }
        }
        let result = self.encode_vello_ui(encoder, &mut pending, None).map(|rasterized| {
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
    ) -> Result<bool, NativeKernelError> {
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
        let needs_raster = ui_updated
            || !self.retained_vello_ui_rasterized
            || target_needs_realloc
            || has_live_backdrop
            || self.retained_vello_ui_had_live_backdrop;
        let mut ran_work = false;
        if needs_raster {
            match self.encode_vello_ui(encoder, &mut ui, matched_backdrop) {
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
                if self.ui_backdrop_blur.encode(
                    &self.device,
                    &self.queue,
                    encoder,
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
    ) -> Result<bool, NativeKernelError> {
        #[cfg(not(target_arch = "wasm32"))]
        let t_vello = std::time::Instant::now();
        let res = self.encode_vello_ui_inner(encoder, pending, backdrop);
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
        if host.width != w16 || host.height != h16 {
            host.depth_view = vello_gpu::Renderer::create_depth_texture_view(
                &self.device,
                &vello_gpu::RenderSize {
                    width: w16,
                    height: h16,
                },
            );
            host.width = w16;
            host.height = h16;
        }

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
                    old.destroy();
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
                    old_t.destroy();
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
        let res = host
            .renderer
            .render(
                &pending.scene,
                &mut pending.resources,
                &self.device,
                &self.queue,
                encoder,
                &render_size,
                target_view,
                Some(&host.depth_view),
                &bindings,
                vello_gpu::TargetInit::Clear(vello_gpu::ClearSettings::default()),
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
