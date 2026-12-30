//! Closed-form Catmull-Clark limit surface evaluation (`subdivision_limit`) and
//! `snapToLimit` operator over `EditMesh`, matching `@forgeax/engine-modeling`'s
//! `subd-limit.ts` bit-for-bit (Shewchuk `exact_sum`, DeRose semi-sharp one-ring
//! refinement, Halstead tangent cross product).

use crate::error::json_escape;
use crate::dmath::{cos, hypot3, sin};
use crate::mesh::geom::Vec3;
use crate::mesh::rewrite::flag_sharpness_with_fallback;
use crate::mesh::{EditMesh, NONE};
use crate::ops::packet::{json_f64, BinReader, OpError, OpPacketResult, OpReportPacket};
use crate::ops::soft::OpBudget;

const UNITS_PER_CORNER: usize = 24;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LimitKind {
    Smooth,
    Crease,
    Corner,
}

impl LimitKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Smooth => "smooth",
            Self::Crease => "crease",
            Self::Corner => "corner",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LimitBoundary {
    EdgeOnly,
    EdgeAndCorner,
}

/// Limit positions, normals, classifications, and valences in ascending vertex-id order.
#[derive(Debug, Clone)]
pub struct LimitSurface {
    pub vertices: Vec<i32>,
    pub position: Vec<f64>,
    pub normal: Vec<f64>,
    pub kind: Vec<LimitKind>,
    pub valence: Vec<i32>,
}

/// Correctly rounded sum of `terms`, independent of order (Shewchuk partials).
pub fn exact_sum(terms: &[f64]) -> f64 {
    let mut partials: Vec<f64> = Vec::new();
    for &term in terms {
        let mut x = term;
        let mut used = 0usize;
        for i in 0..partials.len() {
            let mut y = partials[i];
            if x.abs() < y.abs() {
                std::mem::swap(&mut x, &mut y);
            }
            let hi = x + y;
            let lo = y - (hi - x);
            if lo != 0.0 {
                partials[used] = lo;
                used += 1;
            }
            x = hi;
        }
        partials.truncate(used);
        partials.push(x);
    }
    let mut n = partials.len();
    if n == 0 {
        return 0.0;
    }
    n -= 1;
    let mut hi = partials[n];
    let mut lo = 0.0;
    while n > 0 {
        let x = hi;
        n -= 1;
        let y = partials[n];
        hi = x + y;
        lo = y - (hi - x);
        if lo != 0.0 {
            break;
        }
    }
    let below = if n > 0 { partials[n - 1] } else { 0.0 };
    if n > 0 && ((lo < 0.0 && below < 0.0) || (lo > 0.0 && below > 0.0)) {
        let y = lo * 2.0;
        let x = hi + y;
        if y == x - hi {
            hi = x;
        }
    }
    // Match ECMAScript `hi + 0`: normalize -0.0 to +0.0.
    if hi == 0.0 {
        0.0
    } else {
        hi
    }
}

/// Sum of weighted points per coordinate, divided by `divisor`.
fn combine(terms: &[(f64, Vec3)], divisor: f64) -> Vec3 {
    let mut buf: Vec<f64> = Vec::with_capacity(terms.len());
    let mut out = [0.0f64; 3];
    for k in 0..3 {
        buf.clear();
        for &(w, p) in terms {
            buf.push(w * p[k]);
        }
        out[k] = exact_sum(&buf) / divisor;
    }
    out
}

fn face_point(mesh: &EditMesh, f: i32) -> Vec3 {
    let start = mesh.f_half[f as usize];
    let mut h = start;
    let mut terms: Vec<(f64, Vec3)> = Vec::with_capacity(mesh.f_len[f as usize].max(0) as usize);
    loop {
        let p = mesh.position(mesh.h_vert[h as usize]);
        terms.push((1.0, p));
        h = mesh.h_next[h as usize];
        if h == start || h == NONE {
            break;
        }
    }
    combine(&terms, terms.len() as f64)
}

struct Fan {
    edges: Vec<i32>,
    faces: Vec<i32>,
    closed: bool,
}

