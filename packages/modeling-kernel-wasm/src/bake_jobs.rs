//! Zero-copy C-ABI WASM exports for full-contract CPU high-to-low baking,
//! cage resolution, atlas dilation/mip-bleed, correspondence, map evaluation,
//! and finding cluster assembly.

use std::cell::RefCell;

use crate::kernel_status;
use forgeax_modeling_kernel::arena::{Arena, Handle};
use forgeax_modeling_kernel::bake::analytic::{
    AnalyticAttachInput, AnalyticPatch, AnalyticVerifyMode, AnalyticVerifyReport,
};
use forgeax_modeling_kernel::bake::full::{
    encode_maps_f32, AnalyticOverride, AnalyticSubsampleQuery, CagePlanOutput, EncodeParams,
    FullBakeSession, ProbeQuery, ResampleTextureFull, GROUP_COUNTERS,
};
use forgeax_modeling_kernel::bake::full_cage::{
    clip_clusters_full, json_escape, merge_findings_full, miss_clusters_full, stray_clusters_full,
    BakeCageSpecFull, BakeDirectionFull, BakeError, BakeGroupOverrideFull, BakeMapKindFull,
    BakeParamsFull, BakeSurfaceFull, ResolvedSlotFull, StrayPartFull, WrapAxisFull, BAKE_TILE,
};
use forgeax_modeling_kernel::mesh::CornerChannelKind;
use forgeax_modeling_kernel::nurbs::types::NurbsSurface;
use forgeax_modeling_kernel::surface::atlas::{
    atlas_bleed_report, dilate_atlas_f64, AtlasBufferF64Mut, AtlasGrid,
};

thread_local! {
    static BAKE_SESSIONS: RefCell<Arena<FullBakeSession>> = RefCell::new(Arena::new());
}

unsafe fn read_u8_slice<'a>(ptr: u32, len: u32) -> &'a [u8] {
    if len == 0 {
        &[]
    } else {
        std::slice::from_raw_parts(ptr as *const u8, len as usize)
    }
}

unsafe fn read_u32_slice<'a>(ptr: u32, len: u32) -> &'a [u32] {
    if len == 0 {
        &[]
    } else {
        std::slice::from_raw_parts(ptr as *const u32, len as usize)
    }
}

unsafe fn read_i32_slice<'a>(ptr: u32, len: u32) -> &'a [i32] {
    if len == 0 {
        &[]
    } else {
        std::slice::from_raw_parts(ptr as *const i32, len as usize)
    }
}

unsafe fn read_f64_slice<'a>(ptr: u32, len: u32) -> &'a [f64] {
    if len == 0 {
        &[]
    } else {
        std::slice::from_raw_parts(ptr as *const f64, len as usize)
    }
}

fn json_f64(v: f64) -> String {
    if v.is_finite() {
        format!("{v}")
    } else if v.is_infinite() {
        if v.is_sign_positive() {
            "\"Infinity\"".to_string()
        } else {
            "\"-Infinity\"".to_string()
        }
    } else {
        "\"NaN\"".to_string()
    }
}

fn serialize_err(be: &BakeError) -> Vec<u8> {
    let hint = match &be.hint {
        Some(h) => json_escape(h),
        None => "null".to_string(),
    };
    format!(
        "{{\"code\":{},\"message\":{},\"detail\":{},\"hint\":{}}}",
        json_escape(be.code),
        json_escape(&be.message),
        be.detail_json,
        hint
    )
    .into_bytes()
}

fn pack_json_and_payload(json: &str, payload: &[u8]) -> Vec<u8> {
    let jb = json.as_bytes();
    let mut out = Vec::with_capacity(4 + jb.len() + payload.len());
    out.extend_from_slice(&(jb.len() as u32).to_le_bytes());
    out.extend_from_slice(jb);
    out.extend_from_slice(payload);
    out
}

fn fmt_u32_array(vals: &[u32]) -> String {
    let items: Vec<String> = vals.iter().map(|v| v.to_string()).collect();
    format!("[{}]", items.join(","))
}

fn fmt_i32_array(vals: &[i32]) -> String {
    let items: Vec<String> = vals.iter().map(|v| v.to_string()).collect();
    format!("[{}]", items.join(","))
}

fn fmt_f64_array(vals: &[f64]) -> String {
    let items: Vec<String> = vals.iter().map(|&v| json_f64(v)).collect();
    format!("[{}]", items.join(","))
}

fn fmt_vec3(v: [f64; 3]) -> String {
    format!("[{},{},{}]", json_f64(v[0]), json_f64(v[1]), json_f64(v[2]))
}

fn fmt_direction(d: &BakeDirectionFull) -> String {
    match d {
        BakeDirectionFull::Averaged => "\"averaged\"".to_string(),
        BakeDirectionFull::Shading => "\"shading\"".to_string(),
        BakeDirectionFull::Face => "\"face\"".to_string(),
        BakeDirectionFull::FaceTag(tag) => format!("{{\"face\":{}}}", json_escape(tag)),
        BakeDirectionFull::Blend(m) => format!("{{\"blend\":{}}}", json_f64(*m)),
    }
}

fn fmt_stray_info(parts: &[StrayPartFull]) -> String {
    let items: Vec<String> = parts
        .iter()
        .map(|p| {
            format!(
                "{{\"gap\":{},\"faces\":{},\"bounds\":{{\"min\":{},\"max\":{}}}}}",
                json_f64(p.gap),
                fmt_i32_array(&p.faces),
                fmt_vec3(p.bounds_min),
                fmt_vec3(p.bounds_max)
            )
        })
        .collect();
    format!("[{}]", items.join(","))
}

// ---- Binary Reader ----

struct BinReader<'a> {
    data: &'a [u8],
    pos: usize,
}

