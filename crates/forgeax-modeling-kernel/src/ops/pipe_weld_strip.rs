//! Rolling-ball kernel (`weld-ball`), exact contact-curve surface cutter (`weld-cut`),
//! and rolling-ball fillet strip (`weld-strip`) for hard-joint pipe network welds.
//!
//! Direct Rust port of `packages/modeling/src/weld-ball.ts`, `weld-cut.ts`, and `weld-strip.ts`.

use std::collections::{BTreeSet, BTreeMap};

use crate::bake::full_cage::json_escape;
use crate::mesh::dmath::{atan2, cos, sin};
use crate::mesh::geom::{add, cross, dot, newell, normalize, scale, sub, Vec3};
use crate::mesh::rewrite::remove_isolated_vertices;
use crate::mesh::{EditMesh, FACE_EDGE_ROUND, NONE};
use crate::ops::packet::OpError;
use crate::ops::pipe_weld::{json_obj, kernel_err_to_op, refuse};

const TAU: f64 = 6.283185307179586;

#[inline]
fn hypot3(x: f64, y: f64, z: f64) -> f64 {
    (x * x + y * y + z * z).sqrt()
}

#[inline]
fn wrap_tau(a: f64) -> f64 {
    let r = a % TAU;
    if r < 0.0 {
        r + TAU
    } else {
        r
    }
}

#[inline]
fn lerp3(a: Vec3, b: Vec3, t: f64) -> Vec3 {
    [
        a[0] + (b[0] - a[0]) * t,
        a[1] + (b[1] - a[1]) * t,
        a[2] + (b[2] - a[2]) * t,
    ]
}

// ============================================================================================
// Section 1: Rolling-ball kernel (`weld-ball.ts`)
// ============================================================================================

#[derive(Debug, Clone, Copy)]
pub(crate) struct BallCylinder {
    pub origin: Vec3,
    pub axis: Vec3,
    pub radius: f64,
}

#[derive(Debug, Clone, Copy)]
#[allow(dead_code)]
pub(crate) struct BallSphere {
    pub centre: Vec3,
    pub radius: f64,
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct BallStation {
    pub centre: Vec3,
    pub contact_a: Vec3,
    pub contact_b: Vec3,
}

const MIN_STATIONS: usize = 16;
const MAX_STATIONS: usize = 512;

pub(crate) fn axis_frame(axis: Vec3) -> (Vec3, Vec3) {
    let helper = if axis[0].abs() < 0.9 {
        [1.0, 0.0, 0.0]
    } else {
        [0.0, 1.0, 0.0]
    };
    let e1 = normalize(cross(axis, helper));
    (e1, cross(axis, e1))
}

#[inline]
fn on_axis(p: Vec3, c: &BallCylinder) -> Vec3 {
    add(c.origin, scale(c.axis, dot(sub(p, c.origin), c.axis)))
}

fn touch_cylinder(p: Vec3, c: &BallCylinder) -> Vec3 {
    let from = on_axis(p, c);
    let d = sub(p, from);
    add(from, scale(d, c.radius / hypot3(d[0], d[1], d[2])))
}

#[allow(dead_code)]
fn touch_sphere(p: Vec3, s: &BallSphere) -> Vec3 {
    let d = sub(p, s.centre);
    add(s.centre, scale(d, s.radius / hypot3(d[0], d[1], d[2])))
}

pub(crate) fn station_count(radius: f64, rho: f64) -> usize {
    let n = ((TAU * (radius + rho)) / (0.5 * rho)).ceil();
    if !n.is_finite() || n >= (MAX_STATIONS as f64) {
        MAX_STATIONS
    } else if n <= (MIN_STATIONS as f64) {
        MIN_STATIONS
    } else {
        n as usize
    }
}

pub(crate) fn cylinder_pair_station(
    a: &BallCylinder,
    b: &BallCylinder,
    rho: f64,
    theta: f64,
    side: f64,
) -> Option<BallStation> {
    let (e1, e2) = axis_frame(b.axis);
    let ring = scale(
        add(scale(e1, cos(theta)), scale(e2, sin(theta))),
        b.radius + rho,
    );
    let p0 = add(b.origin, ring);
    let u = sub(b.axis, scale(a.axis, dot(b.axis, a.axis)));
    let w = sub(
        sub(p0, a.origin),
        scale(a.axis, dot(sub(p0, a.origin), a.axis)),
    );
    let qa = dot(u, u);
    if qa < 1e-12 {
        return None;
    }
    let qb = 2.0 * dot(u, w);
    let reach = a.radius + rho;
    let disc = qb * qb - 4.0 * qa * (dot(w, w) - reach * reach);
    if disc < 0.0 {
        return None;
    }
    let t = (-qb + side * disc.sqrt()) / (2.0 * qa);
    let centre = add(p0, scale(b.axis, t));
    Some(BallStation {
        centre,
        contact_a: touch_cylinder(centre, a),
        contact_b: touch_cylinder(centre, b),
    })
}

#[allow(dead_code)]
pub(crate) fn cylinder_sphere_station(
    cylinder: &BallCylinder,
    sphere: &BallSphere,
    rho: f64,
    theta: f64,
    side: f64,
) -> Option<BallStation> {
    let radial = cylinder.radius + rho;
    let reach = sphere.radius + rho;
    let sq = reach * reach - radial * radial;
    if sq < 0.0 {
        return None;
    }
    let foot = on_axis(sphere.centre, cylinder);
    let (e1, e2) = axis_frame(cylinder.axis);
    let ring = scale(add(scale(e1, cos(theta)), scale(e2, sin(theta))), radial);
    let centre = add(add(foot, scale(cylinder.axis, side * sq.sqrt())), ring);
    Some(BallStation {
        centre,
        contact_a: touch_cylinder(centre, cylinder),
        contact_b: touch_sphere(centre, sphere),
    })
}

// ============================================================================================
// Section 2: Exact contact-curve surface cutter (`weld-cut.ts`)
// ============================================================================================

const BISECTIONS: usize = 48;
const ROOT_MARGIN: f64 = 0.02;
const REFINE_DEPTH: usize = 5;
const GRADIENT_STEP: f64 = 1e-5;
const SCAN_STEPS: usize = 60;
const SCAN_RANGE: f64 = 3.0;

struct Chart {
    origin: Vec3,
    axis: Vec3,
    e1: Vec3,
    e2: Vec3,
}

impl Chart {
    fn about(c: &BallCylinder) -> Self {
        let (e1, e2) = axis_frame(c.axis);
        Self {
            origin: c.origin,
            axis: c.axis,
            e1,
            e2,
        }
    }

