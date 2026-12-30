//! Sheet-metal flat-pattern validation and folding operator (`sheet`) with exact
//! semantic parity to `@forgeax/engine-modeling`'s `sheet.ts`.
//!
//! Flat coordinates lie in the XY plane with sheet thickness along `[0, thickness]`.
//! Each bend zone has width equal to its bend allowance `BA = |angle| * pi / 180 * (r + k * t)`,
//! centered on the bend line; the flat pattern is extruded, sliced across each bend zone,
//! decomposed into flat rigid pieces and bend strips, placed via BFS rigid propagation,
//! and folded facet-by-facet around each bend's neutral arc.

use std::collections::{BTreeSet, HashMap, HashSet, VecDeque};
use std::f64::consts::PI;

use crate::dmath::{cos, hypot3, sin};
use crate::error::{KernelError, KernelErrorCode};
use crate::mesh::geom::{
    add, cross, dot, face_area, face_centroid, face_normal, faces_volume_about, scale, sub, Vec3,
};
use crate::mesh::rewrite::{rewrite_faces_with_parent, CornerSource, FaceRewrite};
use crate::mesh::triangulate::orient2;
use crate::mesh::{EditMesh, NONE};
use crate::ops::packet::{json_f64, BinReader, OpError, OpPacketResult, OpReportPacket};
use crate::ops::primitives::Attribution;
use crate::ops::shapes::append_extrude_polygon_full;

const DEFAULT_K: f64 = 0.44;
const FACET_DEGREES: f64 = 5.0;
const AREA_EPS: f64 = 1e-12;
const LENGTH_EPS: f64 = 1e-9;
const REGION_TOLERANCE: f64 = 1e-6;

pub type Point2 = [f64; 2];

/// One straight bend across the flat pattern.
#[derive(Debug, Clone)]
pub struct SheetBendInput {
    pub line: [Point2; 2],
    pub angle: f64,
    pub radius: f64,
}

/// One 2D shape (outer loop + optional holes) in the sheet outline input.
#[derive(Debug, Clone)]
pub struct SheetShapeInput {
    pub outer: Vec<Point2>,
    pub holes: Vec<Vec<Point2>>,
}

/// Decoded sheet-metal specification.
#[derive(Debug, Clone)]
pub struct SheetSpec {
    pub thickness: f64,
    pub k_factor: Option<f64>,
    pub shapes: Vec<SheetShapeInput>,
    pub bends: Vec<SheetBendInput>,
}

#[derive(Debug, Clone)]
struct ReadBend {
    index: usize,
    a: Point2,
    d: Point2,
    n: Point2,
    length: f64,
    sign: i8,
    theta: f64,
    degrees: f64,
    radius: f64,
    allowance: f64,
    half: f64,
    neutral: f64,
}

#[derive(Debug, Clone)]
struct ReadSheet {
    thickness: f64,
    shape: SheetShapeInput,
    bends: Vec<ReadBend>,
}

/// Neutral-axis arc length of a bend: `BA = |angle| * pi / 180 * (radius + k_factor * thickness)`.
#[inline]
pub fn bend_allowance(angle: f64, radius: f64, thickness: f64, k_factor: f64) -> f64 {
    (angle.abs() * PI * (radius + k_factor * thickness)) / 180.0
}

fn not_sheet(cause: &str, extra_fields: &str, hint: &str) -> OpError {
    let detail = if extra_fields.is_empty() {
        format!("{{\"reason\":\"not-sheet\",\"cause\":\"{cause}\"}}")
    } else {
        format!("{{\"reason\":\"not-sheet\",\"cause\":\"{cause}\",{extra_fields}}}")
    };
    OpError::precondition("the flat pattern folds into a developable sheet")
        .with_detail(detail)
        .with_hint(hint)
}

fn require_finite(name: &str, value: f64) -> Result<f64, OpError> {
    if !value.is_finite() {
        return Err(
            OpError::invalid_argument(format!("{name} is a finite number"))
                .with_detail(format!("{{\"{name}\":{}}}", json_f64(value))),
        );
    }
    Ok(value)
}

fn require_positive(name: &str, value: f64) -> Result<f64, OpError> {
    require_finite(name, value)?;
    if value <= 0.0 {
        return Err(
            OpError::invalid_argument(format!("{name} is greater than 0"))
                .with_detail(format!("{{\"{name}\":{}}}", json_f64(value))),
        );
    }
    Ok(value)
}

#[inline]
fn is_finite_point(p: Point2) -> bool {
    p[0].is_finite() && p[1].is_finite()
}

fn kernel_err_to_op_error(err: KernelError) -> OpError {
    let code = match err.code {
        KernelErrorCode::InvalidArgument | KernelErrorCode::InvalidValue => {
            "model-invalid-argument"
        }
        KernelErrorCode::Precondition => "model-precondition",
        KernelErrorCode::Degenerate => "model-degenerate",
        KernelErrorCode::SelectionEmpty => "model-selection-empty",
        KernelErrorCode::SelectionCardinality => "model-selection-cardinality",
        KernelErrorCode::WorkBudget => "model-work-budget",
        KernelErrorCode::Cancelled => "model-cancelled",
        KernelErrorCode::CapabilityUnavailable => "model-capability-unavailable",
        KernelErrorCode::OpNoEffect => "model-op-no-effect",
        KernelErrorCode::Partial => "model-partial",
        KernelErrorCode::SolverDiverged => "model-solver-diverged",
        KernelErrorCode::InvalidHandle | KernelErrorCode::Internal => "model-internal",
    };
    OpError::new(code, err.reason)
}

// ---- Packet entrypoint -------------------------------------------------------------

/// Execute the `sheet` operator from a little-endian `BinReader` packet.
///
/// Packet layout:
/// 1. `thickness`: `f64`
/// 2. `k_factor`: `opt_f64` (default `0.44`)
/// 3. `tolerance`: `f64`
/// 4. `label`: `i32`
/// 5. `material`: `i32`
/// 6. `tag`: `i32`
/// 7. `shape_count`: `u32`, then for each shape:
///    - `outer_len`: `u32`, then `outer_len` × `vec2`
///    - `hole_count`: `u32`, then for each hole:
///      - `hole_len`: `u32`, then `hole_len` × `vec2`
/// 8. `bend_count`: `u32`, then for each bend:
///    - `line_a`: `vec2`
///    - `line_b`: `vec2`
///    - `angle`: `f64`
///    - `radius`: `f64`
pub fn exec_sheet_packet(mesh: &mut EditMesh, reader: &mut BinReader<'_>) -> OpPacketResult {
    let thickness = reader.f64()?;
    let k_factor = reader.opt_f64()?;
    let tolerance = reader.f64()?;
    let label = reader.i32()?;
    let material = reader.i32()?;
    let tag = reader.i32()?;

    let shape_count = reader.u32()? as usize;
    let mut shapes = Vec::with_capacity(shape_count);
    for _ in 0..shape_count {
        let outer_len = reader.u32()? as usize;
        let mut outer = Vec::with_capacity(outer_len);
        for _ in 0..outer_len {
            outer.push(reader.vec2()?);
        }
        let hole_count = reader.u32()? as usize;
        let mut holes = Vec::with_capacity(hole_count);
        for _ in 0..hole_count {
            let hole_len = reader.u32()? as usize;
            let mut hole = Vec::with_capacity(hole_len);
            for _ in 0..hole_len {
                hole.push(reader.vec2()?);
            }
            holes.push(hole);
        }
        shapes.push(SheetShapeInput { outer, holes });
    }

    let bend_count = reader.u32()? as usize;
    let mut bends = Vec::with_capacity(bend_count);
    for _ in 0..bend_count {
        let line_a = reader.vec2()?;
        let line_b = reader.vec2()?;
        let angle = reader.f64()?;
        let radius = reader.f64()?;
        bends.push(SheetBendInput {
            line: [line_a, line_b],
            angle,
            radius,
        });
    }

    let spec = SheetSpec {
        thickness,
        k_factor,
        shapes,
        bends,
    };
    let attr = Attribution {
        label,
        material,
        tag,
    };
    append_sheet(mesh, &spec, attr, tolerance)
}

// ---- Spec parsing & validation -----------------------------------------------------

fn read_sheet(spec: &SheetSpec) -> Result<ReadSheet, OpError> {
    let thickness = require_positive("thickness", spec.thickness)?;
    let k = require_finite("kFactor", spec.k_factor.unwrap_or(DEFAULT_K))?;
    if !(0.0..=1.0).contains(&k) {
        return Err(OpError::invalid_argument("kFactor is in [0, 1]")
            .with_detail(format!("{{\"kFactor\":{}}}", json_f64(k))));
    }
    if spec.shapes.len() != 1 {
        return Err(OpError::invalid_argument(
            "outline is one shape (an outline with optional holes)",
        )
        .with_detail(format!("{{\"shapes\":{}}}", spec.shapes.len())));
    }
    let shape = &spec.shapes[0];
    for lp in std::iter::once(&shape.outer).chain(shape.holes.iter()) {
        if lp.len() < 3 || !lp.iter().all(|&p| is_finite_point(p)) {
            return Err(OpError::invalid_argument(
                "outline loops have at least 3 finite [x, y] points",
            )
            .with_detail(format!("{{\"points\":{}}}", lp.len())));
        }
    }

    let mut bends = Vec::with_capacity(spec.bends.len());
    for (index, bend) in spec.bends.iter().enumerate() {
        let [a, b] = bend.line;
        if !is_finite_point(a) || !is_finite_point(b) {
            return Err(
                OpError::invalid_argument("a bend line is two finite [x, y] points")
                    .with_detail(format!("{{\"bend\":{index}}}")),
            );
        }
        let length = hypot3(b[0] - a[0], b[1] - a[1], 0.0);
        if length <= LENGTH_EPS {
            return Err(
                OpError::invalid_argument("a bend line has distinct end points")
                    .with_detail(format!("{{\"bend\":{index}}}")),
            );
        }
        let angle = require_finite("angle", bend.angle)?;
        if angle == 0.0 || angle.abs() >= 180.0 {
            return Err(OpError::invalid_argument(
                "a bend angle is in (-180, 180) and not 0 degrees",
            )
            .with_detail(format!(
                "{{\"bend\":{index},\"angle\":{}}}",
                json_f64(angle)
            )));
        }
        let radius = require_positive("radius", bend.radius)?;
        let d = [(b[0] - a[0]) / length, (b[1] - a[1]) / length];
        let allowance = bend_allowance(angle, radius, thickness, k);
        bends.push(ReadBend {
            index,
            a,
            d,
            n: [-d[1], d[0]],
            length,
            sign: if angle > 0.0 { 1 } else { -1 },
            theta: (angle.abs() * PI) / 180.0,
            degrees: angle,
            radius,
            allowance,
            half: allowance * 0.5,
            neutral: radius + k * thickness,
        });
    }

    Ok(ReadSheet {
        thickness,
        shape: shape.clone(),
        bends,
    })
}

#[inline]
fn bend_frame(bend: &ReadBend, p: Point2) -> (f64, f64) {
    let x = p[0] - bend.a[0];
    let y = p[1] - bend.a[1];
    (
        x * bend.n[0] + y * bend.n[1] + bend.half,
        x * bend.d[0] + y * bend.d[1],
    )
}

fn band_rect(bend: &ReadBend, a_low: f64, a_high: f64, b_low: f64, b_high: f64) -> Vec<Point2> {
    let at = |a: f64, b: f64| -> Point2 {
        [
            bend.a[0] + (a - bend.half) * bend.n[0] + b * bend.d[0],
            bend.a[1] + (a - bend.half) * bend.n[1] + b * bend.d[1],
        ]
    };
    vec![
        at(a_low, b_low),
        at(a_high, b_low),
        at(a_high, b_high),
        at(a_low, b_high),
    ]
}

