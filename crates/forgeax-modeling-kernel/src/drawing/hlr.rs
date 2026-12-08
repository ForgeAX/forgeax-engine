//! Exact orthographic hidden-line removal (HLR) for `EditMesh`.
//!
//! Matches `packages/modeling/src/drawing-hlr.ts` contract-for-contract using pure `std`
//! and `crate::dmath` for deterministic cross-realm arithmetic.

use std::f64::consts::PI;

use crate::dmath::{cos, hypot2};
use crate::drawing::{chain_segments, DrawingError};
use crate::mesh::geom::{dot, face_normal, Vec3};
use crate::mesh::triangulate::triangulate_loop;
use crate::mesh::{EditMesh, EDGE_SHARP, NONE};

/// Work bound of one hidden-line pass: grid cells visited plus edge-triangle tests.
pub const HLR_WORK_LIMIT: usize = 20_000_000;

/// Turning angle (degrees) from which an edge between two faces is a crease.
pub const HLR_CREASE_ANGLE: f64 = 30.0;

/// Maximum total output points across all view lines (`drawing.ts::DRAWING_POINT_LIMIT`).
pub const DRAWING_POINT_LIMIT: usize = 50_000;

/// Maximum points per polyline piece (`contour.ts::CONTOUR_POINT_LIMIT`).
const CONTOUR_POINT_LIMIT: usize = 4096;

const FACING: f64 = 1e-9;
const REL: f64 = 1e-6;
const JOIN: f64 = 1e-6;
const MAX_GRID: usize = 256;

/// Right-handed view frame: `right` and `up` span the drawing plane, `toward` points
/// from the subject to the viewer (`right x up = toward`).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ViewFrame {
    pub right: Vec3,
    pub up: Vec3,
    pub toward: Vec3,
}

impl ViewFrame {
    pub const FRONT: Self = Self {
        right: [1.0, 0.0, 0.0],
        up: [0.0, 1.0, 0.0],
        toward: [0.0, 0.0, 1.0],
    };
    pub const BACK: Self = Self {
        right: [-1.0, 0.0, 0.0],
        up: [0.0, 1.0, 0.0],
        toward: [0.0, 0.0, -1.0],
    };
    pub const RIGHT: Self = Self {
        right: [0.0, 0.0, -1.0],
        up: [0.0, 1.0, 0.0],
        toward: [1.0, 0.0, 0.0],
    };
    pub const LEFT: Self = Self {
        right: [0.0, 0.0, 1.0],
        up: [0.0, 1.0, 0.0],
        toward: [-1.0, 0.0, 0.0],
    };
    pub const TOP: Self = Self {
        right: [1.0, 0.0, 0.0],
        up: [0.0, 0.0, -1.0],
        toward: [0.0, 1.0, 0.0],
    };
    pub const BOTTOM: Self = Self {
        right: [1.0, 0.0, 0.0],
        up: [0.0, 0.0, 1.0],
        toward: [0.0, -1.0, 0.0],
    };

    #[inline]
    pub fn is_finite(&self) -> bool {
        self.right.iter().all(|x| x.is_finite())
            && self.up.iter().all(|x| x.is_finite())
            && self.toward.iter().all(|x| x.is_finite())
    }

