//! Zero-copy C-ABI WASM exports for UV diagnostic textures (`uv-textures.ts`),
//! trim-sheet pixel/grid kernels (`trim.ts`), and live-store `EditMesh` winding-number
//! and topological connectivity queries (`geom.ts`, `mesh-topology.ts`).
//!
//! Status convention:
//! - `0`: succeeded (`rt.last_blob` holds the compact little-endian output bytes)
//! - `< 0`: kernel/validation error (`rt.last_error_*` holds `KernelError`)

use crate::wire::BinReader as WireReader;
use crate::ProtocolRuntime;
use forgeax_modeling_kernel::error::{KernelError, KernelErrorCode};
use forgeax_modeling_kernel::mesh::CornerChannelKind;
use forgeax_modeling_kernel::surface::mesh_topo_query::{
    edge_connected_face_groups, edge_connected_faces, mesh_shells_with_closed,
    vertex_components_for, winding_number_faces, winding_number_point, EdgeJoinMode,
};
use forgeax_modeling_kernel::surface::trim_ops::{
    trim_copy_baked_rect, trim_heightfield_to_maps, trim_normalize_curvature, trim_pad_regions,
    trim_rasterize_uv_coverage, TrimHeightfieldParams, TrimPadRect,
};
use forgeax_modeling_kernel::surface::uv_textures::{
    uv_checker_rgba8, uv_face_owners, uv_heatmap_rgba8, UvHeatmapColors, UvHeatmapConfig,
};

const TRIM_PAD_FORMAT_RGBA8: u32 = 0;
const TRIM_PAD_FORMAT_F32: u32 = 1;
const TRIM_PAD_FORMAT_F64: u32 = 2;

const TRIM_HF_FLAG_TILE_U: u32 = 1 << 0;

const TOPO_VC_FLAG_USE_SUBSET: u32 = 1 << 0;
const TOPO_VC_FLAG_ASCENDING: u32 = 1 << 1;

const EDGE_MODE_FLOOD_FILL: u32 = 0;
const EDGE_MODE_ANY_SHARED: u32 = 1;
const EDGE_MODE_JOINED_CORNER: u32 = 2;
const EDGE_MODE_NO_SEAM: u32 = 3;
const EDGE_MODE_NO_SHARP: u32 = 4;
const EDGE_MODE_NORMAL_ANGLE: u32 = 5;

const EDGE_FLAG_ASCENDING: u32 = 1 << 0;
const EDGE_FLAG_ALL_FACES: u32 = 1 << 1;
const EDGE_FLAG_RESPECT_SEAM: u32 = 1 << 2;
const EDGE_FLAG_RESPECT_SHARP: u32 = 1 << 3;

fn decode_u32_le(bytes: &[u8], field: &'static str) -> Result<Vec<u32>, KernelError> {
    if bytes.len() % 4 != 0 {
        return Err(KernelError::invalid_value(
            field,
            "byte length must be a multiple of 4 for u32 input",
        ));
    }
    let mut out = Vec::with_capacity(bytes.len() / 4);
    for chunk in bytes.chunks_exact(4) {
        out.push(u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]));
    }
    Ok(out)
}

fn decode_i32_le(bytes: &[u8], field: &'static str) -> Result<Vec<i32>, KernelError> {
    if bytes.len() % 4 != 0 {
        return Err(KernelError::invalid_value(
            field,
            "byte length must be a multiple of 4 for i32 input",
        ));
    }
    let mut out = Vec::with_capacity(bytes.len() / 4);
    for chunk in bytes.chunks_exact(4) {
        out.push(i32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]));
    }
    Ok(out)
}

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

fn encode_i32_le(values: &[i32]) -> Vec<u8> {
    let mut out = Vec::with_capacity(values.len() * 4);
    for &v in values {
        out.extend_from_slice(&v.to_le_bytes());
    }
    out
}

fn encode_f32_le(values: &[f32]) -> Vec<u8> {
    let mut out = Vec::with_capacity(values.len() * 4);
    for &v in values {
        out.extend_from_slice(&v.to_le_bytes());
    }
    out
}

fn encode_f64_le(values: &[f64]) -> Vec<u8> {
    let mut out = Vec::with_capacity(values.len() * 8);
    for &v in values {
        out.extend_from_slice(&v.to_le_bytes());
    }
    out
}