impl<'a> BinReader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, pos: 0 }
    }

    fn take(&mut self, n: usize) -> Result<&'a [u8], BakeError> {
        if self.pos + n > self.data.len() {
            return Err(BakeError::invalid_arg(
                "truncated binary payload",
                format!("{{\"pos\":{},\"need\":{},\"len\":{}}}", self.pos, n, self.data.len()),
                None,
            ));
        }
        let s = &self.data[self.pos..self.pos + n];
        self.pos += n;
        Ok(s)
    }

    fn u8(&mut self) -> Result<u8, BakeError> {
        Ok(self.take(1)?[0])
    }

    fn u32(&mut self) -> Result<u32, BakeError> {
        let b = self.take(4)?;
        Ok(u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    }

    fn i32(&mut self) -> Result<i32, BakeError> {
        let b = self.take(4)?;
        Ok(i32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    }

    fn f64(&mut self) -> Result<f64, BakeError> {
        let b = self.take(8)?;
        Ok(f64::from_le_bytes([
            b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
        ]))
    }

    fn str(&mut self) -> Result<String, BakeError> {
        let len = self.u32()? as usize;
        let b = self.take(len)?;
        String::from_utf8(b.to_vec())
            .map_err(|_| BakeError::invalid_arg("invalid UTF-8 string", "{}".to_string(), None))
    }

    fn opt_str(&mut self) -> Result<Option<String>, BakeError> {
        if self.u8()? == 0 {
            Ok(None)
        } else {
            Ok(Some(self.str()?))
        }
    }

    fn f32_as_f64_vec(&mut self, count: usize) -> Result<Vec<f64>, BakeError> {
        let bytes = self.take(count * 4)?;
        let mut out = Vec::with_capacity(count);
        for ch in bytes.chunks_exact(4) {
            out.push(f32::from_le_bytes([ch[0], ch[1], ch[2], ch[3]]) as f64);
        }
        Ok(out)
    }

    fn f64_vec(&mut self, count: usize) -> Result<Vec<f64>, BakeError> {
        let bytes = self.take(count * 8)?;
        let mut out = Vec::with_capacity(count);
        for ch in bytes.chunks_exact(8) {
            out.push(f64::from_le_bytes([
                ch[0], ch[1], ch[2], ch[3], ch[4], ch[5], ch[6], ch[7],
            ]));
        }
        Ok(out)
    }

    fn f32_vec(&mut self, count: usize) -> Result<Vec<f32>, BakeError> {
        let bytes = self.take(count * 4)?;
        let mut out = Vec::with_capacity(count);
        for ch in bytes.chunks_exact(4) {
            out.push(f32::from_le_bytes([ch[0], ch[1], ch[2], ch[3]]));
        }
        Ok(out)
    }

    fn u32_vec(&mut self, count: usize) -> Result<Vec<u32>, BakeError> {
        let bytes = self.take(count * 4)?;
        let mut out = Vec::with_capacity(count);
        for ch in bytes.chunks_exact(4) {
            out.push(u32::from_le_bytes([ch[0], ch[1], ch[2], ch[3]]));
        }
        Ok(out)
    }

    fn i32_vec(&mut self, count: usize) -> Result<Vec<i32>, BakeError> {
        let bytes = self.take(count * 4)?;
        let mut out = Vec::with_capacity(count);
        for ch in bytes.chunks_exact(4) {
            out.push(i32::from_le_bytes([ch[0], ch[1], ch[2], ch[3]]));
        }
        Ok(out)
    }
}

fn decode_surface(bytes: &[u8]) -> Result<Option<BakeSurfaceFull>, BakeError> {
    if bytes.is_empty() {
        return Ok(None);
    }
    let mut r = BinReader::new(bytes);
    if r.u8()? == 0 {
        return Ok(None);
    }
    let v_count = r.u32()? as usize;
    let t_count = r.u32()? as usize;
    let position = r.f32_as_f64_vec(v_count * 3)?;
    let normal = r.f32_as_f64_vec(v_count * 3)?;
    let tangent = r.f32_as_f64_vec(v_count * 4)?;
    let uv = r.f32_as_f64_vec(v_count * 2)?;
    let indices = r.u32_vec(t_count * 3)?;
    let vertex_corner = r.i32_vec(v_count)?;
    let triangle_slot = r.i32_vec(t_count)?;
    let triangle_face = r.i32_vec(t_count)?;
    Ok(Some(BakeSurfaceFull {
        position,
        normal,
        tangent,
        uv,
        indices,
        vertex_corner,
        triangle_slot,
        triangle_face,
    }))
}

fn decode_wrap(r: &mut BinReader<'_>) -> Result<WrapAxisFull, BakeError> {
    match r.u8()? {
        0 => Ok(WrapAxisFull::None),
        1 => Ok(WrapAxisFull::Cyclic),
        2 => Ok(WrapAxisFull::Period([r.f64()?, r.f64()?, r.f64()?])),
        k => Err(BakeError::invalid_arg(
            "invalid wrap kind",
            format!("{{\"kind\":{k}}}"),
            None,
        )),
    }
}

fn decode_cage(r: &mut BinReader<'_>) -> Result<BakeCageSpecFull, BakeError> {
    let has_off = r.u8()? != 0;
    let off = r.f64()?;
    let has_mr = r.u8()? != 0;
    let mr = r.f64()?;
    Ok(BakeCageSpecFull {
        offset: if has_off { Some(off) } else { None },
        max_ray: if has_mr { Some(mr) } else { None },
    })
}

fn decode_direction(r: &mut BinReader<'_>) -> Result<BakeDirectionFull, BakeError> {
    match r.u8()? {
        0 => Ok(BakeDirectionFull::Averaged),
        1 => Ok(BakeDirectionFull::Shading),
        2 => Ok(BakeDirectionFull::Face),
        3 => Ok(BakeDirectionFull::FaceTag(r.str()?)),
        4 => Ok(BakeDirectionFull::Blend(r.f64()?)),
        k => Err(BakeError::invalid_arg(
            "invalid direction kind",
            format!("{{\"kind\":{k}}}"),
            None,
        )),
    }
}

fn decode_slot(r: &mut BinReader<'_>) -> Result<ResolvedSlotFull, BakeError> {
    Ok(ResolvedSlotFull {
        base_color: [r.f64()?, r.f64()?, r.f64()?, r.f64()?],
        roughness: r.f64()?,
        metallic: r.f64()?,
        emissive: [r.f64()?, r.f64()?, r.f64()?],
        material_id: [r.f64()?, r.f64()?, r.f64()?],
    })
}

fn decode_params(bytes: &[u8]) -> Result<(BakeParamsFull, Option<ResampleTextureFull>), BakeError> {
    let mut r = BinReader::new(bytes);
    let maps_len = r.u32()? as usize;
    let mut maps = Vec::with_capacity(maps_len);
    for _ in 0..maps_len {
        let code = r.u8()?;
        let kind = BakeMapKindFull::from_u8(code).ok_or_else(|| {
            BakeError::invalid_arg("invalid map kind", format!("{{\"kind\":{code}}}"), None)
        })?;
        maps.push(kind);
    }
    let target_vertex = r.u8()? != 0;
    let width = r.u32()? as usize;
    let height = r.u32()? as usize;
    let wrap_u = decode_wrap(&mut r)?;
    let wrap_v = decode_wrap(&mut r)?;
    let cage = decode_cage(&mut r)?;
    let direction = decode_direction(&mut r)?;
    let group_prefix = r.opt_str()?;
    let floater_tag = r.opt_str()?;
    let ov_count = r.u32()? as usize;
    let mut group_overrides = Vec::with_capacity(ov_count);
    for _ in 0..ov_count {
        let id = r.str()?;
        let ov_cage = if r.u8()? != 0 {
            Some(decode_cage(&mut r)?)
        } else {
            None
        };
        let ov_dir = if r.u8()? != 0 {
            Some(decode_direction(&mut r)?)
        } else {
            None
        };
        group_overrides.push(BakeGroupOverrideFull {
            id,
            cage: ov_cage,
            direction: ov_dir,
        });
    }
    let has_gutter = r.u8()? != 0;
    let gutter_val = r.u32()?;
    let gutter = if has_gutter { Some(gutter_val) } else { None };
    let protect_mip = r.u32()?;
    let samples = r.u32()? as usize;
    let filter_bspline = r.u8()? != 0;
    let raw_cage = r.u8()? != 0;

    let ao_rays = r.u32()? as usize;
    let ao_bias_deg = r.f64()?;
    let ao_distance = if r.u8()? != 0 { Some(r.f64()?) } else { let _ = r.f64()?; None };
    let ao_scope_all = r.u8()? != 0;
    let excl_len = r.u32()? as usize;
    let mut ao_exclude = Vec::with_capacity(excl_len);
    for _ in 0..excl_len {
        ao_exclude.push(r.str()?);
    }
    let ao_linear = r.u8()? != 0;
    let ao_floor = if r.u8()? != 0 { Some(r.f64()?) } else { let _ = r.f64()?; None };
    let ao_denoise = r.i32()?;

    let height_range = if r.u8()? != 0 {
        Some([r.f64()?, r.f64()?])
    } else {
        let _ = r.f64()?;
        let _ = r.f64()?;
        None
    };
    let position_sphere = r.u8()? != 0;
    let thickness_rays = r.u32()? as usize;
    let thickness_distance = if r.u8()? != 0 { Some(r.f64()?) } else { let _ = r.f64()?; None };
    let edge_wear_range = [r.f64()?, r.f64()?];
    let edge_wear_noise_scale = r.f64()?;
    let edge_wear_noise_amount = r.f64()?;
    let edge_wear_noise_seed = r.i32()?;
    let cavity_range = [r.f64()?, r.f64()?];

    let slot_count = r.u32()? as usize;
    let mut resolved_slots = Vec::with_capacity(slot_count);
    for _ in 0..slot_count {
        resolved_slots.push(decode_slot(&mut r)?);
    }
    let fallback_slot = decode_slot(&mut r)?;
    let resample = if r.u8()? != 0 {
        let rw = r.u32()? as usize;
        let rh = r.u32()? as usize;
        let data = r.take(rw * rh * 4)?.to_vec();
        Some(ResampleTextureFull {
            width: rw,
            height: rh,
            data,
        })
    } else {
        None
    };
    Ok((
        BakeParamsFull {
            maps,
            target_vertex,
            width,
            height,
            wrap_u,
            wrap_v,
            cage,
            direction,
            group_prefix,
            floater_tag,
            group_overrides,
            gutter,
            protect_mip,
            samples,
            filter_bspline,
            raw_cage,
            ao_rays,
            ao_bias_deg,
            ao_distance,
            ao_scope_all,
            ao_exclude,
            ao_linear,
            ao_floor,
            ao_denoise,
            height_range,
            position_sphere,
            thickness_rays,
            thickness_distance,
            edge_wear_range,
            edge_wear_noise_scale,
            edge_wear_noise_amount,
            edge_wear_noise_seed,
            cavity_range,
            resolved_slots,
            fallback_slot,
        },
        resample,
    ))
}

fn decode_overrides(bytes: &[u8]) -> Result<Vec<AnalyticOverride>, BakeError> {
    if bytes.is_empty() {
        return Ok(Vec::new());
    }
    let mut r = BinReader::new(bytes);
    let count = r.u32()? as usize;
    let mut out = Vec::with_capacity(count);
    for _ in 0..count {
        let texel = r.u32()?;
        let sub_s = r.u8()?;
        let point = [r.f64()?, r.f64()?, r.f64()?];
        let normal = [r.f64()?, r.f64()?, r.f64()?];
        let height = r.f64()?;
        out.push(AnalyticOverride {
            texel,
            sub_s,
            point,
            normal,
            height,
        });
    }
    Ok(out)
}

fn push_f64s(dst: &mut Vec<u8>, vals: &[f64]) {
    for &v in vals {
        dst.extend_from_slice(&v.to_le_bytes());
    }
}

fn push_f32s(dst: &mut Vec<u8>, vals: &[f32]) {
    for &v in vals {
        dst.extend_from_slice(&v.to_le_bytes());
    }
}

fn push_i32s(dst: &mut Vec<u8>, vals: &[i32]) {
    for &v in vals {
        dst.extend_from_slice(&v.to_le_bytes());
    }
}

fn fmt_group_reports_json(
    session: &FullBakeSession,
    counts: &[f64],
    findings_parts: &[&[f64]],
) -> String {
    let merged = merge_findings_full(findings_parts);
    let mut items = Vec::with_capacity(session.groups.len());
    for (k, g) in session.groups.iter().enumerate() {
        let c0 = k * GROUP_COUNTERS;
        let clips = clip_clusters_full(&merged, k as i32);
        let misses = miss_clusters_full(&merged, k as i32);
        let strays = stray_clusters_full(&merged, k as i32, &g.stray_info);
        let clips_json: Vec<String> = clips
            .iter()
            .map(|c| {
                format!(
                    "{{\"side\":{},\"samples\":{},\"worst\":{},\"bounds\":{{\"min\":{},\"max\":{}}},\"baseFaces\":{},\"baseFaceCount\":{},\"detailFaces\":{},\"detailFaceCount\":{}}}",
                    json_escape(c.side),
                    json_f64(c.samples),
                    json_f64(c.worst),
                    fmt_vec3(c.min),
                    fmt_vec3(c.max),
                    fmt_i32_array(&c.base_faces),
                    c.base_face_count,
                    fmt_i32_array(&c.detail_faces),
                    c.detail_face_count
                )
            })
            .collect();
        let misses_json: Vec<String> = misses
            .iter()
            .map(|c| {
                format!(
                    "{{\"samples\":{},\"worst\":{},\"bounds\":{{\"min\":{},\"max\":{}}},\"baseFaces\":{},\"baseFaceCount\":{},\"detailFaces\":{},\"detailFaceCount\":{}}}",
                    json_f64(c.samples),
                    json_f64(c.worst),
                    fmt_vec3(c.min),
                    fmt_vec3(c.max),
                    fmt_i32_array(&c.base_faces),
                    c.base_face_count,
                    fmt_i32_array(&c.detail_faces),
                    c.detail_face_count
                )
            })
            .collect();
        let strays_json: Vec<String> = strays
            .iter()
            .map(|c| {
                format!(
                    "{{\"part\":{},\"samples\":{},\"gap\":{},\"bounds\":{{\"min\":{},\"max\":{}}},\"baseFaces\":{},\"baseFaceCount\":{},\"detailFaces\":{},\"detailFaceCount\":{}}}",
                    c.part,
                    json_f64(c.samples),
                    json_f64(c.gap),
                    fmt_vec3(c.min),
                    fmt_vec3(c.max),
                    fmt_i32_array(&c.base_faces),
                    c.base_face_count,
                    fmt_i32_array(&c.detail_faces),
                    c.detail_face_count
                )
            })
            .collect();
        items.push(format!(
            "{{\"id\":{},\"offset\":{},\"maxRay\":{},\"branches\":{{\"cage\":{},\"base\":{},\"extended\":{},\"flat\":{}}},\"samples\":{},\"rayHits\":{},\"nearest\":{},\"clipped\":{},\"clipClusters\":[{}],\"missClusters\":[{}],\"stray\":{{\"parts\":{},\"gap\":{},\"samples\":{},\"clusters\":[{}]}},\"detailTriangles\":{},\"aoDistance\":{},\"thicknessDistance\":{},\"steepArea\":{}}}",
            json_escape(&g.id),
            json_f64(g.offset),
            json_f64(g.max_ray),
            json_f64(counts[c0 + 7]),
            json_f64(counts[c0 + 8]),
            json_f64(counts[c0 + 9]),
            json_f64(counts[c0 + 10]),
            json_f64(counts[c0]),
            json_f64(counts[c0 + 1]),
            json_f64(counts[c0 + 2]),
            json_f64(counts[c0 + 3]),
            clips_json.join(","),
            misses_json.join(","),
            g.stray_parts,
            json_f64(g.stray_gap),
            json_f64(counts[c0 + 4]),
            strays_json.join(","),
            g.triangles,
            json_f64(g.ao_distance),
            json_f64(g.thickness_distance),
            json_f64(g.steep)
        ));
    }
    format!("[{}]", items.join(","))
}

// ---- C-ABI Exports ----

#[no_mangle]
pub extern "C" fn mk_atlas_bleed_report(
    owner_ptr: u32,
    chart_ptr: u32,
    width: u32,
    height: u32,
    wrap_u: u32,
    wrap_v: u32,
    has_protect_mip: u32,
    protect_mip: u32,
) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let texels = (width as usize) * (height as usize);
        let owner = unsafe { read_i32_slice(owner_ptr, texels as u32) };
        let chart = unsafe { read_u8_slice(chart_ptr, texels as u32) };
        let grid = AtlasGrid {
            width,
            height,
            wrap_u: wrap_u != 0,
            wrap_v: wrap_v != 0,
        };
        let pm = if has_protect_mip != 0 {
            Some(protect_mip)
        } else {
            None
        };
        let rep = atlas_bleed_report(owner, chart, grid, pm);
        let json = format!(
            "{{\"levels\":{},\"protectMip\":{},\"protectedBleed\":{},\"pass\":{}}}",
            fmt_u32_array(&rep.levels),
            rep.protect_mip,
            rep.protected_bleed,
            if rep.pass { "true" } else { "false" }
        );
        rt.last_blob = json.into_bytes();
        Ok(0)
    })
}

#[no_mangle]
pub extern "C" fn mk_atlas_dilate_f64(
    width: u32,
    height: u32,
    wrap_u: u32,
    wrap_v: u32,
    gutter: u32,
    map_count: u32,
    cat_ptr: u32,
    bufs_f64_ptr: u32,
    covered_ptr: u32,
    owner_ptr: u32,
    frame_ptr: u32,
) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let texels = (width as usize) * (height as usize);
        let maps = map_count as usize;
        if texels == 0 || maps == 0 {
            return Ok(0);
        }
        let cat = unsafe { read_u8_slice(cat_ptr, map_count) };
        let all_bufs = unsafe {
            std::slice::from_raw_parts_mut(bufs_f64_ptr as *mut f64, maps * texels * 4)
        };
        let covered = unsafe { std::slice::from_raw_parts_mut(covered_ptr as *mut u8, texels) };
        let owner = unsafe { std::slice::from_raw_parts_mut(owner_ptr as *mut i32, texels) };
        let frame = unsafe { read_i32_slice(frame_ptr, texels as u32) };
        let stride = texels * 4;
        let mut buffers: Vec<AtlasBufferF64Mut<'_>> = Vec::with_capacity(maps);
        let mut rest = all_bufs;
        for m in 0..maps {
            let (head, tail) = rest.split_at_mut(stride);
            buffers.push(AtlasBufferF64Mut {
                data: head,
                categorical: cat[m] != 0,
            });
            rest = tail;
        }
        let grid = AtlasGrid {
            width,
            height,
            wrap_u: wrap_u != 0,
            wrap_v: wrap_v != 0,
        };
        dilate_atlas_f64(&mut buffers, covered, owner, frame, grid, gutter);
        Ok(0)
    })
}

fn format_cage_plan_json(plan: &CagePlanOutput) -> Vec<u8> {
    let groups_json: Vec<String> = plan
        .groups
        .iter()
        .map(|g| {
            format!(
                "{{\"id\":{},\"offset\":{},\"maxRay\":{},\"aoDistance\":{},\"thicknessDistance\":{},\"direction\":{},\"triangles\":{},\"steep\":{},\"strayParts\":{},\"strayGap\":{},\"strayInfo\":{},\"extendedReach\":{}}}",
                json_escape(&g.id),
                json_f64(g.offset),
                json_f64(g.max_ray),
                json_f64(g.ao_distance),
                json_f64(g.thickness_distance),
                fmt_direction(&g.direction),
                g.detail_triangles,
                json_f64(g.steep),
                g.stray_parts,
                json_f64(g.stray_gap),
                fmt_stray_info(&g.stray_info),
                json_f64(g.extended_reach)
            )
        })
        .collect();
    let json = format!(
        "{{\"diagonal\":{},\"heightRange\":[{},{}],\"positionBounds\":{{\"min\":{},\"max\":{}}},\"detailTriangles\":{},\"hardEdgesCount\":{},\"uvReady\":{},\"groups\":[{}]}}",
        json_f64(plan.diagonal),
        json_f64(plan.height_range[0]),
        json_f64(plan.height_range[1]),
        fmt_vec3(plan.position_min),
        fmt_vec3(plan.position_max),
        plan.detail_triangles,
        plan.hard_edges_count,
        if plan.uv_ready { "true" } else { "false" },
        groups_json.join(",")
    );
    json.into_bytes()
}