    #[inline]
    fn angle(&self, p: Vec3) -> f64 {
        let w = sub(p, self.origin);
        wrap_tau(atan2(dot(w, self.e2), dot(w, self.e1)))
    }

    #[inline]
    fn height(&self, p: Vec3) -> f64 {
        dot(sub(p, self.origin), self.axis)
    }
}

enum ContactField {
    Host {
        host_chart: Chart,
        key_chart: Chart,
        host_radius: f64,
        u0: f64,
        a0: f64,
        poly: Vec<[f64; 2]>,
        keys: Vec<f64>,
    },
    Branch {
        chart: Chart,
        keys: Vec<f64>,
        heights: Vec<f64>,
    },
}

impl ContactField {
    fn value(&self, p: Vec3) -> f64 {
        match self {
            ContactField::Host {
                host_chart,
                host_radius,
                u0,
                a0,
                poly,
                keys,
                ..
            } => {
                let mut d = host_chart.angle(p) - *a0;
                if d > TAU / 2.0 {
                    d -= TAU;
                }
                if d < -TAU / 2.0 {
                    d += TAU;
                }
                let x = host_chart.height(p) - *u0;
                let y = host_radius * d;
                let a = wrap_tau(atan2(y, x));
                let i = bracket(keys, a);
                let j = (i + 1) % poly.len();
                let [px, py] = poly[i];
                let [qx, qy] = poly[j];
                let dx = cos(a);
                let dy = sin(a);
                let ex = qx - px;
                let ey = qy - py;
                let denom = ex * dy - ey * dx;
                let s = if denom.abs() < 1e-18 {
                    0.0
                } else {
                    -(px * dy - py * dx) / denom
                };
                let rx = px + s * ex;
                let ry = py + s * ey;
                rx * dx + ry * dy - (x * dx + y * dy)
            }
            ContactField::Branch {
                chart,
                keys,
                heights,
            } => {
                let a = chart.angle(p);
                let i = bracket(keys, a);
                let j = (i + 1) % keys.len();
                let ka = keys[i];
                let mut kb = keys[j];
                if kb <= ka {
                    kb += TAU;
                }
                let t = (if a < ka { a + TAU - ka } else { a - ka }) / (kb - ka);
                let h = heights[i] * (1.0 - t) + heights[j] * t;
                h - chart.height(p)
            }
        }
    }

