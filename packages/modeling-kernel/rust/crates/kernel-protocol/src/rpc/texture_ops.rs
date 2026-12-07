//! Zero-copy C-ABI WASM exports for texture mip-chain generation, float32/r16/normal packing,
//! procedural studio environment synthesis, supersampled coverage rasterization, and box blur.
//!
//! Status convention:
//! - `0`: succeeded (`rt.last_blob` holds the compact little-endian output bytes)
//! - `< 0`: kernel/validation error (`rt.last_error_*` holds `KernelError`)

use crate::wire::BinReader as WireReader;
use crate::ProtocolRuntime;
use forgeax_modeling_kernel::error::{KernelError, KernelErrorCode};
use forgeax_modeling_kernel::surface::mip::{
    mip_chain, normal_from_height_central, pack_float32_texture, r16_pack_mips,
    studio_environment_f16, MipChainOutput,
};
use forgeax_modeling_kernel::surface::raster::{box_blur, coverage};

const TEX_PACK_FLAG_SRGB: u32 = 1 << 0;
const TEX_PACK_FLAG_WANT_MIPS: u32 = 1 << 1;
const TEX_PACK_CONTENT_SHIFT: u32 = 2;
const TEX_MIP_FLAG_SRGB: u32 = 1 << 0;

fn decode_f32_le(bytes: &[u8], field: &'static str) -> Result<Vec<f32>, KernelError> {
    if bytes.len() % 4 != 0 {
        return Err(KernelError::invalid_value(
            field,
            "byte length must be a multiple of 4 for f32 input",
        ));
    }
    let mut out = Vec::with_capacity(bytes.len() / 4);
    for chunk in bytes.chunks_exact(4) {
        out.push(f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]));
    }
    Ok(out)
}

fn decode_f64_le(bytes: &[u8], field: &'static str) -> Result<Vec<f64>, KernelError> {
    if bytes.len() % 8 != 0 {
        return Err(KernelError::invalid_value(
            field,
            "byte length must be a multiple of 8 for f64 input",
        ));
    }
    let mut out = Vec::with_capacity(bytes.len() / 8);
    for chunk in bytes.chunks_exact(8) {
        out.push(f64::from_le_bytes([
            chunk[0], chunk[1], chunk[2], chunk[3], chunk[4], chunk[5], chunk[6], chunk[7],
        ]));
    }
    Ok(out)
}

fn encode_f32_le(values: &[f32]) -> Vec<u8> {
    let mut out = Vec::with_capacity(values.len() * 4);
    for &v in values {
        out.extend_from_slice(&v.to_le_bytes());
    }
    out
}

fn encode_mip_chain_output(chain: MipChainOutput) -> Vec<u8> {
    let header_len = 4 + chain.levels.len() * 16;
    let mut out = Vec::with_capacity(header_len + chain.data.len());
    out.extend_from_slice(&(chain.levels.len() as u32).to_le_bytes());
    for lvl in &chain.levels {
        out.extend_from_slice(&lvl.width.to_le_bytes());
        out.extend_from_slice(&lvl.height.to_le_bytes());
        out.extend_from_slice(&lvl.byte_offset.to_le_bytes());
        out.extend_from_slice(&lvl.byte_len.to_le_bytes());
    }
    out.extend_from_slice(&chain.data);
    out
}

