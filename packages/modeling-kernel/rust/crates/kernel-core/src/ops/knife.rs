//! Knife / knife-project polygon cutting operator matching `@forgeax/engine-modeling`'s `knife.ts`.
//!
//! Supports both projected cuts along a view `direction` (visible layer only, or every layer
//! with `through: true`) and surface paths (points snapped onto the nearest surface point with
//! per-segment sweep along averaged outward normals). Preserves corner channels (UVs / colors),
//! edge flags, attribution (`label`, `tag`, `inside` role), and deterministic vertex/face ordering.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};

use crate::dmath::atan2;
use crate::error::{KernelError, KernelErrorCode};
use crate::mesh::geom::{
    add, cross, dot, face_centroid, face_normal, length, normalize, scale, sub, Vec3,
};
use crate::mesh::rewrite::{merge_flags, triangulate_loop, CornerSource, FaceRewrite};
use crate::mesh::{
    edge_key, CornerChannelKind, EditMesh, CHANNEL_COUNT, EDGE_SEAM, EDGE_SHARP, NONE,
};
use crate::ops::packet::{
    json_f64, json_vec3, BinReader, OpDiagnosticMsg, OpError, OpPacketResult, OpReportPacket,
};
use crate::ops::primitives::mark_role;

const MAX_REPORTED: usize = 32;
/// Snap distances tried in turn, as multiples of the requested (or default) snap.
const SNAP_SCALES: [f64; 4] = [1.0, 0.25, 1.0 / 16.0, 0.0];

type Point2 = [f64; 2];

/// Options for the `knife` operator.
#[derive(Debug, Clone)]
pub struct KnifeOptions {
    pub points: Vec<Vec3>,
    pub direction: Option<Vec3>,
    pub closed: bool,
    pub through: bool,
    pub snap: Option<f64>,
    pub sharp: bool,
    pub seam: bool,
}

#[derive(Debug, Clone, Copy)]
struct Segment {
    a: Vec3,
    length: f64,
    u: Vec3,
    w: Vec3,
}

#[derive(Debug, Clone)]
enum CutEventKind {
    Vertex {
        v: i32,
    },
    Edge {
        a: i32,
        b: i32,
        /// Parameter from `a` to `b` (`a < b`).
        t: f64,
        point: Vec3,
    },
    Inside {
        point: Vec3,
        weights: Vec<(i32, f64)>,
    },
}

#[derive(Debug, Clone)]
struct CutEvent {
    id: usize,
    param: f64,
    kind: CutEventKind,
}

impl CutEvent {
    #[inline]
    fn is_inside(&self) -> bool {
        matches!(self.kind, CutEventKind::Inside { .. })
    }
}

#[derive(Debug, Clone)]
struct Piece {
    face: i32,
    from: usize,
    to: usize,
    mid: Vec3,
    /// The path runs along an existing edge of the face: no split, only intent.
    along: Option<[i32; 2]>,
}

// ---- Exact TriangleBvh + SurfaceQuery parity (`compute/bvh.ts` & `shrinkwrap.ts`) ----

const BVH_LEAF: usize = 4;
const BVH_BINS: usize = 16;
const BVH_SAH_DEPTH: usize = 48;
const BVH_BOX_PAD: f64 = 1e-8;
const BVH_PRUNE_SLACK: f64 = 1e-9;
const BVH_EDGE_SLACK: f64 = 1e-9;

#[inline]
fn box_limit(distance: f64) -> f64 {
    if distance.is_finite() {
        distance + distance * BVH_PRUNE_SLACK + BVH_PRUNE_SLACK
    } else {
        distance
    }
}

#[derive(Debug, Clone, Copy)]
struct NearestPoint {
    triangle: usize,
    u: f64,
    v: f64,
    distance_squared: f64,
}

struct KnifeBvh {
    boxes: Vec<f64>,
    child: Vec<i32>,
    count: Vec<u8>,
    order: Vec<usize>,
    pad: f64,
    positions: Vec<f64>,
    indices: Vec<usize>,
}

impl KnifeBvh {
    fn build(positions: Vec<f64>, indices: Vec<usize>) -> Self {
        let triangles = indices.len() / 3;
        let mut centroid = vec![0.0f64; triangles * 3];
        let mut lo = vec![0.0f64; triangles * 3];
        let mut hi = vec![0.0f64; triangles * 3];
        for t in 0..triangles {
            for c in 0..3 {
                let mut a = f64::INFINITY;
                let mut b = f64::NEG_INFINITY;
                for k in 0..3 {
                    let x = positions[indices[t * 3 + k] * 3 + c];
                    a = a.min(x);
                    b = b.max(x);
                }
                lo[t * 3 + c] = a;
                hi[t * 3 + c] = b;
                centroid[t * 3 + c] = (a + b) / 2.0;
            }
        }
        let mut order: Vec<usize> = (0..triangles).collect();
        let mut children: Vec<i32> = vec![0];
        let mut counts: Vec<u8> = vec![0];
        let mut part_scratch = vec![0usize; triangles];

        #[allow(clippy::too_many_arguments)]
        fn sah_split(
            order: &mut [usize],
            part_scratch: &mut [usize],
            centroid: &[f64],
            lo: &[f64],
            hi: &[f64],
            cb: &[f64; 6],
            start: usize,
            end: usize,
        ) -> Option<usize> {
            let mut best_cost = f64::INFINITY;
            let mut best_axis: i32 = -1;
            let mut best_bin: usize = 0;
            let mut best_left_count: usize = 0;

            let mut bin_counts = [0usize; BVH_BINS];
            let mut bin_boxes = [0.0f64; BVH_BINS * 6];
            let mut right_area = [0.0f64; BVH_BINS];
            let mut right_count = [0usize; BVH_BINS];

            let include_bin = |scan: &mut [f64; 6], bin_boxes: &[f64; BVH_BINS * 6], bin: usize| {
                let at = bin * 6;
                for c in 0..3 {
                    let mn = bin_boxes[at + c];
                    let mx = bin_boxes[at + c + 3];
                    if mn < scan[c] {
                        scan[c] = mn;
                    }
                    if mx > scan[c + 3] {
                        scan[c + 3] = mx;
                    }
                }
            };
            let scan_area = |scan: &[f64; 6]| -> f64 {
                let x = scan[3] - scan[0];
                let y = scan[4] - scan[1];
                let z = scan[5] - scan[2];
                x * y + y * z + z * x
            };

            for axis in 0..3 {
                let c_lo = cb[axis];
                let extent = cb[axis + 3] - c_lo;
                if !(extent > 0.0) {
                    continue;
                }
                let inv_extent = (BVH_BINS as f64) / extent;
                bin_counts.fill(0);
                for b in 0..BVH_BINS {
                    let o = b * 6;
                    for c in 0..3 {
                        bin_boxes[o + c] = f64::INFINITY;
                        bin_boxes[o + c + 3] = f64::NEG_INFINITY;
                    }
                }
                for &t in &order[start..end] {
                    let b = ((((centroid[t * 3 + axis] - c_lo) * inv_extent).floor()) as isize)
                        .clamp(0, (BVH_BINS - 1) as isize) as usize;
                    bin_counts[b] += 1;
                    let o = b * 6;
                    let t3 = t * 3;
                    for c in 0..3 {
                        let mn = lo[t3 + c];
                        let mx = hi[t3 + c];
                        if mn < bin_boxes[o + c] {
                            bin_boxes[o + c] = mn;
                        }
                        if mx > bin_boxes[o + c + 3] {
                            bin_boxes[o + c + 3] = mx;
                        }
                    }
                }
                let mut scan = [
                    f64::INFINITY,
                    f64::INFINITY,
                    f64::INFINITY,
                    f64::NEG_INFINITY,
                    f64::NEG_INFINITY,
                    f64::NEG_INFINITY,
                ];
                let mut n = 0usize;
                for b in (1..BVH_BINS).rev() {
                    include_bin(&mut scan, &bin_boxes, b);
                    n += bin_counts[b];
                    right_area[b] = if n > 0 { scan_area(&scan) } else { 0.0 };
                    right_count[b] = n;
                }
                scan = [
                    f64::INFINITY,
                    f64::INFINITY,
                    f64::INFINITY,
                    f64::NEG_INFINITY,
                    f64::NEG_INFINITY,
                    f64::NEG_INFINITY,
                ];
                let mut m = 0usize;
                for b in 1..BVH_BINS {
                    include_bin(&mut scan, &bin_boxes, b - 1);
                    m += bin_counts[b - 1];
                    let r = right_count[b];
                    if m == 0 || r == 0 {
                        continue;
                    }
                    let cost = scan_area(&scan) * (m as f64) + right_area[b] * (r as f64);
                    if cost < best_cost {
                        best_cost = cost;
                        best_axis = axis as i32;
                        best_bin = b;
                        best_left_count = m;
                    }
                }
            }
            if best_axis < 0 {
                return None;
            }
            let axis = best_axis as usize;
            let c_lo = cb[axis];
            let inv_extent = (BVH_BINS as f64) / (cb[axis + 3] - c_lo);
            let mut left = 0usize;
            let mut right = best_left_count;
            for &t in &order[start..end] {
                let b = ((((centroid[t * 3 + axis] - c_lo) * inv_extent).floor()) as isize)
                    .clamp(0, (BVH_BINS - 1) as isize) as usize;
                if b < best_bin {
                    part_scratch[left] = t;
                    left += 1;
                } else {
                    part_scratch[right] = t;
                    right += 1;
                }
            }
            order[start..end].copy_from_slice(&part_scratch[..end - start]);
            Some(start + best_left_count)
        }

        #[allow(clippy::too_many_arguments)]
        fn build_rec(
            node: usize,
            start: usize,
            end: usize,
            depth: usize,
            order: &mut [usize],
            part_scratch: &mut [usize],
            centroid: &[f64],
            lo: &[f64],
            hi: &[f64],
            children: &mut Vec<i32>,
            counts: &mut Vec<u8>,
        ) {
            if end - start <= BVH_LEAF {
                children[node] = -1 - (start as i32);
                counts[node] = (end - start) as u8;
                return;
            }
            let mut cb = [
                f64::INFINITY,
                f64::INFINITY,
                f64::INFINITY,
                f64::NEG_INFINITY,
                f64::NEG_INFINITY,
                f64::NEG_INFINITY,
            ];
            for &t in &order[start..end] {
                for c in 0..3 {
                    let x = centroid[t * 3 + c];
                    cb[c] = cb[c].min(x);
                    cb[c + 3] = cb[c + 3].max(x);
                }
            }
            let at = if depth < BVH_SAH_DEPTH {
                sah_split(order, part_scratch, centroid, lo, hi, &cb, start, end)
            } else {
                None
            };
            let mid = if let Some(at) = at {
                at
            } else {
                let mut axis = 0usize;
                for c in 1..3 {
                    if cb[c + 3] - cb[c] > cb[axis + 3] - cb[axis] {
                        axis = c;
                    }
                }
                order[start..end].sort_by(|&x, &y| {
                    centroid[x * 3 + axis]
                        .total_cmp(&centroid[y * 3 + axis])
                        .then_with(|| x.cmp(&y))
                });
                (start + end) >> 1
            };
            let left = children.len();
            children[node] = left as i32;
            counts[node] = 0;
            children.push(0);
            children.push(0);
            counts.push(0);
            counts.push(0);
            build_rec(
                left,
                start,
                mid,
                depth + 1,
                order,
                part_scratch,
                centroid,
                lo,
                hi,
                children,
                counts,
            );
            build_rec(
                left + 1,
                mid,
                end,
                depth + 1,
                order,
                part_scratch,
                centroid,
                lo,
                hi,
                children,
                counts,
            );
        }

        if triangles > 0 {
            build_rec(
                0,
                0,
                triangles,
                0,
                &mut order,
                &mut part_scratch,
                &centroid,
                &lo,
                &hi,
                &mut children,
                &mut counts,
            );
        }

        let mut boxes = vec![0.0f64; if triangles > 0 { children.len() * 6 } else { 0 }];
        if triangles > 0 {
            for node in (0..children.len()).rev() {
                let child = children[node];
                let at = node * 6;
                for c in 0..3 {
                    if child >= 0 {
                        let left = (child as usize) * 6 + c;
                        boxes[at + c] = boxes[left].min(boxes[left + 6]);
                        boxes[at + c + 3] = boxes[left + 3].max(boxes[left + 9]);
                    } else {
                        let mut mn = f64::INFINITY;
                        let mut mx = f64::NEG_INFINITY;
                        let first = (-1 - child) as usize;
                        let end = first + (counts[node] as usize);
                        for &t in &order[first..end] {
                            let offset = t * 3 + c;
                            mn = mn.min(lo[offset]);
                            mx = mx.max(hi[offset]);
                        }
                        boxes[at + c] = mn;
                        boxes[at + c + 3] = mx;
                    }
                }
            }
        }

        let pad = if boxes.len() >= 6 {
            let mut sum = 0.0;
            for c in 0..3 {
                let d = boxes[c + 3] - boxes[c];
                let d = if d.is_finite() { d } else { 0.0 };
                sum += d * d;
            }
            BVH_BOX_PAD * (sum + 1.0).sqrt()
        } else {
            BVH_BOX_PAD
        };
        for chunk in boxes.chunks_exact_mut(6) {
            for c in 0..3 {
                chunk[c] -= pad;
                chunk[c + 3] += pad;
            }
        }

        Self {
            boxes,
            child: children,
            count: counts,
            order,
            pad,
            positions,
            indices,
        }
    }

