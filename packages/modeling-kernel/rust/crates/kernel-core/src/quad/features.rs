//! Feature protection and certified geometric deviation verification for quad remeshing.
//!
//! Matches `packages/modeling/src/quad/features.ts` across ordinary magnitudes `[1e-30, 1e30]`
//! with IEEE-754 `next_down`/`next_up` AABB expansion, per-edge rounding slack, exact match,
//! 1D convex chain coverage with end-stub Lipschitz bridging, and recursive 1-Lipschitz bisection.

use std::collections::BTreeSet;
use std::f64::consts::PI;

use crate::dmath::atan2;
use crate::mesh::geom::{cross, dot, face_normal, sub, Vec3};
use crate::mesh::{EditMesh, EDGE_SHARP, NONE};

/// An AI-authored feature: a polyline the output must reproduce within `tolerance` (meters).
#[derive(Debug, Clone, PartialEq)]
pub struct FeatureConstraint {
    pub id: String,
    pub polyline: Vec<Vec3>,
    pub tolerance: f64,
}

/// Pre-expanded segments of one feature constraint for `feature_deviation`.
#[derive(Debug, Clone, PartialEq)]
pub struct ConstraintGroup {
    pub id: String,
    pub segments: Vec<(Vec3, Vec3)>,
    pub tolerance: f64,
}

/// Certified deviation verdict for one constraint group.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct FeatureDeviationEntry {
    pub distance: f64,
    pub unresolved: bool,
}

/// Deviation report across a list of feature constraints.
#[derive(Debug, Clone, PartialEq)]
pub struct FeatureDeviation {
    pub max: f64,
    /// Per-constraint entries in input order (safe for prototype-sensitive keys like `"__proto__"`).
    pub by_constraint: Vec<(String, FeatureDeviationEntry)>,
    /// Groups whose max deviation exceeds their tolerance or could not be certified.
    pub unresolved: Vec<String>,
}

pub const MAX_SUBDIVISION_DEPTH: usize = 64;
const MAX_SAMPLE_BUDGET: usize = 32_768;
const MAX_CANDIDATE_BUDGET: usize = 65_536;
const MIN_ORDINARY: f64 = 1e-30;
const MAX_ORDINARY: f64 = 1e30;
/*
 * Certification is restricted to ordinary magnitudes: every nonzero coordinate, tolerance and coordinate extent lies in
 * [1e-30, 1e30]; anything else is unresolved. Let M bound |coordinate| and the tolerance of one evaluation and
 * u = EPSILON / 2. Then no product overflows (< 1e62), and an underflowed square perturbs a distance by < 1e-153.
 * For any computed t in [0, 1], u + t * (v - u) lies on segment uv, so the computed |p - u - t * fl(v - u)| bounds the
 * true point-segment distance from above up to rounding: four component operations err by <= 10uM each (8.7 EPSILON M
 * as a vector) and the norm of a vector below 7M by <= 2.5u relative (9 EPSILON M). A feature point a + s * fl(b - a)
 * errs by <= 6.1 EPSILON M, a half chord max(t - t0, t1 - t) * |fl(b - a)| by <= 10 EPSILON M, and the final sums and
 * the subtraction from the tolerance by <= 2 EPSILON M. The total is below 36 EPSILON M; 256 EPSILON M leaves 7x
 * margin, so `estimate + slack <= tolerance` proves the exact distance is within tolerance.
 */
const ROUNDING_SLACK: f64 = 256.0 * f64::EPSILON;

type Bounds = [f64; 6];

#[derive(Debug, Clone, Copy)]
struct Segment {
    a: Vec3,
    b: Vec3,
    bounds: Bounds,
    center: Vec3,
}

#[derive(Debug, Clone, Copy)]
struct IndexedSegment<P: Copy> {
    seg: Segment,
    payload: P,
}

enum Node<P: Copy> {
    Leaf {
        bounds: Bounds,
        segments: Vec<IndexedSegment<P>>,
    },
    Branch {
        bounds: Bounds,
        left: Box<Node<P>>,
        right: Box<Node<P>>,
    },
}

impl<P: Copy> Node<P> {
    #[inline]
    fn bounds(&self) -> Bounds {
        match self {
            Node::Leaf { bounds, .. } | Node::Branch { bounds, .. } => *bounds,
        }
    }
}

struct SegmentIndex<P: Copy> {
    root: Option<Box<Node<P>>>,
}

impl<P: Copy> SegmentIndex<P> {
    fn new(segments: Vec<IndexedSegment<P>>) -> Self {
        Self {
            root: build_node(segments),
        }
    }

    fn within<F: FnMut(&IndexedSegment<P>)>(&self, point: Vec3, radius: f64, mut visit: F) {
        self.intersecting(expanded_point_bounds(point, radius), |item| {
            visit(item);
            false
        });
    }

    fn intersecting<F: FnMut(&IndexedSegment<P>) -> bool>(&self, bounds: Bounds, mut visit: F) {
        if let Some(root) = &self.root {
            walk_node(root, bounds, &mut visit);
        }
    }
}

fn walk_node<P: Copy, F: FnMut(&IndexedSegment<P>) -> bool>(
    node: &Node<P>,
    bounds: Bounds,
    visit: &mut F,
) -> bool {
    if !bounds_overlap(bounds, node.bounds()) {
        return false;
    }
    match node {
        Node::Leaf { segments, .. } => {
            for item in segments {
                if bounds_overlap(bounds, item.seg.bounds) && visit(item) {
                    return true;
                }
            }
            false
        }
        Node::Branch { left, right, .. } => {
            walk_node(left, bounds, visit) || walk_node(right, bounds, visit)
        }
    }
}

#[derive(Debug, Clone, Copy)]
struct SegmentVerdict {
    distance: f64,
    unresolved: bool,
}

const UNRESOLVED: SegmentVerdict = SegmentVerdict {
    distance: f64::INFINITY,
    unresolved: true,
};

#[derive(Debug, Clone, Copy)]
struct ChainInterval {
    low: f64,
    high: f64,
    low_distance: f64,
    high_distance: f64,
    limit: f64,
}

#[inline]
fn js_min(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a < b {
        a
    } else {
        b
    }
}

