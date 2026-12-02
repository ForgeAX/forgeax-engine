//! Zero-copy C-ABI WASM exports for full-contract sparse solver and UV compute jobs:
//! `solve.sparse`, `leastSquaresCholesky`, `uv.slim`, `uv.overlapPairs`, `uv.measure`,
//! `uv.selfOverlaps`, `uv.unwrap`, `uv.pack`, `uv.chart`, and `uv.straighten`.

use crate::kernel_status;
use forgeax_modeling_kernel::mesh::CornerChannelKind;
use forgeax_modeling_kernel::ops::bevel_full::BevelError;
use forgeax_modeling_kernel::uv::chart_full::{run_chart_job_full, ChartJobParams};
use forgeax_modeling_kernel::uv::fxem::decode_fxem_lenient;
use forgeax_modeling_kernel::uv::pack_full::{
    run_pack_job_full, PackDensitySpec, PackFill, PackJobParams, PackMethod, PackOrient, PackStack,
    PackTilesSpec, TileBy,
};
use forgeax_modeling_kernel::uv::slim_full::{overlap_pairs, slim, slim_energy, SlimIsland};
use forgeax_modeling_kernel::uv::sparse_full::{
    decode_fxcs, decode_vec_f64, encode_vec_f64, least_squares_cholesky, solve_sparse_full,
    SolveMethod, SolveParams, WorkBudget,
};
use forgeax_modeling_kernel::uv::straighten_full::run_straighten_job_full;
use forgeax_modeling_kernel::uv::unwrap_full::{
    measure_uv_full, run_unwrap_job_full, uv_self_overlaps_full, IslandMetricsCore, PinMode,
    UnwrapJobParams, UnwrapMethod,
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
                let islands: Vec<String> = rep
                    .islands
                    .iter()
                    .map(|(faces, core)| {
                        format!("{{\"faces\":{faces},{}}}", serialize_core_fields(core))
                    })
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
                    fmt_i32_array(&out.face_island),
                    islands.join(","),
                    out.metrics_json,
                    json_f64(out.work_spent)
                );
                rt.last_blob = pack_json_and_payload(&json, &out.corner_uvs);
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
                    fmt_i32_array(&out.face_chart),
                    charts.join(","),
                    out.metrics_json,
                    json_f64(out.work_spent)
                );
                rt.last_blob = pack_json_and_payload(&json, &out.cuts);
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
                    fmt_i32_array(&out.face_island),
                    islands.join(","),
                    out.metrics_json,
                    json_f64(out.work_spent)
                );
                rt.last_blob = pack_json_and_payload(&json, &out.corner_uvs);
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
                    fmt_i32_array(&out.face_island),
                    placements.join(","),
                    out.metrics_json,
                    out.outputs.len(),
                    json_f64(out.work_spent)
                );
                let total_out: usize = out.outputs.iter().map(|b| 4 + b.len()).sum();
                let mut payload = Vec::with_capacity(total_out);
                for b in &out.outputs {
                    payload.extend_from_slice(&(b.len() as u32).to_le_bytes());
                    payload.extend_from_slice(b);
                }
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
