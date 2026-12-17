//! Oracle inspection, synchronous UI pass execution, RGBA8 readback, and UI VRAM accounting
//! helpers for `WgpuKernelExecutor`.

use super::*;
use crate::ui_oracle::KernelUiOracleConfig;

impl WgpuKernelExecutor {
    /// Returns the current WGPU UI Differential Oracle configuration.
    #[inline]
    pub fn ui_oracle_config(&self) -> KernelUiOracleConfig {
        self.ui_oracle_config
    }

    /// Updates the WGPU UI Differential Oracle configuration.
    pub fn set_ui_oracle_config(&mut self, config: KernelUiOracleConfig) {
        self.ui_oracle_config = config;
        self.ui_backdrop_blur
            .set_unclustered_full_oracle(config.disable_clustered_backdrop_blur);
        self.ui_backdrop_blur
            .set_spatial_clustering_enabled(!config.disable_clustered_backdrop_blur);
        if config.force_full_viewport_clear || config.disable_compositor_layer_cache {
            self.retained_vello_ui_rasterized = false;
        }
    }

    /// Whether the `vello_gpu` host renderer is currently initialized.
    #[inline]
    pub fn has_vello_gpu_host(&self) -> bool {
        self.vello_gpu_host.is_some()
    }

    /// Creates a fresh `(vello_gpu::Scene, vello_gpu::Resources)` recording slot from the
    /// initialized `vello_gpu` host, honoring `disable_glyph_atlas_cache`.
    pub fn create_fresh_vello_recording_slot(
        &mut self,
        width: u32,
        height: u32,
    ) -> Result<(vello_gpu::Scene, vello_gpu::Resources), NativeKernelError> {
        let w16 = width.clamp(1, 4096) as u16;
        let h16 = height.clamp(1, 4096) as u16;
        if self.vello_gpu_host.is_none() {
            let mut initial = self.init_vello_gpu_pool(width, height, 1);
            if let Some((scene, mut res)) = initial.pop() {
                res.set_atlas_cache_enabled(true);
                return Ok((scene, res));
            }
        }
        let host = self
            .vello_gpu_host
            .as_ref()
            .ok_or_else(|| NativeKernelError::CoreError("vello_gpu host unavailable".into()))?;
        let mut res = host.renderer.create_recording_resources();
        res.set_atlas_cache_enabled(true);
        Ok((vello_gpu::Scene::new(w16, h16), res))
    }

    /// Resets cached external UI textures, L2-B/L3 compositor tiles/layers, and retained UI frame
    /// state on the Vello host (used by Golden Reference and scene-switch VRAM reclamation tests).
    pub fn clear_vello_external_and_blur_caches(&mut self) {
        if let Some(old) = self.pending_vello_ui.take() {
            let _ = old.recycle_tx.send((old.scene, old.resources));
        }
        if let Some(old) = self.retained_vello_ui.take() {
            let _ = old.recycle_tx.send((old.scene, old.resources));
        }
        self.retained_vello_ui_rasterized = false;
        self.retained_vello_ui_had_live_backdrop = false;
        if let Some(host) = self.vello_gpu_host.as_mut() {
            for (_, (tex, ..)) in host.ext_textures.drain() {
                tex.destroy();
            }
            if let Some(backdrop) = host.backdrop.take() {
                backdrop.destroy();
            }
            host.backdrop_view = None;
            host.backdrop_is_empty = false;
        }
        if self.ui_oracle_config.disable_glyph_atlas_cache {
            // Destroy the entire Vello host & GlyphAtlasResources so zero glyph cache state
            // persists across frames in Golden Reference mode.
            self.vello_gpu_host = None;
        }
        self.ui_backdrop_blur.clear_and_destroy();
        self.ui_compositor.clear_and_destroy();
    }