#[inline]
fn js_max(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a > b {
        a
    } else {
        b
    }
}

/// Edge ids that must stay edges: flagged sharp, dihedral above `sharp_degrees`, or lying on a constraint polyline.
pub fn protected_edges(
    mesh: &EditMesh,
    sharp_degrees: f64,
    constraints: &[FeatureConstraint],
) -> BTreeSet<i32> {
    let mut out = BTreeSet::new();
    let min_dihedral = (sharp_degrees * PI) / 180.0;
    for e in mesh.edges() {
        if (mesh.e_flags[e as usize] & EDGE_SHARP) != 0 {
            out.insert(e);
        } else if dihedral_of(mesh, e) > min_dihedral {
            out.insert(e);
        }
    }

    let mut indexed: Vec<IndexedSegment<(usize, f64)>> = Vec::new();
    for (group, constraint) in constraints.iter().enumerate() {
        for i in 0..constraint.polyline.len().saturating_sub(1) {
            let a = constraint.polyline[i];
            let b = constraint.polyline[i + 1];
            indexed.push(IndexedSegment {
                seg: make_segment(a, b),
                payload: (group, constraint.tolerance),
            });
        }
    }
    if indexed.is_empty() {
        return out;
    }

    let index = SegmentIndex::new(indexed);
    let max_tolerance = constraints
        .iter()
        .fold(0.0f64, |maximum, c| js_max(maximum, c.tolerance));

    for e in mesh.edges() {
        if out.contains(&e) {
            continue;
        }
        let [a, b] = edge_ends(mesh, e);
        let pa = mesh.position(a);
        let pb = mesh.position(b);
        let mid = midpoint(pa, pb);
        let first = constraints_near_point(pa, &index, max_tolerance);
        if first.is_empty() {
            continue;
        }
        let second = constraints_near_point(pb, &index, max_tolerance);
        let middle = constraints_near_point(mid, &index, max_tolerance);
        for &group in &first {
            if second.contains(&group) && middle.contains(&group) {
                out.insert(e);
                break;
            }
        }
    }

    out
}

/// Unsigned dihedral angle in radians between the two faces of edge `e` (`0.0` for boundary edges).
pub fn dihedral_of(mesh: &EditMesh, e: i32) -> f64 {
    let f0 = mesh.h_face[(e * 2) as usize];
    let f1 = mesh.h_face[(e * 2 + 1) as usize];
    if f0 == NONE || f1 == NONE {
        return 0.0;
    }
    let n0 = face_normal(mesh, f0);
    let n1 = face_normal(mesh, f1);
    let c = cross(n0, n1);
    atan2(dot(c, c).sqrt(), dot(n0, n1))
}

/// Conservative maximum distance from each constraint segment to the selected output-edge set.
pub fn feature_deviation(
    mesh: &EditMesh,
    groups: &[ConstraintGroup],
    face_ids: Option<&[i32]>,
) -> FeatureDeviation {
    feature_deviation_with_depth(mesh, groups, MAX_SUBDIVISION_DEPTH, face_ids)
}

/// Certified feature deviation with an explicit subdivision depth limit (for testing parity).
pub fn feature_deviation_with_depth(
    mesh: &EditMesh,
    groups: &[ConstraintGroup],
    depth_limit: usize,
    face_ids: Option<&[i32]>,
) -> FeatureDeviation {
    let mut seen_edges = BTreeSet::new();
    let mut edge_ids = Vec::new();
    let mut collect_face = |f: i32| {
        if !mesh.is_face_alive(f) {
            return;
        }
        for h in mesh.face_halves(f) {
            let e = h >> 1;
            if seen_edges.insert(e) {
                edge_ids.push(e);
            }
        }
    };
    match face_ids {
        None => {
            for f in mesh.faces() {
                collect_face(f);
            }
        }
        Some(ids) => {
            for &f in ids {
                collect_face(f);
            }
        }
    }

    let edge_segments: Vec<IndexedSegment<()>> = edge_ids
        .into_iter()
        .map(|e| {
            let [a, b] = edge_ends(mesh, e);
            IndexedSegment {
                seg: make_segment(mesh.position(a), mesh.position(b)),
                payload: (),
            }
        })
        .collect();

    let ordinary_mesh = edge_segments
        .iter()
        .all(|item| ordinary_segment(item.seg.a, item.seg.b));
    let edge_index = SegmentIndex::new(edge_segments);

    let mut by_constraint = Vec::with_capacity(groups.len());
    let mut unresolved = Vec::new();
    let mut max = 0.0f64;

    for group in groups {
        let mut group_worst = 0.0f64;
        let mut group_unresolved = false;
        for &(a, b) in &group.segments {
            let result = if ordinary_mesh {
                local_feature_deviation(a, b, &edge_index, group.tolerance, depth_limit)
            } else {
                UNRESOLVED
            };
            group_worst = js_max(group_worst, result.distance);
            group_unresolved |= result.unresolved;
        }
        let distance = if group_unresolved {
            f64::INFINITY
        } else {
            group_worst
        };
        by_constraint.push((
            group.id.clone(),
            FeatureDeviationEntry {
                distance,
                unresolved: group_unresolved,
            },
        ));
        max = js_max(max, distance);
        if group_unresolved {
            unresolved.push(group.id.clone());
        }
    }

    FeatureDeviation {
        max,
        by_constraint,
        unresolved,
    }
}

/// The polyline of each constraint as segments, for `feature_deviation`.
pub fn constraint_segments(constraints: &[FeatureConstraint]) -> Vec<ConstraintGroup> {
    constraints
        .iter()
        .map(|c| {
            let mut segments = Vec::with_capacity(c.polyline.len().saturating_sub(1));
            for i in 0..c.polyline.len().saturating_sub(1) {
                segments.push((c.polyline[i], c.polyline[i + 1]));
            }
            ConstraintGroup {
                id: c.id.clone(),
                segments,
                tolerance: c.tolerance,
            }
        })
        .collect()
}

/// Vertex endpoints of edge `e`.
#[inline]
pub fn edge_ends(mesh: &EditMesh, e: i32) -> [i32; 2] {
    mesh.edge_vertices(e)
}