fn walk_fan(mesh: &EditMesh, start: i32) -> Option<Fan> {
    let limit = (mesh.face_high_water.max(0) as usize) + 2;
    let mut first = start;
    let mut guard = 0usize;
    loop {
        let back = first ^ 1;
        if mesh.h_face[back as usize] == NONE {
            break;
        }
        first = mesh.h_next[back as usize];
        if first == start {
            break;
        }
        guard += 1;
        if guard > limit {
            return None;
        }
    }
    let mut edges = Vec::new();
    let mut faces = Vec::new();
    let mut h = first;
    let mut closed = false;
    guard = 0;
    loop {
        edges.push(h >> 1);
        faces.push(mesh.h_face[h as usize]);
        let prev = mesh.h_prev[h as usize];
        let across = prev ^ 1;
        if mesh.h_face[across as usize] == NONE {
            edges.push(prev >> 1);
            break;
        }
        h = across;
        if h == first {
            closed = true;
            break;
        }
        guard += 1;
        if guard > limit {
            return None;
        }
    }
    Some(Fan {
        edges,
        faces,
        closed,
    })
}

#[inline]
fn other_endpoint(mesh: &EditMesh, e: i32, v: i32) -> Vec3 {
    let [a, b] = mesh.edge_vertices(e);
    mesh.position(if a == v { b } else { a })
}

#[inline]
fn edge_sharpness(mesh: &EditMesh, e: i32, fallback: f64) -> f64 {
    if mesh.is_boundary_edge(e) {
        f64::INFINITY
    } else {
        flag_sharpness_with_fallback(mesh.e_flags[e as usize], fallback)
    }
}

fn crease_weights(sharpness: &[f64]) -> (f64, f64) {
    let mut sorted: Vec<f64> = sharpness.iter().copied().filter(|&s| s > 0.0).collect();
    sorted.sort_by(|a, b| b.total_cmp(a));
    let clamp = |s: Option<f64>| s.unwrap_or(0.0).clamp(0.0, 1.0);
    (clamp(sorted.get(1).copied()), clamp(sorted.get(2).copied()))
}

/// Sine table of the n-th roots of unity, exactly odd (`S[n - d] = -S[d]`).
fn sine_table(n: usize) -> Vec<f64> {
    let mut table = vec![0.0f64; n];
    let mut d = 1usize;
    while 2 * d < n {
        let value = sin((2.0 * std::f64::consts::PI * (d as f64)) / (n as f64));
        table[d] = value;
        table[n - d] = -value;
        d += 1;
    }
    table
}

/// Cross product of the two Halstead limit tangents of a valence-n ring.
fn tangent_cross(edge: &[Vec3], face: &[Vec3]) -> Vec3 {
    let n = edge.len();
    let nf = n as f64;
    let turn = cos((2.0 * std::f64::consts::PI) / nf);
    let halstead = 1.0 + turn + cos(std::f64::consts::PI / nf) * (2.0 * (9.0 + turn)).sqrt();
    let table = sine_table(n);
    let sn = |d: isize| -> f64 { table[d.rem_euclid(n as isize) as usize] };

    let mut points = Vec::with_capacity(2 * n);
    points.extend_from_slice(edge);
    points.extend_from_slice(face);

    let mut terms: Vec<(f64, Vec3)> = Vec::with_capacity(n * (2 * n - 1));
    for p in 0..(2 * n) {
        let a = points[p];
        for q in (p + 1)..(2 * n) {
            let b = points[q];
            let weight = if q < n {
                halstead * halstead * sn((q - p) as isize)
            } else if p < n {
                let d0 = (q as isize) - (n as isize) - (p as isize);
                halstead * exact_sum(&[sn(d0), sn(d0 + 1)])
            } else {
                let d = (q - p) as isize;
                exact_sum(&[2.0 * sn(d), sn(d + 1), sn(d - 1)])
            };
            terms.push((
                weight,
                [
                    a[1] * b[2] - a[2] * b[1],
                    a[2] * b[0] - a[0] * b[2],
                    a[0] * b[1] - a[1] * b[0],
                ],
            ));
        }
    }
    combine(&terms, 1.0)
}

