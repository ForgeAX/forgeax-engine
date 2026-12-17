//! Exact 2D convex partitioning (Hertel-Mehlhorn with hole bridging) and exact 3D face
//! contact / self-intersection analysis, matching `polygon2d.ts` and `intersect.ts`.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use crate::dmath::atan2;
use crate::error::KernelError;
use crate::mesh::geom::{add, cross, dot, face_centroid, length, scale, sub, Vec3};
use crate::mesh::rewrite::triangulate_loop;
use crate::mesh::{EditMesh, NONE};
use crate::ops::remesh_query::{orient2d, orient3d};

pub type P2 = [f64; 2];

// ---- 2D Convex Partitioning (polygon2d.ts) ------------------------------------------------

#[inline]
fn turn2(points: &[P2], a: usize, b: usize, c: usize) -> f64 {
    let pa = points[a];
    let pb = points[b];
    let pc = points[c];
    orient2d(pa[0], pa[1], pb[0], pb[1], pc[0], pc[1])
}

#[inline]
fn in_triangle2(points: &[P2], a: usize, b: usize, c: usize, p: usize) -> bool {
    turn2(points, a, b, p) >= 0.0
        && turn2(points, b, c, p) >= 0.0
        && turn2(points, c, a, p) >= 0.0
}

fn segments_meet2(a: P2, b: P2, c: P2, d: P2) -> bool {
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

fn bridgeable(points: &[P2], ring: &[usize], i: usize, m: usize, holes: &[Vec<usize>]) -> bool {
    let n = ring.len();
    let q = ring[i];
    let prev = ring[(i + n - 1) % n];
    let next = ring[(i + 1) % n];
    let left = |a: usize, b: usize| turn2(points, a, b, m) > 0.0;
    let inside = if turn2(points, prev, q, next) > 0.0 {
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
        if segments_meet2(pm, pq, points[a], points[b]) {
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
            if segments_meet2(pm, pq, points[a], points[b]) {
                return false;
            }
        }
    }
    true
}

fn bridge_holes(
    points: &[P2],
    outer: &[usize],
    holes: &[Vec<usize>],
) -> Result<Vec<usize>, KernelError> {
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
        let mut candidate: isize = -1;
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
            candidate = if a[0] >= b[0] {
                i as isize
            } else {
                ((i + 1) % ring.len()) as isize
            };
        }
        if candidate < 0 {
            return Err(KernelError::degenerate("hole", "every hole sees the outline"));
        }
        let cand_idx = candidate as usize;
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
            if turn2(points, prev, ring[i], next) >= 0.0 {
                continue;
            }
            let dx = q[0] - mx;
            let tan = (my - q[1]).abs() / if dx != 0.0 { dx } else { f64::from_bits(1) };
            if tan < best_tan || (tan == best_tan && q[0] > points[ring[chosen]][0]) {
                best_tan = tan;
                chosen = i;
            }
        }
        if !bridgeable(points, &ring, chosen, m, holes) {
            let mut by_dist: Vec<(usize, f64)> = ring
                .iter()
                .enumerate()
                .map(|(i, &v)| {
                    let q = points[v];
                    (i, (q[0] - mx) * (q[0] - mx) + (q[1] - my) * (q[1] - my))
                })
                .collect();
            by_dist.sort_by(|a, b| a.1.total_cmp(&b.1).then_with(|| a.0.cmp(&b.0)));
            let found = by_dist
                .into_iter()
                .find(|&(i, _)| bridgeable(points, &ring, i, m, holes));
            let Some((idx, _)) = found else {
                return Err(KernelError::degenerate("hole", "every hole sees the outline"));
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

fn clip_ears(points: &[P2], ring: &[usize]) -> Result<Vec<[usize; 3]>, KernelError> {
    let n = ring.len();
    if n < 3 {
        return Err(KernelError::degenerate(
            "outline",
            "the outline with holes is a simple polygon",
        ));
    }
    let mut next: Vec<usize> = (0..n).map(|i| (i + 1) % n).collect();
    let mut prev: Vec<usize> = (0..n).map(|i| (i + n - 1) % n).collect();
    let mut blocking: BTreeSet<usize> = BTreeSet::new();
    let classify = |j: usize, prev: &[usize], next: &[usize], blocking: &mut BTreeSet<usize>| {
        if turn2(points, ring[prev[j]], ring[j], ring[next[j]]) > 0.0 {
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
        let mut ear = turn2(points, ring[a], ring[i], ring[c]) > 0.0;
        if ear {
            for &j in &blocking {
                if j == a || j == i || j == c {
                    continue;
                }
                let v = ring[j];
                if v == ring[a] || v == ring[i] || v == ring[c] {
                    continue;
                }
                if in_triangle2(points, ring[a], ring[i], ring[c], v) {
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
            return Err(KernelError::degenerate(
                "outline",
                "the outline with holes is a simple polygon",
            ));
        }
    }
    let a = prev[i];
    let c = next[i];
    if turn2(points, ring[a], ring[i], ring[c]) > 0.0 {
        triangles.push([ring[a], ring[i], ring[c]]);
    }
    Ok(triangles)
}

fn merge_convex(points: &[P2], triangles: &[[usize; 3]]) -> Vec<Vec<usize>> {
    let mut polygons: Vec<Option<Vec<usize>>> = triangles.iter().map(|t| Some(t.to_vec())).collect();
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
                let dx = points[u][0] - points[v][0];
                let dy = points[u][1] - points[v][1];
                diagonals.push((u, v, dx * dx + dy * dy));
            }
        }
    }
    diagonals.sort_by(|a, b| {
        b.2.total_cmp(&a.2)
            .then_with(|| a.0.cmp(&b.0))
            .then_with(|| a.1.cmp(&b.1))
    });
    for (u, v, _) in diagonals {
        let (Some(&pa), Some(&pb)) = (owner.get(&(u, v)), owner.get(&(v, u))) else {
            continue;
        };
        if pa == pb {
            continue;
        }
        let a = polygons[pa].as_ref().unwrap();
        let b = polygons[pb].as_ref().unwrap();
        let Some(ia) = a.iter().position(|&x| x == v) else {
            continue;
        };
        let Some(ib) = b.iter().position(|&x| x == u) else {
            continue;
        };
        let mut from_a = Vec::with_capacity(a.len());
        from_a.extend_from_slice(&a[ia..]);
        from_a.extend_from_slice(&a[..ia]);
        let mut from_b = Vec::with_capacity(b.len());
        from_b.extend_from_slice(&b[ib..]);
        from_b.extend_from_slice(&b[..ib]);
        let mut merged = Vec::with_capacity(from_a.len() + from_b.len() - 2);
        merged.extend_from_slice(&from_a);
        if from_b.len() > 2 {
            merged.extend_from_slice(&from_b[1..from_b.len() - 1]);
        }
        let m = merged.len();
        let at = |k: isize| merged[((k % (m as isize)) + (m as isize)) as usize % m];
        let iu = (from_a.len() - 1) as isize;
        if turn2(points, at(iu - 1), at(iu), at(iu + 1)) <= 0.0 {
            continue;
        }
        if turn2(points, at(-1), at(0), at(1)) <= 0.0 {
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

/// Convex faces covering a CCW outer ring with CW holes.
pub fn convex_partition(
    points: &[P2],
    outer: &[usize],
    holes: &[Vec<usize>],
) -> Result<Vec<Vec<usize>>, KernelError> {
    let ring = bridge_holes(points, outer, holes)?;
    let triangles = clip_ears(points, &ring)?;
    Ok(merge_convex(points, &triangles))
}

// ---- Exact 3D Face Contact Analysis (intersect.ts) ----------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Contact {
    None,
    Touch,
    Cross,
}

impl Contact {
    #[inline]
    fn strongest(self, other: Self) -> Self {
        match (self, other) {
            (Contact::Cross, _) | (_, Contact::Cross) => Contact::Cross,
            (Contact::Touch, _) | (_, Contact::Touch) => Contact::Touch,
            _ => Contact::None,
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct FaceContact {
    pub faces: [i32; 2],
    pub contact: Contact,
}

#[inline]
fn sign_i(v: f64) -> i32 {
    if v > 0.0 {
        1
    } else if v < 0.0 {
        -1
    } else {
        0
    }
}

#[inline]
fn normal_of(t: &[Vec3; 3]) -> Vec3 {
    let u = sub(t[1], t[0]);
    let v = sub(t[2], t[0]);
    cross(u, v)
}

#[inline]
fn drop_axis(t: &[Vec3; 3]) -> (usize, usize) {
    let n = normal_of(t);
    let ax = n[0].abs();
    let ay = n[1].abs();
    let az = n[2].abs();
    let drop = if ax >= ay && ax >= az {
        0
    } else if ay >= az {
        1
    } else {
        2
    };
    ((drop + 1) % 3, (drop + 2) % 3)
}

fn segments_contact_2d(a: P2, b: P2, c: P2, d: P2) -> Contact {
    let o = |p: P2, q: P2, r: P2| sign_i(orient2d(p[0], p[1], q[0], q[1], r[0], r[1]));
    let d1 = o(a, b, c);
    let d2 = o(a, b, d);
    let d3 = o(c, d, a);
    let d4 = o(c, d, b);
    if d1 * d2 < 0 && d3 * d4 < 0 {
        return Contact::Cross;
    }
    let within = |p: P2, q: P2, r: P2| {
        p[0].min(q[0]) <= r[0]
            && r[0] <= p[0].max(q[0])
            && p[1].min(q[1]) <= r[1]
            && r[1] <= p[1].max(q[1])
    };
    if (d1 == 0 && within(a, b, c))
        || (d2 == 0 && within(a, b, d))
        || (d3 == 0 && within(c, d, a))
        || (d4 == 0 && within(c, d, b))
    {
        return Contact::Touch;
    }
    Contact::None
}

fn point_in_triangle_2d(p: P2, t: &[P2; 3]) -> Contact {
    let s0 = sign_i(orient2d(t[0][0], t[0][1], t[1][0], t[1][1], p[0], p[1]));
    let s1 = sign_i(orient2d(t[1][0], t[1][1], t[2][0], t[2][1], p[0], p[1]));
    let s2 = sign_i(orient2d(t[2][0], t[2][1], t[0][0], t[0][1], p[0], p[1]));
    let orientation = sign_i(orient2d(t[0][0], t[0][1], t[1][0], t[1][1], t[2][0], t[2][1]));
    if s0 == orientation && s1 == orientation && s2 == orientation {
        Contact::Cross
    } else if (s0 == orientation || s0 == 0)
        && (s1 == orientation || s1 == 0)
        && (s2 == orientation || s2 == 0)
    {
        Contact::Touch
    } else {
        Contact::None
    }
}

fn facing_sign(t1: &[Vec3; 3], t2: &[Vec3; 3]) -> i32 {
    sign_i(dot(normal_of(t1), normal_of(t2)))
}

fn overlap_width(t: &[Vec3; 3], a: &[P2; 3], b: &[P2; 3]) -> f64 {
    let signed_area = |poly: &[P2]| -> f64 {
        let mut s = 0.0;
        for k in 0..poly.len() {
            let p = poly[k];
            let q = poly[(k + 1) % poly.len()];
            s += p[0] * q[1] - q[0] * p[1];
        }
        s * 0.5
    };
    let ccw = |poly: &[P2; 3]| -> Vec<P2> {
        let mut v = poly.to_vec();
        if signed_area(&v) < 0.0 {
            v.reverse();
        }
        v
    };
    let mut clipped = ccw(a);
    let clip = ccw(b);
    for k in 0..3 {
        if clipped.is_empty() {
            break;
        }
        let e0 = clip[k];
        let e1 = clip[(k + 1) % 3];
        let inside = |p: P2| (e1[0] - e0[0]) * (p[1] - e0[1]) - (e1[1] - e0[1]) * (p[0] - e0[0]) >= 0.0;
        let mut next = Vec::new();
        for m in 0..clipped.len() {
            let p = clipped[m];
            let q = clipped[(m + 1) % clipped.len()];
            let pi = inside(p);
            let qi = inside(q);
            if pi {
                next.push(p);
            }
            if pi != qi {
                let dx = e1[0] - e0[0];
                let dy = e1[1] - e0[1];
                let num = dx * (p[1] - e0[1]) - dy * (p[0] - e0[0]);
                let den = dx * (p[1] - q[1]) - dy * (p[0] - q[0]);
                let s = if den == 0.0 { 0.0 } else { num / den };
                next.push([p[0] + (q[0] - p[0]) * s, p[1] + (q[1] - p[1]) * s]);
            }
        }
        clipped = next;
    }
    if clipped.len() < 3 {
        return 0.0;
    }
    let area = signed_area(&clipped).abs();
    let mut perimeter = 0.0;
    for k in 0..clipped.len() {
        let p = clipped[k];
        let q = clipped[(k + 1) % clipped.len()];
        let dx = q[0] - p[0];
        let dy = q[1] - p[1];
        perimeter += (dx * dx + dy * dy).sqrt();
    }
    if perimeter == 0.0 {
        return 0.0;
    }
    let n = normal_of(t);
    let len = length(n);
    let kept = n[0].abs().max(n[1].abs()).max(n[2].abs()) / len;
    (2.0 * area) / perimeter / kept
}

fn coplanar_contact(t1: &[Vec3; 3], t2: &[Vec3; 3], boundary: bool, tolerance: f64) -> Contact {
    let (i, j) = drop_axis(t1);
    let a: [P2; 3] = [
        [t1[0][i], t1[0][j]],
        [t1[1][i], t1[1][j]],
        [t1[2][i], t1[2][j]],
    ];
    let b: [P2; 3] = [
        [t2[0][i], t2[0][j]],
        [t2[1][i], t2[1][j]],
        [t2[2][i], t2[2][j]],
    ];
    let centroid = |t: &[P2; 3]| -> P2 {
        [
            (t[0][0] + t[1][0] + t[2][0]) / 3.0,
            (t[0][1] + t[1][1] + t[2][1]) / 3.0,
        ]
    };
    let mut edge = Contact::None;
    let mut overlap = point_in_triangle_2d(centroid(&a), &b) == Contact::Cross
        || point_in_triangle_2d(centroid(&b), &a) == Contact::Cross;
    for k in 0..3 {
        if overlap {
            break;
        }
        for l in 0..3 {
            let ec = segments_contact_2d(a[k], a[(k + 1) % 3], b[l], b[(l + 1) % 3]);
            if ec == Contact::Cross {
                overlap = true;
            }
            edge = edge.strongest(ec);
        }
        let in_a = point_in_triangle_2d(b[k], &a);
        let in_b = point_in_triangle_2d(a[k], &b);
        if in_a == Contact::Cross || in_b == Contact::Cross {
            overlap = true;
        }
        edge = edge.strongest(in_a.strongest(in_b));
    }
    if overlap {
        if facing_sign(t1, t2) <= 0 {
            return Contact::Touch;
        }
        return if tolerance > 0.0 && overlap_width(t1, &a, &b) <= tolerance {
            Contact::Touch
        } else {
            Contact::Cross
        };
    }
    if boundary && edge != Contact::None {
        Contact::Touch
    } else {
        Contact::None
    }
}

fn segment_triangle_sides(p: Vec3, q: Vec3, t: &[Vec3; 3], sp: i32, sq: i32) -> Contact {
    if sp * sq > 0 {
        return Contact::None;
    }
    if sp == 0 && sq == 0 {
        let (i, j) = drop_axis(t);
        let s0 = [p[i], p[j]];
        let s1 = [q[i], q[j]];
        let tri = [
            [t[0][i], t[0][j]],
            [t[1][i], t[1][j]],
            [t[2][i], t[2][j]],
        ];
        let mut out = Contact::None;
        for k in 0..3 {
            out = out.strongest(segments_contact_2d(s0, s1, tri[k], tri[(k + 1) % 3]));
        }
        let inside = point_in_triangle_2d(s0, &tri).strongest(point_in_triangle_2d(s1, &tri));
        return if out == Contact::None && inside == Contact::None {
            Contact::None
        } else {
            Contact::Touch
        };
    }
    let e0 = sign_i(orient3d(p, q, t[0], t[1]));
    let e1 = sign_i(orient3d(p, q, t[1], t[2]));
    let e2 = sign_i(orient3d(p, q, t[2], t[0]));
    let pierces = (e0 > 0 && e1 > 0 && e2 > 0) || (e0 < 0 && e1 < 0 && e2 < 0);
    let grazes =
        !pierces && ((e0 >= 0 && e1 >= 0 && e2 >= 0) || (e0 <= 0 && e1 <= 0 && e2 <= 0));
    if !pierces && !grazes {
        return Contact::None;
    }
    if pierces && sp != 0 && sq != 0 {
        Contact::Cross
    } else {
        Contact::Touch
    }
}

fn segment_triangle_contact(p: Vec3, q: Vec3, t: &[Vec3; 3]) -> Contact {
    segment_triangle_sides(
        p,
        q,
        t,
        sign_i(orient3d(t[0], t[1], t[2], p)),
        sign_i(orient3d(t[0], t[1], t[2], q)),
    )
}

fn within_plane_of(t: &[Vec3; 3], plane: &[Vec3; 3], tolerance: f64) -> bool {
    let o = plane[0];
    let n = normal_of(plane);
    let len = length(n);
    if len == 0.0 {
        return false;
    }
    for &p in t {
        let d = dot(sub(p, o), n);
        if !(d.abs() / len <= tolerance) {
            return false;
        }
    }
    true
}

fn near_coplanar(t1: &[Vec3; 3], t2: &[Vec3; 3], tolerance: f64) -> bool {
    within_plane_of(t1, t2, tolerance) && within_plane_of(t2, t1, tolerance)
}

fn is_coplanar(t1: &[Vec3; 3], t2: &[Vec3; 3]) -> bool {
    orient3d(t1[0], t1[1], t1[2], t2[0]) == 0.0
        && orient3d(t1[0], t1[1], t1[2], t2[1]) == 0.0
        && orient3d(t1[0], t1[1], t1[2], t2[2]) == 0.0
}

pub fn triangle_contact_exact(t1: &[Vec3; 3], t2: &[Vec3; 3], tolerance: f64) -> Contact {
    if tolerance > 0.0 && near_coplanar(t1, t2, tolerance) {
        return coplanar_contact(t1, t2, true, tolerance);
    }
    let s2 = [
        sign_i(orient3d(t1[0], t1[1], t1[2], t2[0])),
        sign_i(orient3d(t1[0], t1[1], t1[2], t2[1])),
        sign_i(orient3d(t1[0], t1[1], t1[2], t2[2])),
    ];
    if (s2[0] > 0 && s2[1] > 0 && s2[2] > 0) || (s2[0] < 0 && s2[1] < 0 && s2[2] < 0) {
        return Contact::None;
    }
    let s1 = [
        sign_i(orient3d(t2[0], t2[1], t2[2], t1[0])),
        sign_i(orient3d(t2[0], t2[1], t2[2], t1[1])),
        sign_i(orient3d(t2[0], t2[1], t2[2], t1[2])),
    ];
    if (s1[0] > 0 && s1[1] > 0 && s1[2] > 0) || (s1[0] < 0 && s1[1] < 0 && s1[2] < 0) {
        return Contact::None;
    }
    if s2[0] == 0 && s2[1] == 0 && s2[2] == 0 {
        return coplanar_contact(t1, t2, true, tolerance);
    }
    let mut out = Contact::None;
    for k in 0..3 {
        let next = (k + 1) % 3;
        out = out.strongest(segment_triangle_sides(t1[k], t1[next], t2, s1[k], s1[next]));
        out = out.strongest(segment_triangle_sides(t2[k], t2[next], t1, s2[k], s2[next]));
    }
    out
}

pub fn corner_contact(t1: &[Vec3; 3], t2: &[Vec3; 3], tolerance: f64) -> Contact {
    if is_coplanar(t1, t2) || (tolerance > 0.0 && near_coplanar(t1, t2, tolerance)) {
        return coplanar_contact(t1, t2, false, tolerance);
    }
    segment_triangle_contact(t1[1], t1[2], t2)
        .strongest(segment_triangle_contact(t2[1], t2[2], t1))
}

pub fn edge_contact(t1: &[Vec3; 3], t2: &[Vec3; 3], tolerance: f64) -> Contact {
    if is_coplanar(t1, t2) || (tolerance > 0.0 && near_coplanar(t1, t2, tolerance)) {
        coplanar_contact(t1, t2, false, tolerance)
    } else {
        Contact::None
    }
}

fn section_pts(t: &[Vec3; 3], plane: &[Vec3; 3]) -> Vec<Vec3> {
    let n = normal_of(plane);
    let o = plane[0];
    let d = [
        dot(sub(t[0], o), n),
        dot(sub(t[1], o), n),
        dot(sub(t[2], o), n),
    ];
    let mut out = Vec::with_capacity(3);
    for k in 0..3 {
        let a = t[k];
        let b = t[(k + 1) % 3];
        let da = d[k];
        let db = d[(k + 1) % 3];
        if da == 0.0 {
            out.push(a);
        }
        if da * db < 0.0 {
            let s = da / (da - db);
            out.push([
                a[0] + (b[0] - a[0]) * s,
                a[1] + (b[1] - a[1]) * s,
                a[2] + (b[2] - a[2]) * s,
            ]);
        }
    }
    out
}

fn crossing_segment(t1: &[Vec3; 3], t2: &[Vec3; 3]) -> Option<[Vec3; 2]> {
    let line = cross(normal_of(t1), normal_of(t2));
    let span = dot(line, line);
    let s1 = section_pts(t1, t2);
    let s2 = section_pts(t2, t1);
    if span == 0.0 || s1.is_empty() || s2.is_empty() {
        return None;
    }
    let base = s1[0];
    let at = |p: Vec3| dot(sub(p, base), line);
    let mut lo1 = f64::INFINITY;
    let mut hi1 = f64::NEG_INFINITY;
    for &p in &s1 {
        let r = at(p);
        lo1 = lo1.min(r);
        hi1 = hi1.max(r);
    }
    let mut lo2 = f64::INFINITY;
    let mut hi2 = f64::NEG_INFINITY;
    for &p in &s2 {
        let r = at(p);
        lo2 = lo2.min(r);
        hi2 = hi2.max(r);
    }
    let lo = lo1.max(lo2);
    let hi = hi1.min(hi2);
    if lo > hi {
        return None;
    }
    let pt = |r: f64| -> Vec3 {
        [
            base[0] + (line[0] * r) / span,
            base[1] + (line[1] * r) / span,
            base[2] + (line[2] * r) / span,
        ]
    };
    Some([pt(lo), pt(hi)])
}

fn distance_to_segment(p: Vec3, a: Vec3, b: Vec3) -> f64 {
    let ab = sub(b, a);
    let span = dot(ab, ab);
    let t = if span == 0.0 {
        0.0
    } else {
        (dot(sub(p, a), ab) / span).clamp(0.0, 1.0)
    };
    let q = sub(p, add(a, scale(ab, t)));
    length(q)
}

fn shallow(t1: &[Vec3; 3], t2: &[Vec3; 3], edges: &[[Vec3; 2]], tolerance: f64) -> bool {
    let Some([s0, s1]) = crossing_segment(t1, t2) else {
        return true;
    };
    edges
        .iter()
        .any(|&[a, b]| distance_to_segment(s0, a, b) <= tolerance && distance_to_segment(s1, a, b) <= tolerance)
}

pub fn point_triangle_distance(p: Vec3, t: &[Vec3; 3]) -> f64 {
    let [a, b, c] = *t;
    let n = normal_of(t);
    let span = length(n);
    if span > 0.0 {
        let d = dot(sub(p, a), n) / span;
        let q = [
            p[0] - (n[0] * d) / span,
            p[1] - (n[1] * d) / span,
            p[2] - (n[2] * d) / span,
        ];
        let inside = (0..3).all(|k| {
            let e0 = t[k];
            let e1 = t[(k + 1) % 3];
            dot(normal_of(&[e0, e1, q]), n) >= 0.0
        });
        if inside {
            return d.abs();
        }
    }
    distance_to_segment(p, a, b)
        .min(distance_to_segment(p, b, c))
        .min(distance_to_segment(p, c, a))
}

/// Van Oosterom-Strackee solid angle winding number of `p` against `triangles`.
fn winding_number_tris(p: Vec3, triangles: &[[Vec3; 3]]) -> f64 {
    let mut solid = 0.0;
    for t in triangles {
        let a = sub(t[0], p);
        let b = sub(t[1], p);
        let c = sub(t[2], p);
        let la = length(a);
        let lb = length(b);
        let lc = length(c);
        let num = dot(a, cross(b, c));
        let den = la * lb * lc + dot(a, b) * lc + dot(b, c) * la + dot(c, a) * lb;
        solid += 2.0 * atan2(num, den);
    }
    solid / (4.0 * std::f64::consts::PI)
}

pub struct EdgeComponents {
    pub of: HashMap<i32, usize>,
    pub faces: Vec<Vec<i32>>,
    pub closed: Vec<bool>,
}

pub fn edge_components(mesh: &EditMesh) -> EdgeComponents {
    let mut of: HashMap<i32, usize> = HashMap::new();
    let mut faces: Vec<Vec<i32>> = Vec::new();
    let mut closed: Vec<bool> = Vec::new();
    for seed in mesh.faces() {
        if of.contains_key(&seed) {
            continue;
        }
        let id = faces.len();
        let mut list = Vec::new();
        let mut is_closed = true;
        let mut stack = vec![seed];
        of.insert(seed, id);
        while let Some(f) = stack.pop() {
            list.push(f);
            for h in mesh.face_halves(f) {
                let g = mesh.h_face[(h ^ 1) as usize];
                if g == NONE {
                    is_closed = false;
                } else if !of.contains_key(&g) {
                    of.insert(g, id);
                    stack.push(g);
                }
            }
        }
        faces.push(list);
        closed.push(is_closed);
    }
    EdgeComponents { of, faces, closed }
}

fn reaches_into(
    mesh: &EditMesh,
    inner: &[i32],
    outer: &[i32],
    triangles: &[[Vec3; 3]],
    tolerance: f64,
) -> bool {
    let mut samples = Vec::new();
    let mut seen = HashSet::new();
    for &f in inner {
        samples.push(face_centroid(mesh, f));
        for v in mesh.face_vertices(f) {
            if seen.insert(v) {
                samples.push(mesh.position(v));
            }
        }
    }
    let mut box_lo = [f64::INFINITY; 3];
    let mut box_hi = [f64::NEG_INFINITY; 3];
    for &f in outer {
        for v in mesh.face_vertices(f) {
            let p = mesh.position(v);
            for a in 0..3 {
                box_lo[a] = box_lo[a].min(p[a]);
                box_hi[a] = box_hi[a].max(p[a]);
            }
        }
    }
    let mut max_abs = 0.0f64;
    let boxes: Vec<([f64; 3], [f64; 3])> = triangles
        .iter()
        .map(|t| {
            let mut lo = [f64::INFINITY; 3];
            let mut hi = [f64::NEG_INFINITY; 3];
            for &p in t {
                for a in 0..3 {
                    lo[a] = lo[a].min(p[a]);
                    hi[a] = hi[a].max(p[a]);
                    max_abs = max_abs.max(p[a].abs());
                }
            }
            (lo, hi)
        })
        .collect();
    let slack = 1e-12 * (1.0 + max_abs);
    let limit = tolerance + slack;
    samples.iter().any(|&p| {
        if (0..3).any(|a| p[a] < box_lo[a] || p[a] > box_hi[a]) {
            return false;
        }
        if winding_number_tris(p, triangles) <= 0.5 {
            return false;
        }
        for (idx, t) in triangles.iter().enumerate() {
            let (lo, hi) = boxes[idx];
            if (0..3).any(|a| p[a] < lo[a] - limit || p[a] > hi[a] + limit) {
                continue;
            }
            if point_triangle_distance(p, t) <= tolerance {
                return false;
            }
        }
        true
    })
}

/// Exact face contacts of `mesh` (optionally restricted to pairs touching `only`).
pub fn face_contacts(
    mesh: &EditMesh,
    limit: usize,
    tolerance: f64,
    only: Option<&HashSet<i32>>,
) -> (Vec<FaceContact>, usize) {
    struct Tri {
        face: i32,
        verts: [i32; 3],
        points: [Vec3; 3],
        lo: [f64; 3],
        hi: [f64; 3],
    }
    let mut tris: Vec<Tri> = Vec::new();
    let mut set_ids: HashMap<Vec<i32>, i32> = HashMap::new();
    let mut vertex_set: Vec<i32> = vec![NONE; mesh.face_high_water.max(0) as usize];
    let mut set_id_of = |f: i32| -> i32 {
        let fu = f as usize;
        if vertex_set[fu] != NONE {
            return vertex_set[fu];
        }
        let mut vs = mesh.face_vertices(f);
        vs.sort_unstable();
        let next_id = set_ids.len() as i32;
        let id = *set_ids.entry(vs).or_insert(next_id);
        vertex_set[fu] = id;
        id
    };
    let boundary = |f: i32| -> Vec<[Vec3; 2]> {
        let pts: Vec<Vec3> = mesh
            .face_vertices(f)
            .into_iter()
            .map(|v| mesh.position(v))
            .collect();
        (0..pts.len())
            .map(|i| [pts[i], pts[(i + 1) % pts.len()]])
            .collect()
    };

    let mut reach_lo = [f64::INFINITY; 3];
    let mut reach_hi = [f64::NEG_INFINITY; 3];
    if let Some(only_set) = only {
        for &f in only_set {
            if !mesh.is_face_alive(f) {
                continue;
            }
            for v in mesh.face_vertices(f) {
                let p = mesh.position(v);
                for a in 0..3 {
                    reach_lo[a] = reach_lo[a].min(p[a] - tolerance);
                    reach_hi[a] = reach_hi[a].max(p[a] + tolerance);
                }
            }
        }
    }

    for f in mesh.faces() {
        let verts = mesh.face_vertices(f);
        let points: Vec<Vec3> = verts.iter().map(|&v| mesh.position(v)).collect();
        if let Some(only_set) = only {
            if !only_set.contains(&f) {
                let mut near = true;
                for a in 0..3 {
                    let mut lo = f64::INFINITY;
                    let mut hi = f64::NEG_INFINITY;
                    for &p in &points {
                        lo = lo.min(p[a]);
                        hi = hi.max(p[a]);
                    }
                    if !(lo <= reach_hi[a] && hi >= reach_lo[a]) {
                        near = false;
                        break;
                    }
                }
                if !near {
                    continue;
                }
            }
        }
        let Some(indices) = triangulate_loop(&points) else {
            continue;
        };
        for chunk in indices.chunks_exact(3) {
            let p0 = points[chunk[0]];
            let p1 = points[chunk[1]];
            let p2 = points[chunk[2]];
            tris.push(Tri {
                face: f,
                verts: [verts[chunk[0]], verts[chunk[1]], verts[chunk[2]]],
                points: [p0, p1, p2],
                lo: [
                    p0[0].min(p1[0]).min(p2[0]),
                    p0[1].min(p1[1]).min(p2[1]),
                    p0[2].min(p1[2]).min(p2[2]),
                ],
                hi: [
                    p0[0].max(p1[0]).max(p2[0]),
                    p0[1].max(p1[1]).max(p2[1]),
                    p0[2].max(p1[2]).max(p2[2]),
                ],
            });
        }
    }
    tris.sort_by(|a, b| a.lo[0].total_cmp(&b.lo[0]));
    let count = tris.len();
    let mut next_wanted = vec![count; count + 1];
    for i in (0..count).rev() {
        let is_w = only.map_or(true, |s| s.contains(&tris[i].face));
        next_wanted[i] = if is_w { i } else { next_wanted[i + 1] };
    }

    let mut seen: BTreeMap<(i32, i32), FaceContact> = BTreeMap::new();
    let mut total = 0usize;
    for i in 0..count {
        let wanted = next_wanted[i] == i;
        let reach0 = tris[i].hi[0] + tolerance;
        let reach1 = tris[i].hi[1] + tolerance;
        let reach2 = tris[i].hi[2] + tolerance;
        let from1 = tris[i].lo[1];
        let from2 = tris[i].lo[2];
        let mut j = if wanted { i + 1 } else { next_wanted[i + 1] };
        while j < count {
            if tris[j].lo[0] > reach0 {
                break;
            }
            if tris[j].face != tris[i].face
                && !(tris[j].lo[1] > reach1
                    || from1 > tris[j].hi[1] + tolerance
                    || tris[j].lo[2] > reach2
                    || from2 > tris[j].hi[2] + tolerance)
            {
                let a = &tris[i];
                let b = &tris[j];
                let mut shared = 0usize;
                let mut first_shared = NONE;
                for &v in &a.verts {
                    if v == b.verts[0] || v == b.verts[1] || v == b.verts[2] {
                        if shared == 0 {
                            first_shared = v;
                        }
                        shared += 1;
                    }
                }
                if shared < 3 && set_id_of(a.face) != set_id_of(b.face) {
                    let mut contact = match shared {
                        0 => triangle_contact_exact(&a.points, &b.points, tolerance),
                        2 => edge_contact(&a.points, &b.points, tolerance),
                        _ => {
                            let rot = |t: &Tri| -> [Vec3; 3] {
                                let k = t.verts.iter().position(|&v| v == first_shared).unwrap();
                                [t.points[k], t.points[(k + 1) % 3], t.points[(k + 2) % 3]]
                            };
                            corner_contact(&rot(a), &rot(b), tolerance)
                        }
                    };
                    if contact != Contact::None {
                        if contact == Contact::Cross
                            && !is_coplanar(&a.points, &b.points)
                            && !near_coplanar(&a.points, &b.points, tolerance)
                        {
                            let mut edges = boundary(a.face);
                            edges.extend(boundary(b.face));
                            if shallow(&a.points, &b.points, &edges, tolerance) {
                                contact = Contact::Touch;
                            }
                        }
                        let key = if a.face < b.face {
                            (a.face, b.face)
                        } else {
                            (b.face, a.face)
                        };
                        match seen.get_mut(&key) {
                            None => {
                                total += 1;
                                seen.insert(
                                    key,
                                    FaceContact {
                                        faces: [key.0, key.1],
                                        contact,
                                    },
                                );
                            }
                            Some(existing) => {
                                if existing.contact == Contact::Touch && contact == Contact::Cross {
                                    existing.contact = Contact::Cross;
                                }
                            }
                        }
                    }
                }
            }
            j = if wanted { j + 1 } else { next_wanted[j + 1] };
        }
    }

    if seen.values().any(|c| c.contact != Contact::Cross) {
        let parts = edge_components(mesh);
        let mut comp_tris: HashMap<usize, Vec<[Vec3; 3]>> = HashMap::new();
        for t in &tris {
            if let Some(&c) = parts.of.get(&t.face) {
                comp_tris.entry(c).or_default().push(t.points);
            }
        }
        let mut verdict: HashMap<(usize, usize), bool> = HashMap::new();
        for contact in seen.values_mut() {
            if contact.contact == Contact::Cross {
                continue;
            }
            let (Some(&ca), Some(&cb)) = (
                parts.of.get(&contact.faces[0]),
                parts.of.get(&contact.faces[1]),
            ) else {
                continue;
            };
            if ca == cb || !parts.closed[ca] || !parts.closed[cb] {
                continue;
            }
            let pair = if ca < cb { (ca, cb) } else { (cb, ca) };
            let deep = *verdict.entry(pair).or_insert_with(|| {
                let ta = comp_tris.get(&ca).map_or(&[][..], Vec::as_slice);
                let tb = comp_tris.get(&cb).map_or(&[][..], Vec::as_slice);
                reaches_into(mesh, &parts.faces[ca], &parts.faces[cb], tb, tolerance)
                    || reaches_into(mesh, &parts.faces[cb], &parts.faces[ca], ta, tolerance)
            });
            if deep {
                contact.contact = Contact::Cross;
            }
        }
    }

    let mut contacts: Vec<FaceContact> = seen.into_values().collect();
    contacts.sort_by(|x, y| {
        let rank = |c: Contact| if c == Contact::Cross { 0u8 } else { 1u8 };
        rank(x.contact).cmp(&rank(y.contact))
    });
    contacts.truncate(limit);
    (contacts, total)
}

pub fn contact_pairs(
    mesh: &EditMesh,
    faces: &HashSet<i32>,
    tolerance: f64,
) -> HashSet<(i32, i32)> {
    let (contacts, _) = face_contacts(mesh, usize::MAX, tolerance, Some(faces));
    contacts
        .into_iter()
        .map(|c| {
            let [a, b] = c.faces;
            if a < b { (a, b) } else { (b, a) }
        })
        .collect()
}
