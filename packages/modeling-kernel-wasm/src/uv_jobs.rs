//! Zero-copy C-ABI WASM exports for full-contract sparse solver and UV compute jobs:
//! `solve.sparse`, `leastSquaresCholesky`, `uv.slim`, `uv.overlapPairs`, `uv.measure`,
//! `uv.selfOverlaps`, `uv.unwrap`, `uv.pack`, `uv.chart`, and `uv.straighten`.

use crate::{kernel_status, KernelRuntime};
use forgeax_modeling_kernel::error::KernelError;
use forgeax_modeling_kernel::mesh::{CornerChannelKind, EditMesh, EDGE_SEAM, NONE};
use forgeax_modeling_kernel::ops::bevel_full::BevelError;
use forgeax_modeling_kernel::query::export_mesh::{compact_edit_mesh_with_names, CompactedMesh};
use forgeax_modeling_kernel::uv::chart_full::{
    run_chart_job_full, ChartJobOutput, ChartJobParams,
};
use forgeax_modeling_kernel::uv::fxem::{
    decode_fxem_lenient, encode_corner_uvs, encode_fxem_dense, FxemNames,
};
use forgeax_modeling_kernel::uv::pack_full::{
    run_pack_job_full, PackDensitySpec, PackFill, PackJobOutput, PackJobParams, PackMethod,
    PackOrient, PackStack, PackTilesSpec, TileBy,
};
use forgeax_modeling_kernel::uv::slim_full::{overlap_pairs, slim, slim_energy, SlimIsland};
use forgeax_modeling_kernel::uv::sparse_full::{
    decode_fxcs, decode_vec_f64, encode_vec_f64, least_squares_cholesky, solve_sparse_full,
    SolveMethod, SolveParams, WorkBudget,
};
use forgeax_modeling_kernel::uv::straighten_full::{
    run_straighten_job_full, StraightenJobOutput,
};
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

unsafe fn read_f64_slice<'a>(ptr: u32, len: u32) -> &'a [f64] {
    if len == 0 {
        &[]
    } else {
        std::slice::from_raw_parts(ptr as *const f64, len as usize)
    }
}

/// Full-contract sparse solver (`cg` = 0, `pcg-jacobi` = 1, `cgls` = 2).
/// Returns `0` on ok (`[u32 json_len][json][solution f64 bytes]` in `last_blob`),
/// `1` on structured `ModelingError` JSON in `last_blob`, `< 0` on kernel error.
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_solve_sparse_full(
    csr_ptr: u32,
    csr_len: u32,
    rhs_ptr: u32,
    rhs_len: u32,
    init_ptr: u32,
    init_len: u32,
    method_code: u32,
    has_tol: u32,
    tol: f64,
    has_max_iter: u32,
    max_iter: u32,
    precond_jacobi: u32,
    budget: f64,
) -> i32 {
    kernel_status(|rt| {
        let csr_bytes = unsafe { read_u8_slice(csr_ptr, csr_len) };
        let rhs_bytes = unsafe { read_u8_slice(rhs_ptr, rhs_len) };
        let init_bytes = unsafe { read_u8_slice(init_ptr, init_len) };
        let a = match decode_fxcs(csr_bytes) {
            Ok(m) => m,
            Err(be) => {
                rt.last_blob = serialize_err(&be);
                return Ok(1);
            }
        };
        let b = decode_vec_f64(rhs_bytes);
        let init_vec = if init_len > 0 {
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
            tolerance: if has_tol != 0 { Some(tol) } else { None },
            max_iterations: if has_max_iter != 0 {
                Some(max_iter as usize)
            } else {
                None
            },
            jacobi_precondition: precond_jacobi != 0,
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
                let payload = encode_vec_f64(&solved.x);
                rt.last_blob = pack_json_and_payload(&json, &payload);
                Ok(0)
            }
            Err(be) => {
                rt.last_blob = serialize_err(&be);
                Ok(1)
            }
        }
    })
}

