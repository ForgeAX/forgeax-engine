//! Native Zstd decompression (via vendored C `zstddeclib.c`) and full non-Basis
//! pre-compressed / uncompressed KTX2 unpacker (`BC1/BC2/BC3/BC4/BC5/BC7/ETC2/ASTC4x4/RGBA8/RG8`).

use crate::{NativeTranscodedKtx2, NativeTranscodedMip};

const KTX2_MAGIC: [u8; 12] = [
    0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a,
];

const ZSTD_CONTENTSIZE_UNKNOWN: u64 = u64::MAX;
const ZSTD_CONTENTSIZE_ERROR: u64 = u64::MAX - 1;
const MAX_ZSTD_OUTPUT_BYTES: usize = 256 * 1024 * 1024;

#[repr(C)]
struct ZstdInBuffer {
    src: *const u8,
    size: usize,
    pos: usize,
}

#[repr(C)]
struct ZstdOutBuffer {
    dst: *mut u8,
    size: usize,
    pos: usize,
}

extern "C" {
    fn ZSTD_getFrameContentSize(src: *const u8, src_size: usize) -> u64;
    fn ZSTD_decompress(dst: *mut u8, dst_capacity: usize, src: *const u8, src_size: usize) -> usize;
    fn ZSTD_isError(code: usize) -> u32;
    fn ZSTD_createDStream() -> *mut std::ffi::c_void;
    fn ZSTD_freeDStream(zds: *mut std::ffi::c_void) -> usize;
    fn ZSTD_initDStream(zds: *mut std::ffi::c_void) -> usize;
    fn ZSTD_decompressStream(
        zds: *mut std::ffi::c_void,
        output: *mut ZstdOutBuffer,
        input: *mut ZstdInBuffer,
    ) -> usize;
    fn ZSTD_DStreamOutSize() -> usize;
}

fn decompress_zstd_frame_into(bytes: &[u8], out: &mut [u8]) -> Result<usize, String> {
    let written =
        unsafe { ZSTD_decompress(out.as_mut_ptr(), out.len(), bytes.as_ptr(), bytes.len()) };
    if unsafe { ZSTD_isError(written) } != 0 {
        return Err(format!("zstd-decompress-failed: code={written}"));
    }
    Ok(written)
}

/// Decompresses a Zstandard frame using the native C `zstddeclib.c` implementation.
/// Thread-safe and stateless.
pub fn decompress_zstd(bytes: &[u8]) -> Result<Vec<u8>, String> {
    if bytes.is_empty() {
        return Ok(Vec::new());
    }
    let content_size = unsafe { ZSTD_getFrameContentSize(bytes.as_ptr(), bytes.len()) };
    if content_size == ZSTD_CONTENTSIZE_ERROR {
        return Err("zstd-decompress-failed: invalid zstd frame header".to_owned());
    }
    if content_size != ZSTD_CONTENTSIZE_UNKNOWN {
        let cap = usize::try_from(content_size)
            .map_err(|_| "zstd-decompress-failed: frame size overflow".to_owned())?;
        if cap > MAX_ZSTD_OUTPUT_BYTES {
            return Err(format!(
                "zstd-decompress-failed: frame size {cap} exceeds limit {MAX_ZSTD_OUTPUT_BYTES}"
            ));
        }
        let mut out = vec![0u8; cap];
        let written = decompress_zstd_frame_into(bytes, &mut out)?;
        out.truncate(written);
        return Ok(out);
    }

    // Streaming fallback for Zstd frames without a declared content size.
    let dstream = unsafe { ZSTD_createDStream() };
    if dstream.is_null() {
        return Err("zstd-decompress-failed: ZSTD_createDStream returned null".to_owned());
    }
    let init_rc = unsafe { ZSTD_initDStream(dstream) };
    if unsafe { ZSTD_isError(init_rc) } != 0 {
        unsafe { ZSTD_freeDStream(dstream) };
        return Err(format!("zstd-decompress-failed: init code={init_rc}"));
    }

    let chunk_size = unsafe { ZSTD_DStreamOutSize() }.max(16 * 1024);
    let mut chunk = vec![0u8; chunk_size];
    let mut out = Vec::new();
    let mut input = ZstdInBuffer {
        src: bytes.as_ptr(),
        size: bytes.len(),
        pos: 0,
    };

    loop {
        let mut output = ZstdOutBuffer {
            dst: chunk.as_mut_ptr(),
            size: chunk.len(),
            pos: 0,
        };
        let rc = unsafe { ZSTD_decompressStream(dstream, &mut output, &mut input) };
        if unsafe { ZSTD_isError(rc) } != 0 {
            unsafe { ZSTD_freeDStream(dstream) };
            return Err(format!("zstd-decompress-failed: stream code={rc}"));
        }
        if output.pos > 0 {
            if out.len().saturating_add(output.pos) > MAX_ZSTD_OUTPUT_BYTES {
                unsafe { ZSTD_freeDStream(dstream) };
                return Err("zstd-decompress-failed: streaming output exceeded limit".to_owned());
            }
            out.extend_from_slice(&chunk[..output.pos]);
        }
        if rc == 0 && input.pos >= input.size {
            break;
        }
        if output.pos == 0 && input.pos >= input.size {
            break;
        }
    }

    unsafe { ZSTD_freeDStream(dstream) };
    Ok(out)
}

