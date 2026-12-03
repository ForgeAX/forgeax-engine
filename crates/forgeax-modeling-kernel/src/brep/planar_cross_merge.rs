//! Coplanar cell merging, carried circular through-hole tracking, hole-bridging into simple
//! polygons, non-convex ray location, and face component counting for planar crossing booleans.
//!
//! Matches `@forgeax/engine-modeling`'s `src/brep/planar-cross-merge.ts`.

use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet};

use crate::brep::adjacency::group_members;
use crate::brep::types::{BrepShape, Curve, Frame, Surface};
use crate::brep::vec::{
    add3, contains_projected, cross3, dist3, dot3, len3, ortho_basis, point_segment_dist3,
    ring_boundary_dist3, scale3, sub3, unit3, P2, P3,
};

// ---- Carried circular through-holes -----------------------------------------------------------

/// Cylindrical lateral wall of a drilled through-hole carried across a planar crossing boolean.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CarriedLateral {
    pub face: usize,
    pub probe: P3,
    pub axis: P3,
    pub centre: P3,
    pub radius: f64,
    pub loops: [usize; 2],
}

/// Circular inner loop on a planar cap face belonging to a carried through-hole.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CircleHole {
    pub face: usize,
    pub loop_idx: usize,
    pub centre: P3,
    pub radius: f64,
    pub lateral: usize,
}

/// All carried circular through-holes extracted from a holed solid.
#[derive(Debug, Clone, PartialEq)]
pub struct CarriedHoles {
    pub laterals: Vec<CarriedLateral>,
    pub holes: Vec<CircleHole>,
    pub lateral_faces: BTreeSet<usize>,
    pub hole_loops: BTreeSet<usize>,
}

/// Result of testing whether a planar face region holds a carried circle hole.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CircleContainment {
    Inside,
    Outside,
    Touching,
}

#[derive(Debug, Clone, Copy)]
struct CircleCurve {
    frame: Frame,
    radius: f64,
}

#[derive(Debug, Clone, Copy)]
struct HoleEnd {
    face: usize,
    loop_idx: usize,
    curve: CircleCurve,
}

fn single_circle_loop(shape: &BrepShape, loop_idx: usize) -> Option<(usize, CircleCurve)> {
    let l = shape.loops.get(loop_idx)?;
    if l.outer || l.coedges.len() != 1 {
        return None;
    }
    let edge = shape.coedges.get(l.coedges[0])?.edge;
    let e = shape.edges.get(edge)?;
    if e.curve < 0 {
        return None;
    }
    let Curve::Circle { frame, radius } = shape.curves.get(e.curve as usize)? else {
        return None;
    };
    Some((
        edge,
        CircleCurve {
            frame: *frame,
            radius: *radius,
        },
    ))
}

/// The carried holes of `shape`, or `None` when any curved face is not a drilled through-hole.
pub fn carried_holes(shape: &BrepShape) -> Option<CarriedHoles> {
    let mut hole_by_edge: BTreeMap<usize, HoleEnd> = BTreeMap::new();
    for (f, face) in shape.faces.iter().enumerate() {
        if !matches!(shape.surfaces.get(face.surface), Some(Surface::Plane { .. })) {
            continue;
        }
        for &loop_idx in &face.loops {
            if let Some((edge, curve)) = single_circle_loop(shape, loop_idx) {
                hole_by_edge.insert(
                    edge,
                    HoleEnd {
                        face: f,
                        loop_idx,
                        curve,
                    },
                );
            }
        }
    }

    let mut laterals: Vec<CarriedLateral> = Vec::new();
    let mut holes: Vec<CircleHole> = Vec::new();
    for (f, face) in shape.faces.iter().enumerate() {
        let surface = shape.surfaces.get(face.surface)?;
        if matches!(surface, Surface::Plane { .. }) {
            continue;
        }
        let Surface::Cylinder { frame, radius } = *surface else {
            return None;
        };
        if face.loops.len() != 1 {
            return None;
        }
        let lp = shape.loops.get(face.loops[0])?;
        if lp.coedges.len() != 4 {
            return None;
        }
        let mut ends: Vec<HoleEnd> = Vec::new();
        for &ci in &lp.coedges {
            let edge = shape.coedges.get(ci)?.edge;
            let e = shape.edges.get(edge);
            let curve = e.and_then(|ed| {
                if ed.curve < 0 {
                    None
                } else {
                    shape.curves.get(ed.curve as usize)
                }
            });
            if matches!(curve, Some(Curve::Line { .. })) {
                continue;
            }
            let &hole = hole_by_edge.get(&edge)?;
            ends.push(hole);
        }
        if ends.len() != 2 {
            return None;
        }
        let a = ends[0];
        let b = ends[1];
        let axis = frame.z;
        for &end in &ends {
            let end_face = shape.faces.get(end.face)?;
            let Surface::Plane { frame: pf } = shape.surfaces.get(end_face.surface)? else {
                return None;
            };
            if (dot3(pf.z, axis).abs() - 1.0).abs() > 1e-9 {
                return None;
            }
        }
        let mid = scale3(add3(a.curve.frame.o, b.curve.frame.o), 0.5);
        let lateral = laterals.len();
        laterals.push(CarriedLateral {
            face: f,
            probe: add3(mid, scale3(frame.x, radius)),
            axis,
            centre: a.curve.frame.o,
            radius,
            loops: [a.loop_idx, b.loop_idx],
        });
        for &end in &ends {
            holes.push(CircleHole {
                face: end.face,
                loop_idx: end.loop_idx,
                centre: end.curve.frame.o,
                radius: end.curve.radius,
                lateral,
            });
        }
    }
    if holes.len() != hole_by_edge.len() {
        return None;
    }
    let lateral_faces = laterals.iter().map(|l| l.face).collect();
    let hole_loops = holes.iter().map(|h| h.loop_idx).collect();
    Some(CarriedHoles {
        laterals,
        holes,
        lateral_faces,
        hole_loops,
    })
}