    fn key(&self, p: Vec3) -> f64 {
        match self {
            ContactField::Host { key_chart, .. } => key_chart.angle(p),
            ContactField::Branch { chart, .. } => chart.angle(p),
        }
    }
}

fn rotated_ascending(keys: &[f64]) -> Option<Vec<usize>> {
    if keys.is_empty() {
        return None;
    }
    let mut first = 0usize;
    for i in 1..keys.len() {
        if keys[i] < keys[first] {
            first = i;
        }
    }
    let order: Vec<usize> = (0..keys.len()).map(|i| (first + i) % keys.len()).collect();
    for i in 1..order.len() {
        if keys[order[i]] <= keys[order[i - 1]] {
            return None;
        }
    }
    Some(order)
}

fn ascending_order(keys: &[f64]) -> Option<Vec<usize>> {
    if let Some(fwd) = rotated_ascending(keys) {
        return Some(fwd);
    }
    let rev: Vec<f64> = keys.iter().rev().copied().collect();
    let bwd = rotated_ascending(&rev)?;
    Some(bwd.into_iter().map(|i| keys.len() - 1 - i).collect())
}

fn bracket(xs: &[f64], x: f64) -> usize {
    let mut lo = 0usize;
    let mut hi = xs.len();
    while hi - lo > 1 {
        let mid = (lo + hi) >> 1;
        if xs[mid] <= x {
            lo = mid;
        } else {
            hi = mid;
        }
    }
    if xs[0] <= x {
        lo
    } else {
        xs.len() - 1
    }
}

fn cut_fail(why: &str, detail_fields: &[(&str, String)]) -> OpError {
    let mut all = Vec::with_capacity(detail_fields.len() + 2);
    all.push(("reason", json_escape("weld-cut")));
    all.push(("why", json_escape(why)));
    for (k, v) in detail_fields {
        all.push((*k, v.clone()));
    }
    OpError::precondition("the contact polyline cuts the tube faces into one band")
        .with_detail(json_obj(&all))
        .with_hint("the analytic cut did not fit; the caller falls back to the bevel fillet")
}

fn host_field(
    host: &BallCylinder,
    key_axis: &BallCylinder,
    points: &[Vec3],
) -> Result<ContactField, OpError> {
    if points.len() < 3 {
        return Err(cut_fail("few-points", &[("points", points.len().to_string())]));
    }
    let host_chart = Chart::about(host);
    let key_chart = Chart::about(key_axis);
    let mut centroid = [0.0; 3];
    let inv = 1.0 / (points.len() as f64);
    for &p in points {
        centroid = add(centroid, scale(p, inv));
    }
    let u0 = host_chart.height(centroid);
    let a0 = host_chart.angle(centroid);
    let pts: Vec<[f64; 2]> = points
        .iter()
        .map(|&p| {
            let mut d = host_chart.angle(p) - a0;
            if d > TAU / 2.0 {
                d -= TAU;
            }
            if d < -TAU / 2.0 {
                d += TAU;
            }
            [host_chart.height(p) - u0, host.radius * d]
        })
        .collect();
    let angles: Vec<f64> = pts.iter().map(|&[x, y]| wrap_tau(atan2(y, x))).collect();
    let Some(order) = ascending_order(&angles) else {
        return Err(cut_fail("not-star-shaped", &[]));
    };
    let poly = order.iter().map(|&i| pts[i]).collect();
    let keys = order.iter().map(|&i| angles[i]).collect();
    Ok(ContactField::Host {
        host_chart,
        key_chart,
        host_radius: host.radius,
        u0,
        a0,
        poly,
        keys,
    })
}

fn branch_field(branch: &BallCylinder, points: &[Vec3]) -> Result<ContactField, OpError> {
    if points.len() < 3 {
        return Err(cut_fail("few-points", &[("points", points.len().to_string())]));
    }
    let chart = Chart::about(branch);
    let angles: Vec<f64> = points.iter().map(|&p| chart.angle(p)).collect();
    let Some(order) = ascending_order(&angles) else {
        return Err(cut_fail("not-star-shaped", &[]));
    };
    let keys = order.iter().map(|&i| angles[i]).collect();
    let heights = order.iter().map(|&i| chart.height(points[i])).collect();
    Ok(ContactField::Branch {
        chart,
        keys,
        heights,
    })
}

fn root_along(field: &ContactField, shift: f64, a: Vec3, b: Vec3, positive_at_a: bool) -> f64 {
    let mut lo = 0.0;
    let mut hi = 1.0;
    for _ in 0..BISECTIONS {
        let mid = (lo + hi) * 0.5;
        let positive = (field.value(lerp3(a, b, mid)) + shift) > 0.0;
        if positive == positive_at_a {
            lo = mid;
        } else {
            hi = mid;
        }
    }
    let t = (lo + hi) * 0.5;
    t.clamp(ROOT_MARGIN, 1.0 - ROOT_MARGIN)
}

#[derive(Clone)]
struct FaceAttrs {
    material: i32,
    label: i32,
    role: i32,
    flags: u8,
    tags: Vec<u32>,
}

fn attrs_of(mesh: &EditMesh, f: i32) -> FaceAttrs {
    let fu = f as usize;
    let w = mesh.tag_words;
    FaceAttrs {
        material: mesh.f_material[fu],
        label: mesh.f_label[fu],
        role: mesh.f_role[fu],
        flags: mesh.f_flags[fu],
        tags: mesh.f_tags[fu * w..(fu + 1) * w].to_vec(),
    }
}

fn apply_attrs(mesh: &mut EditMesh, f: i32, a: &FaceAttrs) {
    let fu = f as usize;
    mesh.f_material[fu] = a.material;
    mesh.f_label[fu] = a.label;
    mesh.f_role[fu] = a.role;
    mesh.f_flags[fu] = a.flags;
    let w = mesh.tag_words;
    for (idx, &word) in a.tags.iter().enumerate() {
        if idx < w {
            mesh.f_tags[fu * w + idx] = word;
        }
    }
}

#[derive(Clone, Copy)]
struct RingEntry {
    v: i32,
    pos: bool,
    cut: bool,
}

struct SplitPiece {
    loop_verts: Vec<i32>,
    band: bool,
}

fn split_ring(
    ring: &[RingEntry],
    crossings: &[usize],
    path: &[i32],
) -> (Vec<SplitPiece>, Vec<[i32; 2]>) {
    let n = ring.len();
    let take = |from: usize, to: usize| -> Vec<i32> {
        let mut out = Vec::new();
        let mut i = from;
        loop {
            out.push(ring[i].v);
            if i == to {
                break;
            }
            i = (i + 1) % n;
        }
        out
    };
    let mut probe = (crossings[0] + 1) % n;
    while ring[probe].cut {
        probe = (probe + 1) % n;
    }
    let side = ring[probe].pos;
    let mut polygons = Vec::new();
    let mut chords = Vec::new();
    let k = crossings.len();
    if k == 2 {
        let c0 = crossings[0];
        let c1 = crossings[1];
        let mut line = Vec::with_capacity(path.len() + 2);
        line.push(ring[c0].v);
        line.extend_from_slice(path);
        line.push(ring[c1].v);
        for i in 0..(line.len() - 1) {
            chords.push([line[i], line[i + 1]]);
        }
        let mut p1 = take(c0, c1);
        p1.extend(path.iter().rev().copied());
        polygons.push(SplitPiece {
            loop_verts: p1,
            band: side,
        });
        let mut p2 = take(c1, c0);
        p2.extend_from_slice(path);
        polygons.push(SplitPiece {
            loop_verts: p2,
            band: !side,
        });
        return (polygons, chords);
    }
    let mut middle = Vec::new();
    for q in (0..k).step_by(2) {
        let c0 = crossings[q];
        let c1 = crossings[q + 1];
        polygons.push(SplitPiece {
            loop_verts: take(c0, c1),
            band: side,
        });
        chords.push([ring[c0].v, ring[c1].v]);
        middle.extend(take(c1, crossings[(q + 2) % k]));
    }
    polygons.push(SplitPiece {
        loop_verts: middle,
        band: !side,
    });
    (polygons, chords)
}

fn walk_loop(chords: &[[i32; 2]]) -> Option<Vec<i32>> {
    let mut next: BTreeMap<i32, Vec<i32>> = BTreeMap::new();
    for &[a, b] in chords {
        next.entry(a).or_default().push(b);
        next.entry(b).or_default().push(a);
    }
    if next.is_empty() || next.values().any(|list| list.len() != 2) {
        return None;
    }
    let start = *next.keys().min()?;
    let mut loop_verts = vec![start];
    let mut prev = start;
    let mut at = next[&start][0];
    while at != start {
        loop_verts.push(at);
        let pair = &next[&at];
        let step = if pair[0] == prev { pair[1] } else { pair[0] };
        prev = at;
        at = step;
        if loop_verts.len() > next.len() {
            return None;
        }
    }
    if loop_verts.len() == next.len() {
        Some(loop_verts)
    } else {
        None
    }
}

fn field_gap(field: &ContactField, shift: f64, p: Vec3) -> f64 {
    let f = field.value(p) + shift;
    let mut g2 = 0.0;
    for axis in 0..3 {
        let mut lo = p;
        let mut hi = p;
        lo[axis] -= GRADIENT_STEP;
        hi[axis] += GRADIENT_STEP;
        let d = ((field.value(hi) + shift) - (field.value(lo) + shift)) / (2.0 * GRADIENT_STEP);
        g2 += d * d;
    }
    if g2 > 0.0 {
        f.abs() / g2.sqrt()
    } else {
        f.abs()
    }
}

fn inside_face(ps: &[Vec3], normal: Vec3, q: Vec3) -> bool {
    let nx = normal[0].abs();
    let ny = normal[1].abs();
    let nz = normal[2].abs();
    let ax = if nx >= ny && nx >= nz {
        0
    } else if ny >= nz {
        1
    } else {
        2
    };
    let u = (ax + 1) % 3;
    let w = (ax + 2) % 3;
    let mut inside = false;
    let n = ps.len();
    let mut j = n - 1;
    for i in 0..n {
        let a = ps[i];
        let b = ps[j];
        let (au, aw, bu, bw, qu, qw) = (a[u], a[w], b[u], b[w], q[u], q[w]);
        if (aw > qw) != (bw > qw) && qu < ((bu - au) * (qw - aw)) / (bw - aw) + au {
            inside = !inside;
        }
        j = i;
    }
    inside
}

fn refine_path(
    field: &ContactField,
    shift: f64,
    ps: &[Vec3],
    a: Vec3,
    b: Vec3,
    max_deviation: f64,
    depth: usize,
) -> Vec<Vec3> {
    let mid = lerp3(a, b, 0.5);
    if depth >= REFINE_DEPTH || field_gap(field, shift, mid) <= max_deviation {
        return Vec::new();
    }
    let normal = normalize(newell(ps));
    let chord = sub(b, a);
    let len = dot(chord, chord).sqrt();
    if !(len > 0.0) {
        return Vec::new();
    }
    let side = normalize(cross(normal, chord));
    let mut hit: Option<Vec3> = None;
    'scan: for step in 1..=SCAN_STEPS {
        for dir in [1.0, -1.0] {
            let near = add(
                mid,
                scale(
                    side,
                    (dir * len * SCAN_RANGE * ((step - 1) as f64)) / (SCAN_STEPS as f64),
                ),
            );
            let far = add(
                mid,
                scale(
                    side,
                    (dir * len * SCAN_RANGE * (step as f64)) / (SCAN_STEPS as f64),
                ),
            );
            let lo_pos = (field.value(near) + shift) > 0.0;
            if ((field.value(far) + shift) > 0.0) == lo_pos {
                continue;
            }
            let mut lo = near;
            let mut hi = far;
            for _ in 0..BISECTIONS {
                let m = lerp3(lo, hi, 0.5);
                if ((field.value(m) + shift) > 0.0) == lo_pos {
                    lo = m;
                } else {
                    hi = m;
                }
            }
            let cand = lerp3(lo, hi, 0.5);
            if inside_face(ps, normal, cand) {
                hit = Some(cand);
                break 'scan;
            }
        }
    }
    let Some(hit) = hit else {
        return Vec::new();
    };
    let turn = |x: Vec3, y: Vec3| -> f64 {
        let d = field.key(y) - field.key(x);
        if d > TAU / 2.0 {
            d - TAU
        } else if d < -TAU / 2.0 {
            d + TAU
        } else {
            d
        }
    };
    let whole = turn(a, b);
    let first = turn(a, hit);
    let second = turn(hit, b);
    if first * whole <= 0.0 || second * whole <= 0.0 {
        return Vec::new();
    }
    let short = 0.02 * len;
    let da = sub(hit, a);
    let db = sub(hit, b);
    if dot(da, da) < short * short || dot(db, db) < short * short {
        return Vec::new();
    }
    let mut out = refine_path(field, shift, ps, a, hit, max_deviation, depth + 1);
    out.push(hit);
    out.extend(refine_path(
        field,
        shift,
        ps,
        hit,
        b,
        max_deviation,
        depth + 1,
    ));
    out
}