    /// Synchronously encodes and submits a single native UI pass (`ui_compositor` or `vello_gpu`
    /// + decoupled `ui_backdrop_blur`) for Oracle verification and headless GPU benchmarks.
    #[cfg(not(target_arch = "wasm32"))]
    pub fn run_native_ui_pass_for_oracle(
        &mut self,
        output_dyn_tex_id: u32,
        backdrop_source: Option<wgpu::Texture>,
    ) -> Result<bool, NativeKernelError> {
        self.frame_vello_ui_ns = 0;
        let mut encoder = self
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("kernel.ui-oracle.pass"),
            });
        let ran = self.encode_native_ui_pass(&mut encoder, output_dyn_tex_id, backdrop_source, None)?;
        self.queue.submit(std::iter::once(encoder.finish()));
        let _ = self.device.poll(wgpu::PollType::wait_indefinitely());
        Ok(ran)
    }

    /// CPU+driver command encoding nanoseconds spent in `encode_native_ui_pass` during the last pass.
    #[inline]
    pub fn last_vello_ui_encode_ns(&self) -> u64 {
        self.frame_vello_ui_ns
    }

    /// Total downsampled scissor texel area `(h_w*h_h + v_w*v_h)` processed by `ui_backdrop_blur`
    /// in its most recent configuration.
    #[inline]
    pub fn last_backdrop_blur_scissor_area_px(&self) -> u64 {
        self.ui_backdrop_blur.last_scissor_pixel_area()
    }

    /// Uploads tightly-packed RGBA8 pixels into a dynamic texture (e.g. for `<canvas>` testing).
    pub fn upload_dynamic_texture_rgba8(
        &mut self,
        tex_id: u32,
        width: u32,
        height: u32,
        rgba: &[u8],
    ) -> Result<(), NativeKernelError> {
        let w = width.max(1);
        let h = height.max(1);
        let expected = (w as usize) * (h as usize) * 4;
        if rgba.len() != expected {
            return Err(NativeKernelError::CoreError(format!(
                "upload_dynamic_texture_rgba8 size mismatch: got {}, expected {expected}",
                rgba.len()
            )));
        }
        let needs_alloc = self
            .dynamic_textures
            .get(&tex_id)
            .is_none_or(|t| t.width != w || t.height != h);
        if needs_alloc {
            self.create_dynamic_texture(tex_id, w, h, 0);
        }
        let tex = self
            .dynamic_textures
            .get(&tex_id)
            .ok_or_else(|| NativeKernelError::ResourceNotFound(format!("dynamic texture {tex_id}")))?;
        self.queue.write_texture(
            wgpu::TexelCopyTextureInfo {
                texture: &tex.texture,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            rgba,
            wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(w * 4),
                rows_per_image: Some(h),
            },
            wgpu::Extent3d {
                width: w,
                height: h,
                depth_or_array_layers: 1,
            },
        );
        Ok(())
    }

    /// Reads back a `dynamic_textures` entry into tightly packed RGBA8 bytes.
    #[cfg(not(target_arch = "wasm32"))]
    pub fn readback_dynamic_texture_rgba8(
        &self,
        tex_id: u32,
    ) -> Result<(u32, u32, Vec<u8>), NativeKernelError> {
        let tex = self
            .dynamic_textures
            .get(&tex_id)
            .ok_or_else(|| NativeKernelError::ResourceNotFound(format!("dynamic texture {tex_id}")))?;
        self.readback_raw_texture_rgba8(&tex.texture)
    }

    /// Reads back any 4-byte-per-pixel `wgpu::Texture` into tightly packed bytes,
    /// stripping 256-byte WGPU row padding automatically.
    #[cfg(not(target_arch = "wasm32"))]
    pub fn readback_raw_texture_rgba8(
        &self,
        texture: &wgpu::Texture,
    ) -> Result<(u32, u32, Vec<u8>), NativeKernelError> {
        let width = texture.width();
        let height = texture.height();
        let bpp = bytes_per_pixel(texture.format());
        let unpadded_row = width * bpp;
        let align = wgpu::COPY_BYTES_PER_ROW_ALIGNMENT;
        let padded_row = ((unpadded_row + align - 1) / align) * align;
        let buffer_size = u64::from(padded_row) * u64::from(height);

        let staging = self.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("kernel.ui-oracle.readback"),
            size: buffer_size,
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });
        let mut encoder = self
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("kernel.ui-oracle.readback-enc"),
            });
        encoder.copy_texture_to_buffer(
            texture.as_image_copy(),
            wgpu::TexelCopyBufferInfo {
                buffer: &staging,
                layout: wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(padded_row),
                    rows_per_image: Some(height),
                },
            },
            wgpu::Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
        );
        self.queue.submit(std::iter::once(encoder.finish()));

        let slice = staging.slice(..);
        let (tx, rx) = std::sync::mpsc::channel();
        slice.map_async(wgpu::MapMode::Read, move |res| {
            let _ = tx.send(res);
        });
        let _ = self.device.poll(wgpu::PollType::wait_indefinitely());
        rx.recv()
            .map_err(|_| NativeKernelError::ReadbackFailed("map callback dropped".to_owned()))?
            .map_err(|e| NativeKernelError::ReadbackFailed(format!("buffer map failed: {e}")))?;

        let mapped = slice
            .get_mapped_range()
            .map_err(|e| NativeKernelError::ReadbackFailed(format!("get_mapped_range failed: {e}")))?;
        let mut out = vec![0u8; (unpadded_row * height) as usize];
        for row in 0..height as usize {
            let src_off = row * padded_row as usize;
            let dst_off = row * unpadded_row as usize;
            out[dst_off..dst_off + unpadded_row as usize]
                .copy_from_slice(&mapped[src_off..src_off + unpadded_row as usize]);
        }
        drop(mapped);
        staging.unmap();
        staging.destroy();
        Ok((width, height, out))
    }

    /// Estimates the live GPU VRAM footprint (in bytes) owned by UI dynamic textures,
    /// `ui_compositor` sparse tiles & promoted vector layers, `vello_gpu` host depth/backdrop/
    /// external bitmap textures, and `ui_backdrop_blur` intermediate ping-pong targets/buffers.
    pub fn estimated_ui_vram_bytes(&self) -> u64 {
        let mut total = 0u64;
        for tex in self.dynamic_textures.values() {
            total = total.saturating_add(
                u64::from(tex.width)
                    * u64::from(tex.height)
                    * u64::from(bytes_per_pixel(tex.format)),
            );
        }
        total = total
            .saturating_add(self.ui_compositor.tile_vram_bytes())
            .saturating_add(self.ui_compositor.layer_vram_bytes());
        if let Some(ref host) = self.vello_gpu_host {
            // 32-bit depth target (`Depth32Float` / 4 Bpp)
            total = total.saturating_add(u64::from(host.width) * u64::from(host.height) * 4);
            if let Some(ref bd) = host.backdrop {
                total = total.saturating_add(
                    u64::from(bd.width())
                        * u64::from(bd.height())
                        * u64::from(bytes_per_pixel(bd.format())),
                );
            }
            for (_, _, ew, eh, _) in host.ext_textures.values() {
                total = total.saturating_add(u64::from(*ew) * u64::from(*eh) * 4);
            }
        }
        total = total.saturating_add(self.ui_backdrop_blur.estimated_vram_bytes());
        total
    }
}