fn origin_seg_dist2(ax: f64, ay: f64, bx: f64, by: f64) -> f64 {
    let dx = bx - ax;
    let dy = by - ay;
    let l2 = dx * dx + dy * dy;
    let t = if l2 == 0.0 {
        0.0
    } else {
        (-(ax * dx + ay * dy) / l2).clamp(0.0, 1.0)
    };
    let px = ax + dx * t;
    let py = ay + dy * t;
    (px * px + py * py).sqrt()
}

fn winds_around_origin(ring: &[P2]) -> bool {
    let mut winding: i32 = 0;
    let n = ring.len();
    for i in 0..n {
        let [ax, ay] = ring[i];
        let [bx, by] = ring[(i + 1) % n];
        let turn = ax * by - ay * bx;
        if ay <= 0.0 {
            if by > 0.0 && turn > 0.0 {
                winding += 1;
            }
        } else if by <= 0.0 && turn < 0.0 {
            winding -= 1;
        }
    }
    winding != 0
}

fn project_to_basis(pts: &[P3], origin: P3, u: P3, v: P3) -> Vec<P2> {
    pts.iter()
        .map(|&p| {
            let w = sub3(p, origin);
            [dot3(w, u), dot3(w, v)]
        })
        .collect()
}

fn clears_ring2(ring: &[P2], min_dist: f64) -> bool {
    let n = ring.len();
    for i in 0..n {
        let [ax, ay] = ring[i];
        let [bx, by] = ring[(i + 1) % n];
        if !(origin_seg_dist2(ax, ay, bx, by) > min_dist) {
            return false;
        }
    }
    true
}

/// True when every polygon ring stays strictly clear of `lateral`'s cylinder bore (by `tol`).
pub fn clear_of_faces<P: AsRef<[P3]>>(
    lateral: &CarriedLateral,
    polygons: &[P],
    tol: f64,
) -> bool {
    let (u, v) = ortho_basis(lateral.axis);
    for polygon in polygons {
        let ring = project_to_basis(polygon.as_ref(), lateral.centre, u, v);
        if winds_around_origin(&ring) || !clears_ring2(&ring, lateral.radius + tol) {
            return false;
        }
    }
    true
}

/// Classify whether a planar face region (`rings[0]` outer, `rings[1..]` holes) strictly contains
/// `hole`, excludes it, or comes within `tol` of its boundary.
pub fn holds_circle<P: AsRef<[P3]>>(
    rings: &[P],
    hole: &CircleHole,
    normal: P3,
    tol: f64,
) -> CircleContainment {
    let (u, v) = ortho_basis(normal);
    let mut inside = false;
    for (k, ring_pts) in rings.iter().enumerate() {
        let ring = project_to_basis(ring_pts.as_ref(), hole.centre, u, v);
        if !clears_ring2(&ring, hole.radius + tol) {
            return CircleContainment::Touching;
        }
        let winds = winds_around_origin(&ring);
        if k == 0 {
            inside = winds;
        } else if winds {
            inside = false;
        }
    }
    if inside {
        CircleContainment::Inside
    } else {
        CircleContainment::Outside
    }
}

// ---- Hole-bridging into simple polygons -------------------------------------------------------

type Segment = (P3, P3);

struct HoleRegion {
    outer: Vec<P3>,
    holes: Vec<Vec<P3>>,
}

