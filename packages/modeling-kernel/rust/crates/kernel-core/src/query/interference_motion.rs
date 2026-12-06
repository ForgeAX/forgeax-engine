//! Motion-bound conservative advancement, BVH raycast / wall-thickness queries,
//! broadphase overlap, posed contact groups, and batch scan-path evaluation on `PartSet`.
//!
//! All algorithms preserve exact numerical and semantic parity with
//! `packages/modeling/src/interference.ts`.

use std::collections::BTreeMap;

use super::{
    affine_invert_rigid, affine_multiply, boxes_overlap, canonical_pair_key, nearest_point_distance,
    pad_box, pair_interference, part_distance_opts, plane_of, relative_transform, Affine,
    ContactKind, DesignedContact, FitCheck, InterferenceStatus, MedianBvh, NearestPartLink,
    PairInterferenceOptions, PairInterferenceResult, PartGeometry, PartGroupsResult, PartSet,
    PoseOptions, PoseReport, UnionFind, CLEARANCE_PRECISION, CONTACT_DISTANCE, FIT_TOLERANCE,
    NEAREST_LIMIT,
};
use crate::mesh::geom::{cross, dot, sub, Vec3};

/// Smallest travel guard a thin wall lowers the spacing to (meters): thinner walls may still tunnel.
/// Matches `interference.ts:MIN_WALL_TRAVEL`.
pub const MIN_WALL_TRAVEL: f64 = 1e-4;

/// Pair flag bit indicating two parts belong to the same joint (`same(a, b)`).
pub const PAIR_FLAG_SAME: u8 = 1 << 0;

/// Pair flag bit indicating two parts may cross a joint via hardware (`crossing(a, b)`).
pub const PAIR_FLAG_CROSSING: u8 = 1 << 1;

// ---- Public Types -------------------------------------------------------------------------

/// Closest ray intersection hit on a `PartGeometry` beyond `CONTACT_DISTANCE`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PartRayHit {
    /// Ray parameter `t` along `origin + t * dir` (`t > CONTACT_DISTANCE` and `t <= max_t`).
    pub t: f64,
    /// Triangle index in `part.tris`.
    pub triangle: usize,
    /// Owning session face id (`part.tri_face[triangle]`).
    pub face: i32,
}

/// One joint moving between two samples, seen from a part's rest frame at the first sample.
/// Matches `interference.ts:JointTurn`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct JointTurn {
    /// Turn in radians (spherical: the sum over axes).
    pub angle: f64,
    /// Joint origin in the part's rest frame at the interval start.
    pub origin: Vec3,
    /// Revolute joints: unit axis in the part's rest frame (`None` for spherical joints).
    pub axis: Option<Vec3>,
}

/// Motion of a part relative to the other part of a pair between two samples.
/// Matches `interference.ts:MotionBound`.
#[derive(Debug, Clone, PartialEq)]
pub struct MotionBound {
    /// Prismatic travel in meters.
    pub linear: f64,
    /// Joint rotations contributing to this part's motion.
    pub turns: Vec<JointTurn>,
}

impl MotionBound {
    pub fn linear_only(linear: f64) -> Self {
        Self {
            linear,
            turns: Vec::new(),
        }
    }
}

/// Optional exact relative transform override mapping part `b`'s rest frame into part `a`'s.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PosePairOverride {
    pub a: usize,
    pub b: usize,
    pub relative: Affine,
}

/// Per-pair running clearance state across `scanPath` samples.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ScanPairState {
    pub first_under: f64,
    pub smallest: f64,
}

impl Default for ScanPairState {
    fn default() -> Self {
        Self {
            first_under: f64::INFINITY,
            smallest: f64::INFINITY,
        }
    }
}

/// One posed sample submitted to `part_set_scan_path_samples`.
#[derive(Debug, Clone)]
pub struct ScanSampleInput {
    pub u: f64,
    pub poses: Vec<Affine>,
    /// Optional per-pair relative transform overrides (common-ancestor-invariant frames).
    pub relatives: Vec<PosePairOverride>,
    /// Indices into `pairs` to test at this sample (empty => test all pairs).
    pub active_pairs: Vec<usize>,
    /// When true, bypasses the `u > first_under` clearance shortcut (used during distance refinement).
    pub exact: bool,
}

/// Result of testing one pair at one scan sample.
#[derive(Debug, Clone)]
pub struct ScanSampleEntry {
    pub sample_index: usize,
    pub pair_index: usize,
    pub u: f64,
    pub hit: Option<PairInterferenceResult>,
    pub distance: f64,
}

/// Per-sample summary counts matching `interference.ts:ScanSample`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ScanSampleSummary {
    pub u: f64,
    pub confirmed: usize,
    pub candidates: usize,
    pub designed: usize,
    pub clearances: Option<usize>,
}

/// One candidate pair interval evaluated for travel / clearance subdivision.
#[derive(Debug, Clone)]
pub struct ScanIntervalItem {
    pub pair_index: usize,
    pub part_a: usize,
    pub part_b: usize,
    pub rel: Affine,
    pub motion_a: MotionBound,
    pub motion_b: MotionBound,
    /// When `sample_pair` is `None`, controls whether the clearance `dips` check runs.
    pub check_dips: bool,
    /// Endpoint distances at `s0` and `s1` (used when `sample_pair` is `None`).
    pub d0: f64,
    pub d1: f64,
    /// Optional `[s0_idx, s1_idx]` into `samples` so `part_set_scan_path_samples` resolves
    /// `d0`, `d1`, and `s0.u < first_under` automatically.
    pub sample_pair: Option<[usize; 2]>,
}

/// Options for standalone interval subdivision filtering (`part_set_scan_interval_keep`).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ScanIntervalKeepOptions {
    pub max_travel: f64,
    pub clearance: Option<f64>,
}

/// Options for batch scan-path sample evaluation (`part_set_scan_path_samples`).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ScanPathSamplesOptions {
    pub tolerance: f64,
    pub clearance: Option<f64>,
    pub max_travel: Option<f64>,
    pub suggest: bool,
}

impl Default for ScanPathSamplesOptions {
    fn default() -> Self {
        Self {
            tolerance: super::DEFAULT_INTERFERENCE_TOLERANCE,
            clearance: None,
            max_travel: None,
            suggest: true,
        }
    }
}

/// Output of batch scan-path sample evaluation.
#[derive(Debug, Clone)]
pub struct ScanPathSamplesResult {
    pub entries: Vec<ScanSampleEntry>,
    pub summaries: Vec<ScanSampleSummary>,
    pub pair_states: Vec<ScanPairState>,
    pub interval_keep: Vec<Vec<usize>>,
}