struct FieldCut {
    loop_verts: Vec<i32>,
    keys: Vec<f64>,
    band: Vec<i32>,
    rest: Vec<i32>,
    deviation: f64,
    shift: f64,
}

enum CutAttempt {
    Ok { cut: FieldCut, work: EditMesh },
    Err { error: OpError, need: Option<f64> },
}

fn cut_attempt(
    mesh: &EditMesh,
    faces: &[i32],
    field: &ContactField,
    shift: f64,
    max_deviation: f64,
    margin: f64,
) -> CutAttempt {
    let in_set: BTreeSet<i32> = faces.iter().copied().collect();
    let mut work = mesh.clone();
    let mut positive: BTreeMap<i32, bool> = BTreeMap::new();
    let mut sign_of = |w: &EditMesh, v: i32| -> bool {
        *positive
            .entry(v)
            .or_insert_with(|| (field.value(w.position(v)) + shift) > 0.0)
    };

    let mut cut_vertex: BTreeMap<i32, i32> = BTreeMap::new();
    for &f in faces {
        for h in work.face_halves(f) {
            let e = h >> 1;
            if cut_vertex.contains_key(&e) {
                continue;
            }
            let [a, b] = work.edge_vertices(e);
            let sa = sign_of(&work, a);
            let sb = sign_of(&work, b);
            if sa == sb {
                continue;
            }
            let other = work.h_face[(h ^ 1) as usize];
            if other == NONE || !in_set.contains(&other) {
                let low = field
                    .value(work.position(a))
                    .min(field.value(work.position(b)));
                return CutAttempt::Err {
                    error: cut_fail("open-border", &[("edge", e.to_string())]),
                    need: Some(margin - low),
                };
            }
            let pa = work.position(a);
            let pb = work.position(b);
            let t = root_along(field, shift, pa, pb, sa);
            let p = lerp3(pa, pb, t);
            match work.add_vertex(p[0], p[1], p[2]) {
                Ok(v) => {
                    cut_vertex.insert(e, v);
                }
                Err(err) => {
                    return CutAttempt::Err {
                        error: kernel_err_to_op(err),
                        need: None,
                    };
                }
            }
        }
    }
    if cut_vertex.is_empty() {
        return CutAttempt::Err {
            error: cut_fail("no-crossing", &[]),
            need: None,
        };
    }

    let mut touched: BTreeSet<i32> = BTreeSet::new();
    for &e in cut_vertex.keys() {
        touched.insert(work.h_face[(e * 2) as usize]);
        touched.insert(work.h_face[(e * 2 + 1) as usize]);
    }
    let order: Vec<i32> = touched.iter().copied().collect();
    let mut kept: BTreeMap<(i32, i32), u8> = BTreeMap::new();
    let edge_key_of = |a: i32, b: i32| if a < b { (a, b) } else { (b, a) };

    struct Rebuilt {
        source: FaceAttrs,
        loop_verts: Vec<i32>,
        band: bool,
    }
    let mut rebuilt: Vec<Rebuilt> = Vec::new();
    let mut chords: Vec<[i32; 2]> = Vec::new();
    for &f in &order {
        let mut ring: Vec<RingEntry> = Vec::new();
        let mut crossings: Vec<usize> = Vec::new();
        for h in work.face_halves(f) {
            let a = work.h_vert[h as usize];
            let b = work.h_vert[work.h_next[h as usize] as usize];
            let sa = sign_of(&work, a);
            ring.push(RingEntry {
                v: a,
                pos: sa,
                cut: false,
            });
            let flags = work.e_flags[(h >> 1) as usize];
            if let Some(&mid) = cut_vertex.get(&(h >> 1)) {
                crossings.push(ring.len());
                ring.push(RingEntry {
                    v: mid,
                    pos: false,
                    cut: true,
                });
                if flags != 0 {
                    kept.insert(edge_key_of(a, mid), flags);
                    kept.insert(edge_key_of(mid, b), flags);
                }
            } else if flags != 0 {
                kept.insert(edge_key_of(a, b), flags);
            }
        }
        if crossings.len() < 2 || crossings.len() % 2 != 0 {
            return CutAttempt::Err {
                error: cut_fail(
                    "face-parity",
                    &[
                        ("face", f.to_string()),
                        ("crossings", crossings.len().to_string()),
                    ],
                ),
                need: None,
            };
        }
        let mut path: Vec<i32> = Vec::new();
        if crossings.len() == 2 && max_deviation > 0.0 {
            let ps: Vec<Vec3> = ring.iter().map(|r| work.position(r.v)).collect();
            let pa = work.position(ring[crossings[0]].v);
            let pb = work.position(ring[crossings[1]].v);
            for q in refine_path(field, shift, &ps, pa, pb, max_deviation, 0) {
                match work.add_vertex(q[0], q[1], q[2]) {
                    Ok(v) => path.push(v),
                    Err(err) => {
                        return CutAttempt::Err {
                            error: kernel_err_to_op(err),
                            need: None,
                        };
                    }
                }
            }
        }
        let (pieces, f_chords) = split_ring(&ring, &crossings, &path);
        let source = attrs_of(&work, f);
        for p in pieces {
            rebuilt.push(Rebuilt {
                source: source.clone(),
                loop_verts: p.loop_verts,
                band: p.band,
            });
        }
        chords.extend(f_chords);
    }

    for &f in &order {
        work.remove_face(f);
    }
    let mut band = Vec::new();
    let mut rest = Vec::new();
    for piece in &rebuilt {
        let added = match work.add_face(&piece.loop_verts, piece.source.material) {
            Ok(fid) => fid,
            Err(err) => {
                return CutAttempt::Err {
                    error: kernel_err_to_op(err),
                    need: None,
                };
            }
        };
        apply_attrs(&mut work, added, &piece.source);
        if piece.band {
            band.push(added);
        } else {
            rest.push(added);
        }
        let m = piece.loop_verts.len();
        for i in 0..m {
            let a = piece.loop_verts[i];
            let b = piece.loop_verts[(i + 1) % m];
            if let Some(&flags) = kept.get(&edge_key_of(a, b)) {
                let h = work.find_half(a, b);
                if h != NONE {
                    work.e_flags[(h >> 1) as usize] = flags;
                }
            }
        }
    }
    for &f in faces {
        if touched.contains(&f) || !work.is_face_alive(f) {
            continue;
        }
        let first_v = work.h_vert[work.f_half[f as usize] as usize];
        if sign_of(&work, first_v) {
            band.push(f);
        } else {
            rest.push(f);
        }
    }

    let Some(cycle) = walk_loop(&chords) else {
        return CutAttempt::Err {
            error: cut_fail("not-one-loop", &[("chords", chords.len().to_string())]),
            need: None,
        };
    };
    let mut ids = cycle;
    let mut keys: Vec<f64> = ids.iter().map(|&v| field.key(work.position(v))).collect();
    let Some(mut sorted) = ascending_order(&keys) else {
        return CutAttempt::Err {
            error: cut_fail("keys-not-ascending", &[]),
            need: None,
        };
    };
    if keys.len() > 1 && keys[sorted[1]] < keys[sorted[0]] {
        ids.reverse();
        keys = ids.iter().map(|&v| field.key(work.position(v))).collect();
        match ascending_order(&keys) {
            Some(s) => sorted = s,
            None => {
                return CutAttempt::Err {
                    error: cut_fail("keys-not-ascending", &[]),
                    need: None,
                };
            }
        }
    }
    let mut deviation = 0.0f64;
    for &[a, b] in &chords {
        let m = lerp3(work.position(a), work.position(b), 0.5);
        deviation = deviation.max(field_gap(field, shift, m));
    }
    let loop_verts: Vec<i32> = sorted.iter().map(|&i| ids[i]).collect();
    let sorted_keys: Vec<f64> = sorted.iter().map(|&i| keys[i]).collect();
    CutAttempt::Ok {
        work,
        cut: FieldCut {
            loop_verts,
            keys: sorted_keys,
            band,
            rest,
            deviation,
            shift,
        },
    }
}