// ---- Rigid 3x4 affine transforms ---------------------------------------------------

type Affine = [f64; 12];

const IDENTITY: Affine = [1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0];

fn affine_mul(a: Affine, b: Affine) -> Affine {
    let mut out = [0.0; 12];
    for r in 0..3 {
        let a0 = a[r * 4];
        let a1 = a[r * 4 + 1];
        let a2 = a[r * 4 + 2];
        for c in 0..4 {
            out[r * 4 + c] = a0 * b[c] + a1 * b[4 + c] + a2 * b[8 + c];
        }
        out[r * 4 + 3] += a[r * 4 + 3];
    }
    out
}

fn affine_invert_rigid(m: Affine) -> Affine {
    let mut out = [0.0; 12];
    for r in 0..3 {
        for c in 0..3 {
            out[r * 4 + c] = m[c * 4 + r];
        }
    }
    for r in 0..3 {
        out[r * 4 + 3] = -(out[r * 4] * m[3] + out[r * 4 + 1] * m[7] + out[r * 4 + 2] * m[11]);
    }
    out
}

#[inline]
fn affine_apply(m: Affine, p: Vec3) -> Vec3 {
    [
        m[0] * p[0] + m[1] * p[1] + m[2] * p[2] + m[3],
        m[4] * p[0] + m[5] * p[1] + m[6] * p[2] + m[7],
        m[8] * p[0] + m[9] * p[1] + m[10] * p[2] + m[11],
    ]
}

fn same_transform(a: Affine, b: Affine, scale: f64) -> bool {
    let eps = 1e-9 * scale;
    (0..12).all(|i| (a[i] - b[i]).abs() <= eps)
}

fn frame_affine(bend: &ReadBend) -> Affine {
    let [nx, ny] = bend.n;
    let [dx, dy] = bend.d;
    [
        nx,
        ny,
        0.0,
        bend.half - (nx * bend.a[0] + ny * bend.a[1]),
        dx,
        dy,
        0.0,
        -(dx * bend.a[0] + dy * bend.a[1]),
        0.0,
        0.0,
        1.0,
        0.0,
    ]
}

fn arc_point(thickness: f64, bend: &ReadBend, phi: f64, z: f64) -> [f64; 2] {
    if bend.sign > 0 {
        let rho = thickness + bend.radius - z;
        [rho * sin(phi), thickness + bend.radius - rho * cos(phi)]
    } else {
        let rho = z + bend.radius;
        [rho * sin(phi), -bend.radius + rho * cos(phi)]
    }
}

fn end_affine(thickness: f64, bend: &ReadBend) -> Affine {
    let c = cos(bend.theta);
    let s = sin(bend.theta);
    let r = bend.radius;
    let ba = bend.allowance;
    if bend.sign > 0 {
        let u = thickness + r;
        [
            c,
            0.0,
            -s,
            u * s - ba * c,
            0.0,
            1.0,
            0.0,
            0.0,
            s,
            0.0,
            c,
            u - u * c - ba * s,
        ]
    } else {
        [
            c,
            0.0,
            s,
            r * s - ba * c,
            0.0,
            1.0,
            0.0,
            0.0,
            -s,
            0.0,
            c,
            -r + r * c + ba * s,
        ]
    }
}

// ---- 2D region arrangement & intersection (matching compute/region-ts.ts) -----------

fn twice_signed_area(ring: &[Point2]) -> f64 {
    let n = ring.len();
    let mut sum = 0.0;
    for i in 0..n {
        let a = ring[i];
        let b = ring[(i + 1) % n];
        sum += a[0] * b[1] - b[0] * a[1];
    }
    sum
}

#[inline]
fn signed_area(ring: &[Point2]) -> f64 {
    twice_signed_area(ring) * 0.5
}

fn region_area(region: &[SheetShapeInput]) -> f64 {
    let mut total = 0.0;
    for shape in region {
        total += signed_area(&shape.outer).abs();
        for hole in &shape.holes {
            total -= signed_area(hole).abs();
        }
    }
    total
}

fn clean_ring(ring: &[Point2], ccw: bool) -> Vec<Point2> {
    let mut out: Vec<Point2> = Vec::with_capacity(ring.len());
    for &p in ring {
        if out
            .last()
            .is_none_or(|&last| last[0] != p[0] || last[1] != p[1])
        {
            out.push(p);
        }
    }
    while out.len() > 1 {
        let first = out[0];
        let last = out[out.len() - 1];
        if first[0] != last[0] || first[1] != last[1] {
            break;
        }
        out.pop();
    }
    if out.len() < 3 {
        return Vec::new();
    }
    let area = signed_area(&out);
    if area == 0.0 {
        return Vec::new();
    }
    if (area > 0.0) != ccw {
        out.reverse();
    }
    out
}

fn normalized_rings(region: &[SheetShapeInput]) -> Vec<Vec<Point2>> {
    let mut rings = Vec::new();
    for shape in region {
        rings.push(clean_ring(&shape.outer, true));
        for hole in &shape.holes {
            rings.push(clean_ring(hole, false));
        }
    }
    rings
}

#[derive(Clone, Copy)]
struct Seg2 {
    a: Point2,
    b: Point2,
    operand: usize,
    ring: usize,
    edge: usize,
}

#[derive(Clone, Copy)]
struct Piece2 {
    u: usize,
    v: usize,
    operand: usize,
    ring: usize,
    edge: usize,
}

struct Welder2 {
    points: Vec<Point2>,
    cells: HashMap<(i64, i64), Vec<usize>>,
    tolerance: f64,
}

impl Welder2 {
    fn new(tolerance: f64) -> Self {
        Self {
            points: Vec::new(),
            cells: HashMap::new(),
            tolerance,
        }
    }

    fn cell(&self, x: f64, y: f64) -> (i64, i64) {
        (
            (x / self.tolerance).floor() as i64,
            (y / self.tolerance).floor() as i64,
        )
    }

    fn id(&mut self, p: Point2) -> usize {
        let (cx, cy) = self.cell(p[0], p[1]);
        let t2 = self.tolerance * self.tolerance;
        let mut best: Option<usize> = None;
        let mut best_d = f64::INFINITY;
        for dx in -1..=1 {
            for dy in -1..=1 {
                if let Some(list) = self.cells.get(&(cx + dx, cy + dy)) {
                    for &i in list {
                        let q = self.points[i];
                        let d = (q[0] - p[0]) * (q[0] - p[0]) + (q[1] - p[1]) * (q[1] - p[1]);
                        if d <= t2 && d < best_d {
                            best = Some(i);
                            best_d = d;
                        }
                    }
                }
            }
        }
        if let Some(id) = best {
            return id;
        }
        let id = self.points.len();
        self.points.push(p);
        self.cells.entry((cx, cy)).or_default().push(id);
        id
    }
}

fn arrange_segments(segments: &[Seg2], tolerance: f64) -> (Vec<Point2>, Vec<Piece2>) {
    let mut splits: Vec<Vec<(f64, Point2)>> = vec![Vec::new(); segments.len()];
    let mut order: Vec<(usize, f64, f64)> = segments
        .iter()
        .enumerate()
        .map(|(i, s)| (i, s.a[0].min(s.b[0]), s.a[0].max(s.b[0])))
        .collect();
    order.sort_by(|x, y| x.1.total_cmp(&y.1).then_with(|| x.0.cmp(&y.0)));

    let add_split = |splits: &mut [Vec<(f64, Point2)>], k: usize, p: Point2| {
        let s = segments[k];
        let dx = s.b[0] - s.a[0];
        let dy = s.b[1] - s.a[1];
        let denom = dx * dx + dy * dy;
        if denom == 0.0 {
            return;
        }
        let t = ((p[0] - s.a[0]) * dx + (p[1] - s.a[1]) * dy) / denom;
        if t > 0.0 && t < 1.0 {
            splits[k].push((t, p));
        }
    };

    for x in 0..order.len() {
        let (idx_i, _, max_xi) = order[x];
        let si = segments[idx_i];
        let min_yi = si.a[1].min(si.b[1]);
        let max_yi = si.a[1].max(si.b[1]);
        for &(idx_j, min_xj, _) in &order[(x + 1)..] {
            if min_xj > max_xi + tolerance {
                break;
            }
            let sj = segments[idx_j];
            if sj.a[1].min(sj.b[1]) > max_yi + tolerance
                || sj.a[1].max(sj.b[1]) < min_yi - tolerance
            {
                continue;
            }
            let o1 = orient2(si.a, si.b, sj.a);
            let o2 = orient2(si.a, si.b, sj.b);
            let o3 = orient2(sj.a, sj.b, si.a);
            let o4 = orient2(sj.a, sj.b, si.b);
            if o1 == 0.0 && o2 == 0.0 {
                add_split(&mut splits, idx_i, sj.a);
                add_split(&mut splits, idx_i, sj.b);
                add_split(&mut splits, idx_j, si.a);
                add_split(&mut splits, idx_j, si.b);
                continue;
            }
            if (o1 > 0.0 && o2 > 0.0)
                || (o1 < 0.0 && o2 < 0.0)
                || (o3 > 0.0 && o4 > 0.0)
                || (o3 < 0.0 && o4 < 0.0)
            {
                continue;
            }
            if o1 == 0.0 {
                add_split(&mut splits, idx_i, sj.a);
            }
            if o2 == 0.0 {
                add_split(&mut splits, idx_i, sj.b);
            }
            if o3 == 0.0 {
                add_split(&mut splits, idx_j, si.a);
            }
            if o4 == 0.0 {
                add_split(&mut splits, idx_j, si.b);
            }
            if o1 != 0.0 && o2 != 0.0 && o3 != 0.0 && o4 != 0.0 {
                let t = o3 / (o3 - o4);
                let p = [
                    si.a[0] + t * (si.b[0] - si.a[0]),
                    si.a[1] + t * (si.b[1] - si.a[1]),
                ];
                add_split(&mut splits, idx_i, p);
                add_split(&mut splits, idx_j, p);
            }
        }
    }

    let mut welder = Welder2::new(tolerance);
    let mut pieces = Vec::new();
    for (k, s) in segments.iter().enumerate() {
        let mut ids = Vec::with_capacity(splits[k].len() + 2);
        ids.push(welder.id(s.a));
        splits[k].sort_by(|p, q| p.0.total_cmp(&q.0));
        for &(_, sp) in &splits[k] {
            ids.push(welder.id(sp));
        }
        ids.push(welder.id(s.b));
        for pair in ids.windows(2) {
            let u = pair[0];
            let v = pair[1];
            if u != v {
                pieces.push(Piece2 {
                    u,
                    v,
                    operand: s.operand,
                    ring: s.ring,
                    edge: s.edge,
                });
            }
        }
    }
    (welder.points, pieces)
}

fn winding_at(q: Point2, points: &[Point2], pieces: &[Piece2]) -> [i32; 2] {
    let mut w = [0i32; 2];
    for piece in pieces {
        let a = points[piece.u];
        let b = points[piece.v];
        if a[1] <= q[1] {
            if b[1] > q[1] && orient2(a, b, q) > 0.0 {
                w[piece.operand] += 1;
            }
        } else if b[1] <= q[1] && orient2(a, b, q) < 0.0 {
            w[piece.operand] -= 1;
        }
    }
    w
}

#[derive(Clone, Copy)]
struct Directed2 {
    u: usize,
    v: usize,
    source: Piece2,
}