/// Direct RCM envelope least-squares Cholesky solver.
/// Returns `0` on ok, `2` on fallback (`undefined`), `1` on structured error.
#[no_mangle]
pub extern "C" fn mk_least_squares_cholesky(
    csr_ptr: u32,
    csr_len: u32,
    rhs_ptr: u32,
    rhs_len: u32,
    budget: f64,
) -> i32 {
    kernel_status(|rt| {
        let csr_bytes = unsafe { read_u8_slice(csr_ptr, csr_len) };
        let rhs_bytes = unsafe { read_u8_slice(rhs_ptr, rhs_len) };
        let a = match decode_fxcs(csr_bytes) {
            Ok(m) => m,
            Err(be) => {
                rt.last_blob = serialize_err(&be);
                return Ok(1);
            }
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
                let payload = encode_vec_f64(&solved.x);
                rt.last_blob = pack_json_and_payload(&json, &payload);
                Ok(0)
            }
            Ok(None) => {
                rt.last_blob = format!("{{\"workSpent\":{}}}", json_f64(work.units)).into_bytes();
                Ok(2)
            }
            Err(be) => {
                rt.last_blob = serialize_err(&be);
                Ok(1)
            }
        }
    })
}

/// Direct SLIM symmetric Dirichlet solver on a single island.
/// Returns `0` on ok, `2` on unavailable (`undefined`), `1` on structured error.
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_uv_slim_full(
    points_ptr: u32,
    point_count: u32,
    tris_ptr: u32,
    tri_index_count: u32,
    disk_ptr: u32,
    disk_len: u32,
    has_disk: u32,
    start_ptr: u32,
    fixed_ptr: u32,
    fixed_len: u32,
    has_iters: u32,
    iters: u32,
    budget: f64,
) -> i32 {
    kernel_status(|rt| {
        let p_raw = unsafe { read_f64_slice(points_ptr, point_count * 3) };
        let points: Vec<[f64; 3]> = (0..point_count as usize)
            .map(|i| [p_raw[i * 3], p_raw[i * 3 + 1], p_raw[i * 3 + 2]])
            .collect();
        let tris: Vec<usize> = unsafe { read_u32_slice(tris_ptr, tri_index_count) }
            .iter()
            .map(|&v| v as usize)
            .collect();
        let disk_vec: Vec<usize> = if has_disk != 0 {
            unsafe { read_u32_slice(disk_ptr, disk_len) }
                .iter()
                .map(|&v| v as usize)
                .collect()
        } else {
            Vec::new()
        };
        let start = unsafe { read_f64_slice(start_ptr, point_count * 2) };
        let fixed_opt = if fixed_len > 0 {
            Some(unsafe { read_u8_slice(fixed_ptr, fixed_len) })
        } else {
            None
        };
        let island = SlimIsland {
            points: &points,
            triangles: &tris,
            disk: if has_disk != 0 { Some(&disk_vec) } else { None },
        };
        let mut work = WorkBudget::new(budget);
        let max_it = if has_iters != 0 {
            Some(iters as usize)
        } else {
            None
        };
        match slim(&island, start, &mut work, fixed_opt, max_it) {
            Ok(Some(res)) => {
                let json = format!(
                    "{{\"iterations\":{},\"energy\":{},\"tutte\":{},\"workSpent\":{}}}",
                    res.iterations,
                    json_f64(res.energy),
                    res.tutte,
                    json_f64(work.units)
                );
                let payload = encode_vec_f64(&res.uv);
                rt.last_blob = pack_json_and_payload(&json, &payload);
                Ok(0)
            }
            Ok(None) => {
                rt.last_blob = format!("{{\"workSpent\":{}}}", json_f64(work.units)).into_bytes();
                Ok(2)
            }
            Err(be) => {
                rt.last_blob = serialize_err(&be);
                Ok(1)
            }
        }
    })
}

/// Symmetric Dirichlet energy per 3D area of an island layout.
#[no_mangle]
pub extern "C" fn mk_uv_slim_energy(
    points_ptr: u32,
    point_count: u32,
    tris_ptr: u32,
    tri_index_count: u32,
    uv_ptr: u32,
) -> f64 {
    let p_raw = unsafe { read_f64_slice(points_ptr, point_count * 3) };
    let points: Vec<[f64; 3]> = (0..point_count as usize)
        .map(|i| [p_raw[i * 3], p_raw[i * 3 + 1], p_raw[i * 3 + 2]])
        .collect();
    let tris: Vec<usize> = unsafe { read_u32_slice(tris_ptr, tri_index_count) }
        .iter()
        .map(|&v| v as usize)
        .collect();
    let uv = unsafe { read_f64_slice(uv_ptr, point_count * 2) };
    let island = SlimIsland {
        points: &points,
        triangles: &tris,
        disk: None,
    };
    slim_energy(&island, uv)
}

