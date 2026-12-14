//! Zero-WASM native Basis Universal KTX2 transcoder for `@forgeax/engine-codec`.
//!
//! Thread-safe: `basisu_transcoder_init()` runs once via `std::sync::Once`, and every
//! `transcode_ktx2()` call instantiates a stack-local `basist::ktx2_transcoder`, enabling
//! full multi-core parallel transcoding on OS worker threads without WebWorkers or WASM.

use std::sync::Once;

pub mod draco;
pub mod meshopt;
#[cfg(feature = "video")]
pub mod video;
pub mod zstd_ktx2;

pub use draco::{
    decode_draco_geometry, NativeDecodedDraco, NativeDracoAttribute, NativeDracoIndexMeta,
};
pub use meshopt::decode_meshopt_buffer;
pub use zstd_ktx2::{decompress_zstd, unpack_native_ktx2, unpack_native_ktx2_capped};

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
        max_dim: u32,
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
        "etc2-rgb8unorm" | "etc2-rgb8unorm-srgb" => Ok((0, None)), // cTFETC1_RGB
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

/// Default leading-mip dimension cap for KTX2 decode on constrained mobile hosts.
/// Matches `kernel-wgpu` and `KTX2Loader` 512px iOS cap so 2K/4K mip levels are never
/// Zstd-decompressed or Basis-transcoded on CPU only to be discarded immediately downstream.
pub(crate) const fn default_mobile_ktx2_max_dim() -> u32 {
    #[cfg(target_os = "ios")]
    {
        512
    }
    #[cfg(not(target_os = "ios"))]
    {
        0
    }
}

/// Transcodes mip levels of a Basis Universal KTX2 container into `target_format`,
/// skipping leading mip levels larger than the platform's mobile cap (uncapped on desktop).
/// Fully thread-safe and suitable for concurrent execution across OS worker threads.
pub fn transcode_ktx2(bytes: &[u8], target_format: &str) -> Result<NativeTranscodedKtx2, String> {
    transcode_ktx2_capped(bytes, target_format, default_mobile_ktx2_max_dim())
}