fn local_feature_deviation(
    a: Vec3,
    b: Vec3,
    edges: &SegmentIndex<()>,
    tolerance: f64,
    depth_limit: usize,
) -> SegmentVerdict {
    if !(tolerance > 0.0) || !ordinary(tolerance) || !ordinary_segment(a, b) {
        return UNRESOLVED;
    }
    let mut candidates: Vec<Segment> = Vec::new();
    let mut exceeded_candidate_budget = false;
    edges.intersecting(expanded_segment_bounds(a, b, tolerance), |item| {
        if candidates.len() < MAX_CANDIDATE_BUDGET {
            candidates.push(item.seg);
        } else {
            exceeded_candidate_budget = true;
        }
        exceeded_candidate_budget
    });
    if candidates.is_empty() || exceeded_candidate_budget {
        return UNRESOLVED;
    }
    for edge in &candidates {
        if (same_point(edge.a, a) && same_point(edge.b, b))
            || (same_point(edge.a, b) && same_point(edge.b, a))
        {
            return SegmentVerdict {
                distance: 0.0,
                unresolved: false,
            };
        }
    }
    let feature_magnitude = js_max(js_max(magnitude(a), magnitude(b)), tolerance);
    if let Some(chain) = chain_covers(a, b, &candidates, tolerance, feature_magnitude) {
        return chain;
    }
    lipschitz_coverage(a, b, edges, tolerance, feature_magnitude, depth_limit)
}

/*
 * Every interval lives in the one feature parameter frame s in [0, 1], point a + s * (b - a). An edge contributes
 * [low, high] when both parameter endpoints are within tolerance - slack of it; distance to a segment is convex along a
 * line, so the edge covers every point between them. The sorted union must reach both ends without an interior gap.
 * A stub at either end (a feature endpoint that projects just inside an edge end) is bridged by the 1-Lipschitz bound:
 * every point of the stub is within distance-at-the-covered-end + stub length, which must itself stay within the limit.
 */
fn chain_covers(
    a: Vec3,
    b: Vec3,
    candidates: &[Segment],
    tolerance: f64,
    feature_magnitude: f64,
) -> Option<SegmentVerdict> {
    let dx = b[0] - a[0];
    let dy = b[1] - a[1];
    let dz = b[2] - a[2];
    let length_squared = dx * dx + dy * dy + dz * dz;
    if length_squared == 0.0 {
        return None;
    }
    let length = length_squared.sqrt();
    let mut intervals: Vec<ChainInterval> = Vec::new();
    for edge in candidates {
        let first = clamp_unit(
            ((edge.a[0] - a[0]) * dx + (edge.a[1] - a[1]) * dy + (edge.a[2] - a[2]) * dz)
                / length_squared,
        );
        let second = clamp_unit(
            ((edge.b[0] - a[0]) * dx + (edge.b[1] - a[1]) * dy + (edge.b[2] - a[2]) * dz)
                / length_squared,
        );
        let (low, high) = if first < second {
            (first, second)
        } else {
            (second, first)
        };
        if !(high > low) {
            continue;
        }
        let limit = tolerance - slack(feature_magnitude, edge);
        let low_distance = parameter_distance(a, dx, dy, dz, low, edge);
        if !(low_distance <= limit) {
            continue;
        }
        let high_distance = parameter_distance(a, dx, dy, dz, high, edge);
        if !(high_distance <= limit) {
            continue;
        }
        intervals.push(ChainInterval {
            low,
            high,
            low_distance,
            high_distance,
            limit,
        });
    }
    if intervals.is_empty() {
        return None;
    }
    intervals.sort_by(|l, r| l.low.total_cmp(&r.low).then_with(|| l.high.total_cmp(&r.high)));
    let head = intervals[0];
    let mut worst = 0.0f64;
    let mut covered = 0.0f64;
    if head.low > 0.0 {
        let bridged = head.low_distance + head.low * length;
        if !(bridged <= head.limit) {
            return None;
        }
        worst = bridged;
        covered = head.low;
    }
    let mut tail = head;
    for interval in intervals {
        if interval.low > covered {
            return None;
        }
        worst = js_max(worst, js_max(interval.low_distance, interval.high_distance));
        if interval.high > covered {
            covered = interval.high;
            tail = interval;
        }
        if covered >= 1.0 {
            return Some(SegmentVerdict {
                distance: worst,
                unresolved: false,
            });
        }
    }
    let bridged = tail.high_distance + (1.0 - covered) * length;
    if bridged <= tail.limit {
        Some(SegmentVerdict {
            distance: js_max(worst, bridged),
            unresolved: false,
        })
    } else {
        None
    }
}

/// Distance to a closed set is 1-Lipschitz: a midpoint within `tolerance - half_chord - slack` covers its interval.
fn lipschitz_coverage(
    a: Vec3,
    b: Vec3,
    edges: &SegmentIndex<()>,
    tolerance: f64,
    feature_magnitude: f64,
    depth_limit: usize,
) -> SegmentVerdict {
    struct State<'a> {
        a: Vec3,
        direction: Vec3,
        length: f64,
        edges: &'a SegmentIndex<()>,
        tolerance: f64,
        feature_magnitude: f64,
        depth_limit: usize,
        budget: usize,
        worst: f64,
    }

    impl<'a> State<'a> {
        fn covers(&mut self, t0: f64, t1: f64, depth: usize) -> bool {
            if self.budget == 0 {
                return false;
            }
            self.budget -= 1;
            let t = (t0 + t1) / 2.0;
            let point = point_at(self.a, self.direction, t);
            let half = js_max(t - t0, t1 - t) * self.length;
            let mut bound = f64::INFINITY;
            let mut nearest = f64::INFINITY;
            let feature_magnitude = self.feature_magnitude;
            self.edges.within(point, self.tolerance, |item| {
                let distance = ordinary_point_segment_distance(point, item.seg.a, item.seg.b);
                bound = js_min(bound, distance + slack(feature_magnitude, &item.seg));
                nearest = js_min(nearest, distance);
            });
            if bound + half <= self.tolerance {
                self.worst = js_max(self.worst, nearest + half);
                return true;
            }
            if nearest > self.tolerance || half == 0.0 || depth >= self.depth_limit {
                return false;
            }
            self.covers(t0, t, depth + 1) && self.covers(t, t1, depth + 1)
        }
    }

    let direction = sub(b, a);
    let length = dot(direction, direction).sqrt();
    let mut state = State {
        a,
        direction,
        length,
        edges,
        tolerance,
        feature_magnitude,
        depth_limit,
        budget: MAX_SAMPLE_BUDGET,
        worst: 0.0,
    };
    if state.covers(0.0, 1.0, 0) {
        SegmentVerdict {
            distance: js_min(state.worst, tolerance),
            unresolved: false,
        }
    } else {
        UNRESOLVED
    }
}