#[inline]
fn dominant_axis(normal: P3) -> usize {
    let nx = normal[0].abs();
    let ny = normal[1].abs();
    let nz = normal[2].abs();
    if nx >= ny && nx >= nz {
        0
    } else if ny >= nz {
        1
    } else {
        2
    }
}

#[inline]
fn project_drop_axis(p: P3, axis: usize) -> P2 {
    match axis {
        0 => [p[1], p[2]],
        1 => [p[2], p[0]],
        _ => [p[0], p[1]],
    }
}

#[inline]
fn orient2(a: P2, b: P2, c: P2) -> f64 {
    (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
}

#[inline]
fn contains3(ring: &[P3], p: P3, normal: P3) -> bool {
    contains_projected(ring, p, normal, |&q| q)
}

fn signed_area3(ring: &[P3], normal: P3) -> f64 {
    if ring.len() < 3 {
        return 0.0;
    }
    let origin = ring[0];
    let mut s = 0.0;
    for i in 1..(ring.len() - 1) {
        s += dot3(
            normal,
            cross3(sub3(ring[i], origin), sub3(ring[i + 1], origin)),
        );
    }
    s / 2.0
}

fn visible_bridge(
    h: P3,
    o: P3,
    edges: &[Segment],
    extra: Option<Segment>,
    region: &HoleRegion,
    axis: usize,
    normal: P3,
    tol: f64,
) -> bool {
    let hp = project_drop_axis(h, axis);
    let op = project_drop_axis(o, axis);
    for &(a, b) in edges.iter().chain(extra.iter()) {
        if dist3(a, h) > tol && dist3(a, o) > tol && point_segment_dist3(a, h, o) <= tol {
            return false;
        }
        if dist3(b, h) > tol && dist3(b, o) > tol && point_segment_dist3(b, h, o) <= tol {
            return false;
        }
        if dist3(a, h) <= tol || dist3(a, o) <= tol || dist3(b, h) <= tol || dist3(b, o) <= tol {
            continue;
        }
        let ap = project_drop_axis(a, axis);
        let bp = project_drop_axis(b, axis);
        if orient2(hp, op, ap) * orient2(hp, op, bp) < 0.0
            && orient2(ap, bp, hp) * orient2(ap, bp, op) < 0.0
        {
            return false;
        }
    }
    let mid: P3 = [
        (h[0] + o[0]) / 2.0,
        (h[1] + o[1]) / 2.0,
        (h[2] + o[2]) / 2.0,
    ];
    contains3(&region.outer, mid, normal)
        && !region.holes.iter().any(|hole| contains3(hole, mid, normal))
}

fn ring_arc(ring: &[P3], from: usize, to: usize) -> Vec<P3> {
    let mut out = Vec::new();
    let n = ring.len();
    let mut i = from;
    loop {
        out.push(ring[i]);
        if i == to {
            return out;
        }
        i = (i + 1) % n;
    }
}

#[derive(Debug, Clone, Copy)]
struct BridgeCandidate {
    hi: usize,
    oi: usize,
    length: f64,
}

fn cut_once(region: &HoleRegion, normal: P3, tol: f64) -> Option<[HoleRegion; 2]> {
    let axis = dominant_axis(normal);
    let hole = region.holes.first()?;
    let mut edges: Vec<Segment> = Vec::new();
    for ring in std::iter::once(&region.outer).chain(region.holes.iter()) {
        let n = ring.len();
        for i in 0..n {
            edges.push((ring[i], ring[(i + 1) % n]));
        }
    }
    let mut candidates: Vec<BridgeCandidate> =
        Vec::with_capacity(hole.len() * region.outer.len());
    for (hi, &hp) in hole.iter().enumerate() {
        for (oi, &op) in region.outer.iter().enumerate() {
            candidates.push(BridgeCandidate {
                hi,
                oi,
                length: dist3(hp, op),
            });
        }
    }
    candidates.sort_by(|x, y| x.length.partial_cmp(&y.length).unwrap_or(Ordering::Equal));

    let first = *candidates.iter().find(|c| {
        visible_bridge(
            hole[c.hi],
            region.outer[c.oi],
            &edges,
            None,
            region,
            axis,
            normal,
            tol,
        )
    })?;
    let bridge: Segment = (hole[first.hi], region.outer[first.oi]);
    let second = *candidates.iter().find(|c| {
        c.hi != first.hi
            && c.oi != first.oi
            && visible_bridge(
                hole[c.hi],
                region.outer[c.oi],
                &edges,
                Some(bridge),
                region,
                axis,
                normal,
                tol,
            )
    })?;

    let mut side_a = ring_arc(&region.outer, first.oi, second.oi);
    side_a.extend(ring_arc(hole, second.hi, first.hi));
    let mut side_b = ring_arc(&region.outer, second.oi, first.oi);
    side_b.extend(ring_arc(hole, first.hi, second.hi));

    let rest = &region.holes[1..];
    let rest_a: Vec<Vec<P3>> = rest
        .iter()
        .filter(|other| !other.is_empty() && contains3(&side_a, other[0], normal))
        .cloned()
        .collect();
    let rest_b: Vec<Vec<P3>> = rest
        .iter()
        .filter(|other| !other.is_empty() && contains3(&side_b, other[0], normal))
        .cloned()
        .collect();
    if rest_a.len() + rest_b.len() != rest.len() {
        return None;
    }
    let area_a = signed_area3(&side_a, normal);
    let area_b = signed_area3(&side_b, normal);
    let total = signed_area3(&region.outer, normal) + signed_area3(hole, normal);
    if !(area_a > 0.0)
        || !(area_b > 0.0)
        || (area_a + area_b - total).abs() > tol * total.abs() * 8.0
    {
        return None;
    }
    Some([
        HoleRegion {
            outer: side_a,
            holes: rest_a,
        },
        HoleRegion {
            outer: side_b,
            holes: rest_b,
        },
    ])
}

/// Partition a planar face with polygonal holes into simple hole-free polygons by cutting pairs of
/// mutually visible bridges. Returns `None` if no valid bridge cut exists.
pub fn cut_holes_into_polygons<P: AsRef<[P3]>>(
    outer: &[P3],
    holes: &[P],
    normal: P3,
    tol: f64,
) -> Option<Vec<Vec<P3>>> {
    let orient_ring = |ring: &[P3], want: f64| -> Vec<P3> {
        if signed_area3(ring, normal) * want >= 0.0 {
            ring.to_vec()
        } else {
            let mut rev = ring.to_vec();
            rev.reverse();
            rev
        }
    };
    let mut pending: Vec<HoleRegion> = vec![HoleRegion {
        outer: orient_ring(outer, 1.0),
        holes: holes
            .iter()
            .map(|h| orient_ring(h.as_ref(), -1.0))
            .collect(),
    }];
    let mut done: Vec<Vec<P3>> = Vec::new();
    while let Some(region) = pending.pop() {
        if region.holes.is_empty() {
            done.push(region.outer);
            continue;
        }
        let [a, b] = cut_once(&region, normal, tol)?;
        pending.push(a);
        pending.push(b);
    }
    Some(done)
}

// ---- Non-convex classification, ray location & components -------------------------------------

/// Planar face representation for ray-casting point-in-solid queries.
#[derive(Debug, Clone, PartialEq)]
pub struct RayFace {
    pub points: Vec<P3>,
    pub holes: Vec<Vec<P3>>,
    pub origin: P3,
    pub outward: P3,
}

/// Classification of a 3D point against a closed planar solid by ray parity.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RayLocation {
    Inside,
    Outside,
    On,
    Ambiguous,
}