struct BinReader<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> BinReader<'a> {
    fn new(buf: &'a [u8]) -> Self {
        Self { buf, pos: 0 }
    }

    fn read_u32(&mut self, field: &'static str) -> Result<u32, KernelError> {
        let end = self
            .pos
            .checked_add(4)
            .ok_or_else(|| KernelError::invalid_value(field, "payload truncated"))?;
        if end > self.buf.len() {
            return Err(KernelError::invalid_value(field, "payload truncated"));
        }
        let v = u32::from_le_bytes([
            self.buf[self.pos],
            self.buf[self.pos + 1],
            self.buf[self.pos + 2],
            self.buf[self.pos + 3],
        ]);
        self.pos = end;
        Ok(v)
    }

    fn read_f64(&mut self, field: &'static str) -> Result<f64, KernelError> {
        let end = self
            .pos
            .checked_add(8)
            .ok_or_else(|| KernelError::invalid_value(field, "payload truncated"))?;
        if end > self.buf.len() {
            return Err(KernelError::invalid_value(field, "payload truncated"));
        }
        let v = f64::from_le_bytes([
            self.buf[self.pos],
            self.buf[self.pos + 1],
            self.buf[self.pos + 2],
            self.buf[self.pos + 3],
            self.buf[self.pos + 4],
            self.buf[self.pos + 5],
            self.buf[self.pos + 6],
            self.buf[self.pos + 7],
        ]);
        self.pos = end;
        Ok(v)
    }

    fn ensure_consumed(&self, field: &'static str) -> Result<(), KernelError> {
        if self.pos != self.buf.len() {
            return Err(KernelError::invalid_value(
                field,
                "unexpected trailing bytes in payload",
            ));
        }
        Ok(())
    }
}

fn run_tex_pack_f32(
    width: u32,
    height: u32,
    bytes: &[u8],
    flags: u32,
) -> Result<Vec<u8>, KernelError> {
    let values = decode_f32_le(bytes, "values")?;
    let srgb = (flags & TEX_PACK_FLAG_SRGB) != 0;
    let want_mips = (flags & TEX_PACK_FLAG_WANT_MIPS) != 0;
    let content_kind = ((flags >> TEX_PACK_CONTENT_SHIFT) & 0x3) as u8;
    pack_float32_texture(width, height, &values, srgb, want_mips, content_kind)
}

fn run_tex_mip_chain(
    width: u32,
    height: u32,
    layout: u32,
    flags: u32,
    alpha_cutoff: f64,
    rgba_bytes: &[u8],
    norm_bytes: Option<&[u8]>,
) -> Result<Vec<u8>, KernelError> {
    if layout > u8::MAX as u32 {
        return Err(KernelError::invalid_value("layout", "invalid mip layout"));
    }
    let srgb = (flags & TEX_MIP_FLAG_SRGB) != 0;
    let chain = mip_chain(
        width,
        height,
        rgba_bytes,
        layout as u8,
        srgb,
        alpha_cutoff,
        norm_bytes,
    )?;
    Ok(encode_mip_chain_output(chain))
}

fn run_tex_r16_mips(
    width: u32,
    height: u32,
    bytes: &[u8],
    want_mips: u32,
) -> Result<Vec<u8>, KernelError> {
    let values = decode_f32_le(bytes, "values")?;
    r16_pack_mips(width, height, &values, want_mips != 0)
}

fn run_tex_normal_from_height(
    width: u32,
    height: u32,
    bytes: &[u8],
    strength: f64,
    want_mips: u32,
) -> Result<Vec<u8>, KernelError> {
    let heights = decode_f64_le(bytes, "heights")?;
    normal_from_height_central(width, height, &heights, strength, want_mips != 0)
}

fn run_tex_studio_env_f16(payload: &[u8]) -> Result<Vec<u8>, KernelError> {
    let mut r = BinReader::new(payload);
    let width = r.read_u32("studioEnv")?;
    let softbox = r.read_f64("studioEnv")?;
    let wall = r.read_f64("studioEnv")?;
    let floor = r.read_f64("studioEnv")?;
    r.ensure_consumed("studioEnv")?;
    studio_environment_f16(width, softbox, wall, floor)
}

fn run_tex_coverage(
    width: u32,
    height: u32,
    supersample: u32,
    payload: &[u8],
) -> Result<Vec<u8>, KernelError> {
    let mut r = BinReader::new(payload);
    let x0 = r.read_f64("coverage")?;
    let y0 = r.read_f64("coverage")?;
    let x1 = r.read_f64("coverage")?;
    let y1 = r.read_f64("coverage")?;
    let ring_offset_count = r.read_u32("coverage")? as usize;
    let point_count = r.read_u32("coverage")? as usize;

    let mut ring_offsets = Vec::with_capacity(ring_offset_count);
    for _ in 0..ring_offset_count {
        ring_offsets.push(r.read_u32("ring_offsets")?);
    }
    let float_count = point_count
        .checked_mul(2)
        .ok_or_else(|| KernelError::invalid_value("pts_xy", "point count overflow"))?;
    let mut pts_xy = Vec::with_capacity(float_count);
    for _ in 0..float_count {
        pts_xy.push(r.read_f64("pts_xy")?);
    }
    r.ensure_consumed("coverage")?;

    let cov = coverage(
        &ring_offsets,
        &pts_xy,
        width,
        height,
        x0,
        y0,
        x1,
        y1,
        supersample,
    )?;
    Ok(encode_f32_le(&cov))
}

