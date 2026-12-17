//! Zero-copy C-ABI WASM exports for full-contract sparse solver and UV compute jobs:
//! `solve.sparse`, `leastSquaresCholesky`, `uv.slim`, `uv.overlapPairs`, `uv.measure`,
//! `uv.selfOverlaps`, `uv.unwrap`, `uv.pack`, `uv.chart`, and `uv.straighten`.

use crate::rpc::pack_rpc_reply;
use crate::wire::BinReader as WireReader;
use crate::ProtocolRuntime;
use forgeax_modeling_kernel::error::{KernelError, KernelErrorCode};
use forgeax_modeling_kernel::mesh::{
    CornerChannelKind, EditMesh, EDGE_SEAM, EDGE_SHARP, FACE_MIRRORED, NONE,
};
use forgeax_modeling_kernel::ops::bevel_full::BevelError;
use forgeax_modeling_kernel::query::export_mesh::{compact_edit_mesh_with_names, CompactedMesh};
use forgeax_modeling_kernel::uv::chart_full::{run_chart_job_full, ChartJobOutput, ChartJobParams};
use forgeax_modeling_kernel::uv::fxem::{
    decode_fxem_lenient, encode_corner_uvs, encode_fxem_dense, FxemNames,
};
use forgeax_modeling_kernel::uv::pack_full::{
    run_pack_job_full, PackDensitySpec, PackFill, PackJobOutput, PackJobParams, PackMethod,
    PackOrient, PackStack, PackTilesSpec, TileBy,
};
use forgeax_modeling_kernel::uv::plan_full::{
    compute_mirror_pairs_full, run_plan_seams_full, PlanMirrorMode, PlanSeamsParams,
    PlanSeamsReport, RespectSharp,
};
use forgeax_modeling_kernel::uv::slim_full::{overlap_pairs, slim, slim_energy, SlimIsland};
use forgeax_modeling_kernel::uv::sparse_full::{
    decode_fxcs, decode_vec_f64, encode_vec_f64, least_squares_cholesky, solve_sparse_full,
    SolveMethod, SolveParams, WorkBudget,
};
use forgeax_modeling_kernel::uv::straighten_full::{run_straighten_job_full, StraightenJobOutput};
use forgeax_modeling_kernel::uv::unwrap_full::{
    measure_uv_full, run_unwrap_job_full, uv_self_overlaps_full, IslandMetricsCore, PinMode,
    UnwrapJobOutput, UnwrapJobParams, UnwrapMethod, UvMeasurementReport,
};

fn json_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c => out.push(c),
        }
    }
    out.push('"');
    out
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