fn in_triangle(p: P3, a: P3, b: P3, c: P3, normal: P3) -> bool {
    dot3(cross3(sub3(b, a), sub3(p, a)), normal) >= 0.0
        && dot3(cross3(sub3(c, b), sub3(p, b)), normal) >= 0.0
        && dot3(cross3(sub3(a, c), sub3(p, c)), normal) >= 0.0
}

/// Find a point strictly inside a simple planar polygon (centroid when convex, otherwise the
/// centroid of the largest unblocked ear triangle).
pub fn interior_point(poly: &[P3], normal: P3) -> Option<P3> {
    let n = poly.len();
    if n < 3 {
        return None;
    }
    let turns: Vec<f64> = (0..n)
        .map(|i| {
            dot3(
                cross3(
                    sub3(poly[(i + 1) % n], poly[i]),
                    sub3(poly[(i + 2) % n], poly[(i + 1) % n]),
                ),
                normal,
            )
        })
        .collect();
    if turns.iter().all(|&t| t >= 0.0) {
        let mut sx = 0.0;
        let mut sy = 0.0;
        let mut sz = 0.0;
        for &p in poly {
            sx += p[0];
            sy += p[1];
            sz += p[2];
        }
        let nf = n as f64;
        return Some([sx / nf, sy / nf, sz / nf]);
    }
    let mut best: Option<P3> = None;
    let mut best_area = 0.0;
    for i in 0..n {
        let i1 = (i + 1) % n;
        let i2 = (i + 2) % n;
        let a = poly[i];
        let b = poly[i1];
        let c = poly[i2];
        let area = turns[i];
        if !(area > best_area) {
            continue;
        }
        let blocked = poly
            .iter()
            .enumerate()
            .any(|(k, &p)| k != i && k != i1 && k != i2 && in_triangle(p, a, b, c, normal));
        if blocked {
            continue;
        }
        best_area = area;
        best = Some([
            (a[0] + b[0] + c[0]) / 3.0,
            (a[1] + b[1] + c[1]) / 3.0,
            (a[2] + b[2] + c[2]) / 3.0,
        ]);
    }
    best
}