fn classify_intersection(points: &[Point2], pieces: &[Piece2], tolerance: f64) -> Vec<Directed2> {
    let mut group_idx: HashMap<(usize, usize), usize> = HashMap::new();
    let mut groups: Vec<Vec<Piece2>> = Vec::new();
    for &piece in pieces {
        let key = if piece.u < piece.v {
            (piece.u, piece.v)
        } else {
            (piece.v, piece.u)
        };
        if let Some(&gi) = group_idx.get(&key) {
            groups[gi].push(piece);
        } else {
            let gi = groups.len();
            group_idx.insert(key, gi);
            groups.push(vec![piece]);
        }
    }

    let mut out = Vec::new();
    for group in groups {
        let first = group[0];
        let u = first.u.min(first.v);
        let v = first.u.max(first.v);
        let a = points[u];
        let b = points[v];
        let dx = b[0] - a[0];
        let dy = b[1] - a[1];
        let len = (dx * dx + dy * dy).sqrt();
        if len == 0.0 {
            continue;
        }
        let eps = (tolerance * 0.25).min(len * 0.25);
        let right = [
            (a[0] + b[0]) * 0.5 + (dy / len) * eps,
            (a[1] + b[1]) * 0.5 - (dx / len) * eps,
        ];
        let w_right = winding_at(right, points, pieces);
        let mut w_left = w_right;
        for &piece in &group {
            w_left[piece.operand] += if piece.u == u { 1 } else { -1 };
        }
        let in_left = w_left[0] > 0 && w_left[1] > 0;
        let in_right = w_right[0] > 0 && w_right[1] > 0;
        if in_left == in_right {
            continue;
        }
        let source = group
            .iter()
            .copied()
            .find(|p| (p.u == u) == in_left)
            .unwrap_or_else(|| group.iter().copied().min_by_key(|p| p.operand).unwrap());
        if in_left {
            out.push(Directed2 { u, v, source });
        } else {
            out.push(Directed2 { u: v, v: u, source });
        }
    }
    out
}

#[inline]
fn pseudo_angle(dx: f64, dy: f64) -> f64 {
    let p = dy / (dx.abs() + dy.abs());
    if dx < 0.0 {
        2.0 - p
    } else if dy < 0.0 {
        4.0 + p
    } else {
        p
    }
}

struct TracedRing {
    points: Vec<Point2>,
    area: f64,
}

fn trace_rings(points: &[Point2], directed: &[Directed2]) -> Vec<TracedRing> {
    let mut outgoing: HashMap<usize, Vec<usize>> = HashMap::new();
    for (i, d) in directed.iter().enumerate() {
        outgoing.entry(d.u).or_default().push(i);
    }
    let mut used = vec![false; directed.len()];
    let mut rings = Vec::new();
    for start in 0..directed.len() {
        if used[start] {
            continue;
        }
        let mut ids = Vec::new();
        let mut current = start;
        loop {
            used[current] = true;
            ids.push(current);
            let d = directed[current];
            if d.v == directed[start].u {
                break;
            }
            let at = points[d.v];
            let from = points[d.u];
            let back = pseudo_angle(from[0] - at[0], from[1] - at[1]);
            let mut best: Option<usize> = None;
            let mut best_turn = f64::INFINITY;
            if let Some(cands) = outgoing.get(&d.v) {
                for &c in cands {
                    if used[c] {
                        continue;
                    }
                    let to = points[directed[c].v];
                    let mut turn = back - pseudo_angle(to[0] - at[0], to[1] - at[1]);
                    if turn <= 0.0 {
                        turn += 4.0;
                    }
                    if turn < best_turn {
                        best_turn = turn;
                        best = Some(c);
                    }
                }
            }
            match best {
                Some(next) => current = next,
                None => break,
            }
        }
        let ring_points: Vec<Point2> = ids.iter().map(|&i| points[directed[i].u]).collect();
        let sources: Vec<Piece2> = ids.iter().map(|&i| directed[i].source).collect();
        let n = ring_points.len();
        let mut kept = Vec::with_capacity(n);
        for i in 0..n {
            let prev = ring_points[(i + n - 1) % n];
            let p = ring_points[i];
            let next = ring_points[(i + 1) % n];
            let a = sources[(i + n - 1) % n];
            let b = sources[i];
            let same_source = a.operand == b.operand && a.ring == b.ring && a.edge == b.edge;
            if !(same_source && orient2(prev, p, next) == 0.0) {
                kept.push(p);
            }
        }
        if kept.len() < 3 {
            continue;
        }
        let area = signed_area(&kept);
        if area == 0.0 {
            continue;
        }
        rings.push(TracedRing { points: kept, area });
    }
    rings
}

fn ring_contains(ring: &[Point2], q: Point2) -> bool {
    let mut w = 0i32;
    let n = ring.len();
    for i in 0..n {
        let a = ring[i];
        let b = ring[(i + 1) % n];
        if a[1] <= q[1] {
            if b[1] > q[1] && orient2(a, b, q) > 0.0 {
                w += 1;
            }
        } else if b[1] <= q[1] && orient2(a, b, q) < 0.0 {
            w -= 1;
        }
    }
    w != 0
}

fn lowest_leftmost(ring: &[Point2]) -> usize {
    let mut best = 0;
    for i in 1..ring.len() {
        let p = ring[i];
        let q = ring[best];
        if p[1] < q[1] || (p[1] == q[1] && p[0] < q[0]) {
            best = i;
        }
    }
    best
}

fn rotated_points(ring: &[Point2], at: usize) -> Vec<Point2> {
    let mut out = Vec::with_capacity(ring.len());
    out.extend_from_slice(&ring[at..]);
    out.extend_from_slice(&ring[..at]);
    out
}

fn assemble_region(rings: Vec<TracedRing>) -> Result<Vec<SheetShapeInput>, OpError> {
    let mut outers: Vec<TracedRing> = Vec::new();
    let mut holes: Vec<TracedRing> = Vec::new();
    for r in rings {
        if r.area > 0.0 {
            outers.push(r);
        } else {
            holes.push(r);
        }
    }
    outers.sort_by(|a, b| a.area.total_cmp(&b.area));
    let mut members: Vec<Vec<TracedRing>> = (0..outers.len()).map(|_| Vec::new()).collect();
    for hole in holes {
        let n = hole.points.len();
        let mut longest = 0usize;
        let mut longest_len2 = -1.0f64;
        for i in 0..n {
            let a = hole.points[i];
            let b = hole.points[(i + 1) % n];
            let l2 = (b[0] - a[0]) * (b[0] - a[0]) + (b[1] - a[1]) * (b[1] - a[1]);
            if l2 > longest_len2 {
                longest_len2 = l2;
                longest = i;
            }
        }
        let a = hole.points[longest];
        let b = hole.points[(longest + 1) % n];
        let len = longest_len2.sqrt();
        let eps = len * 1e-6;
        let probe = [
            (a[0] + b[0]) * 0.5 - ((b[1] - a[1]) / len) * eps,
            (a[1] + b[1]) * 0.5 + ((b[0] - a[0]) / len) * eps,
        ];
        let owner = outers.iter().position(|o| ring_contains(&o.points, probe));
        match owner {
            Some(idx) => members[idx].push(hole),
            None => {
                return Err(
                    OpError::degenerate("every hole of the result lies inside an outline")
                        .with_detail(format!(
                            "{{\"hole\":[[{},{}],[{},{}]]}}",
                            json_f64(a[0]),
                            json_f64(a[1]),
                            json_f64(b[0]),
                            json_f64(b[1])
                        )),
                );
            }
        }
    }

    let mut shapes: Vec<SheetShapeInput> = outers
        .into_iter()
        .zip(members)
        .map(|(outer, mut hole_list)| {
            hole_list.sort_by(|x, y| {
                let px = x.points[lowest_leftmost(&x.points)];
                let py = y.points[lowest_leftmost(&y.points)];
                px[1]
                    .total_cmp(&py[1])
                    .then_with(|| px[0].total_cmp(&py[0]))
            });
            let outer_rot = lowest_leftmost(&outer.points);
            let outer_pts = rotated_points(&outer.points, outer_rot);
            let holes_pts: Vec<Vec<Point2>> = hole_list
                .into_iter()
                .map(|h| {
                    let at = lowest_leftmost(&h.points);
                    rotated_points(&h.points, at)
                })
                .collect();
            SheetShapeInput {
                outer: outer_pts,
                holes: holes_pts,
            }
        })
        .collect();

    shapes.sort_by(|x, y| {
        let px = x.outer[0];
        let py = y.outer[0];
        px[1]
            .total_cmp(&py[1])
            .then_with(|| px[0].total_cmp(&py[0]))
    });
    Ok(shapes)
}

fn region2d_intersection(
    a: &[SheetShapeInput],
    b: &[SheetShapeInput],
) -> Result<Vec<SheetShapeInput>, OpError> {
    let rings_a = normalized_rings(a);
    let rings_b = normalized_rings(b);
    let mut segments = Vec::new();
    for (operand, rings) in [rings_a, rings_b].into_iter().enumerate() {
        for (r, ring) in rings.iter().enumerate() {
            let n = ring.len();
            for i in 0..n {
                segments.push(Seg2 {
                    a: ring[i],
                    b: ring[(i + 1) % n],
                    operand,
                    ring: r,
                    edge: i,
                });
            }
        }
    }
    if segments.is_empty() {
        return Ok(Vec::new());
    }
    let (points, pieces) = arrange_segments(&segments, REGION_TOLERANCE);
    let directed = classify_intersection(&points, &pieces, REGION_TOLERANCE);
    let traced = trace_rings(&points, &directed);
    assemble_region(traced)
}

// ---- Developability check ----------------------------------------------------------

fn check_developable(read: &ReadSheet) -> Result<(), OpError> {
    let mut max_r = 0.0f64;
    for p in read
        .shape
        .outer
        .iter()
        .chain(read.shape.holes.iter().flat_map(|h| h.iter()))
    {
        max_r = max_r.max(hypot3(p[0], p[1], 0.0));
    }
    let reach = 1.0 + max_r;
    let strip = |bend: &ReadBend, a_low: f64, a_high: f64| SheetShapeInput {
        outer: band_rect(bend, a_low, a_high, -2.0 * reach, 2.0 * reach + bend.length),
        holes: Vec::new(),
    };

    let region = std::slice::from_ref(&read.shape);
    let mut bands: Vec<SheetShapeInput> = Vec::with_capacity(read.bends.len());

    for bend in &read.bends {
        for &(low, high) in &[
            (-2.0 * reach, 0.0),
            (bend.allowance, bend.allowance + 2.0 * reach),
        ] {
            let side_shape = strip(bend, low, high);
            let side = region2d_intersection(region, std::slice::from_ref(&side_shape))?;
            if region_area(&side) <= AREA_EPS {
                return Err(not_sheet(
                    "bend-no-material",
                    &format!("\"bend\":{}", bend.index),
                    "a bend needs material on both sides of its zone",
                ));
            }
        }

        let band = strip(bend, 0.0, bend.allowance);
        let inside = region2d_intersection(region, std::slice::from_ref(&band))?;
        bands.push(band);

        let mut min_b = f64::INFINITY;
        let mut max_b = f64::NEG_INFINITY;
        let mut has_span = false;
        for shape in &inside {
            for &p in &shape.outer {
                let (_, b) = bend_frame(bend, p);
                min_b = min_b.min(b);
                max_b = max_b.max(b);
                has_span = true;
            }
        }
        if has_span && (min_b < -1e-6 || max_b > bend.length + 1e-6) {
            return Err(not_sheet(
                "bend-line-short",
                &format!(
                    "\"bend\":{},\"span\":[{},{}],\"length\":{}",
                    bend.index,
                    json_f64(min_b),
                    json_f64(max_b),
                    json_f64(bend.length)
                ),
                "extend the bend line over all material in its zone, or cut a relief",
            ));
        }

        for lp in std::iter::once(&read.shape.outer).chain(read.shape.holes.iter()) {
            let n = lp.len();
            for i in 0..n {
                let p = lp[i];
                let q = lp[(i + 1) % n];
                let pa = bend_frame(bend, p).0;
                let qa = bend_frame(bend, q).0;
                if pa.max(qa) <= LENGTH_EPS || pa.min(qa) >= bend.allowance - LENGTH_EPS {
                    continue;
                }
                let dx = q[0] - p[0];
                let dy = q[1] - p[1];
                let len = hypot3(dx, dy, 0.0);
                let along = (dx * bend.d[0] + dy * bend.d[1]).abs();
                let across = (dx * bend.n[0] + dy * bend.n[1]).abs();
                if along > 1e-9 * len && across > 1e-9 * len {
                    return Err(not_sheet(
                        "bend-edge-oblique",
                        &format!(
                            "\"bend\":{},\"edge\":[[{},{}],[{},{}]]",
                            bend.index,
                            json_f64(p[0]),
                            json_f64(p[1]),
                            json_f64(q[0]),
                            json_f64(q[1])
                        ),
                        "outline edges inside a bend zone run along or across the bend line",
                    ));
                }
            }
        }
    }

    for i in 0..bands.len() {
        for j in (i + 1)..bands.len() {
            let both = region2d_intersection(
                std::slice::from_ref(&bands[i]),
                std::slice::from_ref(&bands[j]),
            )?;
            if both.is_empty() {
                continue;
            }
            let shared = region2d_intersection(region, &both)?;
            if region_area(&shared) > AREA_EPS {
                return Err(not_sheet(
                    "bend-zones-overlap",
                    &format!("\"bends\":[{i},{j}]"),
                    "cut a relief so no material lies in two bend zones",
                ));
            }
        }
    }

    Ok(())
}