/// Transcodes mip levels of a Basis Universal KTX2 container into `target_format`,
/// skipping leading mip levels with `width > max_dim || height > max_dim` when `max_dim > 0`.
pub fn transcode_ktx2_capped(
    bytes: &[u8],
    target_format: &str,
    max_dim: u32,
) -> Result<NativeTranscodedKtx2, String> {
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
    let rc = unsafe {
        forgeax_basis_transcode_ktx2(bytes.as_ptr(), bytes.len(), tf_enum, max_dim, &mut raw)
    };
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

    #[test]
    fn zstd_and_native_ktx2_unpack_roundtrip() {
        // Minimal valid uncompressed BC7 sRGB 4x4 KTX2 (16 bytes payload)
        let mut buf = vec![0u8; 80 + 24 + 16];
        buf[..12].copy_from_slice(&[
            0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a,
        ]);
        buf[12..16].copy_from_slice(&146u32.to_le_bytes()); // VK_FORMAT_BC7_SRGB_BLOCK
        buf[16..20].copy_from_slice(&1u32.to_le_bytes());
        buf[20..24].copy_from_slice(&4u32.to_le_bytes());
        buf[24..28].copy_from_slice(&4u32.to_le_bytes());
        buf[36..40].copy_from_slice(&1u32.to_le_bytes());
        buf[40..44].copy_from_slice(&1u32.to_le_bytes());
        buf[80..88].copy_from_slice(&104u64.to_le_bytes());
        buf[88..96].copy_from_slice(&16u64.to_le_bytes());
        buf[96..104].copy_from_slice(&16u64.to_le_bytes());
        buf[104..120].fill(0x5a);

        let unpacked = unpack_native_ktx2(&buf).unwrap();
        assert_eq!(unpacked.format, "bc7-rgba-unorm-srgb");
        assert_eq!(unpacked.width, 4);
        assert_eq!(unpacked.height, 4);
        assert!(unpacked.is_srgb);
        assert_eq!(unpacked.levels.len(), 1);
        assert_eq!(unpacked.data, vec![0x5a; 16]);

        // Valid Zstd frame encoding "hello forgeax" (created via standard Zstd frame)
        let zstd_hello: [u8; 22] = [
            0x28, 0xb5, 0x2f, 0xfd, 0x20, 0x0d, 0x69, 0x00, 0x00, 0x68, 0x65, 0x6c, 0x6c, 0x6f,
            0x20, 0x66, 0x6f, 0x72, 0x67, 0x65, 0x61, 0x78,
        ];
        let dec = decompress_zstd(&zstd_hello).unwrap();
        assert_eq!(dec, b"hello forgeax");
    }

    #[test]
    fn unpack_native_ktx2_capped_skips_oversized_leading_mips_before_decompress() {
        // 3-mip 16x16 -> 8x8 -> 4x4 ASTC 4x4 (vkFormat 157 = ASTC_4x4_UNORM_BLOCK) Zstd KTX2.
        // Level 0 (16x16) intentionally carries invalid Zstd bytes to prove it is never touched
        // when max_dim = 8 skips directly to level 1 (8x8 = 4 blocks = 64B) and level 2 (4x4 = 16B).
        let level0_corrupt = [0xffu8; 8];
        // Zstd frame for 64 bytes of 0x5a and 16 bytes of 0x5a:
        // Use uncompressed scheme=0 so byte lengths are exact block sizes, while also checking
        // level 0 byte_length=0 (would fail length check if not skipped!).
        let level1_bytes = vec![0x33u8; 64]; // 8x8 ASTC 4x4 = 2x2 blocks * 16B
        let level2_bytes = vec![0x77u8; 16]; // 4x4 ASTC 4x4 = 1x1 block * 16B
        let mut buf = vec![0u8; 80 + 3 * 24];
        buf[..12].copy_from_slice(b"\xabKTX 20\xbb\r\n\x1a\n");
        for (offset, value) in [
            (12, 157u32), // VK_FORMAT_ASTC_4x4_UNORM_BLOCK
            (16, 1),
            (20, 16), // width
            (24, 16), // height
            (36, 1),  // faceCount
            (40, 3),  // levelCount
            (44, 0),  // supercompressionScheme = none
        ] {
            buf[offset..offset + 4].copy_from_slice(&value.to_le_bytes());
        }
        let entries: [(&[u8], u64); 3] = [
            (&level0_corrupt, 256),
            (&level1_bytes, 64),
            (&level2_bytes, 16),
        ];
        for (level, (slice, uncomp_len)) in entries.into_iter().enumerate() {
            let entry = 80 + level * 24;
            let offset = buf.len() as u64;
            buf[entry..entry + 8].copy_from_slice(&offset.to_le_bytes());
            buf[entry + 8..entry + 16].copy_from_slice(&(slice.len() as u64).to_le_bytes());
            buf[entry + 16..entry + 24].copy_from_slice(&uncomp_len.to_le_bytes());
            buf.extend_from_slice(slice);
        }

        // Uncapped fails on level 0 because level 0 payload is intentionally malformed.
        assert!(unpack_native_ktx2_capped(&buf, 0).is_err());

        // Capped at max_dim = 8 skips level 0 cleanly and re-indexes levels 1..2 as 0..1.
        let capped = unpack_native_ktx2_capped(&buf, 8).unwrap();
        assert_eq!(capped.format, "astc-4x4-unorm");
        assert_eq!(capped.width, 8);
        assert_eq!(capped.height, 8);
        assert_eq!(capped.levels.len(), 2);
        assert_eq!(capped.levels[0].level, 0);
        assert_eq!((capped.levels[0].width, capped.levels[0].height), (8, 8));
        assert_eq!(capped.levels[0].byte_offset, 0);
        assert_eq!(capped.levels[0].byte_length, 64);
        assert_eq!(capped.levels[1].level, 1);
        assert_eq!((capped.levels[1].width, capped.levels[1].height), (4, 4));
        assert_eq!(capped.levels[1].byte_offset, 64);
        assert_eq!(capped.levels[1].byte_length, 16);
        assert_eq!(&capped.data[0..64], &level1_bytes[..]);
        assert_eq!(&capped.data[64..80], &level2_bytes[..]);
    }

    #[test]
    fn frames_native_ktx2_with_payload_relative_mips_and_can_retry_after_decode_error() {
        // Both frames decode to sixteen 0x5a bytes. Only the first advertises its output length.
        let known = [
            0x28, 0xb5, 0x2f, 0xfd, 0x20, 0x10, 0x45, 0, 0, 0x10, 0x5a, 0x5a, 1, 0, 0x32, 0xc0, 2,
        ];
        let unknown = [
            0x28, 0xb5, 0x2f, 0xfd, 0, 0x58, 0x45, 0, 0, 0x10, 0x5a, 0x5a, 1, 0, 0x32, 0xc0, 2,
        ];
        let mut buf = vec![0u8; 80 + 2 * 24];
        buf[..12].copy_from_slice(b"\xabKTX 20\xbb\r\n\x1a\n");
        for (offset, value) in [
            (12, 146u32),
            (16, 1),
            (20, 4),
            (24, 4),
            (36, 1),
            (40, 2),
            (44, 2),
        ] {
            buf[offset..offset + 4].copy_from_slice(&value.to_le_bytes());
        }
        for (level, frame) in [known, unknown].into_iter().enumerate() {
            let entry = 80 + level * 24;
            let offset = buf.len() as u64;
            buf[entry..entry + 8].copy_from_slice(&offset.to_le_bytes());
            buf[entry + 8..entry + 16].copy_from_slice(&(frame.len() as u64).to_le_bytes());
            buf[entry + 16..entry + 24].copy_from_slice(&16u64.to_le_bytes());
            buf.extend_from_slice(&frame);
        }
        let frame = |input: &[u8]| {
            zstd_ktx2::unpack_native_ktx2_with_prefix(input, |metadata| {
                assert_eq!(metadata.levels[0].byte_offset, 0);
                assert_eq!(metadata.levels[1].byte_offset, 16);
                assert!(metadata.data.is_empty());
                Ok(b"prefix".to_vec())
            })
        };
        let mut bad = buf.clone();
        bad[88..96].copy_from_slice(&((known.len() - 1) as u64).to_le_bytes());
        assert!(frame(&bad).unwrap_err().contains("zstd-decompress-failed"));
        let actual = frame(&buf).unwrap();
        assert_eq!(&actual[..6], b"prefix");
        assert_eq!(&actual[6..], &[0x5a; 32]);
        assert_eq!(unpack_native_ktx2(&buf).unwrap().data, &actual[6..]);
    }

    #[test]
    fn meshopt_and_draco_reject_invalid_inputs_cleanly() {
        let m_err = decode_meshopt_buffer(4, 12, b"bad", "ATTRIBUTES", "NONE").unwrap_err();
        assert!(m_err.contains("meshopt-decode-failed"));
        let d_err = decode_draco_geometry(b"not-draco", "{}").unwrap_err();
        assert!(d_err.contains("draco-decode-failed"));
    }
}