// ---- Relative Override Lookup -------------------------------------------------------------

fn build_relative_map(overrides: &[PosePairOverride]) -> BTreeMap<(usize, usize), Affine> {
    let mut map = BTreeMap::new();
    for ov in overrides {
        map.insert((ov.a, ov.b), ov.relative);
    }
    map
}

#[inline]
fn lookup_relative(
    map: &BTreeMap<(usize, usize), Affine>,
    a: usize,
    b: usize,
) -> Option<Affine> {
    if let Some(&rel) = map.get(&(a, b)) {
        return Some(rel);
    }
    map.get(&(b, a)).map(affine_invert_rigid)
}

// ---- 1. Nearest Distance ------------------------------------------------------------------

/// Distance from `p` to the nearest triangle of part `part_idx` in rest space,
/// matching `interference.ts:nearest`.
///
/// Returns `None` if `part_idx` is out of range, or `Some(f64::INFINITY)` if the part is empty.
pub fn part_nearest_distance(part_set: &PartSet, part_idx: usize, p: Vec3) -> Option<f64> {
    let part = part_set.get(part_idx)?;
    Some(nearest_point_distance(part, p))
}

// ---- 2. Raycast & Exit Distance -----------------------------------------------------------

/// Moller-Trumbore ray-triangle intersection for `origin + s * dir`, boundary inclusive
/// (`1e-12` barycentric slack, `|det| >= 1e-300`), matching `interference.ts:rayHit`.
#[inline]
pub fn ray_hit_triangle(origin: Vec3, dir: Vec3, tri: &[Vec3; 3]) -> Option<f64> {
    let [a, b, c] = *tri;
    let e1 = sub(b, a);
    let e2 = sub(c, a);
    let h = cross(dir, e2);
    let det = dot(e1, h);
    if det.abs() < 1e-300 {
        return None;
    }
    let s = sub(origin, a);
    let u = dot(s, h) / det;
    if !(-1e-12..=1.0 + 1e-12).contains(&u) {
        return None;
    }
    let k = cross(s, e1);
    let v = dot(dir, k) / det;
    if v < -1e-12 || u + v > 1.0 + 1e-12 {
        return None;
    }
    Some(dot(e2, k) / det)
}

/// BVH-accelerated raycast on `part` in rest space beyond `CONTACT_DISTANCE` up to `max_t`.
///
/// Breaks exact distance ties deterministically by smallest triangle index.
pub fn part_ray_hit_geom(
    part: &PartGeometry,
    origin: Vec3,
    dir: Vec3,
    max_t: f64,
) -> Option<PartRayHit> {
    let bvh = &part.bvh;
    if bvh.is_empty()
        || !origin.iter().all(|v| v.is_finite())
        || !dir.iter().all(|v| v.is_finite())
        || max_t.is_nan()
        || max_t <= CONTACT_DISTANCE
    {
        return None;
    }
    let mut best = max_t;
    let mut best_hit: Option<PartRayHit> = None;
    let mut stack = Vec::with_capacity(64);
    stack.push(0usize);
    while let Some(node) = stack.pop() {
        let mut enter = 0.0f64;
        let mut leave = best;
        let o = node * 6;
        for k in 0..3 {
            if enter > leave {
                break;
            }
            let lo = bvh.bounds[o + k] - origin[k];
            let hi = bvh.bounds[o + 3 + k] - origin[k];
            let d = dir[k];
            if d == 0.0 {
                if lo > 0.0 || hi < 0.0 {
                    leave = -1.0;
                }
                continue;
            }
            let s0 = lo / d;
            let s1 = hi / d;
            enter = enter.max(s0.min(s1));
            leave = leave.min(s0.max(s1));
        }
        if enter > leave + CONTACT_DISTANCE {
            continue;
        }
        let count = bvh.count[node];
        if count == 0 {
            stack.push(node + 1);
            stack.push(bvh.start[node]);
            continue;
        }
        let first = bvh.start[node];
        for i in first..(first + count) {
            let tri_idx = bvh.order[i];
            let Some(s) = ray_hit_triangle(origin, dir, &part.triangle(tri_idx)) else {
                continue;
            };
            if s > CONTACT_DISTANCE && s <= max_t {
                let is_better = match best_hit {
                    None => true,
                    Some(cur) => s < cur.t || (s == cur.t && tri_idx < cur.triangle),
                };
                if is_better {
                    best = s;
                    best_hit = Some(PartRayHit {
                        t: s,
                        triangle: tri_idx,
                        face: part.tri_face[tri_idx],
                    });
                }
            }
        }
    }
    best_hit
}

/// Raycast against part `part_idx` in `part_set` (rest space) beyond `CONTACT_DISTANCE` up to `max_t`.
pub fn part_ray_hit(
    part_set: &PartSet,
    part_idx: usize,
    origin: Vec3,
    dir: Vec3,
    max_t: f64,
) -> Option<PartRayHit> {
    let part = part_set.get(part_idx)?;
    part_ray_hit_geom(part, origin, dir, max_t)
}

/// Distance along `dir` from `origin` to `part`'s surface beyond `CONTACT_DISTANCE` (rest space),
/// matching `interference.ts:exitDistance`. Returns `f64::INFINITY` on miss or empty part.
#[inline]
pub fn exit_distance_part(part: &PartGeometry, origin: Vec3, dir: Vec3) -> f64 {
    part_ray_hit_geom(part, origin, dir, f64::INFINITY).map_or(f64::INFINITY, |h| h.t)
}

/// Distance along `dir` from `origin` to part `part_idx`'s surface beyond `CONTACT_DISTANCE`.
///
/// Returns `None` if `part_idx` is out of range, else `Some(distance)` (`f64::INFINITY` on miss).
pub fn part_exit_distance(
    part_set: &PartSet,
    part_idx: usize,
    origin: Vec3,
    dir: Vec3,
) -> Option<f64> {
    let part = part_set.get(part_idx)?;
    Some(exit_distance_part(part, origin, dir))
}

// ---- 3. Wall Thickness (Lazy Memoized per BVH Node) ---------------------------------------