// ---- Extrusion domain validation & convex partition (primitives.ts + polygon2d.ts) --

#[inline]
fn same_point(a: Point2, b: Point2) -> bool {
    a[0] == b[0] && a[1] == b[1]
}

fn read_outline(name: &str, points: &[Point2], minimum: usize) -> Result<Vec<Point2>, OpError> {
    for &p in points {
        require_finite(name, p[0])?;
        require_finite(name, p[1])?;
    }
    let closed = points.len() > minimum && same_point(points[0], points[points.len() - 1]);
    let out: Vec<Point2> = if closed {
        points[..points.len() - 1].to_vec()
    } else {
        points.to_vec()
    };
    if out.len() < minimum {
        return Err(OpError::invalid_argument(format!(
            "{name} has at least {minimum} distinct points"
        ))
        .with_detail(format!("{{\"count\":{}}}", out.len())));
    }
    let wraps = if closed { out.len() } else { out.len() - 1 };
    for i in 0..wraps {
        if same_point(out[i], out[(i + 1) % out.len()]) {
            return Err(
                OpError::degenerate(format!("consecutive {name} points differ")).with_detail(
                    format!(
                        "{{\"index\":{i},\"point\":[{},{}]}}",
                        json_f64(out[i][0]),
                        json_f64(out[i][1])
                    ),
                ),
            );
        }
    }
    Ok(out)
}

fn segments_cross(a: Point2, b: Point2, c: Point2, d: Point2) -> bool {
    if a[0].max(b[0]) < c[0].min(d[0])
        || c[0].max(d[0]) < a[0].min(b[0])
        || a[1].max(b[1]) < c[1].min(d[1])
        || c[1].max(d[1]) < a[1].min(b[1])
    {
        return false;
    }
    let d1 = orient2(a, b, c);
    let d2 = orient2(a, b, d);
    let d3 = orient2(c, d, a);
    let d4 = orient2(c, d, b);
    if d1 * d2 < 0.0 && d3 * d4 < 0.0 {
        return true;
    }
    let within = |p: Point2, q: Point2, r: Point2| {
        p[0].min(q[0]) <= r[0]
            && r[0] <= p[0].max(q[0])
            && p[1].min(q[1]) <= r[1]
            && r[1] <= p[1].max(q[1])
    };
    (d1 == 0.0 && within(a, b, c))
        || (d2 == 0.0 && within(a, b, d))
        || (d3 == 0.0 && within(c, d, a))
        || (d4 == 0.0 && within(c, d, b))
}

fn inside_outline(outline: &[Point2], p: Point2) -> bool {
    let mut inside = false;
    let n = outline.len();
    let mut j = n - 1;
    for i in 0..n {
        let a = outline[i];
        let b = outline[j];
        if (a[1] > p[1]) != (b[1] > p[1])
            && p[0] < ((b[0] - a[0]) * (p[1] - a[1])) / (b[1] - a[1]) + a[0]
        {
            inside = !inside;
        }
        j = i;
    }
    inside
}

fn read_extrusion_domain(
    shape: &SheetShapeInput,
) -> Result<(Vec<Point2>, Vec<Vec<Point2>>), OpError> {
    let mut loops: Vec<Vec<Point2>> = Vec::with_capacity(1 + shape.holes.len());
    loops.push(read_outline("points", &shape.outer, 3)?);
    for hole in &shape.holes {
        loops.push(read_outline("holes", hole, 3)?);
    }

    struct DomainSeg {
        l: usize,
        i: usize,
        n: usize,
        a: Point2,
        b: Point2,
    }
    let mut segs = Vec::new();
    for (l, lp) in loops.iter().enumerate() {
        let n = lp.len();
        for i in 0..n {
            segs.push(DomainSeg {
                l,
                i,
                n,
                a: lp[i],
                b: lp[(i + 1) % n],
            });
        }
    }
    for s in 0..segs.len() {
        let p = &segs[s];
        for q in &segs[(s + 1)..] {
            if p.a[0].max(p.b[0]) < q.a[0].min(q.b[0])
                || q.a[0].max(q.b[0]) < p.a[0].min(p.b[0])
                || p.a[1].max(p.b[1]) < q.a[1].min(q.b[1])
                || q.a[1].max(q.b[1]) < p.a[1].min(p.b[1])
            {
                continue;
            }
            if p.l == q.l && ((q.i + p.n - p.i) % p.n <= 1 || (p.i + p.n - q.i) % p.n <= 1) {
                continue;
            }
            if segments_cross(p.a, p.b, q.a, q.b) {
                let expected = if p.l == q.l {
                    "the outline does not cross itself"
                } else {
                    "outline and holes do not cross or touch"
                };
                let detail = if p.l == q.l && p.l == 0 {
                    format!("{{\"edges\":[{},{}]}}", p.i, q.i)
                } else {
                    format!(
                        "{{\"loops\":[{},{}],\"edges\":[{},{}]}}",
                        p.l, q.l, p.i, q.i
                    )
                };
                return Err(OpError::invalid_argument(expected).with_detail(detail));
            }
        }
    }

    for (l, lp) in loops.iter().enumerate() {
        if twice_signed_area(lp) == 0.0 {
            let pts: Vec<String> = lp
                .iter()
                .map(|p| format!("[{},{}]", json_f64(p[0]), json_f64(p[1])))
                .collect();
            let detail = if l == 0 {
                format!("{{\"points\":[{}]}}", pts.join(","))
            } else {
                format!("{{\"hole\":{},\"points\":[{}]}}", l - 1, pts.join(","))
            };
            return Err(OpError::degenerate("the outline has non-zero area").with_detail(detail));
        }
    }

    let mut iter = loops.into_iter();
    let mut outline = iter.next().unwrap();
    let mut holes: Vec<Vec<Point2>> = iter.collect();
    for (h, hole) in holes.iter().enumerate() {
        let probe = hole[0];
        if !inside_outline(&outline, probe)
            || holes
                .iter()
                .enumerate()
                .any(|(k, other)| k != h && inside_outline(other, probe))
        {
            return Err(OpError::invalid_argument(
                "every hole lies inside the outline and outside the other holes",
            )
            .with_detail(format!("{{\"hole\":{h}}}")));
        }
    }

    if twice_signed_area(&outline) < 0.0 {
        outline.reverse();
    }
    for hole in &mut holes {
        if twice_signed_area(hole) > 0.0 {
            hole.reverse();
        }
    }
    Ok((outline, holes))
}

#[inline]
fn turn(points: &[Point2], a: usize, b: usize, c: usize) -> f64 {
    orient2(points[a], points[b], points[c])
}

#[inline]
fn in_triangle(points: &[Point2], a: usize, b: usize, c: usize, p: usize) -> bool {
    turn(points, a, b, p) >= 0.0 && turn(points, b, c, p) >= 0.0 && turn(points, c, a, p) >= 0.0
}

fn segments_meet(a: Point2, b: Point2, c: Point2, d: Point2) -> bool {
    let o1 = orient2(a, b, c);
    let o2 = orient2(a, b, d);
    let o3 = orient2(c, d, a);
    let o4 = orient2(c, d, b);
    if ((o1 > 0.0 && o2 < 0.0) || (o1 < 0.0 && o2 > 0.0))
        && ((o3 > 0.0 && o4 < 0.0) || (o3 < 0.0 && o4 > 0.0))
    {
        return true;
    }
    let on = |p: Point2, q: Point2, r: Point2| {
        p[0].min(q[0]) <= r[0]
            && r[0] <= p[0].max(q[0])
            && p[1].min(q[1]) <= r[1]
            && r[1] <= p[1].max(q[1])
    };
    (o1 == 0.0 && on(a, b, c))
        || (o2 == 0.0 && on(a, b, d))
        || (o3 == 0.0 && on(c, d, a))
        || (o4 == 0.0 && on(c, d, b))
}

fn bridgeable(points: &[Point2], ring: &[usize], i: usize, m: usize, holes: &[Vec<usize>]) -> bool {
    let n = ring.len();
    let q = ring[i];
    let prev = ring[(i + n - 1) % n];
    let next = ring[(i + 1) % n];
    let left = |a: usize, b: usize| turn(points, a, b, m) > 0.0;
    let inside = if turn(points, prev, q, next) > 0.0 {
        left(prev, q) && left(q, next)
    } else {
        left(prev, q) || left(q, next)
    };
    if !inside {
        return false;
    }
    let pm = points[m];
    let pq = points[q];
    for k in 0..n {
        let a = ring[k];
        let b = ring[(k + 1) % n];
        if a == q || b == q || a == m || b == m {
            continue;
        }
        if segments_meet(pm, pq, points[a], points[b]) {
            return false;
        }
    }
    for hole in holes {
        let hn = hole.len();
        for k in 0..hn {
            let a = hole[k];
            let b = hole[(k + 1) % hn];
            if a == q || b == q || a == m || b == m {
                continue;
            }
            if segments_meet(pm, pq, points[a], points[b]) {
                return false;
            }
        }
    }
    true
}