    #[inline]
    pub fn to_view(&self, p: Vec3) -> Vec3 {
        [dot(p, self.right), dot(p, self.up), dot(p, self.toward)]
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum EdgeKind {
    Contour = 0,
    Crease = 1,
    Boundary = 2,
}

impl EdgeKind {
    pub const ALL: [Self; 3] = [Self::Contour, Self::Crease, Self::Boundary];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Contour => "contour",
            Self::Crease => "crease",
            Self::Boundary => "boundary",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum HlrRole {
    Visible = 0,
    Hidden = 1,
}

impl HlrRole {
    pub const ALL: [Self; 2] = [Self::Visible, Self::Hidden];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Visible => "visible",
            Self::Hidden => "hidden",
        }
    }
}

/// Options for [`mesh_view_lines`].
#[derive(Debug, Clone)]
pub struct ViewLinesOptions {
    pub id: String,
    pub crease_angle: f64,
    pub sharp: bool,
    pub work_limit: usize,
}

impl ViewLinesOptions {
    pub fn new(id: impl Into<String>) -> Self {
        Self {
            id: id.into(),
            crease_angle: HLR_CREASE_ANGLE,
            sharp: true,
            work_limit: HLR_WORK_LIMIT,
        }
    }
}

/// One classified polyline produced by [`mesh_view_lines`].
#[derive(Debug, Clone, PartialEq)]
pub struct HlrLine {
    pub id: String,
    pub view: String,
    pub kind: EdgeKind,
    pub role: HlrRole,
    pub points: Vec<[f64; 2]>,
    pub closed: bool,
}

struct Tri {
    face: i32,
    a: Vec3,
    b: Vec3,
    c: Vec3,
    sign: f64,
    du: f64,
    dv: f64,
    w0: f64,
}

struct Grid {
    lo: [f64; 2],
    cell: [f64; 2],
    n: usize,
    cells: Vec<Vec<usize>>,
}

fn fan(n: usize) -> Vec<usize> {
    let mut out = Vec::with_capacity(n.saturating_sub(2) * 3);
    let mut i = 1usize;
    while i + 1 < n {
        out.push(0);
        out.push(i);
        out.push(i + 1);
        i += 1;
    }
    out
}

fn triangles(mesh: &EditMesh, frame: &ViewFrame) -> Vec<Tri> {
    let mut out = Vec::new();
    for f in mesh.faces() {
        let verts = mesh.face_vertices(f);
        let loop_pts: Vec<Vec3> = verts.into_iter().map(|v| mesh.position(v)).collect();
        if loop_pts.len() < 3 {
            continue;
        }
        let tri = triangulate_loop(&loop_pts).unwrap_or_else(|| fan(loop_pts.len()));
        let view: Vec<Vec3> = loop_pts.iter().map(|&p| frame.to_view(p)).collect();
        for ch in tri.chunks_exact(3) {
            let a = view[ch[0]];
            let b = view[ch[1]];
            let c = view[ch[2]];
            let area = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
            if area == 0.0 {
                continue;
            }
            let sign = if area > 0.0 { 1.0 } else { -1.0 };
            let ab = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
            let ac = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
            let du = (ab[2] * ac[1] - ac[2] * ab[1]) / -area;
            let dv = (ab[0] * ac[2] - ac[0] * ab[2]) / -area;
            let w0 = a[2] - du * a[0] - dv * a[1];
            out.push(Tri {
                face: f,
                a,
                b,
                c,
                sign,
                du,
                dv,
                w0,
            });
        }
    }
    out
}

#[inline]
fn span(grid: &Grid, axis: usize, lo: f64, hi: f64) -> (usize, usize) {
    let max_idx = (grid.n as isize) - 1;
    let at = |x: f64| -> usize {
        let raw = ((x - grid.lo[axis]) / grid.cell[axis] + 1e-9).floor();
        if !raw.is_finite() {
            return 0;
        }
        (raw as isize).clamp(0, max_idx) as usize
    };
    (at(lo), at(hi))
}

fn build_grid(tris: &[Tri]) -> Grid {
    if tris.is_empty() {
        return Grid {
            lo: [0.0, 0.0],
            cell: [1e-12, 1e-12],
            n: 1,
            cells: vec![Vec::new()],
        };
    }
    let mut u0 = f64::INFINITY;
    let mut v0 = f64::INFINITY;
    let mut u1 = f64::NEG_INFINITY;
    let mut v1 = f64::NEG_INFINITY;
    for t in tris {
        for p in [t.a, t.b, t.c] {
            u0 = u0.min(p[0]);
            u1 = u1.max(p[0]);
            v0 = v0.min(p[1]);
            v1 = v1.max(p[1]);
        }
    }
    let n = ((tris.len() as f64).sqrt().ceil() as usize).clamp(1, MAX_GRID);
    let cell = [
        ((u1 - u0) / (n as f64)).max(1e-12),
        ((v1 - v0) / (n as f64)).max(1e-12),
    ];
    let mut grid = Grid {
        lo: [u0, v0],
        cell,
        n,
        cells: vec![Vec::new(); n * n],
    };
    for (i, t) in tris.iter().enumerate() {
        let (i0, i1) = span(
            &grid,
            0,
            t.a[0].min(t.b[0]).min(t.c[0]),
            t.a[0].max(t.b[0]).max(t.c[0]),
        );
        let (j0, j1) = span(
            &grid,
            1,
            t.a[1].min(t.b[1]).min(t.c[1]),
            t.a[1].max(t.b[1]).max(t.c[1]),
        );
        for j in j0..=j1 {
            for k in i0..=i1 {
                grid.cells[j * n + k].push(i);
            }
        }
    }
    grid
}

/// Interval of `t` in `[0, 1]` where edge `p -> q` is behind `t` in view depth, or `None`.
#[inline]
fn hidden_by(p: Vec3, q: Vec3, t: &Tri, eps2: f64, eps_w: f64) -> Option<[f64; 2]> {
    let mut lo = 0.0f64;
    let mut hi = 1.0f64;
    for [x, y] in [[t.a, t.b], [t.b, t.c], [t.c, t.a]] {
        let ex = y[0] - x[0];
        let ey = y[1] - x[1];
        let len = hypot2(ex, ey);
        let f0 = (t.sign * (ex * (p[1] - x[1]) - ey * (p[0] - x[0]))) / len + eps2;
        let f1 = (t.sign * (ex * (q[1] - x[1]) - ey * (q[0] - x[0]))) / len + eps2;
        if f0 < 0.0 && f1 < 0.0 {
            return None;
        }
        if f0 >= 0.0 && f1 >= 0.0 {
            continue;
        }
        let at = f0 / (f0 - f1);
        if f0 < 0.0 {
            lo = lo.max(at);
        } else {
            hi = hi.min(at);
        }
        if lo >= hi {
            return None;
        }
    }
    let g0 = t.w0 + t.du * p[0] + t.dv * p[1] - p[2] - eps_w;
    let g1 = t.w0 + t.du * q[0] + t.dv * q[1] - q[2] - eps_w;
    if g0 <= 0.0 && g1 <= 0.0 {
        return None;
    }
    if g0 < 0.0 || g1 < 0.0 {
        let at = g0 / (g0 - g1);
        if g0 < 0.0 {
            lo = lo.max(at);
        } else {
            hi = hi.min(at);
        }
    }
    if lo < hi {
        Some([lo, hi])
    } else {
        None
    }
}

fn classify(
    mesh: &EditMesh,
    e: i32,
    frame: &ViewFrame,
    cos_crease: f64,
    sharp: bool,
    facing: &mut [Option<f64>],
    normals: &mut [Option<Vec3>],
) -> Option<EdgeKind> {
    let fa = mesh.h_face[(e * 2) as usize];
    let fb = mesh.h_face[(e * 2 + 1) as usize];
    if fa == NONE || fb == NONE {
        return Some(EdgeKind::Boundary);
    }
    let get_normal = |f: i32, normals: &mut [Option<Vec3>]| -> Vec3 {
        let fu = f as usize;
        if let Some(n) = normals[fu] {
            n
        } else {
            let n = face_normal(mesh, f);
            normals[fu] = Some(n);
            n
        }
    };
    let na = get_normal(fa, normals);
    let nb = get_normal(fb, normals);
    let get_side = |f: i32, n: Vec3, facing: &mut [Option<f64>]| -> bool {
        let fu = f as usize;
        let d = if let Some(d) = facing[fu] {
            d
        } else {
            let d = dot(n, frame.toward);
            facing[fu] = Some(d);
            d
        };
        d > FACING
    };
    if get_side(fa, na, facing) != get_side(fb, nb, facing) {
        return Some(EdgeKind::Contour);
    }
    if sharp && (mesh.e_flags[e as usize] & EDGE_SHARP) != 0 {
        return Some(EdgeKind::Crease);
    }
    if dot(na, nb) <= cos_crease {
        Some(EdgeKind::Crease)
    } else {
        None
    }
}

#[inline]
fn signed_area(ring: &[[f64; 2]]) -> f64 {
    let n = ring.len();
    let mut sum = 0.0f64;
    for i in 0..n {
        let a = ring[i];
        let b = ring[(i + 1) % n];
        sum += a[0] * b[1] - b[0] * a[1];
    }
    sum * 0.5
}

/// Exact port of `drawing-explode.ts::pieces`.
fn pieces(line: &[[f64; 2]]) -> Vec<(Vec<[f64; 2]>, bool)> {
    if line.is_empty() {
        return Vec::new();
    }
    let first = line[0];
    let last = line[line.len() - 1];
    let is_loop = line.len() > 3 && hypot2(first[0] - last[0], first[1] - last[1]) < JOIN;
    if is_loop && line.len() - 1 <= CONTOUR_POINT_LIMIT {
        let pts = line[..line.len() - 1].to_vec();
        let closed = signed_area(&pts).abs() > 1e-12;
        return vec![(pts, closed)];
    }
    let mut out = Vec::new();
    let mut at = 0usize;
    while at < line.len().saturating_sub(1) {
        let end = (at + CONTOUR_POINT_LIMIT).min(line.len());
        out.push((line[at..end].to_vec(), false));
        at += CONTOUR_POINT_LIMIT - 1;
    }
    out
}

fn budget_error(limit: usize, edges: usize, triangles: usize) -> DrawingError {
    DrawingError::work_budget(
        format!("hidden-line removal stays within {limit} grid cells and edge-triangle tests"),
        format!("{{\"limit\":{limit},\"edges\":{edges},\"triangles\":{triangles}}}"),
    )
}

/// The parts of a hidden segment not lying on any visible segment (same line, within `tol`).
///
/// Exact port of `drawing-hlr.ts::withoutCovered`.
pub fn without_covered(s: [f64; 4], visible: &[[f64; 4]], tol: f64) -> Vec<[f64; 4]> {
    let ax = s[0];
    let ay = s[1];
    let dx = s[2] - ax;
    let dy = s[3] - ay;
    let len = hypot2(dx, dy);
    if !(len > 0.0) {
        return Vec::new();
    }
    let len2 = len * len;
    let mut cuts: Vec<[f64; 2]> = Vec::new();
    for &v in visible {
        let cx = v[0];
        let cy = v[1];
        let ex = v[2];
        let ey = v[3];
        let sc = (dx * (cy - ay) - dy * (cx - ax)) / len;
        let sd = (dx * (ey - ay) - dy * (ex - ax)) / len;
        if sc.abs() > tol || sd.abs() > tol {
            continue;
        }
        let tc = ((cx - ax) * dx + (cy - ay) * dy) / len2;
        let td = ((ex - ax) * dx + (ey - ay) * dy) / len2;
        let lo = tc.min(td).max(0.0);
        let hi = tc.max(td).min(1.0);
        if hi > lo {
            cuts.push([lo, hi]);
        }
    }
    cuts.sort_by(|x, y| x[0].total_cmp(&y[0]).then_with(|| x[1].total_cmp(&y[1])));
    let mut out = Vec::new();
    let mut at = 0.0f64;
    let mut keep = |from: f64, to: f64| {
        if (to - from) * len > tol {
            out.push([
                ax + dx * from,
                ay + dy * from,
                ax + dx * to,
                ay + dy * to,
            ]);
        }
    };
    for [lo, hi] in cuts {
        if lo > at {
            keep(at, lo);
        }
        at = at.max(hi);
    }
    keep(at, 1.0);
    out
}

/// Contour, crease, and boundary edges of `mesh` in an orthographic view frame, split
/// exactly into visible and hidden polylines in view coordinates.
///
/// Exact port of `packages/modeling/src/drawing-hlr.ts::meshViewLines`.
pub fn mesh_view_lines(
    mesh: &EditMesh,
    frame: &ViewFrame,
    options: &ViewLinesOptions,
) -> Result<Vec<HlrLine>, DrawingError> {
    if options.id.is_empty() {
        return Err(DrawingError::invalid_argument(
            "options.id is the non-empty id of the view",
            "{\"id\":\"\"}".to_string(),
        ));
    }
    if !(options.crease_angle.is_finite()
        && options.crease_angle >= 0.0
        && options.crease_angle <= 180.0)
    {
        return Err(DrawingError::invalid_argument(
            "creaseAngle is a finite angle in [0, 180] degrees",
            format!(
                "{{\"creaseAngle\":{}}}",
                if options.crease_angle.is_finite() {
                    options.crease_angle.to_string()
                } else {
                    "null".to_string()
                }
            ),
        ));
    }
    if options.work_limit == 0 {
        return Err(DrawingError::invalid_argument(
            "workLimit is a positive integer",
            "{\"workLimit\":0}".to_string(),
        ));
    }
    if !frame.is_finite() {
        return Err(DrawingError::invalid_argument(
            "view is an ortho view name or a frame of three finite vectors",
            "{}".to_string(),
        ));
    }

    let limit = options.work_limit;
    let cos_crease = cos((options.crease_angle * PI) / 180.0);
    let tris = triangles(mesh, frame);
    let grid = build_grid(&tris);
    let mut extent = 0.0f64;
    for t in &tris {
        for p in [t.a, t.b, t.c] {
            extent = extent.max(p[0].abs()).max(p[1].abs()).max(p[2].abs());
        }
    }
    let eps2 = REL * extent * 1e-3;
    let eps_w = REL * extent;
    let min_len = JOIN.max(REL * extent);

    let face_hw = mesh.face_high_water.max(0) as usize;
    let mut facing: Vec<Option<f64>> = vec![None; face_hw];
    let mut normals: Vec<Option<Vec3>> = vec![None; face_hw];
    let mut stamp: Vec<i32> = vec![0; tris.len()];
    let mut work: usize = 0;

    // Indexed by EdgeKind as usize: [Contour, Crease, Boundary]
    let mut visible_runs: [Vec<[f64; 4]>; 3] = [Vec::new(), Vec::new(), Vec::new()];
    let mut hidden_runs: [Vec<[f64; 4]>; 3] = [Vec::new(), Vec::new(), Vec::new()];

    let edges = mesh.edges();
    let edge_count = edges.len();
    let mut n: i32 = 0;
    let mut covered: Vec<[f64; 2]> = Vec::new();

    for e in edges {
        let Some(kind) = classify(
            mesh,
            e,
            frame,
            cos_crease,
            options.sharp,
            &mut facing,
            &mut normals,
        ) else {
            continue;
        };
        let [v0, v1] = mesh.edge_vertices(e);
        let p = frame.to_view(mesh.position(v0));
        let q = frame.to_view(mesh.position(v1));
        let length = hypot2(q[0] - p[0], q[1] - p[1]);
        if length <= min_len {
            continue;
        }
        let own0 = mesh.h_face[(e * 2) as usize];
        let own1 = mesh.h_face[(e * 2 + 1) as usize];
        n += 1;
        covered.clear();

        if !tris.is_empty() {
            let (i0, i1) = span(&grid, 0, p[0].min(q[0]), p[0].max(q[0]));
            let (j0, j1) = span(&grid, 1, p[1].min(q[1]), p[1].max(q[1]));
            for j in j0..=j1 {
                for i in i0..=i1 {
                    work += 1;
                    for &k in &grid.cells[j * grid.n + i] {
                        if stamp[k] == n {
                            continue;
                        }
                        stamp[k] = n;
                        let t = &tris[k];
                        if t.face == own0 || t.face == own1 {
                            continue;
                        }
                        work += 1;
                        if let Some(h) = hidden_by(p, q, t, eps2, eps_w) {
                            if (h[1] - h[0]) * length > min_len {
                                covered.push(h);
                            }
                        }
                    }
                    if work > limit {
                        return Err(budget_error(limit, edge_count, tris.len()));
                    }
                }
            }
        }

        covered.sort_by(|a, b| a[0].total_cmp(&b[0]).then_with(|| a[1].total_cmp(&b[1])));
        let kind_idx = kind as usize;
        let put = |from: f64,
                   to: f64,
                   hidden: bool,
                   vis_runs: &mut [Vec<[f64; 4]>; 3],
                   hid_runs: &mut [Vec<[f64; 4]>; 3]| {
            if (to - from) * length <= min_len {
                return;
            }
            let seg = [
                p[0] + (q[0] - p[0]) * from,
                p[1] + (q[1] - p[1]) * from,
                p[0] + (q[0] - p[0]) * to,
                p[1] + (q[1] - p[1]) * to,
            ];
            if hidden {
                hid_runs[kind_idx].push(seg);
            } else {
                vis_runs[kind_idx].push(seg);
            }
        };

        let mut at = 0.0f64;
        let mut from = -1.0f64;
        let mut to = -1.0f64;
        for &[lo, hi] in &covered {
            if from < 0.0 {
                from = lo;
                to = hi;
            } else if lo <= to + min_len / length {
                to = to.max(hi);
            } else {
                put(at, from, false, &mut visible_runs, &mut hidden_runs);
                put(from, to, true, &mut visible_runs, &mut hidden_runs);
                at = to;
                from = lo;
                to = hi;
            }
        }
        if from < 0.0 {
            put(0.0, 1.0, false, &mut visible_runs, &mut hidden_runs);
        } else {
            put(at, from, false, &mut visible_runs, &mut hidden_runs);
            put(from, to, true, &mut visible_runs, &mut hidden_runs);
            put(to, 1.0, false, &mut visible_runs, &mut hidden_runs);
        }
    }

    let mut cover: Vec<[f64; 4]> = Vec::with_capacity(
        visible_runs[0].len() + visible_runs[1].len() + visible_runs[2].len(),
    );
    for vis in &visible_runs {
        cover.extend_from_slice(vis);
    }

    let mut out = Vec::new();
    let mut total_points = 0usize;

    for kind in EdgeKind::ALL {
        let kind_idx = kind as usize;
        for role in HlrRole::ALL {
            let segments: Vec<[f64; 4]> = match role {
                HlrRole::Visible => visible_runs[kind_idx].clone(),
                HlrRole::Hidden => {
                    let mut segs = Vec::new();
                    for &s in &hidden_runs[kind_idx] {
                        work += cover.len();
                        if work > limit {
                            return Err(budget_error(limit, edge_count, tris.len()));
                        }
                        for piece in without_covered(s, &cover, min_len) {
                            segs.push(piece);
                            cover.push(piece);
                        }
                    }
                    segs
                }
            };
            let mut k = 0usize;
            for line in chain_segments(&segments, JOIN) {
                for (pts, closed) in pieces(&line) {
                    total_points += pts.len();
                    if total_points > DRAWING_POINT_LIMIT {
                        return Err(DrawingError::work_budget(
                            "the view lines stay within the drawing point limit",
                            format!("{{\"limit\":{DRAWING_POINT_LIMIT}}}"),
                        ));
                    }
                    out.push(HlrLine {
                        id: format!("{}/{}-{}-{}", options.id, kind.as_str(), role.as_str(), k),
                        view: options.id.clone(),
                        kind,
                        role,
                        points: pts,
                        closed,
                    });
                    k += 1;
                }
            }
        }
    }

    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::drawing::DrawingErrorCode;
    use crate::ops::primitives::{append_box, Attribution};

    fn total_length(lines: &[HlrLine], role: HlrRole) -> f64 {
        let mut sum = 0.0;
        for l in lines {
            if l.role != role {
                continue;
            }
            for w in l.points.windows(2) {
                sum += hypot2(w[1][0] - w[0][0], w[1][1] - w[0][1]);
            }
            if l.closed && l.points.len() >= 2 {
                let a = l.points[l.points.len() - 1];
                let b = l.points[0];
                sum += hypot2(a[0] - b[0], a[1] - b[1]);
            }
        }
        sum
    }

    #[test]
    fn cube_face_on_has_only_visible_square_outline() {
        let mut m = EditMesh::new();
        append_box(
            &mut m,
            [1.0, 1.0, 1.0],
            [1, 1, 1],
            [0.0, 0.0, 0.0],
            Attribution::default(),
        )
        .unwrap();
        let ls = mesh_view_lines(&m, &ViewFrame::FRONT, &ViewLinesOptions::new("f")).unwrap();
        assert!((total_length(&ls, HlrRole::Visible) - 4.0).abs() < 1e-9);
        assert_eq!(ls.iter().filter(|l| l.role == HlrRole::Hidden).count(), 0);
    }

    #[test]
    fn box_behind_larger_box_has_exact_hidden_and_visible_lengths() {
        let mut m = EditMesh::new();
        append_box(
            &mut m,
            [1.0, 1.0, 1.0],
            [1, 1, 1],
            [0.0, 0.0, 0.0],
            Attribution::default(),
        )
        .unwrap();
        append_box(
            &mut m,
            [0.4, 0.4, 0.4],
            [1, 1, 1],
            [0.4, 0.0, -1.0],
            Attribution::default(),
        )
        .unwrap();
        let ls = mesh_view_lines(&m, &ViewFrame::FRONT, &ViewLinesOptions::new("f")).unwrap();
        let hidden = total_length(&ls, HlrRole::Hidden);
        let visible = total_length(&ls, HlrRole::Visible);
        assert!((hidden - 1.0).abs() < 1e-6, "expected hidden 1.0, got {hidden}");
        assert!((visible - 4.6).abs() < 1e-6, "expected visible 4.6, got {visible}");
    }

    #[test]
    fn work_limit_and_invalid_options_return_structured_errors() {
        let mut m = EditMesh::new();
        append_box(
            &mut m,
            [1.0, 1.0, 1.0],
            [1, 1, 1],
            [0.0, 0.0, 0.0],
            Attribution::default(),
        )
        .unwrap();
        let mut opts = ViewLinesOptions::new("f");
        opts.work_limit = 1;
        let err = mesh_view_lines(&m, &ViewFrame::FRONT, &opts).unwrap_err();
        assert_eq!(err.code, DrawingErrorCode::WorkBudget);

        let bad_id = ViewLinesOptions::new("");
        let err2 = mesh_view_lines(&m, &ViewFrame::FRONT, &bad_id).unwrap_err();
        assert_eq!(err2.code, DrawingErrorCode::InvalidArgument);
    }

    #[test]
    fn without_covered_subtracts_collinear_visible_overlaps() {
        let s = [0.0, 0.0, 10.0, 0.0];
        let visible = [
            [2.0, 0.0, 4.0, 0.0],
            [6.0, 0.0, 8.0, 0.0],
            [0.0, 1.0, 10.0, 1.0], // parallel but off-line
        ];
        let rem = without_covered(s, &visible, 1e-6);
        assert_eq!(rem.len(), 3);
        assert!((rem[0][0] - 0.0).abs() < 1e-9 && (rem[0][2] - 2.0).abs() < 1e-9);
        assert!((rem[1][0] - 4.0).abs() < 1e-9 && (rem[1][2] - 6.0).abs() < 1e-9);
        assert!((rem[2][0] - 8.0).abs() < 1e-9 && (rem[2][2] - 10.0).abs() < 1e-9);
    }
}