    #[inline]
    fn slab(&self, node: usize, o: Vec3, inv: Vec3, tmax: f64) -> f64 {
        let mut near = 0.0f64;
        let mut far = tmax;
        let base = node * 6;
        for c in 0..3 {
            let lo = self.boxes[base + c];
            let hi = self.boxes[base + c + 3];
            let x = o[c];
            if !inv[c].is_finite() {
                if x < lo || x > hi {
                    return f64::INFINITY;
                }
                continue;
            }
            let a = (lo - x) * inv[c];
            let b = (hi - x) * inv[c];
            near = near.max(a.min(b));
            far = far.min(a.max(b));
            if near > far {
                return f64::INFINITY;
            }
        }
        if near <= far {
            near
        } else {
            f64::INFINITY
        }
    }

    #[inline]
    fn intersect(&self, t: usize, o: Vec3, d: Vec3, tmax: f64, min_t: Option<f64>) -> Option<f64> {
        let a = self.indices[t * 3] * 3;
        let b = self.indices[t * 3 + 1] * 3;
        let c = self.indices[t * 3 + 2] * 3;
        let pos = &self.positions;
        let (ax, ay, az) = (pos[a], pos[a + 1], pos[a + 2]);
        let (e1x, e1y, e1z) = (pos[b] - ax, pos[b + 1] - ay, pos[b + 2] - az);
        let (e2x, e2y, e2z) = (pos[c] - ax, pos[c + 1] - ay, pos[c + 2] - az);
        let [dx, dy, dz] = d;
        let px = dy * e2z - dz * e2y;
        let py = dz * e2x - dx * e2z;
        let pz = dx * e2y - dy * e2x;
        let det = e1x * px + e1y * py + e1z * pz;
        if det == 0.0 {
            return None;
        }
        let inv = 1.0 / det;
        let sx = o[0] - ax;
        let sy = o[1] - ay;
        let sz = o[2] - az;
        let u = (sx * px + sy * py + sz * pz) * inv;
        if u < -BVH_EDGE_SLACK || u > 1.0 + BVH_EDGE_SLACK {
            return None;
        }
        let qx = sy * e1z - sz * e1y;
        let qy = sz * e1x - sx * e1z;
        let qz = sx * e1y - sy * e1x;
        let v = (dx * qx + dy * qy + dz * qz) * inv;
        if v < -BVH_EDGE_SLACK || u + v > 1.0 + BVH_EDGE_SLACK {
            return None;
        }
        let hit = (e2x * qx + e2y * qy + e2z * qz) * inv;
        let above_min = match min_t {
            None => hit >= 0.0,
            Some(mt) => hit > mt,
        };
        if !(hit <= tmax && above_min) {
            return None;
        }
        for axis in 0..3 {
            let x = o[axis] + d[axis] * hit;
            let v0 = pos[a + axis];
            let v1 = pos[b + axis];
            let v2 = pos[c + axis];
            if x < v0.min(v1).min(v2) - self.pad || x > v0.max(v1).max(v2) + self.pad {
                return None;
            }
        }
        Some(if hit == 0.0 { 0.0 } else { hit })
    }

    fn raycast_any(
        &self,
        o: Vec3,
        d: Vec3,
        tmax: f64,
        min_t: Option<f64>,
        mut accept: impl FnMut(usize) -> bool,
    ) -> bool {
        if self.order.is_empty() {
            return false;
        }
        let inv = [1.0 / d[0], 1.0 / d[1], 1.0 / d[2]];
        let far = box_limit(tmax);
        let mut stack: Vec<usize> = Vec::with_capacity(64);
        stack.push(0);
        while let Some(node) = stack.pop() {
            if node == 0 && self.slab(node, o, inv, far) == f64::INFINITY {
                continue;
            }
            let c = self.child[node];
            if c < 0 {
                let start = (-1 - c) as usize;
                let end = start + (self.count[node] as usize);
                for &t in &self.order[start..end] {
                    if !accept(t) {
                        continue;
                    }
                    if self.intersect(t, o, d, tmax, min_t).is_some() {
                        return true;
                    }
                }
                continue;
            }
            let left = c as usize;
            let right = left + 1;
            let a = self.slab(left, o, inv, far);
            let b = self.slab(right, o, inv, far);
            if a <= b {
                if b != f64::INFINITY {
                    stack.push(right);
                }
                if a != f64::INFINITY {
                    stack.push(left);
                }
            } else {
                if a != f64::INFINITY {
                    stack.push(left);
                }
                stack.push(right);
            }
        }
        false
    }

    #[inline]
    fn box_distance(&self, node: usize, p: Vec3) -> f64 {
        let mut s = 0.0;
        let base = node * 6;
        for c in 0..3 {
            let x = p[c];
            let a = self.boxes[base + c];
            let b = self.boxes[base + c + 3];
            let d = if x < a {
                a - x
            } else if x > b {
                x - b
            } else {
                0.0
            };
            s += d * d;
        }
        s
    }

    #[inline]
    fn closest(&self, t: usize, px: f64, py: f64, pz: f64) -> NearestPoint {
        let pos = &self.positions;
        let i0 = self.indices[t * 3] * 3;
        let i1 = self.indices[t * 3 + 1] * 3;
        let i2 = self.indices[t * 3 + 2] * 3;
        let (ax, ay, az) = (pos[i0], pos[i0 + 1], pos[i0 + 2]);
        let (abx, aby, abz) = (pos[i1] - ax, pos[i1 + 1] - ay, pos[i1 + 2] - az);
        let (acx, acy, acz) = (pos[i2] - ax, pos[i2 + 1] - ay, pos[i2 + 2] - az);
        let (apx, apy, apz) = (px - ax, py - ay, pz - az);
        let d1 = abx * apx + aby * apy + abz * apz;
        let d2 = acx * apx + acy * apy + acz * apz;
        let (u, v) = if d1 <= 0.0 && d2 <= 0.0 {
            (0.0, 0.0)
        } else {
            let (bpx, bpy, bpz) = (px - (ax + abx), py - (ay + aby), pz - (az + abz));
            let d3 = abx * bpx + aby * bpy + abz * bpz;
            let d4 = acx * bpx + acy * bpy + acz * bpz;
            if d3 >= 0.0 && d4 <= d3 {
                (1.0, 0.0)
            } else {
                let vc = d1 * d4 - d3 * d2;
                if vc <= 0.0 && d1 >= 0.0 && d3 <= 0.0 {
                    (d1 / (d1 - d3), 0.0)
                } else {
                    let (cpx, cpy, cpz) = (px - (ax + acx), py - (ay + acy), pz - (az + acz));
                    let d5 = abx * cpx + aby * cpy + abz * cpz;
                    let d6 = acx * cpx + acy * cpy + acz * cpz;
                    if d6 >= 0.0 && d5 <= d6 {
                        (0.0, 1.0)
                    } else {
                        let vb = d5 * d2 - d1 * d6;
                        if vb <= 0.0 && d2 >= 0.0 && d6 <= 0.0 {
                            (0.0, d2 / (d2 - d6))
                        } else {
                            let va = d3 * d6 - d5 * d4;
                            if va <= 0.0 && d4 - d3 >= 0.0 && d5 - d6 >= 0.0 {
                                let w = (d4 - d3) / (d4 - d3 + (d5 - d6));
                                (1.0 - w, w)
                            } else {
                                let denom = va + vb + vc;
                                if denom > 0.0 {
                                    (vb / denom, vc / denom)
                                } else {
                                    (0.0, 0.0)
                                }
                            }
                        }
                    }
                }
            }
        };
        let qx = ax + u * abx + v * acx - px;
        let qy = ay + u * aby + v * acy - py;
        let qz = az + u * abz + v * acz - pz;
        NearestPoint {
            triangle: t,
            u,
            v,
            distance_squared: qx * qx + qy * qy + qz * qz,
        }
    }

    fn nearest(&self, p: Vec3) -> Option<NearestPoint> {
        if self.order.is_empty() || !finite3(p) {
            return None;
        }
        let [px, py, pz] = p;
        let mut best: Option<NearestPoint> = None;
        let mut best_d2 = f64::INFINITY;
        let mut best_tri = usize::MAX;
        let mut stack: Vec<(usize, f64)> = Vec::with_capacity(128);
        stack.push((0, self.box_distance(0, p)));
        while let Some((node, distance)) = stack.pop() {
            if best.is_some() && distance > best_d2 + best_d2 * BVH_PRUNE_SLACK + BVH_PRUNE_SLACK {
                continue;
            }
            let c = self.child[node];
            if c < 0 {
                let start = (-1 - c) as usize;
                let end = start + (self.count[node] as usize);
                for &t in &self.order[start..end] {
                    let q = self.closest(t, px, py, pz);
                    if best.is_none()
                        || q.distance_squared < best_d2
                        || (q.distance_squared == best_d2 && t < best_tri)
                    {
                        best = Some(q);
                        best_d2 = q.distance_squared;
                        best_tri = t;
                    }
                }
                continue;
            }
            let left = c as usize;
            let right = left + 1;
            let a = self.box_distance(left, p);
            let b = self.box_distance(right, p);
            if a <= b {
                stack.push((right, b));
                stack.push((left, a));
            } else {
                stack.push((left, a));
                stack.push((right, b));
            }
        }
        best
    }
}

struct SurfaceNormals {
    vertices: Vec<f64>,
    triangles: Vec<Vec3>,
}

struct SurfacePoint {
    point: Vec3,
    normal: Vec3,
    distance: f64,
    face: i32,
}

struct SurfaceQuery {
    bvh: KnifeBvh,
    normals: Option<SurfaceNormals>,
    faces: Vec<i32>,
}

impl SurfaceQuery {
    fn of(mesh: &EditMesh, faces: &[i32]) -> Result<Self, OpError> {
        let mut index: HashMap<i32, usize> = HashMap::new();
        let mut positions: Vec<f64> = Vec::new();
        let mut indices: Vec<usize> = Vec::new();
        let mut owners: Vec<i32> = Vec::new();
        for &f in faces {
            if !mesh.is_face_alive(f) {
                continue;
            }
            let loop_v = mesh.face_vertices(f);
            let pts: Vec<Vec3> = loop_v.iter().map(|&v| mesh.position(v)).collect();
            let Some(triangles) = triangulate_loop(&pts) else {
                continue;
            };
            for &k in &triangles {
                let v = loop_v[k];
                let idx = match index.get(&v) {
                    Some(&i) => i,
                    None => {
                        let i = index.len();
                        index.insert(v, i);
                        let p = mesh.position(v);
                        positions.push(p[0]);
                        positions.push(p[1]);
                        positions.push(p[2]);
                        i
                    }
                };
                indices.push(idx);
            }
            for _ in (0..triangles.len()).step_by(3) {
                owners.push(f);
            }
        }
        if indices.is_empty() {
            return Err(
                OpError::precondition("the target surface has at least one valid face")
                    .with_detail(format!("{{\"faces\":{}}}", faces.len())),
            );
        }
        let bvh = KnifeBvh::build(positions, indices);
        Ok(Self {
            bvh,
            normals: None,
            faces: owners,
        })
    }