#[derive(Clone, Copy)]
struct NativeVkFormatInfo {
    gpu_format: &'static str,
    is_srgb: bool,
    has_alpha: bool,
    block_dim: u32,
    bytes_per_unit: u32,
}

fn map_vk_format(vk_format: u32) -> Option<NativeVkFormatInfo> {
    Some(match vk_format {
        // Uncompressed
        16 => NativeVkFormatInfo { gpu_format: "rg8unorm", is_srgb: false, has_alpha: false, block_dim: 1, bytes_per_unit: 2 },
        37 => NativeVkFormatInfo { gpu_format: "rgba8unorm", is_srgb: false, has_alpha: true, block_dim: 1, bytes_per_unit: 4 },
        43 => NativeVkFormatInfo { gpu_format: "rgba8unorm-srgb", is_srgb: true, has_alpha: true, block_dim: 1, bytes_per_unit: 4 },
        // BC1 (RGB & RGBA 4x4, 8 bytes/block)
        131 | 133 => NativeVkFormatInfo { gpu_format: "bc1-rgba-unorm", is_srgb: false, has_alpha: vk_format == 133, block_dim: 4, bytes_per_unit: 8 },
        132 | 134 => NativeVkFormatInfo { gpu_format: "bc1-rgba-unorm-srgb", is_srgb: true, has_alpha: vk_format == 134, block_dim: 4, bytes_per_unit: 8 },
        // BC2 (4x4, 16 bytes/block)
        135 => NativeVkFormatInfo { gpu_format: "bc2-rgba-unorm", is_srgb: false, has_alpha: true, block_dim: 4, bytes_per_unit: 16 },
        136 => NativeVkFormatInfo { gpu_format: "bc2-rgba-unorm-srgb", is_srgb: true, has_alpha: true, block_dim: 4, bytes_per_unit: 16 },
        // BC3 (4x4, 16 bytes/block)
        137 => NativeVkFormatInfo { gpu_format: "bc3-rgba-unorm", is_srgb: false, has_alpha: true, block_dim: 4, bytes_per_unit: 16 },
        138 => NativeVkFormatInfo { gpu_format: "bc3-rgba-unorm-srgb", is_srgb: true, has_alpha: true, block_dim: 4, bytes_per_unit: 16 },
        // BC4 (4x4, 8 bytes/block)
        139 => NativeVkFormatInfo { gpu_format: "bc4-r-unorm", is_srgb: false, has_alpha: false, block_dim: 4, bytes_per_unit: 8 },
        // BC5 (4x4, 16 bytes/block)
        141 => NativeVkFormatInfo { gpu_format: "bc5-rg-unorm", is_srgb: false, has_alpha: false, block_dim: 4, bytes_per_unit: 16 },
        // BC7 (4x4, 16 bytes/block)
        145 => NativeVkFormatInfo { gpu_format: "bc7-rgba-unorm", is_srgb: false, has_alpha: true, block_dim: 4, bytes_per_unit: 16 },
        146 => NativeVkFormatInfo { gpu_format: "bc7-rgba-unorm-srgb", is_srgb: true, has_alpha: true, block_dim: 4, bytes_per_unit: 16 },
        // ETC2 RGB8 (4x4, 8 bytes/block) & RGBA8 (4x4, 16 bytes/block)
        147 => NativeVkFormatInfo { gpu_format: "etc2-rgb8unorm", is_srgb: false, has_alpha: false, block_dim: 4, bytes_per_unit: 8 },
        148 => NativeVkFormatInfo { gpu_format: "etc2-rgb8unorm-srgb", is_srgb: true, has_alpha: false, block_dim: 4, bytes_per_unit: 8 },
        151 => NativeVkFormatInfo { gpu_format: "etc2-rgba8unorm", is_srgb: false, has_alpha: true, block_dim: 4, bytes_per_unit: 16 },
        152 => NativeVkFormatInfo { gpu_format: "etc2-rgba8unorm-srgb", is_srgb: true, has_alpha: true, block_dim: 4, bytes_per_unit: 16 },
        // ASTC 4x4 (16 bytes/block)
        157 => NativeVkFormatInfo { gpu_format: "astc-4x4-unorm", is_srgb: false, has_alpha: true, block_dim: 4, bytes_per_unit: 16 },
        158 => NativeVkFormatInfo { gpu_format: "astc-4x4-unorm-srgb", is_srgb: true, has_alpha: true, block_dim: 4, bytes_per_unit: 16 },
        // ASTC 6x6 (16 bytes/block)
        165 => NativeVkFormatInfo { gpu_format: "astc-6x6-unorm", is_srgb: false, has_alpha: true, block_dim: 6, bytes_per_unit: 16 },
        166 => NativeVkFormatInfo { gpu_format: "astc-6x6-unorm-srgb", is_srgb: true, has_alpha: true, block_dim: 6, bytes_per_unit: 16 },
        _ => return None,
    })
}

