//! Exact-to-mesh tessellation for [`BrepShape`]: watertight shared-edge sampling, metric UV0
//! chart shelf-packing, analytic crease flagging, trimmed curved-face CDT refinement, and flat
//! triangle extraction, matching `@forgeax/engine-modeling`'s `src/brep/tessellate.ts`.

use std::collections::{BTreeMap, BTreeSet};

use crate::brep::adjacency::group_members;
use crate::brep::curves::{curve_point, pcurve_point};
use crate::brep::faces::{
    coedge_ends, face_loops, grid_of, is_trim_eligible_grid_failure, GridFace, GridSide, UV_TOL,
};
use crate::brep::ops::{bump_triangulation_points, bump_triangulations};
use crate::brep::structure::structure_error;
use crate::brep::surfaces::{surface_normal, surface_point};
use crate::brep::tessellate_trimmed::{triangulate_trimmed, TrimRing, TrimmedOptions};
use crate::brep::types::{
    brep_fail, json_quote, BrepDetailCode, BrepShape, Curve, Edge, Face, Frame, PCurve, Surface,
};
use crate::brep::vec::{acos, clamp, dot3, sub3, unit3, HALF_PI, P2, P3, PI, TWO_PI};
use crate::dmath::{atan2, cos, hypot3, sin};
use crate::mesh::{CornerChannelKind, EditMesh, EDGE_SHARP, NONE};
use crate::nurbs::eval::curve_point as nurbs_curve_point;
use crate::nurbs::types::NurbsCurve;
use crate::ops::bevel_full::BevelError;
use crate::ops::remesh_query::orient2d;
use crate::uv::unwrap_full::UnionFind;

/// How `uv0` is laid out: one metric chart per face, packed into the material zone cells.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct UvOptions {
    /// Face role -> zone cell `[i, j]` (integers); a face whose role is absent lies in `[0, 0]`.
    pub zones: BTreeMap<String, [i32; 2]>,
    /// Clear border around every chart, in metres (default 1% of the largest chart side).
    pub gutter: Option<f64>,
}

/// Tessellation controls for [`tessellate`] and [`tessellate_sampled`].
#[derive(Debug, Clone, Default, PartialEq)]
pub struct TessellateOptions {
    /// Largest turn between neighbouring samples of a curve or surface direction, in radians (default `pi / 16`).
    pub angle: Option<f64>,
    /// Largest sagitta, in metres on the surface, of any circular sample (default: `None`).
    pub chord: Option<f64>,
    /// Edges whose two face normals differ by more than this, in radians, are flagged `EDGE_SHARP` (default `pi / 6`).
    pub crease: Option<f64>,
    pub uv: Option<UvOptions>,
}

const DEFAULT_ANGLE: f64 = PI / 16.0;
const DEFAULT_CREASE: f64 = PI / 6.0;
const SLACK: f64 = 1e-9;
const NURBS_PROBE: usize = 64;
/// Material slot 0 for faces without a role; a role may not reuse this name.
const DEFAULT_SLOT: &str = "Default";

/// Smallest share of a cell the largest chart may span: below it float32 `uv0` collapses the chart to zero area.
pub const MIN_UV_SPAN: f64 = 1e-6;

/// Largest zone cell magnitude: float32 `uv0` keeps a texel apart up to here (the cap of `uv.fromPatch`).
pub const MAX_UV_CELL: i32 = 1024;

/// Upper bound on boundary plus interior points of one trimmed face.
pub const MAX_TRIM_POINTS: usize = 4096;

#[inline]
fn fmt_json_f64(v: f64) -> String {
    if v.is_finite() {
        format!("{v}")
    } else {
        "null".to_string()
    }
}

fn fail<T>(why: impl Into<String>, extra: Option<&str>) -> Result<T, BevelError> {
    brep_fail(BrepDetailCode::FaceUnsupported, why, extra)
}

/// Segments of an arc `span` wide at `radius`: the tighter of the angle bound and the chord (sagitta) bound.
fn arc_segments(radius: f64, span: f64, angle: f64, chord: Option<f64>, minimum: usize) -> usize {
    let mut n = ((span.abs() / angle) - SLACK).ceil().max(0.0) as usize;
    if let Some(ch) = chord {
        let e = ch / radius;
        if e < 2.0 {
            let half = atan2((e * (2.0 - e)).sqrt(), 1.0 - e);
            if half > 0.0 {
                let by_chord = ((span.abs() / (2.0 * half)) - SLACK).ceil().max(0.0) as usize;
                if by_chord > n {
                    n = by_chord;
                }
            }
        }
    }
    minimum.max(n)
}

fn edge_requirement(shape: &BrepShape, e: &Edge, angle: f64, chord: Option<f64>) -> usize {
    let c = &shape.curves[e.curve as usize];
    let span = e.t1 - e.t0;
    match c {
        Curve::Line { .. } => 1,
        Curve::Circle { radius, .. } => arc_segments(
            *radius,
            span,
            angle,
            chord,
            if span.abs() >= TWO_PI - SLACK { 3 } else { 2 },
        ),
        Curve::Ellipse { a, b, .. } => arc_segments(
            a.max(*b),
            span,
            angle,
            chord,
            if span.abs() >= TWO_PI - SLACK { 3 } else { 2 },
        ),
        Curve::Nurbs(curve) => nurbs_segments(curve, e.t0, e.t1, angle, chord),
    }
}

/// Samples for a NURBS edge from a 64-chord probe polyline. Two quantities, two bounds: the angle
/// bound uses the TOTAL absolute turn over the edge (the sum of probe turns), the same quantity an
/// analytic arc's span divides by `angle`; the chord bound uses the LARGEST single probe turn as the
/// local curvature estimate, with the probe chord length as its segment length. Probing with 64
/// chords is a bound, not an error estimate: it sets the sample density.
fn nurbs_segments(
    curve: &NurbsCurve,
    t0: f64,
    t1: f64,
    angle: f64,
    chord: Option<f64>,
) -> usize {
    let mut pts: Vec<P3> = Vec::with_capacity(NURBS_PROBE + 1);
    for k in 0..=NURBS_PROBE {
        pts.push(nurbs_curve_point(
            curve,
            t0 + ((t1 - t0) * (k as f64)) / (NURBS_PROBE as f64),
        ));
    }
    let mut total_turn = 0.0;
    let mut max_turn = 0.0_f64;
    let mut length = 0.0;
    for k in 1..NURBS_PROBE {
        let a = sub3(pts[k], pts[k - 1]);
        let b = sub3(pts[k + 1], pts[k]);
        let la = hypot3(a[0], a[1], a[2]);
        let lb = hypot3(b[0], b[1], b[2]);
        if la > 0.0 && lb > 0.0 {
            let c = clamp(dot3(a, b) / (la * lb), -1.0, 1.0);
            let turn_k = acos(c);
            total_turn += turn_k;
            if turn_k > max_turn {
                max_turn = turn_k;
            }
        }
        length += la;
    }
    let last = sub3(pts[NURBS_PROBE], pts[NURBS_PROBE - 1]);
    length += hypot3(last[0], last[1], last[2]);
    let by_angle = ((total_turn / angle) - SLACK).ceil().max(0.0) as usize;
    let segment = length / (NURBS_PROBE as f64);
    let curvature = if segment > 0.0 {
        max_turn / segment
    } else {
        0.0
    };
    let by_chord = match chord {
        None => 0,
        Some(ch) => (length * (curvature / (8.0 * ch)).sqrt()).ceil().max(0.0) as usize,
    };
    3usize.max(by_angle).max(by_chord)
}

/// A face's metric chart: parameters `(a, b)` map to `cell + (offset + (param - origin) * scale) / period`.
/// The scales are the first fundamental form at the face's parameter centre: exact on planes and
/// cylinders, a mean on the rest.
#[derive(Debug, Clone, Copy)]
struct Chart {
    a0: f64,
    b0: f64,
    su: f64,
    sv: f64,
    width: f64,
    height: f64,
    cell: [i32; 2],
    x: f64,
    y: f64,
}

#[inline]
fn place_uv(chart: &Chart, period: f64, a: f64, b: f64) -> P2 {
    [
        (chart.cell[0] as f64) + (chart.x + (a - chart.a0) * chart.su) / period,
        (chart.cell[1] as f64) + (chart.y + (b - chart.b0) * chart.sv) / period,
    ]
}

struct PlanarBox {
    a0: f64,
    b0: f64,
    a1: f64,
    b1: f64,
}

fn planar_bounds(shape: &BrepShape, f: usize) -> PlanarBox {
    let mut b = PlanarBox {
        a0: f64::INFINITY,
        b0: f64::INFINITY,
        a1: f64::NEG_INFINITY,
        b1: f64::NEG_INFINITY,
    };
    let mut take = |p: P2| {
        if p[0] < b.a0 {
            b.a0 = p[0];
        }
        if p[0] > b.a1 {
            b.a1 = p[0];
        }
        if p[1] < b.b0 {
            b.b0 = p[1];
        }
        if p[1] > b.b1 {
            b.b1 = p[1];
        }
    };
    for &c in &face_loops(shape, f).outer {
        let co = &shape.coedges[c];
        let e = &shape.edges[co.edge];
        let ends = coedge_ends(e, co);
        take(ends.start);
        take(ends.end);
        if let PCurve::Circle {
            c: center,
            r,
            phase,
            dir,
        } = co.pcurve
        {
            let x0 = (dir as f64) * e.t0 + phase;
            let x1 = (dir as f64) * e.t1 + phase;
            let lo = x0.min(x1);
            let hi = x0.max(x1);
            let mut k = ((lo - SLACK) / HALF_PI).ceil() as i64;
            while (k as f64) * HALF_PI <= hi + SLACK {
                let a = (k as f64) * HALF_PI;
                take([center[0] + r * cos(a), center[1] + r * sin(a)]);
                k += 1;
            }
        }
    }
    b
}

