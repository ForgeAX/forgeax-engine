//! Texture creation, upload, borrowing and destruction for `WgpuKernelExecutor`.

#[allow(unused_imports)]
use super::*;

#[path = "bc3.rs"]
mod bc3;

fn sampled_format(desc: &NativeTextureDesc, features: wgpu::Features) -> wgpu::TextureFormat {
    use wgpu::TextureFormat as F;
    let format = decode_format_code(desc.format_code);
    if desc.dimension.as_deref() != Some("3d")
        || (features.contains(wgpu::Features::TEXTURE_COMPRESSION_BC_SLICED_3D)
            && desc.width.is_multiple_of(4)
            && desc.height.is_multiple_of(4))
    {
        return format;
    }
    match format {
        F::Bc3RgbaUnorm => F::Rgba8Unorm,
        F::Bc3RgbaUnormSrgb => F::Rgba8UnormSrgb,
        _ => format,
    }
}

fn texture_usage(desc: &NativeTextureDesc, samples: u32) -> wgpu::TextureUsages {
    let mut usage = wgpu::TextureUsages::from_bits_truncate(desc.usage)
        | wgpu::TextureUsages::TEXTURE_BINDING
        | wgpu::TextureUsages::COPY_DST;
    if samples <= 1 {
        usage |= wgpu::TextureUsages::COPY_SRC;
    }
    if desc.format_code == crate::types::TEXTURE_FORMAT_R64_UINT {
        usage |= wgpu::TextureUsages::STORAGE_BINDING | wgpu::TextureUsages::STORAGE_ATOMIC;
    }
    usage
}