/// Exact 2D overlapping triangle pair count over interleaved `uv`.
#[no_mangle]
pub extern "C" fn mk_uv_overlap_pairs(
    tris_ptr: u32,
    tri_index_count: u32,
    uv_ptr: u32,
    uv_f64_len: u32,
) -> u32 {
    let tris: Vec<usize> = unsafe { read_u32_slice(tris_ptr, tri_index_count) }
        .iter()
        .map(|&v| v as usize)
        .collect();
    let uv = unsafe { read_f64_slice(uv_ptr, uv_f64_len) };
    overlap_pairs(&tris, uv) as u32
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
    let json = format!(
        "{{\"faceIsland\":{},\"placements\":[{}],\"metrics\":{},\"outputCount\":{},\"workSpent\":{}}}",
        fmt_i32_array(face_island),
        placements.join(","),
        out.metrics_json,
        outputs.len(),
        json_f64(out.work_spent)
    );
    let total_out: usize = outputs.iter().map(|b| 4 + b.len()).sum();
    let mut payload = Vec::with_capacity(total_out);
    for b in outputs {
        payload.extend_from_slice(&(b.len() as u32).to_le_bytes());
        payload.extend_from_slice(b);
    }
    pack_json_and_payload(&json, &payload)
}

/// Full-contract `measureUv` over an FXEM snapshot.
/// Returns `0` on ok (`[u32 json_len][json][face_island i32s][face_stretch f32s][face_density f32s]`),
/// `1` on structured error.
#[no_mangle]
pub extern "C" fn mk_uv_measure_full(fxem_ptr: u32, fxem_len: u32, channel_id: u32) -> i32 {
    kernel_status(|rt| {
        let bytes = unsafe { read_u8_slice(fxem_ptr, fxem_len) };
        let Some(channel) = CornerChannelKind::from_id(channel_id as u8) else {
            rt.last_blob = serialize_err(&BevelError {
                code: "model-invalid-argument",
                message: "invalid corner channel".to_string(),
                detail_json: format!("{{\"channel\":{channel_id}}}"),
                hint: None,
            });
            return Ok(1);
        };
        let mesh = match decode_fxem_lenient(bytes) {
            Ok(m) => m,
            Err(be) => {
                rt.last_blob = serialize_err(&be);
                return Ok(1);
            }
        };
        match measure_uv_full(&mesh, channel) {
            Ok(rep) => {
                rt.last_blob = serialize_measure_uv_report(&rep);
                Ok(0)
            }
            Err(be) => {
                rt.last_blob = serialize_err(&be);
                Ok(1)
            }
        }
    })
}

/// Full-contract `uvSelfOverlaps` over an FXEM snapshot.
#[no_mangle]
pub extern "C" fn mk_uv_self_overlaps_full(fxem_ptr: u32, fxem_len: u32, channel_id: u32) -> i32 {
    kernel_status(|rt| {
        let bytes = unsafe { read_u8_slice(fxem_ptr, fxem_len) };
        let Some(channel) = CornerChannelKind::from_id(channel_id as u8) else {
            rt.last_blob = serialize_err(&BevelError {
                code: "model-invalid-argument",
                message: "invalid corner channel".to_string(),
                detail_json: format!("{{\"channel\":{channel_id}}}"),
                hint: None,
            });
            return Ok(1);
        };
        let mesh = match decode_fxem_lenient(bytes) {
            Ok(m) => m,
            Err(be) => {
                rt.last_blob = serialize_err(&be);
                return Ok(1);
            }
        };
        match uv_self_overlaps_full(&mesh, channel) {
            Ok(counts) => {
                let items: Vec<String> = counts.iter().map(|c| c.to_string()).collect();
                rt.last_blob = format!("[{}]", items.join(",")).into_bytes();
                Ok(0)
            }
            Err(be) => {
                rt.last_blob = serialize_err(&be);
                Ok(1)
            }
        }
    })
}

/// Full-contract `uv.unwrap` job over an FXEM snapshot.
/// `method_code`: 0 = lscm, 1 = expmap, 2 = rectify. `pins_code`: 0 = boundary, 1 = extent.
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_uv_unwrap_job(
    fxem_ptr: u32,
    fxem_len: u32,
    method_code: u32,
    pins_code: u32,
    tolerance: f64,
    has_max_iter: u32,
    max_iter: u32,
    start_expmap: u32,
    refine_slim: u32,
    budget: f64,
) -> i32 {
    kernel_status(|rt| {
        let bytes = unsafe { read_u8_slice(fxem_ptr, fxem_len) };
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
            max_iterations: if has_max_iter != 0 {
                Some(max_iter as usize)
            } else {
                None
            },
            start_expmap: start_expmap != 0,
            refine_slim: refine_slim != 0,
        };
        let mut work = WorkBudget::new(budget);
        match run_unwrap_job_full(bytes, &params, &mut work) {
            Ok(out) => {
                rt.last_blob = serialize_unwrap_output(&out.face_island, &out, &out.corner_uvs);
                Ok(0)
            }
            Err(be) => {
                rt.last_blob = serialize_err(&be);
                Ok(1)
            }
        }
    })
}