fn pack_prepared_session(session: FullBakeSession) -> Vec<u8> {
    let groups_json: Vec<String> = session
        .groups
        .iter()
        .map(|g| {
            format!(
                "{{\"id\":{},\"offset\":{},\"maxRay\":{},\"aoDistance\":{},\"thicknessDistance\":{},\"direction\":{},\"triangles\":{},\"steep\":{},\"strayParts\":{},\"strayGap\":{},\"strayInfo\":{},\"extendedReach\":{},\"mapLen\":{},\"solidMapLen\":{}}}",
                json_escape(&g.id),
                json_f64(g.offset),
                json_f64(g.max_ray),
                json_f64(g.ao_distance),
                json_f64(g.thickness_distance),
                fmt_direction(&g.direction),
                g.triangles,
                json_f64(g.steep),
                g.stray_parts,
                json_f64(g.stray_gap),
                fmt_stray_info(&g.stray_info),
                json_f64(g.extended_reach),
                g.map.len(),
                g.solid_map.len()
            )
        })
        .collect();

    // Pack binary arrays needed by WebGPU / PreparedBake:
    // [baseTriGroup i32][baseAveraged f64][baseShading f64][baseFace f64][baseTagged u8]
    // [hardSegments f64][detailFaceNormals f64][detailFloater u8][rays f64]
    // [atlasIslands i32][atlasCharts i32][group maps i32...][group solidMaps i32...]
    let mut payload = Vec::new();
    let base_tri_count = session.triangles.group.len();
    push_i32s(&mut payload, &session.triangles.group);
    push_f64s(&mut payload, &session.triangles.averaged);
    push_f64s(&mut payload, &session.triangles.shading);
    push_f64s(&mut payload, &session.triangles.face);
    payload.extend_from_slice(&session.triangles.tagged);
    let hard_seg_len = session.hard.as_ref().map_or(0, |h| h.segments.len());
    if let Some(ref h) = session.hard {
        push_f64s(&mut payload, &h.segments);
    }
    push_f64s(&mut payload, &session.detail_face_normals);
    payload.extend_from_slice(&session.detail_floater);
    push_f64s(&mut payload, &session.rays);
    let (islands_len, charts_len, tiles) = match &session.atlas {
        Some(a) => {
            push_i32s(&mut payload, &a.islands);
            push_i32s(&mut payload, &a.charts);
            (a.islands.len(), a.charts.len(), a.tiles)
        }
        None => (0, 0, 0),
    };
    for g in &session.groups {
        for &m in &g.map {
            payload.extend_from_slice(&(m as i32).to_le_bytes());
        }
        for &m in &g.solid_map {
            payload.extend_from_slice(&(m as i32).to_le_bytes());
        }
    }

    let hard_radius = session.hard.as_ref().map_or(0.0, |h| h.radius);
    let hard_count = session.hard.as_ref().map_or(0, |h| h.count());
    let detail_triangles = session.detail_triangles;
    let bvh_nodes = session.bvh_nodes;
    let init_work = session.init_work_units;
    let diagonal = session.diagonal;
    let eps = session.eps;
    let height_range = session.height_range;
    let position_min = session.position_min;
    let position_max = session.position_max;
    let rays_len = session.rays.len();
    let base_face_group_ids: Vec<String> = session
        .base_face_group
        .ids
        .iter()
        .map(|s| json_escape(s))
        .collect();

    let handle = BAKE_SESSIONS.with(|s| s.borrow_mut().insert(session));
    let json = format!(
        "{{\"handle\":{},\"workUnits\":{},\"bvhNodes\":{},\"diagonal\":{},\"eps\":{},\"heightRange\":[{},{}],\"positionBounds\":{{\"min\":{},\"max\":{}}},\"detailTriangles\":{},\"baseTriCount\":{},\"hardEdgesCount\":{},\"hardRadius\":{},\"hardSegLen\":{},\"raysLen\":{},\"islandsLen\":{},\"chartsLen\":{},\"tiles\":{},\"ids\":[{}],\"groups\":[{}]}}",
        handle.0,
        init_work,
        bvh_nodes,
        json_f64(diagonal),
        json_f64(eps),
        json_f64(height_range[0]),
        json_f64(height_range[1]),
        fmt_vec3(position_min),
        fmt_vec3(position_max),
        detail_triangles,
        base_tri_count,
        hard_count,
        json_f64(hard_radius),
        hard_seg_len,
        rays_len,
        islands_len,
        charts_len,
        tiles,
        base_face_group_ids.join(","),
        groups_json.join(",")
    );
    pack_json_and_payload(&json, &payload)
}

fn decode_bake_surfaces_and_params(
    r: &mut BinReader<'_>,
) -> Result<
    (
        Option<BakeSurfaceFull>,
        BakeSurfaceFull,
        BakeParamsFull,
        Option<ResampleTextureFull>,
    ),
    BakeError,
> {
    let base_surf_len = r.u32()? as usize;
    let base_surf_bytes = r.take(base_surf_len)?;
    let detail_surf_len = r.u32()? as usize;
    let detail_surf_bytes = r.take(detail_surf_len)?;
    let params_len = r.u32()? as usize;
    let params_bytes = r.take(params_len)?;
    let base_surf = decode_surface(base_surf_bytes)?;
    let detail_surf = decode_surface(detail_surf_bytes)?.ok_or_else(|| {
        BakeError::invalid_arg("detail surface is required", "{}".to_string(), None)
    })?;
    let (params, resample) = decode_params(params_bytes)?;
    Ok((base_surf, detail_surf, params, resample))
}

#[no_mangle]
pub extern "C" fn mk_bake_cage_plan_full(
    base_fxem_ptr: u32,
    base_fxem_len: u32,
    detail_fxem_ptr: u32,
    detail_fxem_len: u32,
    base_surf_ptr: u32,
    base_surf_len: u32,
    detail_surf_ptr: u32,
    detail_surf_len: u32,
    params_ptr: u32,
    params_len: u32,
) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let base_fxem = unsafe { read_u8_slice(base_fxem_ptr, base_fxem_len) };
        let detail_fxem = unsafe { read_u8_slice(detail_fxem_ptr, detail_fxem_len) };
        let base_surf_bytes = unsafe { read_u8_slice(base_surf_ptr, base_surf_len) };
        let detail_surf_bytes = unsafe { read_u8_slice(detail_surf_ptr, detail_surf_len) };
        let params_bytes = unsafe { read_u8_slice(params_ptr, params_len) };
        let run = || -> Result<Vec<u8>, BakeError> {
            let base_surf = decode_surface(base_surf_bytes)?;
            let detail_surf = decode_surface(detail_surf_bytes)?.ok_or_else(|| {
                BakeError::invalid_arg("detail surface is required", "{}".to_string(), None)
            })?;
            let (params, _) = decode_params(params_bytes)?;
            let plan = FullBakeSession::build_cage_plan(
                base_fxem,
                detail_fxem,
                base_surf,
                detail_surf,
                &params,
            )?;
            Ok(format_cage_plan_json(&plan))
        };
        match run() {
            Ok(blob) => {
                rt.last_blob = blob;
                Ok(0)
            }
            Err(be) => {
                rt.last_blob = serialize_err(&be);
                Ok(1)
            }
        }
    })
}

fn run_bake_cage_plan_meshes(base_handle: u64, detail_handle: u64, config: &[u8]) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let outcome = {
            let base_mesh = rt.mesh(base_handle)?;
            let detail_mesh = rt.mesh(detail_handle)?;
            let mut r = BinReader::new(config);
            decode_bake_surfaces_and_params(&mut r).and_then(
                |(base_surf, detail_surf, params, _)| {
                    let plan = FullBakeSession::build_cage_plan_meshes(
                        base_mesh,
                        detail_mesh,
                        base_surf,
                        detail_surf,
                        &params,
                    )?;
                    Ok(format_cage_plan_json(&plan))
                },
            )
        };
        match outcome {
            Ok(blob) => {
                rt.last_blob = blob;
                Ok(0)
            }
            Err(be) => {
                rt.last_blob = serialize_err(&be);
                Ok(1)
            }
        }
    })
}

/// Build a full-contract bake cage plan directly from retained `EditMesh` handles (zero FXEM roundtrip).
/// Config layout: `[u32 base_surf_len][base_surf][u32 detail_surf_len][detail_surf][u32 params_len][params]`.
#[no_mangle]
pub extern "C" fn mk_bake_cage_plan_meshes(
    base_handle: u64,
    detail_handle: u64,
    config_ptr: u32,
    config_len: u32,
) -> i32 {
    run_bake_cage_plan_meshes(base_handle, detail_handle, unsafe {
        read_u8_slice(config_ptr, config_len)
    })
}

#[no_mangle]
pub extern "C" fn mk_bake_prepare_full(
    base_fxem_ptr: u32,
    base_fxem_len: u32,
    detail_fxem_ptr: u32,
    detail_fxem_len: u32,
    base_surf_ptr: u32,
    base_surf_len: u32,
    detail_surf_ptr: u32,
    detail_surf_len: u32,
    params_ptr: u32,
    params_len: u32,
    budget_limit: u32,
) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let base_fxem = unsafe { read_u8_slice(base_fxem_ptr, base_fxem_len) };
        let detail_fxem = unsafe { read_u8_slice(detail_fxem_ptr, detail_fxem_len) };
        let base_surf_bytes = unsafe { read_u8_slice(base_surf_ptr, base_surf_len) };
        let detail_surf_bytes = unsafe { read_u8_slice(detail_surf_ptr, detail_surf_len) };
        let params_bytes = unsafe { read_u8_slice(params_ptr, params_len) };
        let run = || -> Result<Vec<u8>, BakeError> {
            let base_surf = decode_surface(base_surf_bytes)?;
            let detail_surf = decode_surface(detail_surf_bytes)?.ok_or_else(|| {
                BakeError::invalid_arg("detail surface is required", "{}".to_string(), None)
            })?;
            let (params, resample) = decode_params(params_bytes)?;
            let session = FullBakeSession::prepare(
                base_fxem,
                detail_fxem,
                base_surf,
                detail_surf,
                resample,
                params,
                budget_limit as u64,
            )?;
            Ok(pack_prepared_session(session))
        };
        match run() {
            Ok(blob) => {
                rt.last_blob = blob;
                Ok(0)
            }
            Err(be) => {
                rt.last_blob = serialize_err(&be);
                Ok(1)
            }
        }
    })
}

fn run_bake_prepare_meshes(base_handle: u64, detail_handle: u64, config: &[u8]) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let outcome = {
            let base_mesh = rt.mesh(base_handle)?;
            let detail_mesh = rt.mesh(detail_handle)?;
            let mut r = BinReader::new(config);
            r.u32().and_then(|budget_limit| {
                let (base_surf, detail_surf, params, resample) =
                    decode_bake_surfaces_and_params(&mut r)?;
                let session = FullBakeSession::prepare_meshes(
                    base_mesh,
                    detail_mesh,
                    base_surf,
                    detail_surf,
                    resample,
                    params,
                    budget_limit as u64,
                )?;
                Ok(pack_prepared_session(session))
            })
        };
        match outcome {
            Ok(blob) => {
                rt.last_blob = blob;
                Ok(0)
            }
            Err(be) => {
                rt.last_blob = serialize_err(&be);
                Ok(1)
            }
        }
    })
}

/// Prepare a full-contract bake session directly from retained `EditMesh` handles (zero FXEM roundtrip).
/// Config layout: `[u32 budget_limit][u32 base_surf_len][base_surf][u32 detail_surf_len][detail_surf][u32 params_len][params]`.
#[no_mangle]
pub extern "C" fn mk_bake_prepare_meshes(
    base_handle: u64,
    detail_handle: u64,
    config_ptr: u32,
    config_len: u32,
) -> i32 {
    run_bake_prepare_meshes(base_handle, detail_handle, unsafe {
        read_u8_slice(config_ptr, config_len)
    })
}

#[no_mangle]
pub extern "C" fn mk_bake_dispose_full(handle: u64) -> i32 {
    BAKE_SESSIONS.with(|s| {
        s.borrow_mut().remove(Handle(handle));
    });
    0
}