fn face_boundary_distance(face: &RayFace, p: P3) -> f64 {
    let mut best = ring_boundary_dist3(&face.points, p);
    for h in &face.holes {
        let d = ring_boundary_dist3(h, p);
        if d < best {
            best = d;
        }
    }
    best
}

fn face_contains(face: &RayFace, p: P3) -> bool {
    contains3(&face.points, p, face.outward)
        && !face.holes.iter().any(|h| contains3(h, p, face.outward))
}

/// Return all faces in `faces` whose plane contains every vertex of `polygon` within `tol` and
/// whose trimmed interior contains `point`.
pub fn containing_faces<'a>(
    polygon: &[P3],
    point: P3,
    faces: &'a [RayFace],
    tol: f64,
) -> Vec<&'a RayFace> {
    faces
        .iter()
        .filter(|face| {
            polygon
                .iter()
                .all(|&p| dot3(sub3(p, face.origin), face.outward).abs() <= tol)
                && face_contains(face, point)
        })
        .collect()
}

const RAW_RAYS: [P3; 4] = [
    [0.5773, 0.3141, 0.7592],
    [-0.2718, 0.6928, 0.6671],
    [0.4142, -0.7173, 0.5736],
    [-0.8113, -0.2399, 0.5321],
];

/// Classify `point` against a closed set of planar `faces` via deterministic multi-ray parity.
pub fn locate_by_ray(point: P3, faces: &[RayFace], tol: f64) -> RayLocation {
    let band = tol * 10.0;
    for face in faces {
        if dot3(sub3(point, face.origin), face.outward).abs() > tol {
            continue;
        }
        if face_contains(face, point) || face_boundary_distance(face, point) <= band {
            return RayLocation::On;
        }
    }
    for raw in RAW_RAYS {
        let ray = unit3(raw);
        let mut crossings: usize = 0;
        let mut clean = true;
        for face in faces {
            let denom = dot3(ray, face.outward);
            if denom == 0.0 {
                continue;
            }
            let t = -dot3(sub3(point, face.origin), face.outward) / denom;
            if t <= 0.0 {
                continue;
            }
            let hit: P3 = [
                point[0] + ray[0] * t,
                point[1] + ray[1] * t,
                point[2] + ray[2] * t,
            ];
            if face_boundary_distance(face, hit) <= band {
                clean = false;
                break;
            }
            if face_contains(face, hit) {
                crossings += 1;
            }
        }
        if clean {
            return if crossings % 2 == 1 {
                RayLocation::Inside
            } else {
                RayLocation::Outside
            };
        }
    }
    RayLocation::Ambiguous
}

/// Number of edge-connected face components across `rings` (each element is one face's rings).
pub fn component_count<R: AsRef<[usize]>, F: AsRef<[R]>>(rings: &[F]) -> usize {
    let n = rings.len();
    let mut parent: Vec<usize> = (0..n).collect();
    let find = |parent: &[usize], mut x: usize| -> usize {
        while parent[x] != x {
            x = parent[x];
        }
        x
    };
    let mut owner: BTreeMap<(usize, usize), usize> = BTreeMap::new();
    for (fi, face) in rings.iter().enumerate() {
        for ring_ref in face.as_ref() {
            let ring = ring_ref.as_ref();
            let rlen = ring.len();
            for i in 0..rlen {
                let a = ring[i];
                let b = ring[(i + 1) % rlen];
                let key = if a < b { (a, b) } else { (b, a) };
                if let Some(&seen) = owner.get(&key) {
                    let ra = find(&parent, fi);
                    let rb = find(&parent, seen);
                    parent[ra] = rb;
                } else {
                    owner.insert(key, fi);
                }
            }
        }
    }
    let roots: BTreeSet<usize> = (0..n).map(|i| find(&parent, i)).collect();
    roots.len()
}

// ---- Coplanar cell merging --------------------------------------------------------------------

/// One kept planar sub-polygon belonging to coplanar face `group`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeptCell {
    pub group: usize,
    pub ring: Vec<usize>,
}

/// One merged planar face region (one outer boundary loop and zero or more hole loops).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MergedRegion {
    pub group: usize,
    pub outer: Vec<usize>,
    pub holes: Vec<Vec<usize>>,
}