/// Full-contract `uv.chart` job over an FXEM snapshot.
#[no_mangle]
pub extern "C" fn mk_uv_chart_job(
    fxem_ptr: u32,
    fxem_len: u32,
    max_charts: u32,
    max_distortion: f64,
    max_normal_deviation: f64,
    budget: f64,
) -> i32 {
    kernel_status(|rt| {
        let bytes = unsafe { read_u8_slice(fxem_ptr, fxem_len) };
        let params = ChartJobParams {
            max_charts: max_charts as usize,
            max_distortion,
            max_normal_deviation,
        };
        let mut work = WorkBudget::new(budget);
        match run_chart_job_full(bytes, &params, &mut work) {
            Ok(out) => {
                rt.last_blob = serialize_chart_output(&out.face_chart, &out, &out.cuts);
                Ok(0)
            }
            Err(be) => {
                rt.last_blob = serialize_err(&be);
                Ok(1)
            }
        }
    })
}

/// Full-contract `uv.straighten` job over an FXEM snapshot.
#[no_mangle]
pub extern "C" fn mk_uv_straighten_job(
    fxem_ptr: u32,
    fxem_len: u32,
    max_angle: f64,
    max_stretch: f64,
    selected: u32,
    budget: f64,
) -> i32 {
    kernel_status(|rt| {
        let bytes = unsafe { read_u8_slice(fxem_ptr, fxem_len) };
        let mut work = WorkBudget::new(budget);
        match run_straighten_job_full(bytes, max_angle, max_stretch, selected != 0, &mut work) {
            Ok(out) => {
                rt.last_blob = serialize_straighten_output(&out.face_island, &out, &out.corner_uvs);
                Ok(0)
            }
            Err(be) => {
                rt.last_blob = serialize_err(&be);
                Ok(1)
            }
        }
    })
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

fn decode_pack_params(buf: &[u8]) -> Option<PackJobParams> {
    let mut r = BinReader { buf, pos: 0 };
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

/// Full-contract `uv.pack` job over one or more FXEM snapshots.
/// `fxem_concat_ptr` holds concatenated FXEM buffers; `fxem_lens_ptr` holds `input_count` u32 byte lengths.
/// Output blob on `0`: `[u32 json_len][json][u32 out0_len][out0_bytes]...`.
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn mk_uv_pack_job(
    fxem_concat_ptr: u32,
    fxem_total_len: u32,
    fxem_lens_ptr: u32,
    input_count: u32,
    params_ptr: u32,
    params_len: u32,
    budget: f64,
) -> i32 {
    kernel_status(|rt| {
        let concat = unsafe { read_u8_slice(fxem_concat_ptr, fxem_total_len) };
        let lens = unsafe { read_u32_slice(fxem_lens_ptr, input_count) };
        let mut inputs: Vec<&[u8]> = Vec::with_capacity(input_count as usize);
        let mut off = 0usize;
        for &l in lens {
            let lu = l as usize;
            if off + lu > concat.len() {
                rt.last_blob = serialize_err(&BevelError {
                    code: "model-invalid-argument",
                    message: "pack input spans exceed buffer".to_string(),
                    detail_json: "{}".to_string(),
                    hint: None,
                });
                return Ok(1);
            }
            inputs.push(&concat[off..off + lu]);
            off += lu;
        }
        let params_bytes = unsafe { read_u8_slice(params_ptr, params_len) };
        let Some(params) = decode_pack_params(params_bytes) else {
            rt.last_blob = serialize_err(&BevelError {
                code: "model-invalid-argument",
                message: "invalid pack params encoding".to_string(),
                detail_json: "{}".to_string(),
                hint: None,
            });
            return Ok(1);
        };
        let mut work = WorkBudget::new(budget);
        match run_pack_job_full(&inputs, &params, &mut work) {
            Ok(out) => {
                rt.last_blob = serialize_pack_output(&out.face_island, &out, &out.outputs);
                Ok(0)
            }
            Err(be) => {
                rt.last_blob = serialize_err(&be);
                Ok(1)
            }
        }
    })
}

// =========================================================================
// Zero-Roundtrip Handle-Based UV Compute Jobs
// =========================================================================

fn compact_for_uv_job(mesh: &EditMesh) -> (CompactedMesh, Vec<u8>) {
    let names = FxemNames::from_mesh(mesh);
    let compacted = compact_edit_mesh_with_names(
        mesh,
        &names.tags,
        &names.labels,
        &names.roles,
        &names.materials,
    );
    let fxem = encode_fxem_dense(&compacted.mesh, &FxemNames::from_mesh(&compacted.mesh));
    (compacted, fxem)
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

fn exec_uv_measure_mesh(
    rt: &mut KernelRuntime,
    mesh_handle: u64,
    channel_id: u32,
) -> Result<i32, KernelError> {
    rt.clear_error();
    let Some(channel) = CornerChannelKind::from_id(channel_id as u8) else {
        rt.last_blob = serialize_err(&BevelError {
            code: "model-invalid-argument",
            message: "invalid corner channel".to_string(),
            detail_json: format!("{{\"channel\":{channel_id}}}"),
            hint: None,
        });
        return Ok(1);
    };
    let res = {
        let mesh = rt.mesh(mesh_handle)?;
        measure_uv_full(mesh, channel)
    };
    match res {
        Ok(rep) => {
            rt.last_blob = serialize_measure_uv_report(&rep);
            Ok(0)
        }
        Err(be) => {
            rt.last_blob = serialize_err(&be);
            Ok(1)
        }
    }
}

/// Handle-based `measureUv` directly on a live `EditMesh` (zero FXEM roundtrip).
/// Returns `0` on ok (`[u32 json_len][json][face_island i32s][face_stretch f32s][face_density f32s]`),
/// `1` on structured error, `-1` on kernel error.
#[no_mangle]
pub extern "C" fn mk_uv_measure_mesh(mesh_handle: u64, channel_id: u32) -> i32 {
    kernel_status(|rt| exec_uv_measure_mesh(rt, mesh_handle, channel_id))
}

fn exec_uv_self_overlaps_mesh(
    rt: &mut KernelRuntime,
    mesh_handle: u64,
    channel_id: u32,
) -> Result<i32, KernelError> {
    rt.clear_error();
    let Some(channel) = CornerChannelKind::from_id(channel_id as u8) else {
        rt.last_blob = serialize_err(&BevelError {
            code: "model-invalid-argument",
            message: "invalid corner channel".to_string(),
            detail_json: format!("{{\"channel\":{channel_id}}}"),
            hint: None,
        });
        return Ok(1);
    };
    let res = {
        let mesh = rt.mesh(mesh_handle)?;
        uv_self_overlaps_full(mesh, channel)
    };
    match res {
        Ok(counts) => {
            let items: Vec<String> = counts.iter().map(|c| c.to_string()).collect();
            rt.last_blob = format!("[{}]", items.join(",")).into_bytes();
            Ok(0)
        }
        Err(be) => {
            rt.last_blob = serialize_err(&be);
            Ok(1)
        }
    }
}

/// Handle-based `uvSelfOverlaps` directly on a live `EditMesh` (zero FXEM roundtrip).
/// Returns `0` on ok (JSON array of overlap counts per island), `1` on structured error, `-1` on kernel error.
#[no_mangle]
pub extern "C" fn mk_uv_self_overlaps_mesh(mesh_handle: u64, channel_id: u32) -> i32 {
    kernel_status(|rt| exec_uv_self_overlaps_mesh(rt, mesh_handle, channel_id))
}

fn decode_unwrap_mesh_params(
    buf: &[u8],
) -> Option<(UnwrapJobParams, CornerChannelKind, f64)> {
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
    ))
}

fn exec_uv_unwrap_mesh(
    rt: &mut KernelRuntime,
    mesh_handle: u64,
    params_bytes: &[u8],
) -> Result<i32, KernelError> {
    rt.clear_error();
    let Some((params, channel, budget)) = decode_unwrap_mesh_params(params_bytes) else {
        rt.last_blob = serialize_err(&BevelError {
            code: "model-invalid-argument",
            message: "invalid unwrap params encoding".to_string(),
            detail_json: "{}".to_string(),
            hint: None,
        });
        return Ok(1);
    };
    let (compacted, fxem) = {
        let mesh = rt.mesh(mesh_handle)?;
        compact_for_uv_job(mesh)
    };
    let mut work = WorkBudget::new(budget);
    match run_unwrap_job_full(&fxem, &params, &mut work) {
        Ok(out) => {
            let mesh = rt.mesh_mut(mesh_handle)?;
            let live_uvs = apply_compacted_corner_uvs(mesh, &compacted, channel, &out.corner_uvs);
            let live_fi = remap_compacted_face_ids(mesh, &compacted, &out.face_island);
            rt.last_blob = serialize_unwrap_output(&live_fi, &out, &live_uvs);
            Ok(0)
        }
        Err(be) => {
            rt.last_blob = serialize_err(&be);
            Ok(1)
        }
    }
}

/// Handle-based `uv.unwrap` job operating in-place on `rt.mesh_mut(mesh_handle)`.
/// Input params packet: `[method u8][pins u8][has_max_iter u8][start_expmap u8][refine_slim u8][channel_id u8][tolerance f64][max_iter u32][budget f64]`.
/// Writes unwrapped UVs directly into `channel` on the live mesh and returns `[u32 json_len][json][live_corner_uvs]`.
#[no_mangle]
pub extern "C" fn mk_uv_unwrap_mesh(
    mesh_handle: u64,
    params_ptr: u32,
    params_len: u32,
) -> i32 {
    kernel_status(|rt| {
        let params_bytes = unsafe { read_u8_slice(params_ptr, params_len) };
        exec_uv_unwrap_mesh(rt, mesh_handle, params_bytes)
    })
}

fn decode_chart_mesh_params(buf: &[u8]) -> Option<(ChartJobParams, f64, bool)> {
    let mut r = BinReader { buf, pos: 0 };
    let max_charts = r.u32()? as usize;
    let max_distortion = r.f64()?;
    let max_normal_deviation = r.f64()?;
    let budget = r.f64()?;
    let apply_seams = r.u8()? != 0;
    Some((
        ChartJobParams {
            max_charts,
            max_distortion,
            max_normal_deviation,
        },
        budget,
        apply_seams,
    ))
}

fn exec_uv_chart_mesh(
    rt: &mut KernelRuntime,
    mesh_handle: u64,
    params_bytes: &[u8],
) -> Result<i32, KernelError> {
    rt.clear_error();
    let Some((params, budget, apply_seams)) = decode_chart_mesh_params(params_bytes) else {
        rt.last_blob = serialize_err(&BevelError {
            code: "model-invalid-argument",
            message: "invalid chart params encoding".to_string(),
            detail_json: "{}".to_string(),
            hint: None,
        });
        return Ok(1);
    };
    let (compacted, fxem) = {
        let mesh = rt.mesh(mesh_handle)?;
        compact_for_uv_job(mesh)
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
            rt.last_blob = serialize_chart_output(&live_fc, &out, &live_cuts);
            Ok(0)
        }
        Err(be) => {
            rt.last_blob = serialize_err(&be);
            Ok(1)
        }
    }
}