    fn ensure_normals(&mut self) -> &SurfaceNormals {
        if self.normals.is_none() {
            let pos = &self.bvh.positions;
            let idx = &self.bvh.indices;
            let mut vertices = vec![0.0f64; pos.len()];
            let mut triangles = Vec::with_capacity(idx.len() / 3);
            let at = |i: usize| -> Vec3 { [pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]] };
            for t in (0..idx.len()).step_by(3) {
                let ids = [idx[t], idx[t + 1], idx[t + 2]];
                let a = at(ids[0]);
                let b = at(ids[1]);
                let c = at(ids[2]);
                let n = normalize(cross(sub(b, a), sub(c, a)));
                triangles.push(n);
                for k in 0..3 {
                    let here = at(ids[k]);
                    let next = sub(at(ids[(k + 1) % 3]), here);
                    let prev = sub(at(ids[(k + 2) % 3]), here);
                    let angle = atan2(length(cross(next, prev)), dot(next, prev));
                    let base = ids[k] * 3;
                    for c_idx in 0..3 {
                        vertices[base + c_idx] += n[c_idx] * angle;
                    }
                }
            }
            self.normals = Some(SurfaceNormals {
                vertices,
                triangles,
            });
        }
        self.normals.as_ref().unwrap()
    }

    fn surface_point(&mut self, triangle: usize, u: f64, v: f64, distance: f64) -> SurfacePoint {
        self.ensure_normals();
        let normals = self.normals.as_ref().unwrap();
        let pos = &self.bvh.positions;
        let idx = &self.bvh.indices;
        let ids = [
            idx[triangle * 3],
            idx[triangle * 3 + 1],
            idx[triangle * 3 + 2],
        ];
        let weights = [1.0 - u - v, u, v];
        let mut point = [0.0f64; 3];
        let mut normal = [0.0f64; 3];
        for k in 0..3 {
            let i = ids[k];
            let w = weights[k];
            for c in 0..3 {
                point[c] += pos[i * 3 + c] * w;
                normal[c] += normals.vertices[i * 3 + c] * w;
            }
        }
        normal = normalize(normal);
        if length(normal) == 0.0 {
            normal = normals.triangles[triangle];
        }
        SurfacePoint {
            point,
            normal,
            distance,
            face: self.faces[triangle],
        }
    }

    fn occluded(&self, p: Vec3, direction: Vec3, face: i32) -> bool {
        self.bvh
            .raycast_any(p, direction, f64::INFINITY, Some(1e-12), |t| {
                self.faces[t] != face
            })
    }

    fn nearest(&mut self, p: Vec3) -> Option<SurfacePoint> {
        let hit = self.bvh.nearest(p)?;
        Some(self.surface_point(hit.triangle, hit.u, hit.v, hit.distance_squared.sqrt()))
    }
}

// ---- Geometry & formatting helpers ----

#[inline]
fn finite3(v: Vec3) -> bool {
    v[0].is_finite() && v[1].is_finite() && v[2].is_finite()
}

fn frame(a: Vec3, b: Vec3, d: Vec3) -> Option<Segment> {
    let e = sub(b, a);
    let along = sub(e, scale(d, dot(e, d)));
    let l = length(along);
    if !(l > 0.0) {
        return None;
    }
    let u = scale(along, 1.0 / l);
    Some(Segment {
        a,
        length: l,
        u,
        w: normalize(cross(d, u)),
    })
}

#[inline]
fn to2(s: &Segment, p: Vec3) -> Point2 {
    let x = p[0] - s.a[0];
    let y = p[1] - s.a[1];
    let z = p[2] - s.a[2];
    [
        x * s.u[0] + y * s.u[1] + z * s.u[2],
        x * s.w[0] + y * s.w[1] + z * s.w[2],
    ]
}

#[inline]
fn segment_distance(q: Point2, a: Point2, b: Point2) -> f64 {
    let ex = b[0] - a[0];
    let ey = b[1] - a[1];
    let l2 = ex * ex + ey * ey;
    let t = if l2 > 0.0 {
        (((q[0] - a[0]) * ex + (q[1] - a[1]) * ey) / l2).clamp(0.0, 1.0)
    } else {
        0.0
    };
    let dx = a[0] + ex * t - q[0];
    let dy = a[1] + ey * t - q[1];
    (dx * dx + dy * dy).sqrt()
}

/// Strictly inside the polygon, farther than `margin` from its boundary (even-odd rule).
fn inside_polygon(q: Point2, polygon: &[Point2], margin: f64) -> bool {
    let len = polygon.len();
    if len == 0 {
        return false;
    }
    let mut inside = false;
    let mut j = len - 1;
    for i in 0..len {
        let a = polygon[i];
        let b = polygon[j];
        if segment_distance(q, a, b) <= margin {
            return false;
        }
        if (a[1] > q[1]) != (b[1] > q[1]) {
            let x = a[0] + ((q[1] - a[1]) * (b[0] - a[0])) / (b[1] - a[1]);
            if q[0] < x {
                inside = !inside;
            }
        }
        j = i;
    }
    inside
}