fn bridge_holes(
    points: &[Point2],
    outer: &[usize],
    holes: &[Vec<usize>],
) -> Result<Vec<usize>, OpError> {
    let mut ring = outer.to_vec();
    let rightmost = |hole: &[usize]| -> usize {
        let mut best = 0;
        for i in 1..hole.len() {
            let p = points[hole[i]];
            let q = points[hole[best]];
            if p[0] > q[0] || (p[0] == q[0] && p[1] < q[1]) {
                best = i;
            }
        }
        best
    };

    let mut order: Vec<(usize, usize)> = holes
        .iter()
        .enumerate()
        .map(|(i, hole)| (i, rightmost(hole)))
        .collect();
    order.sort_by(|&(ia, ata), &(ib, atb)| {
        let pa = points[holes[ia][ata]];
        let pb = points[holes[ib][atb]];
        pb[0].total_cmp(&pa[0]).then_with(|| ia.cmp(&ib))
    });

    for (hole_idx, at) in order {
        let hole = &holes[hole_idx];
        let m = hole[at];
        let [mx, my] = points[m];
        let mut best_x = f64::INFINITY;
        let mut candidate: Option<usize> = None;
        let rn = ring.len();
        for i in 0..rn {
            let a = points[ring[i]];
            let b = points[ring[(i + 1) % rn]];
            if a[1] == b[1] || my < a[1].min(b[1]) || my > a[1].max(b[1]) {
                continue;
            }
            let x = a[0] + ((my - a[1]) * (b[0] - a[0])) / (b[1] - a[1]);
            if x <= mx || x >= best_x {
                continue;
            }
            best_x = x;
            candidate = Some(if a[0] >= b[0] { i } else { (i + 1) % rn });
        }
        let Some(cand) = candidate else {
            return Err(OpError::degenerate("every hole sees the outline")
                .with_detail(format!("{{\"hole\":{at}}}")));
        };
        let p = points[ring[cand]];
        let tri = if my < p[1] {
            [[mx, my], [best_x, my], p]
        } else {
            [[mx, my], p, [best_x, my]]
        };
        let inside_tri = |q: Point2| {
            orient2(tri[0], tri[1], q) >= 0.0
                && orient2(tri[1], tri[2], q) >= 0.0
                && orient2(tri[2], tri[0], q) >= 0.0
        };
        let mut best_tan = f64::INFINITY;
        let mut chosen = cand;
        for i in 0..rn {
            if i == cand {
                continue;
            }
            let q = points[ring[i]];
            if q[0] < mx || q[0] > p[0] || (q[0] == p[0] && q[1] == p[1]) || !inside_tri(q) {
                continue;
            }
            let prev = ring[(i + rn - 1) % rn];
            let next = ring[(i + 1) % rn];
            if turn(points, prev, ring[i], next) >= 0.0 {
                continue;
            }
            let denom = if q[0] == mx {
                f64::from_bits(1)
            } else {
                q[0] - mx
            };
            let tan = (my - q[1]).abs() / denom;
            if tan < best_tan || (tan == best_tan && q[0] > points[ring[chosen]][0]) {
                best_tan = tan;
                chosen = i;
            }
        }
        if !bridgeable(points, &ring, chosen, m, holes) {
            let mut fallback: Vec<(usize, f64)> = ring
                .iter()
                .enumerate()
                .map(|(i, &v)| {
                    let q = points[v];
                    (i, (q[0] - mx) * (q[0] - mx) + (q[1] - my) * (q[1] - my))
                })
                .collect();
            fallback.sort_by(|a, b| a.1.total_cmp(&b.1).then_with(|| a.0.cmp(&b.0)));
            let found = fallback
                .into_iter()
                .find(|&(i, _)| bridgeable(points, &ring, i, m, holes));
            match found {
                Some((i, _)) => chosen = i,
                None => {
                    return Err(OpError::degenerate("every hole sees the outline")
                        .with_detail(format!("{{\"hole\":{at}}}")));
                }
            }
        }
        let mut spliced = Vec::with_capacity(rn + hole.len() + 2);
        spliced.extend_from_slice(&ring[..=chosen]);
        for k in 0..=hole.len() {
            spliced.push(hole[(at + k) % hole.len()]);
        }
        spliced.push(ring[chosen]);
        spliced.extend_from_slice(&ring[(chosen + 1)..]);
        ring = spliced;
    }
    Ok(ring)
}

fn clip_ears(points: &[Point2], ring: &[usize]) -> Result<Vec<[usize; 3]>, OpError> {
    let n = ring.len();
    let mut next: Vec<usize> = (0..n).map(|i| (i + 1) % n).collect();
    let mut prev: Vec<usize> = (0..n).map(|i| (i + n - 1) % n).collect();
    let mut blocking: BTreeSet<usize> = BTreeSet::new();
    let classify = |blocking: &mut BTreeSet<usize>, prev: &[usize], next: &[usize], j: usize| {
        if turn(points, ring[prev[j]], ring[j], ring[next[j]]) > 0.0 {
            blocking.remove(&j);
        } else {
            blocking.insert(j);
        }
    };
    for j in 0..n {
        classify(&mut blocking, &prev, &next, j);
    }

    let mut triangles = Vec::with_capacity(n.saturating_sub(2));
    let mut alive = n;
    let mut i = 0usize;
    let mut stalled = 0usize;
    while alive > 3 {
        let a = prev[i];
        let c = next[i];
        let mut ear = turn(points, ring[a], ring[i], ring[c]) > 0.0;
        if ear {
            for &j in &blocking {
                if j == a || j == i || j == c {
                    continue;
                }
                let v = ring[j];
                if v == ring[a] || v == ring[i] || v == ring[c] {
                    continue;
                }
                if in_triangle(points, ring[a], ring[i], ring[c], v) {
                    ear = false;
                    break;
                }
            }
        }
        if ear {
            triangles.push([ring[a], ring[i], ring[c]]);
            next[a] = c;
            prev[c] = a;
            blocking.remove(&i);
            classify(&mut blocking, &prev, &next, a);
            classify(&mut blocking, &prev, &next, c);
            alive -= 1;
            stalled = 0;
            i = c;
            continue;
        }
        i = c;
        stalled += 1;
        if stalled > alive {
            return Err(
                OpError::degenerate("the outline with holes is a simple polygon")
                    .with_detail(format!("{{\"remaining\":{alive}}}")),
            );
        }
    }
    let a = prev[i];
    let c = next[i];
    if turn(points, ring[a], ring[i], ring[c]) > 0.0 {
        triangles.push([ring[a], ring[i], ring[c]]);
    }
    Ok(triangles)
}

fn in_circle(a: Point2, b: Point2, c: Point2, d: Point2) -> f64 {
    let adx = a[0] - d[0];
    let ady = a[1] - d[1];
    let bdx = b[0] - d[0];
    let bdy = b[1] - d[1];
    let cdx = c[0] - d[0];
    let cdy = c[1] - d[1];
    let ad = adx * adx + ady * ady;
    let bd = bdx * bdx + bdy * bdy;
    let cd = cdx * cdx + cdy * cdy;
    adx * (bdy * cd - bd * cdy) - ady * (bdx * cd - bd * cdx) + ad * (bdx * cdy - bdy * cdx)
}

fn delaunay_flips(points: &[Point2], triangles: &[[usize; 3]]) -> Vec<[usize; 3]> {
    let mut tris = triangles.to_vec();
    let mut owner: HashMap<(usize, usize), usize> = HashMap::new();
    let index_tri = |owner: &mut HashMap<(usize, usize), usize>, tris: &[[usize; 3]], i: usize| {
        let t = tris[i];
        for k in 0..3 {
            owner.insert((t[k], t[(k + 1) % 3]), i);
        }
    };
    for i in 0..tris.len() {
        index_tri(&mut owner, &tris, i);
    }
    let scale = points
        .iter()
        .map(|p| p[0].abs() + p[1].abs())
        .fold(1e-300f64, f64::max);
    let eps = 1e-12 * scale * scale * scale * scale;
    let max_passes = 4 * tris.len() + 8;
    for _ in 0..max_passes {
        let mut changed = false;
        for i in 0..tris.len() {
            for k in 0..3 {
                let t = tris[i];
                let a = t[k];
                let b = t[(k + 1) % 3];
                let c = t[(k + 2) % 3];
                let Some(&j) = owner.get(&(b, a)) else {
                    continue;
                };
                let u = tris[j];
                let d = *u.iter().find(|&&v| v != a && v != b).unwrap();
                let (pa, pb, pc, pd) = (points[a], points[b], points[c], points[d]);
                if in_circle(pa, pb, pc, pd) <= eps {
                    continue;
                }
                if orient2(pc, pa, pd) <= 0.0 || orient2(pd, pb, pc) <= 0.0 {
                    continue;
                }
                owner.remove(&(a, b));
                owner.remove(&(b, a));
                tris[i] = [c, a, d];
                tris[j] = [d, b, c];
                index_tri(&mut owner, &tris, i);
                index_tri(&mut owner, &tris, j);
                changed = true;
                break;
            }
        }
        if !changed {
            break;
        }
    }
    tris
}

fn merge_convex(points: &[Point2], triangles: &[[usize; 3]]) -> Vec<Vec<usize>> {
    let mut polygons: Vec<Option<Vec<usize>>> =
        triangles.iter().map(|t| Some(t.to_vec())).collect();
    let mut owner: HashMap<(usize, usize), usize> = HashMap::new();
    for (p, poly) in polygons.iter().enumerate() {
        let lp = poly.as_ref().unwrap();
        for k in 0..lp.len() {
            owner.insert((lp[k], lp[(k + 1) % lp.len()]), p);
        }
    }
    let mut diagonals: Vec<(usize, usize, f64)> = Vec::new();
    for t in triangles {
        for k in 0..3 {
            let u = t[k];
            let v = t[(k + 1) % 3];
            if u < v && owner.contains_key(&(v, u)) {
                let pu = points[u];
                let pv = points[v];
                let dx = pu[0] - pv[0];
                let dy = pu[1] - pv[1];
                diagonals.push((u, v, dx * dx + dy * dy));
            }
        }
    }
    diagonals.sort_by(|x, y| {
        y.2.total_cmp(&x.2)
            .then_with(|| x.0.cmp(&y.0))
            .then_with(|| x.1.cmp(&y.1))
    });

    for (u, v, _) in diagonals {
        let Some(&pa) = owner.get(&(u, v)) else {
            continue;
        };
        let Some(&pb) = owner.get(&(v, u)) else {
            continue;
        };
        if pa == pb {
            continue;
        }
        let a = polygons[pa].as_ref().unwrap();
        let b = polygons[pb].as_ref().unwrap();
        let ia = a.iter().position(|&x| x == v).unwrap();
        let ib = b.iter().position(|&x| x == u).unwrap();
        let mut from_a = Vec::with_capacity(a.len());
        from_a.extend_from_slice(&a[ia..]);
        from_a.extend_from_slice(&a[..ia]);
        let mut from_b = Vec::with_capacity(b.len());
        from_b.extend_from_slice(&b[ib..]);
        from_b.extend_from_slice(&b[..ib]);
        let mut merged = Vec::with_capacity(from_a.len() + from_b.len().saturating_sub(2));
        merged.extend_from_slice(&from_a);
        if from_b.len() > 2 {
            merged.extend_from_slice(&from_b[1..from_b.len() - 1]);
        }
        let m = merged.len();
        let at = |k: isize| merged[((k % m as isize) + m as isize) as usize % m];
        let iu = (from_a.len() - 1) as isize;
        if turn(points, at(iu - 1), at(iu), at(iu + 1)) <= 0.0 {
            continue;
        }
        if turn(points, at(-1), at(0), at(1)) <= 0.0 {
            continue;
        }
        owner.remove(&(u, v));
        owner.remove(&(v, u));
        for k in 0..m {
            owner.insert((merged[k], merged[(k + 1) % m]), pa);
        }
        polygons[pa] = Some(merged);
        polygons[pb] = None;
    }

    polygons.into_iter().flatten().collect()
}

fn convex_partition(
    points: &[Point2],
    outer: &[usize],
    holes: &[Vec<usize>],
) -> Result<Vec<Vec<usize>>, OpError> {
    let ring = bridge_holes(points, outer, holes)?;
    let triangles = clip_ears(points, &ring)?;
    let size = points
        .iter()
        .fold(0.0f64, |acc, p| acc.max(p[0].abs()).max(p[1].abs()));
    let sliver_eps = 1e-12 * size * size;
    let has_sliver = triangles
        .iter()
        .any(|t| turn(points, t[0], t[1], t[2]).abs() <= sliver_eps);
    let clean = if has_sliver {
        delaunay_flips(points, &triangles)
    } else {
        triangles
    };
    Ok(merge_convex(points, &clean))
}

