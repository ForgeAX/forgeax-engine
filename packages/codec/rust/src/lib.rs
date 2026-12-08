//! Zero-WASM native Basis Universal KTX2 transcoder for `@forgeax/engine-codec`.
//!
//! Thread-safe: `basisu_transcoder_init()` runs once via `std::sync::Once`, and every
//! `transcode_ktx2()` call instantiates a stack-local `basist::ktx2_transcoder`, enabling
//! full multi-core parallel transcoding on OS worker threads without WebWorkers or WASM.

use std::sync::Once;

#[repr(C)]
#[derive(Debug, Clone, Copy)]
struct ForgeaxKtx2MipInfo {
    level: u32,
    width: u32,
    height: u32,
    byte_offset: u32,
    byte_length: u32,
}

#[repr(C)]
struct ForgeaxKtx2Result {
    ok: i32,
    width: u32,
    height: u32,
    level_count: u32,
    is_srgb: u32,
    has_alpha: u32,
    data: *mut u8,
    data_len: usize,
    mips: *mut ForgeaxKtx2MipInfo,
}

extern "C" {
    fn forgeax_basis_init();
    fn forgeax_basis_transcode_ktx2(
        input_bytes: *const u8,
        input_len: usize,
        target_tf_enum: u32,
        out_res: *mut ForgeaxKtx2Result,
    ) -> i32;
    fn forgeax_basis_free_result(res: *mut ForgeaxKtx2Result);
}

static BASIS_INIT: Once = Once::new();

/// Ensures Basis Universal global lookup tables are initialized exactly once.
pub fn init_basis() {
    BASIS_INIT.call_once(|| unsafe {
        forgeax_basis_init();
    });
}

#[derive(Debug, Clone)]
pub struct NativeTranscodedMip {
    pub level: u32,
    pub width: u32,
    pub height: u32,
    pub byte_offset: u32,
    pub byte_length: u32,
}

#[derive(Debug, Clone)]
pub struct NativeTranscodedKtx2 {
    pub format: String,
    pub width: u32,
    pub height: u32,
    pub is_srgb: bool,
    pub has_alpha: bool,
    pub levels: Vec<NativeTranscodedMip>,
    pub data: Vec<u8>,
}

/// Maps WebGPU `GPUTextureFormat` strings to `basist::transcoder_texture_format` enum values.
/// Matches `TRANSCODE_TARGETS` in `packages/codec/src/transcode.ts`.
fn map_gpu_format_to_basis(target_format: &str) -> Result<(u32, Option<u8>), String> {
    match target_format {
        "bc7-rgba-unorm" | "bc7-rgba-unorm-srgb" => Ok((6, None)), // cTFBC7_RGBA
        "bc5-rg-unorm" => Ok((5, None)),                           // cTFBC5_RG
        "bc4-r-unorm" => Ok((4, None)),                            // cTFBC4_R
        "bc6h-rgb-ufloat" => Ok((22, None)),                       // cTFBC6H
        "etc2-rgba8unorm" | "etc2-rgba8unorm-srgb" => Ok((1, None)), // cTFETC2_RGBA
        "eac-r11unorm" => Ok((20, None)),                          // cTFETC2_EAC_R11
        "eac-rg11unorm" => Ok((21, None)),                         // cTFETC2_EAC_RG11
        "astc-4x4-unorm" | "astc-4x4-unorm-srgb" => Ok((10, None)), // cTFASTC_LDR_4x4_RGBA
        "rgba16float" => Ok((25, None)),                           // cTFRGBA_HALF
        "rgba8unorm" | "rgba8unorm-srgb" => Ok((13, None)),        // cTFRGBA32
        "rg8unorm" => Ok((13, Some(2))),                           // cTFRGBA32 compacted to RG
        "r8unorm" => Ok((13, Some(1))),                            // cTFRGBA32 compacted to R
        other => Err(format!("unsupported-ktx2-target-format: {other}")),
    }
}