/// Handle-based `uv.chart` job operating on `rt.mesh_mut(mesh_handle)`.
/// Input params packet: `[max_charts u32][max_distortion f64][max_normal_deviation f64][budget f64][apply_seams u8]`.
/// When `apply_seams != 0`, marks cut edges with `EDGE_SEAM` directly in-place on the mesh.
/// Returns `[u32 json_len][json][live_cuts u8[]]`.
#[no_mangle]
pub extern "C" fn mk_uv_chart_mesh(
    mesh_handle: u64,
    params_ptr: u32,
    params_len: u32,
) -> i32 {
    kernel_status(|rt| {
        let params_bytes = unsafe { read_u8_slice(params_ptr, params_len) };
        exec_uv_chart_mesh(rt, mesh_handle, params_bytes)
    })
}

fn decode_straighten_mesh_params(buf: &[u8]) -> Option<(f64, f64, bool, f64)> {
    let mut r = BinReader { buf, pos: 0 };
    let max_angle = r.f64()?;
    let max_stretch = r.f64()?;
    let selected = r.u8()? != 0;
    let budget = r.f64()?;
    Some((max_angle, max_stretch, selected, budget))
}

fn exec_uv_straighten_mesh(
    rt: &mut KernelRuntime,
    mesh_handle: u64,
    params_bytes: &[u8],
) -> Result<i32, KernelError> {
    rt.clear_error();
    let Some((max_angle, max_stretch, selected, budget)) =
        decode_straighten_mesh_params(params_bytes)
    else {
        rt.last_blob = serialize_err(&BevelError {
            code: "model-invalid-argument",
            message: "invalid straighten params encoding".to_string(),
            detail_json: "{}".to_string(),
            hint: None,
        });
        return Ok(1);
    };
    let (compacted, fxem) = {
        let mesh = rt.mesh(mesh_handle)?;
        compact_for_uv_job(mesh)
    };
    let mut work = WorkBudget::new(budget);
    match run_straighten_job_full(&fxem, max_angle, max_stretch, selected, &mut work) {
        Ok(out) => {
            let mesh = rt.mesh_mut(mesh_handle)?;
            let live_uvs = apply_compacted_corner_uvs(
                mesh,
                &compacted,
                CornerChannelKind::Uv0,
                &out.corner_uvs,
            );
            let live_fi = remap_compacted_face_ids(mesh, &compacted, &out.face_island);
            rt.last_blob = serialize_straighten_output(&live_fi, &out, &live_uvs);
            Ok(0)
        }
        Err(be) => {
            rt.last_blob = serialize_err(&be);
            Ok(1)
        }
    }
}