/// Barycentric lift of a frame point onto a face's export triangulation, or `None`.
fn lift_onto(
    mesh: &EditMesh,
    f: i32,
    segment: &Segment,
    q: Point2,
) -> Option<(Vec3, Vec<(i32, f64)>)> {
    let halves = mesh.face_halves(f);
    let points: Vec<Vec3> = halves
        .iter()
        .map(|&h| mesh.position(mesh.h_vert[h as usize]))
        .collect();
    let triangles = triangulate_loop(&points)?;
    const SLACK: f64 = 1e-9;
    for tri in triangles.chunks_exact(3) {
        let ids = [tri[0], tri[1], tri[2]];
        let a = to2(segment, points[ids[0]]);
        let b = to2(segment, points[ids[1]]);
        let c = to2(segment, points[ids[2]]);
        let det = (b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1]);
        if det.abs() < 1e-30 {
            continue;
        }
        let l1 = ((q[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (q[1] - a[1])) / det;
        let l2 = ((b[0] - a[0]) * (q[1] - a[1]) - (q[0] - a[0]) * (b[1] - a[1])) / det;
        let l0 = 1.0 - l1 - l2;
        if l0 < -SLACK || l1 < -SLACK || l2 < -SLACK {
            continue;
        }
        let weights = vec![
            (halves[ids[0]], l0),
            (halves[ids[1]], l1),
            (halves[ids[2]], l2),
        ];
        let point = add(
            add(scale(points[ids[0]], l0), scale(points[ids[1]], l1)),
            scale(points[ids[2]], l2),
        );
        return Some((point, weights));
    }
    None
}

/// The face turns toward a viewer looking along `view`; edge-on faces do not.
#[inline]
fn faces_viewer(mesh: &EditMesh, f: i32, view: Vec3) -> bool {
    dot(face_normal(mesh, f), view) < -1e-6
}

fn json_escape_str(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn json_vec3_list(points: &[Vec3]) -> String {
    let mut s = String::from("[");
    for (i, &p) in points.iter().enumerate() {
        if i > 0 {
            s.push(',');
        }
        s.push_str(&json_vec3(p));
    }
    s.push(']');
    s
}

fn json_i32_list(items: &[i32]) -> String {
    let mut s = String::from("[");
    for (i, &v) in items.iter().enumerate() {
        if i > 0 {
            s.push(',');
        }
        s.push_str(&v.to_string());
    }
    s.push(']');
    s
}

/// Format a non-negative finite number like ECMAScript `Number.prototype.toPrecision(3)`.
fn js_to_precision_3(v: f64) -> String {
    if !v.is_finite() {
        return v.to_string();
    }
    if v == 0.0 {
        return "0.00".to_string();
    }
    let abs = v.abs();
    let sign = if v < 0.0 { "-" } else { "" };
    let exp = abs.log10().floor() as i32;
    if !(-6..3).contains(&exp) {
        let mant = abs / 10.0f64.powi(exp);
        let rounded = (mant * 100.0).round() / 100.0;
        let (m_val, e_val) = if rounded >= 10.0 {
            (rounded / 10.0, exp + 1)
        } else {
            (rounded, exp)
        };
        let e_sign = if e_val >= 0 { "+" } else { "" };
        format!("{sign}{m_val:.2}e{e_sign}{e_val}")
    } else {
        let decimals = (2 - exp).max(0) as usize;
        format!("{sign}{abs:.decimals$}")
    }
}

fn kernel_err_to_op_error(err: KernelError) -> OpError {
    match err.code {
        KernelErrorCode::Degenerate => OpError::degenerate(err.reason),
        KernelErrorCode::Precondition => OpError::precondition(err.reason),
        KernelErrorCode::InvalidArgument | KernelErrorCode::InvalidValue => {
            OpError::invalid_argument(err.reason)
        }
        KernelErrorCode::OpNoEffect => OpError::no_effect(err.reason),
        KernelErrorCode::WorkBudget => OpError::new("model-work-budget", err.reason),
        _ => OpError::internal(err.reason),
    }
}

// ---- Exact `rewriteFaces` parity (matches `rewrite.ts` bit-for-bit, including `<3` error & f32 weights) ----

#[inline]
fn pair_key(a: i32, b: i32) -> (i32, i32) {
    if a < b {
        (a, b)
    } else {
        (b, a)
    }
}

struct SnapshotFace {
    material: i32,
    label: i32,
    role: i32,
    flags: u8,
    tags: Vec<u32>,
}

fn knife_rewrite_faces(
    mesh: &mut EditMesh,
    rewrites: &[FaceRewrite],
    parent: &HashMap<i32, (i32, i32)>,
) -> Result<Vec<Vec<i32>>, OpError> {
    if rewrites.is_empty() {
        return Ok(Vec::new());
    }
    let words = mesh.tag_words;
    let mut flags: HashMap<(i32, i32), u8> = HashMap::new();
    let mut old_faces: Vec<SnapshotFace> = Vec::with_capacity(rewrites.len());
    let mut corner_values: Vec<[Option<[f32; 4]>; CHANNEL_COUNT]> = Vec::new();
    let mut corner_map: HashMap<i32, usize> = HashMap::new();

    let mut snap_half = |h: i32| {
        if h == NONE || corner_map.contains_key(&h) {
            return;
        }
        let slot = corner_values.len();
        let mut arr: [Option<[f32; 4]>; CHANNEL_COUNT] = [None; CHANNEL_COUNT];
        for ch_idx in 0..CHANNEL_COUNT {
            if let Some(ch) = &mesh.channels[ch_idx] {
                let hu = h as usize;
                if hu < ch.set.len() && ch.set[hu] != 0 {
                    let dim = ch.dim;
                    let off = hu * dim;
                    let mut buf = [0.0f32; 4];
                    buf[..dim].copy_from_slice(&ch.values[off..off + dim]);
                    arr[ch_idx] = Some(buf);
                }
            }
        }
        corner_values.push(arr);
        corner_map.insert(h, slot);
    };

    for rw in rewrites {
        let f = rw.face;
        let fu = f as usize;
        for h in mesh.face_halves(f) {
            let fl = mesh.e_flags[(h >> 1) as usize];
            if fl != 0 {
                let a = mesh.h_vert[h as usize];
                let b = mesh.h_vert[mesh.h_next[h as usize] as usize];
                flags.insert(pair_key(a, b), fl);
            }
        }
        old_faces.push(SnapshotFace {
            material: mesh.f_material[fu],
            label: mesh.f_label[fu],
            role: mesh.f_role[fu],
            flags: mesh.f_flags[fu],
            tags: mesh.f_tags[fu * words..(fu + 1) * words].to_vec(),
        });
        for lp in &rw.loops {
            for cs in lp {
                if let Some(c) = cs.corner {
                    snap_half(c);
                } else if let Some(ws) = &cs.weights {
                    for &(ch, _) in ws {
                        snap_half(ch);
                    }
                } else if let Some((h0, h1, _)) = cs.interp {
                    snap_half(h0);
                    snap_half(h1);
                }
            }
        }
    }

    for rw in rewrites {
        mesh.remove_face(rw.face);
    }

    let active_channels: Vec<(usize, CornerChannelKind, usize)> = CornerChannelKind::ALL
        .iter()
        .enumerate()
        .filter_map(|(idx, &kind)| mesh.channels[idx].as_ref().map(|ch| (idx, kind, ch.dim)))
        .collect();

    let mut created = Vec::with_capacity(rewrites.len());
    for (idx, rw) in rewrites.iter().enumerate() {
        let snap = &old_faces[idx];
        let mut faces = Vec::with_capacity(rw.loops.len());
        for lp in &rw.loops {
            let verts: Vec<i32> = lp.iter().map(|c| c.v).collect();
            let nf = mesh
                .add_face(&verts, snap.material)
                .map_err(kernel_err_to_op_error)?;
            let nfu = nf as usize;
            mesh.f_label[nfu] = snap.label;
            mesh.f_role[nfu] = snap.role;
            mesh.f_flags[nfu] = snap.flags;
            for w in 0..words {
                mesh.f_tags[nfu * words + w] = snap.tags[w];
            }
            let halves = mesh.face_halves(nf);
            for (ci, cs) in lp.iter().enumerate() {
                let nh = halves[ci];
                for &(ch_idx, kind, dim) in &active_channels {
                    if let Some(old_h) = cs.corner {
                        if let Some(&slot) = corner_map.get(&old_h) {
                            if let Some(vals) = corner_values[slot][ch_idx] {
                                mesh.set_corner(kind, nh, &vals[..dim]);
                            }
                        }
                    } else if let Some(ws) = &cs.weights {
                        let mut value = [0.0f32; 4];
                        let mut complete = true;
                        for &(corner, w) in ws {
                            let src = corner_map
                                .get(&corner)
                                .and_then(|&s| corner_values[s][ch_idx]);
                            if let Some(source) = src {
                                for k in 0..dim {
                                    // Match JS Float32Array step-by-step accumulation rounding.
                                    value[k] = (value[k] as f64 + (source[k] as f64) * w) as f32;
                                }
                            } else {
                                complete = false;
                            }
                        }
                        if complete {
                            if kind == CornerChannelKind::Domain {
                                let p0 = corner_map
                                    .get(&ws[0].0)
                                    .and_then(|&s| corner_values[s][ch_idx])
                                    .map(|v| v[0].round())
                                    .unwrap_or(0.0);
                                let same_patch = ws.iter().all(|&(c, _)| {
                                    corner_map
                                        .get(&c)
                                        .and_then(|&s| corner_values[s][ch_idx])
                                        .is_some_and(|v| (v[0] - p0).abs() <= 0.5)
                                });
                                if same_patch {
                                    value[0] = p0;
                                    mesh.set_corner(kind, nh, &value[..dim]);
                                }
                            } else {
                                mesh.set_corner(kind, nh, &value[..dim]);
                            }
                        }
                    } else if let Some((h0, h1, t)) = cs.interp {
                        let from = corner_map.get(&h0).and_then(|&s| corner_values[s][ch_idx]);
                        let to = corner_map.get(&h1).and_then(|&s| corner_values[s][ch_idx]);
                        if let (Some(a), Some(b)) = (from, to) {
                            if kind == CornerChannelKind::Domain && (a[0] - b[0]).abs() > 0.5 {
                                continue;
                            }
                            let mut value = [0.0f32; 4];
                            for k in 0..dim {
                                value[k] = (a[k] as f64 + (b[k] as f64 - a[k] as f64) * t) as f32;
                            }
                            if kind == CornerChannelKind::Domain {
                                value[0] = a[0].round();
                            }
                            mesh.set_corner(kind, nh, &value[..dim]);
                        }
                    }
                }
            }
            faces.push(nf);
        }
        created.push(faces);
    }

    let intent = |a: i32, b: i32| -> u8 {
        if let Some(&own) = flags.get(&pair_key(a, b)) {
            return own;
        }
        let pa = parent.get(&a).copied();
        let pb = parent.get(&b).copied();
        let source = if let Some((pa0, pa1)) = pa {
            let matches = match pb {
                None => pa0 == b || pa1 == b,
                Some((pb0, pb1)) => pair_key(pa0, pa1) == pair_key(pb0, pb1),
            };
            if matches {
                Some((pa0, pa1))
            } else {
                None
            }
        } else if let Some((pb0, pb1)) = pb {
            if pb0 == a || pb1 == a {
                Some((pb0, pb1))
            } else {
                None
            }
        } else {
            None
        };
        source
            .and_then(|(s0, s1)| flags.get(&pair_key(s0, s1)).copied())
            .unwrap_or(0)
    };

    for faces in &created {
        for &g in faces {
            for h in mesh.face_halves(g) {
                let a = mesh.h_vert[h as usize];
                let b = mesh.h_vert[mesh.h_next[h as usize] as usize];
                let fl = intent(a, b);
                if fl != 0 {
                    mesh.e_flags[(h >> 1) as usize] = fl;
                }
            }
        }
    }

    Ok(created)
}

// ---- Core `knife` operator ----

/// Packet entrypoint for the `knife` operator.
///
/// Binary packet layout (little-endian):
/// 1. `scope`: `vec_i32` (face IDs to cut)
/// 2. `points_len`: `u32`, followed by `points_len` x `vec3` (`3 * f64`)
/// 3. `direction`: `opt_vec3` (`bool` + optional `3 * f64`)
/// 4. `closed`: `bool`
/// 5. `through`: `bool`
/// 6. `snap`: `opt_f64` (`bool` + optional `f64`)
/// 7. `sharp`: `bool`
/// 8. `seam`: `bool`
/// 9. `label`: `i32` (`0` = unlabeled)
/// 10. `tag`: `i32` (`-1` = untagged)
/// 11. `tolerance`: `f64`
pub fn exec_knife_packet(mesh: &mut EditMesh, reader: &mut BinReader<'_>) -> OpPacketResult {
    let scope = reader.vec_i32()?;
    let points_len = reader.u32()? as usize;
    let mut points = Vec::with_capacity(points_len);
    for _ in 0..points_len {
        points.push(reader.vec3()?);
    }
    let direction = reader.opt_vec3()?;
    let closed = reader.bool()?;
    let through = reader.bool()?;
    let snap = reader.opt_f64()?;
    let sharp = reader.bool()?;
    let seam = reader.bool()?;
    let label = reader.i32()?;
    let tag = reader.i32()?;
    let tolerance = reader.f64()?;

    let options = KnifeOptions {
        points,
        direction,
        closed,
        through,
        snap,
        sharp,
        seam,
    };
    knife(mesh, &scope, &options, label, tag, tolerance)
}

/// Execute the `knife` operator with atomic snap-scale fallback retry.
pub fn knife(
    mesh: &mut EditMesh,
    scope: &[i32],
    options: &KnifeOptions,
    label: i32,
    tag: i32,
    tolerance: f64,
) -> OpPacketResult {
    let mut first: Option<OpError> = None;
    for snap_scale in SNAP_SCALES {
        let saved = mesh.clone();
        match knife_at(mesh, scope, options, label, tag, tolerance, snap_scale) {
            Ok(mut report) => {
                if snap_scale != 1.0 {
                    let detail = match &first {
                        Some(err) => format!(
                            "{{\"snapScale\":{},\"first\":{}}}",
                            json_f64(snap_scale),
                            json_escape_str(&err.expected)
                        ),
                        None => format!("{{\"snapScale\":{}}}", json_f64(snap_scale)),
                    };
                    report.push_diag(
                        OpDiagnosticMsg::info(format!(
                            "knife snap reduced to {snap_scale} x the requested distance so crossings stay apart"
                        ))
                        .with_detail(detail),
                    );
                }
                return Ok(report);
            }
            Err(err) => {
                let retryable = err.code == "model-precondition" || err.code == "model-degenerate";
                if first.is_none() {
                    first = Some(err);
                }
                *mesh = saved;
                if !retryable {
                    break;
                }
            }
        }
    }
    Err(first.unwrap())
}

#[allow(clippy::too_many_arguments)]
fn knife_at(
    mesh: &mut EditMesh,
    scope: &[i32],
    options: &KnifeOptions,
    label: i32,
    tag: i32,
    tolerance: f64,
    snap_scale: f64,
) -> OpPacketResult {
    let points = &options.points;
    let closed = options.closed;
    if !points.iter().all(|&p| finite3(p)) {
        return Err(
            OpError::invalid_argument("points are [x, y, z] triples of finite numbers")
                .with_detail(format!("{{\"points\":{}}}", json_vec3_list(points))),
        );
    }
    let min_points = if closed { 3 } else { 2 };
    if points.len() < min_points {
        return Err(OpError::invalid_argument(format!(
            "a {} knife path has at least {min_points} points",
            if closed { "closed" } else { "open" }
        ))
        .with_detail(format!("{{\"points\":{}}}", points.len())));
    }
    if let Some(dir) = options.direction {
        if !finite3(dir) || length(dir) == 0.0 {
            return Err(OpError::invalid_argument(
                "direction is three finite numbers, not all zero",
            )
            .with_detail(format!("{{\"direction\":{}}}", json_vec3(dir))));
        }
    }
    if options.through && options.direction.is_none() {
        return Err(
            OpError::invalid_argument("through applies to a projected path (direction)")
                .with_detail("{\"through\":true}"),
        );
    }
    if let Some(s) = options.snap {
        if !(s.is_finite() && s >= 0.0) {
            return Err(OpError::invalid_argument("snap is a finite length >= 0")
                .with_detail(format!("{{\"snap\":{}}}", json_f64(s))));
        }
    }

    let mut surface = SurfaceQuery::of(mesh, scope)?;
    let mut report = OpReportPacket::new();
    let n = points.len();
    let m = if closed { n } else { n - 1 };

    // Path points and per-segment sweep direction.
    let mut path: Vec<Vec3> = Vec::with_capacity(n);
    let mut corner_faces: Vec<Option<i32>> = Vec::with_capacity(n);
    let mut directions: Vec<Vec3> = Vec::with_capacity(m);
    if let Some(dir) = options.direction {
        let d = normalize(dir);
        for &p in points {
            path.push(p);
            corner_faces.push(None);
        }
        for _ in 0..m {
            directions.push(d);
        }
    } else {
        let mut normals: Vec<Vec3> = Vec::with_capacity(n);
        let mut farthest = 0.0f64;
        for &p in points {
            let Some(hit) = surface.nearest(p) else {
                return Err(OpError::invalid_argument("the scope has faces to cut"));
            };
            farthest = farthest.max(hit.distance);
            path.push(hit.point);
            normals.push(hit.normal);
            corner_faces.push(Some(hit.face));
        }
        for k in 0..m {
            let d = normalize(add(normals[k], normals[(k + 1) % n]));
            if length(d) == 0.0 {
                return Err(OpError::precondition(
                    "consecutive surface path points do not face opposite ways",
                )
                .with_detail(format!(
                    "{{\"segment\":{k},\"points\":[{},{}]}}",
                    json_vec3(path[k]),
                    json_vec3(path[(k + 1) % n])
                ))
                .with_hint("add path points between the two, on the surface the cut follows"));
            }
            directions.push(d);
        }
        report.push_diag(
            OpDiagnosticMsg::info(format!(
                "knife snapped {n} path points onto the surface (farthest {} m)",
                js_to_precision_3(farthest)
            ))
            .with_detail(format!("{{\"farthest\":{}}}", json_f64(farthest))),
        );
    }

    let mut segments: Vec<Segment> = Vec::with_capacity(m);
    for k in 0..m {
        let Some(s) = frame(path[k], path[(k + 1) % n], directions[k]) else {
            return Err(OpError::degenerate(
                "every knife segment has a length across its sweep direction",
            )
            .with_detail(format!(
                "{{\"segment\":{k},\"points\":[{},{}]}}",
                json_vec3(path[k]),
                json_vec3(path[(k + 1) % n])
            ))
            .with_hint(
                "remove repeated points, or points one behind the other along the view direction",
            ));
        };
        segments.push(s);
    }

    // Events: vertices on a curtain, edge crossings, path corners inside faces.
    let mut events: Vec<CutEvent> = Vec::new();
    let mut vertex_events: HashMap<i32, Vec<usize>> = HashMap::new();
    let mut edge_events: HashMap<u64, Vec<usize>> = HashMap::new();
    let mut inside_events: HashMap<i32, Vec<usize>> = HashMap::new();

    let snap_of = |edge_length: f64| -> f64 {
        tolerance.max(options.snap.unwrap_or(edge_length * 0.01) * snap_scale)
    };

    let add_vertex_event = |events: &mut Vec<CutEvent>,
                            vertex_events: &mut HashMap<i32, Vec<usize>>,
                            v: i32,
                            param: f64|
     -> usize {
        if let Some(list) = vertex_events.get(&v) {
            for &id in list {
                if (events[id].param - param).abs() < 0.01 {
                    return id;
                }
            }
        }
        let id = events.len();
        events.push(CutEvent {
            id,
            param,
            kind: CutEventKind::Vertex { v },
        });
        vertex_events.entry(v).or_default().push(id);
        id
    };

    let add_edge_event = |mesh: &EditMesh,
                          events: &mut Vec<CutEvent>,
                          vertex_events: &mut HashMap<i32, Vec<usize>>,
                          edge_events: &mut HashMap<u64, Vec<usize>>,
                          a: i32,
                          b: i32,
                          t: f64,
                          param: f64|
     -> usize {
        let (lo, hi, tl) = if a < b { (a, b, t) } else { (b, a, 1.0 - t) };
        let pa = mesh.position(lo);
        let pb = mesh.position(hi);
        let len = length(sub(pb, pa));
        let snap = snap_of(len);
        if tl * len <= snap {
            return add_vertex_event(events, vertex_events, lo, param);
        }
        if (1.0 - tl) * len <= snap {
            return add_vertex_event(events, vertex_events, hi, param);
        }
        let key = edge_key(lo, hi);
        if let Some(list) = edge_events.get(&key) {
            for &id in list {
                if let CutEventKind::Edge { t: et, .. } = events[id].kind {
                    if (et - tl).abs() * len <= snap {
                        return id;
                    }
                }
            }
        }
        let id = events.len();
        events.push(CutEvent {
            id,
            param,
            kind: CutEventKind::Edge {
                a: lo,
                b: hi,
                t: tl,
                point: add(pa, scale(sub(pb, pa), tl)),
            },
        });
        edge_events.entry(key).or_default().push(id);
        id
    };

    let mut scope_set: HashSet<i32> = HashSet::with_capacity(scope.len());
    let mut edges: HashMap<u64, [i32; 2]> = HashMap::new();
    let mut scope_vertices: HashSet<i32> = HashSet::new();
    for &f in scope {
        if !mesh.is_face_alive(f) {
            continue;
        }
        scope_set.insert(f);
        for h in mesh.face_halves(f) {
            let a = mesh.h_vert[h as usize];
            let b = mesh.h_vert[mesh.h_next[h as usize] as usize];
            scope_vertices.insert(a);
            edges.insert(edge_key(a, b), if a < b { [a, b] } else { [b, a] });
        }
    }
    let mut sorted_vertices: Vec<i32> = scope_vertices.into_iter().collect();
    sorted_vertices.sort_unstable();
    let mut sorted_edges: Vec<(u64, [i32; 2])> = edges.iter().map(|(&k, &e)| (k, e)).collect();
    sorted_edges.sort_unstable_by_key(|&(k, _)| k);

    let scan_positions: Vec<(i32, Vec3)> = sorted_vertices
        .iter()
        .map(|&v| (v, mesh.position(v)))
        .collect();
    let segment_scan: Vec<Vec<(i32, f64, f64)>> = segments
        .iter()
        .map(|s| {
            scan_positions
                .iter()
                .map(|&(v, point)| {
                    let [x, r] = to2(s, point);
                    (v, x, r)
                })
                .collect()
        })
        .collect();

    let mut incident: HashMap<i32, Vec<[i32; 2]>> = HashMap::new();
    let mut max_edge = 0.0f64;
    for &(_, edge) in &sorted_edges {
        for v in edge {
            incident.entry(v).or_default().push(edge);
        }
        max_edge = max_edge.max(length(sub(mesh.position(edge[1]), mesh.position(edge[0]))));
    }

    let mut faces_of_vertex: HashMap<i32, Vec<i32>> = HashMap::new();
    let mut max_diameter = 0.0f64;
    for &f in scope {
        if !mesh.is_face_alive(f) {
            continue;
        }
        let loop_v = mesh.face_vertices(f);
        if loop_v.is_empty() {
            continue;
        }
        let mut sum = [0.0f64; 3];
        let mut pts = Vec::with_capacity(loop_v.len());
        for &v in &loop_v {
            faces_of_vertex.entry(v).or_default().push(f);
            let p = mesh.position(v);
            sum = add(sum, p);
            pts.push(p);
        }
        let c = scale(sum, 1.0 / (pts.len() as f64));
        for p in pts {
            max_diameter = max_diameter.max(2.0 * length(sub(p, c)));
        }
    }
    let slack = max_diameter + options.snap.unwrap_or(max_edge * 0.01) + tolerance;

    let faces_near = |xs: &[(i32, f64, f64)], q: Point2| -> Vec<i32> {
        let mut out: BTreeSet<i32> = BTreeSet::new();
        for &(v, x, r) in xs {
            if x < q[0] - slack || x >= q[0] + slack {
                continue;
            }
            if (r - q[1]).abs() > slack {
                continue;
            }
            if let Some(flist) = faces_of_vertex.get(&v) {
                for &f in flist {
                    out.insert(f);
                }
            }
        }
        out.into_iter().collect()
    };

    for (k, s) in segments.iter().enumerate() {
        let reach = s.length + tolerance;
        let xs = &segment_scan[k];
        let mut near: Vec<(i32, f64, f64)> = xs
            .iter()
            .copied()
            .filter(|&(_, x, r)| {
                x >= -tolerance - max_edge
                    && x < reach + max_edge
                    && r.abs() <= max_edge + tolerance
            })
            .collect();
        near.sort_by(|a, b| a.1.total_cmp(&b.1).then_with(|| a.0.cmp(&b.0)));

        let mut near_edges: BTreeMap<u64, [i32; 2]> = BTreeMap::new();
        for &(v, _, _) in &near {
            if let Some(list) = incident.get(&v) {
                for &[a, b] in list {
                    near_edges.insert(edge_key(a, b), [a, b]);
                }
            }
        }
        for &(v, x, r) in &near {
            if r.abs() <= tolerance && x >= -tolerance && x <= reach {
                add_vertex_event(
                    &mut events,
                    &mut vertex_events,
                    v,
                    (k as f64) + (x / s.length).clamp(0.0, 1.0),
                );
            }
        }
        for (_, &[a, b]) in &near_edges {
            let ra = to2(s, mesh.position(a))[1];
            let rb = to2(s, mesh.position(b))[1];
            if !((ra > tolerance && rb < -tolerance) || (ra < -tolerance && rb > tolerance)) {
                continue;
            }
            let t = ra / (ra - rb);
            let p = add(
                mesh.position(a),
                scale(sub(mesh.position(b), mesh.position(a)), t),
            );
            let x = to2(s, p)[0];
            if x < -tolerance || x > reach {
                continue;
            }
            add_edge_event(
                mesh,
                &mut events,
                &mut vertex_events,
                &mut edge_events,
                a,
                b,
                t,
                (k as f64) + (x / s.length).clamp(0.0, 1.0),
            );
        }
    }

    // Path corners (and ends of an open path) inside faces.
    let mut corner_events: HashSet<usize> = HashSet::new();
    for k in 0..n {
        let seg_idx = k.min(m - 1);
        let segment = &segments[seg_idx];
        let param = if k == n - 1 && !closed {
            m as f64
        } else {
            k as f64
        };
        let q = to2(segment, path[k]);
        let candidates = match corner_faces[k] {
            None => faces_near(&segment_scan[seg_idx], q),
            Some(f) => vec![f],
        };
        for f in candidates {
            let loop_v = mesh.face_vertices(f);
            let polygon: Vec<Point2> = loop_v
                .iter()
                .map(|&v| to2(segment, mesh.position(v)))
                .collect();
            let mut span = 0.0f64;
            for i in 0..loop_v.len() {
                let d = length(sub(
                    mesh.position(loop_v[i]),
                    mesh.position(loop_v[(i + 1) % loop_v.len()]),
                ));
                if d > span {
                    span = d;
                }
            }
            let snap = tolerance.max(options.snap.unwrap_or(span * 0.01) * snap_scale);
            let mut lo0 = f64::INFINITY;
            let mut hi0 = f64::NEG_INFINITY;
            let mut lo1 = f64::INFINITY;
            let mut hi1 = f64::NEG_INFINITY;
            for &[x, y] in &polygon {
                lo0 = lo0.min(x);
                hi0 = hi0.max(x);
                lo1 = lo1.min(y);
                hi1 = hi1.max(y);
            }
            if q[0] < lo0 - snap || q[0] > hi0 + snap || q[1] < lo1 - snap || q[1] > hi1 + snap {
                continue;
            }
            let Some((lifted_point, lifted_weights)) = lift_onto(mesh, f, segment, q) else {
                continue;
            };
            if let Some(&near_v) = loop_v
                .iter()
                .find(|&&v| length(sub(mesh.position(v), lifted_point)) <= snap)
            {
                let eid = add_vertex_event(&mut events, &mut vertex_events, near_v, param);
                corner_events.insert(eid);
                continue;
            }
            let mut on_edge = false;
            for i in 0..loop_v.len() {
                let a = loop_v[i];
                let b = loop_v[(i + 1) % loop_v.len()];
                let pa = mesh.position(a);
                let e = sub(mesh.position(b), pa);
                let ee = dot(e, e);
                if !(ee > 0.0) {
                    continue;
                }
                let t = (dot(sub(lifted_point, pa), e) / ee).clamp(0.0, 1.0);
                if length(sub(add(pa, scale(e, t)), lifted_point)) <= snap {
                    let eid = add_edge_event(
                        mesh,
                        &mut events,
                        &mut vertex_events,
                        &mut edge_events,
                        a,
                        b,
                        t,
                        param,
                    );
                    corner_events.insert(eid);
                    on_edge = true;
                    break;
                }
            }
            if on_edge || !inside_polygon(q, &polygon, 0.0) {
                continue;
            }
            let id = events.len();
            events.push(CutEvent {
                id,
                param,
                kind: CutEventKind::Inside {
                    point: lifted_point,
                    weights: lifted_weights,
                },
            });
            inside_events.entry(f).or_default().push(id);
        }
    }

    // Pieces: consecutive events of one face whose path between them runs inside it.
    let mut pieces: Vec<Piece> = Vec::new();
    for &f in scope {
        if !mesh.is_face_alive(f) {
            continue;
        }
        let loop_v = mesh.face_vertices(f);
        let mut own: Vec<usize> = Vec::new();
        for &v in &loop_v {
            if let Some(list) = vertex_events.get(&v) {
                own.extend_from_slice(list);
            }
        }
        for i in 0..loop_v.len() {
            let a = loop_v[i];
            let b = loop_v[(i + 1) % loop_v.len()];
            if let Some(list) = edge_events.get(&edge_key(a, b)) {
                own.extend_from_slice(list);
            }
        }
        if let Some(list) = inside_events.get(&f) {
            own.extend_from_slice(list);
        }
        if own.len() < 2 {
            continue;
        }
        own.sort_by(|&x, &y| {
            events[x]
                .param
                .total_cmp(&events[y].param)
                .then_with(|| x.cmp(&y))
        });
        let pairs = if closed { own.len() } else { own.len() - 1 };
        for i in 0..pairs {
            let from = own[i];
            let to = own[(i + 1) % own.len()];
            if from == to {
                continue;
            }
            if let (CutEventKind::Vertex { v: fv }, CutEventKind::Vertex { v: tv }) =
                (&events[from].kind, &events[to].kind)
            {
                if let Some(at) = loop_v.iter().position(|&v| v == *fv) {
                    let next = loop_v[(at + 1) % loop_v.len()];
                    let prev = loop_v[(at + loop_v.len() - 1) % loop_v.len()];
                    if *tv == next || *tv == prev {
                        let mid = scale(add(mesh.position(*fv), mesh.position(*tv)), 0.5);
                        pieces.push(Piece {
                            face: f,
                            from,
                            to,
                            mid,
                            along: Some([*fv, *tv]),
                        });
                        continue;
                    }
                }
            }
            let from_p = events[from].param;
            let to_p = events[to].param;
            let end = if to_p > from_p {
                to_p
            } else {
                to_p + (m as f64)
            };
            let (segment, x) = segment_at(&segments, closed, m, (from_p + end) / 2.0);
            let polygon: Vec<Point2> = loop_v
                .iter()
                .map(|&v| to2(segment, mesh.position(v)))
                .collect();
            if !inside_polygon([x, 0.0], &polygon, tolerance) {
                continue;
            }
            let Some((mid, _)) = lift_onto(mesh, f, segment, [x, 0.0]) else {
                continue;
            };
            pieces.push(Piece {
                face: f,
                from,
                to,
                mid,
                along: None,
            });
        }
    }

    // Keep the cut layer: visible one for knife project, connected surface layer for surface path.
    let mut kept: Vec<Piece> = if let Some(dir) = options.direction {
        if !options.through {
            let view = normalize(dir);
            let toward = scale(view, -1.0);
            pieces
                .iter()
                .filter(|p| {
                    faces_viewer(mesh, p.face, view) && !surface.occluded(p.mid, toward, p.face)
                })
                .cloned()
                .collect()
        } else {
            pieces.clone()
        }
    } else {
        let mut by_event: HashMap<usize, Vec<usize>> = HashMap::new();
        for (i, piece) in pieces.iter().enumerate() {
            by_event.entry(piece.from).or_default().push(i);
            by_event.entry(piece.to).or_default().push(i);
        }
        let corners: HashSet<i32> = corner_faces.iter().flatten().copied().collect();
        let mut reached: HashSet<usize> = HashSet::new();
        let mut queue: VecDeque<usize> = VecDeque::new();
        for (i, piece) in pieces.iter().enumerate() {
            if corners.contains(&piece.face)
                || corner_events.contains(&piece.from)
                || corner_events.contains(&piece.to)
            {
                reached.insert(i);
                queue.push_back(i);
            }
        }
        while let Some(i) = queue.pop_front() {
            let piece = &pieces[i];
            for e_id in [piece.from, piece.to] {
                if let Some(list) = by_event.get(&e_id) {
                    for &j in list {
                        if reached.insert(j) {
                            queue.push_back(j);
                        }
                    }
                }
            }
        }
        pieces
            .iter()
            .enumerate()
            .filter_map(|(i, p)| {
                if reached.contains(&i) {
                    Some(p.clone())
                } else {
                    None
                }
            })
            .collect()
    };

    let mut along_keys: HashSet<u64> = HashSet::new();
    let mut along_edges: Vec<[i32; 2]> = Vec::new();
    let mut layer_vertices: HashSet<i32> = HashSet::new();
    for p in &kept {
        if let Some(pair) = p.along {
            if along_keys.insert(edge_key(pair[0], pair[1])) {
                along_edges.push(pair);
            }
        }
        for v in mesh.face_vertices(p.face) {
            layer_vertices.insert(v);
        }
    }
    kept.retain(|p| p.along.is_none());

    // Chains per face: pieces joined through path corners inside it (preserving first-seen face order).
    let mut by_face_order: Vec<i32> = Vec::new();
    let mut by_face: HashMap<i32, Vec<usize>> = HashMap::new();
    for (idx, piece) in kept.iter().enumerate() {
        let entry = by_face.entry(piece.face).or_insert_with(|| {
            by_face_order.push(piece.face);
            Vec::new()
        });
        entry.push(idx);
    }

    let mut chains_order: Vec<i32> = Vec::new();
    let mut chains_of: HashMap<i32, Vec<Vec<usize>>> = HashMap::new();
    let mut trimmed = 0usize;
    for f in by_face_order {
        let list = &by_face[&f];
        let mut next: HashMap<usize, usize> = HashMap::new();
        let mut has_previous: HashSet<usize> = HashSet::new();
        for &pi in list {
            next.insert(kept[pi].from, pi);
            has_previous.insert(kept[pi].to);
        }
        let mut chains: Vec<Vec<usize>> = Vec::new();
        let mut used: HashSet<usize> = HashSet::new();
        let starts: Vec<usize> = list
            .iter()
            .copied()
            .filter(|&pi| {
                !events[kept[pi].from].is_inside() || !has_previous.contains(&kept[pi].from)
            })
            .collect();
        for start in starts.into_iter().chain(list.iter().copied()) {
            if used.contains(&start) {
                continue;
            }
            let mut chain: Vec<usize> = vec![kept[start].from];
            let mut cur = Some(start);
            while let Some(pi) = cur {
                if !used.insert(pi) {
                    break;
                }
                let to_id = kept[pi].to;
                chain.push(to_id);
                cur = if events[to_id].is_inside() {
                    next.get(&to_id).copied()
                } else {
                    None
                };
            }
            let first = chain[0];
            let last = *chain.last().unwrap();
            if events[first].is_inside() || events[last].is_inside() || first == last {
                trimmed += 1;
                continue;
            }
            chains.push(chain);
        }
        if !chains.is_empty() {
            chains_order.push(f);
            chains_of.insert(f, chains);
        }
    }

    if chains_of.is_empty() && along_edges.is_empty() {
        return Err(OpError::no_effect(
            "the knife path crosses at least one face from edge to edge",
        )
        .with_detail(format!(
            "{{\"points\":{n},\"pieces\":{},\"kept\":{},\"trimmed\":{trimmed}}}",
            pieces.len(),
            kept.len()
        ))
        .with_hint(if options.direction.is_none() {
            "put the path points on the surface to cut, at least one face apart"
        } else {
            "check the direction (from the viewer into the scene) and that the path covers the faces, or pass through: true"
        }));
    }

    // Vertices for used edge crossings and interior corners (in exact `chains_order`).
    let mut vertex_of: HashMap<usize, i32> = HashMap::new();
    let mut parent: HashMap<i32, (i32, i32)> = HashMap::new();
    let mut edge_points: HashMap<u64, Vec<(f64, i32)>> = HashMap::new();
    for &f in &chains_order {
        for chain in &chains_of[&f] {
            for &eid in chain {
                if vertex_of.contains_key(&eid) {
                    continue;
                }
                match &events[eid].kind {
                    CutEventKind::Vertex { v } => {
                        vertex_of.insert(eid, *v);
                    }
                    CutEventKind::Edge { a, b, t, point } => {
                        let v = mesh
                            .add_vertex(point[0], point[1], point[2])
                            .map_err(kernel_err_to_op_error)?;
                        vertex_of.insert(eid, v);
                        parent.insert(v, (*a, *b));
                        edge_points
                            .entry(edge_key(*a, *b))
                            .or_default()
                            .push((*t, v));
                    }
                    CutEventKind::Inside { point, .. } => {
                        let v = mesh
                            .add_vertex(point[0], point[1], point[2])
                            .map_err(kernel_err_to_op_error)?;
                        vertex_of.insert(eid, v);
                    }
                }
            }
        }
    }

    let mut affected: BTreeSet<i32> = chains_order.iter().copied().collect();
    for &key in edge_points.keys() {
        let [a, b] = edges[&key];
        for h in [mesh.find_half(a, b), mesh.find_half(b, a)] {
            if h != NONE && mesh.h_face[h as usize] != NONE {
                affected.insert(mesh.h_face[h as usize]);
            }
        }
    }

    let mut rewrites: Vec<FaceRewrite> = Vec::with_capacity(affected.len());
    let mut cut_pairs: Vec<[i32; 2]> = Vec::new();
    for f in affected {
        let mut loop_cs: Vec<CornerSource> = Vec::new();
        for h in mesh.face_halves(f) {
            let a = mesh.h_vert[h as usize];
            let b = mesh.h_vert[mesh.h_next[h as usize] as usize];
            loop_cs.push(CornerSource::from_corner(a, h));
            if let Some(pts) = edge_points.get(&edge_key(a, b)) {
                let mut inserted: Vec<(f64, i32)> = pts
                    .iter()
                    .map(|&(t, v)| (if a < b { t } else { 1.0 - t }, v))
                    .collect();
                inserted.sort_by(|x, y| x.0.total_cmp(&y.0));
                for (t, v) in inserted {
                    loop_cs.push(CornerSource::from_interp(v, h, mesh.h_next[h as usize], t));
                }
            }
        }

        let mut polygons: Vec<Vec<CornerSource>> = vec![loop_cs];
        let normal = face_normal(mesh, f);
        let basis_u = normalize(if normal[0].abs() < 0.9 {
            cross(normal, [1.0, 0.0, 0.0])
        } else {
            cross(normal, [0.0, 1.0, 0.0])
        });
        let basis_v = cross(normal, basis_u);
        let plane = |p: Vec3| -> Point2 { [dot(p, basis_u), dot(p, basis_v)] };

        if let Some(chains) = chains_of.get(&f) {
            for chain in chains {
                let start = vertex_of[&chain[0]];
                let end = vertex_of[&chain[chain.len() - 1]];
                if start == end {
                    return Err(OpError::degenerate(
                        "a knife chain inside a face ends on another vertex than it starts",
                    )
                    .with_detail(format!("{{\"face\":{f},\"vertex\":{start}}}"))
                    .with_hint("two crossings snapped onto one vertex: lower snap"));
                }
                let interior: Vec<CornerSource> = chain[1..chain.len() - 1]
                    .iter()
                    .map(|&eid| {
                        let weights = match &events[eid].kind {
                            CutEventKind::Inside { weights, .. } => weights.clone(),
                            _ => Vec::new(),
                        };
                        CornerSource::from_weights(vertex_of[&eid], weights)
                    })
                    .collect();
                let first_step = interior.first().map(|c| c.v).unwrap_or(end);
                let probe = scale(add(mesh.position(start), mesh.position(first_step)), 0.5);
                let candidates: Vec<usize> = polygons
                    .iter()
                    .enumerate()
                    .filter_map(|(index, polygon)| {
                        if polygon.iter().any(|c| c.v == start)
                            && polygon.iter().any(|c| c.v == end)
                        {
                            Some(index)
                        } else {
                            None
                        }
                    })
                    .collect();
                let target_idx = if candidates.len() <= 1 {
                    candidates.first().copied()
                } else {
                    let probe2 = plane(probe);
                    candidates.into_iter().find(|&idx| {
                        let poly2: Vec<Point2> = polygons[idx]
                            .iter()
                            .map(|c| plane(mesh.position(c.v)))
                            .collect();
                        inside_polygon(probe2, &poly2, 0.0)
                    })
                };
                let Some(target_idx) = target_idx else {
                    return Err(OpError::precondition(
                        "knife paths do not cross each other inside a face",
                    )
                    .with_detail(format!(
                        "{{\"face\":{f},\"point\":{}}}",
                        json_vec3(probe)
                    ))
                    .with_hint(
                        "split the path where it crosses itself, or cut the crossing strokes in separate calls",
                    ));
                };

                let polygon = &polygons[target_idx];
                let plen = polygon.len();
                let ia = polygon.iter().position(|c| c.v == start).unwrap();
                let ib = polygon.iter().position(|c| c.v == end).unwrap();

                let mut steps: Vec<i32> = Vec::with_capacity(interior.len() + 2);
                steps.push(start);
                for c in &interior {
                    steps.push(c.v);
                }
                steps.push(end);
                for i in 0..steps.len() - 1 {
                    cut_pairs.push([steps[i], steps[i + 1]]);
                }

                let adjacent =
                    polygon[(ia + 1) % plen].v == end || polygon[(ib + 1) % plen].v == start;
                if interior.is_empty() && adjacent {
                    continue;
                }

                let mut right = walk_polygon(polygon, ia, ib);
                for c in interior.iter().rev() {
                    right.push(c.clone());
                }
                let mut left = walk_polygon(polygon, ib, ia);
                left.extend(interior);

                polygons.splice(target_idx..=target_idx, [right, left]);
            }
        }
        rewrites.push(FaceRewrite {
            face: f,
            loops: polygons,
        });
    }

    let created = knife_rewrite_faces(mesh, &rewrites, &parent)?;

    // One pair per cut edge, oriented along the path (followed edges first, then split edges).
    let followed = followed_edges(
        mesh,
        &events,
        &layer_vertices,
        &vertex_of,
        &segments,
        closed,
        m,
        &snap_of,
    );
    let mut oriented_keys: HashSet<u64> = HashSet::new();
    let mut oriented: Vec<[i32; 2]> = Vec::new();
    for pair in followed.into_iter().chain(cut_pairs.into_iter()) {
        let key = edge_key(pair[0], pair[1]);
        if oriented_keys.insert(key) {
            oriented.push(pair);
        }
    }
    let cut_pairs = oriented;
    let cut_keys = oriented_keys;

    let mut left_of: HashSet<i32> = HashSet::new();
    let mut right_of: HashSet<i32> = HashSet::new();
    for &[a, b] in &cut_pairs {
        let hl = mesh.find_half(a, b);
        if hl != NONE && mesh.h_face[hl as usize] != NONE {
            left_of.insert(mesh.h_face[hl as usize]);
        }
        let hr = mesh.find_half(b, a);
        if hr != NONE && mesh.h_face[hr as usize] != NONE {
            right_of.insert(mesh.h_face[hr as usize]);
        }
    }

    let flags =
        (if options.sharp { EDGE_SHARP } else { 0 }) | (if options.seam { EDGE_SEAM } else { 0 });
    if flags != 0 {
        for &[a, b] in &cut_pairs {
            let h = mesh.find_half(a, b);
            if h != NONE {
                let e = (h >> 1) as usize;
                mesh.e_flags[e] = merge_flags(mesh.e_flags[e], flags);
            }
        }
    }

    let mut inside: Vec<i32> = Vec::new();
    if closed {
        let mut seed_set: HashSet<i32> = HashSet::new();
        for faces in &created {
            for &f in faces {
                seed_set.insert(f);
            }
        }
        for &f in &left_of {
            seed_set.insert(f);
        }
        for &f in &right_of {
            seed_set.insert(f);
        }
        let mut seeds: Vec<i32> = seed_set.into_iter().collect();
        seeds.sort_unstable();
        match enclosed(
            mesh,
            &scope_set,
            &seeds,
            &cut_keys,
            &left_of,
            &right_of,
            options,
            &path,
            &mut report.diagnostics,
        ) {
            Ok(region) => inside = region,
            Err(warn_diag) => report.push_diag(warn_diag),
        }
        if !inside.is_empty() {
            mark_role(mesh, &inside, label, "inside");
            report.add_role("inside", inside.len() as u32);
            if tag >= 0 {
                for &f in &inside {
                    mesh.add_tag(f, tag);
                }
            }
        }
    }

    let crossings: usize = edge_points.values().map(|l| l.len()).sum();
    let info_detail = if closed {
        format!(
            "{{\"faces\":{},\"crossings\":{crossings},\"cutEdges\":{},\"trimmed\":{trimmed},\"inside\":{}}}",
            chains_of.len(),
            cut_pairs.len(),
            inside.len()
        )
    } else {
        format!(
            "{{\"faces\":{},\"crossings\":{crossings},\"cutEdges\":{},\"trimmed\":{trimmed}}}",
            chains_of.len(),
            cut_pairs.len()
        )
    };
    report.push_diag(
        OpDiagnosticMsg::info(format!(
            "knife cut {} faces along {} edges",
            chains_of.len(),
            cut_pairs.len()
        ))
        .with_detail(info_detail),
    );
    if trimmed > 0 {
        report.push_diag(
            OpDiagnosticMsg::info(format!(
                "{trimmed} knife piece(s) ending inside a face were trimmed to its boundary"
            ))
            .with_detail(format!("{{\"trimmed\":{trimmed}}}")),
        );
    }

    report
        .roles
        .push(("cut".to_string(), chains_of.len() as u32));
    Ok(report)
}

#[inline]
fn segment_at(segments: &[Segment], closed: bool, m: usize, param: f64) -> (&Segment, f64) {
    let mf = m as f64;
    let wrapped = if closed {
        ((param % mf) + mf) % mf
    } else {
        param.min(mf - 1e-12)
    };
    let k = (m - 1).min(wrapped.floor().max(0.0) as usize);
    let s = &segments[k];
    (s, (wrapped - (k as f64)) * s.length)
}

fn walk_polygon(polygon: &[CornerSource], from: usize, to: usize) -> Vec<CornerSource> {
    let plen = polygon.len();
    let mut out = Vec::new();
    let mut i = from;
    loop {
        out.push(polygon[i].clone());
        if i == to {
            break;
        }
        i = (i + 1) % plen;
    }
    out
}

/// Existing edges the path runs along, oriented by the path.
#[allow(clippy::too_many_arguments)]
fn followed_edges(
    mesh: &EditMesh,
    events: &[CutEvent],
    layer: &HashSet<i32>,
    vertex_of: &HashMap<usize, i32>,
    segments: &[Segment],
    closed: bool,
    m: usize,
    snap_of: &impl Fn(f64) -> f64,
) -> Vec<[i32; 2]> {
    let mut stops: Vec<(f64, usize, i32)> = Vec::new();
    for e in events {
        let v = match e.kind {
            CutEventKind::Vertex { v } => {
                if !layer.contains(&v) {
                    continue;
                }
                v
            }
            _ => match vertex_of.get(&e.id) {
                Some(&v) => v,
                None => continue,
            },
        };
        stops.push((e.param, e.id, v));
    }
    stops.sort_by(|x, y| x.0.total_cmp(&y.0).then_with(|| x.1.cmp(&y.1)));

    let mut out_keys: HashSet<u64> = HashSet::new();
    let mut out: Vec<[i32; 2]> = Vec::new();
    let pairs = if closed {
        stops.len()
    } else {
        stops.len().saturating_sub(1)
    };
    if stops.len() > 1 {
        for i in 0..pairs {
            let from = stops[i];
            let to = stops[(i + 1) % stops.len()];
            if from.2 == to.2 {
                continue;
            }
            if mesh.find_half(from.2, to.2) == NONE && mesh.find_half(to.2, from.2) == NONE {
                continue;
            }
            let end = if to.0 >= from.0 {
                to.0
            } else {
                to.0 + (m as f64)
            };
            let (segment, _) = segment_at(segments, closed, m, (from.0 + end) / 2.0);
            let pa = mesh.position(from.2);
            let pb = mesh.position(to.2);
            let [_, w] = to2(segment, scale(add(pa, pb), 0.5));
            if w.abs() > snap_of(length(sub(pb, pa))) {
                continue;
            }
            let key = edge_key(from.2, to.2);
            if out_keys.insert(key) {
                out.push([from.2, to.2]);
            }
        }
    }
    out
}

/// Faces enclosed by a closed cut.
#[allow(clippy::too_many_arguments)]
fn enclosed(
    mesh: &EditMesh,
    scope: &HashSet<i32>,
    created: &[i32],
    cut: &HashSet<u64>,
    left: &HashSet<i32>,
    right: &HashSet<i32>,
    options: &KnifeOptions,
    path: &[Vec3],
    diagnostics: &mut Vec<OpDiagnosticMsg>,
) -> Result<Vec<i32>, OpDiagnosticMsg> {
    let mut live: HashSet<i32> = scope
        .iter()
        .copied()
        .filter(|&f| mesh.is_face_alive(f))
        .collect();
    for &f in created {
        live.insert(f);
    }

    let flood = |seeds: &[i32], admit: &dyn Fn(i32) -> bool| -> Vec<i32> {
        let mut seen: HashSet<i32> = HashSet::new();
        let mut queue: VecDeque<i32> = VecDeque::new();
        for &f in seeds {
            if admit(f) && seen.insert(f) {
                queue.push_back(f);
            }
        }
        while let Some(f) = queue.pop_front() {
            for h in mesh.face_halves(f) {
                let a = mesh.h_vert[h as usize];
                let b = mesh.h_vert[mesh.h_next[h as usize] as usize];
                if cut.contains(&edge_key(a, b)) {
                    continue;
                }
                let g = mesh.h_face[(h ^ 1) as usize];
                if g == NONE || seen.contains(&g) || !live.contains(&g) || !admit(g) {
                    continue;
                }
                seen.insert(g);
                queue.push_back(g);
            }
        }
        let mut out: Vec<i32> = seen.into_iter().collect();
        out.sort_unstable();
        out
    };

    if let Some(dir) = options.direction {
        let d = normalize(dir);
        let u = normalize(if d[0].abs() < 0.9 {
            cross(d, [1.0, 0.0, 0.0])
        } else {
            cross(d, [0.0, 1.0, 0.0])
        });
        let v = cross(d, u);
        let outline: Vec<Point2> = path.iter().map(|&p| [dot(p, u), dot(p, v)]).collect();
        let through = options.through;
        let within = |f: i32| -> bool {
            if !(through || faces_viewer(mesh, f, d)) {
                return false;
            }
            let c = face_centroid(mesh, f);
            inside_polygon([dot(c, u), dot(c, v)], &outline, 0.0)
        };
        return Ok(flood(created, &within));
    }

    let left_seeds: Vec<i32> = left.iter().copied().collect();
    let region = flood(&left_seeds, &|_| true);
    let leak: Vec<i32> = region
        .iter()
        .copied()
        .filter(|f| right.contains(f))
        .collect();
    if !leak.is_empty() {
        let reported = &leak[..leak.len().min(MAX_REPORTED)];
        return Err(OpDiagnosticMsg::warn(
            "the closed knife path does not separate its inside from the rest; no inside role",
        )
        .with_detail(format!("{{\"faces\":{}}}", json_i32_list(reported))));
    }
    let right_seeds: Vec<i32> = right.iter().copied().collect();
    let outside = flood(&right_seeds, &|_| true);
    if region.len() > outside.len() {
        diagnostics.push(
            OpDiagnosticMsg::warn(format!(
                "the inside (left of the path, counter-clockwise seen from outside) has more faces than the other side ({} > {}); reverse the points to take the other side",
                region.len(),
                outside.len()
            ))
            .with_detail(format!(
                "{{\"inside\":{},\"outside\":{}}}",
                region.len(),
                outside.len()
            )),
        );
    }
    Ok(region)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ops::primitives::{append_box, append_cylinder, append_sphere, Attribution};
    use crate::uv::{project_uv, ProjectionMode};

    fn make_slab(segments: u32) -> EditMesh {
        let mut mesh = EditMesh::new();
        let tag = mesh.tag_index("panel", true);
        append_box(
            &mut mesh,
            [1.0, 1.0, 0.2],
            [segments, segments, 1],
            [0.0, 0.0, 0.0],
            Attribution {
                label: 0,
                material: 0,
                tag,
            },
        )
        .unwrap();
        let faces = mesh.faces();
        project_uv(
            &mut mesh,
            &faces,
            ProjectionMode::Box,
            1,
            1.0,
            CornerChannelKind::Uv0,
        )
        .unwrap();
        mesh
    }

    fn square(half: f64, z: f64) -> Vec<Vec3> {
        vec![
            [-half, -half, z],
            [half, -half, z],
            [half, half, z],
            [-half, half, z],
        ]
    }

    fn inside_faces(mesh: &EditMesh, label_name: &str) -> Vec<i32> {
        let label = mesh
            .label_names
            .iter()
            .position(|n| n == label_name)
            .map(|p| p as i32)
            .unwrap_or(-1);
        let role = mesh
            .role_names
            .iter()
            .position(|n| n == "inside")
            .map(|p| p as i32)
            .unwrap_or(-1);
        mesh.faces()
            .into_iter()
            .filter(|&f| mesh.f_label[f as usize] == label && mesh.f_role[f as usize] == role)
            .collect()
    }

    fn encode_knife_packet(
        scope: &[i32],
        opts: &KnifeOptions,
        label: i32,
        tag: i32,
        tolerance: f64,
    ) -> Vec<u8> {
        let mut buf = Vec::new();
        buf.extend_from_slice(&(scope.len() as u32).to_le_bytes());
        for &f in scope {
            buf.extend_from_slice(&f.to_le_bytes());
        }
        buf.extend_from_slice(&(opts.points.len() as u32).to_le_bytes());
        for &p in &opts.points {
            for c in p {
                buf.extend_from_slice(&c.to_le_bytes());
            }
        }
        match opts.direction {
            Some(d) => {
                buf.push(1);
                for c in d {
                    buf.extend_from_slice(&c.to_le_bytes());
                }
            }
            None => buf.push(0),
        }
        buf.push(u8::from(opts.closed));
        buf.push(u8::from(opts.through));
        match opts.snap {
            Some(s) => {
                buf.push(1);
                buf.extend_from_slice(&s.to_le_bytes());
            }
            None => buf.push(0),
        }
        buf.push(u8::from(opts.sharp));
        buf.push(u8::from(opts.seam));
        buf.extend_from_slice(&label.to_le_bytes());
        buf.extend_from_slice(&tag.to_le_bytes());
        buf.extend_from_slice(&tolerance.to_le_bytes());
        buf
    }

    #[test]
    fn knife_project_closed_visible_side_and_uvs() {
        let mut mesh = make_slab(4);
        let initial_faces = mesh.face_count();
        let label = mesh.name_index_label("hole");
        let tag = mesh.tag_index("aperture", true);
        let scope = mesh.faces();
        let opts = KnifeOptions {
            points: square(0.3, 1.0),
            direction: Some([0.0, 0.0, -1.0]),
            closed: true,
            through: false,
            snap: None,
            sharp: false,
            seam: false,
        };
        let bytes = encode_knife_packet(&scope, &opts, label, tag, 1e-6);
        let mut reader = BinReader::new(&bytes);
        let report = exec_knife_packet(&mut mesh, &mut reader).unwrap();
        assert_eq!(reader.remaining(), 0);
        assert!(mesh.face_count() > initial_faces);

        let inside = inside_faces(&mesh, "hole");
        assert!(!inside.is_empty());
        let mut area = 0.0;
        for &f in &inside {
            let c = face_centroid(&mesh, f);
            assert!((c[2] - 0.1).abs() < 1e-9);
            assert!(c[0].abs() < 0.3 && c[1].abs() < 0.3);
            assert!(mesh.has_tag(f, tag));
            let pts: Vec<Vec3> = mesh
                .face_vertices(f)
                .into_iter()
                .map(|v| mesh.position(v))
                .collect();
            for i in 1..pts.len() - 1 {
                let (a, b, d) = (pts[0], pts[i], pts[i + 1]);
                area += ((b[0] - a[0]) * (d[1] - a[1]) - (d[0] - a[0]) * (b[1] - a[1])).abs() * 0.5;
            }
        }
        assert!((area - 0.36).abs() < 1e-9);
        assert!(report
            .roles
            .iter()
            .any(|(k, v)| k == "inside" && *v as usize == inside.len()));

        // Every corner keeps UV0.
        for f in mesh.faces() {
            for h in mesh.face_halves(f) {
                assert!(mesh.corner(CornerChannelKind::Uv0, h).is_some());
            }
        }
    }

    #[test]
    fn knife_project_through_cuts_both_sides() {
        let mut mesh = make_slab(4);
        let label = mesh.name_index_label("hole");
        let scope = mesh.faces();
        let opts = KnifeOptions {
            points: square(0.3, 1.0),
            direction: Some([0.0, 0.0, -1.0]),
            closed: true,
            through: true,
            snap: None,
            sharp: false,
            seam: false,
        };
        knife(&mut mesh, &scope, &opts, label, -1, 1e-6).unwrap();
        let inside = inside_faces(&mesh, "hole");
        let has_pos = inside.iter().any(|&f| face_centroid(&mesh, f)[2] > 0.0);
        let has_neg = inside.iter().any(|&f| face_centroid(&mesh, f)[2] < 0.0);
        assert!(has_pos && has_neg);
    }

    #[test]
    fn knife_snap_and_trimmed_open_path() {
        let mut m1 = make_slab(4);
        let s1 = m1.faces();
        let opts = KnifeOptions {
            points: vec![[-0.6, 0.0004, 1.0], [0.6, 0.0004, 1.0]],
            direction: Some([0.0, 0.0, -1.0]),
            closed: false,
            through: false,
            snap: None,
            sharp: false,
            seam: false,
        };
        let r1 = knife(&mut m1, &s1, &opts, 0, -1, 1e-6).unwrap();
        assert!(r1.diagnostics.iter().any(|d| d
            .detail_json
            .as_deref()
            .unwrap_or("")
            .contains("\"crossings\":0")));

        let mut m2 = make_slab(4);
        let s2 = m2.faces();
        let opts_zero = KnifeOptions {
            snap: Some(0.0),
            ..opts
        };
        knife(&mut m2, &s2, &opts_zero, 0, -1, 1e-6).unwrap();
        assert!(m2.vertex_count() > m1.vertex_count());

        let mut m3 = make_slab(4);
        let s3 = m3.faces();
        let r3 = knife(
            &mut m3,
            &s3,
            &KnifeOptions {
                points: vec![[-0.1, 0.1, 1.0], [0.4, 0.1, 1.0]],
                direction: Some([0.0, 0.0, -1.0]),
                closed: false,
                through: false,
                snap: None,
                sharp: true,
                seam: false,
            },
            0,
            -1,
            1e-6,
        )
        .unwrap();
        assert!(r3.diagnostics.iter().any(|d| d.message.contains("trimmed")));
        assert!(m3
            .edges()
            .iter()
            .any(|&e| (m3.e_flags[e as usize] & EDGE_SHARP) != 0));
    }

    #[test]
    fn knife_surface_path_on_sphere_and_clockwise_warning() {
        let mut sphere = EditMesh::new();
        append_sphere(&mut sphere, 0.5, 24, 12, [0.0; 3], Attribution::default()).unwrap();
        let label = sphere.name_index_label("hole");
        let scope = sphere.faces();
        let r_ring = (0.25f64 - 0.04).sqrt();
        let ring: Vec<Vec3> = (0..16)
            .map(|i| {
                let a = (-2.0 * std::f64::consts::PI * (i as f64)) / 16.0;
                [r_ring * a.cos(), 0.2, r_ring * a.sin()]
            })
            .collect();
        let r = knife(
            &mut sphere,
            &scope,
            &KnifeOptions {
                points: ring,
                direction: None,
                closed: true,
                through: false,
                snap: None,
                sharp: false,
                seam: true,
            },
            label,
            -1,
            1e-6,
        )
        .unwrap();
        let inside = inside_faces(&sphere, "hole");
        assert!(!inside.is_empty());
        for &f in &inside {
            assert!(face_centroid(&sphere, f)[1] > 0.15);
        }
        assert!(sphere
            .edges()
            .iter()
            .any(|&e| (sphere.e_flags[e as usize] & EDGE_SEAM) != 0));
        assert!(r.diagnostics.iter().all(|d| d.severity != "warn"));

        // Clockwise surface loop warns.
        let mut slab = make_slab(4);
        let scope2 = slab.faces();
        let label2 = slab.name_index_label("hole");
        let r2 = knife(
            &mut slab,
            &scope2,
            &KnifeOptions {
                points: vec![
                    [-0.2, 0.1, 0.1],
                    [0.2, 0.1, 0.1],
                    [0.2, -0.1, 0.1],
                    [-0.2, -0.1, 0.1],
                ],
                direction: None,
                closed: true,
                through: false,
                snap: None,
                sharp: false,
                seam: false,
            },
            label2,
            -1,
            1e-6,
        )
        .unwrap();
        assert!(r2
            .diagnostics
            .iter()
            .any(|d| d.severity == "warn" && d.message.contains("reverse")));
    }

    #[test]
    fn knife_large_snap_retry_and_cylinder_cap() {
        for snap in [0.01, 0.03, 0.06, 0.1] {
            let mut m = make_slab(8);
            let label = m.name_index_label("hole");
            let scope = m.faces();
            let points: Vec<Vec3> = (0..12)
                .map(|i| {
                    let a = (2.0 * std::f64::consts::PI * (i as f64)) / 12.0;
                    [0.3 * a.cos(), 0.2 * a.sin(), 1.0]
                })
                .collect();
            let r = knife(
                &mut m,
                &scope,
                &KnifeOptions {
                    points,
                    direction: Some([0.0, 0.0, -1.0]),
                    closed: true,
                    through: false,
                    snap: Some(snap),
                    sharp: false,
                    seam: false,
                },
                label,
                -1,
                1e-5,
            );
            assert!(r.is_ok(), "snap {snap} failed: {:?}", r.err());
            assert!(!inside_faces(&m, "hole").is_empty());
        }

        let mut cyl = EditMesh::new();
        append_cylinder(
            &mut cyl,
            0.5,
            0.5,
            0.2,
            64,
            1,
            false,
            [0.0; 3],
            Attribution::default(),
        )
        .unwrap();
        let label = cyl.name_index_label("wedge");
        let scope = cyl.faces();
        knife(
            &mut cyl,
            &scope,
            &KnifeOptions {
                points: vec![[0.0, 0.5, 0.0], [0.8, 0.5, 0.3], [0.8, 0.5, -0.3]],
                direction: Some([0.0, -1.0, 0.0]),
                closed: true,
                through: false,
                snap: None,
                sharp: false,
                seam: false,
            },
            label,
            -1,
            1e-6,
        )
        .unwrap();
        assert!(!inside_faces(&cyl, "wedge").is_empty());
    }

    #[test]
    fn knife_rejects_invalid_inputs_and_miss() {
        let mut m = make_slab(4);
        let scope = m.faces();
        let bad_cases = [
            KnifeOptions {
                points: vec![[0.0, 0.0, 1.0]],
                direction: Some([0.0, 0.0, -1.0]),
                closed: false,
                through: false,
                snap: None,
                sharp: false,
                seam: false,
            },
            KnifeOptions {
                points: square(0.3, 1.0),
                direction: None,
                closed: false,
                through: true,
                snap: None,
                sharp: false,
                seam: false,
            },
            KnifeOptions {
                points: square(0.3, 1.0),
                direction: Some([0.0, 0.0, 0.0]),
                closed: false,
                through: false,
                snap: None,
                sharp: false,
                seam: false,
            },
            KnifeOptions {
                points: square(0.3, 1.0),
                direction: Some([0.0, 0.0, -1.0]),
                closed: false,
                through: false,
                snap: Some(-1.0),
                sharp: false,
                seam: false,
            },
            KnifeOptions {
                points: vec![[0.0, 0.0, 1.0], [0.0, 0.0, f64::NAN]],
                direction: Some([0.0, 0.0, -1.0]),
                closed: false,
                through: false,
                snap: None,
                sharp: false,
                seam: false,
            },
        ];
        for opts in bad_cases {
            let err = knife(&mut m, &scope, &opts, 0, -1, 1e-6).unwrap_err();
            assert_eq!(err.code, "model-invalid-argument");
        }
        let degen = knife(
            &mut m,
            &scope,
            &KnifeOptions {
                points: vec![[0.0, 0.0, 1.0], [0.0, 0.0, 2.0]],
                direction: Some([0.0, 0.0, -1.0]),
                closed: false,
                through: false,
                snap: None,
                sharp: false,
                seam: false,
            },
            0,
            -1,
            1e-6,
        )
        .unwrap_err();
        assert_eq!(degen.code, "model-degenerate");

        let miss = knife(
            &mut m,
            &scope,
            &KnifeOptions {
                points: square(0.3, 1.0)
                    .into_iter()
                    .map(|p| [p[0] + 5.0, p[1], p[2]])
                    .collect(),
                direction: Some([0.0, 0.0, -1.0]),
                closed: true,
                through: false,
                snap: None,
                sharp: false,
                seam: false,
            },
            0,
            -1,
            1e-6,
        )
        .unwrap_err();
        assert_eq!(miss.code, "model-op-no-effect");
    }

    #[test]
    fn knife_projected_sphere_face_counts() {
        let cases = [
            (false, [0.0, 0.0, -1.0], 2076usize),
            (false, [0.25, 0.15, -1.0], 2071usize),
            (true, [0.0, 0.0, -1.0], 2104usize),
            (true, [0.25, 0.15, -1.0], 2097usize),
        ];
        for (through, direction, expected_faces) in cases {
            let mut sphere = EditMesh::new();
            let tag = sphere.tag_index("hull", true);
            let mut profile = vec![[0.0, -0.5]];
            for k in 1..32 {
                let theta = (std::f64::consts::PI * (k as f64)) / 32.0;
                profile.push([
                    0.5 * crate::mesh::dmath::sin(theta),
                    -0.5 * crate::mesh::dmath::cos(theta),
                ]);
            }
            profile.push([0.0, 0.5]);
            crate::ops::primitives::revolve_surface_full(
                &mut sphere,
                &profile,
                64,
                360.0,
                0.0,
                false,
                "face",
                "face",
                "face",
                Attribution {
                    label: 0,
                    material: 0,
                    tag,
                },
                |x, y, z| [x, y, z],
            )
            .unwrap();
            let label = sphere.name_index_label("aperture");
            let scope = sphere.faces();
            let r = knife(
                &mut sphere,
                &scope,
                &KnifeOptions {
                    points: vec![
                        [-0.2, -0.12, 2.0],
                        [0.2, -0.12, 2.0],
                        [0.2, 0.12, 2.0],
                        [-0.2, 0.12, 2.0],
                    ],
                    direction: Some(direction),
                    closed: true,
                    through,
                    snap: None,
                    sharp: false,
                    seam: false,
                },
                label,
                -1,
                1e-5,
            );
            assert!(
                r.is_ok(),
                "through={through} dir={direction:?} err={:?}",
                r.err()
            );
            assert_eq!(sphere.face_count(), expected_faces);
        }
    }
}