// ---- Scoped plane bisection (matching cut.ts::bisectMesh(..., only)) ---------------

#[inline]
fn dist_sign(d: f64) -> i8 {
    if d > 0.0 {
        1
    } else if d < 0.0 {
        -1
    } else {
        0
    }
}

fn bisect_mesh_only(
    mesh: &mut EditMesh,
    point: Vec3,
    normal: Vec3,
    tolerance: f64,
    only: &HashSet<i32>,
) -> Result<Vec<(i32, Vec<i32>)>, OpError> {
    let mut only_faces: Vec<i32> = only.iter().copied().collect();
    only_faces.sort_unstable();

    let mut vert_set: BTreeSet<i32> = BTreeSet::new();
    let mut edge_set: BTreeSet<i32> = BTreeSet::new();
    for &f in &only_faces {
        for h in mesh.face_halves(f) {
            vert_set.insert(mesh.h_vert[h as usize]);
            edge_set.insert(h >> 1);
        }
    }

    let mut distance: HashMap<i32, f64> = HashMap::with_capacity(vert_set.len());
    for v in vert_set {
        let d = dot(sub(mesh.position(v), point), normal);
        distance.insert(v, if d.abs() <= tolerance { 0.0 } else { d });
    }

    let mut parent: HashMap<i32, (i32, i32)> = HashMap::new();
    let mut splits: HashMap<i32, (i32, f64)> = HashMap::new();
    let mut extra_faces: BTreeSet<i32> = BTreeSet::new();
    for e in edge_set {
        let [a, b] = mesh.edge_vertices(e);
        let da = distance[&a];
        let db = distance[&b];
        if da * db >= 0.0 {
            continue;
        }
        let t = da / (da - db);
        let pa = mesh.position(a);
        let pb = mesh.position(b);
        let pm = add(pa, scale(sub(pb, pa), t));
        let v = mesh
            .add_vertex(pm[0], pm[1], pm[2])
            .map_err(kernel_err_to_op_error)?;
        parent.insert(v, (a, b));
        distance.insert(v, 0.0);
        splits.insert(e, (v, t));
        for side in 0..2 {
            let nf = mesh.h_face[(e * 2 + side) as usize];
            if nf != NONE && !only.contains(&nf) {
                extra_faces.insert(nf);
            }
        }
    }

    let mut candidate_faces = only_faces;
    if !extra_faces.is_empty() {
        candidate_faces.extend(extra_faces);
        candidate_faces.sort_unstable();
    }

    let mut rewrites: Vec<FaceRewrite> = Vec::new();
    for f in candidate_faces {
        let halves = mesh.face_halves(f);
        let orig_len = halves.len();
        let mut loop_cs: Vec<CornerSource> = Vec::with_capacity(orig_len + 2);
        for &h in &halves {
            loop_cs.push(CornerSource::from_corner(mesh.h_vert[h as usize], h));
            if let Some(&(v_mid, t_fwd)) = splits.get(&(h >> 1)) {
                let forward = (h & 1) == 0;
                let t = if forward { t_fwd } else { 1.0 - t_fwd };
                loop_cs.push(CornerSource::from_interp(
                    v_mid,
                    h,
                    mesh.h_next[h as usize],
                    t,
                ));
            }
        }

        if !only.contains(&f) {
            if loop_cs.len() != orig_len {
                rewrites.push(FaceRewrite {
                    face: f,
                    loops: vec![loop_cs],
                });
            }
            continue;
        }

        let signs: Vec<i8> = loop_cs.iter().map(|c| dist_sign(distance[&c.v])).collect();
        if !(signs.contains(&1) && signs.contains(&-1)) {
            if loop_cs.len() != orig_len {
                rewrites.push(FaceRewrite {
                    face: f,
                    loops: vec![loop_cs],
                });
            }
            continue;
        }

        let n = loop_cs.len();
        let crossing = |i: usize| -> bool {
            let mut before = 0i8;
            let mut after = 0i8;
            for k in 1..n {
                if before == 0 {
                    before = signs[(i + n - k) % n];
                }
                if after == 0 {
                    after = signs[(i + k) % n];
                }
                if before != 0 && after != 0 {
                    break;
                }
            }
            before != after
        };
        let direction = cross(normal, face_normal(mesh, f));
        let mut ons: Vec<(usize, f64)> = loop_cs
            .iter()
            .enumerate()
            .filter(|&(i, _)| signs[i] == 0 && crossing(i))
            .map(|(i, c)| (i, dot(mesh.position(c.v), direction)))
            .collect();
        ons.sort_by(|p, q| p.1.total_cmp(&q.1));

        let mut pieces: Vec<Vec<usize>> = vec![(0..n).collect()];
        let mut k = 0usize;
        while k + 1 < ons.len() {
            let p = ons[k].0;
            let q = ons[k + 1].0;
            k += 2;
            let mut next_pieces = Vec::with_capacity(pieces.len() + 1);
            for piece in pieces {
                let ip = piece.iter().position(|&x| x == p);
                let iq = piece.iter().position(|&x| x == q);
                let m = piece.len();
                match (ip, iq) {
                    (Some(ip), Some(iq)) if (ip + m - iq) % m != 1 && (iq + m - ip) % m != 1 => {
                        let mut first = Vec::new();
                        let mut i = ip;
                        loop {
                            first.push(piece[i]);
                            if i == iq {
                                break;
                            }
                            i = (i + 1) % m;
                        }
                        let mut second = Vec::new();
                        let mut i = iq;
                        loop {
                            second.push(piece[i]);
                            if i == ip {
                                break;
                            }
                            i = (i + 1) % m;
                        }
                        next_pieces.push(first);
                        next_pieces.push(second);
                    }
                    _ => next_pieces.push(piece),
                }
            }
            pieces = next_pieces;
        }

        rewrites.push(FaceRewrite {
            face: f,
            loops: pieces
                .into_iter()
                .map(|piece| piece.into_iter().map(|i| loop_cs[i].clone()).collect())
                .collect(),
        });
    }

    let done =
        rewrite_faces_with_parent(mesh, &rewrites, &parent).map_err(kernel_err_to_op_error)?;
    Ok(rewrites
        .into_iter()
        .zip(done)
        .map(|(r, fs)| (r.face, fs))
        .collect())
}

// ---- Zone slicing, component graph, and folding ------------------------------------