/// Handle-based `uv.straighten` job operating in-place on `rt.mesh_mut(mesh_handle)`.
/// Input params packet: `[max_angle f64][max_stretch f64][selected u8][budget f64]`.
/// Writes straightened `uv0` directly onto the live mesh and returns `[u32 json_len][json][live_corner_uvs]`.
#[no_mangle]
pub extern "C" fn mk_uv_straighten_mesh(
    mesh_handle: u64,
    params_ptr: u32,
    params_len: u32,
) -> i32 {
    kernel_status(|rt| {
        let params_bytes = unsafe { read_u8_slice(params_ptr, params_len) };
        exec_uv_straighten_mesh(rt, mesh_handle, params_bytes)
    })
}

fn exec_uv_pack_meshes(
    rt: &mut KernelRuntime,
    handles: &[u64],
    params_bytes: &[u8],
    budget: f64,
) -> Result<i32, KernelError> {
    rt.clear_error();
    let Some(params) = decode_pack_params(params_bytes) else {
        rt.last_blob = serialize_err(&BevelError {
            code: "model-invalid-argument",
            message: "invalid pack params encoding".to_string(),
            detail_json: "{}".to_string(),
            hint: None,
        });
        return Ok(1);
    };
    let mut compacted_list: Vec<CompactedMesh> = Vec::with_capacity(handles.len());
    let mut fxem_list: Vec<Vec<u8>> = Vec::with_capacity(handles.len());
    for &h in handles {
        let mesh = rt.mesh(h)?;
        let (compacted, fxem) = compact_for_uv_job(mesh);
        compacted_list.push(compacted);
        fxem_list.push(fxem);
    }
    let input_slices: Vec<&[u8]> = fxem_list.iter().map(Vec::as_slice).collect();
    let mut work = WorkBudget::new(budget);
    match run_pack_job_full(&input_slices, &params, &mut work) {
        Ok(out) => {
            let mut live_outputs: Vec<Vec<u8>> = Vec::with_capacity(handles.len());
            let mut first_face_island: Vec<i32> = Vec::new();
            for (idx, &h) in handles.iter().enumerate() {
                let mesh = rt.mesh_mut(h)?;
                let live_uvs = apply_compacted_corner_uvs(
                    mesh,
                    &compacted_list[idx],
                    CornerChannelKind::Uv0,
                    &out.outputs[idx],
                );
                if idx == 0 {
                    first_face_island =
                        remap_compacted_face_ids(mesh, &compacted_list[0], &out.face_island);
                }
                live_outputs.push(live_uvs);
            }
            rt.last_blob = serialize_pack_output(&first_face_island, &out, &live_outputs);
            Ok(0)
        }
        Err(be) => {
            rt.last_blob = serialize_err(&be);
            Ok(1)
        }
    }
}