#[inline]
fn ordinary_point_segment_distance(point: Vec3, a: Vec3, b: Vec3) -> f64 {
    point_segment_distance_xyz(point[0], point[1], point[2], a, b)
}

#[inline]
fn parameter_distance(a: Vec3, dx: f64, dy: f64, dz: f64, s: f64, edge: &Segment) -> f64 {
    point_segment_distance_xyz(a[0] + s * dx, a[1] + s * dy, a[2] + s * dz, edge.a, edge.b)
}

#[inline]
fn point_segment_distance_xyz(px: f64, py: f64, pz: f64, a: Vec3, b: Vec3) -> f64 {
    let ex = b[0] - a[0];
    let ey = b[1] - a[1];
    let ez = b[2] - a[2];
    let ox = px - a[0];
    let oy = py - a[1];
    let oz = pz - a[2];
    let length_squared = ex * ex + ey * ey + ez * ez;
    let t = if length_squared > 0.0 {
        clamp_unit((ox * ex + oy * ey + oz * ez) / length_squared)
    } else {
        0.0
    };
    let x = ox - t * ex;
    let y = oy - t * ey;
    let z = oz - t * ez;
    (x * x + y * y + z * z).sqrt()
}

#[inline]
fn point_at(a: Vec3, direction: Vec3, s: f64) -> Vec3 {
    [
        a[0] + s * direction[0],
        a[1] + s * direction[1],
        a[2] + s * direction[2],
    ]
}

#[inline]
fn slack(feature_magnitude: f64, edge: &Segment) -> f64 {
    let bounds = edge.bounds;
    let m = js_max(
        js_max(js_max(feature_magnitude, -bounds[0]), -bounds[1]),
        js_max(
            js_max(-bounds[2], bounds[3]),
            js_max(bounds[4], bounds[5]),
        ),
    );
    ROUNDING_SLACK * m
}

#[inline]
fn clamp_unit(value: f64) -> f64 {
    if value > 0.0 {
        if value < 1.0 {
            value
        } else {
            1.0
        }
    } else {
        0.0
    }
}

#[inline]
fn magnitude(point: Vec3) -> f64 {
    js_max(js_max(point[0].abs(), point[1].abs()), point[2].abs())
}

#[inline]
fn ordinary(value: f64) -> bool {
    let size = value.abs();
    size == 0.0 || (size >= MIN_ORDINARY && size <= MAX_ORDINARY)
}

fn ordinary_segment(a: Vec3, b: Vec3) -> bool {
    for axis in 0..3 {
        let from = a[axis];
        let to = b[axis];
        if !ordinary(from) || !ordinary(to) || !ordinary(to - from) {
            return false;
        }
    }
    true
}

#[inline]
fn same_point(a: Vec3, b: Vec3) -> bool {
    a[0] == b[0] && a[1] == b[1] && a[2] == b[2]
}

fn midpoint_coordinate(a: f64, b: f64) -> f64 {
    let scale = js_max(a.abs(), b.abs());
    if !scale.is_finite() || scale == 0.0 {
        return scale;
    }
    (a / scale / 2.0 + b / scale / 2.0) * scale
}

fn midpoint(a: Vec3, b: Vec3) -> Vec3 {
    [
        midpoint_coordinate(a[0], b[0]),
        midpoint_coordinate(a[1], b[1]),
        midpoint_coordinate(a[2], b[2]),
    ]
}

fn constraints_near_point(
    point: Vec3,
    index: &SegmentIndex<(usize, f64)>,
    max_tolerance: f64,
) -> BTreeSet<usize> {
    let mut near = BTreeSet::new();
    index.within(point, max_tolerance, |item| {
        let deviation = point_segment_distance(point, item.seg.a, item.seg.b);
        let (group, tolerance) = item.payload;
        if deviation > tolerance {
            return;
        }
        near.insert(group);
    });
    near
}

fn build_node<P: Copy>(mut segments: Vec<IndexedSegment<P>>) -> Option<Box<Node<P>>> {
    if segments.is_empty() {
        return None;
    }
    let bounds = bounds_of(&segments);
    if segments.len() <= 8 {
        return Some(Box::new(Node::Leaf { bounds, segments }));
    }
    let center_bounds = bounds_of_centers(&segments);
    let extent = [
        center_bounds[3] - center_bounds[0],
        center_bounds[4] - center_bounds[1],
        center_bounds[5] - center_bounds[2],
    ];
    let axis = if extent[0] >= extent[1] && extent[0] >= extent[2] {
        0
    } else if extent[1] >= extent[2] {
        1
    } else {
        2
    };
    segments.sort_by(|l, r| l.seg.center[axis].total_cmp(&r.seg.center[axis]));
    let middle = segments.len() >> 1;
    let right_segs = segments.split_off(middle);
    let left = build_node(segments)?;
    let right = build_node(right_segs)?;
    Some(Box::new(Node::Branch {
        bounds,
        left,
        right,
    }))
}

fn make_segment(a: Vec3, b: Vec3) -> Segment {
    Segment {
        a,
        b,
        bounds: [
            js_min(a[0], b[0]),
            js_min(a[1], b[1]),
            js_min(a[2], b[2]),
            js_max(a[0], b[0]),
            js_max(a[1], b[1]),
            js_max(a[2], b[2]),
        ],
        center: interpolate(a, b, 0.5),
    }
}