fn encode_u32_groups(groups: &[Vec<u32>]) -> Vec<u8> {
    let total_elems: usize = groups.iter().map(Vec::len).sum();
    let mut out = Vec::with_capacity((1 + groups.len() + total_elems) * 4);
    out.extend_from_slice(&(groups.len() as u32).to_le_bytes());
    for g in groups {
        out.extend_from_slice(&(g.len() as u32).to_le_bytes());
        for &id in g {
            out.extend_from_slice(&id.to_le_bytes());
        }
    }
    out
}

fn encode_shells(shells: &[Vec<u32>], closed: &[bool]) -> Vec<u8> {
    let total_elems: usize = shells.iter().map(Vec::len).sum();
    let mut out = Vec::with_capacity((1 + shells.len() * 2 + total_elems) * 4);
    out.extend_from_slice(&(shells.len() as u32).to_le_bytes());
    for &c in closed {
        out.extend_from_slice(&(if c { 1u32 } else { 0u32 }).to_le_bytes());
    }
    for s in shells {
        out.extend_from_slice(&(s.len() as u32).to_le_bytes());
        for &id in s {
            out.extend_from_slice(&id.to_le_bytes());
        }
    }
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

    fn take(&mut self, len: usize, field: &'static str) -> Result<&'a [u8], KernelError> {
        let end = self
            .pos
            .checked_add(len)
            .ok_or_else(|| KernelError::invalid_value(field, "payload truncated"))?;
        if end > self.buf.len() {
            return Err(KernelError::invalid_value(field, "payload truncated"));
        }
        let slice = &self.buf[self.pos..end];
        self.pos = end;
        Ok(slice)
    }

    fn read_u32(&mut self, field: &'static str) -> Result<u32, KernelError> {
        let b = self.take(4, field)?;
        Ok(u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    }

    fn read_f64(&mut self, field: &'static str) -> Result<f64, KernelError> {
        let b = self.take(8, field)?;
        Ok(f64::from_le_bytes([
            b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
        ]))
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

fn run_uv_face_owners(
    size: u32,
    uv_bytes: &[u8],
    face_bytes: &[u8],
) -> Result<Vec<u8>, KernelError> {
    let uvs = decode_f32_le(uv_bytes, "uv_triangles")?;
    let faces = decode_i32_le(face_bytes, "face_ids")?;
    let owners = uv_face_owners(size, &uvs, &faces)?;
    Ok(encode_i32_le(&owners))
}

fn run_uv_heatmap_rgba8(
    size: u32,
    metric: u32,
    limit: f64,
    owners_bytes: &[u8],
    metrics_bytes: &[u8],
    colors_bytes: &[u8],
) -> Result<Vec<u8>, KernelError> {
    if metric > u8::MAX as u32 {
        return Err(KernelError::new(
            KernelErrorCode::InvalidArgument,
            "metric",
            "metric is 0 (density) or 1 (stretch)",
        ));
    }
    let owners = decode_i32_le(owners_bytes, "face_owners")?;
    let metrics = decode_f64_le(metrics_bytes, "face_metrics")?;
    let colors = if colors_bytes.is_empty() {
        UvHeatmapColors::default()
    } else {
        let vals = decode_f64_le(colors_bytes, "colors")?;
        if vals.len() != 18 {
            return Err(KernelError::new(
                KernelErrorCode::InvalidArgument,
                "colors",
                "custom heatmap colors must contain 18 f64 entries (6 RGB triples)",
            ));
        }
        UvHeatmapColors {
            blue: [vals[0], vals[1], vals[2]],
            white: [vals[3], vals[4], vals[5]],
            red: [vals[6], vals[7], vals[8]],
            green: [vals[9], vals[10], vals[11]],
            yellow: [vals[12], vals[13], vals[14]],
            magenta: [vals[15], vals[16], vals[17]],
        }
    };
    uv_heatmap_rgba8(
        size,
        &owners,
        &metrics,
        UvHeatmapConfig {
            metric: metric as u8,
            limit,
            colors,
        },
    )
}

fn run_trim_copy_baked(size: u32, map_kind: u32, payload: &[u8]) -> Result<Vec<u8>, KernelError> {
    if map_kind > u8::MAX as u32 {
        return Err(KernelError::new(
            KernelErrorCode::InvalidArgument,
            "map_kind",
            "map_kind must be 0 (linear), 1 (baseColor), or 2 (materialId)",
        ));
    }
    let mut r = BinReader::new(payload);
    let x0 = r.read_u32("rect")?;
    let y0 = r.read_u32("rect")?;
    let w = r.read_u32("rect")?;
    let h = r.read_u32("rect")?;
    let palette_count = r.read_u32("palette")? as usize;
    let pal_bytes_len = palette_count
        .checked_mul(3)
        .ok_or_else(|| KernelError::invalid_value("palette", "palette_count overflow"))?;
    let pal_bytes = r.take(pal_bytes_len, "palette_bytes")?;
    let pal_colors_bytes_len = pal_bytes_len
        .checked_mul(8)
        .ok_or_else(|| KernelError::invalid_value("palette", "palette_colors overflow"))?;
    let pal_colors_raw = r.take(pal_colors_bytes_len, "palette_colors")?;
    let pal_colors = decode_f64_le(pal_colors_raw, "palette_colors")?;
    let src_len = (size as usize)
        .checked_mul(size as usize)
        .and_then(|t| t.checked_mul(4))
        .ok_or_else(|| KernelError::out_of_memory("size", "source texture byte size overflow"))?;
    let src_rgba8 = r.take(src_len, "src_rgba8")?;
    r.ensure_consumed("trimCopyBaked")?;

    let rect_f64 = trim_copy_baked_rect(
        map_kind as u8,
        src_rgba8,
        size,
        [x0, y0, w, h],
        pal_bytes,
        &pal_colors,
    )?;
    Ok(encode_f64_le(&rect_f64))
}

fn run_trim_pad_region(
    size: u32,
    format: u32,
    data: &[u8],
    rects_bytes: &[u8],
    rect_count: u32,
) -> Result<Vec<u8>, KernelError> {
    let expected_rect_bytes = (rect_count as usize)
        .checked_mul(24)
        .ok_or_else(|| KernelError::invalid_value("rects", "rect_count overflow"))?;
    if rects_bytes.len() != expected_rect_bytes {
        return Err(KernelError::invalid_value(
            "rects",
            "rects byte length must equal rect_count * 24",
        ));
    }
    let rect_words = decode_u32_le(rects_bytes, "rects")?;
    let mut rects = Vec::with_capacity(rect_count as usize);
    for chunk in rect_words.chunks_exact(6) {
        rects.push(TrimPadRect {
            x0: chunk[0],
            y0: chunk[1],
            w: chunk[2],
            h: chunk[3],
            padding: chunk[4],
            tile_u: chunk[5] != 0,
        });
    }

    match format {
        TRIM_PAD_FORMAT_RGBA8 => {
            let mut out = data.to_vec();
            trim_pad_regions(&mut out, size, &rects)?;
            Ok(out)
        }
        TRIM_PAD_FORMAT_F32 => {
            let mut out = decode_f32_le(data, "plane")?;
            trim_pad_regions(&mut out, size, &rects)?;
            Ok(encode_f32_le(&out))
        }
        TRIM_PAD_FORMAT_F64 => {
            let mut out = decode_f64_le(data, "plane")?;
            trim_pad_regions(&mut out, size, &rects)?;
            Ok(encode_f64_le(&out))
        }
        _ => Err(KernelError::new(
            KernelErrorCode::InvalidArgument,
            "format",
            "format must be 0 (rgba8), 1 (f32), or 2 (f64)",
        )),
    }
}

fn run_trim_rasterize_uv(
    size: u32,
    x0: u32,
    y0: u32,
    w: u32,
    h: u32,
    tile_u: u32,
    tris_bytes: &[u8],
) -> Result<Vec<u8>, KernelError> {
    let tris = decode_f64_le(tris_bytes, "uv_triangles")?;
    trim_rasterize_uv_coverage(size, [x0, y0, w, h], tile_u != 0, &tris)
}

fn run_trim_heightfield_maps(
    width: u32,
    height: u32,
    payload: &[u8],
) -> Result<Vec<u8>, KernelError> {
    let mut r = BinReader::new(payload);
    let ds = r.read_f64("ds")?;
    let dt = r.read_f64("dt")?;
    let height_range = r.read_f64("height_range")?;
    let ao_distance = r.read_f64("ao_distance")?;
    let ao_bias_deg = r.read_f64("ao_bias_deg")?;
    let curvature_range = r.read_f64("curvature_range")?;
    let flags = r.read_u32("flags")?;
    let grid_bytes_len = (width as usize)
        .checked_mul(height as usize)
        .and_then(|t| t.checked_mul(4))
        .ok_or_else(|| KernelError::out_of_memory("size", "height_grid byte length overflow"))?;
    let grid_raw = r.take(grid_bytes_len, "height_grid")?;
    r.ensure_consumed("trimHeightfieldMaps")?;
    let grid = decode_f32_le(grid_raw, "height_grid")?;

    let maps = trim_heightfield_to_maps(
        &grid,
        width,
        height,
        TrimHeightfieldParams {
            ds,
            dt,
            height_range,
            ao_distance,
            ao_bias_deg,
            tile_u: (flags & TRIM_HF_FLAG_TILE_U) != 0,
            curvature_range,
        },
    )?;

    let texels = (width as usize) * (height as usize);
    let total_bytes = 8 + texels * (12 + 4 + 4 + 4 + 8);
    let mut out = Vec::with_capacity(total_bytes);
    out.extend_from_slice(&maps.curvature_range.to_le_bytes());
    for &v in &maps.normals_rgb {
        out.extend_from_slice(&v.to_le_bytes());
    }
    for &v in &maps.ao {
        out.extend_from_slice(&v.to_le_bytes());
    }
    for &v in &maps.height_norm {
        out.extend_from_slice(&v.to_le_bytes());
    }
    for &v in &maps.curvature_norm {
        out.extend_from_slice(&v.to_le_bytes());
    }
    for &v in &maps.curvature_raw {
        out.extend_from_slice(&v.to_le_bytes());
    }
    Ok(out)
}

fn run_trim_normalize_curvature(
    curvature_range: f64,
    bytes: &[u8],
) -> Result<Vec<u8>, KernelError> {
    let raw = decode_f64_le(bytes, "curvature")?;
    let (norm, eff_range) = trim_normalize_curvature(&raw, curvature_range);
    let mut out = Vec::with_capacity(8 + norm.len() * 8);
    out.extend_from_slice(&eff_range.to_le_bytes());
    for &v in &norm {
        out.extend_from_slice(&v.to_le_bytes());
    }
    Ok(out)
}

#[inline(never)]
pub fn dispatch(
    rt: &mut ProtocolRuntime,
    submethod: &str,
    payload: &[u8],
) -> Result<Vec<u8>, KernelError> {
    match submethod {
        "uv_checker_rgba8" => {
            let mut r = WireReader::new(payload);
            let size = r.read_u32()?;
            let tile_count = r.read_u32()?;
            uv_checker_rgba8(size, tile_count)
        }
        "uv_face_owners" => {
            let mut r = WireReader::new(payload);
            let size = r.read_u32()?;
            let uv_bytes = r.read_blob()?;
            let face_bytes = r.read_blob()?;
            run_uv_face_owners(size, uv_bytes, face_bytes)
        }
        "uv_heatmap_rgba8" => {
            let mut r = WireReader::new(payload);
            let size = r.read_u32()?;
            let metric = r.read_u32()?;
            let limit = r.read_f64()?;
            let owners = r.read_blob()?;
            let metrics = r.read_blob()?;
            let colors = r.read_blob()?;
            run_uv_heatmap_rgba8(size, metric, limit, owners, metrics, colors)
        }
        "trim_copy_baked" => {
            let mut r = WireReader::new(payload);
            let size = r.read_u32()?;
            let map_kind = r.read_u32()?;
            let rest = r.read_bytes(r.remaining())?;
            run_trim_copy_baked(size, map_kind, rest)
        }
        "trim_pad_region" => {
            let mut r = WireReader::new(payload);
            let size = r.read_u32()?;
            let format = r.read_u32()?;
            let rect_count = r.read_u32()?;
            let data = r.read_blob()?;
            let rects = r.read_bytes(r.remaining())?;
            run_trim_pad_region(size, format, data, rects, rect_count)
        }
        "trim_rasterize_uv" => {
            let mut r = WireReader::new(payload);
            let size = r.read_u32()?;
            let x0 = r.read_u32()?;
            let y0 = r.read_u32()?;
            let w = r.read_u32()?;
            let h = r.read_u32()?;
            let tile_u = r.read_u32()?;
            let tris = r.read_bytes(r.remaining())?;
            run_trim_rasterize_uv(size, x0, y0, w, h, tile_u, tris)
        }
        "trim_heightfield_maps" => {
            let mut r = WireReader::new(payload);
            let width = r.read_u32()?;
            let height = r.read_u32()?;
            let rest = r.read_bytes(r.remaining())?;
            run_trim_heightfield_maps(width, height, rest)
        }
        "trim_normalize_curvature" => {
            let mut r = WireReader::new(payload);
            let curvature_range = r.read_f64()?;
            let rest = r.read_bytes(r.remaining())?;
            run_trim_normalize_curvature(curvature_range, rest)
        }
        "mesh_winding_number" => {
            let mut r = WireReader::new(payload);
            let handle = r.read_u64()?;
            let px = r.read_f64()?;
            let py = r.read_f64()?;
            let pz = r.read_f64()?;
            let use_subset = r.read_u8()? != 0;
            let rest = r.read_bytes(r.remaining())?;
            let wn = if use_subset {
                let faces = decode_i32_le(rest, "faces")?;
                winding_number_faces(rt.mesh(handle)?, &faces, [px, py, pz])
            } else {
                winding_number_point(rt.mesh(handle)?, [px, py, pz])
            };
            Ok(wn.to_le_bytes().to_vec())
        }
        "mesh_shells" => {
            let mut r = WireReader::new(payload);
            let handle = r.read_u64()?;
            let use_subset = r.read_u8()? != 0;
            let rest = r.read_bytes(r.remaining())?;
            let subset = if use_subset {
                Some(decode_i32_le(rest, "faces")?)
            } else {
                None
            };
            let res = mesh_shells_with_closed(rt.mesh(handle)?, subset.as_deref());
            Ok(encode_shells(&res.shells, &res.closed))
        }
        "mesh_vertex_components" => {
            let mut r = WireReader::new(payload);
            let handle = r.read_u64()?;
            let flags = r.read_u32()?;
            let rest = r.read_bytes(r.remaining())?;
            let use_subset = (flags & TOPO_VC_FLAG_USE_SUBSET) != 0;
            let ascending = (flags & TOPO_VC_FLAG_ASCENDING) != 0;
            let subset = if use_subset {
                Some(decode_i32_le(rest, "faces")?)
            } else {
                None
            };
            let mesh = rt.mesh(handle)?;
            let groups = match subset {
                Some(ref faces) => vertex_components_for(mesh, faces, ascending),
                None => {
                    let all: Vec<i32> = (0..mesh.face_high_water)
                        .filter(|&f| mesh.is_face_alive(f))
                        .collect();
                    vertex_components_for(mesh, &all, ascending)
                }
            };
            Ok(encode_u32_groups(&groups))
        }
        "mesh_edge_connected_faces" => {
            let mut r = WireReader::new(payload);
            let handle = r.read_u64()?;
            let mode = r.read_u32()?;
            let param0 = r.read_u32()?;
            let param1 = r.read_f64()?;
            let rest = r.read_bytes(r.remaining())?;
            let all_faces = mode != EDGE_MODE_FLOOD_FILL && (param0 & EDGE_FLAG_ALL_FACES) != 0;
            let input_faces = if all_faces {
                None
            } else {
                Some(decode_i32_le(rest, "faces")?)
            };
            let mesh = rt.mesh(handle)?;
            let groups = if mode == EDGE_MODE_FLOOD_FILL {
                let starts: Vec<u32> = input_faces
                    .unwrap_or_default()
                    .into_iter()
                    .filter(|&f| f >= 0)
                    .map(|f| f as u32)
                    .collect();
                let reached = edge_connected_faces(mesh, &starts);
                if reached.is_empty() {
                    Vec::new()
                } else {
                    vec![reached]
                }
            } else {
                let ascending = (param0 & EDGE_FLAG_ASCENDING) != 0;
                let join_mode = match mode {
                    EDGE_MODE_ANY_SHARED => EdgeJoinMode::AnyShared,
                    EDGE_MODE_JOINED_CORNER => {
                        let ch_id = ((param0 >> 8) & 0xff) as u8;
                        let channel = CornerChannelKind::from_id(ch_id).ok_or_else(|| {
                            KernelError::invalid_value("channel", "invalid corner channel id")
                        })?;
                        let width = ((param0 >> 16) & 0xff) as usize;
                        EdgeJoinMode::JoinedCornerChannel {
                            channel,
                            coordinates: if width == 0 { None } else { Some(width) },
                        }
                    }
                    EDGE_MODE_NO_SEAM => EdgeJoinMode::NoSeam,
                    EDGE_MODE_NO_SHARP => EdgeJoinMode::NoSharp,
                    EDGE_MODE_NORMAL_ANGLE => EdgeJoinMode::NormalAngle {
                        cos_limit: param1,
                        respect_seam: (param0 & EDGE_FLAG_RESPECT_SEAM) != 0,
                        respect_sharp: (param0 & EDGE_FLAG_RESPECT_SHARP) != 0,
                    },
                    _ => {
                        return Err(KernelError::new(
                            KernelErrorCode::InvalidArgument,
                            "mode",
                            "edge connected faces mode must be in 0..=5",
                        ));
                    }
                };
                let faces_vec: Vec<i32> = match input_faces {
                    Some(v) => v,
                    None => (0..mesh.face_high_water)
                        .filter(|&f| mesh.is_face_alive(f))
                        .collect(),
                };
                edge_connected_face_groups(mesh, &faces_vec, join_mode, ascending)
            };
            Ok(encode_u32_groups(&groups))
        }
        _ => Err(KernelError::new(
            KernelErrorCode::CapabilityUnavailable,
            "method",
            format!("unknown uv_trim_ops RPC method 'rpc.uv_trim.{submethod}'"),
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use forgeax_modeling_kernel::surface::trim_ops::TRIM_COPY_BASE_COLOR;
    use forgeax_modeling_kernel::surface::uv_textures::HEATMAP_METRIC_DENSITY;

    #[test]
    fn uv_and_trim_wire_roundtrip() {
        let mut rt = ProtocolRuntime::new();
        let mut req = Vec::new();
        req.extend_from_slice(&16u32.to_le_bytes());
        req.extend_from_slice(&4u32.to_le_bytes());
        let checker = dispatch(&mut rt, "uv_checker_rgba8", &req).unwrap();
        assert_eq!(checker.len(), 16 * 16 * 4);

        // Face owners + heatmap
        let uv_tris = encode_f32_le(&[0.0, 0.0, 1.0, 0.0, 1.0, 1.0]);
        let face_ids = encode_i32_le(&[0]);
        let owners_blob = run_uv_face_owners(8, &uv_tris, &face_ids).unwrap();
        assert_eq!(owners_blob.len(), 64 * 4);
        let metrics = encode_f64_le(&[1.0]);
        let hm = run_uv_heatmap_rgba8(
            8,
            HEATMAP_METRIC_DENSITY as u32,
            2.0,
            &owners_blob,
            &metrics,
            &[],
        )
        .unwrap();
        assert_eq!(hm.len(), 64 * 4);

        // Copy baked
        let mut cb_payload = Vec::new();
        for &w in &[0u32, 0, 2, 2, 0] {
            cb_payload.extend_from_slice(&w.to_le_bytes());
        }
        cb_payload.extend_from_slice(&vec![128u8; 4 * 4 * 4]);
        let cb_out = run_trim_copy_baked(4, TRIM_COPY_BASE_COLOR as u32, &cb_payload).unwrap();
        assert_eq!(cb_out.len(), 2 * 2 * 4 * 8);

        // Pad region
        let plane_u8 = vec![7u8; 4 * 4 * 4];
        let mut rect_bytes = Vec::new();
        for &w in &[1u32, 1, 2, 2, 2, 0] {
            rect_bytes.extend_from_slice(&w.to_le_bytes());
        }
        let padded =
            run_trim_pad_region(4, TRIM_PAD_FORMAT_RGBA8, &plane_u8, &rect_bytes, 1).unwrap();
        assert_eq!(padded.len(), 4 * 4 * 4);

        // Rasterize UV
        let tri_f64 = encode_f64_le(&[0.0, 0.0, 1.0, 0.0, 1.0, 1.0]);
        let mask = run_trim_rasterize_uv(8, 0, 0, 8, 8, 0, &tri_f64).unwrap();
        assert_eq!(mask.len(), 64);

        // Heightfield maps + normalize curvature
        let mut hf_payload = Vec::new();
        for &v in &[0.05_f64, 0.05, 0.1, 0.15, 15.0, 0.0] {
            hf_payload.extend_from_slice(&v.to_le_bytes());
        }
        hf_payload.extend_from_slice(&0u32.to_le_bytes());
        hf_payload.extend_from_slice(&encode_f32_le(&vec![0.0_f32; 16]));
        let hf_out = run_trim_heightfield_maps(4, 4, &hf_payload).unwrap();
        assert_eq!(hf_out.len(), 8 + 16 * (12 + 4 + 4 + 4 + 8));

        let curv_in = encode_f64_le(&[f64::NAN, -2.0, 2.0]);
        let curv_out = run_trim_normalize_curvature(0.0, &curv_in).unwrap();
        assert_eq!(curv_out.len(), 8 + 3 * 8);
    }
}