fn ring_area<FP: Fn(usize) -> P3>(ring: &[usize], position: &FP, normal: P3) -> f64 {
    if ring.is_empty() {
        return 0.0;
    }
    let origin = position(ring[0]);
    let mut s = 0.0;
    let n = ring.len();
    for i in 0..n {
        let p = sub3(position(ring[i]), origin);
        let q = sub3(position(ring[(i + 1) % n]), origin);
        s += dot3(normal, cross3(p, q));
    }
    s / 2.0
}

struct OuterLoop {
    ring: Vec<usize>,
    area: f64,
    holes: Vec<Vec<usize>>,
}

fn merge_group<FP: Fn(usize) -> P3>(
    group: usize,
    rings: &[&[usize]],
    position: &FP,
    normal: P3,
) -> Option<Vec<MergedRegion>> {
    let mut directed_set: BTreeSet<(usize, usize)> = BTreeSet::new();
    let mut directed_order: Vec<(usize, usize)> = Vec::new();
    for &ring in rings {
        let unique: BTreeSet<usize> = ring.iter().copied().collect();
        if unique.len() != ring.len() {
            return None;
        }
        let n = ring.len();
        for i in 0..n {
            let edge = (ring[i], ring[(i + 1) % n]);
            if !directed_set.insert(edge) {
                return None;
            }
            directed_order.push(edge);
        }
    }

    let mut next: BTreeMap<usize, usize> = BTreeMap::new();
    let mut next_order: Vec<usize> = Vec::new();
    for &(a, b) in &directed_order {
        if directed_set.contains(&(b, a)) {
            continue;
        }
        if next.contains_key(&a) {
            return None;
        }
        next.insert(a, b);
        next_order.push(a);
    }

    let mut loops: Vec<Vec<usize>> = Vec::new();
    let mut seen: BTreeSet<usize> = BTreeSet::new();
    for &start in &next_order {
        if seen.contains(&start) {
            continue;
        }
        let mut lp: Vec<usize> = Vec::new();
        let mut at = start;
        while !seen.contains(&at) {
            seen.insert(at);
            lp.push(at);
            at = *next.get(&at)?;
        }
        if at != start || lp.len() < 3 {
            return None;
        }
        loops.push(lp);
    }

    let mut outers: Vec<OuterLoop> = Vec::new();
    let mut holes: Vec<Vec<usize>> = Vec::new();
    for ring in loops {
        let area = ring_area(&ring, position, normal);
        if area > 0.0 {
            outers.push(OuterLoop {
                ring,
                area,
                holes: Vec::new(),
            });
        } else if area < 0.0 {
            holes.push(ring);
        } else {
            return None;
        }
    }

    for hole_ring in holes {
        let probe = position(hole_ring[0]);
        let mut host_idx: Option<usize> = None;
        let mut host_area = f64::INFINITY;
        for (oi, outer) in outers.iter().enumerate() {
            if contains_projected(&outer.ring, probe, normal, |&id| position(id))
                && outer.area < host_area
            {
                host_area = outer.area;
                host_idx = Some(oi);
            }
        }
        let oi = host_idx?;
        outers[oi].holes.push(hole_ring);
    }

    if outers.is_empty() {
        return None;
    }
    Some(
        outers
            .into_iter()
            .map(|o| MergedRegion {
                group,
                outer: o.ring,
                holes: o.holes,
            })
            .collect(),
    )
}

fn straight(a: P3, v: P3, b: P3, band: f64) -> bool {
    let edge = sub3(b, a);
    let length = len3(edge);
    length != 0.0
        && len3(cross3(edge, sub3(v, a))) / length <= band
        && dot3(sub3(v, a), sub3(b, v)) > 0.0
}