fn cut_along_field(
    mesh: &mut EditMesh,
    faces: &[i32],
    field: &ContactField,
    max_deviation: f64,
    max_shift: f64,
) -> Result<FieldCut, OpError> {
    let margin = max_shift / 8.0;
    let mut shift = 0.0;
    for _ in 0..8 {
        match cut_attempt(mesh, faces, field, shift, max_deviation, margin) {
            CutAttempt::Ok { cut, work } => {
                *mesh = work;
                return Ok(cut);
            }
            CutAttempt::Err { error, need } => {
                let Some(need) = need else {
                    return Err(error);
                };
                if !(shift + need > shift) || shift + need > max_shift {
                    return Err(error);
                }
                shift += need;
            }
        }
    }
    Err(cut_fail("shift-retries", &[]))
}

// ============================================================================================
// Section 3: Rolling-ball fillet strip (`weld-strip.ts`)
// ============================================================================================

const STRIP_CHORD: f64 = 0.05;
const STRIP_SHIFT: f64 = 1.0;

pub(crate) struct BallStripInput<'a> {
    pub host: &'a BallCylinder,
    pub branch: &'a BallCylinder,
    pub host_labels: &'a BTreeSet<i32>,
    pub branch_label: i32,
    pub weld_label: i32,
    pub weld_role: i32,
    pub rho: f64,
    pub segments: usize,
    pub snap: bool,
}