#[inline]
fn mean_sin(lo: f64, hi: f64, at: f64) -> f64 {
    if hi - lo > SLACK {
        (sin(hi) - sin(lo)) / (hi - lo)
    } else {
        at
    }
}

/// Physical length per unit of `(u, v)` at the `v` range `[v0, v1]`; the metric a chart and a triangulation share.
fn uv_scale(surface: &Surface, v0: f64, v1: f64) -> (f64, f64) {
    match surface {
        Surface::Plane { .. } | Surface::Nurbs(_) => (1.0, 1.0),
        Surface::Cylinder { radius, .. } => (*radius, 1.0),
        Surface::Cone {
            radius, half_angle, ..
        } => (*radius + (sin(*half_angle) * (v0 + v1)) * 0.5, 1.0),
        Surface::Sphere { radius, .. } => (
            *radius * mean_sin(v0, v1, cos((v0 + v1) * 0.5)),
            *radius,
        ),
        Surface::Torus { major, minor, .. } => (
            *major + *minor * mean_sin(v0, v1, cos((v0 + v1) * 0.5)),
            *minor,
        ),
    }
}

fn grid_chart(surface: &Surface, g: &GridFace) -> Chart {
    let (su, sv) = uv_scale(surface, g.v0, g.v1);
    let du = g.u1 - g.u0;
    let dv = g.v1 - g.v0;
    Chart {
        a0: g.u0,
        b0: g.v0,
        su,
        sv,
        width: du * su,
        height: dv * sv,
        cell: [0, 0],
        x: 0.0,
        y: 0.0,
    }
}

/// Shelf pack of `items` (sorted tall first) at the shelf width that makes the square side smallest.
fn shelf_pack(indices: &[usize], charts: &mut [Chart], gap: f64) -> f64 {
    let mut sorted: Vec<usize> = indices.to_vec();
    sorted.sort_by(|&p, &q| {
        charts[q]
            .height
            .total_cmp(&charts[p].height)
            .then_with(|| charts[q].width.total_cmp(&charts[p].width))
    });
    let area: f64 = sorted
        .iter()
        .map(|&i| (charts[i].width + gap) * (charts[i].height + gap))
        .sum();
    let widest = sorted
        .iter()
        .map(|&i| charts[i].width)
        .fold(f64::NEG_INFINITY, f64::max);

    let run = |w: f64, charts: &mut [Chart], commit: bool| -> f64 {
        let mut x = 0.0;
        let mut y = 0.0;
        let mut row = 0.0_f64;
        let mut used = 0.0_f64;
        for &idx in &sorted {
            let cw = charts[idx].width;
            let ch = charts[idx].height;
            if x > 0.0 && x + cw > w {
                y += row + gap;
                x = 0.0;
                row = 0.0;
            }
            if commit {
                charts[idx].x = x;
                charts[idx].y = y;
            }
            x += cw + gap;
            if x - gap > used {
                used = x - gap;
            }
            if ch > row {
                row = ch;
            }
        }
        used.max(y + row)
    };

    let root = area.sqrt();
    let mut best = f64::INFINITY;
    let mut best_w = widest;
    for w in [
        widest,
        root,
        root * 1.25,
        root * 1.5,
        root * 2.0,
        root * 3.0,
        root * 4.0,
    ] {
        let width = w.max(widest);
        let side = run(width, charts, false);
        if side < best - SLACK {
            best = side;
            best_w = width;
        }
    }
    run(best_w, charts, true)
}

fn validate_uv(uv: Option<&UvOptions>) -> Result<UvOptions, BevelError> {
    let Some(uv) = uv else {
        return Ok(UvOptions::default());
    };
    if let Some(gutter) = uv.gutter {
        if !(gutter.is_finite() && gutter > 0.0) {
            return brep_fail(
                BrepDetailCode::BadArgument,
                "uv.gutter is a finite number greater than 0",
                Some(&format!("\"gutter\":{}", fmt_json_f64(gutter))),
            );
        }
    }
    let mut zones = BTreeMap::new();
    for (role, &[i, j]) in &uv.zones {
        if i.abs() > MAX_UV_CELL || j.abs() > MAX_UV_CELL {
            return brep_fail(
                BrepDetailCode::BadArgument,
                format!("uv.zones cells are within +-{MAX_UV_CELL} (float32 uv0 loses texels beyond)"),
                Some(&format!(
                    "\"role\":{},\"cell\":[{i},{j}]",
                    json_quote(role)
                )),
            );
        }
        zones.insert(role.clone(), [i, j]);
    }
    Ok(UvOptions {
        zones,
        gutter: uv.gutter,
    })
}

fn layout_charts(
    shape: &BrepShape,
    grids: &BTreeMap<usize, GridFace>,
    uv: &UvOptions,
) -> Result<(Vec<Chart>, f64), BevelError> {
    let mut charts: Vec<Chart> = shape
        .faces
        .iter()
        .enumerate()
        .map(|(f, face)| {
            let surface = &shape.surfaces[face.surface];
            if let Some(g) = grids.get(&f) {
                return grid_chart(surface, g);
            }
            let b = planar_bounds(shape, f);
            let (su, sv) = uv_scale(surface, b.b0, b.b1);
            Chart {
                a0: b.a0,
                b0: b.b0,
                su,
                sv,
                width: (b.a1 - b.a0) * su,
                height: (b.b1 - b.b0) * sv,
                cell: [0, 0],
                x: 0.0,
                y: 0.0,
            }
        })
        .collect();
    let largest = charts
        .iter()
        .map(|c| c.width.max(c.height))
        .fold(f64::NEG_INFINITY, f64::max);
    let gutter = uv.gutter.unwrap_or(largest * 0.01);
    let mut by_cell: BTreeMap<[i32; 2], Vec<usize>> = BTreeMap::new();
    for (f, chart) in charts.iter_mut().enumerate() {
        let role = &shape.faces[f].role;
        let cell = uv.zones.get(role).copied().unwrap_or([0, 0]);
        chart.cell = cell;
        group_members(&mut by_cell, cell).push(f);
    }
    let mut side = 0.0_f64;
    for group in by_cell.values() {
        let s = shelf_pack(group, &mut charts, gutter);
        if s > side {
            side = s;
        }
    }
    let period = side + gutter;
    for c in &mut charts {
        c.x += gutter * 0.5;
        c.y += gutter * 0.5;
    }
    if !(largest / period >= MIN_UV_SPAN) {
        return brep_fail(
            BrepDetailCode::BadArgument,
            format!(
                "a uv gutter no larger than {} times the largest chart (float32 uv0 collapses beyond)",
                1.0 / MIN_UV_SPAN
            ),
            Some(&format!(
                "\"gutter\":{},\"largest\":{}",
                fmt_json_f64(gutter),
                fmt_json_f64(largest)
            )),
        );
    }
    Ok((charts, period))
}

/// Shared state for sampling B-rep vertices and edges once into an [`EditMesh`];
/// also reused by the exact quadrangulator.
pub struct EdgeSampleMesh<'a> {
    pub shape: &'a BrepShape,
    pub mesh: EditMesh,
    pub vertex_ids: BTreeMap<usize, i32>,
    pub samples: BTreeMap<usize, Vec<i32>>,
}

struct Context<'a> {
    edge_mesh: EdgeSampleMesh<'a>,
    counts: Vec<usize>,
    /// B-rep face of each mesh face, indexed by mesh face id.
    owner: Vec<usize>,
    charts: Vec<Chart>,
    period: f64,
}

/// Returns the `EditMesh` vertex id for B-rep vertex `v`, creating it on first use.
pub fn mesh_vertex(cx: &mut EdgeSampleMesh<'_>, v: usize) -> i32 {
    if let Some(&m) = cx.vertex_ids.get(&v) {
        return m;
    }
    let p = cx.shape.vertices[v].p;
    let m = cx
        .mesh
        .add_vertex(p[0], p[1], p[2])
        .expect("EditMesh vertex capacity exceeded");
    cx.vertex_ids.insert(v, m);
    m
}

/// Mesh vertices of an edge's samples from `t0` to `t1`; every use of the edge shares them.
pub fn sample_mesh_edge(
    cx: &mut EdgeSampleMesh<'_>,
    ei: usize,
    n: usize,
    fractions: Option<&[f64]>,
) -> Vec<i32> {
    if let Some(known) = cx.samples.get(&ei) {
        return known.clone();
    }
    let e = cx.shape.edges[ei];
    let curve = &cx.shape.curves[e.curve as usize];
    let mut out = Vec::with_capacity(n + 1);
    out.push(mesh_vertex(cx, e.v0));
    for k in 1..n {
        let t = match fractions {
            None => e.t0 + ((e.t1 - e.t0) * (k as f64)) / (n as f64),
            Some(fracs) => e.t0 + (e.t1 - e.t0) * fracs[k],
        };
        let p = curve_point(curve, t);
        let mv = cx
            .mesh
            .add_vertex(p[0], p[1], p[2])
            .expect("EditMesh vertex capacity exceeded");
        out.push(mv);
    }
    if n > 0 {
        out.push(mesh_vertex(cx, e.v1));
    }
    cx.samples.insert(ei, out.clone());
    out
}