/// Thinnest wall of a closed part's triangles under BVH `node`: from each triangle's centroid,
/// inward along its normal to the next surface (`f64::INFINITY` for open or empty parts).
///
/// Results are lazily cached per BVH node on `part`, matching `interference.ts:wallThickness`.
pub fn part_wall_thickness_node(part: &PartGeometry, node: usize) -> f64 {
    if !part.closed || part.bvh.is_empty() || node >= part.bvh.count.len() {
        return f64::INFINITY;
    }
    {
        let mut cache = part.wall_under.borrow_mut();
        if cache.is_empty() {
            cache.resize(part.bvh.count.len(), f64::NAN);
        }
        let known = cache[node];
        if !known.is_nan() {
            return known;
        }
    }
    let count = part.bvh.count[node];
    let mut thinnest = f64::INFINITY;
    if count == 0 {
        let left = part_wall_thickness_node(part, node + 1);
        let right = part_wall_thickness_node(part, part.bvh.start[node]);
        thinnest = left.min(right);
    } else {
        let first = part.bvh.start[node];
        let sign = part.outward_sign;
        for i in first..(first + count) {
            let tri = part.triangle(part.bvh.order[i]);
            let Some(plane) = plane_of(&tri) else {
                continue;
            };
            let inward = [-sign * plane[0], -sign * plane[1], -sign * plane[2]];
            let c = [
                (tri[0][0] + tri[1][0] + tri[2][0]) / 3.0,
                (tri[0][1] + tri[1][1] + tri[2][1]) / 3.0,
                (tri[0][2] + tri[1][2] + tri[2][2]) / 3.0,
            ];
            thinnest = thinnest.min(exit_distance_part(part, c, inward));
        }
    }
    part.wall_under.borrow_mut()[node] = thinnest;
    thinnest
}

/// Thinnest wall of closed part `part_idx` under BVH `node` (defaults to root node `0`).
///
/// Returns `None` if `part_idx` is out of range; open or empty parts return `Some(f64::INFINITY)`.
pub fn part_wall_thickness(
    part_set: &PartSet,
    part_idx: usize,
    node: Option<usize>,
) -> Option<f64> {
    let part = part_set.get(part_idx)?;
    Some(part_wall_thickness_node(part, node.unwrap_or(0)))
}

// ---- 4. BVH Motion Bounds & Approach Travel -----------------------------------------------

/// Euclidean gap between BVH `node`'s AABB and `box_b`, matching `interference.ts:boxGap`.
#[inline]
pub(crate) fn box_gap(bvh: &MedianBvh, node: usize, box_b: [Vec3; 2]) -> f64 {
    let o = node * 6;
    let mut s = 0.0;
    for a in 0..3 {
        let d = 0.0f64
            .max(bvh.bounds[o + a] - box_b[1][a])
            .max(box_b[0][a] - bvh.bounds[o + 3 + a]);
        s += d * d;
    }
    s.sqrt()
}

/// Path-length bound of `node`'s points:
/// `L <= (D + sum(theta_j * (d_j + r))) / (1 - sum(theta_j))`,
/// matching `interference.ts:nodeTravel`.
#[inline]
pub(crate) fn node_travel(bvh: &MedianBvh, node: usize, motion: &MotionBound) -> f64 {
    if motion.turns.is_empty() {
        return motion.linear;
    }
    let o = node * 6;
    let b = &bvh.bounds;
    let (min_x, min_y, min_z) = (b[o], b[o + 1], b[o + 2]);
    let (max_x, max_y, max_z) = (b[o + 3], b[o + 4], b[o + 5]);
    let cx = (min_x + max_x) / 2.0;
    let cy = (min_y + max_y) / 2.0;
    let cz = (min_z + max_z) / 2.0;
    let rx = (max_x - min_x) / 2.0;
    let ry = (max_y - min_y) / 2.0;
    let rz = (max_z - min_z) / 2.0;
    let r = (rx * rx + ry * ry + rz * rz).sqrt();
    let mut total = 0.0;
    let mut sum = motion.linear;
    for turn in &motion.turns {
        let dx = cx - turn.origin[0];
        let dy = cy - turn.origin[1];
        let dz = cz - turn.origin[2];
        let mut distance = (dx * dx + dy * dy + dz * dz).sqrt();
        if let Some(axis) = turn.axis {
            let along = dx * axis[0] + dy * axis[1] + dz * axis[2];
            distance = (distance * distance - along * along).max(0.0).sqrt();
        }
        total += turn.angle;
        sum += turn.angle * (distance + r);
    }
    if total >= 0.5 {
        f64::INFINITY
    } else {
        sum / (1.0 - total)
    }
}

/// Transformed BVH node AABB for part `part_idx` at `node`, matching `interference.ts:nodeBox`.
pub fn part_node_box(
    part_set: &PartSet,
    part_idx: usize,
    node: usize,
    tf: &Affine,
) -> Option<[Vec3; 2]> {
    let part = part_set.get(part_idx)?;
    if part.bvh.is_empty() || node >= part.bvh.count.len() {
        return None;
    }
    Some(part.bvh.node_box(node, tf))
}

/// Euclidean gap between part `part_idx`'s BVH `node` AABB and `other_box`, matching `boxGap`.
pub fn part_box_gap(
    part_set: &PartSet,
    part_idx: usize,
    node: usize,
    other_box: [Vec3; 2],
) -> Option<f64> {
    let part = part_set.get(part_idx)?;
    if part.bvh.is_empty() || node >= part.bvh.count.len() {
        return None;
    }
    Some(box_gap(&part.bvh, node, other_box))
}

/// Path-length bound of part `part_idx`'s BVH `node`, matching `nodeTravel`.
pub fn part_node_travel(
    part_set: &PartSet,
    part_idx: usize,
    node: usize,
    motion: &MotionBound,
) -> Option<f64> {
    let part = part_set.get(part_idx)?;
    if part.bvh.is_empty() || node >= part.bvh.count.len() {
        return None;
    }
    Some(node_travel(&part.bvh, node, motion))
}

/// Largest motion bound over the leaf pairs of `a` and `b` that could come within `reach` of
/// each other during the interval (`0.0` when none can; `f64::INFINITY` on first violation when
/// `max_travel` is `Some`), matching `interference.ts:approachTravel`.
pub fn approach_travel_parts(
    a: &PartGeometry,
    b: &PartGeometry,
    rel: &Affine,
    motion_a: &MotionBound,
    motion_b: &MotionBound,
    reach: f64,
    max_travel: Option<f64>,
) -> f64 {
    if a.bvh.is_empty() || b.bvh.is_empty() {
        return 0.0;
    }
    let mut worst = 0.0f64;
    let mut stack: Vec<(usize, usize)> = Vec::with_capacity(64);
    stack.push((0, 0));
    while let Some((na, nb)) = stack.pop() {
        let la = node_travel(&a.bvh, na, motion_a);
        let lb = node_travel(&b.bvh, nb, motion_b);
        let travel = la + lb;
        match max_travel {
            None => {
                if travel <= worst {
                    continue;
                }
            }
            Some(mt) => {
                if travel <= mt.min(MIN_WALL_TRAVEL) {
                    continue;
                }
                let wall = part_wall_thickness_node(a, na).max(part_wall_thickness_node(b, nb));
                if travel <= mt.min(MIN_WALL_TRAVEL.max(wall)) {
                    continue;
                }
            }
        }
        let box_b = b.bvh.node_box(nb, rel);
        if box_gap(&a.bvh, na, box_b) > travel + reach {
            continue;
        }
        let leaf_a = a.bvh.count[na] > 0;
        let leaf_b = b.bvh.count[nb] > 0;
        if leaf_a && leaf_b {
            if max_travel.is_some() {
                return f64::INFINITY;
            }
            worst = travel;
            continue;
        }
        if !leaf_a && (leaf_b || la >= lb) {
            stack.push((na + 1, nb));
            stack.push((a.bvh.start[na], nb));
        } else {
            stack.push((na, nb + 1));
            stack.push((na, b.bvh.start[nb]));
        }
    }
    worst
}