/// Handle-based single-mesh `uv.pack` job operating in-place on `rt.mesh_mut(mesh_handle)`.
/// Input params packet: `[budget f64][pack_params_bytes...]`.
/// Writes packed `uv0` directly onto the live mesh and returns `[u32 json_len][json][u32 out0_len][out0_bytes]`.
#[no_mangle]
pub extern "C" fn mk_uv_pack_mesh(
    mesh_handle: u64,
    params_ptr: u32,
    params_len: u32,
) -> i32 {
    kernel_status(|rt| {
        let raw = unsafe { read_u8_slice(params_ptr, params_len) };
        if raw.len() < 8 {
            rt.last_blob = serialize_err(&BevelError {
                code: "model-invalid-argument",
                message: "invalid pack params encoding".to_string(),
                detail_json: "{}".to_string(),
                hint: None,
            });
            return Ok(1);
        }
        let budget = f64::from_le_bytes([
            raw[0], raw[1], raw[2], raw[3], raw[4], raw[5], raw[6], raw[7],
        ]);
        exec_uv_pack_meshes(rt, &[mesh_handle], &raw[8..], budget)
    })
}

/// Handle-based multi-mesh `uv.pack` job operating in-place across `handle_count` live meshes.
/// `handles_ptr` points to `handle_count` little-endian `u64` handles; `params_ptr`/`params_len` uses
/// the exact same binary encoding as `mk_uv_pack_job`.
#[no_mangle]
pub extern "C" fn mk_uv_pack_meshes(
    handles_ptr: u32,
    handle_count: u32,
    params_ptr: u32,
    params_len: u32,
    budget: f64,
) -> i32 {
    kernel_status(|rt| {
        let h_bytes = unsafe { read_u8_slice(handles_ptr, handle_count.saturating_mul(8)) };
        let mut handles = Vec::with_capacity(handle_count as usize);
        for ch in h_bytes.chunks_exact(8) {
            handles.push(u64::from_le_bytes([
                ch[0], ch[1], ch[2], ch[3], ch[4], ch[5], ch[6], ch[7],
            ]));
        }
        let params_bytes = unsafe { read_u8_slice(params_ptr, params_len) };
        exec_uv_pack_meshes(rt, &handles, params_bytes, budget)
    })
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
        let mut rt = KernelRuntime::new();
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
        assert_eq!(exec_uv_chart_mesh(&mut rt, h, &chart_p).unwrap(), 0);
        let (c_json, c_cuts) = split_json_payload(&rt.last_blob);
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
        assert_eq!(exec_uv_unwrap_mesh(&mut rt, h, &unwrap_p).unwrap(), 0);
        let (u_json, u_uvs) = split_json_payload(&rt.last_blob);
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
        assert_eq!(exec_uv_measure_mesh(&mut rt, h, 0).unwrap(), 0);
        let (m_json, m_payload) = split_json_payload(&rt.last_blob);
        assert!(m_json.contains("\"faceHighWater\":6"));
        assert_eq!(m_payload.len(), 6 * 12);

        assert_eq!(exec_uv_self_overlaps_mesh(&mut rt, h, 0).unwrap(), 0);
        let ov_json = std::str::from_utf8(&rt.last_blob).unwrap();
        assert!(ov_json.starts_with('[') && ov_json.ends_with(']'));

        // 4. Straighten in-place
        let mut str_p = Vec::new();
        str_p.extend_from_slice(&20.0f64.to_le_bytes());
        str_p.extend_from_slice(&2.0f64.to_le_bytes());
        str_p.push(0); // selected = false
        str_p.extend_from_slice(&1e8f64.to_le_bytes());
        assert_eq!(exec_uv_straighten_mesh(&mut rt, h, &str_p).unwrap(), 0);
        let (s_json, s_uvs) = split_json_payload(&rt.last_blob);
        assert!(s_json.contains("\"islands\":["));
        assert_eq!(s_uvs.len(), 6 * 4 * 8);

        // 5. Pack single mesh in-place & compare against FXEM pack
        let fxem_before_pack = {
            let mesh = rt.mesh(h).unwrap();
            encode_fxem(mesh, &FxemNames::from_mesh(mesh))
        };
        let pack_params_bytes = make_pack_params_bytes(512, 4);
        assert_eq!(
            exec_uv_pack_meshes(&mut rt, &[h], &pack_params_bytes, 1e8).unwrap(),
            0
        );
        let (p_json, p_payload) = split_json_payload(&rt.last_blob);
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
        assert!(exec_uv_measure_mesh(&mut rt, 999_999, 0).is_err());
    }

    #[test]
    fn uv_handle_unwrap_preserves_free_list_holes() {
        let mut rt = KernelRuntime::new();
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
        assert_eq!(exec_uv_unwrap_mesh(&mut rt, h, &unwrap_p).unwrap(), 0);
        let (u_json, _) = split_json_payload(&rt.last_blob);
        // faceIsland has length 3 with -1 at deleted face index 1
        assert!(u_json.contains("\"faceIsland\":[0,-1,1]") || u_json.contains("\"faceIsland\":[1,-1,0]"));
        // Measure directly on live mesh with hole succeeds
        assert_eq!(exec_uv_measure_mesh(&mut rt, h, 0).unwrap(), 0);
        let mesh = rt.mesh(h).unwrap();
        for ch in mesh.face_halves(f2) {
            assert!(mesh.corner(CornerChannelKind::Uv0, ch).is_some());
        }
    }
}