pub(crate) struct BallStripResult {
    pub faces: usize,
    pub deviation: f64,
    pub shift: f64,
}

struct Ordered {
    ids: Vec<i32>,
    keys: Vec<f64>,
}

#[inline]
fn signed_step(from: f64, to: f64) -> f64 {
    let d = wrap_tau(to - from);
    if d > TAU / 2.0 {
        d - TAU
    } else {
        d
    }
}

fn ascending_ordered(ids: &[i32], keys: &[f64]) -> Option<Ordered> {
    if keys.is_empty() {
        return None;
    }
    let mut first = 0usize;
    for i in 1..keys.len() {
        if keys[i] < keys[first] {
            first = i;
        }
    }
    let n = ids.len();
    let out_ids: Vec<i32> = (0..n).map(|i| ids[(first + i) % n]).collect();
    let out_keys: Vec<f64> = (0..n).map(|i| keys[(first + i) % n]).collect();
    for i in 1..n {
        if out_keys[i] <= out_keys[i - 1] {
            return None;
        }
    }
    Some(Ordered {
        ids: out_ids,
        keys: out_keys,
    })
}

fn unwrapped_keys(keys: &[f64], start: f64) -> Vec<f64> {
    let mut out = Vec::with_capacity(keys.len());
    let mut at = start + signed_step(start, keys[0]);
    out.push(at);
    for i in 1..keys.len() {
        at += wrap_tau(keys[i] - keys[i - 1]);
        out.push(at);
    }
    out
}