#[no_mangle]
pub extern "C" fn mk_bake_set_base_tangent_full(
    handle: u64,
    tangent_ptr: u32,
    tangent_len: u32,
) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let src = if tangent_len == 0 {
            &[]
        } else {
            unsafe { std::slice::from_raw_parts(tangent_ptr as *const f32, tangent_len as usize) }
        };
        let ok = BAKE_SESSIONS.with(|s| {
            let mut borrow = s.borrow_mut();
            let Some(session) = borrow.get_mut(Handle(handle)) else {
                return false;
            };
            let Some(ref mut atlas) = session.atlas else {
                return false;
            };
            if atlas.surface.tangent.len() != src.len() {
                return false;
            }
            for (dst, &v) in atlas.surface.tangent.iter_mut().zip(src.iter()) {
                *dst = v as f64;
            }
            true
        });
        Ok(if ok { 0 } else { -1 })
    })
}

fn run_bake_rows_full(
    handle: u64,
    rows: &[u32],
    budget_limit: u64,
    analytic_enabled: bool,
    analytic_need_ray: bool,
    ov_bytes: &[u8],
    want_occlusion_groups: bool,
) -> Result<Vec<u8>, BakeError> {
    BAKE_SESSIONS.with(|s| -> Result<Vec<u8>, BakeError> {
        let borrow = s.borrow();
        let session = borrow.get(Handle(handle)).ok_or_else(|| {
            BakeError::invalid_arg("invalid bake session handle", "{}".to_string(), None)
        })?;
        let overrides = decode_overrides(ov_bytes)?;
        let out = session.bake_rows(
            rows,
            budget_limit,
            analytic_enabled,
            analytic_need_ray,
            &overrides,
            want_occlusion_groups,
        )?;
        let texels = out.weight.len();
        let mut payload = Vec::new();
        for sum in &out.sums {
            push_f64s(&mut payload, sum);
        }
        push_f64s(&mut payload, &out.weight);
        push_i32s(&mut payload, &out.island);
        push_f64s(&mut payload, &out.point);
        push_f64s(&mut payload, &out.normal);
        push_f64s(&mut payload, &out.hits);
        push_f64s(&mut payload, &out.counts);
        push_f64s(&mut payload, &out.findings);
        push_i32s(&mut payload, &out.occlusion_groups);
        let json = format!(
            "{{\"texels\":{},\"mapCount\":{},\"pointLen\":{},\"normalLen\":{},\"hitsLen\":{},\"countsLen\":{},\"findingsLen\":{},\"occLen\":{},\"stack\":{},\"workUnits\":{}}}",
            texels,
            out.sums.len(),
            out.point.len(),
            out.normal.len(),
            out.hits.len(),
            out.counts.len(),
            out.findings.len(),
            out.occlusion_groups.len(),
            fmt_f64_array(&out.stack),
            out.work_units
        );
        Ok(pack_json_and_payload(&json, &payload))
    })
}

#[no_mangle]
pub extern "C" fn mk_bake_rows_full(
    handle: u64,
    rows_ptr: u32,
    rows_len: u32,
    budget_limit: u32,
    analytic_enabled: u32,
    analytic_need_ray: u32,
    overrides_ptr: u32,
    overrides_len: u32,
    want_occlusion_groups: u32,
) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let rows = unsafe { read_u32_slice(rows_ptr, rows_len) };
        let ov_bytes = unsafe { read_u8_slice(overrides_ptr, overrides_len) };
        let res = run_bake_rows_full(
            handle,
            rows,
            budget_limit as u64,
            analytic_enabled != 0,
            analytic_need_ray != 0,
            ov_bytes,
            want_occlusion_groups != 0,
        );
        match res {
            Ok(blob) => {
                rt.last_blob = blob;
                Ok(0)
            }
            Err(be) => {
                rt.last_blob = serialize_err(&be);
                Ok(1)
            }
        }
    })
}

#[no_mangle]
pub extern "C" fn mk_bake_vertices_full(handle: u64, budget_limit: u32) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let res = BAKE_SESSIONS.with(|s| -> Result<Vec<u8>, BakeError> {
            let borrow = s.borrow();
            let session = borrow.get(Handle(handle)).ok_or_else(|| {
                BakeError::invalid_arg("invalid bake session handle", "{}".to_string(), None)
            })?;
            let out = session.bake_vertices(budget_limit as u64)?;
            let mut payload = Vec::new();
            for v in &out.values {
                push_f32s(&mut payload, v);
            }
            let findings_slice: [&[f64]; 1] = [&out.findings];
            let groups_json = fmt_group_reports_json(session, &out.counts, &findings_slice);
            let floats_per_map = out.values.first().map_or(0, |v| v.len());
            let json = format!(
                "{{\"covered\":{},\"curvatureRange\":{},\"mapCount\":{},\"floatsPerMap\":{},\"workUnits\":{},\"groups\":{}}}",
                out.covered,
                json_f64(out.curvature_range),
                out.values.len(),
                floats_per_map,
                out.work_units,
                groups_json
            );
            Ok(pack_json_and_payload(&json, &payload))
        });
        match res {
            Ok(blob) => {
                rt.last_blob = blob;
                Ok(0)
            }
            Err(be) => {
                rt.last_blob = serialize_err(&be);
                Ok(1)
            }
        }
    })
}

#[no_mangle]
pub extern "C" fn mk_bake_finish_texture_full(
    handle: u64,
    eval_params_ptr: u32,
    eval_params_len: u32,
    payload_ptr: u32,
    payload_len: u32,
) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let eval_bytes = unsafe { read_u8_slice(eval_params_ptr, eval_params_len) };
        let payload_bytes = unsafe { read_u8_slice(payload_ptr, payload_len) };
        let res = BAKE_SESSIONS.with(|s| -> Result<Vec<u8>, BakeError> {
            let borrow = s.borrow();
            let session = borrow.get(Handle(handle)).ok_or_else(|| {
                BakeError::invalid_arg("invalid bake session handle", "{}".to_string(), None)
            })?;
            let eval_override = if eval_bytes.is_empty() {
                None
            } else {
                Some(decode_params(eval_bytes)?.0)
            };
            let params = eval_override.as_ref().unwrap_or(&session.params);
            let mut r = BinReader::new(payload_bytes);
            let height_range = [r.f64()?, r.f64()?];
            let position_min = [r.f64()?, r.f64()?, r.f64()?];
            let position_max = [r.f64()?, r.f64()?, r.f64()?];
            let texels = r.u32()? as usize;
            let map_count = r.u32()? as usize;
            let has_filtered = r.u8()? != 0;
            let mut sums = Vec::with_capacity(map_count);
            for _ in 0..map_count {
                if has_filtered {
                    sums.push(Vec::new());
                } else {
                    sums.push(r.f64_vec(texels * 4)?);
                }
            }
            let filtered_override = if has_filtered {
                let mut flt = Vec::with_capacity(map_count);
                for _ in 0..map_count {
                    flt.push(r.f32_vec(texels * 4)?);
                }
                Some(flt)
            } else {
                None
            };
            let weight = r.f64_vec(texels)?;
            let island = r.i32_vec(texels)?;
            let point_len = r.u32()? as usize;
            let point_sum = r.f64_vec(point_len)?;
            let normal_len = r.u32()? as usize;
            let normal_sum = r.f64_vec(normal_len)?;
            let hits_len = r.u32()? as usize;
            let hits = r.f64_vec(hits_len)?;

            let out = session.finish_texture(
                params,
                height_range,
                position_min,
                position_max,
                sums,
                &weight,
                &island,
                &point_sum,
                &normal_sum,
                &hits,
                filtered_override,
            )?;
            let mut out_payload = Vec::new();
            for v in &out.values {
                push_f32s(&mut out_payload, v);
            }
            let json = format!(
                "{{\"covered\":{},\"curvatureRange\":{},\"bleed\":{},\"mapCount\":{},\"floatsPerMap\":{}}}",
                out.covered,
                json_f64(out.curvature_range),
                fmt_u32_array(&out.bleed),
                out.values.len(),
                texels * 4
            );
            Ok(pack_json_and_payload(&json, &out_payload))
        });
        match res {
            Ok(blob) => {
                rt.last_blob = blob;
                Ok(0)
            }
            Err(be) => {
                rt.last_blob = serialize_err(&be);
                Ok(1)
            }
        }
    })
}

#[no_mangle]
pub extern "C" fn mk_bake_cluster_findings_full(
    handle: u64,
    counts_ptr: u32,
    counts_len: u32,
    findings_ptr: u32,
    findings_len: u32,
) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let counts = unsafe { read_f64_slice(counts_ptr, counts_len) };
        let findings = unsafe { read_f64_slice(findings_ptr, findings_len) };
        let res = BAKE_SESSIONS.with(|s| -> Result<Vec<u8>, BakeError> {
            let borrow = s.borrow();
            let session = borrow.get(Handle(handle)).ok_or_else(|| {
                BakeError::invalid_arg("invalid bake session handle", "{}".to_string(), None)
            })?;
            let parts: [&[f64]; 1] = [findings];
            let json = fmt_group_reports_json(session, counts, &parts);
            Ok(json.into_bytes())
        });
        match res {
            Ok(blob) => {
                rt.last_blob = blob;
                Ok(0)
            }
            Err(be) => {
                rt.last_blob = serialize_err(&be);
                Ok(1)
            }
        }
    })
}

#[no_mangle]
pub extern "C" fn mk_bake_encode_maps_full(
    payload_ptr: u32,
    payload_len: u32,
) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let bytes = unsafe { read_u8_slice(payload_ptr, payload_len) };
        let run = || -> Result<Vec<u8>, BakeError> {
            let mut r = BinReader::new(bytes);
            let map_count = r.u32()? as usize;
            let mut maps = Vec::with_capacity(map_count);
            for _ in 0..map_count {
                let code = r.u8()?;
                maps.push(BakeMapKindFull::from_u8(code).ok_or_else(|| {
                    BakeError::invalid_arg("invalid map kind", format!("{{\"kind\":{code}}}"), None)
                })?);
            }
            let count = r.u32()? as usize;
            let enc = EncodeParams {
                height_range: [r.f64()?, r.f64()?],
                position_min: [r.f64()?, r.f64()?, r.f64()?],
                position_max: [r.f64()?, r.f64()?, r.f64()?],
                edge_wear_range: [r.f64()?, r.f64()?],
                edge_wear_noise_amount: r.f64()?,
                cavity_range: [r.f64()?, r.f64()?],
                fallback_slot: decode_slot(&mut r)?,
            };
            let weight = r.f64_vec(count)?;
            let mut values = Vec::with_capacity(map_count);
            for _ in 0..map_count {
                values.push(r.f32_vec(count * 4)?);
            }
            let range = encode_maps_f32(&maps, &mut values, &weight, &enc);
            let mut out_payload = Vec::with_capacity(map_count * count * 16);
            for v in &values {
                push_f32s(&mut out_payload, v);
            }
            let json = format!("{{\"curvatureRange\":{}}}", json_f64(range));
            Ok(pack_json_and_payload(&json, &out_payload))
        };
        match run() {
            Ok(blob) => {
                rt.last_blob = blob;
                Ok(0)
            }
            Err(be) => {
                rt.last_blob = serialize_err(&be);
                Ok(1)
            }
        }
    })
}

#[no_mangle]
pub extern "C" fn mk_bake_probe_batch_full(
    handle: u64,
    queries_ptr: u32,
    queries_len: u32,
    budget_limit: u32,
) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let bytes = unsafe { read_u8_slice(queries_ptr, queries_len) };
        let res = BAKE_SESSIONS.with(|s| -> Result<Vec<u8>, BakeError> {
            let borrow = s.borrow();
            let session = borrow.get(Handle(handle)).ok_or_else(|| {
                BakeError::invalid_arg("invalid bake session handle", "{}".to_string(), None)
            })?;
            let mut r = BinReader::new(bytes);
            let n = r.u32()? as usize;
            let mut queries = Vec::with_capacity(n);
            for _ in 0..n {
                let p = [r.f64()?, r.f64()?, r.f64()?];
                let normal = [r.f64()?, r.f64()?, r.f64()?];
                let cage = [r.f64()?, r.f64()?, r.f64()?];
                let group = r.u32()? as usize;
                let averaged = r.u8()? != 0;
                queries.push(ProbeQuery {
                    p,
                    n: normal,
                    cage,
                    group,
                    averaged,
                });
            }
            let (results, work_units) = session.probe_batch(&queries, budget_limit as u64)?;
            // 12 f64s per result: point(3), normal(3), height(1), hit(1), hasFacet(1), facet(3)
            let mut payload = Vec::with_capacity(results.len() * 12 * 8);
            for res in &results {
                push_f64s(&mut payload, &res.point);
                push_f64s(&mut payload, &res.normal);
                push_f64s(
                    &mut payload,
                    &[
                        res.height,
                        if res.hit { 1.0 } else { 0.0 },
                        if res.has_facet { 1.0 } else { 0.0 },
                    ],
                );
                push_f64s(&mut payload, &res.facet);
            }
            let json = format!("{{\"count\":{},\"workUnits\":{}}}", results.len(), work_units);
            Ok(pack_json_and_payload(&json, &payload))
        });
        match res {
            Ok(blob) => {
                rt.last_blob = blob;
                Ok(0)
            }
            Err(be) => {
                rt.last_blob = serialize_err(&be);
                Ok(1)
            }
        }
    })
}