fn read_u32_le(bytes: &[u8], off: usize) -> u32 {
    u32::from_le_bytes([bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]])
}

fn read_u64_le(bytes: &[u8], off: usize) -> u64 {
    u64::from_le_bytes([
        bytes[off],
        bytes[off + 1],
        bytes[off + 2],
        bytes[off + 3],
        bytes[off + 4],
        bytes[off + 5],
        bytes[off + 6],
        bytes[off + 7],
    ])
}

fn expected_level_bytes(info: NativeVkFormatInfo, width: u32, height: u32) -> usize {
    if info.block_dim == 1 {
        (width as usize) * (height as usize) * (info.bytes_per_unit as usize)
    } else {
        let bx = (width as usize).div_ceil(info.block_dim as usize);
        let by = (height as usize).div_ceil(info.block_dim as usize);
        bx * by * (info.bytes_per_unit as usize)
    }
}

/// Unpacks a non-Basis pre-compressed or uncompressed KTX2 container (including Zstandard
/// supercompression scheme 2) entirely in native Rust/C with zero JS/WASM decompression.
pub fn unpack_native_ktx2(bytes: &[u8]) -> Result<NativeTranscodedKtx2, String> {
    unpack_native_ktx2_impl(bytes, crate::default_mobile_ktx2_max_dim(), |_| Ok(Vec::new()))
}

/// Unpacks a non-Basis KTX2 container while skipping leading mip levels exceeding `max_dim`.
pub fn unpack_native_ktx2_capped(
    bytes: &[u8],
    max_dim: u32,
) -> Result<NativeTranscodedKtx2, String> {
    unpack_native_ktx2_impl(bytes, max_dim, |_| Ok(Vec::new()))
}

/// Unpacks native KTX2 into a caller-framed buffer. The callback sees validated metadata before
/// data is allocated. Mip offsets remain relative to the start of the payload after the prefix.
pub fn unpack_native_ktx2_with_prefix(
    bytes: &[u8],
    prefix: impl FnOnce(&NativeTranscodedKtx2) -> Result<Vec<u8>, String>,
) -> Result<Vec<u8>, String> {
    unpack_native_ktx2_impl(bytes, crate::default_mobile_ktx2_max_dim(), prefix)
        .map(|output| output.data)
}