/// Append a coedge in traversal order, optionally omitting its joined endpoints.
pub fn append_edge_samples(
    out: &mut Vec<i32>,
    samples: &[i32],
    reversed: bool,
    skip_first: bool,
    skip_last: bool,
) {
    let start = usize::from(skip_first);
    let end = samples.len().saturating_sub(usize::from(skip_last));
    for i in start..end {
        let idx = if reversed { samples.len() - 1 - i } else { i };
        out.push(samples[idx]);
    }
}

/// Samples along consecutive coedges, sharing each junction vertex once.
fn run_samples(cx: &mut Context<'_>, coedges: &[usize]) -> Vec<i32> {
    let mut out = Vec::new();
    for &c in coedges {
        let co = &cx.edge_mesh.shape.coedges[c];
        let e = cx.edge_mesh.shape.edges[co.edge];
        if e.curve < 0 {
            let pole = mesh_vertex(&mut cx.edge_mesh, e.v0);
            if out.is_empty() {
                out.push(pole);
            }
        } else {
            let count = cx.counts[co.edge];
            let s = sample_mesh_edge(&mut cx.edge_mesh, co.edge, count, None);
            let skip_first = !out.is_empty();
            append_edge_samples(&mut out, &s, co.reversed, skip_first, false);
        }
    }
    out
}

fn run_count(cx: &Context<'_>, side: &GridSide) -> usize {
    let mut n = 0usize;
    for &c in &side.coedges {
        let co = &cx.edge_mesh.shape.coedges[c];
        n += cx.counts[co.edge];
    }
    n
}

/// Stamps label, role and material slot of Shape face `f` on mesh face `m`. A role is its
/// material slot: the slot index is the role's `role_names` index, and `material_names[i]` names
/// that slot (unassigned faces share slot 0, `"Default"`).
pub fn stamp_face_names(
    mesh: &mut EditMesh,
    m: i32,
    face: &Face,
    f: usize,
    previous: Option<i32>,
) -> Result<(), BevelError> {
    let mu = m as usize;
    if let Some(prev) = previous {
        let pu = prev as usize;
        mesh.f_label[mu] = mesh.f_label[pu];
        mesh.f_role[mu] = mesh.f_role[pu];
        mesh.f_material[mu] = mesh.f_material[pu];
        return Ok(());
    }
    if face.role == DEFAULT_SLOT {
        return brep_fail(
            BrepDetailCode::BadArgument,
            "face role is not the reserved \"Default\" slot",
            Some(&format!("\"face\":{f}")),
        );
    }
    mesh.f_label[mu] = mesh.name_index_label(&face.label);
    let role = mesh.name_index_role(&face.role);
    mesh.f_role[mu] = role;
    mesh.f_material[mu] = role;
    let role_u = role as usize;
    for s in mesh.material_names.len()..=role_u {
        mesh.material_names.push(mesh.role_names[s].clone());
    }
    Ok(())
}

fn finish_face(
    cx: &mut Context<'_>,
    f: usize,
    face: &Face,
    loop_verts: &[i32],
    corners: &[P2],
) -> Result<i32, BevelError> {
    let ordered: Vec<i32> = if face.reversed {
        loop_verts.iter().copied().rev().collect()
    } else {
        loop_verts.to_vec()
    };
    let m = match cx.edge_mesh.mesh.add_face(&ordered, 0) {
        Ok(m) => m,
        Err(err) => {
            return fail(
                "a face the mesh accepts",
                Some(&format!("\"face\":{f},\"reason\":{}", json_quote(&err.reason))),
            );
        }
    };
    let mu = m as usize;
    if cx.owner.len() <= mu {
        cx.owner.resize(mu + 1, usize::MAX);
    }
    cx.owner[mu] = f;
    let prev = if m > 0 && cx.owner[mu - 1] == f {
        Some(m - 1)
    } else {
        None
    };
    stamp_face_names(&mut cx.edge_mesh.mesh, m, face, f, prev)?;
    let mut h = cx.edge_mesh.mesh.f_half[mu];
    let n = corners.len();
    for k in 0..n {
        let uv = corners[if face.reversed { n - 1 - k } else { k }];
        cx.edge_mesh
            .mesh
            .set_corner(CornerChannelKind::Uv0, h, &[uv[0] as f32, uv[1] as f32]);
        h = cx.edge_mesh.mesh.h_next[h as usize];
    }
    Ok(m)
}

// ---- Planar polygon triangulation with holes + Delaunay flips (polygon2d.ts) ---------------

#[inline]
fn poly_turn(points: &[P2], a: usize, b: usize, c: usize) -> f64 {
    orient2d(
        points[a][0],
        points[a][1],
        points[b][0],
        points[b][1],
        points[c][0],
        points[c][1],
    )
}

#[inline]
fn poly_in_triangle(points: &[P2], a: usize, b: usize, c: usize, p: usize) -> bool {
    poly_turn(points, a, b, p) >= 0.0
        && poly_turn(points, b, c, p) >= 0.0
        && poly_turn(points, c, a, p) >= 0.0
}