fn run_tex_box_blur(
    width: u32,
    height: u32,
    radius: u32,
    bytes: &[u8],
) -> Result<Vec<u8>, KernelError> {
    let src = decode_f32_le(bytes, "src")?;
    let out = box_blur(&src, width, height, radius)?;
    Ok(encode_f32_le(&out))
}

#[inline(never)]
pub fn dispatch(
    _rt: &mut ProtocolRuntime,
    submethod: &str,
    payload: &[u8],
) -> Result<Vec<u8>, KernelError> {
    match submethod {
        "pack_f32" => {
            let mut r = WireReader::new(payload);
            let width = r.read_u32()?;
            let height = r.read_u32()?;
            let flags = r.read_u32()?;
            let bytes = r.read_bytes(r.remaining())?;
            run_tex_pack_f32(width, height, bytes, flags)
        }
        "mip_chain" => {
            let mut r = WireReader::new(payload);
            let width = r.read_u32()?;
            let height = r.read_u32()?;
            let layout = r.read_u32()?;
            let flags = r.read_u32()?;
            let alpha_cutoff = r.read_f64()?;
            let rgba = r.read_blob()?;
            let has_norm = r.read_u8()? != 0;
            let norm = if has_norm { Some(r.read_blob()?) } else { None };
            run_tex_mip_chain(width, height, layout, flags, alpha_cutoff, rgba, norm)
        }
        "r16_mips" => {
            let mut r = WireReader::new(payload);
            let width = r.read_u32()?;
            let height = r.read_u32()?;
            let want_mips = r.read_u32()?;
            let bytes = r.read_bytes(r.remaining())?;
            run_tex_r16_mips(width, height, bytes, want_mips)
        }
        "normal_from_height" => {
            let mut r = WireReader::new(payload);
            let width = r.read_u32()?;
            let height = r.read_u32()?;
            let strength = r.read_f64()?;
            let want_mips = r.read_u32()?;
            let bytes = r.read_bytes(r.remaining())?;
            run_tex_normal_from_height(width, height, bytes, strength, want_mips)
        }
        "studio_env_f16" => run_tex_studio_env_f16(payload),
        "coverage" => {
            let mut r = WireReader::new(payload);
            let width = r.read_u32()?;
            let height = r.read_u32()?;
            let supersample = r.read_u32()?;
            let bytes = r.read_bytes(r.remaining())?;
            run_tex_coverage(width, height, supersample, bytes)
        }
        "box_blur" => {
            let mut r = WireReader::new(payload);
            let width = r.read_u32()?;
            let height = r.read_u32()?;
            let radius = r.read_u32()?;
            let bytes = r.read_bytes(r.remaining())?;
            run_tex_box_blur(width, height, radius, bytes)
        }
        _ => Err(KernelError::new(
            KernelErrorCode::CapabilityUnavailable,
            "method",
            format!("unknown texture_ops RPC method 'rpc.tex.{submethod}'"),
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use forgeax_modeling_kernel::surface::mip::{LAYOUT_COLOR, LAYOUT_ORMH};

    #[test]
    fn pack_f32_and_mip_chain_wire_roundtrip() {
        let vals = [0.5_f32, 0.25, 0.0, 1.0].repeat(4);
        let input = encode_f32_le(&vals);
        let flags = TEX_PACK_FLAG_SRGB | TEX_PACK_FLAG_WANT_MIPS;
        let mut rt = ProtocolRuntime::new();
        let mut req = Vec::new();
        req.extend_from_slice(&2u32.to_le_bytes());
        req.extend_from_slice(&2u32.to_le_bytes());
        req.extend_from_slice(&flags.to_le_bytes());
        req.extend_from_slice(&input);
        let blob = dispatch(&mut rt, "pack_f32", &req).unwrap();
        assert_eq!(blob.len(), (4 + 1) * 4);

        // Mip chain binary header + data decode
        let rgba = vec![200u8; 4 * 4 * 4];
        let chain_blob = run_tex_mip_chain(
            4,
            4,
            LAYOUT_COLOR as u32,
            TEX_MIP_FLAG_SRGB,
            0.5,
            &rgba,
            None,
        )
        .unwrap();
        let level_count = u32::from_le_bytes(chain_blob[0..4].try_into().unwrap()) as usize;
        assert_eq!(level_count, 3);
        let header_len = 4 + level_count * 16;
        assert_eq!(chain_blob.len(), header_len + (16 + 4 + 1) * 4);

        // ORMH rejects non-ORMH normal map
        let err = run_tex_mip_chain(4, 4, LAYOUT_COLOR as u32, 0, 0.5, &rgba, Some(&rgba));
        assert!(err.is_err());

        // ORMH accepts normal map
        let mut norm = vec![128u8; 4 * 4 * 4];
        for px in norm.chunks_exact_mut(4) {
            px[2] = 255;
            px[3] = 255;
        }
        let ok_ormh =
            run_tex_mip_chain(4, 4, LAYOUT_ORMH as u32, 0, 0.5, &rgba, Some(&norm)).unwrap();
        assert_eq!(ok_ormh.len(), header_len + (16 + 4 + 1) * 4);
    }

    #[test]
    fn r16_normal_studio_coverage_and_blur_wire_roundtrip() {
        // r16
        let r16_in = encode_f32_le(&[0.0, 1.0, 1.0, 0.0]);
        let r16_out = run_tex_r16_mips(2, 2, &r16_in, 1).unwrap();
        assert_eq!(r16_out.len(), 5 * 2);

        // normal from height
        let mut h_bytes = Vec::with_capacity(16 * 8);
        for _ in 0..16 {
            h_bytes.extend_from_slice(&0.5_f64.to_le_bytes());
        }
        let nrm_out = run_tex_normal_from_height(4, 4, &h_bytes, 1.0, 0).unwrap();
        assert_eq!(nrm_out.len(), 16 * 4);

        // studio env
        let mut env_payload = Vec::with_capacity(28);
        env_payload.extend_from_slice(&16u32.to_le_bytes());
        env_payload.extend_from_slice(&6.0_f64.to_le_bytes());
        env_payload.extend_from_slice(&0.35_f64.to_le_bytes());
        env_payload.extend_from_slice(&0.06_f64.to_le_bytes());
        let env_out = run_tex_studio_env_f16(&env_payload).unwrap();
        assert_eq!(env_out.len(), 16 * 8 * 8);

        // coverage
        let mut cov_payload = Vec::new();
        for &v in &[0.0_f64, 0.0, 1.0, 1.0] {
            cov_payload.extend_from_slice(&v.to_le_bytes());
        }
        cov_payload.extend_from_slice(&2u32.to_le_bytes());
        cov_payload.extend_from_slice(&4u32.to_le_bytes());
        cov_payload.extend_from_slice(&0u32.to_le_bytes());
        cov_payload.extend_from_slice(&4u32.to_le_bytes());
        for &v in &[0.25_f64, 0.25, 0.75, 0.25, 0.75, 0.75, 0.25, 0.75] {
            cov_payload.extend_from_slice(&v.to_le_bytes());
        }
        let cov_out = run_tex_coverage(8, 8, 4, &cov_payload).unwrap();
        assert_eq!(cov_out.len(), 64 * 4);

        // box blur
        let blur_out = run_tex_box_blur(8, 8, 3, &cov_out).unwrap();
        assert_eq!(blur_out.len(), 64 * 4);

        // Truncated / invalid payload rejection via dispatch
        let mut rt = ProtocolRuntime::new();
        assert!(dispatch(&mut rt, "studio_env_f16", &[]).is_err());
        assert!(dispatch(&mut rt, "box_blur", &[0u8; 12]).is_err());
    }
}
