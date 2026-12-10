//! Texture creation, upload, borrowing and destruction for `WgpuKernelExecutor`.

#[allow(unused_imports)]
use super::*;

impl WgpuKernelExecutor {
    fn write_texture_mips(
        &mut self,
        texture: &wgpu::Texture,
        format: wgpu::TextureFormat,
        raw_w: u32,
        raw_h: u32,
        layers: u32,
        mips: u32,
        bytes: &[u8],
    ) {
        if bytes.is_empty() {
            return;
        }
        let (bw, bh) = format.block_dimensions();
        let block_bytes = format
            .block_copy_size(None)
            .unwrap_or_else(|| bytes_per_pixel(format));
        let mut offset = 0usize;
        for mip in 0..mips {
            let mw = (raw_w >> mip).max(1);
            let mh = (raw_h >> mip).max(1);
            let blocks_x = mw.div_ceil(bw);
            let blocks_y = mh.div_ceil(bh);
            let row_bytes = blocks_x * block_bytes;
            let slice_bytes = (row_bytes as usize) * (blocks_y as usize);
            if slice_bytes == 0 || offset + slice_bytes > bytes.len() {
                break;
            }
            let upload_layers = if layers > 1
                && offset + slice_bytes.saturating_mul(layers as usize) <= bytes.len()
            {
                layers
            } else {
                1
            };
            let total_mip_bytes = slice_bytes * (upload_layers as usize);
            let padded_row = ((row_bytes + 255) & !255) as u64;
            let stage_bytes = padded_row
                .saturating_mul(blocks_y as u64)
                .saturating_mul(upload_layers as u64);
            self.queue.write_texture(
                wgpu::TexelCopyTextureInfo {
                    texture,
                    mip_level: mip,
                    origin: wgpu::Origin3d::ZERO,
                    aspect: wgpu::TextureAspect::All,
                },
                &bytes[offset..offset + total_mip_bytes],
                wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(row_bytes),
                    rows_per_image: Some(blocks_y),
                },
                wgpu::Extent3d {
                    width: blocks_x * bw,
                    height: blocks_y * bh,
                    depth_or_array_layers: upload_layers,
                },
            );
            self.note_staging_write(stage_bytes);
            offset += total_mip_bytes;
        }
    }

    /// Uploads updated pixels into an existing texture in-place when its immutable GPU descriptor
    /// matches, avoiding GPU image destruction/recreation and frame/shadow/material bind-group
    /// invalidation. Falls back to `create_texture` (preserving `tex_id`) if dimensions or format
    /// changed. Returns `true` when updated in-place without reallocation.
    pub fn update_texture_in_place(
        &mut self,
        tex_id: u32,
        desc: &NativeTextureDesc,
        bytes: Option<&[u8]>,
    ) -> bool {
        let format = decode_format_code(desc.format_code);
        let (bw, bh) = format.block_dimensions();
        let raw_w = desc.width.max(1);
        let raw_h = desc.height.max(1);
        let width = raw_w.div_ceil(bw) * bw;
        let height = raw_h.div_ceil(bh) * bh;
        let layers = desc.array_layer_count.max(1);
        let mips = desc.mip_level_count.max(1);
        let is_3d = desc.dimension.as_deref() == Some("3d");
        let sample_count = if is_3d { 1 } else { desc.sample_count.max(1) };
        let usage = wgpu::TextureUsages::from_bits_truncate(desc.usage)
            | wgpu::TextureUsages::TEXTURE_BINDING
            | wgpu::TextureUsages::COPY_DST
            | wgpu::TextureUsages::COPY_SRC;

        let reusable = self.textures.get(&tex_id).and_then(|existing| {
            if existing.width == width
                && existing.height == height
                && existing.format == format
                && existing.samples == sample_count
                && sample_count == 1
                && existing.mip_level_count == mips
                && existing.array_layer_count == layers
                && existing.is_3d == is_3d
                && existing.texture.usage().contains(usage)
            {
                Some(existing.texture.clone())
            } else {
                None
            }
        });

        if let Some(texture) = reusable {
            if let Some(b) = bytes {
                self.write_texture_mips(&texture, format, raw_w, raw_h, layers, mips, b);
                if let Some(entry) = self.textures.get_mut(&tex_id) {
                    entry.avg_linear_rgb = estimate_texture_avg_linear_rgb(format, raw_w, raw_h, b);
                }
            }
            return true;
        }
        self.create_texture(tex_id, desc, bytes);
        false
    }

    pub fn create_texture(
        &mut self,
        tex_id: u32,
        desc: &NativeTextureDesc,
        initial_bytes: Option<&[u8]>,
    ) {
        let format = decode_format_code(desc.format_code);
        let (bw, bh) = format.block_dimensions();
        let raw_w = desc.width.max(1);
        let raw_h = desc.height.max(1);
        // WebGPU/wgpu requires block-compressed textures to have physical dimensions divisible by block size.
        let width = raw_w.div_ceil(bw) * bw;
        let height = raw_h.div_ceil(bh) * bh;
        let samples = desc.sample_count.max(1);
        let layers = desc.array_layer_count.max(1);
        let mips = desc.mip_level_count.max(1);
        let is_3d = desc.dimension.as_deref() == Some("3d");
        let sample_count = if is_3d { 1 } else { samples };
        let mut usage = wgpu::TextureUsages::from_bits_truncate(desc.usage)
            | wgpu::TextureUsages::TEXTURE_BINDING
            | wgpu::TextureUsages::COPY_DST;
        if sample_count <= 1 {
            usage |= wgpu::TextureUsages::COPY_SRC;
        }
        // Destroy any superseded texture sharing `tex_id` before allocating its replacement so
        // unified-memory GPUs do not hold both old and new surfaces simultaneously.
        let had_old_texture = if let Some(old) = self.textures.remove(&tex_id) {
            let old_bytes = Self::tex_bytes(&old);
            self.defer_or_destroy_texture(old.texture);
            self.invalidate_frame_bg_cache();
            if let Some(ref mut s4) = self.scene_4bgl {
                s4.clear_bound_texture(&self.device, tex_id);
            }
            self.note_destroyed_gpu_bytes(old_bytes);
            true
        } else {
            false
        };
        // On unified-memory mobile targets, render-target resizes (e.g. dynamic resolution changes)
        // destroy old color/depth targets and immediately allocate new ones. Drain completed GPU
        // work once before the first new RENDER_ATTACHMENT allocation so Metal/Vulkan reclaims the
        // old backing store before allocating the replacement instead of spiking 2x peak memory.
        let is_mobile = cfg!(any(target_os = "ios", target_os = "android"));
        if Self::should_sync_drain_before_rt_alloc(self.pending_destroy_bytes, usage, is_mobile) {
            self.drain_pending_destroys_for_rt_alloc();
        }
        let texture = self.device.create_texture(&wgpu::TextureDescriptor {
            label: desc.label.as_deref().or(Some("kernel.tex")),
            size: wgpu::Extent3d {
                width,
                height,
                depth_or_array_layers: layers,
            },
            mip_level_count: mips,
            sample_count,
            dimension: if is_3d {
                wgpu::TextureDimension::D3
            } else {
                wgpu::TextureDimension::D2
            },
            format,
            usage,
            view_formats: &[],
        });
        if let Some(bytes) = initial_bytes {
            self.write_texture_mips(&texture, format, raw_w, raw_h, layers, mips, bytes);
        }
        let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
        if initial_bytes.is_none()
            && !is_3d
            && layers >= 1
            && mips == 1
            && sample_count == 1
            && format.has_depth_aspect()
            && usage.contains(wgpu::TextureUsages::RENDER_ATTACHMENT)
        {
            // Clear newly allocated depth targets (including multi-layer CSM/Spot 2D-arrays and
            // Point cube-arrays) to 0.0 (Reverse-Z far plane -> unshadowed under CompareFunction::Greater).
            self.clear_depth_texture_layers(&texture, format, layers, 0.0);
        }
        let cube_view = if !is_3d && sample_count == 1 && layers >= 6 && width == height {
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
            && sample_count == 1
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
        let array_view = if !is_3d && sample_count == 1 {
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
        let avg_linear_rgb = initial_bytes
            .map(|b| estimate_texture_avg_linear_rgb(format, raw_w, raw_h, b))
            .unwrap_or([1.0, 1.0, 1.0]);
        self.textures.insert(
            tex_id,
            NativeTex {
                texture,
                view,
                cube_view,
                cube_array_view,
                array_view,
                width,
                height,
                format,
                samples: sample_count,
                mip_level_count: mips,
                array_layer_count: layers,
                is_3d,
                label: desc.label.as_deref().map(Box::from),
                avg_linear_rgb,
            },
        );
        if had_old_texture {
            self.rebuild_materials_referencing_texture(tex_id);
        }
    }

    /// Binds a caller-owned texture view as `tex_id`, replacing any view already borrowed under
    /// that id. The caller keeps GPU ownership and must keep the texture alive while registered.
    pub fn register_borrowed_texture(
        &mut self,
        tex_id: u32,
        view: wgpu::TextureView,
        width: u32,
        height: u32,
    ) -> Result<(), NativeKernelError> {
        if self.textures.contains_key(&tex_id) && !self.borrowed_textures.contains(&tex_id) {
            return Err(NativeKernelError::CoreError(format!(
                "texture {tex_id} is owned by the kernel and cannot be borrowed"
            )));
        }
        let texture = view.texture().clone();
        let tex = NativeTex {
            format: texture.format(),
            samples: texture.sample_count(),
            mip_level_count: texture.mip_level_count(),
            array_layer_count: 1,
            is_3d: false,
            cube_view: None,
            cube_array_view: None,
            array_view: None,
            width: width.max(1),
            height: height.max(1),
            avg_linear_rgb: [1.0, 1.0, 1.0],
            label: Some(Box::from("kernel.borrowed-texture")),
            texture,
            view,
        };
        self.textures.insert(tex_id, tex);
        self.borrowed_textures.insert(tex_id);
        self.invalidate_borrowed_texture_consumers(tex_id);
        Ok(())
    }

    /// Releases a borrowed id without touching the caller's texture.
    pub fn unregister_borrowed_texture(&mut self, tex_id: u32) {
        if !self.borrowed_textures.remove(&tex_id) {
            return;
        }
        self.textures.remove(&tex_id);
        self.invalidate_borrowed_texture_consumers(tex_id);
    }

    pub(super) fn invalidate_borrowed_texture_consumers(&mut self, tex_id: u32) {
        self.invalidate_frame_bg_cache();
        if let Some(ref mut s4) = self.scene_4bgl {
            s4.clear_bound_texture(&self.device, tex_id);
        }
        self.rebuild_materials_referencing_texture(tex_id);
    }

    pub fn destroy_texture(&mut self, tex_id: u32) {
        if self.borrowed_textures.contains(&tex_id) {
            self.unregister_borrowed_texture(tex_id);
            return;
        }
        if let Some(tex) = self.textures.remove(&tex_id) {
            let bytes = Self::tex_bytes(&tex);
            self.defer_or_destroy_texture(tex.texture);
            self.invalidate_frame_bg_cache();
            if let Some(ref mut s4) = self.scene_4bgl {
                s4.clear_bound_texture(&self.device, tex_id);
            }
            self.rebuild_materials_referencing_texture(tex_id);
            self.note_destroyed_gpu_bytes(bytes);
        }
    }

    pub fn create_dynamic_texture(
        &mut self,
        tex_id: u32,
        width: u32,
        height: u32,
        format_code: u8,
    ) {
        self.allocate_dynamic_texture(
            tex_id,
            width.max(1),
            height.max(1),
            decode_format_code(format_code),
            "kernel.dynamic-tex",
        );
    }

    pub(super) fn clear_depth_texture_layers(
        &mut self,
        texture: &wgpu::Texture,
        format: wgpu::TextureFormat,
        layers: u32,
        clear_depth: f32,
    ) {
        let stencil_ops = if format.has_stencil_aspect() {
            Some(wgpu::Operations {
                load: wgpu::LoadOp::Clear(0),
                store: wgpu::StoreOp::Store,
            })
        } else {
            None
        };
        let mut enc = self
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("kernel.init-depth-tex"),
            });
        for layer in 0..layers.max(1) {
            let layer_view = texture.create_view(&wgpu::TextureViewDescriptor {
                dimension: Some(wgpu::TextureViewDimension::D2),
                base_mip_level: 0,
                mip_level_count: Some(1),
                base_array_layer: layer,
                array_layer_count: Some(1),
                ..Default::default()
            });
            let _pass = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("kernel.clear-depth-tex"),
                color_attachments: &[],
                depth_stencil_attachment: Some(wgpu::RenderPassDepthStencilAttachment {
                    view: &layer_view,
                    depth_ops: Some(wgpu::Operations {
                        load: wgpu::LoadOp::Clear(clear_depth),
                        store: wgpu::StoreOp::Store,
                    }),
                    stencil_ops,
                }),
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });
        }
        let cmd = enc.finish();
        if self.frame_batch.depth > 0 {
            self.frame_batch.command_buffers.push(cmd);
        } else {
            self.queue.submit(std::iter::once(cmd));
        }
    }

    pub(super) fn allocate_dynamic_texture(
        &mut self,
        tex_id: u32,
        width: u32,
        height: u32,
        format: wgpu::TextureFormat,
        label: &str,
    ) {
        let mut usage = wgpu::TextureUsages::TEXTURE_BINDING
            | wgpu::TextureUsages::COPY_DST
            | wgpu::TextureUsages::COPY_SRC;
        if !matches!(
            format,
            wgpu::TextureFormat::Rgba32Float
                | wgpu::TextureFormat::Rg32Float
                | wgpu::TextureFormat::R32Float
        ) {
            usage |= wgpu::TextureUsages::RENDER_ATTACHMENT;
        }
        if let Some(old) = self.dynamic_textures.remove(&tex_id) {
            let old_bytes = Self::tex_bytes(&old);
            self.defer_or_destroy_texture(old.texture);
            self.note_destroyed_gpu_bytes(old_bytes);
        }
        let is_mobile = cfg!(any(target_os = "ios", target_os = "android"));
        if Self::should_sync_drain_before_rt_alloc(self.pending_destroy_bytes, usage, is_mobile) {
            self.drain_pending_destroys_for_rt_alloc();
        }
        let texture = self.device.create_texture(&wgpu::TextureDescriptor {
            label: Some(label),
            size: wgpu::Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format,
            usage,
            view_formats: &[],
        });
        let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
        if format.has_depth_aspect() && usage.contains(wgpu::TextureUsages::RENDER_ATTACHMENT) {
            self.clear_depth_texture_layers(&texture, format, 1, 0.0);
        }
        self.dynamic_textures.insert(
            tex_id,
            NativeTex {
                texture,
                view,
                cube_view: None,
                cube_array_view: None,
                array_view: None,
                width,
                height,
                format,
                samples: 1,
                mip_level_count: 1,
                array_layer_count: 1,
                is_3d: false,
                label: Some(Box::from(label)),
                avg_linear_rgb: [1.0, 1.0, 1.0],
            },
        );
    }

    pub fn upload_dynamic_texture(
        &mut self,
        tex_id: u32,
        width: u32,
        height: u32,
        reallocated: bool,
        bytes: &[u8],
    ) -> Result<(), NativeKernelError> {
        let width = width.max(1);
        let height = height.max(1);
        let current = self.dynamic_textures.get(&tex_id).ok_or_else(|| {
            NativeKernelError::ResourceNotFound(format!("dynamic texture {tex_id}"))
        })?;
        if reallocated || current.width != width || current.height != height {
            self.allocate_dynamic_texture(
                tex_id,
                width,
                height,
                current.format,
                "kernel.dynamic-tex",
            );
            self.invalidate_frame_bg_cache();
            if let Some(ref mut s4) = self.scene_4bgl {
                s4.clear_bound_texture(&self.device, tex_id);
            }
            self.rebuild_materials_referencing_texture(tex_id);
        }
        if !bytes.is_empty() {
            let mut stage_bytes = 0u64;
            if let Some(tex) = self.dynamic_textures.get(&tex_id) {
                let bpp = bytes_per_pixel(tex.format);
                let row_bytes = width * bpp;
                stage_bytes = (((row_bytes + 255) & !255) as u64).saturating_mul(height as u64);
                self.queue.write_texture(
                    wgpu::TexelCopyTextureInfo {
                        texture: &tex.texture,
                        mip_level: 0,
                        origin: wgpu::Origin3d::ZERO,
                        aspect: wgpu::TextureAspect::All,
                    },
                    bytes,
                    wgpu::TexelCopyBufferLayout {
                        offset: 0,
                        bytes_per_row: Some(row_bytes),
                        rows_per_image: Some(height),
                    },
                    wgpu::Extent3d {
                        width,
                        height,
                        depth_or_array_layers: 1,
                    },
                );
            }
            if stage_bytes > 0 {
                self.note_staging_write(stage_bytes);
            }
        }
        Ok(())
    }

    pub fn destroy_dynamic_texture(&mut self, tex_id: u32) {
        if let Some(tex) = self.dynamic_textures.remove(&tex_id) {
            let bytes = Self::tex_bytes(&tex);
            self.defer_or_destroy_texture(tex.texture);
            #[cfg(feature = "vello-gpu")]
            {
                self.ui_compositor.retire_for_texture(tex_id);
                let retire_backdrop = self.retained_vello_ui.as_ref().is_some_and(|ui| ui.tex_id == tex_id);
                for slot in [&mut self.pending_vello_ui, &mut self.retained_vello_ui] {
                    if slot.as_ref().is_some_and(|ui| ui.tex_id == tex_id) {
                        if let Some(ui) = slot.take() {
                            let _ = ui.recycle_tx.send((ui.scene, ui.resources));
                        }
                    }
                }
                if retire_backdrop {
                    self.retained_vello_ui_rasterized = false;
                    self.retained_vello_ui_had_live_backdrop = false;
                    if let Some(host) = self.vello_gpu_host.as_mut() {
                        if let Some(old) = host.backdrop.take() {
                            self.frame_batch.defer_or_destroy_texture(old);
                        }
                        host.backdrop_view = None;
                        host.backdrop_is_empty = false;
                    }
                }
            }
            self.invalidate_frame_bg_cache();
            if let Some(ref mut s4) = self.scene_4bgl {
                s4.clear_bound_texture(&self.device, tex_id);
            }
            self.rebuild_materials_referencing_texture(tex_id);
            self.note_destroyed_gpu_bytes(bytes);
        }
    }

    /// Writes tightly packed texels to one mip of one array layer of a kernel texture.
    pub fn write_texture_layer(
        &mut self,
        tex_id: u32,
        mip_level: u32,
        layer: u32,
        bytes: &[u8],
    ) -> Result<(), NativeKernelError> {
        let tex = self
            .textures
            .get(&tex_id)
            .ok_or_else(|| NativeKernelError::ResourceNotFound(format!("texture {tex_id}")))?;
        let width = (tex.width >> mip_level).max(1);
        let height = (tex.height >> mip_level).max(1);
        let bytes_per_row = width * bytes_per_pixel(tex.format);
        if (bytes.len() as u64) < bytes_per_row as u64 * height as u64 {
            return Err(NativeKernelError::CoreError(format!(
                "texture {tex_id} layer write needs {} bytes, got {}",
                bytes_per_row as u64 * height as u64,
                bytes.len()
            )));
        }
        self.queue.write_texture(
            wgpu::TexelCopyTextureInfo {
                texture: &tex.texture,
                mip_level,
                origin: wgpu::Origin3d {
                    x: 0,
                    y: 0,
                    z: layer,
                },
                aspect: wgpu::TextureAspect::All,
            },
            bytes,
            wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(bytes_per_row),
                rows_per_image: Some(height),
            },
            wgpu::Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
        );
        Ok(())
    }

    /// Writes a rectangular texel sub-region to a kernel texture (e.g. pose palettes).
    #[allow(clippy::too_many_arguments)]
    pub fn write_texture_region(
        &mut self,
        tex_id: u32,
        bytes: &[u8],
        offset: u64,
        bytes_per_row: u32,
        rows_per_image: Option<u32>,
        origin_x: u32,
        origin_y: u32,
        origin_z: u32,
        width: u32,
        height: u32,
        depth_or_array_layers: u32,
    ) -> Result<(), NativeKernelError> {
        let tex = self
            .textures
            .get(&tex_id)
            .ok_or_else(|| NativeKernelError::ResourceNotFound(format!("texture {tex_id}")))?;
        self.queue.write_texture(
            wgpu::TexelCopyTextureInfo {
                texture: &tex.texture,
                mip_level: 0,
                origin: wgpu::Origin3d {
                    x: origin_x,
                    y: origin_y,
                    z: origin_z,
                },
                aspect: wgpu::TextureAspect::All,
            },
            bytes,
            wgpu::TexelCopyBufferLayout {
                offset,
                bytes_per_row: Some(bytes_per_row),
                rows_per_image,
            },
            wgpu::Extent3d {
                width: width.max(1),
                height: height.max(1),
                depth_or_array_layers: depth_or_array_layers.max(1),
            },
        );
        let stage_bytes = (((bytes_per_row + 255) & !255) as u64)
            .saturating_mul(height.max(1) as u64)
            .saturating_mul(depth_or_array_layers.max(1) as u64);
        self.note_staging_write(stage_bytes);
        Ok(())
    }

    /// Copies a browser image source (video, canvas, bitmap, image) into mip 0 of a kernel
    /// texture created with `COPY_DST | RENDER_ATTACHMENT`.
    #[cfg(target_arch = "wasm32")]
    pub fn copy_external_image_to_texture(
        &self,
        tex_id: u32,
        source: wgpu::ExternalImageSource,
        width: u32,
        height: u32,
        flip_y: bool,
        premultiplied_alpha: bool,
    ) -> Result<(), NativeKernelError> {
        let tex = self
            .textures
            .get(&tex_id)
            .ok_or_else(|| NativeKernelError::ResourceNotFound(format!("texture {tex_id}")))?;
        self.queue.copy_external_image_to_texture(
            &wgpu::CopyExternalImageSourceInfo {
                source,
                origin: wgpu::Origin2d::ZERO,
                flip_y,
            },
            wgpu::CopyExternalImageDestInfo {
                texture: &tex.texture,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
                color_space: wgpu::PredefinedColorSpace::Srgb,
                premultiplied_alpha,
            },
            wgpu::Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
        );
        Ok(())
    }
}