fn smooth_limit(p: Vec3, w: &[Vec3], f: &[Vec3], want_normal: bool) -> (Vec3, Vec3) {
    let n = w.len();
    let nf = n as f64;
    let mid: Vec<Vec3> = w.iter().map(|&q| combine(&[(1.0, p), (1.0, q)], 2.0)).collect();

    let mut vr_terms: Vec<(f64, Vec3)> = Vec::with_capacity(f.len() + mid.len() + 1);
    for &q in f {
        vr_terms.push((1.0, q));
    }
    for &q in &mid {
        vr_terms.push((2.0, q));
    }
    vr_terms.push(((nf - 3.0) * nf, p));
    let vertex_rule = combine(&vr_terms, nf * nf);

    let edge_point: Vec<Vec3> = w
        .iter()
        .enumerate()
        .map(|(i, &q)| combine(&[(1.0, p), (1.0, q), (1.0, f[(i + n - 1) % n]), (1.0, f[i])], 4.0))
        .collect();

    let mut pos_terms: Vec<(f64, Vec3)> = Vec::with_capacity(1 + edge_point.len() + f.len());
    pos_terms.push((nf * nf, vertex_rule));
    for &q in &edge_point {
        pos_terms.push((4.0, q));
    }
    for &q in f {
        pos_terms.push((1.0, q));
    }
    let position = combine(&pos_terms, nf * (nf + 5.0));

    if !want_normal {
        return (position, [0.0, 0.0, 0.0]);
    }
    let [x, y, z] = tangent_cross(&edge_point, f);
    let len = hypot3(x, y, z);
    let normal = if len > 0.0 {
        [x / len, y / len, z / len]
    } else {
        [0.0, 0.0, 0.0]
    };
    (position, normal)
}

struct Ring {
    p: Vec3,
    w: Vec<Vec3>,
    f: Vec<Vec3>,
    s: Vec<f64>,
    closed: bool,
}

fn refine_ring(r: &Ring) -> Ring {
    let n = r.w.len();
    let faces = r.f.len();
    let edge_point: Vec<Vec3> = r
        .w
        .iter()
        .enumerate()
        .map(|(i, &q)| {
            let hard = r.s[i].min(1.0);
            let mid = combine(&[(1.0, r.p), (1.0, q)], 2.0);
            if hard >= 1.0 {
                return mid;
            }
            let smooth = combine(
                &[
                    (1.0, r.p),
                    (1.0, q),
                    (1.0, r.f[(i + faces - 1) % faces]),
                    (1.0, r.f[i % faces]),
                ],
                4.0,
            );
            if hard > 0.0 {
                combine(&[(1.0 - hard, smooth), (hard, mid)], 1.0)
            } else {
                smooth
            }
        })
        .collect();

    let mut sharp_edges: Vec<(f64, usize)> = r
        .s
        .iter()
        .copied()
        .enumerate()
        .filter(|&(_, s)| s > 0.0)
        .map(|(i, s)| (s, i))
        .collect();
    sharp_edges.sort_by(|a, b| b.0.total_cmp(&a.0).then_with(|| a.1.cmp(&b.1)));

    let sharp_vals: Vec<f64> = sharp_edges.iter().map(|&(s, _)| s).collect();
    let (a, b) = crease_weights(&sharp_vals);

    let mut p = r.p;
    if b < 1.0 {
        let nf = n as f64;
        let smooth = || -> Vec3 {
            let mut terms: Vec<(f64, Vec3)> = Vec::with_capacity(r.f.len() + r.w.len() + 1);
            for &q in &r.f {
                terms.push((1.0, q));
            }
            for &q in &r.w {
                terms.push((2.0, combine(&[(1.0, r.p), (1.0, q)], 2.0)));
            }
            terms.push(((nf - 3.0) * nf, r.p));
            combine(&terms, nf * nf)
        };
        let crease = || -> Vec3 {
            let x = r.w[sharp_edges[0].1];
            let y = r.w[sharp_edges[1].1];
            combine(&[(1.0, x), (6.0, r.p), (1.0, y)], 8.0)
        };
        if a >= 1.0 && b <= 0.0 {
            p = crease();
        } else if a <= 0.0 {
            p = smooth();
        } else {
            let mut blend: Vec<(f64, Vec3)> = Vec::with_capacity(3);
            if a < 1.0 {
                blend.push((1.0 - a, smooth()));
            }
            if a > b {
                blend.push((a - b, crease()));
            }
            blend.push((b, r.p));
            p = combine(&blend, 1.0);
        }
    }

    let f: Vec<Vec3> = (0..faces)
        .map(|i| {
            combine(
                &[
                    (1.0, p),
                    (1.0, edge_point[i]),
                    (1.0, r.f[i]),
                    (1.0, edge_point[(i + 1) % n]),
                ],
                4.0,
            )
        })
        .collect();

    let s: Vec<f64> = r.s.iter().map(|&x| (x - 1.0).max(0.0)).collect();
    Ring {
        p,
        w: edge_point,
        f,
        s,
        closed: r.closed,
    }
}