/// BVH conservative-advancement approach travel between parts `part_a` and `part_b` in `part_set`.
///
/// When `relative` is `None`, computes `inv(pose_a) * pose_b` (matching `interference.ts:scanPath`).
pub fn part_approach_travel(
    part_set: &PartSet,
    part_a: usize,
    pose_a: &Affine,
    part_b: usize,
    pose_b: &Affine,
    motion_a: &MotionBound,
    motion_b: &MotionBound,
    reach: f64,
    max_travel: Option<f64>,
    relative: Option<&Affine>,
) -> Option<f64> {
    let a = part_set.get(part_a)?;
    let b = part_set.get(part_b)?;
    let rel = match relative {
        Some(r) => *r,
        None => affine_multiply(&affine_invert_rigid(pose_a), pose_b),
    };
    Some(approach_travel_parts(
        a, b, &rel, motion_a, motion_b, reach, max_travel,
    ))
}

// ---- 5. Broadphase Overlap & Posed Interference -------------------------------------------

/// Pairs `[a, b]` (`a < b`) whose transformed root boxes overlap.
///
/// - For `testPose`: pass `pad_each = 1e-6, pair_pad = 0.0` (each box padded by `1e-6`).
/// - For `partGroups`: pass `pad_each = 0.0, pair_pad = gap` (or `NEAREST_LIMIT`).
pub fn part_set_overlapping_pairs(
    part_set: &PartSet,
    poses: &[Affine],
    pad_each: f64,
    pair_pad: f64,
) -> Vec<[usize; 2]> {
    let n = part_set.parts.len().min(poses.len());
    let boxes: Vec<Option<[Vec3; 2]>> = (0..n)
        .map(|i| {
            part_set.parts[i].root_box(&poses[i]).map(|b| {
                if pad_each == 0.0 {
                    b
                } else {
                    pad_box(b, pad_each)
                }
            })
        })
        .collect();
    let mut out = Vec::new();
    for a in 0..n {
        let Some(ba) = boxes[a] else {
            continue;
        };
        for b in (a + 1)..n {
            let Some(bb) = boxes[b] else {
                continue;
            };
            if boxes_overlap(ba, bb, pair_pad) {
                out.push([a, b]);
            }
        }
    }
    out
}

/// Test every part pair of `part_set` at one rigid pose, supporting optional per-pair
/// common-ancestor-invariant relative transform overrides (`Placement.relative(a, b)`).
///
/// Matches `interference.ts:testPose` and `query/interference.rs:test_pose`.
pub fn part_set_test_pose(
    part_set: &PartSet,
    poses: &[Affine],
    contacts: &[DesignedContact],
    options: &PoseOptions,
    relative_overrides: &[PosePairOverride],
) -> PoseReport {
    let n = part_set.parts.len().min(poses.len());
    let mut contact_map: BTreeMap<(String, String), f64> = BTreeMap::new();
    for c in contacts {
        let key = canonical_pair_key(&c.parts[0], &c.parts[1]);
        contact_map.insert(key, c.accepted_tolerance());
    }
    let rel_map = build_relative_map(relative_overrides);

    let boxes: Vec<Option<[Vec3; 2]>> = (0..n)
        .map(|i| part_set.parts[i].root_box(&poses[i]).map(|b| pad_box(b, 1e-6)))
        .collect();

    let mut pairs = Vec::new();
    let mut tested = 0usize;
    for a in 0..n {
        let Some(ba) = boxes[a] else {
            continue;
        };
        for b in (a + 1)..n {
            let Some(bb) = boxes[b] else {
                continue;
            };
            if !boxes_overlap(ba, bb, 0.0) {
                continue;
            }
            tested += 1;
            let key = canonical_pair_key(&part_set.parts[a].name, &part_set.parts[b].name);
            let opts = PairInterferenceOptions {
                tolerance: options.tolerance,
                designed_tolerance: contact_map.get(&key).copied(),
                suggest: options.suggest,
                relative: lookup_relative(&rel_map, a, b),
            };
            if let Some(hit) = pair_interference(
                &part_set.parts[a],
                &poses[a],
                &part_set.parts[b],
                &poses[b],
                &opts,
            ) {
                pairs.push(hit);
            }
        }
    }

    pairs.sort_by(|x, y| {
        (x.status as u8)
            .cmp(&(y.status as u8))
            .then_with(|| y.depth.total_cmp(&x.depth))
            .then_with(|| x.parts[0].cmp(&y.parts[0]))
            .then_with(|| x.parts[1].cmp(&y.parts[1]))
    });

    let confirmed = pairs
        .iter()
        .filter(|p| p.status == InterferenceStatus::Confirmed)
        .count();
    let candidates = pairs
        .iter()
        .filter(|p| p.status == InterferenceStatus::Candidate)
        .count();
    let designed = pairs
        .iter()
        .filter(|p| p.status == InterferenceStatus::Designed)
        .count();

    let mut fits = Vec::new();
    if options.check_fits {
        for c in contacts {
            if c.kind != ContactKind::Fit {
                continue;
            }
            let Some(gap) = c.gap else {
                continue;
            };
            let (Some(ia), Some(ib)) = (
                part_set.find_by_name(&c.parts[0]),
                part_set.find_by_name(&c.parts[1]),
            ) else {
                continue;
            };
            if ia >= n || ib >= n {
                continue;
            }
            let d = part_distance_opts(
                &part_set.parts[ia],
                &poses[ia],
                &part_set.parts[ib],
                &poses[ib],
                gap[1] + 0.01,
                0.0,
                false,
                lookup_relative(&rel_map, ia, ib),
            )
            .map_or(f64::INFINITY, |r| r.distance);
            let pass = d >= gap[0] - FIT_TOLERANCE && d <= gap[1] + FIT_TOLERANCE;
            fits.push(FitCheck {
                parts: c.parts.clone(),
                gap,
                min: d,
                max: d,
                pass,
            });
        }
    }

    PoseReport {
        pass: confirmed == 0,
        confirmed,
        candidates,
        designed,
        tested,
        pairs,
        fits,
    }
}