fn zone_cuts(read: &ReadSheet, bend: &ReadBend, tolerance: f64) -> Vec<f64> {
    let gap = 4.0 * tolerance;
    let mut kept = vec![0.0, bend.allowance];
    let is_far = |kept: &[f64], a: f64| kept.iter().all(|&x| (x - a).abs() >= gap);

    let mut inside: Vec<f64> = read
        .shape
        .outer
        .iter()
        .chain(read.shape.holes.iter().flat_map(|h| h.iter()))
        .map(|&p| bend_frame(bend, p).0)
        .filter(|&a| a > 0.0 && a < bend.allowance)
        .collect();
    inside.sort_by(|x, y| x.total_cmp(y));
    for a in inside {
        if is_far(&kept, a) {
            kept.push(a);
        }
    }

    let max_by_angle = (bend.degrees.abs() / FACET_DEGREES).ceil();
    let max_by_tol = (bend.allowance / (8.0 * tolerance)).floor();
    let facets = max_by_angle.min(max_by_tol).max(1.0) as usize;
    for i in 1..facets {
        let a = (bend.allowance * i as f64) / facets as f64;
        if is_far(&kept, a) {
            kept.push(a);
        }
    }
    kept.sort_by(|x, y| x.total_cmp(y));
    kept
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CompKind {
    Piece,
    Strip,
}

struct Component {
    kind: CompKind,
    bend: i32,
    faces: Vec<i32>,
    low: Vec<usize>,
    high: Vec<usize>,
    strips: Vec<usize>,
    placed: Option<Affine>,
}

fn push_unique(list: &mut Vec<usize>, val: usize) {
    if !list.contains(&val) {
        list.push(val);
    }
}

/// Remove faces and vertices introduced during a failed fold attempt so `mesh` stays clean.
fn rollback_sheet_faces(
    mesh: &mut EditMesh,
    faces_before: &HashSet<i32>,
    verts_before: &HashSet<i32>,
) {
    let added_faces: Vec<i32> = mesh
        .faces()
        .into_iter()
        .filter(|f| !faces_before.contains(f))
        .collect();
    for f in added_faces {
        mesh.remove_face(f);
    }
    let added_verts: Vec<i32> = mesh
        .vertices()
        .into_iter()
        .filter(|v| !verts_before.contains(v))
        .collect();
    for v in added_verts {
        mesh.remove_vertex(v);
    }
}

/// Fold a sheet-metal flat pattern into a closed solid appended to `mesh`.
pub fn append_sheet(
    mesh: &mut EditMesh,
    spec: &SheetSpec,
    attr: Attribution,
    tolerance: f64,
) -> OpPacketResult {
    let sheet = read_sheet(spec)?;
    check_developable(&sheet)?;

    // Validate extrusion domain and compute cap partition before mutating `mesh`.
    let (outline, holes) = read_extrusion_domain(&sheet.shape)?;
    let mut all_points: Vec<Point2> = Vec::new();
    let mut loop_lens: Vec<usize> = Vec::with_capacity(1 + holes.len());
    let mut starts: Vec<usize> = Vec::with_capacity(1 + holes.len());
    starts.push(0);
    loop_lens.push(outline.len());
    all_points.extend_from_slice(&outline);
    for hole in &holes {
        starts.push(all_points.len());
        loop_lens.push(hole.len());
        all_points.extend_from_slice(hole);
    }
    let caps: Vec<Vec<usize>> = if holes.is_empty() {
        vec![(0..all_points.len()).collect()]
    } else {
        let outer_idx: Vec<usize> = (0..outline.len()).collect();
        let hole_idxs: Vec<Vec<usize>> = holes
            .iter()
            .enumerate()
            .map(|(h, hole)| (0..hole.len()).map(|i| starts[h + 1] + i).collect())
            .collect();
        convex_partition(&all_points, &outer_idx, &hole_idxs)?
    };
    let cap_slices: Vec<&[usize]> = caps.iter().map(|c| c.as_slice()).collect();

    let faces_before: HashSet<i32> = mesh.faces().into_iter().collect();
    let verts_before: HashSet<i32> = mesh.vertices().into_iter().collect();

    let extrude_attr = Attribution {
        label: 0,
        material: attr.material,
        tag: attr.tag,
    };
    append_extrude_polygon_full(
        mesh,
        &all_points,
        &loop_lens,
        &cap_slices,
        sheet.thickness,
        1,
        false,
        extrude_attr,
    )
    .map_err(kernel_err_to_op_error)?;

    let mut faces: HashSet<i32> = mesh
        .faces()
        .into_iter()
        .filter(|f| !faces_before.contains(f))
        .collect();

    let result = fold_sheet_faces(mesh, &sheet, &mut faces, attr, tolerance);
    if result.is_err() {
        rollback_sheet_faces(mesh, &faces_before, &verts_before);
    }
    result
}

fn fold_sheet_faces(
    mesh: &mut EditMesh,
    sheet: &ReadSheet,
    faces: &mut HashSet<i32>,
    attr: Attribution,
    tolerance: f64,
) -> OpPacketResult {
    for bend in &sheet.bends {
        for a in zone_cuts(sheet, bend, tolerance) {
            let point = [
                bend.a[0] + (a - bend.half) * bend.n[0],
                bend.a[1] + (a - bend.half) * bend.n[1],
                0.0,
            ];
            let normal = [bend.n[0], bend.n[1], 0.0];
            let rewritten = bisect_mesh_only(mesh, point, normal, tolerance, faces)?;
            let mine: Vec<(i32, Vec<i32>)> = rewritten
                .into_iter()
                .filter(|(old_f, _)| faces.contains(old_f))
                .collect();
            for (old_f, _) in &mine {
                faces.remove(old_f);
            }
            for (_, new_fs) in mine {
                for f in new_fs {
                    faces.insert(f);
                }
            }
        }
    }

    let mut order: Vec<i32> = faces.iter().copied().collect();
    order.sort_unstable();

    let wall: HashSet<i32> = order
        .iter()
        .copied()
        .filter(|&f| face_normal(mesh, f)[2].abs() <= 0.5)
        .collect();

    let bend_of = |face: i32| -> i32 {
        let normal = face_normal(mesh, face);
        let c = face_centroid(mesh, face);
        let probe = if wall.contains(&face) {
            [
                c[0] - 2.0 * tolerance * normal[0],
                c[1] - 2.0 * tolerance * normal[1],
            ]
        } else {
            [c[0], c[1]]
        };
        for bend in &sheet.bends {
            let (a, _) = bend_frame(bend, probe);
            if a > 0.0 && a < bend.allowance {
                return bend.index as i32;
            }
        }
        -1
    };

    let bend_index: HashMap<i32, i32> = order.iter().map(|&f| (f, bend_of(f))).collect();
    let mut class_of: HashMap<i32, usize> = HashMap::with_capacity(order.len());
    let mut components: Vec<Component> = Vec::new();

    for &f in &order {
        if class_of.contains_key(&f) {
            continue;
        }
        let bend = bend_index[&f];
        let comp_id = components.len();
        components.push(Component {
            kind: if bend < 0 {
                CompKind::Piece
            } else {
                CompKind::Strip
            },
            bend,
            faces: Vec::new(),
            low: Vec::new(),
            high: Vec::new(),
            strips: Vec::new(),
            placed: None,
        });
        class_of.insert(f, comp_id);
        let mut stack = vec![f];
        while let Some(g) = stack.pop() {
            components[comp_id].faces.push(g);
            for h in mesh.face_halves(g) {
                let other = mesh.h_face[(h ^ 1) as usize];
                if other == NONE || !faces.contains(&other) || class_of.contains_key(&other) {
                    continue;
                }
                if bend_index[&other] != bend {
                    continue;
                }
                class_of.insert(other, comp_id);
                stack.push(other);
            }
        }
    }

    let strip_ids: Vec<usize> = (0..components.len())
        .filter(|&i| components[i].kind == CompKind::Strip)
        .collect();
    let piece_ids: Vec<usize> = (0..components.len())
        .filter(|&i| components[i].kind == CompKind::Piece)
        .collect();

    for &strip_id in &strip_ids {
        let bend = &sheet.bends[components[strip_id].bend as usize];
        let strip_faces = components[strip_id].faces.clone();
        for f in strip_faces {
            for h in mesh.face_halves(f) {
                let other = mesh.h_face[(h ^ 1) as usize];
                if other == NONE || !faces.contains(&other) {
                    continue;
                }
                let piece_id = class_of[&other];
                if components[piece_id].kind != CompKind::Piece {
                    continue;
                }
                let from = mesh.position(mesh.h_vert[h as usize]);
                let to = mesh.position(mesh.h_vert[mesh.h_next[h as usize] as usize]);
                let mid = bend_frame(bend, [(from[0] + to[0]) * 0.5, (from[1] + to[1]) * 0.5]).0;
                if mid < bend.half {
                    push_unique(&mut components[strip_id].low, piece_id);
                } else {
                    push_unique(&mut components[strip_id].high, piece_id);
                }
                push_unique(&mut components[piece_id].strips, strip_id);
            }
        }
        if components[strip_id].low.is_empty() || components[strip_id].high.is_empty() {
            return Err(not_sheet(
                "bend-dangling",
                &format!("\"bend\":{}", bend.index),
                "material on both sides of a bend zone must connect to it",
            ));
        }
    }

    if piece_ids.is_empty() {
        return Err(not_sheet(
            "disconnected",
            "",
            "every flat piece must connect to the largest piece through bends",
        ));
    }

    let up_area = |comp_id: usize| -> f64 {
        components[comp_id]
            .faces
            .iter()
            .filter(|&&f| face_normal(mesh, f)[2] > 0.5)
            .map(|&f| face_area(mesh, f))
            .sum()
    };

    let mut root = piece_ids[0];
    let mut best_area = up_area(root);
    for &pid in &piece_ids[1..] {
        let a = up_area(pid);
        if a > best_area {
            best_area = a;
            root = pid;
        }
    }

    let mut rigid: HashMap<usize, Affine> = HashMap::with_capacity(piece_ids.len());
    rigid.insert(root, IDENTITY);

    let mut extent = 1.0f64;
    for p in sheet
        .shape
        .outer
        .iter()
        .chain(sheet.shape.holes.iter().flat_map(|h| h.iter()))
    {
        extent = extent.max(hypot3(p[0], p[1], 0.0));
    }

    let steps: Vec<Affine> = sheet
        .bends
        .iter()
        .map(|bend| {
            let frame = frame_affine(bend);
            affine_mul(
                affine_invert_rigid(frame),
                affine_mul(end_affine(sheet.thickness, bend), frame),
            )
        })
        .collect();

    let mut queue: VecDeque<usize> = VecDeque::new();
    queue.push_back(root);
    while let Some(piece_id) = queue.pop_front() {
        let piece_strips = components[piece_id].strips.clone();
        for strip_id in piece_strips {
            if components[strip_id].placed.is_some() {
                continue;
            }
            let in_low = components[strip_id].low.contains(&piece_id);
            let in_high = components[strip_id].high.contains(&piece_id);
            let bend_idx = components[strip_id].bend as usize;
            if in_low && in_high {
                return Err(not_sheet(
                    "closed-loop",
                    &format!("\"bend\":{bend_idx}"),
                    "a piece cannot lie on both sides of one bend",
                ));
            }
            let step = steps[bend_idx];
            let here = rigid[&piece_id];
            let placed = if in_low {
                here
            } else {
                affine_mul(here, affine_invert_rigid(step))
            };
            components[strip_id].placed = Some(placed);

            let low_group = components[strip_id].low.clone();
            let high_group = components[strip_id].high.clone();
            for (group, transform) in [(low_group, placed), (high_group, affine_mul(placed, step))]
            {
                for other in group {
                    if let Some(&known) = rigid.get(&other) {
                        if !same_transform(known, transform, extent) {
                            return Err(not_sheet(
                                "closed-loop",
                                &format!("\"bend\":{bend_idx}"),
                                "bends that form a closed loop cannot fold from a flat sheet",
                            ));
                        }
                    } else {
                        rigid.insert(other, transform);
                        queue.push_back(other);
                    }
                }
            }
        }
    }

    if rigid.len() != piece_ids.len() {
        return Err(not_sheet(
            "disconnected",
            "",
            "every flat piece must connect to the largest piece through bends",
        ));
    }

    let frames: Vec<(Affine, Affine)> = sheet
        .bends
        .iter()
        .map(|bend| {
            let frame = frame_affine(bend);
            (frame, affine_invert_rigid(frame))
        })
        .collect();

    let mut moved: HashSet<i32> = HashSet::new();
    for &f in &order {
        let comp_id = class_of[&f];
        let comp = &components[comp_id];
        for v in mesh.face_vertices(f) {
            if !moved.insert(v) {
                continue;
            }
            let p = mesh.position(v);
            let q = if comp.kind == CompKind::Piece {
                affine_apply(rigid[&comp_id], p)
            } else {
                let bend_idx = comp.bend as usize;
                let bend = &sheet.bends[bend_idx];
                let (frame, back) = frames[bend_idx];
                let local = affine_apply(frame, p);
                let a = local[0].clamp(0.0, bend.allowance);
                let [across, up] = arc_point(sheet.thickness, bend, a / bend.neutral, local[2]);
                affine_apply(
                    comp.placed.unwrap(),
                    affine_apply(back, [across, local[1], up]),
                )
            };
            mesh.set_position(v, q[0], q[1], q[2]);
        }
    }

    if !order.is_empty() {
        let first_h = mesh.f_half[order[0] as usize];
        let pivot = mesh.position(mesh.h_vert[first_h as usize]);
        let volume = faces_volume_about(mesh, order.iter().copied(), pivot);
        if !(volume > 0.0) {
            return Err(
                OpError::degenerate("the closed surface faces outward (positive volume)")
                    .with_detail(format!("{{\"volume\":{}}}", json_f64(volume)))
                    .with_hint(
                        "the folded sheet turns inside out: keep flanges from overlapping and bends clear of each other",
                    ),
            );
        }
    }

    let mut report = OpReportPacket::new();
    for &f in &order {
        let is_strip = components[class_of[&f]].kind == CompKind::Strip;
        let role = if wall.contains(&f) {
            "sheet-edge"
        } else if is_strip {
            "bend"
        } else {
            "sheet"
        };
        if attr.label != 0 {
            let role_idx = mesh.name_index_role(role);
            mesh.f_label[f as usize] = attr.label;
            mesh.f_role[f as usize] = role_idx;
        }
        report.add_role(role, 1);
    }
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mesh::geom::{is_closed, volume_about};

    const T: f64 = 0.002;
    const R: f64 = 0.003;
    const W: f64 = 0.04;
    const TOL: f64 = 1e-5;

    fn rect(x0: f64, y0: f64, x1: f64, y1: f64) -> Vec<Point2> {
        vec![[x0, y0], [x1, y0], [x1, y1], [x0, y1]]
    }

    fn l_bracket(angle: f64, k: f64, leg: f64) -> SheetSpec {
        let ba = bend_allowance(angle.abs(), R, T, k);
        SheetSpec {
            thickness: T,
            k_factor: Some(k),
            shapes: vec![SheetShapeInput {
                outer: rect(-leg - ba * 0.5, 0.0, leg + ba * 0.5, W),
                holes: Vec::new(),
            }],
            bends: vec![SheetBendInput {
                line: [[0.0, 0.0], [0.0, W]],
                angle,
                radius: R,
            }],
        }
    }

    fn faceted_volume(spec: &SheetSpec, facets: usize) -> f64 {
        let bend = &spec.bends[0];
        let theta = (bend.angle.abs() * PI) / 180.0;
        let k = spec.k_factor.unwrap_or(DEFAULT_K);
        let ba = theta * (bend.radius + k * T);
        let flat = region_area(&spec.shapes);
        let wedges = (facets as f64
            * (theta / facets as f64).sin()
            * ((bend.radius + T).powi(2) - bend.radius.powi(2)))
            * 0.5;
        (flat - ba * W) * T + wedges * W
    }

    fn encode_spec_packet(spec: &SheetSpec, attr: Attribution, tolerance: f64) -> Vec<u8> {
        let mut buf = Vec::new();
        buf.extend_from_slice(&spec.thickness.to_le_bytes());
        match spec.k_factor {
            Some(k) => {
                buf.push(1);
                buf.extend_from_slice(&k.to_le_bytes());
            }
            None => buf.push(0),
        }
        buf.extend_from_slice(&tolerance.to_le_bytes());
        buf.extend_from_slice(&attr.label.to_le_bytes());
        buf.extend_from_slice(&attr.material.to_le_bytes());
        buf.extend_from_slice(&attr.tag.to_le_bytes());
        buf.extend_from_slice(&(spec.shapes.len() as u32).to_le_bytes());
        for s in &spec.shapes {
            buf.extend_from_slice(&(s.outer.len() as u32).to_le_bytes());
            for p in &s.outer {
                buf.extend_from_slice(&p[0].to_le_bytes());
                buf.extend_from_slice(&p[1].to_le_bytes());
            }
            buf.extend_from_slice(&(s.holes.len() as u32).to_le_bytes());
            for h in &s.holes {
                buf.extend_from_slice(&(h.len() as u32).to_le_bytes());
                for p in h {
                    buf.extend_from_slice(&p[0].to_le_bytes());
                    buf.extend_from_slice(&p[1].to_le_bytes());
                }
            }
        }
        buf.extend_from_slice(&(spec.bends.len() as u32).to_le_bytes());
        for b in &spec.bends {
            for p in &b.line {
                buf.extend_from_slice(&p[0].to_le_bytes());
                buf.extend_from_slice(&p[1].to_le_bytes());
            }
            buf.extend_from_slice(&b.angle.to_le_bytes());
            buf.extend_from_slice(&b.radius.to_le_bytes());
        }
        buf
    }

    #[test]
    fn folds_l_bracket_to_closed_form_faceted_volume() {
        let spec = l_bracket(90.0, 0.44, 0.03);
        let mut mesh = EditMesh::new();
        let bytes = encode_spec_packet(&spec, Attribution::default(), TOL);
        let mut reader = BinReader::new(&bytes);
        let report = exec_sheet_packet(&mut mesh, &mut reader).unwrap();
        assert_eq!(reader.remaining(), 0);
        assert!(is_closed(&mesh));
        let vol = volume_about(&mesh, [0.0, 0.0, 0.0]);
        let expected = faceted_volume(&spec, 18);
        assert!(
            (vol - expected).abs() < 1e-12,
            "vol={vol}, expected={expected}"
        );

        let total_roles: u32 = report.roles.iter().map(|(_, c)| *c).sum();
        assert_eq!(total_roles as usize, mesh.face_count());
    }

    #[test]
    fn folds_multiple_angles_and_negative_fold_at_k_half() {
        for &angle in &[30.0, 60.0, 90.0, 120.0, -90.0] {
            let spec = l_bracket(angle, 0.5, 0.03);
            let mut mesh = EditMesh::new();
            append_sheet(&mut mesh, &spec, Attribution::default(), TOL).unwrap();
            assert!(is_closed(&mesh));
            let flat = region_area(&spec.shapes) * T;
            let vol = volume_about(&mesh, [0.0, 0.0, 0.0]);
            let rel = (vol - flat).abs() / flat;
            assert!(rel < 2e-3, "angle={angle}, rel={rel}");
        }
    }

    #[test]
    fn assigns_roles_label_material_and_tag() {
        let spec = l_bracket(90.0, 0.44, 0.03);
        let mut mesh = EditMesh::new();
        let label = mesh.name_index_label("bracket");
        let material = mesh.name_index_material("steel");
        let tag = mesh.tag_index("chassis", true);
        let attr = Attribution {
            label,
            material,
            tag,
        };
        let report = append_sheet(&mut mesh, &spec, attr, TOL).unwrap();
        let role_map: HashMap<_, _> = report.roles.into_iter().collect();
        assert!(role_map.get("bend").copied().unwrap_or(0) > 0);
        assert!(role_map.get("sheet").copied().unwrap_or(0) > 0);
        assert!(role_map.get("sheet-edge").copied().unwrap_or(0) > 0);
        for f in mesh.faces() {
            assert_eq!(mesh.f_label[f as usize], label);
            assert_eq!(mesh.f_material[f as usize], material);
            assert!(mesh.has_tag(f, tag));
            let rname = &mesh.role_names[mesh.f_role[f as usize] as usize];
            assert!(matches!(rname.as_str(), "sheet" | "bend" | "sheet-edge"));
        }
    }

    #[test]
    fn folds_tray_with_four_bends_and_corner_reliefs() {
        let t = 0.0015;
        let rad = 0.002;
        let ba = (rad + 0.44 * t) * (PI * 0.5);
        let b = 0.03;
        let flange = 0.015;
        let c = b + ba * 0.5;
        let reach = b + ba + flange;
        // Cross polygon (CCW) matching union of [-b, b]x[-reach, reach] and [-reach, reach]x[-b, b].
        let cross_outer = vec![
            [-b, -reach],
            [b, -reach],
            [b, -b],
            [reach, -b],
            [reach, b],
            [b, b],
            [b, reach],
            [-b, reach],
            [-b, b],
            [-reach, b],
            [-reach, -b],
            [-b, -b],
        ];
        let spec = SheetSpec {
            thickness: t,
            k_factor: None,
            shapes: vec![SheetShapeInput {
                outer: cross_outer,
                holes: Vec::new(),
            }],
            bends: vec![
                SheetBendInput {
                    line: [[-c, -reach], [-c, reach]],
                    angle: 90.0,
                    radius: rad,
                },
                SheetBendInput {
                    line: [[c, reach], [c, -reach]],
                    angle: 90.0,
                    radius: rad,
                },
                SheetBendInput {
                    line: [[-reach, c], [reach, c]],
                    angle: 90.0,
                    radius: rad,
                },
                SheetBendInput {
                    line: [[reach, -c], [-reach, -c]],
                    angle: 90.0,
                    radius: rad,
                },
            ],
        };
        let mut mesh = EditMesh::new();
        append_sheet(&mut mesh, &spec, Attribution::default(), TOL).unwrap();
        assert!(is_closed(&mesh));
        let flat = region_area(&spec.shapes) * t;
        let vol = volume_about(&mesh, [0.0, 0.0, 0.0]);
        assert!((vol - flat).abs() / flat < 0.03);
    }

    #[test]
    fn folds_sheet_with_hole() {
        let mut spec = l_bracket(90.0, 0.44, 0.03);
        spec.shapes[0].holes.push(vec![
            [-0.02, 0.01],
            [-0.02, 0.03],
            [-0.01, 0.03],
            [-0.01, 0.01],
        ]);
        let mut mesh = EditMesh::new();
        append_sheet(&mut mesh, &spec, Attribution::default(), TOL).unwrap();
        assert!(is_closed(&mesh));
        let flat = region_area(&spec.shapes) * T;
        let vol = volume_about(&mesh, [0.0, 0.0, 0.0]);
        assert!((vol - flat).abs() / flat < 0.02);
    }

    #[test]
    fn rejects_developability_and_argument_errors() {
        let mut mesh = EditMesh::new();

        // bend-no-material
        let mut no_mat = l_bracket(90.0, 0.44, 0.03);
        no_mat.bends[0].line = [[0.2, 0.0], [0.2, W]];
        let e = append_sheet(&mut mesh, &no_mat, Attribution::default(), TOL).unwrap_err();
        assert_eq!(e.code, "model-precondition");
        assert!(e.detail_json.contains("\"cause\":\"bend-no-material\""));

        // bend-line-short
        let mut short_line = l_bracket(90.0, 0.44, 0.03);
        short_line.bends[0].line = [[0.0, 0.01], [0.0, 0.03]];
        let e = append_sheet(&mut mesh, &short_line, Attribution::default(), TOL).unwrap_err();
        assert_eq!(e.code, "model-precondition");
        assert!(e.detail_json.contains("\"cause\":\"bend-line-short\""));

        // bend-edge-oblique
        let oblique = SheetSpec {
            thickness: T,
            k_factor: None,
            shapes: vec![SheetShapeInput {
                outer: vec![[-0.03, 0.0], [0.03, 0.0], [0.03, W], [-0.03, 0.02]],
                holes: Vec::new(),
            }],
            bends: vec![SheetBendInput {
                line: [[0.0, -1.0], [0.0, 1.0]],
                angle: 90.0,
                radius: R,
            }],
        };
        let e = append_sheet(&mut mesh, &oblique, Attribution::default(), TOL).unwrap_err();
        assert_eq!(e.code, "model-precondition");
        assert!(e.detail_json.contains("\"cause\":\"bend-edge-oblique\""));

        // bend-zones-overlap
        let mut overlap = l_bracket(90.0, 0.44, 0.03);
        overlap.bends.push(SheetBendInput {
            line: [[0.001, 0.0], [0.001, W]],
            angle: 90.0,
            radius: R,
        });
        let e = append_sheet(&mut mesh, &overlap, Attribution::default(), TOL).unwrap_err();
        assert_eq!(e.code, "model-precondition");
        assert!(e.detail_json.contains("\"cause\":\"bend-zones-overlap\""));

        // invalid thickness
        let mut bad_t = l_bracket(90.0, 0.44, 0.03);
        bad_t.thickness = 0.0;
        assert_eq!(
            append_sheet(&mut mesh, &bad_t, Attribution::default(), TOL)
                .unwrap_err()
                .code,
            "model-invalid-argument"
        );

        // invalid kFactor
        let mut bad_k = l_bracket(90.0, 1.5, 0.03);
        bad_k.k_factor = Some(1.5);
        assert_eq!(
            append_sheet(&mut mesh, &bad_k, Attribution::default(), TOL)
                .unwrap_err()
                .code,
            "model-invalid-argument"
        );

        // invalid angle 0 and 180
        for &ang in &[0.0, 180.0] {
            let mut bad_a = l_bracket(90.0, 0.44, 0.03);
            bad_a.bends[0].angle = ang;
            assert_eq!(
                append_sheet(&mut mesh, &bad_a, Attribution::default(), TOL)
                    .unwrap_err()
                    .code,
                "model-invalid-argument"
            );
        }

        // invalid radius
        let mut bad_r = l_bracket(90.0, 0.44, 0.03);
        bad_r.bends[0].radius = 0.0;
        assert_eq!(
            append_sheet(&mut mesh, &bad_r, Attribution::default(), TOL)
                .unwrap_err()
                .code,
            "model-invalid-argument"
        );

        // two shapes
        let mut two_shapes = l_bracket(90.0, 0.44, 0.03);
        two_shapes.shapes.push(SheetShapeInput {
            outer: rect(2.0, 2.0, 3.0, 3.0),
            holes: Vec::new(),
        });
        assert_eq!(
            append_sheet(&mut mesh, &two_shapes, Attribution::default(), TOL)
                .unwrap_err()
                .code,
            "model-invalid-argument"
        );
        assert_eq!(mesh.face_count(), 0);
    }

    #[test]
    fn places_far_flange_perpendicular_and_folds_deterministically() {
        let mut m1 = EditMesh::new();
        append_sheet(
            &mut m1,
            &l_bracket(90.0, 0.44, 0.03),
            Attribution::default(),
            TOL,
        )
        .unwrap();
        let mut z_min = f64::INFINITY;
        let mut z_max = f64::NEG_INFINITY;
        for f in m1.faces() {
            for v in m1.face_vertices(f) {
                let z = m1.position(v)[2];
                z_min = z_min.min(z);
                z_max = z_max.max(z);
            }
        }
        assert!(z_max > 0.03, "z_max={z_max}");
        assert!(z_min >= -1e-9, "z_min={z_min}");

        let serialize = |angle: f64| -> Vec<Vec<[u64; 3]>> {
            let mut m = EditMesh::new();
            append_sheet(
                &mut m,
                &l_bracket(angle, 0.44, 0.03),
                Attribution::default(),
                TOL,
            )
            .unwrap();
            m.faces()
                .into_iter()
                .map(|f| {
                    m.face_vertices(f)
                        .into_iter()
                        .map(|v| m.position(v).map(f64::to_bits))
                        .collect()
                })
                .collect()
        };
        assert_eq!(serialize(75.0), serialize(75.0));
    }
}