/// Evaluate closed-form Catmull-Clark limit positions, normals, kinds, and valences.
pub fn subdivision_limit(
    mesh: &EditMesh,
    vertices: Option<&[i32]>,
    boundary: LimitBoundary,
    budget: Option<f64>,
    crease_sharpness: f64,
) -> Result<LimitSurface, OpError> {
    if crease_sharpness.is_nan() || crease_sharpness <= 0.0 {
        return Err(
            OpError::invalid_argument("creaseSharpness is greater than 0")
                .with_detail(format!("{{\"creaseSharpness\":{}}}", json_f64(crease_sharpness))),
        );
    }

    let vhw = mesh.vertex_high_water.max(0) as usize;
    let mut corners = vec![NONE; vhw];
    let mut count = vec![0usize; vhw];
    let mut total: usize = 0;
    for f in mesh.faces() {
        for h in mesh.face_halves(f) {
            let v = mesh.h_vert[h as usize] as usize;
            if corners[v] == NONE {
                corners[v] = h;
            }
            count[v] += 1;
            total += 1;
        }
    }

    if let Some(limit_budget) = budget {
        let units = (total as f64) * (UNITS_PER_CORNER as f64);
        if units > limit_budget {
            return Err(OpError::new(
                "model-work-budget",
                format!("the limit query stays within {limit_budget} work units"),
            )
            .with_detail(format!(
                "{{\"corners\":{total},\"units\":{}}}",
                total * UNITS_PER_CORNER
            ))
            .with_hint("evaluate fewer vertices or raise the declared budget"));
        }
    }

    let ids: Vec<i32> = match vertices {
        None => mesh
            .vertices()
            .into_iter()
            .filter(|&v| corners[v as usize] != NONE)
            .collect(),
        Some(raw) => {
            let mut wanted = raw.to_vec();
            wanted.sort_unstable();
            wanted.dedup();
            let bad: Vec<i32> = wanted
                .iter()
                .copied()
                .filter(|&v| !mesh.is_vertex_alive(v) || corners[v as usize] == NONE)
                .collect();
            if !bad.is_empty() {
                let items: Vec<String> = bad.iter().take(32).map(|v| v.to_string()).collect();
                return Err(
                    OpError::invalid_argument("every vertex id is alive and used by a face")
                        .with_detail(format!("{{\"vertices\":[{}]}}", items.join(","))),
                );
            }
            wanted
        }
    };

    let mut position = vec![0.0f64; ids.len() * 3];
    let mut normal = vec![0.0f64; ids.len() * 3];
    let mut valence = vec![0i32; ids.len()];
    let mut kind: Vec<LimitKind> = Vec::with_capacity(ids.len());
    let mut broken: Vec<(i32, &'static str)> = Vec::new();

    for (i, &v) in ids.iter().enumerate() {
        let Some(fan) = walk_fan(mesh, corners[v as usize]) else {
            broken.push((v, "non-manifold"));
            continue;
        };
        if fan.faces.len() != count[v as usize] {
            broken.push((v, "non-manifold"));
            continue;
        }
        let n = fan.edges.len();
        valence[i] = n as i32;
        let p = mesh.position(v);
        if fan.closed && n < 3 {
            broken.push((v, "valence"));
            continue;
        }
        let sharp: Vec<f64> = fan
            .edges
            .iter()
            .map(|&e| edge_sharpness(mesh, e, crease_sharpness))
            .collect();
        let creases = sharp.iter().filter(|&&x| x > 0.0).count();
        let pinned = creases == 2
            && boundary == LimitBoundary::EdgeAndCorner
            && fan.faces.len() == 1
            && !fan.closed;

        let mut ring = Ring {
            p,
            w: fan
                .edges
                .iter()
                .map(|&e| other_endpoint(mesh, e, v))
                .collect(),
            f: fan.faces.iter().map(|&face| face_point(mesh, face)).collect(),
            s: sharp,
            closed: fan.closed,
        };
        if !pinned {
            while ring.s.iter().any(|&x| x > 0.0 && x.is_finite()) {
                ring = refine_ring(&ring);
            }
        }
        let infinite = if pinned {
            3
        } else {
            ring.s.iter().filter(|&&x| x > 0.0).count()
        };
        if infinite == 1 {
            broken.push((v, "dart"));
            continue;
        }
        let kind_of = if infinite == 0 {
            LimitKind::Smooth
        } else if infinite == 2 {
            LimitKind::Crease
        } else {
            LimitKind::Corner
        };
        kind.push(kind_of);

        let (at, up) = match kind_of {
            LimitKind::Smooth => smooth_limit(ring.p, &ring.w, &ring.f, true),
            LimitKind::Crease => {
                let mut pair = [[0.0f64; 3]; 2];
                let mut slot = 0usize;
                for (j, &q) in ring.w.iter().enumerate() {
                    if ring.s[j] > 0.0 && slot < 2 {
                        pair[slot] = q;
                        slot += 1;
                    }
                }
                let at = combine(&[(1.0, pair[0]), (4.0, ring.p), (1.0, pair[1])], 6.0);
                (at, [0.0, 0.0, 0.0])
            }
            LimitKind::Corner => (ring.p, [0.0, 0.0, 0.0]),
        };

        position[i * 3] = at[0];
        position[i * 3 + 1] = at[1];
        position[i * 3 + 2] = at[2];
        normal[i * 3] = up[0];
        normal[i * 3 + 1] = up[1];
        normal[i * 3 + 2] = up[2];
    }

    if !broken.is_empty() {
        let items: Vec<String> = broken
            .iter()
            .take(32)
            .map(|(v, reason)| format!("{{\"vertex\":{v},\"reason\":{}}}", json_escape(reason)))
            .collect();
        return Err(OpError::precondition(
            "every vertex has one manifold fan of at least three edges (or an open fan) and no lone crease end",
        )
        .with_detail(format!(
            "{{\"vertices\":[{}],\"count\":{}}}",
            items.join(","),
            broken.len()
        ))
        .with_hint(
            "merge or split the vertex, remove the two-edge pole, or extend or clear the dart crease, then repeat the query",
        ));
    }

    Ok(LimitSurface {
        vertices: ids,
        position,
        normal,
        kind,
        valence,
    })
}

fn limit_surface_to_json(surface: &LimitSurface) -> String {
    let mut s = String::with_capacity(
        surface.vertices.len() * 96 + 64,
    );
    s.push_str("{\"vertices\":[");
    for (i, &v) in surface.vertices.iter().enumerate() {
        if i > 0 {
            s.push(',');
        }
        s.push_str(&v.to_string());
    }
    s.push_str("],\"position\":[");
    for (i, &c) in surface.position.iter().enumerate() {
        if i > 0 {
            s.push(',');
        }
        s.push_str(&json_f64(c));
    }
    s.push_str("],\"normal\":[");
    for (i, &c) in surface.normal.iter().enumerate() {
        if i > 0 {
            s.push(',');
        }
        s.push_str(&json_f64(c));
    }
    s.push_str("],\"kind\":[");
    for (i, &k) in surface.kind.iter().enumerate() {
        if i > 0 {
            s.push(',');
        }
        s.push_str(&json_escape(k.as_str()));
    }
    s.push_str("],\"valence\":[");
    for (i, &val) in surface.valence.iter().enumerate() {
        if i > 0 {
            s.push(',');
        }
        s.push_str(&val.to_string());
    }
    s.push_str("]}");
    s
}

#[derive(Debug, Clone, Copy)]
pub struct SubdLimitOptions<'a> {
    pub vertices: Option<&'a [i32]>,
    pub boundary: LimitBoundary,
    pub crease_sharpness: f64,
}