#[no_mangle]
pub extern "C" fn mk_bake_stack_sample_full(
    handle: u64,
    query_f64_ptr: u32,
    out_f64_ptr: u32,
) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let q = unsafe { read_f64_slice(query_f64_ptr, 15) };
        let out = unsafe { std::slice::from_raw_parts_mut(out_f64_ptr as *mut f64, 4) };
        let ok = BAKE_SESSIONS.with(|s| {
            let borrow = s.borrow();
            let Some(session) = borrow.get(Handle(handle)) else {
                return false;
            };
            let mut visits = 0u64;
            let (n, h) = session.stack_sample(
                [q[0], q[1], q[2]],
                [q[3], q[4], q[5]],
                [q[6], q[7], q[8]],
                [q[9], q[10], q[11]],
                q[12],
                q[13] as usize,
                q[14] != 0.0,
                &mut visits,
            );
            out[0] = n[0];
            out[1] = n[1];
            out[2] = n[2];
            out[3] = h;
            true
        });
        Ok(if ok { 0 } else { -1 })
    })
}

#[no_mangle]
pub extern "C" fn mk_bake_raster_analytic_full(
    handle: u64,
    rows_ptr: u32,
    rows_len: u32,
    active_ptr: u32,
    active_len: u32,
) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let rows = unsafe { read_u32_slice(rows_ptr, rows_len) };
        let active = unsafe { read_u8_slice(active_ptr, active_len) };
        let res = BAKE_SESSIONS.with(|s| -> Result<Vec<u8>, BakeError> {
            let borrow = s.borrow();
            let session = borrow.get(Handle(handle)).ok_or_else(|| {
                BakeError::invalid_arg("invalid bake session handle", "{}".to_string(), None)
            })?;
            let list = session.raster_analytic_subsamples(rows, active)?;
            // Per item: [tri u32][group i32][texel u32][sub_s u8][averaged u8][pad u16] + 12 f64s (w0,w1,w2, pos3, nrm3, ray3)
            let mut payload = Vec::with_capacity(list.len() * (16 + 12 * 8));
            for item in &list {
                payload.extend_from_slice(&item.tri.to_le_bytes());
                payload.extend_from_slice(&item.group.to_le_bytes());
                payload.extend_from_slice(&item.texel.to_le_bytes());
                payload.push(item.sub_s);
                payload.push(if item.averaged { 1 } else { 0 });
                payload.extend_from_slice(&[0u8, 0u8]);
                push_f64s(&mut payload, &[item.w0, item.w1, item.w2]);
                push_f64s(&mut payload, &item.pos);
                push_f64s(&mut payload, &item.nrm);
                push_f64s(&mut payload, &item.ray);
            }
            let json = format!("{{\"count\":{}}}", list.len());
            Ok(pack_json_and_payload(&json, &payload))
        });
        match res {
            Ok(blob) => {
                rt.last_blob = blob;
                Ok(0)
            }
            Err(be) => {
                rt.last_blob = serialize_err(&be);
                Ok(1)
            }
        }
    })
}

#[no_mangle]
pub extern "C" fn mk_bake_correspond_full(
    handle: u64,
    budget_limit: u32,
    analytic_enabled: u32,
    analytic_need_ray: u32,
    overrides_ptr: u32,
    overrides_len: u32,
) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let ov_bytes = unsafe { read_u8_slice(overrides_ptr, overrides_len) };
        let res = BAKE_SESSIONS.with(|s| -> Result<Vec<u8>, BakeError> {
            let mut borrow = s.borrow_mut();
            let session = borrow.get_mut(Handle(handle)).ok_or_else(|| {
                BakeError::invalid_arg("invalid bake session handle", "{}".to_string(), None)
            })?;
            let overrides = decode_overrides(ov_bytes)?;
            let work_units = session.correspond(
                budget_limit as u64,
                analytic_enabled != 0,
                analytic_need_ray != 0,
                &overrides,
            )?;
            let corr = session.correspondence.as_ref().unwrap();
            let findings_slice: [&[f64]; 1] = [&corr.findings];
            let groups_json = fmt_group_reports_json(session, &corr.counts, &findings_slice);
            let json = format!(
                "{{\"covered\":{},\"count\":{},\"workUnits\":{},\"stack\":{},\"counts\":{},\"groups\":{}}}",
                corr.covered,
                corr.count,
                work_units,
                fmt_f64_array(&corr.stack),
                fmt_f64_array(&corr.counts),
                groups_json
            );
            Ok(json.into_bytes())
        });
        match res {
            Ok(blob) => {
                rt.last_blob = blob;
                Ok(0)
            }
            Err(be) => {
                rt.last_blob = serialize_err(&be);
                Ok(1)
            }
        }
    })
}

#[no_mangle]
pub extern "C" fn mk_bake_eval_full(
    handle: u64,
    eval_params_ptr: u32,
    eval_params_len: u32,
    budget_limit: u32,
) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let eval_bytes = unsafe { read_u8_slice(eval_params_ptr, eval_params_len) };
        let res = BAKE_SESSIONS.with(|s| -> Result<Vec<u8>, BakeError> {
            let borrow = s.borrow();
            let session = borrow.get(Handle(handle)).ok_or_else(|| {
                BakeError::invalid_arg("invalid bake session handle", "{}".to_string(), None)
            })?;
            let (eval_params, resample) = decode_params(eval_bytes)?;
            let (out, work_units, height_range, pos_min, pos_max) = session.evaluate_correspondence(
                &eval_params,
                resample.as_ref(),
                budget_limit as u64,
            )?;
            let corr = session.correspondence.as_ref().unwrap();
            let findings_slice: [&[f64]; 1] = [&corr.findings];
            let groups_json = fmt_group_reports_json(session, &corr.counts, &findings_slice);
            let texels = eval_params.width * eval_params.height;
            let mut payload = Vec::with_capacity(out.values.len() * texels * 16);
            for v in &out.values {
                push_f32s(&mut payload, v);
            }
            let json = format!(
                "{{\"covered\":{},\"curvatureRange\":{},\"bleed\":{},\"mapCount\":{},\"floatsPerMap\":{},\"workUnits\":{},\"heightRange\":[{},{}],\"positionBounds\":{{\"min\":{},\"max\":{}}},\"stack\":{},\"counts\":{},\"groups\":{}}}",
                out.covered,
                json_f64(out.curvature_range),
                fmt_u32_array(&out.bleed),
                out.values.len(),
                texels * 4,
                work_units,
                json_f64(height_range[0]),
                json_f64(height_range[1]),
                fmt_vec3(pos_min),
                fmt_vec3(pos_max),
                fmt_f64_array(&corr.stack),
                fmt_f64_array(&corr.counts),
                groups_json
            );
            Ok(pack_json_and_payload(&json, &payload))
        });
        match res {
            Ok(blob) => {
                rt.last_blob = blob;
                Ok(0)
            }
            Err(be) => {
                rt.last_blob = serialize_err(&be);
                Ok(1)
            }
        }
    })
}

#[no_mangle]
pub extern "C" fn mk_bake_run_full(
    base_fxem_ptr: u32,
    base_fxem_len: u32,
    detail_fxem_ptr: u32,
    detail_fxem_len: u32,
    base_surf_ptr: u32,
    base_surf_len: u32,
    detail_surf_ptr: u32,
    detail_surf_len: u32,
    params_ptr: u32,
    params_len: u32,
    budget_limit: u32,
) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let base_fxem = unsafe { read_u8_slice(base_fxem_ptr, base_fxem_len) };
        let detail_fxem = unsafe { read_u8_slice(detail_fxem_ptr, detail_fxem_len) };
        let base_surf_bytes = unsafe { read_u8_slice(base_surf_ptr, base_surf_len) };
        let detail_surf_bytes = unsafe { read_u8_slice(detail_surf_ptr, detail_surf_len) };
        let params_bytes = unsafe { read_u8_slice(params_ptr, params_len) };
        let run = || -> Result<Vec<u8>, BakeError> {
            let base_surf = decode_surface(base_surf_bytes)?;
            let detail_surf = decode_surface(detail_surf_bytes)?.ok_or_else(|| {
                BakeError::invalid_arg("detail surface is required", "{}".to_string(), None)
            })?;
            let (params, resample) = decode_params(params_bytes)?;
            let budget = budget_limit as u64;
            let session = FullBakeSession::prepare(
                base_fxem,
                detail_fxem,
                base_surf,
                detail_surf,
                resample,
                params,
                budget,
            )?;
            let remaining = budget.saturating_sub(session.init_work_units);
            let hard_edges = session.hard.as_ref().map_or(0, |h| h.count());
            let base_tris = session
                .atlas
                .as_ref()
                .map_or(0, |a| a.surface.indices.len() / 3);
            if session.params.target_vertex {
                let vout = session.bake_vertices(remaining)?;
                let findings_slice: [&[f64]; 1] = [&vout.findings];
                let groups_json = fmt_group_reports_json(&session, &vout.counts, &findings_slice);
                let floats_per_map = vout.values.first().map_or(0, |v| v.len());
                let mut payload = Vec::with_capacity(vout.values.len() * floats_per_map * 4);
                for v in &vout.values {
                    push_f32s(&mut payload, v);
                }
                let json = format!(
                    "{{\"covered\":{},\"curvatureRange\":{},\"bleed\":[],\"mapCount\":{},\"floatsPerMap\":{},\"workUnits\":{},\"bvhNodes\":{},\"detailTriangles\":{},\"baseTriangles\":{},\"hardEdges\":{},\"heightRange\":[{},{}],\"positionBounds\":{{\"min\":{},\"max\":{}}},\"stack\":[0,0,0,-1,-1,0,0,-1],\"groups\":{}}}",
                    vout.covered,
                    json_f64(vout.curvature_range),
                    vout.values.len(),
                    floats_per_map,
                    session.init_work_units + vout.work_units,
                    session.bvh_nodes,
                    session.detail_triangles,
                    base_tris,
                    hard_edges,
                    json_f64(session.height_range[0]),
                    json_f64(session.height_range[1]),
                    fmt_vec3(session.position_min),
                    fmt_vec3(session.position_max),
                    groups_json
                );
                return Ok(pack_json_and_payload(&json, &payload));
            }
            let tile_rows = (session.params.height + BAKE_TILE - 1) / BAKE_TILE;
            let all_rows: Vec<u32> = (0..tile_rows as u32).collect();
            let rout = session.bake_rows(&all_rows, remaining, false, false, &[], false)?;
            let fout = session.finish_texture(
                &session.params,
                session.height_range,
                session.position_min,
                session.position_max,
                rout.sums,
                &rout.weight,
                &rout.island,
                &rout.point,
                &rout.normal,
                &rout.hits,
                None,
            )?;
            let findings_slice: [&[f64]; 1] = [&rout.findings];
            let groups_json = fmt_group_reports_json(&session, &rout.counts, &findings_slice);
            let texels = session.params.width * session.params.height;
            let mut payload = Vec::with_capacity(fout.values.len() * texels * 16);
            for v in &fout.values {
                push_f32s(&mut payload, v);
            }
            let json = format!(
                "{{\"covered\":{},\"curvatureRange\":{},\"bleed\":{},\"mapCount\":{},\"floatsPerMap\":{},\"workUnits\":{},\"bvhNodes\":{},\"detailTriangles\":{},\"baseTriangles\":{},\"hardEdges\":{},\"heightRange\":[{},{}],\"positionBounds\":{{\"min\":{},\"max\":{}}},\"stack\":{},\"groups\":{}}}",
                fout.covered,
                json_f64(fout.curvature_range),
                fmt_u32_array(&fout.bleed),
                fout.values.len(),
                texels * 4,
                session.init_work_units + rout.work_units,
                session.bvh_nodes,
                session.detail_triangles,
                base_tris,
                hard_edges,
                json_f64(session.height_range[0]),
                json_f64(session.height_range[1]),
                fmt_vec3(session.position_min),
                fmt_vec3(session.position_max),
                fmt_f64_array(&rout.stack),
                groups_json
            );
            Ok(pack_json_and_payload(&json, &payload))
        };
        match run() {
            Ok(blob) => {
                rt.last_blob = blob;
                Ok(0)
            }
            Err(be) => {
                rt.last_blob = serialize_err(&be);
                Ok(1)
            }
        }
    })
}

