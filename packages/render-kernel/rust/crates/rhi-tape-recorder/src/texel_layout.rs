//! Canonical tight subresource byte layout for `.rhitape` v7 texture snapshots.
//! Mirrors `packages/rhi-debug/src/texel-layout.ts` and `packages/rhi-debug/src/replay/session.ts:587-645`:
//! **Layer-major outer loop (`0..layers`), mip-minor inner loop (`0..mips`)**, zero row padding.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TextureBlockLayout {
    pub block_width: u32,
    pub block_height: u32,
    pub bytes_per_block: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SubresourceSlice {
    pub layer: u32,
    pub mip: u32,
    pub width: u32,
    pub height: u32,
    pub blocks_x: u32,
    pub blocks_y: u32,
    pub tight_bytes_per_row: u32,
    pub padded_bytes_per_row: u32,
    pub byte_offset: usize,
    pub byte_length: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TextureLayout {
    pub block_width: u32,
    pub block_height: u32,
    pub bytes_per_block: u32,
    pub layer_count: u32,
    pub mip_level_count: u32,
    pub slices: Vec<SubresourceSlice>,
    pub total_bytes: usize,
}

pub fn texture_block_layout(format: wgpu::TextureFormat) -> Option<TextureBlockLayout> {
    use wgpu::TextureFormat as F;
    let (bw, bh, bpb) = match format {
        F::R8Unorm | F::R8Snorm | F::R8Uint | F::R8Sint => (1, 1, 1),
        F::R16Uint | F::R16Sint | F::R16Float | F::R16Unorm | F::R16Snorm => (1, 1, 2),
        F::Rg8Unorm | F::Rg8Snorm | F::Rg8Uint | F::Rg8Sint => (1, 1, 2),
        F::R32Uint | F::R32Sint | F::R32Float => (1, 1, 4),
        F::Rg16Uint | F::Rg16Sint | F::Rg16Float | F::Rg16Unorm | F::Rg16Snorm => (1, 1, 4),
        F::Rgba8Unorm
        | F::Rgba8UnormSrgb
        | F::Rgba8Snorm
        | F::Rgba8Uint
        | F::Rgba8Sint
        | F::Bgra8Unorm
        | F::Bgra8UnormSrgb => (1, 1, 4),
        F::Rgb9e5Ufloat | F::Rgb10a2Uint | F::Rgb10a2Unorm | F::Rg11b10Ufloat => (1, 1, 4),
        F::Rg32Uint | F::Rg32Sint | F::Rg32Float => (1, 1, 8),
        F::Rgba16Uint | F::Rgba16Sint | F::Rgba16Float | F::Rgba16Unorm | F::Rgba16Snorm => {
            (1, 1, 8)
        }
        F::Rgba32Uint | F::Rgba32Sint | F::Rgba32Float => (1, 1, 16),
        // Only Depth32Float has a lossless ReplaySession bootstrap seed path.
        F::Depth32Float => (1, 1, 4),

        // BC compressed
        F::Bc1RgbaUnorm | F::Bc1RgbaUnormSrgb | F::Bc4RUnorm | F::Bc4RSnorm => (4, 4, 8),
        F::Bc2RgbaUnorm
        | F::Bc2RgbaUnormSrgb
        | F::Bc3RgbaUnorm
        | F::Bc3RgbaUnormSrgb
        | F::Bc5RgUnorm
        | F::Bc5RgSnorm
        | F::Bc6hRgbUfloat
        | F::Bc6hRgbFloat
        | F::Bc7RgbaUnorm
        | F::Bc7RgbaUnormSrgb => (4, 4, 16),

        // ETC2 / EAC
        F::Etc2Rgb8Unorm
        | F::Etc2Rgb8UnormSrgb
        | F::Etc2Rgb8A1Unorm
        | F::Etc2Rgb8A1UnormSrgb
        | F::EacR11Unorm
        | F::EacR11Snorm => (4, 4, 8),
        F::Etc2Rgba8Unorm | F::Etc2Rgba8UnormSrgb | F::EacRg11Unorm | F::EacRg11Snorm => (4, 4, 16),

        // ASTC
        F::Astc { block, channel } => {
            use wgpu::AstcChannel;
            if matches!(channel, AstcChannel::Hdr) {
                return None;
            }
            let (w, h) = match block {
                wgpu::AstcBlock::B4x4 => (4, 4),
                wgpu::AstcBlock::B5x4 => (5, 4),
                wgpu::AstcBlock::B5x5 => (5, 5),
                wgpu::AstcBlock::B6x5 => (6, 5),
                wgpu::AstcBlock::B6x6 => (6, 6),
                wgpu::AstcBlock::B8x5 => (8, 5),
                wgpu::AstcBlock::B8x6 => (8, 6),
                wgpu::AstcBlock::B8x8 => (8, 8),
                wgpu::AstcBlock::B10x5 => (10, 5),
                wgpu::AstcBlock::B10x6 => (10, 6),
                wgpu::AstcBlock::B10x8 => (10, 8),
                wgpu::AstcBlock::B10x10 => (10, 10),
                wgpu::AstcBlock::B12x10 => (12, 10),
                wgpu::AstcBlock::B12x12 => (12, 12),
            };
            (w, h, 16)
        }

        _ => return None,
    };
    Some(TextureBlockLayout {
        block_width: bw,
        block_height: bh,
        bytes_per_block: bpb,
    })
}

pub fn is_snapshottable_texture(
    format: wgpu::TextureFormat,
    width: u32,
    height: u32,
    depth_or_array_layers: u32,
    sample_count: u32,
) -> bool {
    if width == 0 || height == 0 || depth_or_array_layers == 0 || sample_count > 1 {
        return false;
    }
    if format.is_depth_stencil_format() && format != wgpu::TextureFormat::Depth32Float {
        return false;
    }
    texture_block_layout(format).is_some()
}

pub fn compute_texture_layout(
    format: wgpu::TextureFormat,
    width: u32,
    height: u32,
    layer_count: u32,
    mip_level_count: u32,
    dimension: wgpu::TextureDimension,
) -> Option<TextureLayout> {
    if width == 0 || height == 0 || layer_count == 0 {
        return None;
    }
    let block = texture_block_layout(format)?;
    let layers = layer_count.max(1);
    let mips = mip_level_count.max(1);
    let mut slices = Vec::new();
    let mut offset = 0usize;

    for layer in 0..layers {
        for mip in 0..mips {
            if dimension == wgpu::TextureDimension::D3 && layer >= (layers >> mip.min(31)).max(1) {
                break;
            }
            let mw = (width >> mip.min(31)).max(1);
            let mh = (height >> mip.min(31)).max(1);
            let blocks_x = mw.div_ceil(block.block_width);
            let blocks_y = mh.div_ceil(block.block_height);
            let tight_row = blocks_x * block.bytes_per_block;
            let padded_row = tight_row.div_ceil(256) * 256;
            let byte_length = (tight_row as usize) * (blocks_y as usize);
            slices.push(SubresourceSlice {
                layer,
                mip,
                width: mw,
                height: mh,
                blocks_x,
                blocks_y,
                tight_bytes_per_row: tight_row,
                padded_bytes_per_row: padded_row,
                byte_offset: offset,
                byte_length,
            });
            offset = offset.checked_add(byte_length)?;
        }
    }

    Some(TextureLayout {
        block_width: block.block_width,
        block_height: block.block_height,
        bytes_per_block: block.bytes_per_block,
        layer_count: layers,
        mip_level_count: mips,
        slices,
        total_bytes: offset,
    })
}

#[cfg(test)]
mod tests {
    use super::compute_texture_layout;

    #[test]
    fn shrinks_volume_depth_for_each_mip() {
        let volume = compute_texture_layout(
            wgpu::TextureFormat::R8Unorm,
            64,
            64,
            64,
            7,
            wgpu::TextureDimension::D3,
        )
        .unwrap();
        assert_eq!(volume.slices.len(), 127);
        assert_eq!(volume.total_bytes, 299593);
        for slice in volume.slices {
            assert!(slice.layer < (64 >> slice.mip));
        }
    }

    #[test]
    fn uses_layer_major_mip_minor_ordering() {
        let layout = compute_texture_layout(
            wgpu::TextureFormat::Rgba8Unorm,
            8,
            4,
            2,
            2,
            wgpu::TextureDimension::D2,
        )
        .expect("layout");
        assert_eq!(layout.slices.len(), 4);
        assert_eq!((layout.slices[0].layer, layout.slices[0].mip), (0, 0));
        assert_eq!((layout.slices[1].layer, layout.slices[1].mip), (0, 1));
        assert_eq!((layout.slices[2].layer, layout.slices[2].mip), (1, 0));
        assert_eq!((layout.slices[3].layer, layout.slices[3].mip), (1, 1));
        assert_eq!(layout.total_bytes, (8 * 4 * 4 + 4 * 2 * 4) * 2);
    }
}