impl Default for SubdLimitOptions<'_> {
    fn default() -> Self {
        Self {
            vertices: None,
            boundary: LimitBoundary::EdgeAndCorner,
            crease_sharpness: f64::INFINITY,
        }
    }
}

/// Evaluate and snap vertices to the Catmull-Clark limit surface on a copy so `mesh` stays
/// unchanged for branching or on failure.
pub fn snap_to_limit_copy(
    mesh: &EditMesh,
    opts: &SubdLimitOptions<'_>,
    budget: &OpBudget<'_>,
) -> Result<(EditMesh, LimitSurface), OpError> {
    budget
        .validate("subd_limit")
        .and_then(|()| budget.check_cancel("subd_limit"))
        .and_then(|()| budget.check_faces("subd_limit", mesh.face_count()))
        .map_err(|e| OpError::new(e.code.to_modeling_code(), e.reason))?;
    let limit_budget = if budget.work_budget.is_finite() {
        Some(budget.work_budget)
    } else {
        None
    };
    let surface = subdivision_limit(
        mesh,
        opts.vertices,
        opts.boundary,
        limit_budget,
        opts.crease_sharpness,
    )?;
    budget
        .check_cancel("subd_limit")
        .map_err(|e| OpError::new(e.code.to_modeling_code(), e.reason))?;
    let mut out = mesh.clone();
    for (i, &v) in surface.vertices.iter().enumerate() {
        out.set_position(
            v,
            surface.position[i * 3],
            surface.position[i * 3 + 1],
            surface.position[i * 3 + 2],
        );
    }
    Ok((out, surface))
}