/// Compacts RGBA32 mip chain into 1-channel (`r8unorm`) or 2-channel (`rg8unorm`) data.
fn compact_channels(
    src: &[u8],
    mips: &[NativeTranscodedMip],
    channels: u8,
) -> (Vec<u8>, Vec<NativeTranscodedMip>) {
    let ch = channels as usize;
    let total_pixels = src.len() / 4;
    let mut dst = Vec::with_capacity(total_pixels * ch);
    let mut out_mips = Vec::with_capacity(mips.len());
    let mut offset = 0usize;
    for m in mips {
        let slice = &src[m.byte_offset as usize..(m.byte_offset as usize + m.byte_length as usize)];
        let start = offset;
        for px in slice.chunks_exact(4) {
            dst.push(px[0]);
            if ch == 2 {
                dst.push(px[1]);
            }
        }
        let len = dst.len() - start;
        out_mips.push(NativeTranscodedMip {
            level: m.level,
            width: m.width,
            height: m.height,
            byte_offset: start as u32,
            byte_length: len as u32,
        });
        offset = dst.len();
    }
    (dst, out_mips)
}

/// Transcodes all mip levels of a Basis Universal KTX2 container into `target_format`.
/// Fully thread-safe and suitable for concurrent execution across OS worker threads.
pub fn transcode_ktx2(bytes: &[u8], target_format: &str) -> Result<NativeTranscodedKtx2, String> {
    init_basis();
    let (tf_enum, compact) = map_gpu_format_to_basis(target_format)?;
    let mut raw = ForgeaxKtx2Result {
        ok: 0,
        width: 0,
        height: 0,
        level_count: 0,
        is_srgb: 0,
        has_alpha: 0,
        data: std::ptr::null_mut(),
        data_len: 0,
        mips: std::ptr::null_mut(),
    };
    let rc = unsafe { forgeax_basis_transcode_ktx2(bytes.as_ptr(), bytes.len(), tf_enum, &mut raw) };
    if rc != 0 || raw.ok == 0 || raw.data.is_null() || raw.mips.is_null() {
        unsafe { forgeax_basis_free_result(&mut raw) };
        return Err(format!(
            "basis-ktx2-transcode-failed: rc={rc} target={target_format}"
        ));
    }

    let data_slice = unsafe { std::slice::from_raw_parts(raw.data, raw.data_len) };
    let mip_slice = unsafe { std::slice::from_raw_parts(raw.mips, raw.level_count as usize) };

    let mut levels: Vec<NativeTranscodedMip> = mip_slice
        .iter()
        .map(|m| NativeTranscodedMip {
            level: m.level,
            width: m.width,
            height: m.height,
            byte_offset: m.byte_offset,
            byte_length: m.byte_length,
        })
        .collect();
    let data = if let Some(ch) = compact {
        let (compacted, compacted_mips) = compact_channels(data_slice, &levels, ch);
        levels = compacted_mips;
        compacted
    } else {
        data_slice.to_vec()
    };

    let width = raw.width;
    let height = raw.height;
    let is_srgb = raw.is_srgb != 0;
    let has_alpha = raw.has_alpha != 0;
    unsafe { forgeax_basis_free_result(&mut raw) };

    Ok(NativeTranscodedKtx2 {
        format: target_format.to_owned(),
        width,
        height,
        is_srgb,
        has_alpha,
        levels,
        data,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_empty_or_invalid_ktx2() {
        let err = transcode_ktx2(b"not-a-ktx2", "bc7-rgba-unorm").unwrap_err();
        assert!(err.contains("basis-ktx2-transcode-failed"));
    }

    #[test]
    fn rejects_unknown_target_format() {
        let err = transcode_ktx2(b"abc", "bogus-format").unwrap_err();
        assert!(err.contains("unsupported-ktx2-target-format"));
    }
}