// ---- 6. Connectivity Part Groups ----------------------------------------------------------

/// Groups of parts linked by touching within `gap`, matching `interference.ts:partGroups`.
///
/// `pair_flags` is an `n * n` matrix where `pair_flags[a * n + b]` has:
/// - bit 0 (`PAIR_FLAG_SAME`): `same(a, b)`
/// - bit 1 (`PAIR_FLAG_CROSSING`): `crossing(a, b)`
///
/// Optional `relative_overrides` supplies common-ancestor-invariant relative transforms.
pub fn part_set_part_groups(
    part_set: &PartSet,
    poses: &[Affine],
    pair_flags: &[u8],
    seeds: &[usize],
    gap: f64,
    relative_overrides: &[PosePairOverride],
) -> PartGroupsResult {
    let n = part_set.parts.len().min(poses.len());
    let flag_of = |a: usize, b: usize| -> u8 {
        pair_flags.get(a * n + b).copied().unwrap_or(0)
    };
    let rel_map = build_relative_map(relative_overrides);
    let boxes: Vec<Option<[Vec3; 2]>> = (0..n)
        .map(|i| part_set.parts[i].root_box(&poses[i]))
        .collect();
    let near = |a: usize, b: usize, pad: f64| -> bool {
        matches!((boxes[a], boxes[b]), (Some(ba), Some(bb)) if boxes_overlap(ba, bb, pad))
    };

    let mut uf = UnionFind::new(n);
    if let Some(&first_seed) = seeds.first() {
        for &s in seeds {
            if s < n && first_seed < n {
                uf.union(first_seed, s);
            }
        }
    }

    let mut touching = Vec::new();
    for a in 0..n {
        for b in (a + 1)..n {
            let flags = flag_of(a, b);
            let cross_pair = (flags & PAIR_FLAG_CROSSING) != 0;
            let same_pair = (flags & PAIR_FLAG_SAME) != 0;
            if (!cross_pair && !same_pair)
                || (!cross_pair && uf.find(a) == uf.find(b))
                || !near(a, b, gap)
            {
                continue;
            }
            if part_distance_opts(
                &part_set.parts[a],
                &poses[a],
                &part_set.parts[b],
                &poses[b],
                gap,
                gap,
                false,
                lookup_relative(&rel_map, a, b),
            )
            .is_some_and(|r| r.distance <= gap)
            {
                uf.union(a, b);
                if cross_pair {
                    touching.push([a, b]);
                }
            }
        }
    }

    let group: Vec<usize> = (0..n).map(|i| uf.find(i)).collect();
    let home = seeds.first().copied().and_then(|s| group.get(s).copied());
    let mut nearest = BTreeMap::new();
    for f in 0..n {
        if home == Some(group[f]) {
            continue;
        }
        let mut best: Option<NearestPartLink> = None;
        for o in 0..n {
            let flags = flag_of(f, o);
            if group[o] == group[f]
                || (flags & (PAIR_FLAG_SAME | PAIR_FLAG_CROSSING)) == 0
                || !near(f, o, NEAREST_LIMIT)
            {
                continue;
            }
            let limit = best.map_or(NEAREST_LIMIT, |b| b.distance);
            if let Some(res) = part_distance_opts(
                &part_set.parts[f],
                &poses[f],
                &part_set.parts[o],
                &poses[o],
                limit,
                0.0,
                false,
                lookup_relative(&rel_map, f, o),
            ) {
                if best.is_none_or(|b| res.distance < b.distance) {
                    best = Some(NearestPartLink {
                        part: o,
                        distance: res.distance,
                    });
                }
            }
        }
        if let Some(link) = best {
            nearest.insert(f, link);
        }
    }

    PartGroupsResult {
        group,
        nearest,
        touching,
    }
}

// ---- 7. Scan Path Helpers (Interval Keep & Batch Sample Evaluation) -----------------------

fn interval_needs_subdivision(
    part_set: &PartSet,
    item: &ScanIntervalItem,
    max_travel: f64,
    clearance: Option<f64>,
    check_dips: bool,
    d0: f64,
    d1: f64,
) -> bool {
    let (Some(a), Some(b)) = (part_set.get(item.part_a), part_set.get(item.part_b)) else {
        return false;
    };
    if approach_travel_parts(
        a,
        b,
        &item.rel,
        &item.motion_a,
        &item.motion_b,
        0.0,
        Some(max_travel),
    ) > 0.0
    {
        return true;
    }
    if !check_dips {
        return false;
    }
    let Some(clr) = clearance else {
        return false;
    };
    if d0 < clr || d1 < clr {
        return false;
    }
    let reach = clr - CLEARANCE_PRECISION;
    let limit = 2.0 * clr;
    let travel = approach_travel_parts(a, b, &item.rel, &item.motion_a, &item.motion_b, reach, None);
    travel > 0.0 && (d0.min(limit) + d1.min(limit) - travel) / 2.0 < reach
}

/// Filter active pairs across one scan interval using BVH `approachTravel` and clearance `dips`,
/// returning the `pair_index` values that must be subdivided (in input order).
///
/// Matches `interference.ts:scanPath` subdivision filter (L966-1009).
pub fn part_set_scan_interval_keep(
    part_set: &PartSet,
    items: &[ScanIntervalItem],
    options: &ScanIntervalKeepOptions,
) -> Vec<usize> {
    let mut keep = Vec::new();
    for item in items {
        if interval_needs_subdivision(
            part_set,
            item,
            options.max_travel,
            options.clearance,
            item.check_dips,
            item.d0,
            item.d1,
        ) {
            keep.push(item.pair_index);
        }
    }
    keep
}