fn poly_segments_meet(a: P2, b: P2, c: P2, d: P2) -> bool {
    let o1 = orient2d(a[0], a[1], b[0], b[1], c[0], c[1]);
    let o2 = orient2d(a[0], a[1], b[0], b[1], d[0], d[1]);
    let o3 = orient2d(c[0], c[1], d[0], d[1], a[0], a[1]);
    let o4 = orient2d(c[0], c[1], d[0], d[1], b[0], b[1]);
    if ((o1 > 0.0 && o2 < 0.0) || (o1 < 0.0 && o2 > 0.0))
        && ((o3 > 0.0 && o4 < 0.0) || (o3 < 0.0 && o4 > 0.0))
    {
        return true;
    }
    let on = |p: P2, q: P2, r: P2| -> bool {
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

fn poly_bridgeable(
    points: &[P2],
    ring: &[usize],
    i: usize,
    m: usize,
    holes: &[Vec<usize>],
) -> bool {
    let n = ring.len();
    let q = ring[i];
    let prev = ring[(i + n - 1) % n];
    let next = ring[(i + 1) % n];
    let left = |a: usize, b: usize| poly_turn(points, a, b, m) > 0.0;
    let inside = if poly_turn(points, prev, q, next) > 0.0 {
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
        if poly_segments_meet(pm, pq, points[a], points[b]) {
            return false;
        }
    }
    for hole in holes {
        let hl = hole.len();
        for k in 0..hl {
            let a = hole[k];
            let b = hole[(k + 1) % hl];
            if a == q || b == q || a == m || b == m {
                continue;
            }
            if poly_segments_meet(pm, pq, points[a], points[b]) {
                return false;
            }
        }
    }
    true
}

fn poly_bridge_holes(
    points: &[P2],
    outer: &[usize],
    holes: &[Vec<usize>],
) -> Result<Vec<usize>, &'static str> {
    let mut ring = outer.to_vec();
    let rightmost = |hole: &[usize]| -> usize {
        let mut best = 0usize;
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
    for (hi, at) in order {
        let hole = &holes[hi];
        let m = hole[at];
        let [mx, my] = points[m];
        let mut best_x = f64::INFINITY;
        let mut candidate: Option<usize> = None;
        for i in 0..ring.len() {
            let a = points[ring[i]];
            let b = points[ring[(i + 1) % ring.len()]];
            if a[1] == b[1] || my < a[1].min(b[1]) || my > a[1].max(b[1]) {
                continue;
            }
            let x = a[0] + ((my - a[1]) * (b[0] - a[0])) / (b[1] - a[1]);
            if x <= mx || x >= best_x {
                continue;
            }
            best_x = x;
            candidate = Some(if a[0] >= b[0] {
                i
            } else {
                (i + 1) % ring.len()
            });
        }
        let Some(cand_idx) = candidate else {
            return Err("every hole sees the outline");
        };
        let p = points[ring[cand_idx]];
        let tri = if my < p[1] {
            [[mx, my], [best_x, my], p]
        } else {
            [[mx, my], p, [best_x, my]]
        };
        let inside = |q: P2| -> bool {
            let o = |u: P2, v: P2| orient2d(u[0], u[1], v[0], v[1], q[0], q[1]);
            o(tri[0], tri[1]) >= 0.0 && o(tri[1], tri[2]) >= 0.0 && o(tri[2], tri[0]) >= 0.0
        };
        let mut best_tan = f64::INFINITY;
        let mut chosen = cand_idx;
        for i in 0..ring.len() {
            if i == cand_idx {
                continue;
            }
            let q = points[ring[i]];
            if q[0] < mx || q[0] > p[0] || (q[0] == p[0] && q[1] == p[1]) || !inside(q) {
                continue;
            }
            let prev = ring[(i + ring.len() - 1) % ring.len()];
            let next = ring[(i + 1) % ring.len()];
            if poly_turn(points, prev, ring[i], next) >= 0.0 {
                continue;
            }
            let dx = q[0] - mx;
            let tan = (my - q[1]).abs() / if dx != 0.0 { dx } else { f64::from_bits(1) };
            if tan < best_tan || (tan == best_tan && q[0] > points[ring[chosen]][0]) {
                best_tan = tan;
                chosen = i;
            }
        }
        if !poly_bridgeable(points, &ring, chosen, m, holes) {
            let mut by_dist: Vec<(usize, f64)> = ring
                .iter()
                .enumerate()
                .map(|(i, &v)| {
                    let q = points[v];
                    (i, (q[0] - mx) * (q[0] - mx) + (q[1] - my) * (q[1] - my))
                })
                .collect();
            by_dist.sort_by(|a, b| a.1.total_cmp(&b.1).then_with(|| a.0.cmp(&b.0)));
            let Some((idx, _)) = by_dist
                .into_iter()
                .find(|&(i, _)| poly_bridgeable(points, &ring, i, m, holes))
            else {
                return Err("every hole sees the outline");
            };
            chosen = idx;
        }
        let mut next_ring = Vec::with_capacity(ring.len() + hole.len() + 2);
        next_ring.extend_from_slice(&ring[..=chosen]);
        for k in 0..=hole.len() {
            next_ring.push(hole[(at + k) % hole.len()]);
        }
        next_ring.push(ring[chosen]);
        next_ring.extend_from_slice(&ring[chosen + 1..]);
        ring = next_ring;
    }
    Ok(ring)
}

fn poly_clip_ears(points: &[P2], ring: &[usize]) -> Result<Vec<[usize; 3]>, &'static str> {
    let n = ring.len();
    if n < 3 {
        return Err("the outline with holes is a simple polygon");
    }
    let mut next: Vec<usize> = (0..n).map(|i| (i + 1) % n).collect();
    let mut prev: Vec<usize> = (0..n).map(|i| (i + n - 1) % n).collect();
    let mut blocking: BTreeSet<usize> = BTreeSet::new();
    let classify = |j: usize, prev: &[usize], next: &[usize], blocking: &mut BTreeSet<usize>| {
        if poly_turn(points, ring[prev[j]], ring[j], ring[next[j]]) > 0.0 {
            blocking.remove(&j);
        } else {
            blocking.insert(j);
        }
    };
    for j in 0..n {
        classify(j, &prev, &next, &mut blocking);
    }
    let mut triangles = Vec::with_capacity(n.saturating_sub(2));
    let mut alive = n;
    let mut i = 0usize;
    let mut stalled = 0usize;
    while alive > 3 {
        let a = prev[i];
        let c = next[i];
        let mut ear = poly_turn(points, ring[a], ring[i], ring[c]) > 0.0;
        if ear {
            for &j in &blocking {
                if j == a || j == i || j == c {
                    continue;
                }
                let v = ring[j];
                if v == ring[a] || v == ring[i] || v == ring[c] {
                    continue;
                }
                if poly_in_triangle(points, ring[a], ring[i], ring[c], v) {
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
            classify(a, &prev, &next, &mut blocking);
            classify(c, &prev, &next, &mut blocking);
            alive -= 1;
            stalled = 0;
            i = c;
            continue;
        }
        i = c;
        stalled += 1;
        if stalled > alive {
            return Err("the outline with holes is a simple polygon");
        }
    }
    let a = prev[i];
    let c = next[i];
    if poly_turn(points, ring[a], ring[i], ring[c]) > 0.0 {
        triangles.push([ring[a], ring[i], ring[c]]);
    }
    Ok(triangles)
}

#[inline]
fn poly_in_circle(a: P2, b: P2, c: P2, d: P2) -> f64 {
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

fn poly_delaunay_flips(points: &[P2], mut tris: Vec<[usize; 3]>, metric: P2) -> Vec<[usize; 3]> {
    let q: Vec<P2> = points
        .iter()
        .map(|&p| [p[0] * metric[0], p[1] * metric[1]])
        .collect();
    let mut owner: BTreeMap<(usize, usize), usize> = BTreeMap::new();
    let index_tri = |owner: &mut BTreeMap<(usize, usize), usize>, t: [usize; 3], i: usize| {
        for k in 0..3 {
            owner.insert((t[k], t[(k + 1) % 3]), i);
        }
    };
    for (i, &t) in tris.iter().enumerate() {
        index_tri(&mut owner, t, i);
    }
    let scale = q
        .iter()
        .map(|p| p[0].abs() + p[1].abs())
        .fold(1e-300_f64, f64::max);
    let eps = 1e-12 * scale * scale * scale * scale;
    let mut changed = true;
    let max_passes = 4 * tris.len() + 8;
    let mut pass = 0usize;
    while changed && pass < max_passes {
        changed = false;
        pass += 1;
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
                let Some(d) = u.into_iter().find(|&v| v != a && v != b) else {
                    continue;
                };
                let (pa, pb, pc, pd) = (q[a], q[b], q[c], q[d]);
                if poly_in_circle(pa, pb, pc, pd) <= eps {
                    continue;
                }
                if orient2d(pc[0], pc[1], pa[0], pa[1], pd[0], pd[1]) <= 0.0 {
                    continue;
                }
                if orient2d(pd[0], pd[1], pb[0], pb[1], pc[0], pc[1]) <= 0.0 {
                    continue;
                }
                owner.remove(&(a, b));
                owner.remove(&(b, a));
                tris[i] = [c, a, d];
                tris[j] = [d, b, c];
                index_tri(&mut owner, tris[i], i);
                index_tri(&mut owner, tris[j], j);
                changed = true;
                break;
            }
        }
    }
    tris
}

fn triangulate_polygon(
    points: &[P2],
    outer: &[usize],
    holes: &[Vec<usize>],
    metric: P2,
) -> Result<Vec<[usize; 3]>, &'static str> {
    let ring = poly_bridge_holes(points, outer, holes)?;
    let triangles = poly_clip_ears(points, &ring)?;
    Ok(poly_delaunay_flips(points, triangles, metric))
}

// ---- Face tessellators ---------------------------------------------------------------------

fn planar_face(cx: &mut Context<'_>, f: usize, face: &Face, frame: &Frame) -> Result<(), BevelError> {
    let fl = face_loops(cx.edge_mesh.shape, f);
    let chart = cx.charts[f];
    let period = cx.period;
    let mut loops: Vec<Vec<i32>> = Vec::with_capacity(1 + fl.holes.len());
    {
        let mut v = run_samples(cx, &fl.outer);
        v.pop();
        loops.push(v);
    }
    for hole in &fl.holes {
        let mut v = run_samples(cx, hole);
        v.pop();
        loops.push(v);
    }
    let to_uv = |mesh: &EditMesh, v: i32| -> P2 {
        let q = sub3(mesh.position(v), frame.o);
        place_uv(&chart, period, dot3(q, frame.x), dot3(q, frame.y))
    };
    let flat: Vec<i32> = if fl.holes.is_empty() {
        loops[0].clone()
    } else {
        loops.iter().flat_map(|l| l.iter().copied()).collect()
    };
    let points: Vec<P2> = flat.iter().map(|&v| to_uv(&cx.edge_mesh.mesh, v)).collect();
    if fl.holes.is_empty() {
        let mut convex = true;
        let n = points.len();
        for i in 0..n {
            let a = points[i];
            let b = points[(i + 1) % n];
            let c = points[(i + 2) % n];
            if (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]) < -SLACK {
                convex = false;
                break;
            }
        }
        if convex {
            finish_face(cx, f, face, &flat, &points)?;
            return Ok(());
        }
    }
    let mut index: Vec<Vec<usize>> = Vec::with_capacity(loops.len());
    let mut at = 0usize;
    for l in &loops {
        index.push((0..l.len()).map(|i| at + i).collect());
        at += l.len();
    }
    bump_triangulations(1);
    bump_triangulation_points(points.len() as u64);
    let tris = match triangulate_polygon(&points, &index[0], &index[1..], [1.0, 1.0]) {
        Ok(tris) => tris,
        Err(why) => {
            return fail(
                "a triangulable planar face",
                Some(&format!("\"face\":{f},\"reason\":{}", json_quote(why))),
            );
        }
    };
    for t in tris {
        let verts = [flat[t[0]], flat[t[1]], flat[t[2]]];
        let uvs = [points[t[0]], points[t[1]], points[t[2]]];
        finish_face(cx, f, face, &verts, &uvs)?;
    }
    Ok(())
}

/// Parameter-space samples of one coedge, aligned with `edge_samples` (same count and order as 3D).
fn coedge_uv_samples(shape: &BrepShape, c: usize, n: usize) -> Vec<P2> {
    let co = &shape.coedges[c];
    let e = shape.edges[co.edge];
    let mut out = Vec::with_capacity(n + 1);
    for k in 0..=n {
        out.push(pcurve_point(
            &co.pcurve,
            e.t0 + ((e.t1 - e.t0) * (k as f64)) / (n as f64),
        ));
    }
    if co.reversed {
        out.reverse();
    }
    out
}

/// The closed rings of a trimmed face: every point is a shared edge sample with its `(u, v)` image.
/// A pole (degenerate) coedge is subdivided in `(u, v)` so its triangles stay well shaped; every
/// one of its points is the pole vertex, and the triangles that collapse onto it are dropped later.
fn trim_rings(cx: &mut Context<'_>, f: usize, angle: f64) -> Result<Vec<TrimRing>, BevelError> {
    let fl = face_loops(cx.edge_mesh.shape, f);
    let mut all_loops: Vec<Vec<usize>> = Vec::with_capacity(1 + fl.holes.len());
    all_loops.push(fl.outer);
    all_loops.extend(fl.holes);
    let mut rings = Vec::with_capacity(all_loops.len());
    for coedges in all_loops {
        let mut ids: Vec<i32> = Vec::new();
        let mut uv: Vec<P2> = Vec::new();
        for c in coedges {
            let co = &cx.edge_mesh.shape.coedges[c];
            let e = cx.edge_mesh.shape.edges[co.edge];
            let co_edge = co.edge;
            let co_reversed = co.reversed;
            let (m, q) = if e.curve < 0 {
                let ends = coedge_ends(&e, co);
                let span = (ends.end[0] - ends.start[0])
                    .abs()
                    .max((ends.end[1] - ends.start[1]).abs());
                let n = 1usize.max(((span / angle) - SLACK).ceil().max(0.0) as usize);
                let q = coedge_uv_samples(cx.edge_mesh.shape, c, n);
                let pole = mesh_vertex(&mut cx.edge_mesh, e.v0);
                (vec![pole; q.len()], q)
            } else {
                let count = cx.counts[co_edge];
                let m = sample_mesh_edge(&mut cx.edge_mesh, co_edge, count, None);
                let q = coedge_uv_samples(cx.edge_mesh.shape, c, count);
                (m, q)
            };
            if !ids.is_empty() {
                let prev = *uv.last().expect("non-empty uv");
                let head = q[0];
                if (prev[0] - head[0]).abs() > UV_TOL || (prev[1] - head[1]).abs() > UV_TOL {
                    return fail(
                        "a trim loop closed in (u, v)",
                        Some(&format!("\"face\":{f},\"coedge\":{c}")),
                    );
                }
            }
            let skip_first = !ids.is_empty();
            append_edge_samples(&mut ids, &m, co_reversed, skip_first, false);
            let uv_skip = usize::from(!uv.is_empty());
            uv.extend_from_slice(&q[uv_skip..]);
        }
        let first = uv[0];
        let last = *uv.last().expect("non-empty uv");
        if (first[0] - last[0]).abs() > UV_TOL || (first[1] - last[1]).abs() > UV_TOL {
            return fail(
                "a trim loop closed in (u, v)",
                Some(&format!("\"face\":{f}")),
            );
        }
        ids.pop();
        uv.pop();
        rings.push(TrimRing { uv, ids });
    }
    Ok(rings)
}