#[no_mangle]
pub extern "C" fn mk_bake_raster_active_full(session_handle: u64) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let res = BAKE_SESSIONS.with(|s| -> Result<Vec<u8>, BakeError> {
            let borrow = s.borrow();
            let session = borrow.get(Handle(session_handle)).ok_or_else(|| {
                BakeError::invalid_arg("invalid bake session handle", "{}".to_string(), None)
            })?;
            let out = session.raster_active_for_gpu()?;
            let texels = out.weight.len();
            let json = format!(
                "{{\"activeCount\":{},\"texels\":{},\"stack\":{{\"samples\":{},\"conflicts\":{},\"maxAngle\":{},\"maxHeight\":{},\"face\":{}}},\"handedness\":{{\"samples\":{},\"face\":{}}}}}",
                out.active_count,
                texels,
                out.stack.samples,
                out.stack.conflicts,
                json_f64(out.stack.max_angle),
                json_f64(out.stack.max_height),
                out.stack.face,
                out.handedness.samples,
                out.handedness.face,
            );
            let jb = json.as_bytes();
            let pad = (4 - (jb.len() & 3)) & 3;
            let payload_bytes = out.active_words.len() * 4 + texels * 4 + out.island.len() * 4;
            let mut blob = Vec::with_capacity(4 + jb.len() + pad + payload_bytes);
            blob.extend_from_slice(&(jb.len() as u32).to_le_bytes());
            blob.extend_from_slice(jb);
            blob.resize(blob.len() + pad, 0);
            for &w in &out.active_words {
                blob.extend_from_slice(&w.to_le_bytes());
            }
            for &w in &out.weight {
                blob.extend_from_slice(&(w as f32).to_le_bytes());
            }
            push_i32s(&mut blob, &out.island);
            Ok(blob)
        });
        match res {
            Ok(blob) => {
                rt.last_blob = blob;
                Ok(0)
            }
            Err(be) => {
                rt.last_blob = serialize_err(&be);
                Ok(1)
            }
        }
    })
}

#[no_mangle]
pub extern "C" fn mk_bake_base_rays_full(
    session_handle: u64,
    samples_ptr: u32,
    sample_count: u32,
) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let count = sample_count as usize;
        let bytes = unsafe { read_u8_slice(samples_ptr, sample_count.saturating_mul(24)) };
        let res = BAKE_SESSIONS.with(|s| -> Result<Vec<u8>, BakeError> {
            let borrow = s.borrow();
            let session = borrow.get(Handle(session_handle)).ok_or_else(|| {
                BakeError::invalid_arg("invalid bake session handle", "{}".to_string(), None)
            })?;
            let mut r = BinReader::new(bytes);
            let mut samples = Vec::with_capacity(count);
            for _ in 0..count {
                let tri = r.u32()?;
                let _pad = r.u32()?;
                let u = r.f64()?;
                let v = r.f64()?;
                samples.push((tri, u, v));
            }
            let out_samples = session.base_rays_for_samples(&samples)?;
            // Stride: 136 bytes per sample:
            // [group i32][averaged u32][pos f64*3][nrm f64*3][tan f64*3][hand f64][ray f64*3][face_normal f64*3]
            let mut blob = Vec::with_capacity(out_samples.len() * 136);
            for item in &out_samples {
                blob.extend_from_slice(&(item.group as i32).to_le_bytes());
                blob.extend_from_slice(&(if item.averaged { 1u32 } else { 0u32 }).to_le_bytes());
                push_f64s(&mut blob, &item.pos);
                push_f64s(&mut blob, &item.nrm);
                push_f64s(&mut blob, &item.tan);
                blob.extend_from_slice(&item.hand.to_le_bytes());
                push_f64s(&mut blob, &item.ray);
                push_f64s(&mut blob, &item.face_normal);
            }
            Ok(blob)
        });
        match res {
            Ok(blob) => {
                rt.last_blob = blob;
                Ok(0)
            }
            Err(be) => {
                rt.last_blob = serialize_err(&be);
                Ok(1)
            }
        }
    })
}

#[no_mangle]
pub extern "C" fn mk_bake_solid_occlusion_bvh_full(session_handle: u64) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let res = BAKE_SESSIONS.with(|s| -> Result<Vec<u8>, BakeError> {
            let borrow = s.borrow();
            let session = borrow.get(Handle(session_handle)).ok_or_else(|| {
                BakeError::invalid_arg("invalid bake session handle", "{}".to_string(), None)
            })?;
            let bvh = session.build_solid_occlusion_bvh_groups();
            let mut blob = Vec::with_capacity(
                12 + bvh.nodes.len() * 4 + bvh.triangles.len() * 4 + bvh.roots.len() * 4,
            );
            blob.extend_from_slice(&(bvh.nodes.len() as u32).to_le_bytes());
            blob.extend_from_slice(&(bvh.triangles.len() as u32).to_le_bytes());
            blob.extend_from_slice(&(bvh.roots.len() as u32).to_le_bytes());
            for &w in &bvh.nodes {
                blob.extend_from_slice(&w.to_le_bytes());
            }
            push_f32s(&mut blob, &bvh.triangles);
            push_i32s(&mut blob, &bvh.roots);
            Ok(blob)
        });
        match res {
            Ok(blob) => {
                rt.last_blob = blob;
                Ok(0)
            }
            Err(be) => {
                rt.last_blob = serialize_err(&be);
                Ok(1)
            }
        }
    })
}

// ---- Analytic NURBS Baking (Phase 4) ----

fn decode_analytic_nurbs_surface(r: &mut BinReader<'_>) -> Result<NurbsSurface, BakeError> {
    let degree_u = r.u32()? as usize;
    let degree_v = r.u32()? as usize;
    let nu = r.u32()? as usize;
    let nv = r.u32()? as usize;
    let knots_u_len = r.u32()? as usize;
    let knots_v_len = r.u32()? as usize;
    let has_weights = r.u8()? != 0;
    let count = nu.checked_mul(nv).ok_or_else(|| {
        BakeError::invalid_arg("NURBS surface control grid overflow", "{}".to_string(), None)
    })?;
    if nu == 0
        || nv == 0
        || knots_u_len != nu.saturating_add(degree_u).saturating_add(1)
        || knots_v_len != nv.saturating_add(degree_v).saturating_add(1)
    {
        return Err(BakeError::invalid_arg(
            "invalid NURBS surface dimensions or knot counts",
            format!(
                "{{\"degreeU\":{degree_u},\"degreeV\":{degree_v},\"nu\":{nu},\"nv\":{nv},\"knotsU\":{knots_u_len},\"knotsV\":{knots_v_len}}}"
            ),
            None,
        ));
    }
    let flat_pts = r.f64_vec(count * 3)?;
    let mut points = Vec::with_capacity(count);
    for ch in flat_pts.chunks_exact(3) {
        points.push([ch[0], ch[1], ch[2]]);
    }
    let weights = if has_weights {
        Some(r.f64_vec(count)?)
    } else {
        None
    };
    let knots_u = r.f64_vec(knots_u_len)?;
    let knots_v = r.f64_vec(knots_v_len)?;
    Ok(NurbsSurface {
        degree_u,
        degree_v,
        nu,
        nv,
        points,
        weights,
        knots_u,
        knots_v,
    })
}

fn fmt_analytic_attach_json(
    report: &AnalyticVerifyReport,
    active: &[u8],
    turn: &[f64],
) -> String {
    let kinds_json: Vec<String> = report
        .kinds
        .iter()
        .map(|k| json_escape(k.as_str()))
        .collect();
    let active_json: Vec<String> = active.iter().map(|a| a.to_string()).collect();
    let maps_json: Vec<String> = report
        .maps
        .iter()
        .map(|m| {
            format!(
                "{{\"map\":{},\"verified\":{},\"max\":{},\"p99\":{},\"tolerance\":{}}}",
                json_escape(m.map.as_str()),
                m.verified,
                json_f64(m.max),
                json_f64(m.p99),
                json_f64(m.tolerance),
            )
        })
        .collect();
    let groups_json: Vec<String> = report
        .groups
        .iter()
        .map(|g| {
            let patch_names: Vec<String> = g.patches.iter().map(|p| json_escape(p)).collect();
            let reason_field = match g.reason {
                Some(reason) => format!(",\"reason\":{}", json_escape(reason.as_str())),
                None => String::new(),
            };
            format!(
                "{{\"id\":{},\"patches\":[{}],\"analytic\":{}{},\"verified\":{},\"guarded\":{}}}",
                json_escape(&g.id),
                patch_names.join(","),
                if g.analytic { "true" } else { "false" },
                reason_field,
                g.verified,
                g.guarded,
            )
        })
        .collect();
    let mismatches_json: Vec<String> = report
        .mismatches
        .iter()
        .map(|mm| {
            format!(
                "{{\"group\":{},\"patch\":{},\"map\":{},\"worst\":{},\"tolerance\":{},\"count\":{}}}",
                json_escape(&mm.group),
                json_escape(&mm.patch),
                json_escape(mm.map.as_str()),
                json_f64(mm.worst),
                json_f64(mm.tolerance),
                mm.count,
            )
        })
        .collect();
    format!(
        "{{\"verify\":{},\"kinds\":[{}],\"needRay\":{},\"workUnits\":{},\"active\":[{}],\"turn\":{},\"steps\":{{\"height\":{},\"position\":{},\"normal\":{}}},\"tolerance\":{{\"position\":{},\"normal\":{},\"height\":{}}},\"maps\":[{}],\"groups\":[{}],\"mismatches\":[{}]}}",
        json_escape(report.verify.as_str()),
        kinds_json.join(","),
        if report.need_ray { "true" } else { "false" },
        report.work_units,
        active_json.join(","),
        fmt_f64_array(turn),
        json_f64(report.steps.height),
        json_f64(report.steps.position),
        json_f64(report.steps.normal),
        json_f64(report.tolerance.position),
        json_f64(report.tolerance.normal),
        json_f64(report.tolerance.height),
        maps_json.join(","),
        groups_json.join(","),
        mismatches_json.join(","),
    )
}

fn decode_analytic_attach_header(
    r: &mut BinReader<'_>,
) -> Result<(AnalyticVerifyMode, CornerChannelKind, CornerChannelKind, u32, u64), BakeError> {
    let verify = match r.u8()? {
        0 => AnalyticVerifyMode::Off,
        1 => AnalyticVerifyMode::Sample,
        2 => AnalyticVerifyMode::All,
        k => {
            return Err(BakeError::invalid_arg(
                "invalid analytic verify mode",
                format!("{{\"mode\":{k}}}"),
                None,
            ));
        }
    };
    let dom_id = r.u8()?;
    let domain = CornerChannelKind::from_id(dom_id).ok_or_else(|| {
        BakeError::invalid_arg(
            "invalid domain channel",
            format!("{{\"channel\":{dom_id}}}"),
            None,
        )
    })?;
    let det_dom_id = r.u8()?;
    let detail_domain = CornerChannelKind::from_id(det_dom_id).ok_or_else(|| {
        BakeError::invalid_arg(
            "invalid detail domain channel",
            format!("{{\"channel\":{det_dom_id}}}"),
            None,
        )
    })?;
    let _pad = r.u8()?;
    let height_bits = r.u32()?;
    let budget_limit = r.u32()? as u64;
    Ok((verify, domain, detail_domain, height_bits, budget_limit))
}

fn decode_analytic_patches(r: &mut BinReader<'_>) -> Result<Vec<AnalyticPatch>, BakeError> {
    let patch_count = r.u32()? as usize;
    let mut patches = Vec::with_capacity(patch_count);
    for _ in 0..patch_count {
        let name = r.str()?;
        let chord = r.f64()?;
        let angle = r.f64()?;
        let surface = decode_analytic_nurbs_surface(r)?;
        patches.push(AnalyticPatch {
            name,
            surface,
            chord,
            angle,
        });
    }
    Ok(patches)
}

fn run_bake_analytic_attach(session_handle: u64, bytes: &[u8]) -> Result<Vec<u8>, BakeError> {
    let mut r = BinReader::new(bytes);
    let (verify, domain, detail_domain, height_bits, budget_limit) =
        decode_analytic_attach_header(&mut r)?;
    let detail_fxem_len = r.u32()? as usize;
    let detail_fxem = r.take(detail_fxem_len)?;
    let patches = decode_analytic_patches(&mut r)?;
    BAKE_SESSIONS.with(|s| -> Result<Vec<u8>, BakeError> {
        let mut borrow = s.borrow_mut();
        let session = borrow.get_mut(Handle(session_handle)).ok_or_else(|| {
            BakeError::invalid_arg("invalid bake session handle", "{}".to_string(), None)
        })?;
        let report = session.attach_analytic(AnalyticAttachInput {
            detail_fxem,
            domain,
            detail_domain,
            patches,
            height_bits,
            verify,
            budget_limit,
        })?;
        let state = session.analytic.as_ref().unwrap();
        let json = fmt_analytic_attach_json(&report, &state.plan.active, &state.plan.turn);
        Ok(json.into_bytes())
    })
}