/// Packet entrypoint for both `limit()` (`apply_to_mesh == false`) and
/// `snapToLimit()` (`apply_to_mesh == true`).
///
/// Binary schema (`BinReader` order):
/// 1. `apply_to_mesh`: `bool` (`u8 != 0`) — `true` mutates vertex positions, `false` returns `LimitSurface` in `extra_json`.
/// 2. `has_vertices`: `bool` — if `true`, followed by `vertices: vec_i32`.
/// 3. `boundary`: `opt_string` — `None` => `"edgeAndCorner"`, `"edgeOnly"`, `"edgeAndCorner"`.
/// 4. `budget`: `opt_f64` — `None` => unbounded.
/// 5. `crease_sharpness`: `opt_f64` — `None` => `f64::INFINITY`.
pub fn exec_snap_to_limit_packet(mesh: &mut EditMesh, reader: &mut BinReader<'_>) -> OpPacketResult {
    let apply_to_mesh = reader.bool()?;
    let vertices = if reader.bool()? {
        Some(reader.vec_i32()?)
    } else {
        None
    };
    let boundary_opt = reader.opt_string()?;
    let boundary = match boundary_opt.as_deref() {
        None | Some("edgeAndCorner") => LimitBoundary::EdgeAndCorner,
        Some("edgeOnly") => LimitBoundary::EdgeOnly,
        Some(other) => {
            return Err(
                OpError::invalid_argument("boundary is one of edgeOnly, edgeAndCorner")
                    .with_detail(format!("{{\"boundary\":{}}}", json_escape(other))),
            );
        }
    };
    let budget = reader.opt_f64()?;
    let crease_sharpness = reader.opt_f64()?.unwrap_or(f64::INFINITY);

    let surface = subdivision_limit(
        mesh,
        vertices.as_deref(),
        boundary,
        budget,
        crease_sharpness,
    )?;

    if apply_to_mesh {
        for (i, &v) in surface.vertices.iter().enumerate() {
            mesh.set_position(
                v,
                surface.position[i * 3],
                surface.position[i * 3 + 1],
                surface.position[i * 3 + 2],
            );
        }
        Ok(OpReportPacket::new())
    } else {
        let mut report = OpReportPacket::new();
        report.extra_json = Some(limit_surface_to_json(&surface));
        Ok(report)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mesh::EDGE_SHARP;
    use crate::ops::primitives::{append_box, Attribution};
    use crate::ops::subdivide::{subdivide, SubdivisionBoundary, SubdivisionScheme};

    fn build_mesh(points: &[Vec3], faces: &[&[i32]]) -> EditMesh {
        let mut mesh = EditMesh::new();
        for &p in points {
            mesh.add_vertex(p[0], p[1], p[2]).unwrap();
        }
        for &f in faces {
            mesh.add_face(f, 0).unwrap();
        }
        mesh
    }

    fn cube_mesh() -> EditMesh {
        let mut mesh = EditMesh::new();
        append_box(&mut mesh, [2.0, 2.0, 2.0], [1, 1, 1], [0.0; 3], Attribution::default())
            .unwrap();
        mesh
    }

    fn dist(a: Vec3, b: Vec3) -> f64 {
        ((a[0] - b[0]).powi(2) + (a[1] - b[1]).powi(2) + (a[2] - b[2]).powi(2)).sqrt()
    }

    fn push_opt_str(buf: &mut Vec<u8>, s: Option<&str>) {
        match s {
            None => buf.push(0),
            Some(v) => {
                buf.push(1);
                buf.extend_from_slice(&(v.len() as u32).to_le_bytes());
                buf.extend_from_slice(v.as_bytes());
            }
        }
    }

    fn push_opt_f64(buf: &mut Vec<u8>, v: Option<f64>) {
        match v {
            None => buf.push(0),
            Some(x) => {
                buf.push(1);
                buf.extend_from_slice(&x.to_le_bytes());
            }
        }
    }

    #[test]
    fn exact_sum_is_order_independent_and_positive_zero() {
        assert_eq!(exact_sum(&[1e16, 1.0, -1e16]), 1.0);
        assert_eq!(exact_sum(&[0.1, 0.2, 0.3]), exact_sum(&[0.3, 0.1, 0.2]));
        let z = exact_sum(&[-0.0, 0.0]);
        assert_eq!(z, 0.0);
        assert!(z.is_sign_positive());
        let terms = [1e300, 3.5, -1e300, 2.0f64.powi(-60), 7.0, -7.25, 1e-30];
        let rev: Vec<f64> = terms.iter().copied().rev().collect();
        assert_eq!(exact_sum(&terms), exact_sum(&rev));
    }

    #[test]
    fn cube_corners_map_to_half_diagonal_with_unit_normal() {
        let mesh = cube_mesh();
        let surface = subdivision_limit(
            &mesh,
            None,
            LimitBoundary::EdgeAndCorner,
            None,
            f64::INFINITY,
        )
        .unwrap();
        assert_eq!(surface.vertices.len(), 8);
        let inv_sqrt3 = 1.0 / 3.0f64.sqrt();
        for (i, &v) in surface.vertices.iter().enumerate() {
            let q = mesh.position(v);
            let p = [
                surface.position[i * 3],
                surface.position[i * 3 + 1],
                surface.position[i * 3 + 2],
            ];
            let n = [
                surface.normal[i * 3],
                surface.normal[i * 3 + 1],
                surface.normal[i * 3 + 2],
            ];
            assert_eq!(surface.valence[i], 3);
            assert_eq!(surface.kind[i], LimitKind::Smooth);
            assert!(dist(p, [q[0] * 0.5, q[1] * 0.5, q[2] * 0.5]) < 1e-14);
            assert!(dist(n, [q[0] * inv_sqrt3, q[1] * inv_sqrt3, q[2] * inv_sqrt3]) < 1e-14);
        }
    }

    #[test]
    fn dart_rejected_corner_pinned_and_boundary_crease_zero_normal() {
        let mut mesh = cube_mesh();
        let edges = mesh.edges();
        let first = edges[0];
        mesh.e_flags[first as usize] = EDGE_SHARP;
        let [a, _] = mesh.edge_vertices(first);
        let dart = subdivision_limit(&mesh, None, LimitBoundary::EdgeAndCorner, None, f64::INFINITY);
        assert_eq!(dart.unwrap_err().code, "model-precondition");

        let incident: Vec<i32> = edges
            .iter()
            .copied()
            .filter(|&e| {
                let [x, y] = mesh.edge_vertices(e);
                e != first && (x == a || y == a)
            })
            .collect();
        mesh.e_flags[incident[0] as usize] = EDGE_SHARP;
        mesh.e_flags[incident[1] as usize] = EDGE_SHARP;
        let corner = subdivision_limit(
            &mesh,
            Some(&[a]),
            LimitBoundary::EdgeAndCorner,
            None,
            f64::INFINITY,
        )
        .unwrap();
        assert_eq!(corner.kind, vec![LimitKind::Corner]);
        assert_eq!(
            [corner.position[0], corner.position[1], corner.position[2]],
            mesh.position(a)
        );

        let mut open = cube_mesh();
        let f0 = open.faces()[0];
        open.remove_face(f0);
        let surf = subdivision_limit(&open, None, LimitBoundary::EdgeAndCorner, None, f64::INFINITY)
            .unwrap();
        let ci = surf.kind.iter().position(|&k| k == LimitKind::Crease).unwrap();
        assert_eq!(&surf.normal[ci * 3..ci * 3 + 3], &[0.0, 0.0, 0.0]);
    }

    #[test]
    fn limit_invariance_under_refinement_and_packet_modes() {
        let mut mesh = cube_mesh();
        let all = mesh.faces();
        subdivide(
            &mut mesh,
            &all,
            1,
            SubdivisionScheme::CatmullClark,
            SubdivisionBoundary::EdgeAndCorner,
            f64::INFINITY,
            100_000,
        )
        .unwrap();

        // Read-only query packet (`apply_to_mesh = false`)
        let mut pkt = Vec::new();
        pkt.push(0); // apply_to_mesh = false
        pkt.push(0); // has_vertices = false
        push_opt_str(&mut pkt, Some("edgeAndCorner"));
        push_opt_f64(&mut pkt, None);
        push_opt_f64(&mut pkt, None);
        let before_pos: Vec<Vec3> = mesh.vertices().iter().map(|&v| mesh.position(v)).collect();
        let res = exec_snap_to_limit_packet(&mut mesh, &mut BinReader::new(&pkt)).unwrap();
        assert!(res.extra_json.is_some());
        let after_pos: Vec<Vec3> = mesh.vertices().iter().map(|&v| mesh.position(v)).collect();
        assert_eq!(before_pos, after_pos);

        // Snap packet (`apply_to_mesh = true`) on fresh cube
        let mut cube = cube_mesh();
        let mut snap_pkt = Vec::new();
        snap_pkt.push(1); // apply_to_mesh = true
        snap_pkt.push(0); // all vertices
        push_opt_str(&mut snap_pkt, None);
        push_opt_f64(&mut snap_pkt, None);
        push_opt_f64(&mut snap_pkt, None);
        let snap_res = exec_snap_to_limit_packet(&mut cube, &mut BinReader::new(&snap_pkt)).unwrap();
        assert!(snap_res.extra_json.is_none());
        for v in cube.vertices() {
            let p = cube.position(v);
            assert!((p[0].abs() - 0.5).abs() < 1e-14);
        }
    }

    #[test]
    fn budget_and_invalid_argument_errors() {
        let mut mesh = cube_mesh();
        // Work budget exceeded
        let mut pkt = Vec::new();
        pkt.push(0);
        pkt.push(0);
        push_opt_str(&mut pkt, None);
        push_opt_f64(&mut pkt, Some(10.0));
        push_opt_f64(&mut pkt, None);
        let err = exec_snap_to_limit_packet(&mut mesh, &mut BinReader::new(&pkt)).unwrap_err();
        assert_eq!(err.code, "model-work-budget");

        // Invalid boundary string
        let mut pkt2 = Vec::new();
        pkt2.push(0);
        pkt2.push(0);
        push_opt_str(&mut pkt2, Some("nope"));
        push_opt_f64(&mut pkt2, None);
        push_opt_f64(&mut pkt2, None);
        let err2 = exec_snap_to_limit_packet(&mut mesh, &mut BinReader::new(&pkt2)).unwrap_err();
        assert_eq!(err2.code, "model-invalid-argument");

        // Two-edge pole (pillow) -> precondition
        let pillow = build_mesh(
            &[
                [0.0, 0.0, 0.0],
                [1.0, 0.0, 0.0],
                [1.0, 1.0, 0.0],
                [0.0, 1.0, 0.0],
            ],
            &[&[0, 1, 2, 3], &[3, 2, 1, 0]],
        );
        let err3 = subdivision_limit(
            &pillow,
            None,
            LimitBoundary::EdgeAndCorner,
            None,
            f64::INFINITY,
        )
        .unwrap_err();
        assert_eq!(err3.code, "model-precondition");
    }
}