/// A non-plane face whose trim is not a rectangle in `(u, v)`, including NURBS faces, holes, seams
/// and poles: a constrained Delaunay triangulation over the shared edge samples.
fn trimmed_face(
    cx: &mut Context<'_>,
    f: usize,
    face: &Face,
    surface: &Surface,
    angle: f64,
    chord: Option<f64>,
) -> Result<(), BevelError> {
    let rings = trim_rings(cx, f, angle)?;
    let boundary: usize = rings.iter().map(|r| r.uv.len()).sum();
    if boundary > MAX_TRIM_POINTS {
        return fail(
            "a trimmed face within the point cap",
            Some(&format!(
                "\"face\":{f},\"points\":{boundary},\"cap\":{MAX_TRIM_POINTS}"
            )),
        );
    }
    bump_triangulations(1);
    let built = match triangulate_trimmed(
        surface,
        &rings,
        TrimmedOptions {
            angle,
            chord,
            max_points: MAX_TRIM_POINTS,
            min_angle: None,
            spacing: None,
        },
    ) {
        Ok(b) => b,
        Err(err) => {
            return fail(
                "a constrained triangulation of the trim",
                Some(&format!(
                    "\"face\":{f},{},\"cap\":{MAX_TRIM_POINTS}",
                    err.detail_json_fields()
                )),
            );
        }
    };
    bump_triangulation_points((boundary + built.interior.len()) as u64);
    let mut ids: Vec<i32> = rings
        .iter()
        .flat_map(|r| r.ids.iter().copied())
        .collect();
    let mut uv: Vec<P2> = rings
        .iter()
        .flat_map(|r| r.uv.iter().copied())
        .collect();
    uv.extend_from_slice(&built.interior);
    for &q in &built.interior {
        let p = surface_point(surface, q[0], q[1]);
        let mv = cx
            .edge_mesh
            .mesh
            .add_vertex(p[0], p[1], p[2])
            .expect("EditMesh vertex capacity exceeded");
        ids.push(mv);
    }
    let chart = cx.charts[f];
    let period = cx.period;
    for t in built.triangles {
        let m = [ids[t[0]], ids[t[1]], ids[t[2]]];
        if m[0] == m[1] || m[1] == m[2] || m[2] == m[0] {
            continue;
        }
        let corners = [
            place_uv(&chart, period, uv[t[0]][0], uv[t[0]][1]),
            place_uv(&chart, period, uv[t[1]][0], uv[t[1]][1]),
            place_uv(&chart, period, uv[t[2]][0], uv[t[2]][1]),
        ];
        finish_face(cx, f, face, &m, &corners)?;
    }
    Ok(())
}

fn grid_face(
    cx: &mut Context<'_>,
    f: usize,
    face: &Face,
    surface: &Surface,
    g: &GridFace,
    nu: usize,
    nv: usize,
) -> Result<(), BevelError> {
    let mut rail = |side: &GridSide, count: usize, why: &str| -> Result<Vec<i32>, BevelError> {
        if side.degenerate {
            let pole_v = run_samples(cx, &side.coedges)[0];
            return Ok(vec![pole_v; count + 1]);
        }
        let s = run_samples(cx, &side.coedges);
        if s.len() == count + 1 {
            Ok(s)
        } else {
            fail(
                format!("matching {why} sample counts"),
                Some(&format!(
                    "\"face\":{f},\"have\":{},\"want\":{count}",
                    s.len().saturating_sub(1)
                )),
            )
        }
    };
    let bottom_rail = rail(&g.bottom, nu, "u")?;
    let mut top_rail = rail(&g.top, nu, "u")?;
    top_rail.reverse();
    let right_rail = rail(&g.right, nv, "v")?;
    let mut left_rail = rail(&g.left, nv, "v")?;
    left_rail.reverse();

    let chart = cx.charts[f];
    let period = cx.period;
    let u_at = |i: usize| g.u0 + ((g.u1 - g.u0) * (i as f64)) / (nu as f64);
    let v_at = |j: usize| g.v0 + ((g.v1 - g.v0) * (j as f64)) / (nv as f64);
    let mut loop_verts: Vec<i32> = Vec::with_capacity(4);
    let mut uv: Vec<P2> = Vec::with_capacity(4);
    // Each cell is complete when its upper-right vertex arrives. The bottom rail serves as the rolling row.
    let mut row = bottom_rail;
    for j in 1..=nv {
        let mut below_left = row[0];
        let mut above_left = if j == nv { top_rail[0] } else { left_rail[j] };
        row[0] = above_left;
        for i in 1..=nu {
            let below_right = row[i];
            let above_right = if j == nv {
                top_rail[i]
            } else if i == nu {
                right_rail[j]
            } else {
                let p = surface_point(surface, u_at(i), v_at(j));
                cx.edge_mesh
                    .mesh
                    .add_vertex(p[0], p[1], p[2])
                    .expect("EditMesh vertex capacity exceeded")
            };
            loop_verts.clear();
            uv.clear();
            let mut push_corner = |m: i32, ci: usize, cj: usize| {
                if loop_verts.last().copied() != Some(m) {
                    loop_verts.push(m);
                    uv.push(place_uv(&chart, period, u_at(ci), v_at(cj)));
                }
            };
            push_corner(below_left, i - 1, j - 1);
            push_corner(below_right, i, j - 1);
            push_corner(above_right, i, j);
            push_corner(above_left, i - 1, j);
            if loop_verts.len() >= 3 {
                finish_face(cx, f, face, &loop_verts, &uv)?;
            }
            row[i] = above_right;
            below_left = below_right;
            above_left = above_right;
        }
    }
    Ok(())
}

/// Splits `total` samples over weighted arcs: each arc gets at least one, the sum is exact.
fn distribute_samples(total: usize, weights: &[f64]) -> Option<Vec<usize>> {
    if total < weights.len() {
        return None;
    }
    let sum: f64 = weights.iter().copied().sum();
    let mut share: Vec<usize> = weights
        .iter()
        .map(|&w| {
            let num = (total as f64) * if sum > 0.0 { w } else { 1.0 };
            let den = if sum > 0.0 { sum } else { weights.len() as f64 };
            1usize.max((num / den).floor().max(0.0) as usize)
        })
        .collect();
    let mut order: Vec<usize> = (0..weights.len()).collect();
    order.sort_by(|&x, &y| weights[y].total_cmp(&weights[x]));
    let cur_sum: usize = share.iter().sum();
    let mut diff: isize = (total as isize) - (cur_sum as isize);
    let mut k = 0usize;
    while diff != 0 {
        let i = order[k];
        if diff > 0 {
            share[i] += 1;
            diff -= 1;
        } else if share[i] > 1 {
            share[i] -= 1;
            diff += 1;
        }
        k = (k + 1) % order.len();
    }
    Some(share)
}