fn run_bake_analytic_attach_mesh(session_handle: u64, detail_handle: u64, bytes: &[u8]) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let outcome = {
            let detail_mesh = rt.mesh(detail_handle)?;
            let mut r = BinReader::new(bytes);
            decode_analytic_attach_header(&mut r).and_then(
                |(verify, domain, detail_domain, height_bits, budget_limit)| {
                    let patches = decode_analytic_patches(&mut r)?;
                    BAKE_SESSIONS.with(|s| -> Result<Vec<u8>, BakeError> {
                        let mut borrow = s.borrow_mut();
                        let session = borrow.get_mut(Handle(session_handle)).ok_or_else(|| {
                            BakeError::invalid_arg(
                                "invalid bake session handle",
                                "{}".to_string(),
                                None,
                            )
                        })?;
                        let report = session.attach_analytic_mesh(
                            detail_mesh,
                            domain,
                            detail_domain,
                            patches,
                            height_bits,
                            verify,
                            budget_limit,
                        )?;
                        let state = session.analytic.as_ref().unwrap();
                        let json = fmt_analytic_attach_json(
                            &report,
                            &state.plan.active,
                            &state.plan.turn,
                        );
                        Ok(json.into_bytes())
                    })
                },
            )
        };
        match outcome {
            Ok(blob) => {
                rt.last_blob = blob;
                Ok(0)
            }
            Err(be) => {
                rt.last_blob = serialize_err(&be);
                Ok(1)
            }
        }
    })
}

fn run_bake_analytic_solve_samples(
    session_handle: u64,
    bytes: &[u8],
) -> Result<Vec<u8>, BakeError> {
    let mut r = BinReader::new(bytes);
    let mode = r.u8()?;
    let overrides = BAKE_SESSIONS.with(|s| -> Result<Vec<AnalyticOverride>, BakeError> {
        let borrow = s.borrow();
        let session = borrow.get(Handle(session_handle)).ok_or_else(|| {
            BakeError::invalid_arg("invalid bake session handle", "{}".to_string(), None)
        })?;
        match mode {
            0 => {
                let row_count = r.u32()? as usize;
                let rows = r.u32_vec(row_count)?;
                session.solve_attached_analytic_rows(&rows)
            }
            1 => {
                let sample_count = r.u32()? as usize;
                let mut samples = Vec::with_capacity(sample_count);
                for _ in 0..sample_count {
                    let tri = r.u32()?;
                    let group = r.i32()?;
                    let texel = r.u32()?;
                    let sub_s = r.u8()?;
                    let averaged = r.u8()? != 0;
                    let _pad = r.take(2)?;
                    let w0 = r.f64()?;
                    let w1 = r.f64()?;
                    let w2 = r.f64()?;
                    let pos = [r.f64()?, r.f64()?, r.f64()?];
                    let nrm = [r.f64()?, r.f64()?, r.f64()?];
                    let ray = [r.f64()?, r.f64()?, r.f64()?];
                    samples.push(AnalyticSubsampleQuery {
                        tri,
                        group,
                        texel,
                        sub_s,
                        averaged,
                        w0,
                        w1,
                        w2,
                        pos,
                        nrm,
                        ray,
                    });
                }
                session.solve_attached_analytic_samples(&samples)
            }
            other => Err(BakeError::invalid_arg(
                "invalid analytic solve mode",
                format!("{{\"mode\":{other}}}"),
                None,
            )),
        }
    })?;
    // 64 bytes per AnalyticOverride: [texel u32][sub_s u8][pad u8*3][point f64*3][normal f64*3][height f64]
    let mut payload = Vec::with_capacity(overrides.len() * 64);
    for ov in &overrides {
        payload.extend_from_slice(&ov.texel.to_le_bytes());
        payload.push(ov.sub_s);
        payload.extend_from_slice(&[0u8; 3]);
        push_f64s(&mut payload, &ov.point);
        push_f64s(&mut payload, &ov.normal);
        payload.extend_from_slice(&ov.height.to_le_bytes());
    }
    let json = format!("{{\"count\":{}}}", overrides.len());
    Ok(pack_json_and_payload(&json, &payload))
}

#[no_mangle]
pub extern "C" fn mk_bake_analytic_attach(
    session_handle: u64,
    payload_ptr: u32,
    payload_len: u32,
) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let bytes = unsafe { read_u8_slice(payload_ptr, payload_len) };
        match run_bake_analytic_attach(session_handle, bytes) {
            Ok(blob) => {
                rt.last_blob = blob;
                Ok(0)
            }
            Err(be) => {
                rt.last_blob = serialize_err(&be);
                Ok(1)
            }
        }
    })
}

/// Attach analytic NURBS patches directly using a retained detail `EditMesh` handle (zero FXEM roundtrip).
#[no_mangle]
pub extern "C" fn mk_bake_analytic_attach_mesh(
    session_handle: u64,
    detail_handle: u64,
    config_ptr: u32,
    config_len: u32,
) -> i32 {
    run_bake_analytic_attach_mesh(session_handle, detail_handle, unsafe {
        read_u8_slice(config_ptr, config_len)
    })
}