fn serialize_err(be: &BevelError) -> Vec<u8> {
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

fn fmt_i32_array(vals: &[i32]) -> String {
    let items: Vec<String> = vals.iter().map(|v| v.to_string()).collect();
    format!("[{}]", items.join(","))
}

fn serialize_core_fields(c: &IslandMetricsCore) -> String {
    format!(
        "\"area3d\":{},\"areaUv\":{},\"stretchL2\":{},\"stretchLinf\":{},\"areaDistortion\":{},\"flipped\":{},\"zeroArea\":{}",
        json_f64(c.area3d),
        json_f64(c.area_uv),
        json_f64(c.stretch_l2),
        json_f64(c.stretch_linf),
        json_f64(c.area_distortion),
        c.flipped,
        c.zero_area
    )
}

fn serialize_measure_uv_report(rep: &UvMeasurementReport) -> Vec<u8> {
    let islands: Vec<String> = rep
        .islands
        .iter()
        .map(|(faces, core)| format!("{{\"faces\":{faces},{}}}", serialize_core_fields(core)))
        .collect();
    let fh = rep.face_island.len();
    let json = format!(
        "{{\"faceHighWater\":{fh},\"islands\":[{}],\"stretchL2\":{},\"stretchLinf\":{},\"areaDistortion\":{},\"texelDensityDispersion\":{},\"flipped\":{},\"zeroArea\":{}}}",
        islands.join(","),
        json_f64(rep.stretch_l2),
        json_f64(rep.stretch_linf),
        json_f64(rep.area_distortion),
        json_f64(rep.texel_density_dispersion),
        rep.flipped,
        rep.zero_area
    );
    let mut payload = Vec::with_capacity(fh * 12);
    for &fi in &rep.face_island {
        payload.extend_from_slice(&fi.to_le_bytes());
    }
    for &fs in &rep.face_stretch {
        payload.extend_from_slice(&fs.to_le_bytes());
    }
    for &fd in &rep.face_density {
        payload.extend_from_slice(&fd.to_le_bytes());
    }
    pack_json_and_payload(&json, &payload)
}

fn serialize_unwrap_output(
    face_island: &[i32],
    out: &UnwrapJobOutput,
    corner_uvs: &[u8],
) -> Vec<u8> {
    let islands: Vec<String> = out
        .islands
        .iter()
        .map(|r| {
            let mut parts = vec![
                format!("\"faces\":{}", r.faces),
                serialize_core_fields(&r.core),
                format!("\"iterations\":{}", r.iterations),
                format!("\"residual\":{}", json_f64(r.residual)),
            ];
            if let Some(ref rf) = r.refine_fields {
                parts.push(format!("\"overlaps\":{}", rf.overlaps));
                parts.push(format!(
                    "\"refineStatus\":{}",
                    json_escape(rf.refine_status)
                ));
                parts.push(format!("\"refineIterations\":{}", rf.refine_iterations));
                parts.push(format!("\"flippedBefore\":{}", rf.flipped_before));
                if let Some(eb) = rf.energy_before {
                    parts.push(format!("\"energyBefore\":{}", json_f64(eb)));
                }
                if let Some(ea) = rf.energy_after {
                    parts.push(format!("\"energyAfter\":{}", json_f64(ea)));
                }
            }
            format!("{{{}}}", parts.join(","))
        })
        .collect();
    let json = format!(
        "{{\"faceIsland\":{},\"islands\":[{}],\"metrics\":{},\"workSpent\":{}}}",
        fmt_i32_array(face_island),
        islands.join(","),
        out.metrics_json,
        json_f64(out.work_spent)
    );
    pack_json_and_payload(&json, corner_uvs)
}

fn serialize_chart_output(face_chart: &[i32], out: &ChartJobOutput, cuts: &[u8]) -> Vec<u8> {
    let charts: Vec<String> = out
        .charts
        .iter()
        .map(|c| {
            format!(
                "{{\"faces\":{},\"area3d\":{},\"meanDistortion\":{}}}",
                c.faces,
                json_f64(c.area3d),
                json_f64(c.mean_distortion)
            )
        })
        .collect();
    let json = format!(
        "{{\"faceChart\":{},\"charts\":[{}],\"metrics\":{},\"workSpent\":{}}}",
        fmt_i32_array(face_chart),
        charts.join(","),
        out.metrics_json,
        json_f64(out.work_spent)
    );
    pack_json_and_payload(&json, cuts)
}

fn serialize_straighten_output(
    face_island: &[i32],
    out: &StraightenJobOutput,
    corner_uvs: &[u8],
) -> Vec<u8> {
    let islands: Vec<String> = out
        .islands
        .iter()
        .map(|r| {
            format!(
                "{{\"faces\":{},\"chains\":{},\"straightened\":{},\"status\":{},\"angleBefore\":{},\"maxAngleError\":{},\"stretchBefore\":{},\"stretchAfter\":{}}}",
                r.faces,
                r.chains,
                r.straightened,
                json_escape(r.status),
                json_f64(r.angle_before),
                json_f64(r.max_angle_error),
                json_f64(r.stretch_before),
                json_f64(r.stretch_after)
            )
        })
        .collect();
    let json = format!(
        "{{\"faceIsland\":{},\"islands\":[{}],\"metrics\":{},\"workSpent\":{}}}",
        fmt_i32_array(face_island),
        islands.join(","),
        out.metrics_json,
        json_f64(out.work_spent)
    );
    pack_json_and_payload(&json, corner_uvs)
}

fn serialize_pack_output(
    face_island: &[i32],
    out: &PackJobOutput,
    outputs: &[Vec<u8>],
    mirror_json: Option<&str>,
) -> Vec<u8> {
    let placements: Vec<String> = out
        .placements
        .iter()
        .map(|p| {
            let mut fields = vec![
                format!("\"x\":{}", json_f64(p.x)),
                format!("\"y\":{}", json_f64(p.y)),
                format!("\"width\":{}", json_f64(p.width)),
                format!("\"height\":{}", json_f64(p.height)),
                format!("\"turned\":{}", p.turned),
            ];
            if let Some(a) = p.angle {
                fields.push(format!("\"angle\":{a}"));
            }
            if let Some(l) = p.leader {
                fields.push(format!("\"leader\":{l}"));
            }
            if p.mirrored {
                fields.push("\"mirrored\":true".to_string());
            }
            if let Some(t) = p.tile {
                fields.push(format!("\"tile\":{t}"));
            }
            format!("{{{}}}", fields.join(","))
        })
        .collect();
    let mirror_field = match mirror_json {
        Some(mj) => format!(",\"mirror\":{mj}"),
        None => String::new(),
    };
    let json = format!(
        "{{\"faceIsland\":{},\"placements\":[{}],\"metrics\":{},\"outputCount\":{},\"workSpent\":{}{}}}",
        fmt_i32_array(face_island),
        placements.join(","),
        out.metrics_json,
        outputs.len(),
        json_f64(out.work_spent),
        mirror_field
    );
    let total_out: usize = outputs.iter().map(|b| 4 + b.len()).sum();
    let mut payload = Vec::with_capacity(total_out);
    for b in outputs {
        payload.extend_from_slice(&(b.len() as u32).to_le_bytes());
        payload.extend_from_slice(b);
    }
    pack_json_and_payload(&json, &payload)
}

struct BinReader<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> BinReader<'a> {
    fn u8(&mut self) -> Option<u8> {
        if self.pos >= self.buf.len() {
            return None;
        }
        let v = self.buf[self.pos];
        self.pos += 1;
        Some(v)
    }
    fn u32(&mut self) -> Option<u32> {
        if self.pos + 4 > self.buf.len() {
            return None;
        }
        let v = u32::from_le_bytes([
            self.buf[self.pos],
            self.buf[self.pos + 1],
            self.buf[self.pos + 2],
            self.buf[self.pos + 3],
        ]);
        self.pos += 4;
        Some(v)
    }
    fn i32(&mut self) -> Option<i32> {
        self.u32().map(|v| v as i32)
    }
    fn f64(&mut self) -> Option<f64> {
        if self.pos + 8 > self.buf.len() {
            return None;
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
        self.pos += 8;
        Some(v)
    }
    fn str_owned(&mut self) -> Option<String> {
        let len = self.u32()? as usize;
        if self.pos + len > self.buf.len() {
            return None;
        }
        let s = std::str::from_utf8(&self.buf[self.pos..self.pos + len])
            .ok()?
            .to_string();
        self.pos += len;
        Some(s)
    }
}

fn decode_pack_params_reader(r: &mut BinReader<'_>) -> Option<PackJobParams> {
    let resolution = r.u32()? as usize;
    let padding = r.u32()? as usize;
    let rotate = r.u8()? != 0;
    let normalize = r.u8()? != 0;
    let method = if r.u8()? == 1 {
        PackMethod::Raster
    } else {
        PackMethod::Skyline
    };
    let rotate_step = r.u32()? as usize;
    let stack = match r.u8()? {
        1 => PackStack::Congruent,
        2 => PackStack::Mirrored,
        _ => PackStack::None,
    };
    let has_mt = r.u8()? != 0;
    let mt_val = r.f64()?;
    let mirror_tolerance = if has_mt { Some(mt_val) } else { None };
    let orient = match r.u8()? {
        0 => PackOrient::Minimal,
        2 => PackOrient::WorldUp,
        _ => PackOrient::Straight,
    };
    let snap = r.u8()? != 0;
    let fill = match r.u8()? {
        1 => Some(PackFill::Proportional),
        2 => Some(PackFill::Tight),
        _ => None,
    };
    let groups = if r.u8()? != 0 {
        let cnt = r.u32()? as usize;
        let mut list = Vec::with_capacity(cnt);
        for _ in 0..cnt {
            list.push(r.str_owned()?);
        }
        Some(list)
    } else {
        None
    };
    let tiles = if r.u8()? != 0 {
        let across = r.u32()? as usize;
        let has_down = r.u8()? != 0;
        let down_val = r.u32()? as usize;
        let by = match r.u8()? {
            1 => TileBy::Zone,
            2 => TileBy::Fit,
            _ => TileBy::Group,
        };
        let zones = if r.u8()? != 0 {
            let cnt = r.u32()? as usize;
            let mut list = Vec::with_capacity(cnt);
            for _ in 0..cnt {
                let tag = r.str_owned()?;
                let x = r.i32()?;
                let y = r.i32()?;
                list.push((tag, [x, y]));
            }
            Some(list)
        } else {
            None
        };
        Some(PackTilesSpec {
            across,
            down: if has_down { Some(down_val) } else { None },
            by,
            zones,
        })
    } else {
        None
    };
    let priority = if r.u8()? != 0 {
        let cnt = r.u32()? as usize;
        let mut list = Vec::with_capacity(cnt);
        for _ in 0..cnt {
            let tag = r.str_owned()?;
            let val = r.f64()?;
            list.push((tag, val));
        }
        Some(list)
    } else {
        None
    };
    let density = if r.u8()? != 0 {
        let has_target = r.u8()? != 0;
        let target_val = r.f64()?;
        let tolerance = r.f64()?;
        let parts = if r.u8()? != 0 {
            let cnt = r.u32()? as usize;
            let mut list = Vec::with_capacity(cnt);
            for _ in 0..cnt {
                let tag = r.str_owned()?;
                let mult = r.f64()?;
                list.push((tag, mult));
            }
            Some(list)
        } else {
            None
        };
        Some(PackDensitySpec {
            target: if has_target { Some(target_val) } else { None },
            tolerance,
            parts,
        })
    } else {
        None
    };
    Some(PackJobParams {
        resolution,
        padding,
        rotate,
        normalize,
        method,
        rotate_step,
        stack,
        mirror_tolerance,
        orient,
        snap,
        groups,
        fill,
        tiles,
        priority,
        density,
    })
}

fn decode_pack_params(buf: &[u8]) -> Option<PackJobParams> {
    let mut r = BinReader { buf, pos: 0 };
    decode_pack_params_reader(&mut r)
}

// =========================================================================
// Zero-Roundtrip Handle-Based UV Compute Jobs
// =========================================================================

fn compact_for_uv_job_subset(
    mesh: &EditMesh,
    faces: Option<&[i32]>,
    source_channel: Option<CornerChannelKind>,
    freeze_subset_border: bool,
) -> (CompactedMesh, Vec<u8>) {
    let names = FxemNames::from_mesh(mesh);
    let mut compacted = match faces {
        None => compact_edit_mesh_with_names(
            mesh,
            &names.tags,
            &names.labels,
            &names.roles,
            &names.materials,
        ),
        Some(fs) => {
            let fhw = mesh.face_high_water.max(0) as usize;
            let mut selected = vec![false; fhw];
            for &f in fs {
                if f >= 0 && (f as usize) < fhw && mesh.is_face_alive(f) {
                    selected[f as usize] = true;
                }
            }
            let mut sub = mesh.clone();
            if freeze_subset_border {
                for e in sub.edges() {
                    let f1 = sub.h_face[(e * 2) as usize];
                    let f2 = sub.h_face[(e * 2 + 1) as usize];
                    let s1 = f1 != NONE && selected.get(f1 as usize).copied().unwrap_or(false);
                    let s2 = f2 != NONE && selected.get(f2 as usize).copied().unwrap_or(false);
                    let outside = (f1 != NONE && !s1) || (f2 != NONE && !s2);
                    if (s1 || s2) && outside {
                        sub.e_flags[e as usize] |= EDGE_SHARP;
                    }
                }
            }
            for f in mesh.faces() {
                if !selected.get(f as usize).copied().unwrap_or(false) {
                    sub.remove_face(f);
                }
            }
            compact_edit_mesh_with_names(
                &sub,
                &names.tags,
                &names.labels,
                &names.roles,
                &names.materials,
            )
        }
    };
    if let Some(ch) = source_channel {
        if ch != CornerChannelKind::Uv0 {
            compacted.mesh.channels[CornerChannelKind::Uv0 as usize] =
                compacted.mesh.channels[ch as usize].clone();
        }
    }
    let fxem = encode_fxem_dense(&compacted.mesh, &FxemNames::from_mesh(&compacted.mesh));
    (compacted, fxem)
}

fn read_opt_faces(r: &mut BinReader<'_>) -> Option<Option<Vec<i32>>> {
    let has_faces = r.u8()? != 0;
    if !has_faces {
        return Some(None);
    }
    let cnt = r.u32()? as usize;
    let mut out = Vec::with_capacity(cnt);
    for _ in 0..cnt {
        out.push(r.i32()?);
    }
    Some(Some(out))
}

fn read_i32_vec(r: &mut BinReader<'_>) -> Option<Vec<i32>> {
    let cnt = r.u32()? as usize;
    let mut out = Vec::with_capacity(cnt);
    for _ in 0..cnt {
        out.push(r.i32()?);
    }
    Some(out)
}

fn remap_compacted_face_ids(
    mesh: &EditMesh,
    compacted: &CompactedMesh,
    compact_vals: &[i32],
) -> Vec<i32> {
    let fh = mesh.face_high_water as usize;
    let mut out = vec![NONE; fh];
    for (cf, &orig_f) in compacted.face_map.iter().enumerate() {
        let of = orig_f as usize;
        if of < fh {
            if let Some(&v) = compact_vals.get(cf) {
                out[of] = v;
            }
        }
    }
    out
}

fn apply_compacted_corner_uvs(
    mesh: &mut EditMesh,
    compacted: &CompactedMesh,
    channel: CornerChannelKind,
    corner_uvs: &[u8],
) -> Vec<u8> {
    let faces = compacted.mesh.faces();
    let mut off = 0usize;
    for &cf in &faces {
        for ch in compacted.mesh.face_halves(cf) {
            if off + 8 > corner_uvs.len() {
                break;
            }
            let u = f32::from_le_bytes([
                corner_uvs[off],
                corner_uvs[off + 1],
                corner_uvs[off + 2],
                corner_uvs[off + 3],
            ]);
            let v = f32::from_le_bytes([
                corner_uvs[off + 4],
                corner_uvs[off + 5],
                corner_uvs[off + 6],
                corner_uvs[off + 7],
            ]);
            off += 8;
            if let Some(&orig_h) = compacted.corner_map.get(ch as usize) {
                if orig_h != u32::MAX {
                    mesh.set_corner(channel, orig_h as i32, &[u, v]);
                }
            }
        }
    }
    mesh.shape_stamp = mesh.shape_stamp.wrapping_add(1);
    encode_corner_uvs(mesh, |h| {
        mesh.corner(channel, h)
            .map_or([0.0, 0.0], |c| [c[0] as f64, c[1] as f64])
    })
}

fn decode_unwrap_mesh_params(
    buf: &[u8],
) -> Option<(UnwrapJobParams, CornerChannelKind, f64, Option<Vec<i32>>)> {
    let mut r = BinReader { buf, pos: 0 };
    let method_code = r.u8()?;
    let pins_code = r.u8()?;
    let has_max_iter = r.u8()? != 0;
    let start_expmap = r.u8()? != 0;
    let refine_slim = r.u8()? != 0;
    let channel_id = r.u8()?;
    let tolerance = r.f64()?;
    let max_iter = r.u32()?;
    let budget = r.f64()?;
    let faces = if r.pos < r.buf.len() {
        read_opt_faces(&mut r)?
    } else {
        None
    };
    let channel = CornerChannelKind::from_id(channel_id)?;
    let method = match method_code {
        1 => UnwrapMethod::Expmap,
        2 => UnwrapMethod::Rectify,
        _ => UnwrapMethod::Lscm,
    };
    let pins = if pins_code == 1 {
        PinMode::Extent
    } else {
        PinMode::Boundary
    };
    Some((
        UnwrapJobParams {
            method,
            pins,
            tolerance,
            max_iterations: if has_max_iter {
                Some(max_iter as usize)
            } else {
                None
            },
            start_expmap,
            refine_slim,
        },
        channel,
        budget,
        faces,
    ))
}

fn decode_chart_mesh_params(
    buf: &[u8],
) -> Option<(
    ChartJobParams,
    f64,
    bool,
    CornerChannelKind,
    Option<Vec<i32>>,
)> {
    let mut r = BinReader { buf, pos: 0 };
    let max_charts = r.u32()? as usize;
    let max_distortion = r.f64()?;
    let max_normal_deviation = r.f64()?;
    let budget = r.f64()?;
    let apply_seams = r.u8()? != 0;
    let (channel, faces) = if r.pos < r.buf.len() {
        let channel_id = r.u8()?;
        let channel = CornerChannelKind::from_id(channel_id)?;
        let faces = if r.pos < r.buf.len() {
            read_opt_faces(&mut r)?
        } else {
            None
        };
        (channel, faces)
    } else {
        (CornerChannelKind::Uv0, None)
    };
    Some((
        ChartJobParams {
            max_charts,
            max_distortion,
            max_normal_deviation,
        },
        budget,
        apply_seams,
        channel,
        faces,
    ))
}

fn decode_straighten_mesh_params(
    buf: &[u8],
) -> Option<(f64, f64, bool, f64, CornerChannelKind, Option<Vec<i32>>)> {
    let mut r = BinReader { buf, pos: 0 };
    let max_angle = r.f64()?;
    let max_stretch = r.f64()?;
    let selected = r.u8()? != 0;
    let budget = r.f64()?;
    let (channel, faces) = if r.pos < r.buf.len() {
        let channel_id = r.u8()?;
        let channel = CornerChannelKind::from_id(channel_id)?;
        let faces = if r.pos < r.buf.len() {
            read_opt_faces(&mut r)?
        } else {
            None
        };
        (channel, faces)
    } else {
        (CornerChannelKind::Uv0, None)
    };
    Some((max_angle, max_stretch, selected, budget, channel, faces))
}

struct PackMeshExt {
    params: PackJobParams,
    channel: CornerChannelKind,
    write_only_index: i32,
    faces: Option<Vec<i32>>,
}

fn decode_pack_mesh_ext(buf: &[u8]) -> Option<PackMeshExt> {
    let mut r = BinReader { buf, pos: 0 };
    let params = decode_pack_params_reader(&mut r)?;
    let (channel, write_only_index, faces) = if r.pos < r.buf.len() {
        let channel_id = r.u8()?;
        let channel = CornerChannelKind::from_id(channel_id)?;
        let write_only_index = if r.pos < r.buf.len() { r.i32()? } else { -1 };
        let faces = if r.pos < r.buf.len() {
            read_opt_faces(&mut r)?
        } else {
            None
        };
        (channel, write_only_index, faces)
    } else {
        (CornerChannelKind::Uv0, -1, None)
    };
    Some(PackMeshExt {
        params,
        channel,
        write_only_index,
        faces,
    })
}

fn format_pack_mirror_json(mesh: &EditMesh, faces: &[i32], tolerance: f64) -> Option<String> {
    let has_mirrored = faces
        .iter()
        .any(|&f| mesh.is_face_alive(f) && (mesh.f_flags[f as usize] & FACE_MIRRORED) != 0);
    if !has_mirrored {
        return None;
    }
    let pairs = compute_mirror_pairs_full(mesh, faces, tolerance);
    let mut partner_entries: Vec<(i32, i32)> = pairs
        .partner
        .iter()
        .map(|(&copy, &(orig, _))| (copy, orig))
        .collect();
    partner_entries.sort_unstable_by_key(|&(c, _)| c);
    let partner_json: Vec<String> = partner_entries
        .iter()
        .map(|&(c, o)| format!("[{c},{o}]"))
        .collect();
    Some(format!(
        "{{\"pairs\":{},\"partner\":[{}],\"unpaired\":{},\"asymmetric\":{}}}",
        partner_entries.len(),
        partner_json.join(","),
        fmt_i32_array(&pairs.unpaired),
        fmt_i32_array(&pairs.asymmetric)
    ))
}

fn decode_plan_mesh_params(buf: &[u8]) -> Option<PlanSeamsParams> {
    let mut r = BinReader { buf, pos: 0 };
    let mirror = match r.u8()? {
        1 => PlanMirrorMode::Mirrored,
        _ => PlanMirrorMode::Unique,
    };
    let hard_angle = r.f64()?;
    let small_group = r.f64()?;
    let max_stretch = r.f64()?;
    let max_rounds = r.f64()?;
    let slit_rounds = r.f64()?;
    let material_borders = r.u8()? != 0;
    let tag_borders = r.u8()? != 0;
    let rs_kind = r.u8()?;
    let rs_angle = r.f64()?;
    let respect_sharp = match rs_kind {
        1 => RespectSharp::Bool(true),
        2 => RespectSharp::Flat,
        3 => RespectSharp::Smooth,
        4 => RespectSharp::AutoSmooth(rs_angle),
        _ => RespectSharp::Bool(false),
    };
    let refine_slim = r.u8()? != 0;
    let has_min_width = r.u8()? != 0;
    let min_width_val = r.f64()?;
    let has_min_area = r.u8()? != 0;
    let min_area_val = r.f64()?;
    let has_max_length = r.u8()? != 0;
    let max_length_val = r.f64()?;
    let manual = r.u8()? != 0;
    let merge_marked = r.u8()? != 0;
    let avoid_cost = r.f64()?;
    let tolerance = r.f64()?;
    let budget = r.f64()?;
    let faces = read_opt_faces(&mut r)?;
    let force = read_i32_vec(&mut r)?;
    let forbid = read_i32_vec(&mut r)?;
    let avoid = read_i32_vec(&mut r)?;
    Some(PlanSeamsParams {
        faces,
        mirror,
        hard_angle,
        small_group,
        max_stretch,
        max_rounds,
        slit_rounds,
        material_borders,
        tag_borders,
        respect_sharp,
        refine_slim,
        min_width: if has_min_width {
            Some(min_width_val)
        } else {
            None
        },
        min_area: if has_min_area {
            Some(min_area_val)
        } else {
            None
        },
        max_length: if has_max_length {
            Some(max_length_val)
        } else {
            None
        },
        manual,
        merge_marked,
        force,
        forbid,
        avoid,
        avoid_cost,
        tolerance,
        budget,
    })
}

fn serialize_plan_report(rep: &PlanSeamsReport) -> Vec<u8> {
    let mirror_field = match &rep.mirror {
        Some(m) => format!(
            ",\"mirror\":{{\"pairs\":{},\"unpaired\":{},\"asymmetric\":{}}}",
            m.pairs,
            fmt_i32_array(&m.unpaired),
            fmt_i32_array(&m.asymmetric)
        ),
        None => String::new(),
    };
    format!(
        "{{\"planned\":{},\"seams\":{},\"semantic\":{},\"merged\":{},\"pruned\":{},\"cuts\":{},\"islands\":{},\"unresolved\":{},\"stuck\":{},\"stretchLinf\":{},\"thin\":{},\"sources\":{{\"part\":{},\"patch\":{},\"feature\":{},\"curvature\":{}}}{}}}",
        rep.planned,
        rep.seams,
        rep.semantic,
        rep.merged,
        rep.pruned,
        rep.cuts,
        rep.islands,
        rep.unresolved,
        rep.stuck,
        json_f64(rep.stretch_linf),
        rep.thin,
        rep.sources.part,
        rep.sources.patch,
        rep.sources.feature,
        rep.sources.curvature,
        mirror_field
    )
    .into_bytes()
}

fn run_solve_sparse_full(payload: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let mut r = WireReader::new(payload);
    let method_code = r.read_u32()?;
    let has_tol = r.read_u8()? != 0;
    let tol = r.read_f64()?;
    let has_max_iter = r.read_u8()? != 0;
    let max_iter = r.read_u32()?;
    let precond_jacobi = r.read_u8()? != 0;
    let budget = r.read_f64()?;
    let csr_bytes = r.read_blob()?;
    let rhs_bytes = r.read_blob()?;
    let init_bytes = r.read_blob()?;

    let a = match decode_fxcs(csr_bytes) {
        Ok(m) => m,
        Err(be) => return Ok((1, serialize_err(&be))),
    };
    let b = decode_vec_f64(rhs_bytes);
    let init_vec = if !init_bytes.is_empty() {
        Some(decode_vec_f64(init_bytes))
    } else {
        None
    };
    let method = match method_code {
        0 => SolveMethod::Cg,
        1 => SolveMethod::PcgJacobi,
        _ => SolveMethod::Cgls,
    };
    let params = SolveParams {
        method,
        tolerance: if has_tol { Some(tol) } else { None },
        max_iterations: if has_max_iter {
            Some(max_iter as usize)
        } else {
            None
        },
        jacobi_precondition: precond_jacobi,
    };
    let mut work = WorkBudget::new(budget);
    match solve_sparse_full(&a, &b, &params, &mut work, init_vec.as_deref()) {
        Ok(solved) => {
            let json = format!(
                "{{\"rows\":{},\"cols\":{},\"nnz\":{},\"iterations\":{},\"residual\":{},\"workSpent\":{}}}",
                a.rows,
                a.cols,
                a.values.len(),
                solved.iterations,
                json_f64(solved.residual),
                json_f64(work.units)
            );
            let sol_bytes = encode_vec_f64(&solved.x);
            Ok((0, pack_json_and_payload(&json, &sol_bytes)))
        }
        Err(be) => Ok((1, serialize_err(&be))),
    }
}

fn run_least_squares_cholesky(payload: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let mut r = WireReader::new(payload);
    let budget = r.read_f64()?;
    let csr_bytes = r.read_blob()?;
    let rhs_bytes = r.read_blob()?;
    let a = match decode_fxcs(csr_bytes) {
        Ok(m) => m,
        Err(be) => return Ok((1, serialize_err(&be))),
    };
    let b = decode_vec_f64(rhs_bytes);
    let mut work = WorkBudget::new(budget);
    match least_squares_cholesky(&a, &b, &mut work) {
        Ok(Some(solved)) => {
            let json = format!(
                "{{\"iterations\":{},\"residual\":{},\"workSpent\":{}}}",
                solved.iterations,
                json_f64(solved.residual),
                json_f64(work.units)
            );
            let sol_bytes = encode_vec_f64(&solved.x);
            Ok((0, pack_json_and_payload(&json, &sol_bytes)))
        }
        Ok(None) => Ok((
            2,
            format!("{{\"workSpent\":{}}}", json_f64(work.units)).into_bytes(),
        )),
        Err(be) => Ok((1, serialize_err(&be))),
    }
}

fn run_uv_slim_full(payload: &[u8]) -> Result<(i32, Vec<u8>), KernelError> {
    let mut r = WireReader::new(payload);
    let point_count = r.read_u32()? as usize;
    let tri_index_count = r.read_u32()? as usize;
    let has_disk = r.read_u8()? != 0;
    let disk_len = r.read_u32()? as usize;
    let has_iters = r.read_u8()? != 0;
    let iters = r.read_u32()? as usize;
    let budget = r.read_f64()?;
    let p_raw = r.read_f64_vec(point_count * 3)?;
    let points: Vec<[f64; 3]> = p_raw.chunks_exact(3).map(|c| [c[0], c[1], c[2]]).collect();
    let tris: Vec<usize> = r
        .read_u32_vec(tri_index_count)?
        .into_iter()
        .map(|v| v as usize)
        .collect();
    let disk_vec: Vec<usize> = if has_disk {
        r.read_u32_vec(disk_len)?
            .into_iter()
            .map(|v| v as usize)
            .collect()
    } else {
        Vec::new()
    };
    let start = r.read_f64_vec(point_count * 2)?;
    let fixed_bytes = r.read_blob()?;
    let fixed_opt = if !fixed_bytes.is_empty() {
        Some(fixed_bytes)
    } else {
        None
    };
    let island = SlimIsland {
        points: &points,
        triangles: &tris,
        disk: if has_disk { Some(&disk_vec) } else { None },
    };
    let mut work = WorkBudget::new(budget);
    let max_it = if has_iters { Some(iters) } else { None };
    match slim(&island, &start, &mut work, fixed_opt, max_it) {
        Ok(Some(res)) => {
            let json = format!(
                "{{\"iterations\":{},\"energy\":{},\"tutte\":{},\"workSpent\":{}}}",
                res.iterations,
                json_f64(res.energy),
                res.tutte,
                json_f64(work.units)
            );
            let uv_bytes = encode_vec_f64(&res.uv);
            Ok((0, pack_json_and_payload(&json, &uv_bytes)))
        }
        Ok(None) => Ok((
            2,
            format!("{{\"workSpent\":{}}}", json_f64(work.units)).into_bytes(),
        )),
        Err(be) => Ok((1, serialize_err(&be))),
    }
}

fn run_uv_slim_energy(payload: &[u8]) -> Result<Vec<u8>, KernelError> {
    let mut r = WireReader::new(payload);
    let point_count = r.read_u32()? as usize;
    let tri_index_count = r.read_u32()? as usize;
    let p_raw = r.read_f64_vec(point_count * 3)?;
    let points: Vec<[f64; 3]> = p_raw.chunks_exact(3).map(|c| [c[0], c[1], c[2]]).collect();
    let tris: Vec<usize> = r
        .read_u32_vec(tri_index_count)?
        .into_iter()
        .map(|v| v as usize)
        .collect();
    let uv = r.read_f64_vec(point_count * 2)?;
    let island = SlimIsland {
        points: &points,
        triangles: &tris,
        disk: None,
    };
    Ok(slim_energy(&island, &uv).to_le_bytes().to_vec())
}

fn run_uv_overlap_pairs(payload: &[u8]) -> Result<Vec<u8>, KernelError> {
    let mut r = WireReader::new(payload);
    let tri_index_count = r.read_u32()? as usize;
    let uv_f64_len = r.read_u32()? as usize;
    let tris: Vec<usize> = r
        .read_u32_vec(tri_index_count)?
        .into_iter()
        .map(|v| v as usize)
        .collect();
    let uv = r.read_f64_vec(uv_f64_len)?;
    Ok((overlap_pairs(&tris, &uv) as u32).to_le_bytes().to_vec())
}

fn exec_uv_measure_mesh(
    rt: &ProtocolRuntime,
    mesh_handle: u64,
    channel_id: u32,
) -> Result<(i32, Vec<u8>), KernelError> {
    let Some(channel) = CornerChannelKind::from_id(channel_id as u8) else {
        return Ok((
            1,
            serialize_err(&BevelError {
                code: "model-invalid-argument",
                message: "invalid corner channel".to_string(),
                detail_json: format!("{{\"channel\":{channel_id}}}"),
                hint: None,
            }),
        ));
    };
    let mesh = rt.mesh(mesh_handle)?;
    match measure_uv_full(mesh, channel) {
        Ok(rep) => Ok((0, serialize_measure_uv_report(&rep))),
        Err(be) => Ok((1, serialize_err(&be))),
    }
}

fn exec_uv_self_overlaps_mesh(
    rt: &ProtocolRuntime,
    mesh_handle: u64,
    channel_id: u32,
) -> Result<(i32, Vec<u8>), KernelError> {
    let Some(channel) = CornerChannelKind::from_id(channel_id as u8) else {
        return Ok((
            1,
            serialize_err(&BevelError {
                code: "model-invalid-argument",
                message: "invalid corner channel".to_string(),
                detail_json: format!("{{\"channel\":{channel_id}}}"),
                hint: None,
            }),
        ));
    };
    let mesh = rt.mesh(mesh_handle)?;
    match uv_self_overlaps_full(mesh, channel) {
        Ok(counts) => {
            let items: Vec<String> = counts.iter().map(|c| c.to_string()).collect();
            Ok((0, format!("[{}]", items.join(",")).into_bytes()))
        }
        Err(be) => Ok((1, serialize_err(&be))),
    }
}

fn exec_uv_unwrap_mesh(
    rt: &mut ProtocolRuntime,
    mesh_handle: u64,
    params_bytes: &[u8],
) -> Result<(i32, Vec<u8>), KernelError> {
    let Some((params, channel, budget, faces)) = decode_unwrap_mesh_params(params_bytes) else {
        return Ok((
            1,
            serialize_err(&BevelError {
                code: "model-invalid-argument",
                message: "invalid unwrap params encoding".to_string(),
                detail_json: "{}".to_string(),
                hint: None,
            }),
        ));
    };
    let (compacted, fxem) = {
        let mesh = rt.mesh(mesh_handle)?;
        compact_for_uv_job_subset(mesh, faces.as_deref(), None, false)
    };
    let mut work = WorkBudget::new(budget);
    match run_unwrap_job_full(&fxem, &params, &mut work) {
        Ok(out) => {
            let mesh = rt.mesh_mut(mesh_handle)?;
            let live_uvs = apply_compacted_corner_uvs(mesh, &compacted, channel, &out.corner_uvs);
            let live_fi = remap_compacted_face_ids(mesh, &compacted, &out.face_island);
            Ok((0, serialize_unwrap_output(&live_fi, &out, &live_uvs)))
        }
        Err(be) => Ok((1, serialize_err(&be))),
    }
}

fn exec_uv_chart_mesh(
    rt: &mut ProtocolRuntime,
    mesh_handle: u64,
    params_bytes: &[u8],
) -> Result<(i32, Vec<u8>), KernelError> {
    let Some((params, budget, apply_seams, _channel, faces)) =
        decode_chart_mesh_params(params_bytes)
    else {
        return Ok((
            1,
            serialize_err(&BevelError {
                code: "model-invalid-argument",
                message: "invalid chart params encoding".to_string(),
                detail_json: "{}".to_string(),
                hint: None,
            }),
        ));
    };
    let (compacted, fxem) = {
        let mesh = rt.mesh(mesh_handle)?;
        compact_for_uv_job_subset(mesh, faces.as_deref(), None, false)
    };
    let mut work = WorkBudget::new(budget);
    match run_chart_job_full(&fxem, &params, &mut work) {
        Ok(out) => {
            let mesh = rt.mesh_mut(mesh_handle)?;
            let live_fc = remap_compacted_face_ids(mesh, &compacted, &out.face_chart);
            let edge_cap = (mesh.half_high_water as usize) >> 1;
            let mut live_cuts = vec![0u8; edge_cap];
            for (ce, &cut) in out.cuts.iter().enumerate() {
                if cut != 0 {
                    if let Some(&orig_e) = compacted.edge_map.get(ce) {
                        let eu = orig_e as usize;
                        if orig_e != u32::MAX && eu < edge_cap {
                            live_cuts[eu] = 1;
                            if apply_seams {
                                mesh.e_flags[eu] |= EDGE_SEAM;
                            }
                        }
                    }
                }
            }
            if apply_seams {
                mesh.shape_stamp = mesh.shape_stamp.wrapping_add(1);
            }
            Ok((0, serialize_chart_output(&live_fc, &out, &live_cuts)))
        }
        Err(be) => Ok((1, serialize_err(&be))),
    }
}

fn exec_uv_straighten_mesh(
    rt: &mut ProtocolRuntime,
    mesh_handle: u64,
    params_bytes: &[u8],
) -> Result<(i32, Vec<u8>), KernelError> {
    let Some((max_angle, max_stretch, selected, budget, channel, faces)) =
        decode_straighten_mesh_params(params_bytes)
    else {
        return Ok((
            1,
            serialize_err(&BevelError {
                code: "model-invalid-argument",
                message: "invalid straighten params encoding".to_string(),
                detail_json: "{}".to_string(),
                hint: None,
            }),
        ));
    };
    let (compacted, fxem) = {
        let mesh = rt.mesh(mesh_handle)?;
        compact_for_uv_job_subset(mesh, faces.as_deref(), Some(channel), faces.is_some())
    };
    let mut work = WorkBudget::new(budget);
    match run_straighten_job_full(&fxem, max_angle, max_stretch, selected, &mut work) {
        Ok(out) => {
            let mesh = rt.mesh_mut(mesh_handle)?;
            let live_uvs = apply_compacted_corner_uvs(mesh, &compacted, channel, &out.corner_uvs);
            let live_fi = remap_compacted_face_ids(mesh, &compacted, &out.face_island);
            Ok((0, serialize_straighten_output(&live_fi, &out, &live_uvs)))
        }
        Err(be) => Ok((1, serialize_err(&be))),
    }
}

fn exec_uv_pack_meshes(
    rt: &mut ProtocolRuntime,
    handles: &[u64],
    params_bytes: &[u8],
    budget: f64,
) -> Result<(i32, Vec<u8>), KernelError> {
    let Some(ext) = decode_pack_mesh_ext(params_bytes) else {
        return Ok((
            1,
            serialize_err(&BevelError {
                code: "model-invalid-argument",
                message: "invalid pack params encoding".to_string(),
                detail_json: "{}".to_string(),
                hint: None,
            }),
        ));
    };
    let primary_idx =
        if ext.write_only_index >= 0 && (ext.write_only_index as usize) < handles.len() {
            ext.write_only_index as usize
        } else {
            0
        };
    let mut compacted_list: Vec<CompactedMesh> = Vec::with_capacity(handles.len());
    let mut fxem_list: Vec<Vec<u8>> = Vec::with_capacity(handles.len());
    for (idx, &h) in handles.iter().enumerate() {
        let mesh = rt.mesh(h)?;
        let sub_faces = if idx == primary_idx {
            ext.faces.as_deref()
        } else {
            None
        };
        let (compacted, fxem) =
            compact_for_uv_job_subset(mesh, sub_faces, Some(ext.channel), false);
        compacted_list.push(compacted);
        fxem_list.push(fxem);
    }
    let input_slices: Vec<&[u8]> = fxem_list.iter().map(Vec::as_slice).collect();
    let mut work = WorkBudget::new(budget);
    match run_pack_job_full(&input_slices, &ext.params, &mut work) {
        Ok(out) => {
            let mut live_outputs: Vec<Vec<u8>> = Vec::with_capacity(handles.len());
            let mut first_face_island: Vec<i32> = Vec::new();
            for (idx, &h) in handles.iter().enumerate() {
                let should_write =
                    ext.write_only_index < 0 || idx == (ext.write_only_index as usize);
                if should_write {
                    let mesh = rt.mesh_mut(h)?;
                    let live_uvs = apply_compacted_corner_uvs(
                        mesh,
                        &compacted_list[idx],
                        ext.channel,
                        &out.outputs[idx],
                    );
                    if idx == 0 {
                        first_face_island =
                            remap_compacted_face_ids(mesh, &compacted_list[0], &out.face_island);
                    }
                    live_outputs.push(live_uvs);
                } else {
                    if idx == 0 {
                        let mesh = rt.mesh(h)?;
                        first_face_island =
                            remap_compacted_face_ids(mesh, &compacted_list[0], &out.face_island);
                    }
                    live_outputs.push(Vec::new());
                }
            }
            let mirror_json = if let Some(&primary_h) = handles.get(primary_idx) {
                let mesh = rt.mesh(primary_h)?;
                let target_faces: Vec<i32> = match &ext.faces {
                    Some(fs) => fs
                        .iter()
                        .copied()
                        .filter(|&f| mesh.is_face_alive(f))
                        .collect(),
                    None => mesh.faces(),
                };
                format_pack_mirror_json(
                    mesh,
                    &target_faces,
                    ext.params.mirror_tolerance.unwrap_or(1e-5),
                )
            } else {
                None
            };
            Ok((
                0,
                serialize_pack_output(
                    &first_face_island,
                    &out,
                    &live_outputs,
                    mirror_json.as_deref(),
                ),
            ))
        }
        Err(be) => Ok((1, serialize_err(&be))),
    }
}

fn exec_uv_plan_mesh(
    rt: &mut ProtocolRuntime,
    mesh_handle: u64,
    params_bytes: &[u8],
) -> Result<(i32, Vec<u8>), KernelError> {
    let Some(params) = decode_plan_mesh_params(params_bytes) else {
        return Ok((
            1,
            serialize_err(&BevelError {
                code: "model-invalid-argument",
                message: "invalid plan params encoding".to_string(),
                detail_json: "{}".to_string(),
                hint: None,
            }),
        ));
    };
    let mesh = rt.mesh_mut(mesh_handle)?;
    match run_plan_seams_full(mesh, &params) {
        Ok(rep) => Ok((0, serialize_plan_report(&rep))),
        Err(be) => Ok((1, serialize_err(&be))),
    }
}

#[inline(never)]
pub fn dispatch(
    rt: &mut ProtocolRuntime,
    submethod: &str,
    payload: &[u8],
) -> Result<Vec<u8>, KernelError> {
    match submethod {
        "solve_sparse" => {
            let (st, blob) = run_solve_sparse_full(payload)?;
            Ok(pack_rpc_reply(st, blob))
        }
        "least_squares_cholesky" => {
            let (st, blob) = run_least_squares_cholesky(payload)?;
            Ok(pack_rpc_reply(st, blob))
        }
        "slim" => {
            let (st, blob) = run_uv_slim_full(payload)?;
            Ok(pack_rpc_reply(st, blob))
        }
        "slim_energy" => run_uv_slim_energy(payload),
        "overlap_pairs" => run_uv_overlap_pairs(payload),
        "measure_full" => {
            let mut r = WireReader::new(payload);
            let channel_id = r.read_u32()?;
            let bytes = r.read_bytes(r.remaining())?;
            let Some(channel) = CornerChannelKind::from_id(channel_id as u8) else {
                return Ok(pack_rpc_reply(
                    1,
                    serialize_err(&BevelError {
                        code: "model-invalid-argument",
                        message: "invalid corner channel".to_string(),
                        detail_json: format!("{{\"channel\":{channel_id}}}"),
                        hint: None,
                    }),
                ));
            };
            let mesh = match decode_fxem_lenient(bytes) {
                Ok(m) => m,
                Err(be) => return Ok(pack_rpc_reply(1, serialize_err(&be))),
            };
            match measure_uv_full(&mesh, channel) {
                Ok(rep) => Ok(pack_rpc_reply(0, serialize_measure_uv_report(&rep))),
                Err(be) => Ok(pack_rpc_reply(1, serialize_err(&be))),
            }
        }
        "self_overlaps_full" => {
            let mut r = WireReader::new(payload);
            let channel_id = r.read_u32()?;
            let bytes = r.read_bytes(r.remaining())?;
            let Some(channel) = CornerChannelKind::from_id(channel_id as u8) else {
                return Ok(pack_rpc_reply(
                    1,
                    serialize_err(&BevelError {
                        code: "model-invalid-argument",
                        message: "invalid corner channel".to_string(),
                        detail_json: format!("{{\"channel\":{channel_id}}}"),
                        hint: None,
                    }),
                ));
            };
            let mesh = match decode_fxem_lenient(bytes) {
                Ok(m) => m,
                Err(be) => return Ok(pack_rpc_reply(1, serialize_err(&be))),
            };
            match uv_self_overlaps_full(&mesh, channel) {
                Ok(counts) => {
                    let items: Vec<String> = counts.iter().map(|c| c.to_string()).collect();
                    Ok(pack_rpc_reply(
                        0,
                        format!("[{}]", items.join(",")).into_bytes(),
                    ))
                }
                Err(be) => Ok(pack_rpc_reply(1, serialize_err(&be))),
            }
        }
        "unwrap_job" => {
            let mut r = WireReader::new(payload);
            let method_code = r.read_u32()?;
            let pins_code = r.read_u32()?;
            let tolerance = r.read_f64()?;
            let has_max_iter = r.read_u8()? != 0;
            let max_iter = r.read_u32()?;
            let start_expmap = r.read_u8()? != 0;
            let refine_slim = r.read_u8()? != 0;
            let budget = r.read_f64()?;
            let bytes = r.read_bytes(r.remaining())?;
            let method = match method_code {
                1 => UnwrapMethod::Expmap,
                2 => UnwrapMethod::Rectify,
                _ => UnwrapMethod::Lscm,
            };
            let pins = if pins_code == 1 {
                PinMode::Extent
            } else {
                PinMode::Boundary
            };
            let params = UnwrapJobParams {
                method,
                pins,
                tolerance,
                max_iterations: if has_max_iter {
                    Some(max_iter as usize)
                } else {
                    None
                },
                start_expmap,
                refine_slim,
            };
            let mut work = WorkBudget::new(budget);
            match run_unwrap_job_full(bytes, &params, &mut work) {
                Ok(out) => Ok(pack_rpc_reply(
                    0,
                    serialize_unwrap_output(&out.face_island, &out, &out.corner_uvs),
                )),
                Err(be) => Ok(pack_rpc_reply(1, serialize_err(&be))),
            }
        }
        "chart_job" => {
            let mut r = WireReader::new(payload);
            let max_charts = r.read_u32()? as usize;
            let max_distortion = r.read_f64()?;
            let max_normal_deviation = r.read_f64()?;
            let budget = r.read_f64()?;
            let bytes = r.read_bytes(r.remaining())?;
            let params = ChartJobParams {
                max_charts,
                max_distortion,
                max_normal_deviation,
            };
            let mut work = WorkBudget::new(budget);
            match run_chart_job_full(bytes, &params, &mut work) {
                Ok(out) => Ok(pack_rpc_reply(
                    0,
                    serialize_chart_output(&out.face_chart, &out, &out.cuts),
                )),
                Err(be) => Ok(pack_rpc_reply(1, serialize_err(&be))),
            }
        }
        "straighten_job" => {
            let mut r = WireReader::new(payload);
            let max_angle = r.read_f64()?;
            let max_stretch = r.read_f64()?;
            let selected = r.read_u8()? != 0;
            let budget = r.read_f64()?;
            let bytes = r.read_bytes(r.remaining())?;
            let mut work = WorkBudget::new(budget);
            match run_straighten_job_full(bytes, max_angle, max_stretch, selected, &mut work) {
                Ok(out) => Ok(pack_rpc_reply(
                    0,
                    serialize_straighten_output(&out.face_island, &out, &out.corner_uvs),
                )),
                Err(be) => Ok(pack_rpc_reply(1, serialize_err(&be))),
            }
        }
        "pack_job" => {
            let mut r = WireReader::new(payload);
            let budget = r.read_f64()?;
            let input_count = r.read_u32()? as usize;
            let mut owned_inputs: Vec<&[u8]> = Vec::with_capacity(input_count);
            for _ in 0..input_count {
                owned_inputs.push(r.read_blob()?);
            }
            let params_bytes = r.read_bytes(r.remaining())?;
            let Some(params) = decode_pack_params(params_bytes) else {
                return Ok(pack_rpc_reply(
                    1,
                    serialize_err(&BevelError {
                        code: "model-invalid-argument",
                        message: "invalid pack params encoding".to_string(),
                        detail_json: "{}".to_string(),
                        hint: None,
                    }),
                ));
            };
            let mut work = WorkBudget::new(budget);
            match run_pack_job_full(&owned_inputs, &params, &mut work) {
                Ok(out) => Ok(pack_rpc_reply(
                    0,
                    serialize_pack_output(&out.face_island, &out, &out.outputs, None),
                )),
                Err(be) => Ok(pack_rpc_reply(1, serialize_err(&be))),
            }
        }
        "measure_mesh" => {
            let mut r = WireReader::new(payload);
            let mesh_handle = r.read_u64()?;
            let channel_id = r.read_u32()?;
            let (st, blob) = exec_uv_measure_mesh(rt, mesh_handle, channel_id)?;
            Ok(pack_rpc_reply(st, blob))
        }
        "self_overlaps_mesh" => {
            let mut r = WireReader::new(payload);
            let mesh_handle = r.read_u64()?;
            let channel_id = r.read_u32()?;
            let (st, blob) = exec_uv_self_overlaps_mesh(rt, mesh_handle, channel_id)?;
            Ok(pack_rpc_reply(st, blob))
        }
        "unwrap_mesh" => {
            let mut r = WireReader::new(payload);
            let mesh_handle = r.read_u64()?;
            let rest = r.read_bytes(r.remaining())?;
            let (st, blob) = exec_uv_unwrap_mesh(rt, mesh_handle, rest)?;
            Ok(pack_rpc_reply(st, blob))
        }
        "chart_mesh" => {
            let mut r = WireReader::new(payload);
            let mesh_handle = r.read_u64()?;
            let rest = r.read_bytes(r.remaining())?;
            let (st, blob) = exec_uv_chart_mesh(rt, mesh_handle, rest)?;
            Ok(pack_rpc_reply(st, blob))
        }
        "straighten_mesh" => {
            let mut r = WireReader::new(payload);
            let mesh_handle = r.read_u64()?;
            let rest = r.read_bytes(r.remaining())?;
            let (st, blob) = exec_uv_straighten_mesh(rt, mesh_handle, rest)?;
            Ok(pack_rpc_reply(st, blob))
        }
        "pack_mesh" => {
            let mut r = WireReader::new(payload);
            let mesh_handle = r.read_u64()?;
            let rest = r.read_bytes(r.remaining())?;
            if rest.len() < 8 {
                return Ok(pack_rpc_reply(
                    1,
                    serialize_err(&BevelError {
                        code: "model-invalid-argument",
                        message: "invalid pack params encoding".to_string(),
                        detail_json: "{}".to_string(),
                        hint: None,
                    }),
                ));
            }
            let budget = f64::from_le_bytes([
                rest[0], rest[1], rest[2], rest[3], rest[4], rest[5], rest[6], rest[7],
            ]);
            let (st, blob) = exec_uv_pack_meshes(rt, &[mesh_handle], &rest[8..], budget)?;
            Ok(pack_rpc_reply(st, blob))
        }
        "pack_meshes" => {
            let mut r = WireReader::new(payload);
            let budget = r.read_f64()?;
            let handle_count = r.read_u32()? as usize;
            let mut handles = Vec::with_capacity(handle_count);
            for _ in 0..handle_count {
                handles.push(r.read_u64()?);
            }
            let params_bytes = r.read_bytes(r.remaining())?;
            let (st, blob) = exec_uv_pack_meshes(rt, &handles, params_bytes, budget)?;
            Ok(pack_rpc_reply(st, blob))
        }
        "plan_mesh" => {
            let mut r = WireReader::new(payload);
            let handle = r.read_u64()?;
            let rest = r.read_bytes(r.remaining())?;
            let (st, blob) = exec_uv_plan_mesh(rt, handle, rest)?;
            Ok(pack_rpc_reply(st, blob))
        }
        _ => Err(KernelError::new(
            KernelErrorCode::CapabilityUnavailable,
            "method",
            format!("unknown uv_jobs RPC method 'rpc.uv_job.{submethod}'"),
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use forgeax_modeling_kernel::ops::primitives::{append_box, Attribution};
    use forgeax_modeling_kernel::uv::fxem::encode_fxem;

    fn split_json_payload(blob: &[u8]) -> (&str, &[u8]) {
        let jlen = u32::from_le_bytes(blob[0..4].try_into().unwrap()) as usize;
        (
            std::str::from_utf8(&blob[4..4 + jlen]).unwrap(),
            &blob[4 + jlen..],
        )
    }

    fn make_pack_params_bytes(resolution: u32, padding: u32) -> Vec<u8> {
        let mut b = Vec::new();
        b.extend_from_slice(&resolution.to_le_bytes());
        b.extend_from_slice(&padding.to_le_bytes());
        b.push(1); // rotate
        b.push(1); // normalize
        b.push(0); // skyline
        b.extend_from_slice(&90u32.to_le_bytes()); // rotate_step
        b.push(0); // stack = none
        b.push(0); // no mirror_tolerance
        b.extend_from_slice(&1e-5f64.to_le_bytes());
        b.push(1); // orient = straight
        b.push(0); // snap = false
        b.push(0); // fill = none
        b.push(0); // no groups
        b.push(0); // no tiles
        b.push(0); // no priority
        b.push(0); // no density
        b
    }

    #[test]
    fn uv_handle_jobs_match_fxem_and_mutate_in_place() {
        let mut rt = ProtocolRuntime::new();
        let mut m = EditMesh::new();
        append_box(
            &mut m,
            [1.0, 1.0, 1.0],
            [1, 1, 1],
            [0.0, 0.0, 0.0],
            Attribution::default(),
        )
        .unwrap();
        let fxem_initial = encode_fxem(&m, &FxemNames::from_mesh(&m));
        let h = rt.meshes.insert(m).0;

        // 1. Chart with apply_seams = true
        let mut chart_p = Vec::new();
        chart_p.extend_from_slice(&6u32.to_le_bytes());
        chart_p.extend_from_slice(&1.5f64.to_le_bytes());
        chart_p.extend_from_slice(&60.0f64.to_le_bytes());
        chart_p.extend_from_slice(&1e8f64.to_le_bytes());
        chart_p.push(1u8); // apply_seams
        let (c_rc, c_blob) = exec_uv_chart_mesh(&mut rt, h, &chart_p).unwrap();
        assert_eq!(c_rc, 0);
        let (c_json, c_cuts) = split_json_payload(&c_blob);
        assert!(c_json.contains("\"charts\":["));
        let cut_count: usize = c_cuts.iter().filter(|&&b| b != 0).count();
        assert!(cut_count > 0);
        // Verify seams were applied in-place
        let seam_edges: usize = rt
            .mesh(h)
            .unwrap()
            .edges()
            .into_iter()
            .filter(|&e| (rt.mesh(h).unwrap().e_flags[e as usize] & EDGE_SEAM) != 0)
            .count();
        assert_eq!(seam_edges, cut_count);

        // Compare chart metrics against FXEM chart job
        let mut w_chart = WorkBudget::new(1e8);
        let fx_chart = run_chart_job_full(
            &fxem_initial,
            &ChartJobParams {
                max_charts: 6,
                max_distortion: 1.5,
                max_normal_deviation: 60.0,
            },
            &mut w_chart,
        )
        .unwrap();
        assert!(c_json.contains(&fx_chart.metrics_json));

        // 2. Unwrap in-place onto uv0
        let fxem_seamed = {
            let mesh = rt.mesh(h).unwrap();
            encode_fxem(mesh, &FxemNames::from_mesh(mesh))
        };
        let mut unwrap_p = Vec::new();
        unwrap_p.push(0); // lscm
        unwrap_p.push(0); // boundary
        unwrap_p.push(0); // no max_iter
        unwrap_p.push(0); // no start_expmap
        unwrap_p.push(0); // no refine_slim
        unwrap_p.push(0); // channel uv0
        unwrap_p.extend_from_slice(&1e-6f64.to_le_bytes());
        unwrap_p.extend_from_slice(&0u32.to_le_bytes());
        unwrap_p.extend_from_slice(&1e8f64.to_le_bytes());
        let (u_rc, u_blob) = exec_uv_unwrap_mesh(&mut rt, h, &unwrap_p).unwrap();
        assert_eq!(u_rc, 0);
        let (u_json, u_uvs) = split_json_payload(&u_blob);
        assert!(u_json.contains("\"islands\":["));
        assert_eq!(u_uvs.len(), 6 * 4 * 8);

        // Compare unwrap against FXEM unwrap
        let mut w_unw = WorkBudget::new(1e8);
        let fx_unw = run_unwrap_job_full(
            &fxem_seamed,
            &UnwrapJobParams {
                method: UnwrapMethod::Lscm,
                pins: PinMode::Boundary,
                tolerance: 1e-6,
                max_iterations: None,
                start_expmap: false,
                refine_slim: false,
            },
            &mut w_unw,
        )
        .unwrap();
        assert!(u_json.contains(&fx_unw.metrics_json));

        // 3. Measure & self-overlaps directly on handle (zero FXEM)
        let (m_rc, m_blob) = exec_uv_measure_mesh(&rt, h, 0).unwrap();
        assert_eq!(m_rc, 0);
        let (m_json, m_payload) = split_json_payload(&m_blob);
        assert!(m_json.contains("\"faceHighWater\":6"));
        assert_eq!(m_payload.len(), 6 * 12);

        let (ov_rc, ov_blob) = exec_uv_self_overlaps_mesh(&rt, h, 0).unwrap();
        assert_eq!(ov_rc, 0);
        let ov_json = std::str::from_utf8(&ov_blob).unwrap();
        assert!(ov_json.starts_with('[') && ov_json.ends_with(']'));

        // 4. Straighten in-place
        let mut str_p = Vec::new();
        str_p.extend_from_slice(&20.0f64.to_le_bytes());
        str_p.extend_from_slice(&2.0f64.to_le_bytes());
        str_p.push(0); // selected = false
        str_p.extend_from_slice(&1e8f64.to_le_bytes());
        let (s_rc, s_blob) = exec_uv_straighten_mesh(&mut rt, h, &str_p).unwrap();
        assert_eq!(s_rc, 0);
        let (s_json, s_uvs) = split_json_payload(&s_blob);
        assert!(s_json.contains("\"islands\":["));
        assert_eq!(s_uvs.len(), 6 * 4 * 8);

        // 5. Pack single mesh in-place & compare against FXEM pack
        let fxem_before_pack = {
            let mesh = rt.mesh(h).unwrap();
            encode_fxem(mesh, &FxemNames::from_mesh(mesh))
        };
        let pack_params_bytes = make_pack_params_bytes(512, 4);
        let (p_rc, p_blob) = exec_uv_pack_meshes(&mut rt, &[h], &pack_params_bytes, 1e8).unwrap();
        assert_eq!(p_rc, 0);
        let (p_json, p_payload) = split_json_payload(&p_blob);
        assert!(p_json.contains("\"outputCount\":1"));
        let out0_len = u32::from_le_bytes(p_payload[0..4].try_into().unwrap()) as usize;
        assert_eq!(out0_len, 6 * 4 * 8);

        let mut w_pack = WorkBudget::new(1e8);
        let fx_pack = run_pack_job_full(
            &[&fxem_before_pack],
            &decode_pack_params(&pack_params_bytes).unwrap(),
            &mut w_pack,
        )
        .unwrap();
        assert!(p_json.contains(&fx_pack.metrics_json));

        // Every corner UV on the live mesh is now in [0, 1] after packing
        let packed_mesh = rt.mesh(h).unwrap();
        for f in packed_mesh.faces() {
            for ch in packed_mesh.face_halves(f) {
                let uv = packed_mesh.corner(CornerChannelKind::Uv0, ch).unwrap();
                assert!(uv[0] >= -1e-5 && uv[0] <= 1.0001);
                assert!(uv[1] >= -1e-5 && uv[1] <= 1.0001);
            }
        }

        // Invalid handle returns KernelError
        assert!(exec_uv_measure_mesh(&rt, 999_999, 0).is_err());
    }

    #[test]
    fn uv_handle_unwrap_preserves_free_list_holes() {
        let mut rt = ProtocolRuntime::new();
        let mut m = EditMesh::new();
        let v0 = m.add_vertex(0.0, 0.0, 0.0).unwrap();
        let v1 = m.add_vertex(1.0, 0.0, 0.0).unwrap();
        let v2 = m.add_vertex(1.0, 1.0, 0.0).unwrap();
        let v3 = m.add_vertex(0.0, 1.0, 0.0).unwrap();
        let v4 = m.add_vertex(2.0, 0.0, 0.0).unwrap();
        let v5 = m.add_vertex(2.0, 1.0, 0.0).unwrap();
        let v6 = m.add_vertex(3.0, 0.0, 0.0).unwrap();
        let v7 = m.add_vertex(3.0, 1.0, 0.0).unwrap();
        let _f0 = m.add_face(&[v0, v1, v2, v3], 0).unwrap();
        let f_del = m.add_face(&[v1, v4, v5, v2], 0).unwrap();
        let f2 = m.add_face(&[v4, v6, v7, v5], 0).unwrap();
        // Delete middle face leaving a free-list hole at face 1
        m.remove_face(f_del);
        assert_eq!(m.face_high_water, 3);
        assert_eq!(m.face_count(), 2);
        let h = rt.meshes.insert(m).0;

        let mut unwrap_p = Vec::new();
        unwrap_p.push(0); // lscm
        unwrap_p.push(0); // boundary
        unwrap_p.push(0); // no max_iter
        unwrap_p.push(0); // no start_expmap
        unwrap_p.push(0); // no refine_slim
        unwrap_p.push(0); // uv0
        unwrap_p.extend_from_slice(&1e-6f64.to_le_bytes());
        unwrap_p.extend_from_slice(&0u32.to_le_bytes());
        unwrap_p.extend_from_slice(&1e8f64.to_le_bytes());
        let (u_rc, u_blob) = exec_uv_unwrap_mesh(&mut rt, h, &unwrap_p).unwrap();
        assert_eq!(u_rc, 0);
        let (u_json, _) = split_json_payload(&u_blob);
        // faceIsland has length 3 with -1 at deleted face index 1
        assert!(
            u_json.contains("\"faceIsland\":[0,-1,1]")
                || u_json.contains("\"faceIsland\":[1,-1,0]")
        );
        // Measure directly on live mesh with hole succeeds
        assert_eq!(exec_uv_measure_mesh(&rt, h, 0).unwrap().0, 0);
        let mesh = rt.mesh(h).unwrap();
        for ch in mesh.face_halves(f2) {
            assert!(mesh.corner(CornerChannelKind::Uv0, ch).is_some());
        }
    }

    #[test]
    fn uv_handle_subset_channel_write_only_and_plan_mesh() {
        let mut rt = ProtocolRuntime::new();
        let mut m1 = EditMesh::new();
        append_box(
            &mut m1,
            [1.0, 1.0, 1.0],
            [1, 1, 1],
            [0.0, 0.0, 0.0],
            Attribution::default(),
        )
        .unwrap();
        let mut m2 = m1.clone();
        // Give m2 sentinel UVs on uv1 so we can verify writeOnlyIndex leaves peer untouched.
        for f in m2.faces() {
            for h in m2.face_halves(f) {
                m2.set_corner(CornerChannelKind::Uv1, h, &[0.25, 0.75]);
            }
        }
        // Actually unwrap m2 on uv1 so pack succeeds on both meshes.
        let h1 = rt.meshes.insert(m1).0;
        let h2 = rt.meshes.insert(m2).0;

        // 1. Plan seams on h1 in-place.
        let mut plan_p = Vec::new();
        plan_p.push(0); // unique
        plan_p.extend_from_slice(&75.0f64.to_le_bytes()); // hard_angle
        plan_p.extend_from_slice(&8.0f64.to_le_bytes()); // small_group
        plan_p.extend_from_slice(&1.6f64.to_le_bytes()); // max_stretch
        plan_p.extend_from_slice(&30.0f64.to_le_bytes()); // max_rounds
        plan_p.extend_from_slice(&2.0f64.to_le_bytes()); // slit_rounds
        plan_p.push(1); // material_borders
        plan_p.push(1); // tag_borders
        plan_p.push(0); // respect_sharp = false
        plan_p.extend_from_slice(&0.0f64.to_le_bytes()); // respect_sharp angle
        plan_p.push(0); // refine_slim = false
        plan_p.push(0); // has_min_width
        plan_p.extend_from_slice(&0.0f64.to_le_bytes());
        plan_p.push(0); // has_min_area
        plan_p.extend_from_slice(&0.0f64.to_le_bytes());
        plan_p.push(0); // has_max_length
        plan_p.extend_from_slice(&f64::INFINITY.to_le_bytes());
        plan_p.push(0); // manual
        plan_p.push(0); // merge_marked
        plan_p.extend_from_slice(&8.0f64.to_le_bytes()); // avoid_cost
        plan_p.extend_from_slice(&1e-5f64.to_le_bytes()); // tolerance
        plan_p.extend_from_slice(&1e8f64.to_le_bytes()); // budget
        plan_p.push(0); // has_faces = false
        plan_p.extend_from_slice(&0u32.to_le_bytes()); // force
        plan_p.extend_from_slice(&0u32.to_le_bytes()); // forbid
        plan_p.extend_from_slice(&0u32.to_le_bytes()); // avoid
        let (pl_rc, pl_blob) = exec_uv_plan_mesh(&mut rt, h1, &plan_p).unwrap();
        assert_eq!(pl_rc, 0);
        let plan_json = std::str::from_utf8(&pl_blob).unwrap();
        assert!(plan_json.contains("\"planned\":6"));
        assert!(plan_json.contains("\"unresolved\":0"));

        // 2. Unwrap only faces [0, 1] onto uv1 on h1 and all faces onto uv1 on h2.
        let mut unwrap_sub = Vec::new();
        unwrap_sub.push(0); // lscm
        unwrap_sub.push(0); // boundary
        unwrap_sub.push(0); // no max_iter
        unwrap_sub.push(0); // no start_expmap
        unwrap_sub.push(0); // no refine_slim
        unwrap_sub.push(1); // channel uv1
        unwrap_sub.extend_from_slice(&1e-6f64.to_le_bytes());
        unwrap_sub.extend_from_slice(&0u32.to_le_bytes());
        unwrap_sub.extend_from_slice(&1e8f64.to_le_bytes());
        unwrap_sub.push(1); // has_faces = true
        unwrap_sub.extend_from_slice(&2u32.to_le_bytes());
        unwrap_sub.extend_from_slice(&0i32.to_le_bytes());
        unwrap_sub.extend_from_slice(&1i32.to_le_bytes());
        assert_eq!(exec_uv_unwrap_mesh(&mut rt, h1, &unwrap_sub).unwrap().0, 0);
        {
            let m = rt.mesh(h1).unwrap();
            assert!(m
                .corner(CornerChannelKind::Uv1, m.face_halves(0)[0])
                .is_some());
            assert!(m
                .corner(CornerChannelKind::Uv1, m.face_halves(1)[0])
                .is_some());
            assert!(m
                .corner(CornerChannelKind::Uv1, m.face_halves(2)[0])
                .is_none());
        }

        // Unwrap h2 fully on uv1 after charting so h2 has valid uv1 UVs.
        let mut chart_p = Vec::new();
        chart_p.extend_from_slice(&6u32.to_le_bytes());
        chart_p.extend_from_slice(&1.5f64.to_le_bytes());
        chart_p.extend_from_slice(&60.0f64.to_le_bytes());
        chart_p.extend_from_slice(&1e8f64.to_le_bytes());
        chart_p.push(1);
        assert_eq!(exec_uv_chart_mesh(&mut rt, h2, &chart_p).unwrap().0, 0);
        let mut unwrap_h2 = unwrap_sub[..26].to_vec(); // no faces trailer -> all faces
        assert_eq!(exec_uv_unwrap_mesh(&mut rt, h2, &unwrap_h2).unwrap().0, 0);
        let h2_uv1_before: Vec<[f32; 2]> = {
            let m = rt.mesh(h2).unwrap();
            m.faces()
                .into_iter()
                .flat_map(|f| {
                    m.face_halves(f)
                        .into_iter()
                        .map(|h| {
                            let c = m.corner(CornerChannelKind::Uv1, h).unwrap();
                            [c[0], c[1]]
                        })
                        .collect::<Vec<_>>()
                })
                .collect()
        };

        // 3. Straighten faces [0, 1] on uv1 of h1.
        let mut str_p = Vec::new();
        str_p.extend_from_slice(&20.0f64.to_le_bytes());
        str_p.extend_from_slice(&1.5f64.to_le_bytes());
        str_p.push(0); // selected = false
        str_p.extend_from_slice(&1e8f64.to_le_bytes());
        str_p.push(1); // channel uv1
        str_p.push(1); // has_faces = true
        str_p.extend_from_slice(&2u32.to_le_bytes());
        str_p.extend_from_slice(&0i32.to_le_bytes());
        str_p.extend_from_slice(&1i32.to_le_bytes());
        assert_eq!(exec_uv_straighten_mesh(&mut rt, h1, &str_p).unwrap().0, 0);
        assert!(rt
            .mesh(h1)
            .unwrap()
            .corner(
                CornerChannelKind::Uv1,
                rt.mesh(h1).unwrap().face_halves(2)[0]
            )
            .is_none());

        // 4. Pack [h1, h2] on uv1 with writeOnlyIndex = 0 and faces = [0, 1].
        let mut pack_ext = make_pack_params_bytes(256, 2);
        pack_ext.push(1); // channel uv1
        pack_ext.extend_from_slice(&0i32.to_le_bytes()); // write_only_index = 0
        pack_ext.push(1); // has_faces = true
        pack_ext.extend_from_slice(&2u32.to_le_bytes());
        pack_ext.extend_from_slice(&0i32.to_le_bytes());
        pack_ext.extend_from_slice(&1i32.to_le_bytes());
        assert_eq!(
            exec_uv_pack_meshes(&mut rt, &[h1, h2], &pack_ext, 1e8)
                .unwrap()
                .0,
            0
        );
        // h1 faces [0, 1] packed into [0, 1], face 2 still untouched (None on uv1).
        {
            let m = rt.mesh(h1).unwrap();
            for f in [0, 1] {
                for ch in m.face_halves(f) {
                    let uv = m.corner(CornerChannelKind::Uv1, ch).unwrap();
                    assert!(uv[0] >= -1e-5 && uv[0] <= 1.0001);
                    assert!(uv[1] >= -1e-5 && uv[1] <= 1.0001);
                }
            }
            assert!(m
                .corner(CornerChannelKind::Uv1, m.face_halves(2)[0])
                .is_none());
        }
        // h2 must be completely untouched by writeOnlyIndex = 0!
        let h2_uv1_after: Vec<[f32; 2]> = {
            let m = rt.mesh(h2).unwrap();
            m.faces()
                .into_iter()
                .flat_map(|f| {
                    m.face_halves(f)
                        .into_iter()
                        .map(|h| {
                            let c = m.corner(CornerChannelKind::Uv1, h).unwrap();
                            [c[0], c[1]]
                        })
                        .collect::<Vec<_>>()
                })
                .collect()
        };
        assert_eq!(h2_uv1_before, h2_uv1_after);
        let _ = &mut unwrap_h2;
    }
}