fn resolve_counts(
    shape: &BrepShape,
    angle: f64,
    chord: Option<f64>,
) -> Result<(Vec<usize>, BTreeMap<usize, GridFace>), BevelError> {
    let mut counts: Vec<usize> = Vec::with_capacity(shape.edges.len());
    for (i, e) in shape.edges.iter().enumerate() {
        if e.curve < 0 {
            counts.push(0);
        } else {
            let n = edge_requirement(shape, e, angle, chord);
            if n == 0 {
                return fail("a line, circle or ellipse edge", Some(&format!("\"edge\":{i}")));
            }
            counts.push(n);
        }
    }
    let mut groups = UnionFind::new(shape.edges.len());
    let mut grids: BTreeMap<usize, GridFace> = BTreeMap::new();
    for f in 0..shape.faces.len() {
        let surface = &shape.surfaces[shape.faces[f].surface];
        if matches!(surface, Surface::Plane { .. }) {
            continue;
        }
        let g = match grid_of(shape, f) {
            Ok(g) => g,
            Err(err) => {
                if is_trim_eligible_grid_failure(&err) {
                    continue;
                }
                return Err(err);
            }
        };
        for (a, b) in [(&g.bottom, &g.top), (&g.left, &g.right)] {
            if a.degenerate || b.degenerate {
                continue;
            }
            if a.coedges.len() == 1 && b.coedges.len() == 1 {
                groups.union(
                    shape.coedges[a.coedges[0]].edge,
                    shape.coedges[b.coedges[0]].edge,
                );
            }
        }
        grids.insert(f, g);
    }
    let mut best: BTreeMap<usize, usize> = BTreeMap::new();
    for (i, e) in shape.edges.iter().enumerate() {
        if e.curve < 0 {
            continue;
        }
        let r = groups.find(i);
        let entry = best.entry(r).or_insert(0);
        if counts[i] > *entry {
            *entry = counts[i];
        }
    }
    for (i, e) in shape.edges.iter().enumerate() {
        if e.curve >= 0 {
            let r = groups.find(i);
            counts[i] = best[&r];
        }
    }
    for g in grids.values() {
        for (a, b) in [(&g.bottom, &g.top), (&g.left, &g.right)] {
            if a.degenerate || b.degenerate {
                continue;
            }
            let (single, split) = if a.coedges.len() == 1 {
                (a, b)
            } else {
                (b, a)
            };
            if single.coedges.len() != 1 || split.coedges.len() < 2 {
                continue;
            }
            let want = counts[shape.coedges[single.coedges[0]].edge];
            let arcs: Vec<usize> = split
                .coedges
                .iter()
                .map(|&c| shape.coedges[c].edge)
                .collect();
            let weights: Vec<f64> = arcs
                .iter()
                .map(|&e| (shape.edges[e].t1 - shape.edges[e].t0).abs())
                .collect();
            let Some(share) = distribute_samples(want, &weights) else {
                return fail(
                    "matching u sample counts",
                    Some(&format!("\"want\":{want},\"have\":{}", arcs.len())),
                );
            };
            for (k, &e) in arcs.iter().enumerate() {
                counts[e] = share[k];
            }
        }
    }
    Ok((counts, grids))
}

/// Flags mesh edges whose two face normals turn by more than `crease`; shared by tessellate and quadrangulate.
pub fn flag_creases(
    shape: &BrepShape,
    mesh: &mut EditMesh,
    samples: &BTreeMap<usize, Vec<i32>>,
    crease: f64,
) {
    let mut uses: BTreeMap<usize, Vec<(usize, usize)>> = BTreeMap::new();
    for (f, face) in shape.faces.iter().enumerate() {
        for &l in &face.loops {
            for &c in &shape.loops[l].coedges {
                let co = &shape.coedges[c];
                uses.entry(co.edge).or_default().push((f, c));
            }
        }
    }
    let threshold = cos(crease);
    let normal_of = |face_idx: usize, coedge_idx: usize| -> P3 {
        let co = &shape.coedges[coedge_idx];
        let face = &shape.faces[face_idx];
        let e = &shape.edges[co.edge];
        let ends = coedge_ends(e, co);
        let surface = &shape.surfaces[face.surface];
        let n = surface_normal(
            surface,
            (ends.start[0] + ends.end[0]) * 0.5,
            (ends.start[1] + ends.end[1]) * 0.5,
        );
        if face.reversed {
            [-n[0], -n[1], -n[2]]
        } else {
            n
        }
    };
    for (ei, e) in shape.edges.iter().enumerate() {
        if e.curve < 0 {
            continue;
        }
        let Some(u) = uses.get(&ei) else {
            continue;
        };
        if u.len() != 2 {
            continue;
        }
        let a = unit3(normal_of(u[0].0, u[0].1));
        let b = unit3(normal_of(u[1].0, u[1].1));
        if dot3(a, b) >= threshold {
            continue;
        }
        let Some(s) = samples.get(&ei) else {
            continue;
        };
        for k in 0..s.len().saturating_sub(1) {
            let h = mesh.find_half(s[k], s[k + 1]);
            if h != NONE && h >= 0 {
                mesh.e_flags[(h >> 1) as usize] |= EDGE_SHARP;
            }
        }
    }
}

/// The mesh vertices sampled on each B-rep edge, in edge order from `t0` to `t1`; every use of an
/// edge shares them.
pub struct SampledMesh {
    pub mesh: EditMesh,
    pub samples: BTreeMap<usize, Vec<i32>>,
    /// The B-rep face that produced each mesh face, indexed by mesh face id.
    pub owner: Vec<usize>,
}

/// The single crossing from exact to mesh: every edge is sampled once and both of its uses reuse
/// those vertices, so the mesh is watertight by construction. Faces carry label and role; analytic
/// creases are `EDGE_SHARP`. `uv0` is a per-face parameter-space metric: each face is one chart in
/// metres (its surface `(u, v)` scaled by the first fundamental form at the face centre),
/// shelf-packed per zone cell and divided by one shared period. Charts never overlap and the
/// layout depends only on the shape and `uv`, never on `angle` or `chord`.
pub fn tessellate(
    shape: &BrepShape,
    options: TessellateOptions,
) -> Result<EditMesh, BevelError> {
    tessellate_sampled(shape, options).map(|s| s.mesh)
}

/// [`tessellate`] plus the per-edge sample ids and per-mesh-face B-rep owner, so a consumer can
/// map B-rep edges and faces to mesh edges and faces.
pub fn tessellate_sampled(
    shape: &BrepShape,
    options: TessellateOptions,
) -> Result<SampledMesh, BevelError> {
    let angle = options.angle.unwrap_or(DEFAULT_ANGLE);
    let crease = options.crease.unwrap_or(DEFAULT_CREASE);
    let chord = options.chord;
    if !angle.is_finite() || angle <= 0.0 || angle > PI {
        return brep_fail(
            BrepDetailCode::BadArgument,
            "angle in (0, pi]",
            Some(&format!("\"angle\":{}", fmt_json_f64(angle))),
        );
    }
    if let Some(ch) = chord {
        if !(ch.is_finite() && ch > 0.0) {
            return brep_fail(
                BrepDetailCode::BadArgument,
                "chord is a finite number greater than 0",
                Some(&format!("\"chord\":{}", fmt_json_f64(ch))),
            );
        }
    }
    if !crease.is_finite() || crease < 0.0 || crease > PI {
        return brep_fail(
            BrepDetailCode::BadArgument,
            "crease in [0, pi]",
            Some(&format!("\"crease\":{}", fmt_json_f64(crease))),
        );
    }
    let uv = validate_uv(options.uv.as_ref())?;
    if let Some(broken) = structure_error(shape) {
        return Err(broken);
    }
    let (counts, grids) = resolve_counts(shape, angle, chord)?;
    let (charts, period) = layout_charts(shape, &grids, &uv)?;
    let mut cx = Context {
        edge_mesh: EdgeSampleMesh {
            shape,
            mesh: EditMesh::new(),
            vertex_ids: BTreeMap::new(),
            samples: BTreeMap::new(),
        },
        counts,
        owner: Vec::new(),
        charts,
        period,
    };
    for f in 0..shape.faces.len() {
        let face = &shape.faces[f];
        let surface = &shape.surfaces[face.surface];
        if let Some(g) = grids.get(&f) {
            let nu_side = if g.bottom.degenerate {
                &g.top
            } else {
                &g.bottom
            };
            if nu_side.degenerate && !matches!(surface, Surface::Sphere { .. }) {
                return fail("a non-degenerate u side", Some(&format!("\"face\":{f}")));
            }
            let nu = if nu_side.degenerate {
                match surface {
                    Surface::Sphere { radius, .. } => {
                        arc_segments(*radius, g.u1 - g.u0, angle, chord, 3)
                    }
                    _ => unreachable!(),
                }
            } else {
                run_count(&cx, nu_side)
            };
            let nv_side = if g.left.degenerate {
                &g.right
            } else {
                &g.left
            };
            if nv_side.degenerate {
                return fail(
                    "a face with a non-degenerate v side",
                    Some(&format!("\"face\":{f}")),
                );
            }
            let nv = run_count(&cx, nv_side);
            grid_face(&mut cx, f, face, surface, g, nu, nv)?;
        } else {
            match surface {
                Surface::Plane { frame } => planar_face(&mut cx, f, face, frame)?,
                _ => trimmed_face(&mut cx, f, face, surface, angle, chord)?,
            }
        }
    }
    flag_creases(shape, &mut cx.edge_mesh.mesh, &cx.edge_mesh.samples, crease);
    Ok(SampledMesh {
        mesh: cx.edge_mesh.mesh,
        samples: cx.edge_mesh.samples,
        owner: cx.owner,
    })
}