fn bounds_of<P: Copy>(segments: &[IndexedSegment<P>]) -> Bounds {
    let mut bounds = [
        f64::INFINITY,
        f64::INFINITY,
        f64::INFINITY,
        f64::NEG_INFINITY,
        f64::NEG_INFINITY,
        f64::NEG_INFINITY,
    ];
    for item in segments {
        let b = item.seg.bounds;
        for axis in 0..3 {
            bounds[axis] = js_min(bounds[axis], b[axis]);
            bounds[axis + 3] = js_max(bounds[axis + 3], b[axis + 3]);
        }
    }
    bounds
}

fn bounds_of_centers<P: Copy>(segments: &[IndexedSegment<P>]) -> Bounds {
    let mut bounds = [
        f64::INFINITY,
        f64::INFINITY,
        f64::INFINITY,
        f64::NEG_INFINITY,
        f64::NEG_INFINITY,
        f64::NEG_INFINITY,
    ];
    for item in segments {
        let p = item.seg.center;
        for axis in 0..3 {
            bounds[axis] = js_min(bounds[axis], p[axis]);
            bounds[axis + 3] = js_max(bounds[axis + 3], p[axis]);
        }
    }
    bounds
}

fn expanded_segment_bounds(a: Vec3, b: Vec3, radius: f64) -> Bounds {
    [
        (js_min(a[0], b[0]) - radius).next_down(),
        (js_min(a[1], b[1]) - radius).next_down(),
        (js_min(a[2], b[2]) - radius).next_down(),
        (js_max(a[0], b[0]) + radius).next_up(),
        (js_max(a[1], b[1]) + radius).next_up(),
        (js_max(a[2], b[2]) + radius).next_up(),
    ]
}

fn expanded_point_bounds(point: Vec3, radius: f64) -> Bounds {
    [
        (point[0] - radius).next_down(),
        (point[1] - radius).next_down(),
        (point[2] - radius).next_down(),
        (point[0] + radius).next_up(),
        (point[1] + radius).next_up(),
        (point[2] + radius).next_up(),
    ]
}

#[inline]
fn bounds_overlap(a: Bounds, b: Bounds) -> bool {
    a[0] <= b[3] && a[3] >= b[0] && a[1] <= b[4] && a[4] >= b[1] && a[2] <= b[5] && a[5] >= b[2]
}

fn point_segment_distance(point: Vec3, a: Vec3, b: Vec3) -> f64 {
    let direction = difference3(b, a);
    let offset = difference3(point, a);
    if direction.iter().all(|&c| c == 0.0) {
        return norm(offset);
    }
    if !direction.iter().chain(offset.iter()).all(|c| c.is_finite()) {
        return f64::INFINITY;
    }
    let t = projection_parameter(offset, direction);
    if !t.is_finite() {
        return f64::INFINITY;
    }
    let clamped = js_min(1.0, js_max(0.0, t));
    norm([
        scaled_residual(offset[0], direction[0], clamped),
        scaled_residual(offset[1], direction[1], clamped),
        scaled_residual(offset[2], direction[2], clamped),
    ])
}

/// Overflow-safe distance from `point` to the infinite line `origin + t * direction`.
pub fn point_line_distance(point: Vec3, origin: Vec3, direction: Vec3) -> f64 {
    let offset = difference3(point, origin);
    if !direction.iter().chain(offset.iter()).all(|c| c.is_finite()) {
        return f64::INFINITY;
    }
    if direction.iter().all(|&c| c == 0.0) {
        return norm(offset);
    }
    let t = projection_parameter(offset, direction);
    if !t.is_finite() {
        return f64::INFINITY;
    }
    norm([
        scaled_residual(offset[0], direction[0], t),
        scaled_residual(offset[1], direction[1], t),
        scaled_residual(offset[2], direction[2], t),
    ])
}

fn projection_parameter(offset: Vec3, direction: Vec3) -> f64 {
    let direction_scale = js_max(
        js_max(direction[0].abs(), direction[1].abs()),
        direction[2].abs(),
    );
    let offset_scale = js_max(js_max(offset[0].abs(), offset[1].abs()), offset[2].abs());
    if direction_scale == 0.0 {
        return if offset_scale == 0.0 { 0.0 } else { f64::NAN };
    }
    if offset_scale == 0.0 {
        return 0.0;
    }
    let d = [
        direction[0] / direction_scale,
        direction[1] / direction_scale,
        direction[2] / direction_scale,
    ];
    let p = [
        offset[0] / offset_scale,
        offset[1] / offset_scale,
        offset[2] / offset_scale,
    ];
    let factor = dot(p, d) / dot(d, d);
    let t = if offset_scale <= direction_scale {
        factor * (offset_scale / direction_scale)
    } else if factor.abs() <= 1.0 {
        (factor * offset_scale) / direction_scale
    } else {
        (offset_scale / direction_scale) * factor
    };
    if t.is_finite() {
        t
    } else {
        f64::NAN
    }
}

fn scaled_residual(offset: f64, direction: f64, t: f64) -> f64 {
    let scale = js_max(offset.abs(), direction.abs());
    if scale == 0.0 {
        return 0.0;
    }
    (offset / scale - (direction / scale) * t) * scale
}

#[inline]
fn difference3(a: Vec3, b: Vec3) -> Vec3 {
    [
        difference(a[0], b[0]),
        difference(a[1], b[1]),
        difference(a[2], b[2]),
    ]
}

fn difference(a: f64, b: f64) -> f64 {
    let delta = a - b;
    if delta.is_finite() {
        return delta;
    }
    let scale = js_max(a.abs(), b.abs());
    if !scale.is_finite() || scale == 0.0 {
        return f64::NAN;
    }
    (a / scale - b / scale) * scale
}

fn norm(vector: Vec3) -> f64 {
    let scale = js_max(js_max(vector[0].abs(), vector[1].abs()), vector[2].abs());
    if !scale.is_finite() {
        return f64::INFINITY;
    }
    if scale == 0.0 {
        return 0.0;
    }
    let x = vector[0] / scale;
    let y = vector[1] / scale;
    let z = vector[2] / scale;
    scale * (x * x + y * y + z * z).sqrt()
}