/// Evaluate a batch of scan samples (and optional consecutive interval motion bounds) against
/// `part_set`, tracking per-pair clearance state (`first_under`, `smallest`) across samples.
///
/// Matches `interference.ts:scanPath` `test`/`measure`/`dips` loops so TS only evaluates user
/// FK callbacks (`poseAt(u)`) and passes pose arrays + motion bounds into Rust.
pub fn part_set_scan_path_samples(
    part_set: &PartSet,
    samples: &[ScanSampleInput],
    pairs: &[[usize; 2]],
    designed_tolerances: &[Option<f64>],
    initial_states: Option<&[ScanPairState]>,
    options: &ScanPathSamplesOptions,
    intervals: &[Vec<ScanIntervalItem>],
) -> ScanPathSamplesResult {
    let pair_count = pairs.len();
    let mut pair_states = match initial_states {
        Some(init) if init.len() == pair_count => init.to_vec(),
        _ => vec![ScanPairState::default(); pair_count],
    };
    let mut entries = Vec::new();
    let mut summaries = Vec::with_capacity(samples.len());
    let mut sample_distances: BTreeMap<(usize, usize), f64> = BTreeMap::new();
    let limit = 2.0 * options.clearance.unwrap_or(0.0);

    for (sample_idx, sample) in samples.iter().enumerate() {
        let rel_map = build_relative_map(&sample.relatives);
        let all_indices: Vec<usize> = if sample.active_pairs.is_empty() {
            (0..pair_count).collect()
        } else {
            sample.active_pairs.clone()
        };

        let mut confirmed = 0usize;
        let mut candidates = 0usize;
        let mut designed = 0usize;
        let mut clearances = 0usize;

        for k in all_indices {
            if k >= pair_count {
                continue;
            }
            let [a, b] = pairs[k];
            let (Some(part_a), Some(part_b)) = (part_set.get(a), part_set.get(b)) else {
                continue;
            };
            let (Some(tf_a), Some(tf_b)) = (sample.poses.get(a), sample.poses.get(b)) else {
                continue;
            };
            let designed_tol = designed_tolerances.get(k).copied().flatten();
            let rel = lookup_relative(&rel_map, a, b);
            let hit = pair_interference(
                part_a,
                tf_a,
                part_b,
                tf_b,
                &PairInterferenceOptions {
                    tolerance: options.tolerance,
                    designed_tolerance: designed_tol,
                    suggest: options.suggest,
                    relative: rel,
                },
            );

            let is_measured = options.clearance.is_some() && designed_tol.is_none();
            let state = &mut pair_states[k];
            let distance = if let Some(clr) = options.clearance {
                if !is_measured {
                    f64::INFINITY
                } else if hit.is_some() {
                    0.0
                } else if !sample.exact && sample.u > state.first_under {
                    if let Some(closer) = part_distance_opts(
                        part_a,
                        tf_a,
                        part_b,
                        tf_b,
                        state.smallest,
                        0.0,
                        true,
                        rel,
                    ) {
                        closer.distance
                    } else {
                        let d_clr = part_distance_opts(
                            part_a, tf_a, part_b, tf_b, clr, clr, true, rel,
                        )
                        .map_or(f64::INFINITY, |r| r.distance);
                        clr.min(d_clr)
                    }
                } else {
                    part_distance_opts(part_a, tf_a, part_b, tf_b, limit, 0.0, true, rel)
                        .map_or(f64::INFINITY, |r| r.distance)
                }
            } else {
                f64::INFINITY
            };

            if let Some(clr) = options.clearance {
                if distance < clr && sample.u < state.first_under {
                    state.first_under = sample.u;
                }
            }
            if distance < state.smallest {
                state.smallest = distance;
            }

            match &hit {
                Some(h) => match h.status {
                    InterferenceStatus::Confirmed => confirmed += 1,
                    InterferenceStatus::Candidate => candidates += 1,
                    InterferenceStatus::Designed => designed += 1,
                },
                None => {
                    if let Some(clr) = options.clearance {
                        if distance < clr {
                            clearances += 1;
                        }
                    }
                }
            }

            sample_distances.insert((sample_idx, k), distance);
            entries.push(ScanSampleEntry {
                sample_index: sample_idx,
                pair_index: k,
                u: sample.u,
                hit,
                distance,
            });
        }

        summaries.push(ScanSampleSummary {
            u: sample.u,
            confirmed,
            candidates,
            designed,
            clearances: options.clearance.map(|_| clearances),
        });
    }

    let mut interval_keep = Vec::with_capacity(intervals.len());
    if let Some(max_travel) = options.max_travel {
        for group in intervals {
            let mut keep = Vec::new();
            for item in group {
                let (check_dips, d0, d1) = match item.sample_pair {
                    Some([s0_idx, s1_idx]) => {
                        let k = item.pair_index;
                        let is_measured = options.clearance.is_some()
                            && designed_tolerances.get(k).copied().flatten().is_none();
                        let s0_u = samples.get(s0_idx).map_or(f64::INFINITY, |s| s.u);
                        let first_u = pair_states.get(k).map_or(f64::INFINITY, |st| st.first_under);
                        let check = is_measured && s0_u < first_u;
                        let dist0 = sample_distances.get(&(s0_idx, k)).copied().unwrap_or(0.0);
                        let dist1 = sample_distances.get(&(s1_idx, k)).copied().unwrap_or(0.0);
                        (check, dist0, dist1)
                    }
                    None => (item.check_dips, item.d0, item.d1),
                };
                if interval_needs_subdivision(
                    part_set,
                    item,
                    max_travel,
                    options.clearance,
                    check_dips,
                    d0,
                    d1,
                ) {
                    keep.push(item.pair_index);
                }
            }
            interval_keep.push(keep);
        }
    }

    // Silence unused import warning for relative_transform while keeping helper accessible.
    let _ = relative_transform;

    ScanPathSamplesResult {
        entries,
        summaries,
        pair_states,
        interval_keep,
    }
}