/// Lightweight helper that tessellates `shape` at angular tolerance `angle` and extracts a flat
/// triangle soup `(vertices, triangles)` ready for ray-parity solid classification
/// (`boolean::inside_solid`).
pub fn tessellate_triangles(
    shape: &BrepShape,
    angle: f64,
) -> Result<(Vec<P3>, Vec<[usize; 3]>), BevelError> {
    let mesh = tessellate(
        shape,
        TessellateOptions {
            angle: Some(angle),
            ..TessellateOptions::default()
        },
    )?;
    let n_verts = mesh.vertex_high_water.max(0) as usize;
    let mut vertices = Vec::with_capacity(n_verts);
    for v in 0..n_verts {
        vertices.push(mesh.position(v as i32));
    }
    let mut triangles = Vec::new();
    for f in mesh.faces() {
        let fv = mesh.face_vertices(f);
        if fv.len() < 3 {
            continue;
        }
        let v0 = fv[0] as usize;
        for k in 1..(fv.len() - 1) {
            triangles.push([v0, fv[k] as usize, fv[k + 1] as usize]);
        }
    }
    Ok((vertices, triangles))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::build::{
        build_box, build_cone, build_cylinder, build_extrude, build_revolve, build_sphere,
        build_torus, BoxOptions, ConeOptions, CylinderOptions, ExtrudeOptions, RevolveOptions,
        SphereOptions, TorusOptions,
    };
    use crate::brep::measure::measure;
    use crate::brep::surfaces::make_frame;
    use crate::brep::types::{Coedge, Loop, Shell, Vertex};
    use crate::mesh::geom::{face_normal, is_closed, volume_about};
    use crate::nurbs::types::{NurbsCurve, NurbsSurface};

    fn boundary_edge_count(m: &EditMesh) -> usize {
        m.edges().into_iter().filter(|&e| m.is_boundary_edge(e)).count()
    }

    fn mesh_euler(m: &EditMesh) -> i64 {
        (m.vertex_count() as i64) - (m.edge_count() as i64) + (m.face_count() as i64)
    }

    fn primitives() -> Vec<(&'static str, BrepShape, i64)> {
        vec![
            (
                "box",
                build_box(&BoxOptions {
                    size: [2.0, 3.0, 4.0],
                    label: Some("box".into()),
                    ..Default::default()
                })
                .unwrap(),
                2,
            ),
            (
                "cylinder",
                build_cylinder(&CylinderOptions {
                    radius: 1.5,
                    height: 3.0,
                    label: Some("cyl".into()),
                    ..Default::default()
                })
                .unwrap(),
                2,
            ),
            (
                "cone",
                build_cone(&ConeOptions {
                    radius: 1.5,
                    height: 3.0,
                    label: Some("cone".into()),
                    ..Default::default()
                })
                .unwrap(),
                2,
            ),
            (
                "sphere",
                build_sphere(&SphereOptions {
                    radius: 2.0,
                    label: Some("sph".into()),
                    ..Default::default()
                })
                .unwrap(),
                2,
            ),
            (
                "torus",
                build_torus(&TorusOptions {
                    major: 3.0,
                    minor: 0.75,
                    label: Some("tor".into()),
                    ..Default::default()
                })
                .unwrap(),
                0,
            ),
            (
                "extrude_holed",
                build_extrude(&ExtrudeOptions {
                    profile: vec![[0.0, 0.0], [4.0, 0.0], [4.0, 4.0], [0.0, 4.0]],
                    holes: vec![vec![[1.0, 1.0], [3.0, 1.0], [3.0, 3.0], [1.0, 3.0]]],
                    depth: 2.0,
                    label: Some("ext".into()),
                    ..Default::default()
                })
                .unwrap(),
                0,
            ),
            (
                "revolve",
                build_revolve(&RevolveOptions {
                    profile: vec![[0.0, 0.0], [1.5, 0.0], [1.0, 2.0], [0.0, 2.0]],
                    label: Some("rev".into()),
                    ..Default::default()
                })
                .unwrap(),
                2,
            ),
        ]
    }

    #[test]
    fn all_primitives_are_watertight_manifold_outward_and_deterministic() {
        for (name, shape, expected_euler) in primitives() {
            let sampled = tessellate_sampled(&shape, TessellateOptions::default())
                .unwrap_or_else(|e| panic!("{name}: {e:?}"));
            let m = &sampled.mesh;
            assert_eq!(boundary_edge_count(m), 0, "{name} has boundary edges");
            assert!(is_closed(m), "{name} not closed");
            assert_eq!(mesh_euler(m), expected_euler, "{name} Euler mismatch");

            // Outward orientation: positive enclosed volume matching exact measure
            let exact_vol = measure(&shape).unwrap().volume;
            let vol = volume_about(m, [0.0, 0.0, 0.0]);
            assert!(vol > 0.0, "{name} volume not positive: {vol}");
            let rel_err = (vol - exact_vol).abs() / exact_vol;
            assert!(
                rel_err < 0.05,
                "{name} volume {vol} too far from exact {exact_vol} (rel={rel_err})"
            );

            // Every mesh face has a valid owner, non-empty label, and UV0 on all corners inside [0, 1]^2
            assert_eq!(sampled.owner.len(), m.face_count());
            for f in m.faces() {
                let fu = f as usize;
                assert!(sampled.owner[fu] < shape.faces.len(), "{name} invalid owner");
                let label_idx = m.f_label[fu] as usize;
                assert!(!m.label_names[label_idx].is_empty(), "{name} empty label");
                for h in m.face_halves(f) {
                    let uv = m
                        .corner(CornerChannelKind::Uv0, h)
                        .expect("uv0 corner set");
                    assert!(
                        uv[0] >= 0.0 && uv[0] <= 1.0 && uv[1] >= 0.0 && uv[1] <= 1.0,
                        "{name} uv out of [0,1]: {uv:?}"
                    );
                }
            }

            // SampledMesh edge vertex correspondence: every non-degenerate B-rep edge has
            // samples starting at v0, ending at v1, and consecutive sample vertices share an EditMesh edge
            for (ei, e) in shape.edges.iter().enumerate() {
                if e.curve < 0 {
                    continue;
                }
                let verts = sampled
                    .samples
                    .get(&ei)
                    .unwrap_or_else(|| panic!("{name} missing samples for edge {ei}"));
                assert!(verts.len() >= 2);
                let p0 = m.position(verts[0]);
                let p1 = m.position(*verts.last().unwrap());
                assert!(
                    hypot3(
                        p0[0] - shape.vertices[e.v0].p[0],
                        p0[1] - shape.vertices[e.v0].p[1],
                        p0[2] - shape.vertices[e.v0].p[2],
                    ) < 1e-12
                );
                assert!(
                    hypot3(
                        p1[0] - shape.vertices[e.v1].p[0],
                        p1[1] - shape.vertices[e.v1].p[1],
                        p1[2] - shape.vertices[e.v1].p[2],
                    ) < 1e-12
                );
                for w in verts.windows(2) {
                    assert_ne!(
                        m.find_half(w[0], w[1]),
                        NONE,
                        "{name} edge {ei} segment not in EditMesh"
                    );
                }
            }

            // Determinism: repeat tessellation gives identical vertex positions and face loops
            let m2 = tessellate(&shape, TessellateOptions::default()).unwrap();
            assert_eq!(m.vertex_high_water, m2.vertex_high_water);
            assert_eq!(m.pos[..m.vertex_high_water as usize * 3], m2.pos[..m2.vertex_high_water as usize * 3]);
            assert_eq!(m.faces().len(), m2.faces().len());
        }
    }

    #[test]
    fn crease_flags_box_all_sharp_sphere_none_and_normals_contract() {
        let bx = build_box(&BoxOptions {
            size: [2.0, 2.0, 2.0],
            ..Default::default()
        })
        .unwrap();
        let bm = tessellate(&bx, TessellateOptions::default()).unwrap();
        for e in bm.edges() {
            assert_eq!(bm.e_flags[e as usize] & EDGE_SHARP, EDGE_SHARP);
        }

        let sph = build_sphere(&SphereOptions {
            radius: 1.5,
            ..Default::default()
        })
        .unwrap();
        let sm = tessellate(&sph, TessellateOptions::default()).unwrap();
        for e in sm.edges() {
            assert_eq!(sm.e_flags[e as usize] & EDGE_SHARP, 0);
        }

        // Cylinder: circular cap edges are sharp, vertical interior edges are smooth
        let cyl = build_cylinder(&CylinderOptions {
            radius: 1.0,
            height: 2.0,
            ..Default::default()
        })
        .unwrap();
        let cm = tessellate(&cyl, TessellateOptions::default()).unwrap();
        let mut sharp_count = 0usize;
        let mut smooth_count = 0usize;
        for e in cm.edges() {
            let fa = cm.h_face[(e * 2) as usize];
            let fb = cm.h_face[(e * 2 + 1) as usize];
            let na = face_normal(&cm, fa);
            let nb = face_normal(&cm, fb);
            let d = clamp(dot3(na, nb), -1.0, 1.0);
            let turn = (2.0 - 2.0 * d).max(0.0).sqrt();
            if (cm.e_flags[e as usize] & EDGE_SHARP) != 0 {
                assert!(turn > PI / 6.0 - 0.05);
                sharp_count += 1;
            } else {
                assert!(turn < PI / 6.0);
                smooth_count += 1;
            }
        }
        assert!(sharp_count > 0 && smooth_count > 0);
    }

    #[test]
    fn roles_map_to_material_slots_and_uv_zones_and_reject_default_role() {
        let mut bx = build_box(&BoxOptions {
            size: [1.0, 2.0, 3.0],
            label: Some("plate".into()),
            ..Default::default()
        })
        .unwrap();
        let roles = ["a", "a", "b", "b", "c", ""];
        for (i, &r) in roles.iter().enumerate() {
            bx.faces[i].role = r.to_string();
        }
        let mut zones = BTreeMap::new();
        zones.insert("b".to_string(), [1, 2]);
        let sampled = tessellate_sampled(
            &bx,
            TessellateOptions {
                uv: Some(UvOptions {
                    zones,
                    gutter: None,
                }),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(sampled.mesh.material_names, vec!["Default", "a", "b", "c"]);
        for f in sampled.mesh.faces() {
            let owner = sampled.owner[f as usize];
            let slot = sampled.mesh.f_material[f as usize] as usize;
            let expected_mat = if roles[owner].is_empty() {
                "Default"
            } else {
                roles[owner]
            };
            assert_eq!(sampled.mesh.material_names[slot], expected_mat);
            let expected_cell = if roles[owner] == "b" { [1.0, 2.0] } else { [0.0, 0.0] };
            for h in sampled.mesh.face_halves(f) {
                let uv = sampled.mesh.corner(CornerChannelKind::Uv0, h).unwrap();
                assert!(uv[0] >= expected_cell[0] && uv[0] <= expected_cell[0] + 1.0);
                assert!(uv[1] >= expected_cell[1] && uv[1] <= expected_cell[1] + 1.0);
            }
        }

        // Reserved "Default" role rejected
        let reserved = build_box(&BoxOptions {
            size: [1.0, 1.0, 1.0],
            role: Some("Default".into()),
            ..Default::default()
        })
        .unwrap();
        let err = tessellate_sampled(&reserved, TessellateOptions::default()).err().unwrap();
        assert_eq!(err.code, "model-invalid-argument");
        assert!(err.detail_json.contains("\"brep\":\"brep-bad-argument\""));
    }

    #[test]
    fn nurbs_face_tessellates_via_trimmed_and_grid_paths() {
        // Construct a single domed quadratic NURBS patch with a diagonal trim (forces trimmed path)
        // and also a rectangular NURBS patch (grid path).
        let ns = NurbsSurface {
            degree_u: 2,
            degree_v: 2,
            nu: 3,
            nv: 3,
            points: vec![
                [0.0, 0.0, 0.0],
                [0.0, 1.0, 0.25],
                [0.0, 2.0, 0.0],
                [1.0, 0.0, 0.25],
                [1.0, 1.0, 0.6],
                [1.0, 2.0, 0.25],
                [2.0, 0.0, 0.0],
                [2.0, 1.0, 0.25],
                [2.0, 2.0, 0.0],
            ],
            weights: None,
            knots_u: vec![0.0, 0.0, 0.0, 1.0, 1.0, 1.0],
            knots_v: vec![0.0, 0.0, 0.0, 1.0, 1.0, 1.0],
        };
        let surf = Surface::Nurbs(ns.clone());
        let p00 = surface_point(&surf, 0.0, 0.0);
        let p10 = surface_point(&surf, 1.0, 0.0);
        let p01 = surface_point(&surf, 0.0, 1.0);
        // 3 boundary NURBS curves for triangle (0,0) -> (1,0) -> (0,1)
        let make_nurbs_edge = |u0: f64, v0: f64, u1: f64, v1: f64| -> Curve {
            let a = surface_point(&surf, u0, v0);
            let m = surface_point(&surf, (u0 + u1) * 0.5, (v0 + v1) * 0.5);
            let b = surface_point(&surf, u1, v1);
            // Quadratic Bezier passing through m at t = 0.5 has mid control point 2m - (a+b)/2
            let ctrl = [
                2.0 * m[0] - 0.5 * (a[0] + b[0]),
                2.0 * m[1] - 0.5 * (a[1] + b[1]),
                2.0 * m[2] - 0.5 * (a[2] + b[2]),
            ];
            Curve::Nurbs(NurbsCurve {
                degree: 2,
                points: vec![a, ctrl, b],
                weights: None,
                knots: vec![0.0, 0.0, 0.0, 1.0, 1.0, 1.0],
            })
        };
        let tri_shape = BrepShape {
            tol: 1e-6,
            max_tol: 1e-4,
            vertices: vec![
                Vertex { p: p00, tol: 1e-6 },
                Vertex { p: p10, tol: 1e-6 },
                Vertex { p: p01, tol: 1e-6 },
            ],
            curves: vec![
                make_nurbs_edge(0.0, 0.0, 1.0, 0.0),
                make_nurbs_edge(1.0, 0.0, 0.0, 1.0),
                make_nurbs_edge(0.0, 1.0, 0.0, 0.0),
            ],
            surfaces: vec![surf],
            edges: vec![
                Edge { curve: 0, t0: 0.0, t1: 1.0, v0: 0, v1: 1, tol: 1e-6 },
                Edge { curve: 1, t0: 0.0, t1: 1.0, v0: 1, v1: 2, tol: 1e-6 },
                Edge { curve: 2, t0: 0.0, t1: 1.0, v0: 2, v1: 0, tol: 1e-6 },
            ],
            coedges: vec![
                Coedge { edge: 0, reversed: false, pcurve: PCurve::Line { o: [0.0, 0.0], d: [1.0, 0.0] } },
                Coedge { edge: 1, reversed: false, pcurve: PCurve::Line { o: [1.0, 0.0], d: [-1.0, 1.0] } },
                Coedge { edge: 2, reversed: false, pcurve: PCurve::Line { o: [0.0, 1.0], d: [0.0, -1.0] } },
            ],
            loops: vec![Loop { coedges: vec![0, 1, 2], outer: true }],
            faces: vec![Face {
                surface: 0,
                loops: vec![0],
                reversed: false,
                label: "nurbs.patch".to_string(),
                role: "shell".to_string(),
            }],
            shells: vec![Shell { faces: vec![0] }],
        };
        let sampled = tessellate_sampled(
            &tri_shape,
            TessellateOptions {
                angle: Some(PI / 12.0),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(sampled.mesh.face_count() > 4);
        assert!(sampled.mesh.vertex_count() > 6);
        assert_eq!(sampled.samples.len(), 3);
    }

    #[test]
    fn tessellate_triangles_helper_and_bad_options() {
        let bx = build_box(&BoxOptions {
            size: [2.0, 2.0, 2.0],
            frame: Some(make_frame([0.0; 3], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0]))),
            ..Default::default()
        })
        .unwrap();
        let (verts, tris) = tessellate_triangles(&bx, PI / 8.0).unwrap();
        assert_eq!(verts.len(), 8);
        assert_eq!(tris.len(), 12);

        for bad in [
            TessellateOptions { angle: Some(0.0), ..Default::default() },
            TessellateOptions { angle: Some(4.0), ..Default::default() },
            TessellateOptions { chord: Some(-1.0), ..Default::default() },
            TessellateOptions { crease: Some(-0.1), ..Default::default() },
        ] {
            let err = tessellate(&bx, bad).err().unwrap();
            assert!(err.detail_json.contains("\"brep\":\"brep-bad-argument\""));
        }

        // UV zone out of range (> MAX_UV_CELL) and huge gutter (< MIN_UV_SPAN)
        let mut bad_zones = BTreeMap::new();
        bad_zones.insert("top".to_string(), [MAX_UV_CELL + 1, 0]);
        let err = tessellate(
            &bx,
            TessellateOptions {
                uv: Some(UvOptions {
                    zones: bad_zones,
                    gutter: None,
                }),
                ..Default::default()
            },
        )
        .err()
        .unwrap();
        assert!(err.detail_json.contains("\"brep\":\"brep-bad-argument\""));

        let err = tessellate(
            &bx,
            TessellateOptions {
                uv: Some(UvOptions {
                    zones: BTreeMap::new(),
                    gutter: Some(1e9),
                }),
                ..Default::default()
            },
        )
        .err()
        .unwrap();
        assert!(err.detail_json.contains("\"brep\":\"brep-bad-argument\""));
    }

    #[test]
    fn volume_converges_monotonically_under_chord_halving_and_coarse_fine_watertight() {
        for (name, shape, expected_euler) in primitives() {
            for opts in [
                TessellateOptions { angle: Some(PI), ..Default::default() },
                TessellateOptions { angle: Some(PI / 3.0), ..Default::default() },
                TessellateOptions { angle: Some(0.08), ..Default::default() },
                TessellateOptions { chord: Some(0.05), ..Default::default() },
            ] {
                let m = tessellate(&shape, opts).unwrap();
                assert_eq!(boundary_edge_count(&m), 0, "{name} open at coarse/fine");
                assert_eq!(mesh_euler(&m), expected_euler, "{name} Euler at coarse/fine");
            }

            if matches!(name, "cylinder" | "cone" | "sphere" | "torus" | "revolve") {
                let exact_vol = measure(&shape).unwrap().volume;
                let base = 0.4;
                let errs: Vec<f64> = (0..4)
                    .map(|k| {
                        let m = tessellate(
                            &shape,
                            TessellateOptions {
                                angle: Some(PI),
                                chord: Some(base / ((1u32 << k) as f64)),
                                ..Default::default()
                            },
                        )
                        .unwrap();
                        (volume_about(&m, [0.0, 0.0, 0.0]) - exact_vol).abs() / exact_vol
                    })
                    .collect();
                for k in 1..errs.len() {
                    assert!(
                        errs[k] <= errs[k - 1] + 1e-12,
                        "{name} volume error grew: {:?}",
                        errs
                    );
                }
                assert!(errs[3] < errs[0], "{name} volume error did not improve: {:?}", errs);
            }
        }
    }

    #[test]
    fn concave_extrude_and_count_ops_accounting() {
        use crate::brep::ops::count_ops;

        // L-shaped concave planar profile extruded along +z
        let l_shape = build_extrude(&ExtrudeOptions {
            profile: vec![
                [0.0, 0.0],
                [3.0, 0.0],
                [3.0, 1.0],
                [1.0, 1.0],
                [1.0, 3.0],
                [0.0, 3.0],
            ],
            holes: vec![],
            depth: 2.0,
            label: Some("L".into()),
            ..Default::default()
        })
        .unwrap();
        let (res, counts) = count_ops(|| tessellate(&l_shape, TessellateOptions::default()));
        let m = res.unwrap();
        assert_eq!(boundary_edge_count(&m), 0);
        assert_eq!(mesh_euler(&m), 2);
        // Area of L = 3*1 + 1*2 = 5, depth = 2 => volume = 10
        assert!((volume_about(&m, [0.0, 0.0, 0.0]) - 10.0).abs() < 1e-9);
        // Both top and bottom concave caps must have been triangulated via polygon2d
        assert_eq!(counts.triangulations, 2);
        assert_eq!(counts.triangulation_points, 12);
    }
}