/// Merge kept cells within each coplanar `group` by cancelling shared interior half-edges,
/// pairing inner holes to their smallest containing outer loop, and trimming collinear seam
/// vertices shared only along straight runs.
pub fn merge_coplanar_cells<FP, FN>(
    cells: &[KeptCell],
    position: FP,
    normal_of: FN,
) -> Vec<MergedRegion>
where
    FP: Fn(usize) -> P3,
    FN: Fn(usize) -> P3,
{
    let mut by_group: BTreeMap<usize, Vec<&[usize]>> = BTreeMap::new();
    for cell in cells {
        group_members(&mut by_group, cell.group).push(cell.ring.as_slice());
    }

    let mut regions: Vec<MergedRegion> = Vec::new();
    for (group, rings) in &by_group {
        if let Some(merged) = merge_group(*group, rings, &position, normal_of(*group)) {
            regions.extend(merged);
        } else {
            for &ring in rings {
                regions.push(MergedRegion {
                    group: *group,
                    outer: ring.to_vec(),
                    holes: Vec::new(),
                });
            }
        }
    }

    let mut scale = 1.0_f64;
    for r in &regions {
        for ring in std::iter::once(&r.outer).chain(r.holes.iter()) {
            for &id in ring {
                let p = position(id);
                scale = scale.max(p[0].abs()).max(p[1].abs()).max(p[2].abs());
            }
        }
    }
    let band = f64::EPSILON * scale * 64.0;
    let mut corners: BTreeSet<usize> = BTreeSet::new();
    for r in &regions {
        for ring in std::iter::once(&r.outer).chain(r.holes.iter()) {
            let n = ring.len();
            for i in 0..n {
                let id = ring[i];
                let a = position(ring[(i + n - 1) % n]);
                let b = position(ring[(i + 1) % n]);
                if !straight(a, position(id), b, band) {
                    corners.insert(id);
                }
            }
        }
    }

    let trim = |ring: &[usize]| -> Vec<usize> {
        ring.iter()
            .copied()
            .filter(|id| corners.contains(id))
            .collect()
    };
    let trimmed: Vec<MergedRegion> = regions
        .iter()
        .map(|r| MergedRegion {
            group: r.group,
            outer: trim(&r.outer),
            holes: r.holes.iter().map(|h| trim(h)).collect(),
        })
        .collect();

    if trimmed
        .iter()
        .any(|r| r.outer.len() < 3 || r.holes.iter().any(|h| h.len() < 3))
    {
        regions
    } else {
        trimmed
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merge_coplanar_cells_merges_adjacent_quads_and_trims_collinear_vertices() {
        // Two adjacent unit squares sharing edge (1,0)-(1,1) on z = 0:
        // Left:  0=(0,0), 1=(1,0), 2=(1,1), 3=(0,1)
        // Right: 1=(1,0), 4=(2,0), 5=(2,1), 2=(1,1)
        let pts: [P3; 6] = [
            [0.0, 0.0, 0.0],
            [1.0, 0.0, 0.0],
            [1.0, 1.0, 0.0],
            [0.0, 1.0, 0.0],
            [2.0, 0.0, 0.0],
            [2.0, 1.0, 0.0],
        ];
        let cells = vec![
            KeptCell {
                group: 0,
                ring: vec![0, 1, 2, 3],
            },
            KeptCell {
                group: 0,
                ring: vec![1, 4, 5, 2],
            },
        ];
        let merged = merge_coplanar_cells(&cells, |id| pts[id], |_| [0.0, 0.0, 1.0]);
        assert_eq!(merged.len(), 1);
        assert!(merged[0].holes.is_empty());
        // Vertices 1 and 2 are collinear along y=0 and y=1 so they are trimmed to 4 corners.
        assert_eq!(merged[0].outer.len(), 4);
        let corner_set: BTreeSet<usize> = merged[0].outer.iter().copied().collect();
        assert_eq!(corner_set, BTreeSet::from([0, 3, 4, 5]));
    }

    #[test]
    fn merge_coplanar_cells_produces_outer_with_hole_from_picture_frame_cells() {
        // 3x3 grid of 1x1 cells on z = 0 with the center cell omitted (8 cells around a 1x1 hole).
        // Vertex (ix, iy) has id = iy * 4 + ix for ix, iy in 0..=3.
        let pos = |id: usize| -> P3 { [(id % 4) as f64, (id / 4) as f64, 0.0] };
        let vid = |x: usize, y: usize| -> usize { y * 4 + x };
        let mut cells = Vec::new();
        for iy in 0..3 {
            for ix in 0..3 {
                if ix == 1 && iy == 1 {
                    continue;
                }
                cells.push(KeptCell {
                    group: 0,
                    ring: vec![
                        vid(ix, iy),
                        vid(ix + 1, iy),
                        vid(ix + 1, iy + 1),
                        vid(ix, iy + 1),
                    ],
                });
            }
        }
        let merged = merge_coplanar_cells(&cells, pos, |_| [0.0, 0.0, 1.0]);
        assert_eq!(merged.len(), 1);
        assert_eq!(merged[0].outer.len(), 4);
        assert_eq!(merged[0].holes.len(), 1);
        assert_eq!(merged[0].holes[0].len(), 4);
        // Outer area = +9, hole area = -1
        let outer_area = ring_area(&merged[0].outer, &pos, [0.0, 0.0, 1.0]);
        let hole_area = ring_area(&merged[0].holes[0], &pos, [0.0, 0.0, 1.0]);
        assert!((outer_area - 9.0).abs() < 1e-12);
        assert!((hole_area + 1.0).abs() < 1e-12);
    }

    #[test]
    fn merge_coplanar_cells_handles_multi_component_disjoint_regions_in_one_group() {
        let pts: [P3; 8] = [
            [0.0, 0.0, 0.0],
            [1.0, 0.0, 0.0],
            [1.0, 1.0, 0.0],
            [0.0, 1.0, 0.0],
            [5.0, 0.0, 0.0],
            [6.0, 0.0, 0.0],
            [6.0, 1.0, 0.0],
            [5.0, 1.0, 0.0],
        ];
        let cells = vec![
            KeptCell {
                group: 0,
                ring: vec![0, 1, 2, 3],
            },
            KeptCell {
                group: 0,
                ring: vec![4, 5, 6, 7],
            },
        ];
        let merged = merge_coplanar_cells(&cells, |id| pts[id], |_| [0.0, 0.0, 1.0]);
        assert_eq!(merged.len(), 2);
        let rings: Vec<Vec<Vec<usize>>> = merged
            .iter()
            .map(|r| {
                let mut v = vec![r.outer.clone()];
                v.extend(r.holes.clone());
                v
            })
            .collect();
        assert_eq!(component_count(&rings), 2);
    }

    #[test]
    fn cut_holes_into_polygons_bridges_square_with_square_hole_preserving_area() {
        let outer: Vec<P3> = vec![
            [0.0, 0.0, 0.0],
            [4.0, 0.0, 0.0],
            [4.0, 4.0, 0.0],
            [0.0, 4.0, 0.0],
        ];
        let hole: Vec<P3> = vec![
            [1.0, 1.0, 0.0],
            [1.0, 3.0, 0.0],
            [3.0, 3.0, 0.0],
            [3.0, 1.0, 0.0],
        ];
        let normal = [0.0, 0.0, 1.0];
        let parts = cut_holes_into_polygons(&outer, &[hole], normal, 1e-7).expect("bridged");
        assert_eq!(parts.len(), 2);
        let total: f64 = parts.iter().map(|p| signed_area3(p, normal)).sum();
        assert!((total - 12.0).abs() < 1e-12);
    }

    #[test]
    fn interior_point_and_locate_by_ray_work_on_non_convex_polygon_and_unit_cube() {
        // Concave L-shape
        let l_poly = [
            [0.0, 0.0, 0.0],
            [2.0, 0.0, 0.0],
            [2.0, 1.0, 0.0],
            [1.0, 1.0, 0.0],
            [1.0, 2.0, 0.0],
            [0.0, 2.0, 0.0],
        ];
        let p = interior_point(&l_poly, [0.0, 0.0, 1.0]).expect("interior point");
        assert!(contains3(&l_poly, p, [0.0, 0.0, 1.0]));

        // Closed unit cube [0, 1]^3
        let cube = vec![
            RayFace {
                points: vec![[0.0, 0.0, 0.0], [0.0, 1.0, 0.0], [1.0, 1.0, 0.0], [1.0, 0.0, 0.0]],
                holes: vec![],
                origin: [0.0, 0.0, 0.0],
                outward: [0.0, 0.0, -1.0],
            },
            RayFace {
                points: vec![[0.0, 0.0, 1.0], [1.0, 0.0, 1.0], [1.0, 1.0, 1.0], [0.0, 1.0, 1.0]],
                holes: vec![],
                origin: [0.0, 0.0, 1.0],
                outward: [0.0, 0.0, 1.0],
            },
            RayFace {
                points: vec![[0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [1.0, 0.0, 1.0], [0.0, 0.0, 1.0]],
                holes: vec![],
                origin: [0.0, 0.0, 0.0],
                outward: [0.0, -1.0, 0.0],
            },
            RayFace {
                points: vec![[0.0, 1.0, 0.0], [0.0, 1.0, 1.0], [1.0, 1.0, 1.0], [1.0, 1.0, 0.0]],
                holes: vec![],
                origin: [0.0, 1.0, 0.0],
                outward: [0.0, 1.0, 0.0],
            },
            RayFace {
                points: vec![[0.0, 0.0, 0.0], [0.0, 0.0, 1.0], [0.0, 1.0, 1.0], [0.0, 1.0, 0.0]],
                holes: vec![],
                origin: [0.0, 0.0, 0.0],
                outward: [-1.0, 0.0, 0.0],
            },
            RayFace {
                points: vec![[1.0, 0.0, 0.0], [1.0, 1.0, 0.0], [1.0, 1.0, 1.0], [1.0, 0.0, 1.0]],
                holes: vec![],
                origin: [1.0, 0.0, 0.0],
                outward: [1.0, 0.0, 0.0],
            },
        ];
        assert_eq!(locate_by_ray([0.5, 0.5, 0.5], &cube, 1e-7), RayLocation::Inside);
        assert_eq!(locate_by_ray([2.0, 0.5, 0.5], &cube, 1e-7), RayLocation::Outside);
        assert_eq!(locate_by_ray([0.5, 0.5, 1.0], &cube, 1e-7), RayLocation::On);
    }
}