fn zipper(lo: &Ordered, up: &Ordered) -> Vec<Vec<i32>> {
    let n = lo.ids.len();
    let m = up.ids.len();
    let mut start = 0usize;
    let mut near = f64::INFINITY;
    for j in 0..m {
        let d = signed_step(lo.keys[0], up.keys[j]).abs();
        if d < near {
            near = d;
            start = j;
        }
    }
    let up_ids: Vec<i32> = (0..m).map(|j| up.ids[(start + j) % m]).collect();
    let up_keys: Vec<f64> = (0..m).map(|j| up.keys[(start + j) % m]).collect();
    let l = unwrapped_keys(&lo.keys, lo.keys[0]);
    let u = unwrapped_keys(&up_keys, lo.keys[0]);
    let lo_at = |i: usize| if i < n { l[i] } else { l[0] + TAU };
    let up_at = |j: usize| if j < m { u[j] } else { u[0] + TAU };
    let mut faces = Vec::with_capacity(n + m);
    let mut i = 0usize;
    let mut j = 0usize;
    while i < n || j < m {
        let advance_lo = i < n && (j >= m || lo_at(i + 1) <= up_at(j + 1));
        if advance_lo {
            faces.push(vec![lo.ids[i], lo.ids[(i + 1) % n], up_ids[j % m]]);
            i += 1;
        } else {
            faces.push(vec![lo.ids[i % n], up_ids[(j + 1) % m], up_ids[j % m]]);
            j += 1;
        }
    }
    faces
}

fn snap_onto(mesh: &mut EditMesh, loop_verts: &[i32], curve: &[Vec3]) {
    let m = curve.len();
    for &v in loop_verts {
        let p = mesh.position(v);
        let mut best = p;
        let mut best_d = f64::INFINITY;
        for i in 0..m {
            let a = curve[i];
            let b = curve[(i + 1) % m];
            let ab = sub(b, a);
            let len = dot(ab, ab);
            let t = if len < 1e-18 {
                0.0
            } else {
                (dot(sub(p, a), ab) / len).clamp(0.0, 1.0)
            };
            let q = add(a, scale(ab, t));
            let w = sub(p, q);
            let d = dot(w, w);
            if d < best_d {
                best_d = d;
                best = q;
            }
        }
        mesh.set_position(v, best[0], best[1], best[2]);
    }
}

fn ball_arc_point(s: &BallStation, rho: f64, t: f64) -> Vec3 {
    let da = normalize(sub(s.contact_a, s.centre));
    let db = normalize(sub(s.contact_b, s.centre));
    let cr = cross(da, db);
    let phi = atan2(dot(cr, cr).sqrt(), dot(da, db));
    let k = sin(phi);
    let d = if k < 1e-9 {
        da
    } else {
        add(
            scale(da, sin((1.0 - t) * phi) / k),
            scale(db, sin(t * phi) / k),
        )
    };
    add(s.centre, scale(d, rho))
}