impl WgpuKernelExecutor {
    fn write_texture_mips(
        &mut self,
        texture: &wgpu::Texture,
        source_format: wgpu::TextureFormat,
        bytes: &[u8],
    ) {
        if bytes.is_empty() {
            return;
        }
        let format = texture.format();
        let (bw, bh) = source_format.block_dimensions();
        let block_bytes = source_format
            .block_copy_size(None)
            .unwrap_or_else(|| bytes_per_pixel(source_format));
        let mut offset = 0usize;
        let mut expanded = Vec::new();
        for mip in 0..texture.mip_level_count() {
            // D3 depth shrinks with the mip. Array and cube layers stay fixed.
            let extent = texture.size().mip_level_size(mip, texture.dimension());
            let mut physical = extent.physical_size(source_format);
            let compressed_row = physical.width / bw * block_bytes;
            let rows = physical.height / bh;
            let slice_bytes = (compressed_row as usize).saturating_mul(rows as usize);
            let mut total_mip_bytes = slice_bytes.saturating_mul(physical.depth_or_array_layers as usize);
            // A 2D array can be seeded with a single layer before later layer writes.
            if texture.dimension() == wgpu::TextureDimension::D2
                && total_mip_bytes > bytes.len() - offset
            {
                physical.depth_or_array_layers = 1;
                total_mip_bytes = slice_bytes;
            }
            // Auto mip generation supplies only level 0. Never consume a partial volume.
            let Some(payload) = bytes.get(offset..offset.saturating_add(total_mip_bytes)) else {
                break;
            };
            let (payload, row_bytes, blocks_y, upload_extent) = if format == source_format {
                (payload, compressed_row, rows, physical)
            } else {
                bc3::decode_mip(
                    payload,
                    extent.width as usize,
                    extent.height as usize,
                    &mut expanded,
                );
                (expanded.as_slice(), extent.width * 4, extent.height, extent)
            };
            let padded_row = ((row_bytes + 255) & !255) as u64;
            let stage_bytes = padded_row
                .saturating_mul(blocks_y as u64)
                .saturating_mul(upload_extent.depth_or_array_layers as u64);
            self.queue.write_texture(
                wgpu::TexelCopyTextureInfo {
                    texture,
                    mip_level: mip,
                    origin: wgpu::Origin3d::ZERO,
                    aspect: wgpu::TextureAspect::All,
                },
                payload,
                wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(row_bytes),
                    rows_per_image: Some(blocks_y),
                },
                upload_extent,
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
        if desc.prefilter_env_cubemap {
            self.create_texture(tex_id, desc, bytes);
            return false;
        }
        let format = sampled_format(desc, self.device_features);
        let (bw, bh) = format.block_dimensions();
        let raw_w = desc.width.max(1);
        let raw_h = desc.height.max(1);
        let width = raw_w.div_ceil(bw) * bw;
        let height = raw_h.div_ceil(bh) * bh;
        let layers = desc.array_layer_count.max(1);
        let mips = desc.mip_level_count.max(1);
        let is_3d = desc.dimension.as_deref() == Some("3d");
        let sample_count = if is_3d { 1 } else { desc.sample_count.max(1) };
        let usage = texture_usage(desc, sample_count);

        let reusable = self.textures.get(&tex_id).and_then(|existing| {
            let dimensions_match = (existing.width == raw_w && existing.height == raw_h)
                || (existing.width == width && existing.height == height);
            if dimensions_match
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
                self.write_texture_mips(&texture, decode_format_code(desc.format_code), b);
                if let Some(entry) = self.textures.get_mut(&tex_id) {
                    entry.avg_linear_rgb = estimate_texture_avg_linear_rgb(format, raw_w, raw_h, b);
                }
                #[cfg(not(target_arch = "wasm32"))]
                self.invalidate_surface_cache_for_texture(tex_id);
            }
            return true;
        }
        self.create_texture(tex_id, desc, bytes);
        false
    }

    #[cfg(any(
        target_os = "macos",
        target_os = "ios",
        target_os = "android",
        target_os = "linux"
    ))]
    fn try_create_unaligned_compressed_texture_for_api<A: wgpu::hal::Api>(
        device: &wgpu::Device,
        desc: &wgpu::TextureDescriptor<'_>,
    ) -> Option<wgpu::Texture> {
        use wgpu::hal::Device as _;
        let hal_desc = wgpu::hal::TextureDescriptor {
            label: desc.label,
            size: desc.size,
            mip_level_count: desc.mip_level_count,
            sample_count: desc.sample_count,
            dimension: desc.dimension,
            format: desc.format,
            usage: wgpu::TextureUses::RESOURCE
                | wgpu::TextureUses::COPY_DST
                | wgpu::TextureUses::COPY_SRC,
            memory_flags: wgpu::hal::MemoryFlags::empty(),
            view_formats: Vec::new(),
        };
        // The HAL device and the imported texture belong to the same wgpu device.
        let hal_tex = unsafe {
            let hal_dev = device.as_hal::<A>()?;
            hal_dev.create_texture(&hal_desc).ok()?
        };
        Some(unsafe {
            device.create_texture_from_hal::<A>(hal_tex, desc, wgpu::TextureUses::UNINITIALIZED)
        })
    }

    fn try_create_unaligned_compressed_texture(
        &self,
        desc: &wgpu::TextureDescriptor<'_>,
    ) -> Option<wgpu::Texture> {
        let limits = self.device.limits();
        if !self.device_features.contains(desc.format.required_features())
            || desc.size.width > limits.max_texture_dimension_2d
            || desc.size.height > limits.max_texture_dimension_2d
            || desc.size.depth_or_array_layers > limits.max_texture_array_layers
        {
            return None;
        }
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        if let Some(tex) = Self::try_create_unaligned_compressed_texture_for_api::<
            wgpu::hal::api::Metal,
        >(&self.device, desc)
        {
            return Some(tex);
        }
        #[cfg(any(target_os = "android", target_os = "linux"))]
        if let Some(tex) = Self::try_create_unaligned_compressed_texture_for_api::<
            wgpu::hal::api::Vulkan,
        >(&self.device, desc)
        {
            return Some(tex);
        }
        #[cfg(target_os = "android")]
        if let Some(tex) = Self::try_create_unaligned_compressed_texture_for_api::<
            wgpu::hal::api::Gles,
        >(&self.device, desc)
        {
            return Some(tex);
        }
        None
    }

    /// Budget-aware maximum sampled texture dimension on constrained unified-memory iOS devices:
    /// - Block-compressed (ASTC/BC/ETC2) and multi-layer 2D-Array textures stay capped at 512px.
    /// - Single-layer uncompressed textures preserve up to 2048px while resident sampled VRAM is
    ///   lightweight (`< 32 MiB`, e.g. menus, previews, 2D maps), and automatically tighten to
    ///   512px once heavy 3D world residency reaches `>= 32 MiB`.
    pub(super) fn mobile_sampled_texture_max_dim(
        format: wgpu::TextureFormat,
        _raw_w: u32,
        _raw_h: u32,
        layers: u32,
        live_sampled_tex_bytes: u64,
    ) -> u32 {
        const MIB: u64 = 1024 * 1024;
        let (bw, bh) = format.block_dimensions();
        if bw > 1 || bh > 1 || layers > 1 {
            return 512;
        }
        if live_sampled_tex_bytes < 32 * MIB {
            return 2048;
        }
        512
    }

    #[inline]
    fn srgb_u8_to_linear_lut() -> &'static [f32; 256] {
        static LUT: std::sync::OnceLock<[f32; 256]> = std::sync::OnceLock::new();
        LUT.get_or_init(|| {
            let mut tbl = [0.0f32; 256];
            for i in 0..256 {
                let s = (i as f32) / 255.0;
                tbl[i] = if s <= 0.04045 {
                    s / 12.92
                } else {
                    ((s + 0.055) / 1.055).powf(2.4)
                };
            }
            tbl
        })
    }

    #[inline]
    fn linear_f32_to_srgb_u8(v: f32) -> u8 {
        let clamped = v.clamp(0.0, 1.0);
        let s = if clamped <= 0.0031308 {
            clamped * 12.92
        } else {
            1.055 * clamped.powf(1.0 / 2.4) - 0.055
        };
        (s * 255.0 + 0.5) as u8
    }

    /// Caps oversized 2D / 2D-Array sampled textures on constrained unified-memory iOS devices
    /// (e.g. 3.58 GB RAM / ~2.05 GiB Jetsam ceiling):
    /// - Multi-mip block-compressed textures (ASTC/BC/ETC2, both 2D and mip-major 2D-Array):
    ///   zero-copy leading-mip skip.
    /// - Oversized non-RT `Rgba8Unorm*` textures: skip leading mips if pre-packed (2D or 2D-Array),
    ///   or 2x2 box-downsample mip 0 in-place (gamma-correct linear averaging for `Rgba8UnormSrgb`).
    pub(super) fn cap_mobile_sampled_texture<'a>(
        format: wgpu::TextureFormat,
        raw_w: u32,
        raw_h: u32,
        layers: u32,
        mips: u32,
        bytes: &'a [u8],
        max_dim: u32,
    ) -> (u32, u32, u32, std::borrow::Cow<'a, [u8]>) {
        if max_dim == 0 || (raw_w <= max_dim && raw_h <= max_dim) || raw_w < 4 || raw_h < 4 {
            return (raw_w, raw_h, mips, std::borrow::Cow::Borrowed(bytes));
        }
        let layer_count = layers.max(1) as usize;
        let (bw, bh) = format.block_dimensions();
        let block_bytes = format
            .block_copy_size(None)
            .unwrap_or_else(|| bytes_per_pixel(format));
        if (bw > 1 || bh > 1) && mips > 1 {
            let mut w = raw_w;
            let mut h = raw_h;
            let mut rem_mips = mips;
            let mut off = 0usize;
            while rem_mips > 1 && (w > max_dim || h > max_dim) {
                let single_slice =
                    (w.div_ceil(bw) * block_bytes) as usize * (h.div_ceil(bh) as usize);
                let slice = single_slice.saturating_mul(layer_count);
                if slice == 0 || off + slice >= bytes.len() {
                    break;
                }
                off += slice;
                w = (w >> 1).max(1);
                h = (h >> 1).max(1);
                rem_mips -= 1;
            }
            return (w, h, rem_mips, std::borrow::Cow::Borrowed(&bytes[off..]));
        }
        if matches!(
            format,
            wgpu::TextureFormat::Rgba8Unorm | wgpu::TextureFormat::Rgba8UnormSrgb
        ) {
            let mip0_bytes = (raw_w as usize)
                .saturating_mul(raw_h as usize)
                .saturating_mul(4)
                .saturating_mul(layer_count);
            if mip0_bytes == 0 || bytes.len() < mip0_bytes {
                return (raw_w, raw_h, mips, std::borrow::Cow::Borrowed(bytes));
            }
            // Pre-packed multi-mip RGBA8 (2D or mip-major 2D-Array): skip leading mips zero-copy.
            if mips > 1 && bytes.len() > mip0_bytes {
                let mut w = raw_w;
                let mut h = raw_h;
                let mut rem_mips = mips;
                let mut off = 0usize;
                while rem_mips > 1 && (w > max_dim || h > max_dim) {
                    let slice = (w as usize)
                        .saturating_mul(h as usize)
                        .saturating_mul(4)
                        .saturating_mul(layer_count);
                    if slice == 0 || off + slice >= bytes.len() {
                        break;
                    }
                    off += slice;
                    w = (w >> 1).max(1);
                    h = (h >> 1).max(1);
                    rem_mips -= 1;
                }
                return (w, h, rem_mips, std::borrow::Cow::Borrowed(&bytes[off..]));
            }
            // Single-mip RGBA8 (2D or 2D-Array, with optional GPU mipgen): 2x2 box-downsample
            // per layer until within cap. Use linear-space RGB averaging for sRGB textures so
            // darks and micro-contrast are preserved instead of being lifted/washed out.
            let is_srgb = format == wgpu::TextureFormat::Rgba8UnormSrgb;
            let srgb_lut = if is_srgb {
                Some(Self::srgb_u8_to_linear_lut())
            } else {
                None
            };
            let mut w = raw_w as usize;
            let mut h = raw_h as usize;
            let mut cur = bytes[..mip0_bytes].to_vec();
            while (w as u32 > max_dim || h as u32 > max_dim) && w >= 2 && h >= 2 {
                let nw = (w >> 1).max(1);
                let nh = (h >> 1).max(1);
                let src_layer_stride = w * h * 4;
                let dst_layer_stride = nw * nh * 4;
                let mut next = vec![0u8; dst_layer_stride * layer_count];
                for layer in 0..layer_count {
                    let src_base = layer * src_layer_stride;
                    let dst_base = layer * dst_layer_stride;
                    for y in 0..nh {
                        let sy0 = y * 2;
                        let sy1 = (sy0 + 1).min(h - 1);
                        for x in 0..nw {
                            let sx0 = x * 2;
                            let sx1 = (sx0 + 1).min(w - 1);
                            let i00 = src_base + (sy0 * w + sx0) * 4;
                            let i10 = src_base + (sy0 * w + sx1) * 4;
                            let i01 = src_base + (sy1 * w + sx0) * 4;
                            let i11 = src_base + (sy1 * w + sx1) * 4;
                            let di = dst_base + (y * nw + x) * 4;
                            if let Some(lut) = srgb_lut {
                                for c in 0..3 {
                                    let avg = 0.25
                                        * (lut[cur[i00 + c] as usize]
                                            + lut[cur[i10 + c] as usize]
                                            + lut[cur[i01 + c] as usize]
                                            + lut[cur[i11 + c] as usize]);
                                    next[di + c] = Self::linear_f32_to_srgb_u8(avg);
                                }
                                let a_sum = u16::from(cur[i00 + 3])
                                    + u16::from(cur[i10 + 3])
                                    + u16::from(cur[i01 + 3])
                                    + u16::from(cur[i11 + 3]);
                                next[di + 3] = ((a_sum + 2) >> 2) as u8;
                            } else {
                                for c in 0..4 {
                                    let sum = u16::from(cur[i00 + c])
                                        + u16::from(cur[i10 + c])
                                        + u16::from(cur[i01 + c])
                                        + u16::from(cur[i11 + c]);
                                    next[di + c] = ((sum + 2) >> 2) as u8;
                                }
                            }
                        }
                    }
                }
                w = nw;
                h = nh;
                cur = next;
            }
            let nw = w as u32;
            let nh = h as u32;
            let max_mips = nw.max(nh).ilog2() + 1;
            return (
                nw,
                nh,
                mips.min(max_mips).max(1),
                std::borrow::Cow::Owned(cur),
            );
        }
        (raw_w, raw_h, mips, std::borrow::Cow::Borrowed(bytes))
    }

    pub fn create_texture(
        &mut self,
        tex_id: u32,
        desc: &NativeTextureDesc,
        initial_bytes: Option<&[u8]>,
    ) {
        let format = sampled_format(desc, self.device_features);
        let (bw, bh) = format.block_dimensions();
        let mut raw_w = desc.width.max(1);
        let mut raw_h = desc.height.max(1);
        let samples = desc.sample_count.max(1);
        let layers = desc.array_layer_count.max(1);
        let mut mips = desc.mip_level_count.max(1);
        let is_3d = desc.dimension.as_deref() == Some("3d");
        let prefiltered_owned: Option<Vec<u8>> = if desc.prefilter_env_cubemap
            && !is_3d
            && layers == 6
            && raw_w == raw_h
            && format == wgpu::TextureFormat::Rgba16Float
        {
            if let Some(bytes) = initial_bytes {
                let min_base = (raw_w as usize)
                    .saturating_mul(raw_h as usize)
                    .saturating_mul(6)
                    .saturating_mul(8);
                if bytes.len() >= min_base {
                    let pmrem = crate::env_pmrem::prefilter_env_cubemap_rgba16f(
                        bytes,
                        raw_w,
                        desc.prefilter_blur_sigma,
                    );
                    raw_w = pmrem.face_size;
                    raw_h = pmrem.face_size;
                    mips = pmrem.mip_count;
                    Some(pmrem.data)
                } else {
                    None
                }
            } else {
                None
            }
        } else {
            None
        };
        let sample_count = if is_3d { 1 } else { samples };
        let usage = texture_usage(desc, sample_count);
        let raw_upload: Option<&[u8]> = prefiltered_owned.as_deref().or(initial_bytes);
        let capped_owned: Option<std::borrow::Cow<'_, [u8]>> = if cfg!(target_os = "ios")
            && !is_3d
            && sample_count == 1
            && !usage.intersects(
                wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::STORAGE_BINDING,
            ) {
            let live_sampled_bytes: u64 = self.textures.values().map(Self::tex_bytes).sum();
            let max_dim = Self::mobile_sampled_texture_max_dim(
                format,
                raw_w,
                raw_h,
                layers,
                live_sampled_bytes,
            );
            raw_upload.map(|bytes| {
                let (cw, ch, cmips, cbytes) = Self::cap_mobile_sampled_texture(
                    format, raw_w, raw_h, layers, mips, bytes, max_dim,
                );
                raw_w = cw;
                raw_h = ch;
                mips = cmips;
                cbytes
            })
        } else {
            None
        };
        let upload_bytes: Option<&[u8]> = capped_owned.as_deref().or(raw_upload);
        // Destroy any superseded texture sharing `tex_id` before allocating its replacement so
        // unified-memory GPUs do not hold both old and new surfaces simultaneously.
        let had_old_texture = if let Some(old) = self.textures.remove(&tex_id) {
            let old_bytes = Self::tex_bytes(&old);
            self.defer_or_destroy_texture(old.texture);
            self.invalidate_frame_texture_bindings(tex_id);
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
        let source_label = desc.label.as_deref().unwrap_or("kernel.tex");
        let expanded_label = (format != decode_format_code(desc.format_code))
            .then(|| format!("{source_label} [BC3 volume expanded to RGBA8: sliced format or extent unavailable]"));
        let mut texture_desc = wgpu::TextureDescriptor {
            label: Some(expanded_label.as_deref().unwrap_or(source_label)),
            size: wgpu::Extent3d {
                width: raw_w,
                height: raw_h,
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
        };
        // Native compressed textures can use logical extents such as 512px with 6px
        // blocks. Rounding the base extent changes normalized UVs and repeat seams.
        let exact_texture = if format.is_compressed()
            && (!raw_w.is_multiple_of(bw) || !raw_h.is_multiple_of(bh))
            && !is_3d
            && sample_count == 1
            && !usage.intersects(
                wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::STORAGE_BINDING,
            ) {
            texture_desc.mip_level_count = mips.min(raw_w.max(raw_h).ilog2() + 1);
            self.try_create_unaligned_compressed_texture(&texture_desc)
        } else {
            None
        };
        let texture = exact_texture.unwrap_or_else(|| {
            texture_desc.size.width = raw_w.div_ceil(bw) * bw;
            texture_desc.size.height = raw_h.div_ceil(bh) * bh;
            crate::executor::create_traceable_texture(&self.device, &texture_desc)
        });
        let width = texture.width();
        let height = texture.height();
        let mips = texture.mip_level_count();
        if let Some(bytes) = upload_bytes {
            self.write_texture_mips(&texture, decode_format_code(desc.format_code), bytes);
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
        let avg_linear_rgb = upload_bytes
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
        self.scene_accel.mark_textures_dirty();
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
        self.invalidate_frame_texture_bindings(tex_id);
        self.scene_accel.mark_textures_dirty();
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
            self.invalidate_frame_texture_bindings(tex_id);
            self.scene_accel.mark_textures_dirty();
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
        let texture = crate::executor::create_traceable_texture(
            &self.device,
            &wgpu::TextureDescriptor {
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
            },
        );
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
            self.invalidate_frame_texture_bindings(tex_id);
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
            #[cfg(not(target_arch = "wasm32"))]
            self.invalidate_surface_cache_for_texture(tex_id);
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
                self.retire_full_ui_output(tex_id);
            }
            self.invalidate_frame_texture_bindings(tex_id);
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

#[cfg(test)]
#[path = "executor_compressed_texture_tests.rs"]
mod compressed_texture_tests;