// ---- Unit Tests ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mesh::EditMesh;
    use crate::query::interference::{affine_translation, IDENTITY};

    fn add_box_to_mesh(mesh: &mut EditMesh, center: Vec3, size: Vec3, tag: &str) -> Vec<i32> {
        let hx = size[0] * 0.5;
        let hy = size[1] * 0.5;
        let hz = size[2] * 0.5;
        let lo = [center[0] - hx, center[1] - hy, center[2] - hz];
        let hi = [center[0] + hx, center[1] + hy, center[2] + hz];
        let mut v = [0i32; 8];
        for i in 0..8 {
            v[i] = mesh
                .add_vertex(
                    if (i & 1) != 0 { hi[0] } else { lo[0] },
                    if (i & 2) != 0 { hi[1] } else { lo[1] },
                    if (i & 4) != 0 { hi[2] } else { lo[2] },
                )
                .unwrap();
        }
        let quads: [[usize; 4]; 6] = [
            [0, 2, 3, 1],
            [4, 5, 7, 6],
            [0, 1, 5, 4],
            [2, 6, 7, 3],
            [0, 4, 6, 2],
            [1, 3, 7, 5],
        ];
        let tid = mesh.tag_index(tag, true);
        let mut faces = Vec::with_capacity(6);
        for [a, b, c, d] in quads {
            let f = mesh.add_face(&[v[a], v[b], v[c], v[d]], 0).unwrap();
            mesh.add_tag(f, tid);
            faces.push(f);
        }
        faces
    }

    fn box_part(name: &str, center: Vec3, size: Vec3, closed: bool) -> PartGeometry {
        let mut mesh = EditMesh::new();
        let faces = add_box_to_mesh(&mut mesh, center, size, name);
        PartGeometry::from_mesh_faces(&mesh, name, &faces, closed)
    }

    #[test]
    fn ray_hit_and_exit_distance_exact_parity() {
        let set = PartSet::new(vec![box_part("box", [0.0, 0.0, 0.0], [0.2, 0.04, 0.1], true)]);

        // Ray from outside -x hits x = -0.1 at t = 0.9.
        let hit = part_ray_hit(&set, 0, [-1.0, 0.0, 0.0], [1.0, 0.0, 0.0], f64::INFINITY).unwrap();
        assert!((hit.t - 0.9).abs() < 1e-12);

        // max_t tighter than hit misses.
        assert!(part_ray_hit(&set, 0, [-1.0, 0.0, 0.0], [1.0, 0.0, 0.0], 0.5).is_none());

        // Ray starting on the +y face (y = +0.02) pointing inward (-y) skips starting face
        // (t <= CONTACT_DISTANCE) and exits at the -y face (y = -0.02) at t = 0.04.
        let exit = part_exit_distance(&set, 0, [0.0, 0.02, 0.0], [0.0, -1.0, 0.0]).unwrap();
        assert!((exit - 0.04).abs() < 1e-12);

        // Ray pointing outward from +y face misses -> INFINITY.
        let miss = part_exit_distance(&set, 0, [0.0, 0.02, 0.0], [0.0, 1.0, 0.0]).unwrap();
        assert!(miss.is_infinite());

        // Out-of-range part index -> None.
        assert!(part_exit_distance(&set, 5, [0.0, 0.0, 0.0], [1.0, 0.0, 0.0]).is_none());

        // Non-finite origin or dir returns None / INFINITY cleanly.
        assert!(part_ray_hit(&set, 0, [f64::NAN, 0.0, 0.0], [1.0, 0.0, 0.0], 10.0).is_none());
        assert!(part_exit_distance(&set, 0, [0.0, 0.0, 0.0], [f64::NAN, 0.0, 0.0])
            .unwrap()
            .is_infinite());
    }

    #[test]
    fn wall_thickness_closed_open_and_memoized() {
        let closed_plate = box_part("plate", [0.0, 0.0, 0.0], [0.2, 0.004, 0.1], true);
        let open_plate = box_part("open_plate", [0.0, 0.0, 0.0], [0.2, 0.004, 0.1], false);
        let set = PartSet::new(vec![closed_plate, open_plate]);

        // Closed plate thinnest wall is 4 mm (0.004 m).
        let t0 = part_wall_thickness(&set, 0, None).unwrap();
        assert!((t0 - 0.004).abs() < 1e-12);

        // Second call hits the lazy memo cache and returns the exact same value.
        assert!(!set.parts[0].wall_under.borrow().is_empty());
        let t0_cached = part_wall_thickness(&set, 0, Some(0)).unwrap();
        assert_eq!(t0, t0_cached);

        // Open part reports INFINITY.
        let t_open = part_wall_thickness(&set, 1, None).unwrap();
        assert!(t_open.is_infinite());
    }

    #[test]
    fn approach_travel_linear_revolute_and_thin_wall_guard() {
        // Two 4 mm thick plates separated by 20 mm along x.
        let fixed = box_part("fixed", [0.0, 0.0, 0.0], [0.01, 0.004, 0.2], true);
        let slider = box_part("slider", [0.03, 0.0, 0.0], [0.01, 0.004, 0.2], true);
        let set = PartSet::new(vec![fixed, slider]);

        // Small linear motion (0.002 m < 0.02 m gap) cannot close gap -> travel = 0.0.
        let small = MotionBound::linear_only(0.002);
        let zero = MotionBound::linear_only(0.0);
        let tr_small = part_approach_travel(
            &set,
            0,
            &IDENTITY,
            1,
            &IDENTITY,
            &zero,
            &small,
            0.0,
            Some(0.005),
            None,
        )
        .unwrap();
        assert_eq!(tr_small, 0.0);

        // Large linear motion (0.05 m > 0.02 m gap AND > 0.004 m wall) -> INFINITY (must subdivide).
        let large = MotionBound::linear_only(0.05);
        let tr_large = part_approach_travel(
            &set,
            0,
            &IDENTITY,
            1,
            &IDENTITY,
            &zero,
            &large,
            0.0,
            Some(0.005),
            None,
        )
        .unwrap();
        assert!(tr_large.is_infinite());

        // Thin-wall guard: plates overlapping (gap = 0), max_travel = 0.01 (10 mm),
        // linear motion = 0.006 (6 mm) < max_travel (10 mm) BUT > plate wall thickness (4 mm)!
        // Must still return INFINITY because thin wall lowers the guard to 4 mm.
        let overlap_tf = affine_translation([-0.03, 0.0, 0.0]);
        let medium = MotionBound::linear_only(0.006);
        let tr_thin = part_approach_travel(
            &set,
            0,
            &IDENTITY,
            1,
            &overlap_tf,
            &zero,
            &medium,
            0.0,
            Some(0.01),
            None,
        )
        .unwrap();
        assert!(tr_thin.is_infinite());

        // Clearance mode (max_travel = None) returns exact finite travel bound when within reach.
        let tr_clr = part_approach_travel(
            &set,
            0,
            &IDENTITY,
            1,
            &IDENTITY,
            &zero,
            &large,
            0.005,
            None,
            None,
        )
        .unwrap();
        assert!((tr_clr - 0.05).abs() < 1e-12);

        // Revolute turn >= 0.5 rad produces INFINITY travel (matching nodeTravel).
        let huge_turn = MotionBound {
            linear: 0.0,
            turns: vec![JointTurn {
                angle: 0.6,
                origin: [0.0, 0.0, 0.0],
                axis: Some([0.0, 0.0, 1.0]),
            }],
        };
        let tr_rot = part_approach_travel(
            &set,
            0,
            &IDENTITY,
            1,
            &IDENTITY,
            &zero,
            &huge_turn,
            0.0,
            Some(0.005),
            None,
        )
        .unwrap();
        assert!(tr_rot.is_infinite());
    }

    #[test]
    fn part_set_test_pose_and_relative_override_and_overlapping_pairs() {
        let a = box_part("base", [0.0, 0.0, 0.0], [0.1, 0.1, 0.1], true);
        let b = box_part("pin", [0.0995, 0.0, 0.0], [0.1, 0.1, 0.1], true);
        let c = box_part("far", [0.5, 0.0, 0.0], [0.1, 0.1, 0.1], true);
        let set = PartSet::new(vec![a, b, c]);

        let poses = [IDENTITY, IDENTITY, IDENTITY];
        let overlapping = part_set_overlapping_pairs(&set, &poses, 1e-6, 0.0);
        assert_eq!(overlapping, vec![[0, 1]]);

        // Without designed contact -> confirmed clash (0.5 mm > 0.1 mm default tolerance).
        let rep = part_set_test_pose(&set, &poses, &[], &PoseOptions::default(), &[]);
        assert!(!rep.pass);
        assert_eq!(rep.confirmed, 1);
        assert_eq!(rep.tested, 1);

        // With relative override separating pin by +0.02 m in base frame -> no interference!
        let ov = vec![PosePairOverride {
            a: 0,
            b: 1,
            relative: affine_translation([0.02, 0.0, 0.0]),
        }];
        let rep_ov = part_set_test_pose(&set, &poses, &[], &PoseOptions::default(), &ov);
        assert!(rep_ov.pass);
        assert_eq!(rep_ov.confirmed, 0);
        assert_eq!(rep_ov.pairs.len(), 0);
    }

    #[test]
    fn part_set_part_groups_and_nearest_link() {
        let base = box_part("base", [0.0, 0.0, 0.0], [0.1, 0.1, 0.1], true);
        let bracket = box_part("mount-elbow", [0.056, 0.0, 0.0], [0.012, 0.02, 0.02], true);
        let floating = box_part("arm", [0.12, 0.0, 0.0], [0.1, 0.05, 0.05], true);
        let set = PartSet::new(vec![base, bracket, floating]);
        let poses = [IDENTITY, IDENTITY, IDENTITY];

        // 3x3 pair flags: (0,1) crossing, (1,2) same joint.
        let mut flags = vec![0u8; 9];
        flags[0 * 3 + 1] = PAIR_FLAG_CROSSING;
        flags[1 * 3 + 0] = PAIR_FLAG_CROSSING;
        flags[1 * 3 + 2] = PAIR_FLAG_SAME;
        flags[2 * 3 + 1] = PAIR_FLAG_SAME;

        // base x in [-0.05, 0.05], bracket x in [0.05, 0.062] (touching base!),
        // arm x in [0.07, 0.17] (gap = 0.008 m from bracket > 5e-4, within 5 cm NEAREST_LIMIT).
        let res = part_set_part_groups(&set, &poses, &flags, &[0], 5e-4, &[]);
        assert_eq!(res.group[0], res.group[1]);
        assert_ne!(res.group[0], res.group[2]);
        assert_eq!(res.touching, vec![[0, 1]]);
        let link = res.nearest.get(&2).expect("floating arm should report nearest bracket");
        assert_eq!(link.part, 1);
        assert!((link.distance - 0.008).abs() < 1e-12);
    }

    #[test]
    fn scan_path_samples_and_interval_keep_clearance_detection() {
        // Fixed plate at x = 0.1, slider passes above it with 4 mm vertical gap (under 5 mm clearance).
        let fixed = box_part("fixed", [0.1, 0.0, 0.0], [0.01, 0.004, 0.2], true);
        let slider = box_part("slider", [0.0, 0.008, 0.0], [0.01, 0.004, 0.2], true);
        let set = PartSet::new(vec![fixed, slider]);

        // Two coarse samples at x = 0.0 and x = 0.2 (straddling fixed plate at x = 0.1).
        let samples = vec![
            ScanSampleInput {
                u: 0.0,
                poses: vec![IDENTITY, affine_translation([0.0, 0.0, 0.0])],
                relatives: Vec::new(),
                active_pairs: Vec::new(),
                exact: false,
            },
            ScanSampleInput {
                u: 0.5,
                poses: vec![IDENTITY, affine_translation([0.1, 0.0, 0.0])],
                relatives: Vec::new(),
                active_pairs: Vec::new(),
                exact: false,
            },
            ScanSampleInput {
                u: 1.0,
                poses: vec![IDENTITY, affine_translation([0.2, 0.0, 0.0])],
                relatives: Vec::new(),
                active_pairs: Vec::new(),
                exact: false,
            },
        ];
        let intervals = vec![vec![ScanIntervalItem {
            pair_index: 0,
            part_a: 0,
            part_b: 1,
            rel: IDENTITY,
            motion_a: MotionBound::linear_only(0.0),
            motion_b: MotionBound::linear_only(0.2),
            check_dips: true,
            d0: 0.09,
            d1: 0.09,
            sample_pair: Some([0, 2]),
        }]];

        let res = part_set_scan_path_samples(
            &set,
            &samples,
            &[[0, 1]],
            &[None],
            None,
            &ScanPathSamplesOptions {
                tolerance: 1e-4,
                clearance: Some(0.005),
                max_travel: Some(0.25),
                suggest: true,
            },
            &intervals,
        );

        assert_eq!(res.summaries.len(), 3);
        assert_eq!(res.summaries[0].clearances, Some(0));
        assert_eq!(res.summaries[1].clearances, Some(1));
        assert!((res.pair_states[0].smallest - 0.004).abs() < 1e-12);
        assert!((res.pair_states[0].first_under - 0.5).abs() < 1e-12);

        // Standalone interval keep detects the clearance dip across [x=0, x=0.2] even when
        // max_travel (0.25) exceeds the 0.2 linear step.
        let keep = part_set_scan_interval_keep(
            &set,
            &[ScanIntervalItem {
                pair_index: 0,
                part_a: 0,
                part_b: 1,
                rel: IDENTITY,
                motion_a: MotionBound::linear_only(0.0),
                motion_b: MotionBound::linear_only(0.2),
                check_dips: true,
                d0: 0.09,
                d1: 0.09,
                sample_pair: None,
            }],
            &ScanIntervalKeepOptions {
                max_travel: 0.25,
                clearance: Some(0.005),
            },
        );
        assert_eq!(keep, vec![0]);

        // Nearest distance check
        let nd = part_nearest_distance(&set, 0, [0.1, 0.022, 0.0]).unwrap();
        assert!((nd - 0.02).abs() < 1e-12);
    }
}