pub(crate) fn ball_strip(
    mesh: &mut EditMesh,
    input: &BallStripInput<'_>,
) -> Result<BallStripResult, (String, OpError)> {
    let fail = |why: &str| -> (String, OpError) {
        (
            why.to_string(),
            refuse(
                "the rolling-ball strip fits the joint",
                "weld-ball",
                &[("why", json_escape(why))],
                Some("the analytic strip did not fit this joint"),
            ),
        )
    };
    let count = station_count(input.branch.radius, input.rho);
    let mut stations = Vec::with_capacity(count);
    for i in 0..count {
        let theta = (TAU * ((i as f64) + 0.5)) / (count as f64);
        let Some(s) = cylinder_pair_station(input.host, input.branch, input.rho, theta, 1.0) else {
            return Err(fail("no-ball"));
        };
        stations.push(s);
    }
    let contacts_a: Vec<Vec3> = stations.iter().map(|s| s.contact_a).collect();
    let contacts_b: Vec<Vec3> = stations.iter().map(|s| s.contact_b).collect();
    let hf = host_field(input.host, input.branch, &contacts_a).map_err(|_| fail("host-field"))?;
    let bf = branch_field(input.branch, &contacts_b).map_err(|_| fail("branch-field"))?;

    let max_dev = STRIP_CHORD * input.rho;
    let max_shift = STRIP_SHIFT * input.rho;
    let host_faces: Vec<i32> = mesh
        .faces()
        .into_iter()
        .filter(|&f| input.host_labels.contains(&mesh.f_label[f as usize]))
        .collect();
    let cut_host = cut_along_field(mesh, &host_faces, &hf, max_dev, max_shift)
        .map_err(|_| fail("cut-host"))?;
    let branch_faces: Vec<i32> = mesh
        .faces()
        .into_iter()
        .filter(|&f| mesh.f_label[f as usize] == input.branch_label)
        .collect();
    let cut_branch = cut_along_field(mesh, &branch_faces, &bf, max_dev, max_shift)
        .map_err(|_| fail("cut-branch"))?;

    let sample_f = cut_host
        .band
        .first()
        .or_else(|| cut_host.rest.first())
        .copied()
        .unwrap_or(0);
    let material = mesh.f_material[sample_f as usize];

    let mut touched: BTreeSet<i32> = BTreeSet::new();
    for &f in cut_host.band.iter().chain(cut_branch.band.iter()) {
        for v in mesh.face_vertices(f) {
            touched.insert(v);
        }
        mesh.remove_face(f);
    }
    remove_isolated_vertices(mesh, touched.into_iter().collect());

    if input.snap {
        snap_onto(mesh, &cut_host.loop_verts, &contacts_a);
        snap_onto(mesh, &cut_branch.loop_verts, &contacts_b);
    }

    let host_side = Ordered {
        ids: cut_host.loop_verts,
        keys: cut_host.keys,
    };
    let branch_side = Ordered {
        ids: cut_branch.loop_verts,
        keys: cut_branch.keys,
    };
    let (e1, e2) = axis_frame(input.branch.axis);
    let angle_about = |p: Vec3| -> f64 {
        let w = sub(p, input.branch.origin);
        wrap_tau(atan2(dot(w, e2), dot(w, e1)))
    };

    let mut rows: Vec<Vec<i32>> = Vec::with_capacity(input.segments.saturating_sub(1));
    for r in 1..input.segments {
        let t = (r as f64) / (input.segments as f64);
        let mut row = Vec::with_capacity(stations.len());
        for s in &stations {
            let p = ball_arc_point(s, input.rho, t);
            let v = mesh
                .add_vertex(p[0], p[1], p[2])
                .map_err(|e| ("add-vertex".to_string(), kernel_err_to_op(e)))?;
            row.push(v);
        }
        rows.push(row);
    }

    let mut loops: Vec<Vec<i32>> = Vec::new();
    if input.segments == 1 {
        loops.extend(zipper(&host_side, &branch_side));
    } else {
        let near = &rows[0];
        let far = &rows[rows.len() - 1];
        let keys_a: Vec<f64> = stations.iter().map(|s| angle_about(s.contact_a)).collect();
        let keys_b: Vec<f64> = stations.iter().map(|s| angle_about(s.contact_b)).collect();
        let Some(near_host) = ascending_ordered(near, &keys_a) else {
            return Err(fail("station-keys"));
        };
        let Some(near_branch) = ascending_ordered(far, &keys_b) else {
            return Err(fail("station-keys"));
        };
        loops.extend(zipper(&host_side, &near_host));
        for r in 0..(rows.len() - 1) {
            let lo = &rows[r];
            let up = &rows[r + 1];
            let n = lo.len();
            for k in 0..n {
                let k1 = (k + 1) % n;
                loops.push(vec![lo[k], lo[k1], up[k1], up[k]]);
            }
        }
        loops.extend(zipper(&near_branch, &branch_side));
    }

    let a = host_side.ids[0];
    let b = host_side.ids[1];
    let h = mesh.find_half(a, b);
    let reversed = h != NONE && mesh.h_face[h as usize] != NONE;
    for mut lp in loops.clone() {
        if reversed {
            lp.reverse();
        }
        let added = mesh
            .add_face(&lp, material)
            .map_err(|e| ("add-face".to_string(), kernel_err_to_op(e)))?;
        let fu = added as usize;
        mesh.f_label[fu] = input.weld_label;
        mesh.f_role[fu] = input.weld_role;
        mesh.f_flags[fu] |= FACE_EDGE_ROUND;
    }
    if mesh.edges().into_iter().any(|e| mesh.is_boundary_edge(e)) {
        return Err(fail("open"));
    }
    Ok(BallStripResult {
        faces: loops.len(),
        deviation: cut_host.deviation.max(cut_branch.deviation) / input.rho,
        shift: cut_host.shift.max(cut_branch.shift) / input.rho,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mesh::geom::length;

    #[test]
    fn cylinder_pair_station_matches_closed_form() {
        let a = BallCylinder {
            origin: [0.0, 0.0, 0.0],
            axis: [1.0, 0.0, 0.0],
            radius: 0.1,
        };
        let b = BallCylinder {
            origin: [0.0, 0.0, 0.0],
            axis: [0.0, 1.0, 0.0],
            radius: 0.07,
        };
        let rho = 0.03;
        let s = cylinder_pair_station(&a, &b, rho, 0.0, 1.0).unwrap();
        assert!((s.centre[2].abs() - (b.radius + rho)).abs() < 1e-12);
        let expected_y = ((a.radius + rho).powi(2) - (b.radius + rho).powi(2)).sqrt();
        assert!((s.centre[1] - expected_y).abs() < 1e-12);
        assert!((length(sub(s.centre, s.contact_a)) - rho).abs() < 1e-12);
        assert!((length(sub(s.centre, s.contact_b)) - rho).abs() < 1e-12);
    }

    #[test]
    fn cylinder_sphere_station_matches_closed_form() {
        let sp = BallSphere {
            centre: [0.0, 0.0, 0.0],
            radius: 0.15,
        };
        let cyl = BallCylinder {
            origin: [0.0, 0.0, 0.0],
            axis: [0.0, 1.0, 0.0],
            radius: 0.07,
        };
        let rho = 0.03;
        let h = ((0.15_f64 + rho).powi(2) - (0.07_f64 + rho).powi(2)).sqrt();
        let s = cylinder_sphere_station(&cyl, &sp, rho, 0.5, 1.0).unwrap();
        assert!((s.centre[1] - h).abs() < 1e-12);
        assert!((length(sub(s.centre, s.contact_b)) - rho).abs() < 1e-12);
    }

    #[test]
    fn station_count_clamps_deterministically() {
        assert!(station_count(0.07, 0.03) >= 16);
        assert_eq!(station_count(0.07, 1e-9), 512);
        assert_eq!(station_count(1e-9, 1.0), 16);
    }
}