fn unpack_native_ktx2_impl(
    bytes: &[u8],
    max_dim: u32,
    prefix: impl FnOnce(&NativeTranscodedKtx2) -> Result<Vec<u8>, String>,
) -> Result<NativeTranscodedKtx2, String> {
    if bytes.len() < 80 || bytes[..12] != KTX2_MAGIC {
        return Err("native-ktx2-unpack-failed: invalid KTX2 magic or truncated header".to_owned());
    }
    let vk_format = read_u32_le(bytes, 12);
    let info = map_vk_format(vk_format)
        .ok_or_else(|| format!("native-ktx2-unsupported-vkformat: {vk_format}"))?;

    let width = read_u32_le(bytes, 20);
    let height = read_u32_le(bytes, 24);
    let pixel_depth = read_u32_le(bytes, 28);
    let layer_count = read_u32_le(bytes, 32);
    let face_count = read_u32_le(bytes, 36);
    let raw_level_count = read_u32_le(bytes, 40);
    let scheme = read_u32_le(bytes, 44);

    if width == 0 || height == 0 || pixel_depth != 0 || layer_count > 1 || face_count != 1 {
        return Err("native-ktx2-unpack-failed: unsupported 3D/array/cubemap shape".to_owned());
    }
    if scheme != 0 && scheme != 2 {
        return Err(format!(
            "native-ktx2-unpack-failed: unsupported supercompressionScheme={scheme}"
        ));
    }

    let level_count = raw_level_count.max(1);
    let level_table_end = 80usize
        .checked_add((level_count as usize) * 24)
        .ok_or_else(|| "native-ktx2-unpack-failed: level table overflow".to_owned())?;
    if level_table_end > bytes.len() {
        return Err("native-ktx2-unpack-failed: truncated level index".to_owned());
    }

    // Skip oversized leading mip levels BEFORE Zstd decompression on constrained mobile hosts.
    let mut start_level = 0u32;
    if max_dim > 0 && level_count > 1 {
        while start_level + 1 < level_count {
            let w = (width >> start_level).max(1);
            let h = (height >> start_level).max(1);
            if w <= max_dim && h <= max_dim {
                break;
            }
            start_level += 1;
        }
    }

    let out_level_count = (level_count - start_level) as usize;
    let out_width = (width >> start_level).max(1);
    let out_height = (height >> start_level).max(1);
    let mut levels = Vec::with_capacity(out_level_count);
    let mut sources = Vec::with_capacity(out_level_count);
    let mut payload_len = 0usize;

    for level in start_level..level_count {
        let entry_off = 80 + (level as usize) * 24;
        let byte_offset = usize::try_from(read_u64_le(bytes, entry_off))
            .map_err(|_| "native-ktx2-unpack-failed: offset overflow".to_owned())?;
        let byte_length = usize::try_from(read_u64_le(bytes, entry_off + 8))
            .map_err(|_| "native-ktx2-unpack-failed: length overflow".to_owned())?;
        let uncompressed_length = usize::try_from(read_u64_le(bytes, entry_off + 16))
            .map_err(|_| "native-ktx2-unpack-failed: uncompressed length overflow".to_owned())?;

        let end = byte_offset
            .checked_add(byte_length)
            .ok_or_else(|| "native-ktx2-unpack-failed: level bounds overflow".to_owned())?;
        if end > bytes.len() {
            return Err(format!("native-ktx2-unpack-failed: level {level} OOB"));
        }

        let w = (width >> level).max(1);
        let h = (height >> level).max(1);
        let expected = expected_level_bytes(info, w, h);
        let level_slice = &bytes[byte_offset..end];

        let direct_zstd = if scheme == 2 {
            if uncompressed_length != expected {
                return Err(format!(
                    "native-ktx2-unpack-failed: level {level} uncompressedByteLength={uncompressed_length} != expected {expected}"
                ));
            }
            let frame_size =
                unsafe { ZSTD_getFrameContentSize(level_slice.as_ptr(), level_slice.len()) };
            expected <= MAX_ZSTD_OUTPUT_BYTES && frame_size == expected as u64
        } else {
            if level_slice.len() != expected {
                return Err(format!(
                    "native-ktx2-unpack-failed: level {level} decoded={} != expected {expected}",
                    level_slice.len()
                ));
            }
            false
        };

        let out_offset = u32::try_from(payload_len)
            .map_err(|_| "native-ktx2-unpack-failed: output buffer exceeds u32".to_owned())?;
        let out_len = u32::try_from(expected)
            .map_err(|_| "native-ktx2-unpack-failed: level size exceeds u32".to_owned())?;
        payload_len = payload_len
            .checked_add(expected)
            .ok_or_else(|| "native-ktx2-unpack-failed: output length overflow".to_owned())?;
        sources.push((level_slice, direct_zstd));
        levels.push(NativeTranscodedMip {
            level: level - start_level,
            width: w,
            height: h,
            byte_offset: out_offset,
            byte_length: out_len,
        });
    }

    let mut output = NativeTranscodedKtx2 {
        format: info.gpu_format.to_owned(),
        width: out_width,
        height: out_height,
        is_srgb: info.is_srgb,
        has_alpha: info.has_alpha,
        levels,
        data: Vec::new(),
    };
    let mut data = prefix(&output)?;
    data.len()
        .checked_add(payload_len)
        .ok_or_else(|| "native-ktx2-unpack-failed: framed output length overflow".to_owned())?;
    // An unknown Zstd size keeps the existing bounded streaming path. Do not reserve its
    // advertised KTX2 size until decoding confirms it.
    if scheme == 0 || sources.iter().all(|(_, direct)| *direct) {
        data.try_reserve_exact(payload_len)
            .map_err(|e| format!("native-ktx2-unpack-failed: output allocation failed: {e}"))?;
    }
    for (mip, (source, direct_zstd)) in output.levels.iter().zip(sources) {
        if scheme == 0 {
            data.extend_from_slice(source);
            continue;
        }
        let expected = mip.byte_length as usize;
        let written = if direct_zstd {
            let start = data.len();
            data.resize(start + expected, 0);
            decompress_zstd_frame_into(source, &mut data[start..])?
        } else {
            let decoded = decompress_zstd(source)?;
            if decoded.len() == expected {
                data.extend_from_slice(&decoded);
            }
            decoded.len()
        };
        if written != expected {
            return Err(format!(
                "native-ktx2-unpack-failed: level {} decoded={written} != expected {expected}",
                mip.level
            ));
        }
    }
    output.data = data;
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn build_uncompressed_ktx2(vk_format: u32, width: u32, height: u32, levels: &[Vec<u8>]) -> Vec<u8> {
        let level_count = levels.len() as u32;
        let data_offset = 80 + levels.len() * 24;
        let total_payload: usize = levels.iter().map(|l| l.len()).sum();
        let mut out = vec![0u8; data_offset + total_payload];
        out[..12].copy_from_slice(&KTX2_MAGIC);
        out[12..16].copy_from_slice(&vk_format.to_le_bytes());
        out[16..20].copy_from_slice(&1u32.to_le_bytes());
        out[20..24].copy_from_slice(&width.to_le_bytes());
        out[24..28].copy_from_slice(&height.to_le_bytes());
        out[36..40].copy_from_slice(&1u32.to_le_bytes()); // faceCount
        out[40..44].copy_from_slice(&level_count.to_le_bytes());
        let mut cursor = data_offset;
        for (i, lvl) in levels.iter().enumerate() {
            let entry = 80 + i * 24;
            out[entry..entry + 8].copy_from_slice(&(cursor as u64).to_le_bytes());
            out[entry + 8..entry + 16].copy_from_slice(&(lvl.len() as u64).to_le_bytes());
            out[entry + 16..entry + 24].copy_from_slice(&(lvl.len() as u64).to_le_bytes());
            out[cursor..cursor + lvl.len()].copy_from_slice(lvl);
            cursor += lvl.len();
        }
        out
    }

    #[test]
    fn unpack_native_ktx2_supports_astc_6x6_unorm_and_srgb_with_non_multiple_of_6_mips() {
        // 16x16 -> ceil(16/6)=3 => 3*3*16=144 bytes; 8x8 -> 2*2*16=64; 4x4 -> 1*1*16=16.
        let lvl0 = vec![0x61u8; 3 * 3 * 16];
        let lvl1 = vec![0x62u8; 2 * 2 * 16];
        let lvl2 = vec![0x63u8; 16];
        for (vk_format, expected_fmt, expected_srgb) in [
            (165u32, "astc-6x6-unorm", false),
            (166u32, "astc-6x6-unorm-srgb", true),
        ] {
            let bytes = build_uncompressed_ktx2(vk_format, 16, 16, &[lvl0.clone(), lvl1.clone(), lvl2.clone()]);
            let unpacked = unpack_native_ktx2(&bytes).expect("astc 6x6 ktx2 should unpack");
            assert_eq!(unpacked.format, expected_fmt);
            assert_eq!(unpacked.is_srgb, expected_srgb);
            assert!(unpacked.has_alpha);
            assert_eq!(unpacked.width, 16);
            assert_eq!(unpacked.height, 16);
            assert_eq!(unpacked.levels.len(), 3);
            assert_eq!(unpacked.levels[0].byte_length, 144);
            assert_eq!(unpacked.levels[1].byte_length, 64);
            assert_eq!(unpacked.levels[2].byte_length, 16);
            assert_eq!(unpacked.data.len(), 144 + 64 + 16);
            assert_eq!(&unpacked.data[..144], &lvl0[..]);
            assert_eq!(&unpacked.data[144..208], &lvl1[..]);
            assert_eq!(&unpacked.data[208..224], &lvl2[..]);
        }
    }
}