fn interpolate(a: Vec3, b: Vec3, t: f64) -> Vec3 {
    if !t.is_finite() {
        return [f64::NAN, f64::NAN, f64::NAN];
    }
    let scale = js_max(
        js_max(js_max(a[0].abs(), a[1].abs()), a[2].abs()),
        js_max(js_max(b[0].abs(), b[1].abs()), b[2].abs()),
    );
    if !scale.is_finite() {
        return [f64::NAN, f64::NAN, f64::NAN];
    }
    if scale == 0.0 {
        return [0.0, 0.0, 0.0];
    }
    [
        (a[0] / scale + (b[0] / scale - a[0] / scale) * t) * scale,
        (a[1] / scale + (b[1] / scale - a[1] / scale) * t) * scale,
        (a[2] / scale + (b[2] / scale - a[2] / scale) * t) * scale,
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    const MIN_SUBNORMAL: f64 = f64::from_bits(1);

    fn add_tri(mesh: &mut EditMesh, a: Vec3, b: Vec3, c: Vec3) -> i32 {
        let va = mesh.add_vertex(a[0], a[1], a[2]).unwrap();
        let vb = mesh.add_vertex(b[0], b[1], b[2]).unwrap();
        let vc = mesh.add_vertex(c[0], c[1], c[2]).unwrap();
        mesh.add_face(&[va, vb, vc], 0).unwrap()
    }

    #[test]
    fn point_line_distance_handles_infinite_line_subnormals_and_huge_magnitudes() {
        assert_eq!(
            point_line_distance([-1.0, 1.0, 0.0], [0.0, 0.0, 0.0], [1.0, 0.0, 0.0]),
            1.0
        );
        assert_eq!(
            point_line_distance([3.0, 1.0, 0.0], [0.0, 0.0, 0.0], [1.0, 0.0, 0.0]),
            1.0
        );
        assert_eq!(
            point_line_distance([-1.0, 0.0, 0.0], [0.0, 0.0, 0.0], [0.0, 0.0, 0.0]),
            1.0
        );
        assert_eq!(
            point_line_distance(
                [0.0, MIN_SUBNORMAL * 8.0, 0.0],
                [0.0, 0.0, 0.0],
                [1e-300, 0.0, 0.0]
            ),
            MIN_SUBNORMAL * 8.0
        );
        assert_eq!(
            point_line_distance([0.0, 1e300, 0.0], [0.0, 0.0, 0.0], [1e300, 0.0, 0.0]),
            1e300
        );
    }

    #[test]
    fn ordinary_range_boundaries_fail_closed_exact() {
        let verdict = |point: f64, tolerance: f64| {
            let mut mesh = EditMesh::new();
            add_tri(&mut mesh, [0.0, 0.0, 0.0], [point, 0.0, 0.0], [0.0, point, 0.0]);
            feature_deviation(
                &mesh,
                &[ConstraintGroup {
                    id: "range".to_string(),
                    segments: vec![([0.0, 0.0, 0.0], [point, 0.0, 0.0])],
                    tolerance,
                }],
                None,
            )
            .unresolved
        };
        assert!(verdict(1e30, 1.0).is_empty());
        assert_eq!(verdict(1e30_f64.next_up(), 1.0), vec!["range"]);
        assert!(verdict(1.0, 1e-30).is_empty());
        assert_eq!(
            verdict(1.0, 1e-30 * (1.0 - f64::EPSILON)),
            vec!["range"]
        );

        // Edge extent below MIN_ORDINARY fails closed.
        let mut tiny_extent = EditMesh::new();
        add_tri(
            &mut tiny_extent,
            [1e-29, 0.0, 0.0],
            [1e-29_f64.next_up(), 0.0, 0.0],
            [1e-29, 1e-29, 0.0],
        );
        let tiny = feature_deviation(
            &tiny_extent,
            &[ConstraintGroup {
                id: "extent".to_string(),
                segments: vec![([1e-29, 0.0, 0.0], [1e-29, 0.0, 0.0])],
                tolerance: 1e-29,
            }],
            None,
        );
        assert_eq!(tiny.unresolved, vec!["extent"]);
    }

    #[test]
    fn remote_extreme_edge_poisons_mesh_verdict_but_remote_ordinary_edge_does_not() {
        // Remote out-of-range huge edge makes verdict UNRESOLVED in both insertion orders.
        for tiny_first in [true, false] {
            let mut mesh = EditMesh::new();
            let base = 1e300;
            let step = f64::EPSILON * base * 8.0;
            let add_tiny = |m: &mut EditMesh| {
                add_tri(m, [0.0, 0.0, 0.0], [1e-300, 0.0, 0.0], [0.0, 1e-300, 0.0]);
            };
            let add_huge = |m: &mut EditMesh| {
                add_tri(
                    m,
                    [base, base, base],
                    [base + step, base, base],
                    [base, base + step, base],
                );
            };
            if tiny_first {
                add_tiny(&mut mesh);
                add_huge(&mut mesh);
            } else {
                add_huge(&mut mesh);
                add_tiny(&mut mesh);
            }
            let dev = feature_deviation(
                &mesh,
                &[ConstraintGroup {
                    id: "tiny-local".to_string(),
                    segments: vec![([0.0, 0.0, 0.0], [1e-300, 0.0, 0.0])],
                    tolerance: 1e-310,
                }],
                None,
            );
            assert_eq!(dev.unresolved, vec!["tiny-local"]);
            assert_eq!(dev.by_constraint[0].1.distance, f64::INFINITY);
        }

        // Remote huge ordinary edge (1e25 <= 1e30) MUST NOT poison an independent valid edge!
        let mut mesh = EditMesh::new();
        let tol = 1e-3;
        add_tri(
            &mut mesh,
            [-1e25, tol * 0.9, tol * 0.9],
            [1e25, tol * 0.9, tol * 0.9],
            [0.0, 1e25, 0.0],
        );
        add_tri(
            &mut mesh,
            [0.0, tol * 0.1, 0.0],
            [tol, tol * 0.1, 0.0],
            [0.0, tol, 0.0],
        );
        let dev = feature_deviation(
            &mesh,
            &[ConstraintGroup {
                id: "independent-valid-edge".to_string(),
                segments: vec![([0.0, 0.0, 0.0], [tol, 0.0, 0.0])],
                tolerance: tol,
            }],
            None,
        );
        assert!(dev.unresolved.is_empty());
        assert!(dev.by_constraint[0].1.distance <= tol);
    }

    #[test]
    fn rejects_round_seven_endpoint_and_long_edge_audit_repros() {
        // Audit-505i q=7.86 repro
        let q = [
            7.863598691299558_f64,
            8.684780078002041e-11,
            0.00001694051559329216,
        ];
        let q2 = dot(q, q);
        let mut direction = [
            1.0 - (q[0] * q[0]) / q2,
            (-q[0] * q[1]) / q2,
            (-q[0] * q[2]) / q2,
        ];
        let dl = dot(direction, direction).sqrt();
        for c in &mut direction {
            *c /= dl;
        }
        let mut normal = cross(q, direction);
        let nl = dot(normal, normal).sqrt();
        for c in &mut normal {
            *c /= nl;
        }
        let a = [
            q[0] - 0.001 * direction[0],
            q[1] - 0.001 * direction[1],
            q[2] - 0.001 * direction[2],
        ];
        let b = [
            q[0] + 0.001 * direction[0],
            q[1] + 0.001 * direction[1],
            q[2] + 0.001 * direction[2],
        ];
        let c = [
            q[0] + 0.01 * normal[0],
            q[1] + 0.01 * normal[1],
            q[2] + 0.01 * normal[2],
        ];
        let mut mesh = EditMesh::new();
        add_tri(&mut mesh, a, b, c);
        let dev = feature_deviation(
            &mesh,
            &[ConstraintGroup {
                id: "round-seven".to_string(),
                segments: vec![([0.0, 0.0, 0.0], [7.420734811503774e-13, 0.0, 0.0])],
                tolerance: 7.8635986913178035,
            }],
            None,
        );
        assert_eq!(dev.unresolved, vec!["round-seven"]);

        // Long-edge interpolation repro
        let mut long_mesh = EditMesh::new();
        add_tri(
            &mut long_mesh,
            [-1e300, 0.9e-300, 0.9e-300],
            [1e300, 0.9e-300, 0.9e-300],
            [0.0, 1e300, 0.0],
        );
        let long_dev = feature_deviation(
            &long_mesh,
            &[ConstraintGroup {
                id: "long-edge-off-mesh".to_string(),
                segments: vec![([0.0, 0.0, 0.0], [1e-300, 0.0, 0.0])],
                tolerance: 1e-300,
            }],
            None,
        );
        assert_eq!(long_dev.unresolved, vec!["long-edge-off-mesh"]);
    }

    #[test]
    fn certifies_chain_with_end_stubs_and_lipschitz_gap_bridge_and_rejects_large_gaps() {
        // Straight chain coverage at every depth limit including 0
        let mut chain_mesh = EditMesh::new();
        let a = chain_mesh.add_vertex(0.0, 0.0, 0.0).unwrap();
        let mid = chain_mesh.add_vertex(1.0, 0.0, 0.0).unwrap();
        let b = chain_mesh.add_vertex(2.0, 0.0, 0.0).unwrap();
        let c = chain_mesh.add_vertex(1.0, 1.0, 0.0).unwrap();
        chain_mesh.add_face(&[a, mid, c], 0).unwrap();
        chain_mesh.add_face(&[mid, b, c], 0).unwrap();
        let groups = [ConstraintGroup {
            id: "depth".to_string(),
            segments: vec![([0.0, 0.0, 0.0], [2.0, 0.0, 0.0])],
            tolerance: 1e-6,
        }];
        for depth in [0, 64, 65] {
            let dev = feature_deviation_with_depth(&chain_mesh, &groups, depth, None);
            assert!(dev.unresolved.is_empty());
            assert_eq!(dev.by_constraint[0].1.distance, 0.0);
        }

        // Gap bridged by Lipschitz bound reports half-chord term in [0.1, 0.15]
        let mut bridge_mesh = EditMesh::new();
        add_tri(&mut bridge_mesh, [0.0, 0.0, 0.0], [0.4, 0.0, 0.0], [0.0, 1.0, 0.0]);
        add_tri(&mut bridge_mesh, [0.6, 0.0, 0.0], [1.0, 0.0, 0.0], [1.0, 1.0, 0.0]);
        let bridge = feature_deviation(
            &bridge_mesh,
            &[ConstraintGroup {
                id: "bridge".to_string(),
                segments: vec![([0.0, 0.0, 0.0], [1.0, 0.0, 0.0])],
                tolerance: 0.15,
            }],
            None,
        );
        assert!(bridge.unresolved.is_empty());
        assert!(bridge.by_constraint[0].1.distance >= 0.1);
        assert!(bridge.by_constraint[0].1.distance <= 0.15);

        // 1e-4 gap between collinear edges stays unresolved at tol=1e-5
        let mut gap_mesh = EditMesh::new();
        add_tri(&mut gap_mesh, [0.0, 0.0, 0.0], [0.5, 0.0, 0.0], [0.0, 1.0, 0.0]);
        add_tri(&mut gap_mesh, [0.5001, 0.0, 0.0], [1.0, 0.0, 0.0], [1.0, 1.0, 0.0]);
        let gap = feature_deviation(
            &gap_mesh,
            &[ConstraintGroup {
                id: "gap".to_string(),
                segments: vec![([0.0, 0.0, 0.0], [1.0, 0.0, 0.0])],
                tolerance: 1e-5,
            }],
            None,
        );
        assert_eq!(gap.unresolved, vec!["gap"]);

        // Exact threshold equality stays unresolved
        let mut eq_mesh = EditMesh::new();
        add_tri(&mut eq_mesh, [-1.0, 1.0, 0.0], [1.0, 1.0, 0.0], [0.0, 2.0, 0.0]);
        let eq = feature_deviation(
            &eq_mesh,
            &[ConstraintGroup {
                id: "exact-threshold".to_string(),
                segments: vec![([0.0, 0.0, 0.0], [0.0, 0.0, 0.0])],
                tolerance: 1.0,
            }],
            None,
        );
        assert_eq!(eq.unresolved, vec!["exact-threshold"]);
    }

    #[test]
    fn certifies_end_stub_polyline_and_preserves_prototype_sensitive_keys() {
        let mut mesh = EditMesh::new();
        let triangles = [
            (
                [0.0, 0.0, 0.0],
                [0.5, 0.0, 0.02397127693021015],
                [0.5, 0.5, 0.021036774620197415],
            ),
            (
                [0.0, 0.0, 0.0],
                [0.5, 0.5, 0.021036774620197415],
                [0.0, 0.5, 0.0],
            ),
            (
                [0.5, 0.0, 0.02397127693021015],
                [1.0, 0.0, 0.04207354924039483],
                [1.0, 0.5, 0.03692301313020644],
            ),
            (
                [0.5, 0.0, 0.02397127693021015],
                [1.0, 0.5, 0.03692301313020644],
                [0.5, 0.5, 0.021036774620197415],
            ),
        ];
        for (a, b, c) in triangles {
            add_tri(&mut mesh, a, b, c);
        }
        let segments = vec![
            ([0.0, 1e-9, 5e-10], [0.5, 1e-9, 0.02397127743021015]),
            (
                [0.5, 1e-9, 0.02397127743021015],
                [1.0, 1e-9, 0.04207354974039483],
            ),
        ];
        let dev = feature_deviation(
            &mesh,
            &[
                ConstraintGroup {
                    id: "__proto__".to_string(),
                    segments: segments.clone(),
                    tolerance: 1e-6,
                },
                ConstraintGroup {
                    id: "constructor".to_string(),
                    segments,
                    tolerance: 1e-6,
                },
            ],
            None,
        );
        assert!(dev.unresolved.is_empty());
        assert_eq!(dev.by_constraint.len(), 2);
        assert_eq!(dev.by_constraint[0].0, "__proto__");
        assert_eq!(dev.by_constraint[1].0, "constructor");
        assert!(dev.by_constraint[0].1.distance <= 1e-6);
    }

    #[test]
    fn certifies_10k_edge_chain_and_rejects_extreme_scales_and_diverging_edges() {
        // 10,002-edge mesh chain stress test
        let mut chain = EditMesh::new();
        for index in 0..3_334 {
            let x = index as f64;
            add_tri(&mut chain, [x, 0.0, 0.0], [x + 1.0, 0.0, 0.0], [x, 1.0, 0.0]);
        }
        assert_eq!(chain.edge_count(), 10_002);
        let short = feature_deviation(
            &chain,
            &[ConstraintGroup {
                id: "10k-short".to_string(),
                segments: vec![([0.0, 0.0, 0.0], [1.0, 0.0, 0.0])],
                tolerance: 0.1,
            }],
            None,
        );
        let long = feature_deviation(
            &chain,
            &[ConstraintGroup {
                id: "10k-long".to_string(),
                segments: vec![([0.0, 0.0, 0.0], [3_334.0, 0.0, 0.0])],
                tolerance: 0.1,
            }],
            None,
        );
        assert!(short.unresolved.is_empty());
        assert!(short.by_constraint[0].1.distance < 1e-9);
        assert!(long.unresolved.is_empty());
        assert!(long.by_constraint[0].1.distance < 1e-9);

        // Off-surface features across extreme scales
        for scale in [1e-323, 1e-20, 1e20, 1e150, 1e300] {
            let mut mesh = EditMesh::new();
            let offset = if scale < 1e-300 { scale } else { scale / 2.0 };
            add_tri(
                &mut mesh,
                [0.0, offset, 0.0],
                [scale, offset, 0.0],
                [0.0, offset * 2.0, 0.0],
            );
            let tolerance = offset / 2.0;
            let dev = feature_deviation(
                &mesh,
                &[ConstraintGroup {
                    id: "scaled".to_string(),
                    segments: vec![([0.0, 0.0, 0.0], [scale, 0.0, 0.0])],
                    tolerance,
                }],
                None,
            );
            assert_eq!(dev.unresolved, vec!["scaled"]);
            assert!(dev.by_constraint[0].1.distance > tolerance);
        }

        // Diverging edge whose start lies on the feature
        let mut div = EditMesh::new();
        add_tri(&mut div, [0.0, 0.0, 0.0], [2.0, 0.5, 0.0], [1.0, 1.0, 0.0]);
        let dev = feature_deviation(
            &div,
            &[ConstraintGroup {
                id: "diverging".to_string(),
                segments: vec![([0.0, 0.0, 0.0], [2.0, 0.0, 0.0])],
                tolerance: 0.1,
            }],
            None,
        );
        assert_eq!(dev.unresolved, vec!["diverging"]);

        // Short/late coverage ends fail closed
        let mut short_cov = EditMesh::new();
        add_tri(&mut short_cov, [0.0, 0.0, 0.0], [0.999, 0.0, 0.0], [0.0, 1.0, 0.0]);
        assert_eq!(
            feature_deviation(
                &short_cov,
                &[ConstraintGroup {
                    id: "short".to_string(),
                    segments: vec![([0.0, 0.0, 0.0], [1.0, 0.0, 0.0])],
                    tolerance: 1e-5,
                }],
                None,
            )
            .unresolved,
            vec!["short"]
        );

        let mut late_cov = EditMesh::new();
        add_tri(&mut late_cov, [0.001, 0.0, 0.0], [1.0, 0.0, 0.0], [1.0, 1.0, 0.0]);
        assert_eq!(
            feature_deviation(
                &late_cov,
                &[ConstraintGroup {
                    id: "late".to_string(),
                    segments: vec![([0.0, 0.0, 0.0], [1.0, 0.0, 0.0])],
                    tolerance: 1e-5,
                }],
                None,
            )
            .unresolved,
            vec!["late"]
        );

        // Near-tolerance zero-length long-edge false certification rejected
        let mut zero_long = EditMesh::new();
        let tol: f64 = 1e-300;
        let y0 = -1000.0 * tol;
        let y1 = (1002.0 * tol).next_up();
        add_tri(&mut zero_long, [-1e300, y0, 0.0], [1e300, y1, 0.0], [0.0, 0.0, 1e300]);
        assert_eq!(
            feature_deviation(
                &zero_long,
                &[ConstraintGroup {
                    id: "zero-long-edge".to_string(),
                    segments: vec![([0.0, 0.0, 0.0], [0.0, 0.0, 0.0])],
                    tolerance: tol,
                }],
                None,
            )
            .unresolved,
            vec!["zero-long-edge"]
        );
    }
}