#[no_mangle]
pub extern "C" fn mk_bake_analytic_solve_samples(
    session_handle: u64,
    payload_ptr: u32,
    payload_len: u32,
) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let bytes = unsafe { read_u8_slice(payload_ptr, payload_len) };
        match run_bake_analytic_solve_samples(session_handle, bytes) {
            Ok(blob) => {
                rt.last_blob = blob;
                Ok(0)
            }
            Err(be) => {
                rt.last_blob = serialize_err(&be);
                Ok(1)
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use forgeax_modeling_kernel::mesh::EditMesh;
    use forgeax_modeling_kernel::query::export_mesh::{export_mesh, ExportMeshOptions};
    use forgeax_modeling_kernel::uv::fxem::{encode_fxem, FxemNames};

    fn make_quad_mesh(y: f64, tag_name: &str) -> EditMesh {
        let mut m = EditMesh::new();
        let v0 = m.add_vertex(-1.0, y, 1.0).unwrap();
        let v1 = m.add_vertex(1.0, y, 1.0).unwrap();
        let v2 = m.add_vertex(1.0, y, -1.0).unwrap();
        let v3 = m.add_vertex(-1.0, y, -1.0).unwrap();
        let f = m.add_face(&[v0, v1, v2, v3], 0).unwrap();
        let tag = m.tag_index(tag_name, true);
        m.add_tag(f, tag);
        let halves = m.face_halves(f);
        let uv0s = [[0.125f32, 0.125], [0.875, 0.125], [0.875, 0.875], [0.125, 0.875]];
        let uv1s = [[0.0f32, 0.0], [1.0, 0.0], [1.0, 1.0], [0.0, 1.0]];
        for (k, h) in halves.into_iter().enumerate() {
            m.set_corner(CornerChannelKind::Uv0, h, &uv0s[k]);
            m.set_corner(CornerChannelKind::Uv1, h, &uv1s[k]);
        }
        m
    }

    fn export_bake_surface(mesh: &EditMesh) -> BakeSurfaceFull {
        let out = export_mesh(mesh, &ExportMeshOptions::default()).unwrap();
        let uv0 = out.uvs[0].as_ref().expect("uv0");
        BakeSurfaceFull {
            position: out.positions.iter().map(|&x| x as f64).collect(),
            normal: out.normals.iter().map(|&x| x as f64).collect(),
            tangent: out.tangents.iter().map(|&x| x as f64).collect(),
            uv: uv0.iter().map(|&x| x as f64).collect(),
            indices: out.indices_u32,
            vertex_corner: out.sidecar.vertex_corner,
            triangle_slot: vec![0; out.sidecar.triangle_face.len()],
            triangle_face: out.sidecar.triangle_face,
        }
    }

    fn make_params(w: usize, h: usize) -> BakeParamsFull {
        let slot = ResolvedSlotFull {
            base_color: [1.0, 1.0, 1.0, 1.0],
            roughness: 0.5,
            metallic: 0.0,
            emissive: [0.0, 0.0, 0.0],
            material_id: [0.9, 0.12, 0.1],
        };
        BakeParamsFull {
            maps: vec![
                BakeMapKindFull::Normal,
                BakeMapKindFull::Position,
                BakeMapKindFull::Height,
            ],
            target_vertex: false,
            width: w,
            height: h,
            wrap_u: WrapAxisFull::None,
            wrap_v: WrapAxisFull::None,
            cage: BakeCageSpecFull {
                offset: Some(0.5),
                max_ray: Some(1.0),
            },
            direction: BakeDirectionFull::Averaged,
            group_prefix: None,
            floater_tag: None,
            group_overrides: Vec::new(),
            gutter: Some(2),
            protect_mip: 0,
            samples: 1,
            filter_bspline: false,
            raw_cage: false,
            ao_rays: 8,
            ao_bias_deg: 0.0,
            ao_distance: Some(1.0),
            ao_scope_all: false,
            ao_exclude: Vec::new(),
            ao_linear: true,
            ao_floor: None,
            ao_denoise: 0,
            height_range: Some([-0.5, 0.5]),
            position_sphere: false,
            thickness_rays: 8,
            thickness_distance: None,
            edge_wear_range: [0.0, 1.0],
            edge_wear_noise_scale: 0.1,
            edge_wear_noise_amount: 0.0,
            edge_wear_noise_seed: 0,
            cavity_range: [0.0, 1.0],
            resolved_slots: vec![slot],
            fallback_slot: slot,
        }
    }

    fn encode_attach_payload(
        detail_fxem: &[u8],
        patch_name: &str,
        patch_y: f64,
        verify_mode: u8,
    ) -> Vec<u8> {
        let mut buf = Vec::new();
        buf.push(verify_mode);
        buf.push(CornerChannelKind::Uv1 as u8);
        buf.push(CornerChannelKind::Uv1 as u8);
        buf.push(0); // pad
        buf.extend_from_slice(&8u32.to_le_bytes()); // height_bits
        buf.extend_from_slice(&1_000_000u32.to_le_bytes()); // budget_limit
        buf.extend_from_slice(&(detail_fxem.len() as u32).to_le_bytes());
        buf.extend_from_slice(detail_fxem);
        buf.extend_from_slice(&1u32.to_le_bytes()); // patch_count
        let nb = patch_name.as_bytes();
        buf.extend_from_slice(&(nb.len() as u32).to_le_bytes());
        buf.extend_from_slice(nb);
        buf.extend_from_slice(&1e-3f64.to_le_bytes()); // chord
        buf.extend_from_slice(&12.0f64.to_le_bytes()); // angle
        // Planar bilinear NURBS surface at y = patch_y
        buf.extend_from_slice(&1u32.to_le_bytes()); // degree_u
        buf.extend_from_slice(&1u32.to_le_bytes()); // degree_v
        buf.extend_from_slice(&2u32.to_le_bytes()); // nu
        buf.extend_from_slice(&2u32.to_le_bytes()); // nv
        buf.extend_from_slice(&4u32.to_le_bytes()); // knots_u len
        buf.extend_from_slice(&4u32.to_le_bytes()); // knots_v len
        buf.push(0); // has_weights = false
        let pts = [
            -1.0, patch_y, 1.0,
            -1.0, patch_y, -1.0,
            1.0, patch_y, 1.0,
            1.0, patch_y, -1.0,
        ];
        push_f64s(&mut buf, &pts);
        push_f64s(&mut buf, &[0.0, 0.0, 1.0, 1.0]);
        push_f64s(&mut buf, &[0.0, 0.0, 1.0, 1.0]);
        buf
    }

    #[test]
    fn bake_analytic_attach_solve_and_rows_roundtrip() {
        let base = make_quad_mesh(0.0, "panel");
        let detail = make_quad_mesh(0.1, "panel");
        let base_fxem = encode_fxem(&base, &FxemNames::from_mesh(&base));
        let detail_fxem = encode_fxem(&detail, &FxemNames::from_mesh(&detail));
        let session = FullBakeSession::prepare(
            &base_fxem,
            &detail_fxem,
            Some(export_bake_surface(&base)),
            export_bake_surface(&detail),
            None,
            make_params(16, 16),
            1_000_000,
        )
        .unwrap();
        let handle = BAKE_SESSIONS.with(|s| s.borrow_mut().insert(session)).0;

        // 1. Attach analytic NURBS patch with verify = Sample (1)
        let attach_payload = encode_attach_payload(&detail_fxem, "panel", 0.1, 1);
        let attach_blob = run_bake_analytic_attach(handle, &attach_payload).unwrap();
        let attach_json = String::from_utf8(attach_blob).unwrap();
        assert!(attach_json.contains("\"verify\":\"sample\""));
        assert!(attach_json.contains("\"needRay\":false"));
        assert!(attach_json.contains("\"active\":[1]"));
        assert!(attach_json.contains("\"analytic\":true"));
        assert!(attach_json.contains("\"mismatches\":[]"));

        // 2. Standalone solve_samples in rows mode (mode 0)
        let mut solve_rows_payload = vec![0u8];
        solve_rows_payload.extend_from_slice(&1u32.to_le_bytes());
        solve_rows_payload.extend_from_slice(&0u32.to_le_bytes());
        let solve_blob = run_bake_analytic_solve_samples(handle, &solve_rows_payload).unwrap();
        let json_len = u32::from_le_bytes(solve_blob[0..4].try_into().unwrap()) as usize;
        let solve_json = std::str::from_utf8(&solve_blob[4..4 + json_len]).unwrap();
        assert_eq!(solve_json, "{\"count\":144}");
        let ov_payload = &solve_blob[4 + json_len..];
        assert_eq!(ov_payload.len(), 144 * 64);
        let first_h = f64::from_le_bytes(ov_payload[56..64].try_into().unwrap());
        assert!((first_h - 0.1).abs() < 1e-6);

        // 3. Standalone solve_samples in explicit subsamples mode (mode 1)
        let subsamples = BAKE_SESSIONS.with(|s| {
            s.borrow()
                .get(Handle(handle))
                .unwrap()
                .raster_analytic_subsamples(&[0], &[1])
                .unwrap()
        });
        assert_eq!(subsamples.len(), 144);
        let mut solve_samples_payload = vec![1u8];
        solve_samples_payload.extend_from_slice(&(subsamples.len() as u32).to_le_bytes());
        for item in &subsamples {
            solve_samples_payload.extend_from_slice(&item.tri.to_le_bytes());
            solve_samples_payload.extend_from_slice(&item.group.to_le_bytes());
            solve_samples_payload.extend_from_slice(&item.texel.to_le_bytes());
            solve_samples_payload.push(item.sub_s);
            solve_samples_payload.push(if item.averaged { 1 } else { 0 });
            solve_samples_payload.extend_from_slice(&[0u8, 0u8]);
            push_f64s(&mut solve_samples_payload, &[item.w0, item.w1, item.w2]);
            push_f64s(&mut solve_samples_payload, &item.pos);
            push_f64s(&mut solve_samples_payload, &item.nrm);
            push_f64s(&mut solve_samples_payload, &item.ray);
        }
        let solve_s_blob = run_bake_analytic_solve_samples(handle, &solve_samples_payload).unwrap();
        assert_eq!(solve_s_blob, solve_blob);

        // 4. bake_rows with empty overrides automatically uses attached analytic in-process!
        let rows_blob = run_bake_rows_full(handle, &[0], 1_000_000, true, false, &[], false).unwrap();
        let r_jlen = u32::from_le_bytes(rows_blob[0..4].try_into().unwrap()) as usize;
        let r_json = std::str::from_utf8(&rows_blob[4..4 + r_jlen]).unwrap();
        assert!(r_json.contains("\"countsLen\":11"));
        let r_pay = &rows_blob[4 + r_jlen..];
        // Layout: 3 maps * 256 * 4 f64 + 256 weight f64 + 256 island i32 + 0 point/normal/hits + 11 counts f64
        let counts_off = (3 * 256 * 4 + 256) * 8 + 256 * 4;
        let analytic_samples =
            f64::from_le_bytes(r_pay[counts_off + 5 * 8..counts_off + 6 * 8].try_into().unwrap());
        let ray_samples =
            f64::from_le_bytes(r_pay[counts_off + 6 * 8..counts_off + 7 * 8].try_into().unwrap());
        assert_eq!(analytic_samples, 144.0);
        assert_eq!(ray_samples, 0.0);

        assert_eq!(mk_bake_dispose_full(handle), 0);
    }

    fn encode_surface_test(surface: Option<&BakeSurfaceFull>) -> Vec<u8> {
        let mut buf = Vec::new();
        let Some(s) = surface else {
            buf.push(0);
            return buf;
        };
        buf.push(1);
        buf.extend_from_slice(&((s.position.len() / 3) as u32).to_le_bytes());
        buf.extend_from_slice(&((s.indices.len() / 3) as u32).to_le_bytes());
        for &v in &s.position {
            buf.extend_from_slice(&(v as f32).to_le_bytes());
        }
        for &v in &s.normal {
            buf.extend_from_slice(&(v as f32).to_le_bytes());
        }
        for &v in &s.tangent {
            buf.extend_from_slice(&(v as f32).to_le_bytes());
        }
        for &v in &s.uv {
            buf.extend_from_slice(&(v as f32).to_le_bytes());
        }
        for &i in &s.indices {
            buf.extend_from_slice(&i.to_le_bytes());
        }
        push_i32s(&mut buf, &s.vertex_corner);
        push_i32s(&mut buf, &s.triangle_slot);
        push_i32s(&mut buf, &s.triangle_face);
        buf
    }

    fn encode_params_test(w: u32, h: u32) -> Vec<u8> {
        let mut buf = Vec::new();
        // 3 maps: Normal (0), Position (7), Height (6)
        buf.extend_from_slice(&3u32.to_le_bytes());
        buf.extend_from_slice(&[0u8, 7, 6]);
        buf.push(0); // target_vertex = false
        buf.extend_from_slice(&w.to_le_bytes());
        buf.extend_from_slice(&h.to_le_bytes());
        buf.push(0); // wrap_u = None
        buf.push(0); // wrap_v = None
        // cage: offset=0.5, max_ray=1.0
        buf.push(1);
        buf.extend_from_slice(&0.5f64.to_le_bytes());
        buf.push(1);
        buf.extend_from_slice(&1.0f64.to_le_bytes());
        buf.push(0); // direction = Averaged
        buf.push(0); // group_prefix = None
        buf.push(0); // floater_tag = None
        buf.extend_from_slice(&0u32.to_le_bytes()); // group_overrides = 0
        buf.push(1);
        buf.extend_from_slice(&2u32.to_le_bytes()); // gutter = 2
        buf.extend_from_slice(&0u32.to_le_bytes()); // protect_mip = 0
        buf.extend_from_slice(&1u32.to_le_bytes()); // samples = 1
        buf.push(0); // filter_bspline = false
        buf.push(0); // raw_cage = false
        // ao
        buf.extend_from_slice(&8u32.to_le_bytes());
        buf.extend_from_slice(&0.0f64.to_le_bytes());
        buf.push(1);
        buf.extend_from_slice(&1.0f64.to_le_bytes());
        buf.push(0); // ao_scope_all
        buf.extend_from_slice(&0u32.to_le_bytes()); // ao_exclude
        buf.push(1); // ao_linear
        buf.push(0);
        buf.extend_from_slice(&0.0f64.to_le_bytes()); // ao_floor
        buf.extend_from_slice(&0i32.to_le_bytes()); // ao_denoise
        // height_range = [-0.5, 0.5]
        buf.push(1);
        buf.extend_from_slice(&(-0.5f64).to_le_bytes());
        buf.extend_from_slice(&0.5f64.to_le_bytes());
        buf.push(0); // position_sphere = false
        // thickness
        buf.extend_from_slice(&8u32.to_le_bytes());
        buf.push(0);
        buf.extend_from_slice(&0.0f64.to_le_bytes());
        // edge_wear & cavity
        push_f64s(&mut buf, &[0.0, 1.0, 0.1, 0.0]);
        buf.extend_from_slice(&0i32.to_le_bytes());
        push_f64s(&mut buf, &[0.0, 1.0]);
        // slots: 1 + fallback
        let slot_f64s = [1.0, 1.0, 1.0, 1.0, 0.5, 0.0, 0.0, 0.0, 0.0, 0.9, 0.12, 0.1];
        buf.extend_from_slice(&1u32.to_le_bytes());
        push_f64s(&mut buf, &slot_f64s);
        push_f64s(&mut buf, &slot_f64s);
        buf.push(0); // resample = None
        buf
    }

    fn encode_attach_mesh_payload(patch_name: &str, patch_y: f64, verify_mode: u8) -> Vec<u8> {
        let mut buf = Vec::new();
        buf.push(verify_mode);
        buf.push(CornerChannelKind::Uv1 as u8);
        buf.push(CornerChannelKind::Uv1 as u8);
        buf.push(0);
        buf.extend_from_slice(&8u32.to_le_bytes());
        buf.extend_from_slice(&1_000_000u32.to_le_bytes());
        buf.extend_from_slice(&1u32.to_le_bytes());
        let nb = patch_name.as_bytes();
        buf.extend_from_slice(&(nb.len() as u32).to_le_bytes());
        buf.extend_from_slice(nb);
        buf.extend_from_slice(&1e-3f64.to_le_bytes());
        buf.extend_from_slice(&12.0f64.to_le_bytes());
        buf.extend_from_slice(&1u32.to_le_bytes());
        buf.extend_from_slice(&1u32.to_le_bytes());
        buf.extend_from_slice(&2u32.to_le_bytes());
        buf.extend_from_slice(&2u32.to_le_bytes());
        buf.extend_from_slice(&4u32.to_le_bytes());
        buf.extend_from_slice(&4u32.to_le_bytes());
        buf.push(0);
        let pts = [
            -1.0, patch_y, 1.0,
            -1.0, patch_y, -1.0,
            1.0, patch_y, 1.0,
            1.0, patch_y, -1.0,
        ];
        push_f64s(&mut buf, &pts);
        push_f64s(&mut buf, &[0.0, 0.0, 1.0, 1.0]);
        push_f64s(&mut buf, &[0.0, 0.0, 1.0, 1.0]);
        buf
    }

    #[test]
    fn bake_mesh_handles_cage_plan_prepare_and_analytic_attach_roundtrip() {
        use crate::{mk_mesh_dispose, RT};

        let base = make_quad_mesh(0.0, "panel");
        let detail = make_quad_mesh(0.1, "panel");
        let base_surf = export_bake_surface(&base);
        let detail_surf = export_bake_surface(&detail);

        let base_handle = RT.with(|rt| rt.borrow_mut().meshes.insert(base).0);
        let detail_handle = RT.with(|rt| rt.borrow_mut().meshes.insert(detail).0);

        let bs = encode_surface_test(Some(&base_surf));
        let ds = encode_surface_test(Some(&detail_surf));
        let ps = encode_params_test(16, 16);

        // 1. mk_bake_cage_plan_meshes
        let mut cage_cfg = Vec::new();
        cage_cfg.extend_from_slice(&(bs.len() as u32).to_le_bytes());
        cage_cfg.extend_from_slice(&bs);
        cage_cfg.extend_from_slice(&(ds.len() as u32).to_le_bytes());
        cage_cfg.extend_from_slice(&ds);
        cage_cfg.extend_from_slice(&(ps.len() as u32).to_le_bytes());
        cage_cfg.extend_from_slice(&ps);
        assert_eq!(run_bake_cage_plan_meshes(base_handle, detail_handle, &cage_cfg), 0);
        let cage_json = RT.with(|rt| String::from_utf8(rt.borrow().last_blob.clone()).unwrap());
        assert!(cage_json.contains("\"uvReady\":true"));
        assert!(cage_json.contains("\"detailTriangles\":2"));

        // 2. mk_bake_prepare_meshes
        let mut prep_cfg = Vec::new();
        prep_cfg.extend_from_slice(&1_000_000u32.to_le_bytes());
        prep_cfg.extend_from_slice(&cage_cfg);
        assert_eq!(run_bake_prepare_meshes(base_handle, detail_handle, &prep_cfg), 0);
        let prep_blob = RT.with(|rt| rt.borrow().last_blob.clone());
        let prep_jlen = u32::from_le_bytes(prep_blob[0..4].try_into().unwrap()) as usize;
        let prep_json = std::str::from_utf8(&prep_blob[4..4 + prep_jlen]).unwrap();
        let h_start = prep_json.find("\"handle\":").unwrap() + 9;
        let h_end = prep_json[h_start..].find(',').unwrap() + h_start;
        let session_handle: u64 = prep_json[h_start..h_end].parse().unwrap();

        // 3. mk_bake_analytic_attach_mesh
        let attach_cfg = encode_attach_mesh_payload("panel", 0.1, 1);
        assert_eq!(
            run_bake_analytic_attach_mesh(session_handle, detail_handle, &attach_cfg),
            0
        );
        let attach_json = RT.with(|rt| String::from_utf8(rt.borrow().last_blob.clone()).unwrap());
        assert!(attach_json.contains("\"verify\":\"sample\""));
        assert!(attach_json.contains("\"active\":[1]"));
        assert!(attach_json.contains("\"analytic\":true"));
        assert!(attach_json.contains("\"mismatches\":[]"));

        // Invalid mesh handle -> < 0
        assert_eq!(mk_mesh_dispose(base_handle), 0);
        assert!(run_bake_cage_plan_meshes(base_handle, detail_handle, &cage_cfg) < 0);
        assert!(run_bake_prepare_meshes(base_handle, detail_handle, &prep_cfg) < 0);
        assert_eq!(mk_mesh_dispose(detail_handle), 0);
        assert!(run_bake_analytic_attach_mesh(session_handle, detail_handle, &attach_cfg) < 0);
        assert_eq!(mk_bake_dispose_full(session_handle), 0);
    }
}
