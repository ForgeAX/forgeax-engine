//! Exact inter-part interference, penetration depth, containment, flush coplanar overlap,
//! clearance distance, closest surface point/pair, connectivity groups, and designed-contact
//! validation matching `interference.ts`, `compute/clearance.ts`, and `validate.ts`.

use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet};

#[path = "interference_motion.rs"]
pub mod interference_motion;
pub use interference_motion::*;

use crate::dmath::{atan2, hypot3};
use crate::mesh::geom::{cross, dot, length, sub, Vec3};
use crate::mesh::rewrite::triangulate_loop;
use crate::mesh::{EditMesh, NONE};
use crate::ops::remesh_query::{segment_distance2, triangle_contact, Contact};

/// Row-major 3x4 rigid transform: `[r00, r01, r02, tx, r10, r11, r12, ty, r20, r21, r22, tz]`.
pub type Affine = [f64; 12];

/// Identity 3x4 rigid transform.
pub const IDENTITY: Affine = [1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0];

/// Penetration a designed `seat` contact accepts by default (meters).
pub const DESIGNED_CONTACT_TOLERANCE: f64 = 1e-3;

/// Penetration a `fit` contact accepts: rounding of flush faces (meters).
pub const FIT_TOLERANCE: f64 = 1e-9;

/// Default penetration accepted between any two parts (meters).
pub const DEFAULT_INTERFERENCE_TOLERANCE: f64 = 1e-4;

/// Closest distance (meters) at or below which a pair is touching.
pub const CONTACT_DISTANCE: f64 = 1e-9;

/// Distance resolution of the clearance check (meters).
pub const CLEARANCE_PRECISION: f64 = 1e-4;

const THROUGH_SATURATION: f64 = 0.45;
const FACE_LIMIT: usize = 16;
const DEPTH_SAMPLES: usize = 64;
const FLUSH_PLANES: usize = 8;
const FLUSH_PER_PLANE: usize = 32;
const FLUSH_LIFTS: usize = 80;
const FLUSH_EPSILON: f64 = 1e-9;
const FLUSH_AREA: f64 = 1e-12;
pub(crate) const NEAREST_LIMIT: f64 = 0.05;
const IN_PLANE: f64 = 1e-12;

pub(crate) type Plane = [f64; 4];

// ---- Rigid Affine helpers (matching affine.ts) --------------------------------------------

#[inline]
pub fn affine_translation(t: Vec3) -> Affine {
    [1.0, 0.0, 0.0, t[0], 0.0, 1.0, 0.0, t[1], 0.0, 0.0, 1.0, t[2]]
}

#[inline]
pub fn affine_multiply(a: &Affine, b: &Affine) -> Affine {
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

#[inline]
pub fn affine_invert_rigid(m: &Affine) -> Affine {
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
pub fn affine_apply_point(m: &Affine, p: Vec3) -> Vec3 {
    [
        m[0] * p[0] + m[1] * p[1] + m[2] * p[2] + m[3],
        m[4] * p[0] + m[5] * p[1] + m[6] * p[2] + m[7],
        m[8] * p[0] + m[9] * p[1] + m[10] * p[2] + m[11],
    ]
}

#[inline]
pub(crate) fn relative_transform(tf_a: &Affine, tf_b: &Affine) -> Affine {
    if tf_a == tf_b {
        IDENTITY
    } else {
        affine_multiply(&affine_invert_rigid(tf_a), tf_b)
    }
}

// ---- Tight unpadded median triangle BVH (matching mesh-query.ts:buildMedianTriangleBvh) ---

#[derive(Debug, Clone)]
pub(crate) struct MedianBvh {
    /// Per node: `[min_x, min_y, min_z, max_x, max_y, max_z]`.
    pub(crate) bounds: Vec<f64>,
    /// Per node: right child (inner; left child is `node + 1`) or first triangle slot (leaf).
    pub(crate) start: Vec<usize>,
    /// Per node: `0` for inner nodes, else the leaf's triangle count.
    pub(crate) count: Vec<usize>,
    /// Triangle ids in leaf order.
    pub(crate) order: Vec<usize>,
}

impl MedianBvh {
    fn build(packed_tris: &[f64]) -> Self {
        const LEAF_SIZE: usize = 4;
        let size = packed_tris.len() / 9;
        let order: Vec<usize> = (0..size).collect();
        let mut centers = vec![0.0; 3 * size];
        for t in 0..size {
            let o = t * 9;
            for k in 0..3 {
                centers[3 * t + k] =
                    (packed_tris[o + k] + packed_tris[o + 3 + k] + packed_tris[o + 6 + k]) / 3.0;
            }
        }
        let mut bvh = Self {
            bounds: Vec::new(),
            start: Vec::new(),
            count: Vec::new(),
            order,
        };
        if size > 0 {
            bvh.build_node(packed_tris, &centers, 0, size, LEAF_SIZE);
        }
        bvh
    }

    fn build_node(
        &mut self,
        packed_tris: &[f64],
        centers: &[f64],
        lo: usize,
        hi: usize,
        leaf_size: usize,
    ) -> usize {
        let node = self.start.len();
        let offset = 6 * node;
        self.start.push(lo);
        self.count.push(hi - lo);
        self.bounds.extend_from_slice(&[
            f64::INFINITY,
            f64::INFINITY,
            f64::INFINITY,
            f64::NEG_INFINITY,
            f64::NEG_INFINITY,
            f64::NEG_INFINITY,
        ]);
        let mut c_lo = [f64::INFINITY; 3];
        let mut c_hi = [f64::NEG_INFINITY; 3];
        for i in lo..hi {
            let t = self.order[i];
            let o = t * 9;
            for k in 0..3 {
                let x = packed_tris[o + k];
                let y = packed_tris[o + 3 + k];
                let z = packed_tris[o + 6 + k];
                self.bounds[offset + k] = self.bounds[offset + k].min(x).min(y).min(z);
                self.bounds[offset + 3 + k] = self.bounds[offset + 3 + k].max(x).max(y).max(z);
                let c = centers[t * 3 + k];
                if c < c_lo[k] {
                    c_lo[k] = c;
                }
                if c > c_hi[k] {
                    c_hi[k] = c;
                }
            }
        }
        if hi - lo > leaf_size {
            let dx = c_hi[0] - c_lo[0];
            let dy = c_hi[1] - c_lo[1];
            let dz = c_hi[2] - c_lo[2];
            let axis = if dx >= dy && dx >= dz {
                0
            } else if dy >= dz {
                1
            } else {
                2
            };
            self.order[lo..hi].sort_by(|&a, &b| {
                centers[3 * a + axis]
                    .total_cmp(&centers[3 * b + axis])
                    .then_with(|| a.cmp(&b))
            });
            let middle = (lo + hi) / 2;
            self.count[node] = 0;
            self.build_node(packed_tris, centers, lo, middle, leaf_size);
            let right = self.build_node(packed_tris, centers, middle, hi, leaf_size);
            self.start[node] = right;
        }
        node
    }

    #[inline]
    pub(crate) fn is_empty(&self) -> bool {
        self.order.is_empty()
    }

    #[inline]
    fn root_bounds(&self) -> Option<[Vec3; 2]> {
        if self.order.is_empty() {
            None
        } else {
            Some([
                [self.bounds[0], self.bounds[1], self.bounds[2]],
                [self.bounds[3], self.bounds[4], self.bounds[5]],
            ])
        }
    }

    #[inline]
    fn node_distance2(&self, node: usize, p: Vec3) -> f64 {
        let o = 6 * node;
        let mut sum = 0.0;
        for k in 0..3 {
            let lo = self.bounds[o + k];
            let hi = self.bounds[o + 3 + k];
            let v = p[k];
            let delta = if v < lo {
                lo - v
            } else if v > hi {
                v - hi
            } else {
                0.0
            };
            sum += delta * delta;
        }
        sum
    }

    #[inline]
    fn overlaps(&self, node: usize, lo: Vec3, hi: Vec3) -> bool {
        let o = 6 * node;
        self.bounds[o] <= hi[0]
            && self.bounds[o + 3] >= lo[0]
            && self.bounds[o + 1] <= hi[1]
            && self.bounds[o + 4] >= lo[1]
            && self.bounds[o + 2] <= hi[2]
            && self.bounds[o + 5] >= lo[2]
    }

    /// Transform node's AABB by rigid affine `m` (exact addition order matching `interference.ts:nodeBox`).
    #[inline]
    pub(crate) fn node_box(&self, node: usize, m: &Affine) -> [Vec3; 2] {
        let o = 6 * node;
        let b = &self.bounds;
        let mut lo = [0.0; 3];
        let mut hi = [0.0; 3];
        for axis in 0..3 {
            let r = axis * 4;
            let x0 = m[r] * b[o];
            let x1 = m[r] * b[o + 3];
            let y0 = m[r + 1] * b[o + 1];
            let y1 = m[r + 1] * b[o + 4];
            let z0 = m[r + 2] * b[o + 2];
            let z1 = m[r + 2] * b[o + 5];
            let t = m[r + 3];
            lo[axis] = x0.min(x1) + y0.min(y1) + z0.min(z1) + t;
            hi[axis] = x0.max(x1) + y0.max(y1) + z0.max(z1) + t;
            if !lo[axis].is_finite() || !hi[axis].is_finite() {
                for corner in 0..8usize {
                    let value = (if (corner & 1) != 0 { x1 } else { x0 })
                        + (if (corner & 2) != 0 { y1 } else { y0 })
                        + (if (corner & 4) != 0 { z1 } else { z0 })
                        + t;
                    lo[axis] = lo[axis].min(value);
                    hi[axis] = hi[axis].max(value);
                }
            }
        }
        [lo, hi]
    }

    fn query_aabb(&self, lo: Vec3, hi: Vec3, mut visit: impl FnMut(usize)) {
        if self.order.is_empty() {
            return;
        }
        let mut stack = Vec::with_capacity(64);
        stack.push(0usize);
        while let Some(node) = stack.pop() {
            if !self.overlaps(node, lo, hi) {
                continue;
            }
            let count = self.count[node];
            if count > 0 {
                let s = self.start[node];
                for i in s..(s + count) {
                    visit(self.order[i]);
                }
            } else {
                stack.push(node + 1);
                stack.push(self.start[node]);
            }
        }
    }

    fn nearest_distance2(&self, p: Vec3, mut dist2: impl FnMut(usize) -> f64) -> f64 {
        if self.order.is_empty() {
            return f64::INFINITY;
        }
        let mut stack = Vec::with_capacity(64);
        stack.push(0usize);
        let mut best = f64::INFINITY;
        while let Some(node) = stack.pop() {
            if self.node_distance2(node, p) >= best {
                continue;
            }
            let count = self.count[node];
            let start = self.start[node];
            if count > 0 {
                for i in start..(start + count) {
                    let d = dist2(self.order[i]);
                    if d < best {
                        best = d;
                    }
                }
            } else if self.node_distance2(start, p) < self.node_distance2(node + 1, p) {
                stack.push(node + 1);
                stack.push(start);
            } else {
                stack.push(start);
                stack.push(node + 1);
            }
        }
        best
    }
}

// ---- Anchored point-to-triangle distance & segment-segment distance -----------------------

#[inline]
fn anchored_coord(a: f64, b: f64, c: f64, u: f64, v: f64, w: f64) -> f64 {
    if w == 1.0 {
        c
    } else if u == 0.0 {
        b + w * (c - b)
    } else {
        a + v * (b - a) + w * (c - a)
    }
}

#[inline]
fn settle_anchored(
    p: Vec3,
    a: Vec3,
    b: Vec3,
    c: Vec3,
    u: f64,
    v: f64,
    w: f64,
) -> (f64, Vec3) {
    let q = [
        anchored_coord(a[0], b[0], c[0], u, v, w),
        anchored_coord(a[1], b[1], c[1], u, v, w),
        anchored_coord(a[2], b[2], c[2], u, v, w),
    ];
    let dx = p[0] - q[0];
    let dy = p[1] - q[1];
    let dz = p[2] - q[2];
    (dx * dx + dy * dy + dz * dz, q)
}

/// Anchored squared distance from `p` to triangle `(a, b, c)` matching
/// `mesh-query.ts:triangleDistance2(..., anchored = true)`.
fn point_triangle_distance2_anchored(p: Vec3, a: Vec3, b: Vec3, c: Vec3) -> (f64, Vec3) {
    let ab = sub(b, a);
    let ac = sub(c, a);
    let ap = sub(p, a);
    let d1 = dot(ab, ap);
    let d2 = dot(ac, ap);
    if d1 <= 0.0 && d2 <= 0.0 {
        return settle_anchored(p, a, b, c, 1.0, 0.0, 0.0);
    }
    let bp = sub(p, b);
    let d3 = dot(ab, bp);
    let d4 = dot(ac, bp);
    if d3 >= 0.0 && d4 <= d3 {
        return settle_anchored(p, a, b, c, 0.0, 1.0, 0.0);
    }
    let vc = d1 * d4 - d3 * d2;
    if vc <= 0.0 && d1 >= 0.0 && d3 <= 0.0 && d1 != d3 {
        let v = d1 / (d1 - d3);
        return settle_anchored(p, a, b, c, 1.0 - v, v, 0.0);
    }
    let cp = sub(p, c);
    let d5 = dot(ab, cp);
    let d6 = dot(ac, cp);
    if d6 >= 0.0 && d5 <= d6 {
        return settle_anchored(p, a, b, c, 0.0, 0.0, 1.0);
    }
    let vb = d5 * d2 - d1 * d6;
    if vb <= 0.0 && d2 >= 0.0 && d6 <= 0.0 && d2 != d6 {
        let w = d2 / (d2 - d6);
        return settle_anchored(p, a, b, c, 1.0 - w, 0.0, w);
    }
    let va = d3 * d6 - d5 * d4;
    if va <= 0.0 && d4 - d3 >= 0.0 && d5 - d6 >= 0.0 && (d4 != d3 || d5 != d6) {
        let w = (d4 - d3) / ((d4 - d3) + (d5 - d6));
        return settle_anchored(p, a, b, c, 0.0, 1.0 - w, w);
    }
    let denom = 1.0 / (va + vb + vc);
    let v = vb * denom;
    let w = vc * denom;
    if v.is_finite() && w.is_finite() {
        return settle_anchored(p, a, b, c, 1.0 - v - w, v, w);
    }
    // Zero-area triangle: closest of its edges.
    let mut scratch = [0.0; 6];
    let mut best = f64::INFINITY;
    let mut best_q = a;
    for (e, f) in [(a, b), (b, c), (c, a)] {
        let d = segment_distance2(p, e, f, &mut scratch);
        if d < best {
            best = d;
            best_q = [scratch[0], scratch[1], scratch[2]];
        }
    }
    (best, best_q)
}

/// Squared distance between segments `pq` and `rs` (clamped to both), matching
/// `compute/clearance.ts:segmentSeparation2`.
pub fn segment_separation2(p: Vec3, q: Vec3, r: Vec3, s: Vec3) -> f64 {
    let d1 = sub(q, p);
    let d2 = sub(s, r);
    let w = sub(p, r);
    let a = dot(d1, d1);
    let e = dot(d2, d2);
    let f = dot(d2, w);
    let (mut t1, mut t2) = (0.0, 0.0);
    if a <= 0.0 && e <= 0.0 {
        // Both degenerate.
    } else if a <= 0.0 {
        t2 = (f / e).clamp(0.0, 1.0);
    } else {
        let c = dot(d1, w);
        if e <= 0.0 {
            t1 = (-c / a).clamp(0.0, 1.0);
        } else {
            let b = dot(d1, d2);
            let denom = a * e - b * b;
            t1 = if denom > 0.0 {
                ((b * f - c * e) / denom).clamp(0.0, 1.0)
            } else {
                0.0
            };
            t2 = (b * t1 + f) / e;
            if t2 < 0.0 {
                t2 = 0.0;
                t1 = (-c / a).clamp(0.0, 1.0);
            } else if t2 > 1.0 {
                t2 = 1.0;
                t1 = ((b - c) / a).clamp(0.0, 1.0);
            }
        }
    }
    let x = w[0] + d1[0] * t1 - d2[0] * t2;
    let y = w[1] + d1[1] * t1 - d2[1] * t2;
    let z = w[2] + d1[2] * t1 - d2[2] * t2;
    x * x + y * y + z * z
}

/// Minimum squared edge-to-edge separation between two triangles, matching
/// `compute/clearance.ts:closestTriangleEdges2`.
pub fn closest_triangle_edges2(t1: &[Vec3; 3], t2: &[Vec3; 3]) -> f64 {
    let mut best = f64::INFINITY;
    for i in 0..3 {
        let a = t1[i];
        let b = t1[(i + 1) % 3];
        for j in 0..3 {
            best = best.min(segment_separation2(a, b, t2[j], t2[(j + 1) % 3]));
        }
    }
    best
}

/// Distance between two triangles (`0.0` when touching or crossing unless `disjoint` is true),
/// matching `interference.ts:triangleDistance`.
pub fn triangle_distance_disjoint(t1: &[Vec3; 3], t2: &[Vec3; 3], disjoint: bool) -> f64 {
    if !disjoint && triangle_contact(t1, t2) != Contact::None {
        return 0.0;
    }
    let [a, b, c] = *t1;
    let [d, e, f] = *t2;
    let best2 = closest_triangle_edges2(t1, t2)
        .min(point_triangle_distance2_anchored(a, d, e, f).0)
        .min(point_triangle_distance2_anchored(b, d, e, f).0)
        .min(point_triangle_distance2_anchored(c, d, e, f).0)
        .min(point_triangle_distance2_anchored(d, a, b, c).0)
        .min(point_triangle_distance2_anchored(e, a, b, c).0)
        .min(point_triangle_distance2_anchored(f, a, b, c).0);
    best2.max(0.0).sqrt()
}

// ---- PartGeometry & PartSet ---------------------------------------------------------------

/// Input soup for constructing a `PartGeometry` inside `PartSet::from_soups`.
#[derive(Debug, Clone)]
pub struct PartSoupInput {
    pub name: String,
    pub closed: bool,
    /// Packed vertex positions (`3 * vertex_count`).
    pub pos: Vec<f64>,
    /// Triangle corner indices into `pos` (`3 * tri_count`).
    pub tris: Vec<u32>,
    /// Optional owning face id per triangle (defaults to `0..tri_count` when empty).
    pub tri_face: Vec<i32>,
}

/// One bound part in its rest (model) space, prepared for exact interference and clearance tests.
#[derive(Debug, Clone)]
pub struct PartGeometry {
    pub name: String,
    pub faces: Vec<i32>,
    pub closed: bool,
    /// Packed triangles: 9 f64s per triangle (`ax, ay, az, bx, by, bz, cx, cy, cz`).
    pub tris: Vec<f64>,
    /// Owning face id per triangle (`tris.len() / 9`).
    pub tri_face: Vec<i32>,
    /// Unique vertex positions in rest space (`3 * unique_vertex_count`).
    pub points: Vec<f64>,
    /// Tight unpadded AABB in rest space (`None` if empty).
    pub bounds: Option<[Vec3; 2]>,
    /// Outward volume sign (`+1.0` for positive volume, `-1.0` for inverted).
    pub outward_sign: f64,
    pub(crate) bvh: MedianBvh,
    /// Lazy per-BVH-node wall thickness cache (NaN until measured, matching `interference.ts:walls`).
    pub(crate) wall_under: RefCell<Vec<f64>>,
}

fn compute_outward(packed_tris: &[f64]) -> f64 {
    let mut volume = 0.0;
    let n = packed_tris.len() / 9;
    for t in 0..n {
        let o = t * 9;
        let (ax, ay, az) = (packed_tris[o], packed_tris[o + 1], packed_tris[o + 2]);
        let (bx, by, bz) = (packed_tris[o + 3], packed_tris[o + 4], packed_tris[o + 5]);
        let (cx, cy, cz) = (packed_tris[o + 6], packed_tris[o + 7], packed_tris[o + 8]);
        volume +=
            ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx);
    }
    if volume < 0.0 { -1.0 } else { 1.0 }
}

/// Resolve the faces of a named part in `mesh`: faces carrying tag `name`, else faces whose
/// label equals `name` (matching `validate.ts:partFaces`).
pub fn part_faces(mesh: &EditMesh, faces: &[i32], name: &str) -> Vec<i32> {
    let tag = mesh.find_tag_index(name);
    if tag >= 0 {
        return faces
            .iter()
            .copied()
            .filter(|&f| mesh.is_face_alive(f) && mesh.has_tag(f, tag))
            .collect();
    }
    let label = mesh
        .label_names
        .iter()
        .position(|l| l == name)
        .map(|i| i as i32)
        .unwrap_or(-1);
    if label > 0 {
        return faces
            .iter()
            .copied()
            .filter(|&f| mesh.is_face_alive(f) && mesh.f_label[f as usize] == label)
            .collect();
    }
    Vec::new()
}

/// Whether `faces` forms a closed shell (every half-edge's twin belongs to `faces`).
pub fn is_face_set_closed(mesh: &EditMesh, faces: &[i32]) -> bool {
    if faces.is_empty() {
        return false;
    }
    let set: BTreeSet<i32> = faces.iter().copied().collect();
    set.iter().all(|&f| {
        mesh.is_face_alive(f)
            && mesh
                .face_halves(f)
                .into_iter()
                .all(|h| {
                    let twin_f = mesh.h_face[(h ^ 1) as usize];
                    twin_f != NONE && set.contains(&twin_f)
                })
    })
}

impl PartGeometry {
    /// Triangulate a part's faces from `mesh` in rest space and build its tight BVH,
    /// matching `interference.ts:partGeometry`.
    pub fn from_mesh_faces(
        mesh: &EditMesh,
        name: impl Into<String>,
        faces: &[i32],
        closed: bool,
    ) -> Self {
        let mut tris = Vec::new();
        let mut tri_face = Vec::new();
        let mut vertices = BTreeSet::new();

        for &f in faces {
            if !mesh.is_face_alive(f) {
                continue;
            }
            let verts = mesh.face_vertices(f);
            for &v in &verts {
                vertices.insert(v);
            }
            let pts: Vec<Vec3> = verts.iter().map(|&v| mesh.position(v)).collect();
            let Some(indices) = triangulate_loop(&pts) else {
                continue;
            };
            for chunk in indices.chunks_exact(3) {
                for &k in chunk {
                    tris.extend_from_slice(&pts[k]);
                }
                tri_face.push(f);
            }
        }

        let mut points = Vec::with_capacity(vertices.len() * 3);
        for v in vertices {
            points.extend_from_slice(&mesh.position(v));
        }

        let bvh = MedianBvh::build(&tris);
        let bounds = bvh.root_bounds();
        let outward_sign = compute_outward(&tris);

        Self {
            name: name.into(),
            faces: faces.to_vec(),
            closed,
            tris,
            tri_face,
            points,
            bounds,
            outward_sign,
            bvh,
            wall_under: RefCell::new(Vec::new()),
        }
    }

    /// Construct a `PartGeometry` from an indexed triangle soup `(pos, tris)`.
    pub fn from_soup(
        name: impl Into<String>,
        pos: &[f64],
        tris: &[u32],
        tri_face: Option<&[i32]>,
        closed: bool,
    ) -> Self {
        let tri_count = tris.len() / 3;
        let mut packed = Vec::with_capacity(tri_count * 9);
        let mut used = BTreeSet::new();
        for t in 0..tri_count {
            for k in 0..3 {
                let v = tris[t * 3 + k] as usize;
                used.insert(v);
                let o = v * 3;
                packed.extend_from_slice(&[pos[o], pos[o + 1], pos[o + 2]]);
            }
        }
        let mut points = Vec::with_capacity(used.len() * 3);
        for v in used {
            let o = v * 3;
            points.extend_from_slice(&[pos[o], pos[o + 1], pos[o + 2]]);
        }
        let tf: Vec<i32> = match tri_face {
            Some(f) if f.len() == tri_count => f.to_vec(),
            _ => (0..tri_count as i32).collect(),
        };
        let faces: Vec<i32> = tf
            .iter()
            .copied()
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect();
        let bvh = MedianBvh::build(&packed);
        let bounds = bvh.root_bounds();
        let outward_sign = compute_outward(&packed);

        Self {
            name: name.into(),
            faces,
            closed,
            tris: packed,
            tri_face: tf,
            points,
            bounds,
            outward_sign,
            bvh,
            wall_under: RefCell::new(Vec::new()),
        }
    }

    /// Construct a `PartGeometry` from already-packed 9-f64 triangles and unique vertex positions.
    pub fn from_packed_tris(
        name: impl Into<String>,
        tris: Vec<f64>,
        tri_face: Vec<i32>,
        points: Vec<f64>,
        closed: bool,
    ) -> Self {
        let faces: Vec<i32> = tri_face
            .iter()
            .copied()
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect();
        let bvh = MedianBvh::build(&tris);
        let bounds = bvh.root_bounds();
        let outward_sign = compute_outward(&tris);
        Self {
            name: name.into(),
            faces,
            closed,
            tris,
            tri_face,
            points,
            bounds,
            outward_sign,
            bvh,
            wall_under: RefCell::new(Vec::new()),
        }
    }

    #[inline]
    pub fn tri_count(&self) -> usize {
        self.tris.len() / 9
    }

    #[inline]
    pub fn is_empty(&self) -> bool {
        self.bvh.is_empty()
    }

    #[inline]
    pub fn triangle(&self, t: usize) -> [Vec3; 3] {
        let o = t * 9;
        [
            [self.tris[o], self.tris[o + 1], self.tris[o + 2]],
            [self.tris[o + 3], self.tris[o + 4], self.tris[o + 5]],
            [self.tris[o + 6], self.tris[o + 7], self.tris[o + 8]],
        ]
    }

    #[inline]
    pub fn root_box(&self, tf: &Affine) -> Option<[Vec3; 2]> {
        if self.bvh.is_empty() {
            None
        } else {
            Some(self.bvh.node_box(0, tf))
        }
    }
}

/// Collection of named, indexed `PartGeometry` entries suitable for arena storage across
/// repeated posed interference and clearance queries.
#[derive(Debug, Clone)]
pub struct PartSet {
    pub parts: Vec<PartGeometry>,
}

impl PartSet {
    pub fn new(parts: Vec<PartGeometry>) -> Self {
        Self { parts }
    }

    /// Build a `PartSet` from a single `EditMesh` by resolving each tag or label in `part_tags`.
    pub fn from_edit_mesh(mesh: &EditMesh, part_tags: &[String]) -> Self {
        let all_faces = mesh.faces();
        let parts = part_tags
            .iter()
            .map(|name| {
                let pf = part_faces(mesh, &all_faces, name);
                let closed = is_face_set_closed(mesh, &pf);
                PartGeometry::from_mesh_faces(mesh, name.as_str(), &pf, closed)
            })
            .collect();
        Self { parts }
    }

    /// Build a `PartSet` from pre-extracted triangle soups (e.g. multi-session `Rig` parts).
    pub fn from_soups(inputs: &[PartSoupInput]) -> Self {
        let parts = inputs
            .iter()
            .map(|inp| {
                let tf = if inp.tri_face.is_empty() {
                    None
                } else {
                    Some(inp.tri_face.as_slice())
                };
                PartGeometry::from_soup(inp.name.as_str(), &inp.pos, &inp.tris, tf, inp.closed)
            })
            .collect();
        Self { parts }
    }

    #[inline]
    pub fn len(&self) -> usize {
        self.parts.len()
    }

    #[inline]
    pub fn is_empty(&self) -> bool {
        self.parts.is_empty()
    }

    #[inline]
    pub fn get(&self, index: usize) -> Option<&PartGeometry> {
        self.parts.get(index)
    }

    pub fn find_by_name(&self, name: &str) -> Option<usize> {
        self.parts.iter().position(|p| p.name == name)
    }
}

// ---- Core geometric queries on PartGeometry -----------------------------------------------

/// Van Oosterom-Strackee solid angle winding number of `p` against `part`'s triangles,
/// matching `geom.ts:windingNumber` (with `IN_PLANE = 1e-12` guard).
fn winding_number_part(part: &PartGeometry, p: Vec3) -> f64 {
    let [px, py, pz] = p;
    let mut total = 0.0;
    let tris = &part.tris;
    let count = tris.len() / 9;
    for t in 0..count {
        let o = t * 9;
        let ax = tris[o] - px;
        let ay = tris[o + 1] - py;
        let az = tris[o + 2] - pz;
        let bx = tris[o + 3] - px;
        let by = tris[o + 4] - py;
        let bz = tris[o + 5] - pz;
        let cx = tris[o + 6] - px;
        let cy = tris[o + 7] - py;
        let cz = tris[o + 8] - pz;
        let la = hypot3(ax, ay, az);
        let lb = hypot3(bx, by, bz);
        let lc = hypot3(cx, cy, cz);
        let num = ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx);
        if !(num.abs() <= IN_PLANE * la * lb * lc) {
            let den = la * lb * lc
                + (ax * bx + ay * by + az * bz) * lc
                + (ax * cx + ay * cy + az * cz) * lb
                + (bx * cx + by * cy + bz * cz) * la;
            total += 2.0 * atan2(num, den);
        }
    }
    total / (4.0 * std::f64::consts::PI)
}

#[inline]
fn part_tri_distance2(part: &PartGeometry, t: usize, p: Vec3) -> (f64, Vec3) {
    let o = t * 9;
    let a = [part.tris[o], part.tris[o + 1], part.tris[o + 2]];
    let b = [part.tris[o + 3], part.tris[o + 4], part.tris[o + 5]];
    let c = [part.tris[o + 6], part.tris[o + 7], part.tris[o + 8]];
    point_triangle_distance2_anchored(p, a, b, c)
}

/// Distance from `p` to the nearest triangle of `part` in rest space,
/// matching `interference.ts:nearest`.
pub fn nearest_point_distance(part: &PartGeometry, p: Vec3) -> f64 {
    part.bvh
        .nearest_distance2(p, |t| part_tri_distance2(part, t, p).0)
        .sqrt()
}

#[inline]
fn tri_bounds(tri: &[Vec3; 3]) -> [Vec3; 2] {
    [
        [
            tri[0][0].min(tri[1][0]).min(tri[2][0]),
            tri[0][1].min(tri[1][1]).min(tri[2][1]),
            tri[0][2].min(tri[1][2]).min(tri[2][2]),
        ],
        [
            tri[0][0].max(tri[1][0]).max(tri[2][0]),
            tri[0][1].max(tri[1][1]).max(tri[2][1]),
            tri[0][2].max(tri[1][2]).max(tri[2][2]),
        ],
    ]
}

#[inline]
pub(crate) fn pad_box(b: [Vec3; 2], pad: f64) -> [Vec3; 2] {
    [
        [b[0][0] - pad, b[0][1] - pad, b[0][2] - pad],
        [b[1][0] + pad, b[1][1] + pad, b[1][2] + pad],
    ]
}

#[inline]
pub(crate) fn boxes_overlap(a: [Vec3; 2], b: [Vec3; 2], pad: f64) -> bool {
    for k in 0..3 {
        if !(a[0][k] - pad <= b[1][k] && b[0][k] <= a[1][k] + pad) {
            return false;
        }
    }
    true
}

#[inline]
fn box_separation(lo: Vec3, hi: Vec3, other: [Vec3; 2]) -> f64 {
    let mut s = 0.0;
    for k in 0..3 {
        let d = 0.0f64.max(lo[k] - other[1][k]).max(other[0][k] - hi[k]);
        s += d * d;
    }
    s.sqrt()
}

#[inline]
fn bounds_gap(t: &[Vec3; 3], lo: Vec3, hi: Vec3) -> f64 {
    let mut s = 0.0;
    for k in 0..3 {
        let min = t[0][k].min(t[1][k]).min(t[2][k]);
        let max = t[0][k].max(t[1][k]).max(t[2][k]);
        let d = 0.0f64.max(min - hi[k]).max(lo[k] - max);
        s += d * d;
    }
    s.sqrt()
}

/// Triangles of `part` (mapped by `m`) whose BVH leaves come within `pad` of `box_a`,
/// sorted ascending by triangle id.
fn triangles_near(part: &PartGeometry, m: &Affine, box_a: [Vec3; 2], pad: f64) -> Vec<usize> {
    let mut out = Vec::new();
    if part.bvh.is_empty() {
        return out;
    }
    let mut stack = Vec::with_capacity(64);
    stack.push(0usize);
    while let Some(node) = stack.pop() {
        let [lo, hi] = part.bvh.node_box(node, m);
        if box_separation(lo, hi, box_a) > pad {
            continue;
        }
        let count = part.bvh.count[node];
        if count == 0 {
            stack.push(part.bvh.start[node]);
            stack.push(node + 1);
            continue;
        }
        let first = part.bvh.start[node];
        for i in first..(first + count) {
            out.push(part.bvh.order[i]);
        }
    }
    out.sort_unstable();
    out
}

pub(crate) fn plane_of(t: &[Vec3; 3]) -> Option<Plane> {
    let u = sub(t[1], t[0]);
    let v = sub(t[2], t[0]);
    let n = cross(u, v);
    let l = length(n);
    if l == 0.0 {
        return None;
    }
    let nx = n[0] / l;
    let ny = n[1] / l;
    let nz = n[2] / l;
    Some([nx, ny, nz, nx * t[0][0] + ny * t[0][1] + nz * t[0][2]])
}

fn two_sided(t: &[Vec3; 3], plane: &[Vec3; 3]) -> f64 {
    let u = sub(plane[1], plane[0]);
    let v = sub(plane[2], plane[0]);
    let n = cross(u, v);
    let l = length(n);
    if l == 0.0 {
        return 0.0;
    }
    let mut above = 0.0f64;
    let mut below = 0.0f64;
    for &p in t {
        let d = dot(n, sub(p, plane[0])) / l;
        if d > above {
            above = d;
        }
        if -d > below {
            below = -d;
        }
    }
    above.min(below)
}

fn clip_behind(polygon: &[Vec3], plane: Plane, sign: f64) -> Vec<Vec3> {
    let mut out = Vec::with_capacity(polygon.len() + 1);
    let side = |p: Vec3| sign * (plane[0] * p[0] + plane[1] * p[1] + plane[2] * p[2] - plane[3]);
    let n = polygon.len();
    for i in 0..n {
        let a = polygon[i];
        let b = polygon[(i + 1) % n];
        let da = side(a);
        let db = side(b);
        if da <= 0.0 {
            out.push(a);
        }
        if (da < 0.0 && db > 0.0) || (da > 0.0 && db < 0.0) {
            let t = da / (da - db);
            out.push([
                a[0] + (b[0] - a[0]) * t,
                a[1] + (b[1] - a[1]) * t,
                a[2] + (b[2] - a[2]) * t,
            ]);
        }
    }
    out
}

fn coplanar_overlap(ta: &[Vec3; 3], tb: &[Vec3; 3], plane: Plane) -> Vec<Vec3> {
    let n = [plane[0], plane[1], plane[2]];
    let mut polygon = tb.to_vec();
    for k in 0..3 {
        if polygon.is_empty() {
            break;
        }
        let p = ta[k];
        let q = ta[(k + 1) % 3];
        let e = sub(q, p);
        let m = cross(n, e);
        let l = length(m);
        if l == 0.0 {
            return Vec::new();
        }
        let u = [m[0] / l, m[1] / l, m[2] / l];
        polygon = clip_behind(&polygon, [-u[0], -u[1], -u[2], -dot(u, p)], 1.0);
    }
    polygon
}

fn flush_plane(ta: &[Vec3; 3], tb: &[Vec3; 3], eps: f64) -> Option<Plane> {
    let pa = plane_of(ta)?;
    let pb = plane_of(tb)?;
    if pa[0] * pb[0] + pa[1] * pb[1] + pa[2] * pb[2] <= 0.5 {
        return None;
    }
    let flat = |plane: Plane, t: &[Vec3; 3]| {
        t.iter()
            .all(|v| (plane[0] * v[0] + plane[1] * v[1] + plane[2] * v[2] - plane[3]).abs() <= eps)
    };
    if flat(pa, tb) && flat(pb, ta) {
        Some(pa)
    } else {
        None
    }
}

fn polygon_area(polygon: &[Vec3]) -> f64 {
    if polygon.len() < 3 {
        return 0.0;
    }
    let o = polygon[0];
    let (mut x, mut y, mut z) = (0.0, 0.0, 0.0);
    for i in 1..(polygon.len() - 1) {
        let u = sub(polygon[i], o);
        let v = sub(polygon[i + 1], o);
        x += u[1] * v[2] - u[2] * v[1];
        y += u[2] * v[0] - u[0] * v[2];
        z += u[0] * v[1] - u[1] * v[0];
    }
    hypot3(x, y, z) * 0.5
}

fn polygon_centroid(polygon: &[Vec3]) -> Vec3 {
    let n = polygon.len() as f64;
    let mut sum = [0.0; 3];
    for &p in polygon {
        sum[0] += p[0];
        sum[1] += p[1];
        sum[2] += p[2];
    }
    [sum[0] / n, sum[1] / n, sum[2] / n]
}

fn inside_polygon(polygon: &[Vec3], n: Vec3, point: Vec3) -> bool {
    let mut sign = 0i32;
    let len = polygon.len();
    for i in 0..len {
        let a = polygon[i];
        let b = polygon[(i + 1) % len];
        let e = sub(b, a);
        let w = sub(point, a);
        let side = dot(n, cross(e, w));
        if side.abs() <= FLUSH_EPSILON {
            continue;
        }
        if sign == 0 {
            sign = if side > 0.0 { 1 } else { -1 };
        } else if (sign as f64) * side < 0.0 {
            return false;
        }
    }
    true
}

struct FlushPair {
    polygon: Vec<Vec3>,
    area: f64,
}

struct Flush {
    plane: Plane,
    pairs: Vec<FlushPair>,
    moment: [f64; 4],
}

fn admit_flush(entry: &mut Flush, pair: FlushPair) {
    let c = polygon_centroid(&pair.polygon);
    entry.moment[0] += c[0] * pair.area;
    entry.moment[1] += c[1] * pair.area;
    entry.moment[2] += c[2] * pair.area;
    entry.moment[3] += pair.area;
    if entry.pairs.len() < FLUSH_PER_PLANE {
        entry.pairs.push(pair);
        return;
    }
    let mut smallest = 0usize;
    for i in 1..entry.pairs.len() {
        if entry.pairs[i].area < entry.pairs[smallest].area {
            smallest = i;
        }
    }
    if pair.area > entry.pairs[smallest].area {
        entry.pairs[smallest] = pair;
    }
}

fn coplanar_depth(
    c: Vec3,
    plane: Plane,
    a: &PartGeometry,
    b: &PartGeometry,
    to_b: &Affine,
    inward: f64,
    span: f64,
) -> f64 {
    let probe = |lift: f64| -> f64 {
        let p = [
            c[0] - plane[0] * lift * inward,
            c[1] - plane[1] * lift * inward,
            c[2] - plane[2] * lift * inward,
        ];
        let pb = affine_apply_point(to_b, p);
        let d = nearest_point_distance(a, p).min(nearest_point_distance(b, pb));
        if d <= FLUSH_EPSILON {
            return 0.0;
        }
        if winding_number_part(a, p) > 0.5 && winding_number_part(b, pb) > 0.5 {
            d
        } else {
            0.0
        }
    };
    let mut best = 0.0;
    let mut lift = span;
    for _ in 0..FLUSH_LIFTS {
        lift /= std::f64::consts::SQRT_2;
        if lift <= best {
            break;
        }
        let d = probe(lift);
        if d < best {
            break;
        }
        best = d;
    }
    best
}

fn contained_depth(inner: &PartGeometry, outer: &PartGeometry, to_outer: &Affine) -> Option<f64> {
    let s = &inner.points;
    if s.is_empty() || !outer.closed {
        return None;
    }
    let box_in = inner.root_box(to_outer)?;
    let bounds = outer.bounds?;
    for k in 0..3 {
        if box_in[0][k] < bounds[0][k] || box_in[1][k] > bounds[1][k] {
            return None;
        }
    }
    let first = affine_apply_point(to_outer, [s[0], s[1], s[2]]);
    if winding_number_part(outer, first) <= 0.5 {
        return None;
    }
    let mut depth = 0.0f64;
    let num_pts = s.len() / 3;
    let stride = 3 * num_pts.div_ceil(DEPTH_SAMPLES).max(1);
    let mut i = 0;
    while i < s.len() {
        let p = affine_apply_point(to_outer, [s[i], s[i + 1], s[i + 2]]);
        depth = depth.max(nearest_point_distance(outer, p));
        i += stride;
    }
    if inner.closed {
        let middle = [
            (box_in[0][0] + box_in[1][0]) * 0.5,
            (box_in[0][1] + box_in[1][1]) * 0.5,
            (box_in[0][2] + box_in[1][2]) * 0.5,
        ];
        let inv = affine_invert_rigid(to_outer);
        let home = affine_apply_point(&inv, middle);
        if winding_number_part(outer, middle) > 0.5 && winding_number_part(inner, home) > 0.5 {
            depth = depth.max(
                nearest_point_distance(outer, middle).min(nearest_point_distance(inner, home)),
            );
        }
    }
    Some(depth)
}

fn vertex_depth(inner: &PartGeometry, outer: &PartGeometry, to_outer: &Affine) -> f64 {
    let Some(bounds) = outer.bounds else {
        return 0.0;
    };
    if !outer.closed {
        return 0.0;
    }
    let s = &inner.points;
    let mut depth = 0.0;
    let mut i = 0;
    while i < s.len() {
        let p = affine_apply_point(to_outer, [s[i], s[i + 1], s[i + 2]]);
        i += 3;
        if p[0] < bounds[0][0]
            || p[0] > bounds[1][0]
            || p[1] < bounds[0][1]
            || p[1] > bounds[1][1]
            || p[2] < bounds[0][2]
            || p[2] > bounds[1][2]
        {
            continue;
        }
        let d = nearest_point_distance(outer, p);
        if d <= depth || d <= 1e-9 {
            continue;
        }
        if winding_number_part(outer, p) > 0.5 {
            depth = d;
        }
    }
    depth
}

struct CrossingEntry {
    tri: [Vec3; 3],
    others: Vec<[Vec3; 3]>,
}

fn swapped_crossings(
    crossings: &BTreeMap<usize, CrossingEntry>,
    m: &Affine,
) -> BTreeMap<usize, CrossingEntry> {
    let mut out = BTreeMap::new();
    for (&k, v) in crossings {
        let tri = [
            affine_apply_point(m, v.tri[0]),
            affine_apply_point(m, v.tri[1]),
            affine_apply_point(m, v.tri[2]),
        ];
        let others = v
            .others
            .iter()
            .map(|o| {
                [
                    affine_apply_point(m, o[0]),
                    affine_apply_point(m, o[1]),
                    affine_apply_point(m, o[2]),
                ]
            })
            .collect();
        out.insert(k, CrossingEntry { tri, others });
    }
    out
}

fn surface_depth(
    crossings: &BTreeMap<usize, CrossingEntry>,
    other: &PartGeometry,
    sign: f64,
) -> f64 {
    let mut depth = 0.0f64;
    for entry in crossings.values() {
        let mut polygon = entry.tri.to_vec();
        for o in &entry.others {
            let Some(plane) = plane_of(o) else {
                continue;
            };
            polygon = clip_behind(&polygon, plane, sign);
            if polygon.is_empty() {
                break;
            }
        }
        if polygon.is_empty() {
            continue;
        }
        let c = polygon_centroid(&polygon);
        for &p in std::iter::once(&c).chain(polygon.iter()) {
            let d = nearest_point_distance(other, p);
            if d <= depth {
                continue;
            }
            if winding_number_part(other, p) > 0.5 {
                depth = d;
            }
        }
    }
    depth
}

fn segment_hit(p: Vec3, q: Vec3, t: &[Vec3; 3]) -> Option<f64> {
    let [a, b, c] = *t;
    let d = sub(q, p);
    let e1 = sub(b, a);
    let e2 = sub(c, a);
    let h = cross(d, e2);
    let det = dot(e1, h);
    if det.abs() < 1e-300 {
        return None;
    }
    let s = sub(p, a);
    let u = dot(s, h) / det;
    if u <= 0.0 || u >= 1.0 {
        return None;
    }
    let k = cross(s, e1);
    let v = dot(d, k) / det;
    if v <= 0.0 || u + v >= 1.0 {
        return None;
    }
    let w = dot(e2, k) / det;
    if w > 0.0 && w < 1.0 {
        Some(w)
    } else {
        None
    }
}

fn passed_thickness(crossings: &BTreeMap<usize, CrossingEntry>, sign: f64) -> f64 {
    let mut thinnest = f64::INFINITY;
    for entry in crossings.values() {
        for i in 0..3 {
            let p = entry.tri[i];
            let q = entry.tri[(i + 1) % 3];
            let dir = sub(q, p);
            let mut hits: Vec<(f64, Vec3, f64)> = Vec::new();
            for o in &entry.others {
                let Some(t) = segment_hit(p, q, o) else {
                    continue;
                };
                let Some(plane) = plane_of(o) else {
                    continue;
                };
                let n = [sign * plane[0], sign * plane[1], sign * plane[2]];
                hits.push((t, n, dot(n, dir)));
            }
            for &(et, en, edot) in &hits {
                if edot >= 0.0 {
                    continue;
                }
                for &(lt, ln, ldot) in &hits {
                    if ldot <= 0.0 || lt <= et {
                        continue;
                    }
                    if dot(en, ln) < -0.5 {
                        thinnest = thinnest.min((lt - et) * length(dir));
                    }
                }
            }
        }
    }
    thinnest
}

fn suggested_move(
    first: [Vec3; 2],
    second: [Vec3; 2],
    depth: f64,
    limit: f64,
    mut clears: impl FnMut(Vec3) -> bool,
) -> Option<Vec3> {
    struct Candidate {
        axis: usize,
        sign: f64,
        length: f64,
        overlap: f64,
        toward: bool,
    }
    let distance = depth + limit;
    let mut candidates = Vec::with_capacity(12);
    for k in 0..3 {
        let overlap = first[1][k].min(second[1][k]) - first[0][k].max(second[0][k]);
        let toward = if second[0][k] + second[1][k] >= first[0][k] + first[1][k] {
            1.0
        } else {
            -1.0
        };
        for sign in [toward, -toward] {
            let separation = if sign > 0.0 {
                first[1][k] - second[0][k]
            } else {
                second[1][k] - first[0][k]
            };
            let is_toward = sign == toward;
            if is_toward && distance < separation {
                candidates.push(Candidate {
                    axis: k,
                    sign,
                    length: distance,
                    overlap,
                    toward: is_toward,
                });
            }
            candidates.push(Candidate {
                axis: k,
                sign,
                length: separation + limit,
                overlap,
                toward: is_toward,
            });
        }
    }
    candidates.sort_by(|x, y| {
        x.length
            .total_cmp(&y.length)
            .then_with(|| (y.toward as u8).cmp(&(x.toward as u8)))
            .then_with(|| x.overlap.total_cmp(&y.overlap))
            .then_with(|| x.axis.cmp(&y.axis))
    });
    for c in candidates {
        let mut mv = [0.0; 3];
        mv[c.axis] = c.sign * c.length;
        if clears(mv) {
            return Some(mv);
        }
    }
    None
}

// ---- Public interference types & entrypoints ----------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum InterferenceStatus {
    Confirmed = 0,
    Candidate = 1,
    Designed = 2,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InterferenceReason {
    Penetration,
    Contained,
    Contact,
    Through,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InterferenceBasis {
    Depth,
    Reach,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ContactKind {
    Seat,
    Fit,
}

#[derive(Debug, Clone)]
pub struct DesignedContact {
    pub parts: [String; 2],
    pub kind: ContactKind,
    /// Seats: accepted penetration in meters (`None` => `DESIGNED_CONTACT_TOLERANCE`).
    pub tolerance: Option<f64>,
    /// Fits: declared `[min, max]` surface distance band in meters.
    pub gap: Option<[f64; 2]>,
}

impl DesignedContact {
    #[inline]
    pub fn accepted_tolerance(&self) -> f64 {
        match self.kind {
            ContactKind::Fit => FIT_TOLERANCE,
            ContactKind::Seat => self.tolerance.unwrap_or(DESIGNED_CONTACT_TOLERANCE),
        }
    }
}

#[derive(Debug, Clone)]
pub struct FitCheck {
    pub parts: [String; 2],
    pub gap: [f64; 2],
    pub min: f64,
    pub max: f64,
    pub pass: bool,
}

#[derive(Debug, Clone)]
pub struct PairInterferenceOptions {
    /// Penetration accepted between any two parts in meters (default `1e-4`).
    pub tolerance: f64,
    /// If the pair is a declared designed contact, its accepted penetration tolerance.
    pub designed_tolerance: Option<f64>,
    /// Whether to compute `suggested_move` (default `true`).
    pub suggest: bool,
    /// Optional precomputed relative transform mapping `b`'s rest frame into `a`'s rest frame.
    pub relative: Option<Affine>,
}

impl Default for PairInterferenceOptions {
    fn default() -> Self {
        Self {
            tolerance: DEFAULT_INTERFERENCE_TOLERANCE,
            designed_tolerance: None,
            suggest: true,
            relative: None,
        }
    }
}

#[derive(Debug, Clone)]
pub struct PairInterferenceResult {
    pub parts: [String; 2],
    pub status: InterferenceStatus,
    pub reason: InterferenceReason,
    pub basis: InterferenceBasis,
    pub depth: f64,
    pub reach: f64,
    pub triangles: usize,
    pub faces: [Vec<i32>; 2],
    pub at: Vec3,
    pub suggested_move: Option<Vec3>,
}

#[derive(Debug, Clone)]
pub struct PoseOptions {
    pub tolerance: f64,
    pub suggest: bool,
    pub check_fits: bool,
}

impl Default for PoseOptions {
    fn default() -> Self {
        Self {
            tolerance: DEFAULT_INTERFERENCE_TOLERANCE,
            suggest: true,
            check_fits: true,
        }
    }
}

#[derive(Debug, Clone)]
pub struct PoseReport {
    pub pass: bool,
    pub confirmed: usize,
    pub candidates: usize,
    pub designed: usize,
    pub tested: usize,
    pub pairs: Vec<PairInterferenceResult>,
    pub fits: Vec<FitCheck>,
}

#[derive(Debug, Clone, Copy)]
pub struct PartDistanceResult {
    pub distance: f64,
}

#[derive(Debug, Clone, Copy)]
pub struct ClosestPointResult {
    pub point: Vec3,
    pub normal: Vec3,
    pub distance: f64,
}

#[derive(Debug, Clone, Copy)]
pub struct ClosestPairResult {
    pub on_a: Vec3,
    pub on_b: Vec3,
    pub distance: f64,
}

#[derive(Debug, Clone, Copy)]
pub struct NearestPartLink {
    pub part: usize,
    pub distance: f64,
}

#[derive(Debug, Clone)]
pub struct PartGroupsResult {
    pub group: Vec<usize>,
    pub nearest: BTreeMap<usize, NearestPartLink>,
    pub touching: Vec<[usize; 2]>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ContactValidationStatus {
    Within,
    Apart,
    Exceeded,
    Mismatch,
    UnknownPart,
}

#[derive(Debug, Clone)]
pub struct ContactValidationEntry {
    pub parts: [String; 2],
    pub status: ContactValidationStatus,
    pub depth: f64,
    pub tolerance: f64,
    pub distance: Option<f64>,
    pub gap: Option<[f64; 2]>,
    pub excused_faces: Option<[Vec<i32>; 2]>,
}

#[derive(Debug, Clone)]
pub struct ContactValidationReport {
    pub exceeded: bool,
    pub entries: Vec<ContactValidationEntry>,
}

#[inline]
fn js_round_i64(x: f64) -> i64 {
    (x + 0.5).floor() as i64
}

#[inline]
fn flush_plane_key(plane: Plane) -> [i64; 4] {
    [
        js_round_i64(plane[0] * 1e6),
        js_round_i64(plane[1] * 1e6),
        js_round_i64(plane[2] * 1e6),
        js_round_i64(plane[3] * 1e6),
    ]
}

#[inline]
pub(crate) fn canonical_pair_key(a: &str, b: &str) -> (String, String) {
    if a < b {
        (a.to_string(), b.to_string())
    } else {
        (b.to_string(), a.to_string())
    }
}

/// Exact interference of parts `a` and `b` at rigid poses `tf_a` and `tf_b`,
/// matching `interference.ts:pairInterference`.
///
/// Returns `None` when the parts neither touch nor overlap nor contain each other.
pub fn pair_interference(
    a: &PartGeometry,
    tf_a: &Affine,
    b: &PartGeometry,
    tf_b: &Affine,
    options: &PairInterferenceOptions,
) -> Option<PairInterferenceResult> {
    let rel = options
        .relative
        .unwrap_or_else(|| relative_transform(tf_a, tf_b));
    let box_a = a.bounds?;
    let box_b = b.root_box(&rel)?;
    if !boxes_overlap(box_a, box_b, 0.0) {
        return None;
    }

    let mut triangles = 0usize;
    let mut crossing = false;
    let mut local = 0.0f64;
    let mut at: Option<Vec3> = None;
    let mut faces_a = BTreeSet::new();
    let mut faces_b = BTreeSet::new();
    let mut cross_a: BTreeMap<usize, CrossingEntry> = BTreeMap::new();
    let mut cross_b: BTreeMap<usize, CrossingEntry> = BTreeMap::new();
    let mut flush: Vec<([i64; 4], Flush)> = Vec::new();

    let scale = 1.0f64
        .max(box_a[0][0].abs())
        .max(box_a[0][1].abs())
        .max(box_a[0][2].abs())
        .max(box_a[1][0].abs())
        .max(box_a[1][1].abs())
        .max(box_a[1][2].abs());
    let flush_eps = FLUSH_EPSILON * scale;
    let flush_area = FLUSH_AREA * scale * scale;

    for t in triangles_near(b, &rel, box_a, 0.0) {
        let tb_raw = b.triangle(t);
        let tb = [
            affine_apply_point(&rel, tb_raw[0]),
            affine_apply_point(&rel, tb_raw[1]),
            affine_apply_point(&rel, tb_raw[2]),
        ];
        let [lo, hi] = tri_bounds(&tb);
        if !boxes_overlap(box_a, [lo, hi], 0.0) {
            continue;
        }
        a.bvh.query_aabb(lo, hi, |s| {
            let ta = a.triangle(s);
            let contact = triangle_contact(&ta, &tb);
            let shared = flush_plane(&ta, &tb, flush_eps);
            if let Some(plane) = shared {
                if contact == Contact::Cross || contact == Contact::None {
                    let polygon = coplanar_overlap(&ta, &tb, plane);
                    let area = if polygon.len() < 3 {
                        0.0
                    } else {
                        polygon_area(&polygon)
                    };
                    if area > flush_area {
                        let key = flush_plane_key(plane);
                        if let Some((_, entry)) = flush.iter_mut().find(|(k, _)| *k == key) {
                            admit_flush(entry, FlushPair { polygon, area });
                        } else if flush.len() < FLUSH_PLANES {
                            let mut entry = Flush {
                                plane,
                                pairs: Vec::new(),
                                moment: [0.0; 4],
                            };
                            admit_flush(&mut entry, FlushPair { polygon, area });
                            flush.push((key, entry));
                        }
                    }
                }
            }
            if contact == Contact::None {
                return;
            }
            triangles += 1;
            if at.is_none() {
                let c = [
                    (tb[0][0] + tb[1][0] + tb[2][0]) / 3.0,
                    (tb[0][1] + tb[1][1] + tb[2][1]) / 3.0,
                    (tb[0][2] + tb[1][2] + tb[2][2]) / 3.0,
                ];
                at = Some(affine_apply_point(tf_a, c));
            }
            if faces_a.len() < FACE_LIMIT {
                faces_a.insert(a.tri_face[s]);
            }
            if faces_b.len() < FACE_LIMIT {
                faces_b.insert(b.tri_face[t]);
            }
            if contact != Contact::Cross || shared.is_some() {
                return;
            }
            let d = two_sided(&ta, &tb).min(two_sided(&tb, &ta));
            if d == 0.0 {
                return;
            }
            crossing = true;
            if d > local {
                local = d;
            }
            cross_a
                .entry(s)
                .or_insert_with(|| CrossingEntry {
                    tri: ta,
                    others: Vec::new(),
                })
                .others
                .push(tb);
            cross_b
                .entry(t)
                .or_insert_with(|| CrossingEntry {
                    tri: tb,
                    others: Vec::new(),
                })
                .others
                .push(ta);
        });
    }

    let mut reason = if crossing {
        InterferenceReason::Penetration
    } else {
        InterferenceReason::Contact
    };
    let mut depth = 0.0f64;
    let inv_rel = affine_invert_rigid(&rel);

    if triangles > 0 && a.closed && b.closed {
        depth = vertex_depth(b, a, &rel).max(vertex_depth(a, b, &inv_rel));
        if depth > 0.0 {
            reason = InterferenceReason::Penetration;
        }
    }

    let mut flush_thickness = f64::INFINITY;
    if !flush.is_empty() && a.closed && b.closed {
        let inward = a.outward_sign;
        let span = hypot3(
            box_a[1][0] - box_a[0][0],
            box_a[1][1] - box_a[0][1],
            box_a[1][2] - box_a[0][2],
        );
        let mut flush_depth = 0.0f64;
        let mut sunk: Vec<(usize, Vec3)> = Vec::new();
        for (idx, (_, entry)) in flush.iter().enumerate() {
            let [mx, my, mz, area] = entry.moment;
            let whole = [mx / area, my / area, mz / area];
            for c in std::iter::once(whole).chain(entry.pairs.iter().map(|p| polygon_centroid(&p.polygon))) {
                let d = coplanar_depth(c, entry.plane, a, b, &inv_rel, inward, span);
                if d > 0.0 {
                    sunk.push((idx, c));
                }
                if d > flush_depth {
                    flush_depth = d;
                }
            }
        }
        if flush_depth > 0.0 {
            depth = depth.max(flush_depth);
            reason = InterferenceReason::Penetration;
            for &(idx, c) in &sunk {
                let p = flush[idx].1.plane;
                for (_, other) in &flush {
                    let q = other.plane;
                    if p[0] * q[0] + p[1] * q[1] + p[2] * q[2] >= -0.99 {
                        continue;
                    }
                    let lift = q[0] * c[0] + q[1] * c[1] + q[2] * c[2] - q[3];
                    let on_q = [c[0] - q[0] * lift, c[1] - q[1] * lift, c[2] - q[2] * lift];
                    if other
                        .pairs
                        .iter()
                        .any(|o| inside_polygon(&o.polygon, [q[0], q[1], q[2]], on_q))
                    {
                        flush_thickness = flush_thickness.min((p[3] + q[3]).abs());
                    }
                }
            }
        }
    }

    if crossing {
        if a.closed && b.closed {
            let into_b = swapped_crossings(&cross_a, &inv_rel);
            depth = depth
                .max(surface_depth(&cross_b, a, a.outward_sign))
                .max(surface_depth(&into_b, b, b.outward_sign));
        } else {
            depth = local;
        }
    }

    if triangles == 0 {
        let in_a = contained_depth(b, a, &rel);
        let in_b = if in_a.is_none() {
            contained_depth(a, b, &inv_rel)
        } else {
            None
        };
        let contained = in_a.or(in_b)?;
        reason = InterferenceReason::Contained;
        depth = depth.max(contained);
        let (inner_pts, inner_tf) = if in_a.is_some() {
            (&b.points, tf_b)
        } else {
            (&a.points, tf_a)
        };
        at = Some(affine_apply_point(
            inner_tf,
            [inner_pts[0], inner_pts[1], inner_pts[2]],
        ));
    }

    let limit = options.designed_tolerance.unwrap_or(options.tolerance);
    let reach = if triangles == 0 { 0.0 } else { local };

    let mut through = false;
    if depth <= limit && a.closed && b.closed && (crossing || flush_thickness.is_finite()) {
        let thickness = if crossing {
            flush_thickness
                .min(passed_thickness(&cross_b, a.outward_sign))
                .min(passed_thickness(&swapped_crossings(&cross_a, &inv_rel), b.outward_sign))
        } else {
            flush_thickness
        };
        through = thickness.is_finite() && depth >= THROUGH_SATURATION * thickness;
    }
    if through {
        reason = InterferenceReason::Through;
    }

    let status = if through || depth > limit {
        InterferenceStatus::Confirmed
    } else if options.designed_tolerance.is_some() {
        InterferenceStatus::Designed
    } else {
        InterferenceStatus::Candidate
    };

    let ordered = a.name < b.name;
    let fa: Vec<i32> = faces_a.into_iter().collect();
    let fb: Vec<i32> = faces_b.into_iter().collect();

    let mv = if options.suggest && depth > 0.0 && options.designed_tolerance.is_none() {
        if let (Some(posed_a), Some(posed_b)) = (a.root_box(tf_a), b.root_box(tf_b)) {
            let (first, second) = if ordered {
                (posed_a, posed_b)
            } else {
                (posed_b, posed_a)
            };
            let inv_a = affine_invert_rigid(tf_a);
            suggested_move(first, second, depth, limit, |v| {
                let t = if ordered { v } else { [-v[0], -v[1], -v[2]] };
                let mut moved_a = *tf_a;
                let mut moved_b = *tf_b;
                let sign = if ordered {
                    moved_b[3] += t[0];
                    moved_b[7] += t[1];
                    moved_b[11] += t[2];
                    1.0
                } else {
                    moved_a[3] += t[0];
                    moved_a[7] += t[1];
                    moved_a[11] += t[2];
                    -1.0
                };
                let local_t = [
                    inv_a[0] * t[0] + inv_a[1] * t[1] + inv_a[2] * t[2],
                    inv_a[4] * t[0] + inv_a[5] * t[1] + inv_a[6] * t[2],
                    inv_a[8] * t[0] + inv_a[9] * t[1] + inv_a[10] * t[2],
                ];
                let mut shifted_rel = rel;
                shifted_rel[3] += sign * local_t[0];
                shifted_rel[7] += sign * local_t[1];
                shifted_rel[11] += sign * local_t[2];
                let retest_opts = PairInterferenceOptions {
                    tolerance: options.tolerance,
                    designed_tolerance: options.designed_tolerance,
                    suggest: false,
                    relative: Some(shifted_rel),
                };
                match pair_interference(a, &moved_a, b, &moved_b, &retest_opts) {
                    None => true,
                    Some(after) => after.status != InterferenceStatus::Confirmed,
                }
            })
        } else {
            None
        }
    } else {
        None
    };

    Some(PairInterferenceResult {
        parts: if ordered {
            [a.name.clone(), b.name.clone()]
        } else {
            [b.name.clone(), a.name.clone()]
        },
        status,
        reason,
        basis: if a.closed && b.closed {
            InterferenceBasis::Depth
        } else {
            InterferenceBasis::Reach
        },
        depth,
        reach,
        triangles,
        faces: if ordered { [fa, fb] } else { [fb, fa] },
        at: at.unwrap_or([0.0; 3]),
        suggested_move: mv,
    })
}

/// Test every part pair of `set` at one pose (`transforms`), matching `interference.ts:testPose`.
pub fn test_pose(
    set: &PartSet,
    transforms: &[Affine],
    contacts: &[DesignedContact],
    options: &PoseOptions,
) -> PoseReport {
    let n = set.parts.len().min(transforms.len());
    let mut contact_map: BTreeMap<(String, String), f64> = BTreeMap::new();
    for c in contacts {
        let key = canonical_pair_key(&c.parts[0], &c.parts[1]);
        contact_map.insert(key, c.accepted_tolerance());
    }

    let boxes: Vec<Option<[Vec3; 2]>> = (0..n)
        .map(|i| set.parts[i].root_box(&transforms[i]).map(|b| pad_box(b, 1e-6)))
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
            let key = canonical_pair_key(&set.parts[a].name, &set.parts[b].name);
            let opts = PairInterferenceOptions {
                tolerance: options.tolerance,
                designed_tolerance: contact_map.get(&key).copied(),
                suggest: options.suggest,
                relative: None,
            };
            if let Some(hit) =
                pair_interference(&set.parts[a], &transforms[a], &set.parts[b], &transforms[b], &opts)
            {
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
            let (Some(ia), Some(ib)) = (set.find_by_name(&c.parts[0]), set.find_by_name(&c.parts[1]))
            else {
                continue;
            };
            if ia >= n || ib >= n {
                continue;
            }
            let d = part_distance(
                &set.parts[ia],
                &transforms[ia],
                &set.parts[ib],
                &transforms[ib],
                gap[1] + 0.01,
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

/// Smallest surface distance between parts `a` and `b` up to `limit`, with optional early stop
/// `enough`, `disjoint` hint, and precomputed `relative` transform, matching
/// `interference.ts:partDistance`.
///
/// Returns `None` when the parts are farther apart than `limit` (or either part is empty).
pub fn part_distance_opts(
    a: &PartGeometry,
    tf_a: &Affine,
    b: &PartGeometry,
    tf_b: &Affine,
    limit: f64,
    enough: f64,
    disjoint: bool,
    relative: Option<Affine>,
) -> Option<PartDistanceResult> {
    let rel = relative.unwrap_or_else(|| relative_transform(tf_a, tf_b));
    let unpadded = a.bounds?;
    let box_b = b.root_box(&rel)?;
    if !boxes_overlap(unpadded, box_b, limit) {
        return None;
    }

    let mut best = f64::INFINITY;
    let mut stack = Vec::with_capacity(64);
    stack.push(0usize);
    while let Some(node) = stack.pop() {
        if best <= enough {
            break;
        }
        let reach = best.min(limit);
        let [nlo, nhi] = b.bvh.node_box(node, &rel);
        if box_separation(nlo, nhi, unpadded) > reach {
            continue;
        }
        let count = b.bvh.count[node];
        if count == 0 {
            stack.push(b.bvh.start[node]);
            stack.push(node + 1);
            continue;
        }
        let first = b.bvh.start[node];
        for i in first..(first + count) {
            if best <= enough {
                break;
            }
            let tb_raw = b.triangle(b.bvh.order[i]);
            let tb = [
                affine_apply_point(&rel, tb_raw[0]),
                affine_apply_point(&rel, tb_raw[1]),
                affine_apply_point(&rel, tb_raw[2]),
            ];
            let [lo, hi] = tri_bounds(&tb);
            let r = best.min(limit);
            a.bvh.query_aabb(
                [lo[0] - r, lo[1] - r, lo[2] - r],
                [hi[0] + r, hi[1] + r, hi[2] + r],
                |t| {
                    if best <= enough {
                        return;
                    }
                    let ta = a.triangle(t);
                    if bounds_gap(&ta, lo, hi) >= best {
                        return;
                    }
                    let d = triangle_distance_disjoint(&ta, &tb, disjoint);
                    if d < best {
                        best = d;
                    }
                },
            );
        }
    }

    if best <= enough {
        return Some(PartDistanceResult { distance: best });
    }
    if !disjoint {
        if contained_depth(b, a, &rel).is_some() {
            return Some(PartDistanceResult { distance: 0.0 });
        }
        if contained_depth(a, b, &affine_invert_rigid(&rel)).is_some() {
            return Some(PartDistanceResult { distance: 0.0 });
        }
    }
    if best <= limit {
        Some(PartDistanceResult { distance: best })
    } else {
        None
    }
}

/// Smallest surface distance between parts `a` and `b` searched up to `limit` (`None` beyond it).
pub fn part_distance(
    a: &PartGeometry,
    tf_a: &Affine,
    b: &PartGeometry,
    tf_b: &Affine,
    limit: f64,
) -> Option<PartDistanceResult> {
    part_distance_opts(a, tf_a, b, tf_b, limit, 0.0, false, None)
}

/// Closest surface point on `part` (rest space) to `p`, with its triangle's unit normal,
/// matching `interference.ts:closestPoint`.
pub fn closest_point(part: &PartGeometry, p: Vec3) -> Option<ClosestPointResult> {
    let tree = &part.bvh;
    if tree.is_empty() {
        return None;
    }
    let mut best_slot: Option<usize> = None;
    let mut distance = f64::INFINITY;
    let mut point = [0.0; 3];
    let mut stack = Vec::with_capacity(64);
    stack.push(0usize);

    while let Some(node) = stack.pop() {
        if tree.node_distance2(node, p).sqrt() > distance {
            continue;
        }
        let count = tree.count[node];
        let start = tree.start[node];
        if count == 0 {
            if tree.node_distance2(start, p) < tree.node_distance2(node + 1, p) {
                stack.push(node + 1);
                stack.push(start);
            } else {
                stack.push(start);
                stack.push(node + 1);
            }
            continue;
        }
        for slot in start..(start + count) {
            let (d2, foot) = part_tri_distance2(part, tree.order[slot], p);
            let d = d2.sqrt();
            if best_slot.is_none_or(|bs| d < distance || (d == distance && slot < bs)) {
                best_slot = Some(slot);
                distance = d;
                point = foot;
            }
        }
    }

    let slot = best_slot?;
    let i = 9 * tree.order[slot];
    let v = &part.tris;
    let ux = v[i + 3] - v[i];
    let uy = v[i + 4] - v[i + 1];
    let uz = v[i + 5] - v[i + 2];
    let vx = v[i + 6] - v[i];
    let vy = v[i + 7] - v[i + 1];
    let vz = v[i + 8] - v[i + 2];
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    let len = hypot3(nx, ny, nz);
    let denom = if len != 0.0 { len } else { 1.0 };
    Some(ClosestPointResult {
        point,
        normal: [nx / denom, ny / denom, nz / denom],
        distance,
    })
}

/// Approximately closest pair of surface points of two parts in one frame
/// (each vertex of either part against the other's surface), matching `interference.ts:closestPair`.
pub fn closest_pair(a: &PartGeometry, b: &PartGeometry) -> Option<ClosestPairResult> {
    let mut best: Option<ClosestPairResult> = None;
    for (from, to, swap) in [(a, b, false), (b, a, true)] {
        let pts = &from.points;
        let mut i = 0;
        while i < pts.len() {
            let p = [pts[i], pts[i + 1], pts[i + 2]];
            i += 3;
            let Some(q) = closest_point(to, p) else {
                continue;
            };
            if best.is_some_and(|b_cur| q.distance >= b_cur.distance) {
                continue;
            }
            best = Some(if swap {
                ClosestPairResult {
                    on_a: q.point,
                    on_b: p,
                    distance: q.distance,
                }
            } else {
                ClosestPairResult {
                    on_a: p,
                    on_b: q.point,
                    distance: q.distance,
                }
            });
        }
    }
    best
}

pub(crate) struct UnionFind {
    parent: Vec<usize>,
}

impl UnionFind {
    pub(crate) fn new(n: usize) -> Self {
        Self {
            parent: (0..n).collect(),
        }
    }

    pub(crate) fn find(&mut self, mut x: usize) -> usize {
        while self.parent[x] != x {
            self.parent[x] = self.parent[self.parent[x]];
            x = self.parent[x];
        }
        x
    }

    pub(crate) fn union(&mut self, a: usize, b: usize) {
        let ra = self.find(a);
        let rb = self.find(b);
        if ra < rb {
            self.parent[rb] = ra;
        } else if rb < ra {
            self.parent[ra] = rb;
        }
    }
}

/// Groups of parts linked by touching within `gap`, matching `interference.ts:partGroups`.
pub fn part_groups<S, C>(
    set: &PartSet,
    transforms: &[Affine],
    same: S,
    crossing: C,
    seeds: &[usize],
    gap: f64,
) -> PartGroupsResult
where
    S: Fn(usize, usize) -> bool,
    C: Fn(usize, usize) -> bool,
{
    let n = set.parts.len().min(transforms.len());
    let boxes: Vec<Option<[Vec3; 2]>> = (0..n)
        .map(|i| set.parts[i].root_box(&transforms[i]))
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
            let cross_pair = crossing(a, b);
            if (!cross_pair && !same(a, b))
                || (!cross_pair && uf.find(a) == uf.find(b))
                || !near(a, b, gap)
            {
                continue;
            }
            if part_distance_opts(
                &set.parts[a],
                &transforms[a],
                &set.parts[b],
                &transforms[b],
                gap,
                gap,
                false,
                None,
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
            if group[o] == group[f] || !(same(f, o) || crossing(f, o)) || !near(f, o, NEAREST_LIMIT)
            {
                continue;
            }
            let limit = best.map_or(NEAREST_LIMIT, |b| b.distance);
            if let Some(res) = part_distance(
                &set.parts[f],
                &transforms[f],
                &set.parts[o],
                &transforms[o],
                limit,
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

/// Validate declared assembly contacts on a single `EditMesh`, matching
/// `validate.ts:designedFits`.
pub fn validate_contacts(
    mesh: &EditMesh,
    contacts: &[DesignedContact],
    tolerance: f64,
) -> ContactValidationReport {
    let all_faces = mesh.faces();
    let mut entries = Vec::with_capacity(contacts.len());
    let mut exceeded = false;

    for contact in contacts {
        let name_a = &contact.parts[0];
        let name_b = &contact.parts[1];
        let limit = contact.accepted_tolerance();
        let fa = part_faces(mesh, &all_faces, name_a);
        let fb = part_faces(mesh, &all_faces, name_b);
        if fa.is_empty() || fb.is_empty() {
            exceeded = true;
            entries.push(ContactValidationEntry {
                parts: contact.parts.clone(),
                status: ContactValidationStatus::UnknownPart,
                depth: 0.0,
                tolerance: limit,
                distance: None,
                gap: contact.gap,
                excused_faces: None,
            });
            continue;
        }
        let closed_a = is_face_set_closed(mesh, &fa);
        let closed_b = is_face_set_closed(mesh, &fb);
        let part_a = PartGeometry::from_mesh_faces(mesh, name_a.as_str(), &fa, closed_a);
        let part_b = PartGeometry::from_mesh_faces(mesh, name_b.as_str(), &fb, closed_b);

        let pair = pair_interference(
            &part_a,
            &IDENTITY,
            &part_b,
            &IDENTITY,
            &PairInterferenceOptions {
                tolerance,
                designed_tolerance: Some(limit),
                suggest: false,
                relative: Some(IDENTITY),
            },
        );
        let depth = pair.as_ref().map_or(0.0, |p| p.depth);
        let within = depth <= limit;
        if !within {
            exceeded = true;
        }

        let mut distance = None;
        let mut mismatch = false;
        if contact.kind == ContactKind::Fit {
            if let Some(gap) = contact.gap {
                let d = part_distance(&part_a, &IDENTITY, &part_b, &IDENTITY, gap[1] + 0.01)
                    .map_or(f64::INFINITY, |r| r.distance);
                distance = Some(d);
                mismatch = d < gap[0] - FIT_TOLERANCE || d > gap[1] + FIT_TOLERANCE;
                if mismatch {
                    exceeded = true;
                }
            }
        }

        let status = if !within {
            ContactValidationStatus::Exceeded
        } else if mismatch {
            ContactValidationStatus::Mismatch
        } else if pair.is_none() {
            ContactValidationStatus::Apart
        } else {
            ContactValidationStatus::Within
        };

        entries.push(ContactValidationEntry {
            parts: contact.parts.clone(),
            status,
            depth,
            tolerance: limit,
            distance,
            gap: contact.gap,
            excused_faces: if within { Some([fa, fb]) } else { None },
        });
    }

    ContactValidationReport { exceeded, entries }
}

#[cfg(test)]
mod tests {
    use super::*;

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

    fn box_part(name: &str, center: Vec3, size: Vec3) -> PartGeometry {
        let mut mesh = EditMesh::new();
        let faces = add_box_to_mesh(&mut mesh, center, size, name);
        PartGeometry::from_mesh_faces(&mesh, name, &faces, true)
    }

    #[test]
    fn pair_interference_overlapping_boxes_and_suggested_move() {
        let a = box_part("a", [0.0, 0.0, 0.0], [0.4, 0.2, 0.4]);
        let b = box_part("b", [0.0, 0.07, 0.0], [0.2, 0.2, 0.2]);
        let opts = PairInterferenceOptions {
            tolerance: 0.001,
            ..Default::default()
        };
        let hit = pair_interference(&a, &IDENTITY, &b, &IDENTITY, &opts).unwrap();
        assert_eq!(hit.status, InterferenceStatus::Confirmed);
        assert_eq!(hit.basis, InterferenceBasis::Depth);
        assert_eq!(hit.parts, ["a".to_string(), "b".to_string()]);
        let mv = hit.suggested_move.expect("expected suggested_move");
        assert_eq!(mv[0], 0.0);
        assert_eq!(mv[2], 0.0);
        assert!((mv[1] - 0.131).abs() < 1e-12);
    }

    #[test]
    fn pair_interference_flush_touching_boxes_are_candidate_not_confirmed() {
        let a = box_part("a", [0.0, 0.0, 0.0], [0.1, 0.1, 0.1]);
        let b = box_part("b", [0.1, 0.0, 0.0], [0.1, 0.1, 0.1]);
        let opts = PairInterferenceOptions {
            tolerance: 0.001,
            ..Default::default()
        };
        let hit = pair_interference(&a, &IDENTITY, &b, &IDENTITY, &opts).unwrap();
        assert_eq!(hit.status, InterferenceStatus::Candidate);
        assert_eq!(hit.reason, InterferenceReason::Contact);
        assert_eq!(hit.depth, 0.0);
        assert!(hit.suggested_move.is_none());
    }

    #[test]
    fn pair_interference_separated_boxes_return_none() {
        let a = box_part("a", [0.0, 0.0, 0.0], [0.1, 0.1, 0.1]);
        let b = box_part("b", [0.25, 0.0, 0.0], [0.1, 0.1, 0.1]);
        let hit = pair_interference(&a, &IDENTITY, &b, &IDENTITY, &PairInterferenceOptions::default());
        assert!(hit.is_none());
    }

    #[test]
    fn pair_interference_containment_detected_via_winding_number() {
        let outer = box_part("outer", [0.0, 0.0, 0.0], [0.4, 0.4, 0.4]);
        let inner = box_part("inner", [0.0, 0.0, 0.0], [0.1, 0.1, 0.1]);
        let hit = pair_interference(
            &outer,
            &IDENTITY,
            &inner,
            &IDENTITY,
            &PairInterferenceOptions::default(),
        )
        .unwrap();
        assert_eq!(hit.status, InterferenceStatus::Confirmed);
        assert_eq!(hit.reason, InterferenceReason::Contained);
        assert!((hit.depth - 0.15).abs() < 1e-12);
    }

    #[test]
    fn pair_interference_coplanar_identical_and_flush_plug_through() {
        let a = box_part("a", [0.0, 0.0, 0.0], [0.1, 0.1, 0.1]);
        let b = box_part("b", [0.0, 0.0, 0.0], [0.1, 0.1, 0.1]);
        let opts = PairInterferenceOptions {
            tolerance: 0.001,
            ..Default::default()
        };
        let hit = pair_interference(&a, &IDENTITY, &b, &IDENTITY, &opts).unwrap();
        assert_eq!(hit.status, InterferenceStatus::Confirmed);
        assert!(hit.depth > 0.01);

        // Plug filling the full thickness of a 1.5 mm sheet -> reason = Through
        let sheet = box_part("a", [0.0, 0.0, 0.0], [0.0015, 0.1, 0.1]);
        let plug = box_part("b", [0.0, 0.0, 0.0], [0.0015, 0.03, 0.03]);
        let hit_through = pair_interference(&sheet, &IDENTITY, &plug, &IDENTITY, &opts).unwrap();
        assert_eq!(hit_through.status, InterferenceStatus::Confirmed);
        assert_eq!(hit_through.reason, InterferenceReason::Through);
    }

    #[test]
    fn pair_interference_open_part_uses_reach_basis() {
        let mut mesh = EditMesh::new();
        let mut faces_a = add_box_to_mesh(&mut mesh, [0.0, 0.0, 0.0], [0.1, 0.1, 0.1], "a");
        let faces_b = add_box_to_mesh(&mut mesh, [0.04, 0.0, 0.0], [0.05, 0.05, 0.05], "b");
        // Drop the +y face (index 3) from A so it is open while B still crosses A's +x face.
        faces_a.remove(3);
        let part_a = PartGeometry::from_mesh_faces(&mesh, "a", &faces_a, false);
        let part_b = PartGeometry::from_mesh_faces(&mesh, "b", &faces_b, true);
        let opts = PairInterferenceOptions {
            tolerance: 0.001,
            ..Default::default()
        };
        let hit = pair_interference(&part_a, &IDENTITY, &part_b, &IDENTITY, &opts).unwrap();
        assert_eq!(hit.basis, InterferenceBasis::Reach);
        assert_eq!(hit.status, InterferenceStatus::Confirmed);
    }

    #[test]
    fn pair_interference_plug_hair_thinner_than_slab_and_suggested_move_mirror() {
        for gap in [1e-9, 1e-7, 1e-5] {
            let slab = box_part("a", [0.0, 0.0, 0.0], [0.01, 0.2, 0.2]);
            let plug = box_part("b", [0.0, 0.0, 0.0], [0.01 - gap, 0.05, 0.05]);
            let opts = PairInterferenceOptions {
                tolerance: 0.001,
                ..Default::default()
            };
            let hit = pair_interference(&slab, &IDENTITY, &plug, &IDENTITY, &opts).unwrap();
            assert_eq!(hit.status, InterferenceStatus::Confirmed, "gap {gap}");
        }

        // Mirror symmetry of suggested_move across X
        let host = box_part("a", [0.0, 0.0, 0.0], [0.4, 0.4, 0.4]);
        let right = box_part("b", [0.18, 0.02, 0.0], [0.2, 0.2, 0.2]);
        let left = box_part("b", [-0.18, 0.02, 0.0], [0.2, 0.2, 0.2]);
        let opts = PairInterferenceOptions {
            tolerance: 0.001,
            ..Default::default()
        };
        let mr = pair_interference(&host, &IDENTITY, &right, &IDENTITY, &opts)
            .unwrap()
            .suggested_move
            .unwrap();
        let ml = pair_interference(&host, &IDENTITY, &left, &IDENTITY, &opts)
            .unwrap()
            .suggested_move
            .unwrap();
        assert!(mr[0] > 0.0);
        assert!((ml[0] + mr[0]).abs() < 1e-12);
        assert_eq!(ml[1], mr[1]);
        assert_eq!(ml[2], mr[2]);
    }

    #[test]
    fn part_distance_and_closest_point_and_closest_pair() {
        let a = box_part("a", [0.0, 0.0, 0.0], [0.1, 0.1, 0.1]);
        let b = box_part("b", [0.15, 0.0, 0.0], [0.1, 0.1, 0.1]);
        // Gap between x=0.05 and x=0.10 is 0.05
        let d = part_distance(&a, &IDENTITY, &b, &IDENTITY, 0.1).unwrap();
        assert!((d.distance - 0.05).abs() < 1e-12);
        // Tighter limit returns None
        assert!(part_distance(&a, &IDENTITY, &b, &IDENTITY, 0.02).is_none());

        // Posed transform shifting b closer by 0.03 => gap 0.02
        let tf_b = affine_translation([-0.03, 0.0, 0.0]);
        let d2 = part_distance(&a, &IDENTITY, &b, &tf_b, 0.1).unwrap();
        assert!((d2.distance - 0.02).abs() < 1e-12);

        // Closest point on A to [0.2, 0, 0] is [0.05, 0, 0] with normal [+1, 0, 0]
        let cp = closest_point(&a, [0.2, 0.0, 0.0]).unwrap();
        assert!((cp.distance - 0.15).abs() < 1e-12);
        assert!((cp.point[0] - 0.05).abs() < 1e-12);
        assert!((cp.normal[0] - 1.0).abs() < 1e-12);

        // Closest pair between A and B
        let pair = closest_pair(&a, &b).unwrap();
        assert!((pair.distance - 0.05).abs() < 1e-12);
        assert!((pair.on_a[0] - 0.05).abs() < 1e-12);
        assert!((pair.on_b[0] - 0.10).abs() < 1e-12);
    }

    #[test]
    fn test_pose_and_validate_contacts_and_part_groups() {
        let mut mesh = EditMesh::new();
        add_box_to_mesh(&mut mesh, [0.0, 0.0, 0.0], [0.1, 0.1, 0.1], "base");
        add_box_to_mesh(&mut mesh, [0.0995, 0.0, 0.0], [0.1, 0.1, 0.1], "seat_part");
        add_box_to_mesh(&mut mesh, [0.3, 0.0, 0.0], [0.1, 0.1, 0.1], "far_part");

        let set = PartSet::from_edit_mesh(
            &mesh,
            &[
                "base".to_string(),
                "seat_part".to_string(),
                "far_part".to_string(),
            ],
        );
        assert_eq!(set.len(), 3);
        assert!(set.parts[0].closed);

        let contacts = vec![DesignedContact {
            parts: ["base".to_string(), "seat_part".to_string()],
            kind: ContactKind::Seat,
            tolerance: Some(0.002),
            gap: None,
        }];
        let tfs = [IDENTITY, IDENTITY, IDENTITY];
        let report = test_pose(&set, &tfs, &contacts, &PoseOptions::default());
        assert!(report.pass);
        assert_eq!(report.confirmed, 0);
        assert_eq!(report.designed, 1);

        // Move far_part into base only (-0.35 => x in [-0.10, 0.00]) -> 1 confirmed clash
        let tfs_clash = [IDENTITY, IDENTITY, affine_translation([-0.35, 0.0, 0.0])];
        let clash_report = test_pose(&set, &tfs_clash, &contacts, &PoseOptions::default());
        assert!(!clash_report.pass);
        assert_eq!(clash_report.confirmed, 1);

        // validate_contacts on single mesh (seat within + fit mismatch + unknown part)
        let fit_contacts = vec![
            contacts[0].clone(),
            DesignedContact {
                parts: ["base".to_string(), "far_part".to_string()],
                kind: ContactKind::Fit,
                tolerance: None,
                gap: Some([0.001, 0.005]),
            },
            DesignedContact {
                parts: ["base".to_string(), "missing".to_string()],
                kind: ContactKind::Seat,
                tolerance: None,
                gap: None,
            },
        ];
        let vc_ok = validate_contacts(&mesh, &contacts, 1e-4);
        assert!(!vc_ok.exceeded);
        assert_eq!(vc_ok.entries[0].status, ContactValidationStatus::Within);
        assert!(vc_ok.entries[0].excused_faces.is_some());

        let vc_all = validate_contacts(&mesh, &fit_contacts, 1e-4);
        assert!(vc_all.exceeded);
        assert_eq!(vc_all.entries[0].status, ContactValidationStatus::Within);
        assert_eq!(vc_all.entries[1].status, ContactValidationStatus::Mismatch);
        assert_eq!(vc_all.entries[2].status, ContactValidationStatus::UnknownPart);

        // PartSet::from_soups parity
        let soup_a = crate::query::deviation::extract_tri_soup(
            &mesh,
            Some(&part_faces(&mesh, &mesh.faces(), "base")),
        );
        let soup_b = crate::query::deviation::extract_tri_soup(
            &mesh,
            Some(&part_faces(&mesh, &mesh.faces(), "far_part")),
        );
        let soup_set = PartSet::from_soups(&[
            PartSoupInput {
                name: "base".to_string(),
                closed: true,
                pos: soup_a.pos,
                tris: soup_a.tris,
                tri_face: soup_a.face_of_tri,
            },
            PartSoupInput {
                name: "far_part".to_string(),
                closed: true,
                pos: soup_b.pos,
                tris: soup_b.tris,
                tri_face: soup_b.face_of_tri,
            },
        ]);
        let d_soup = part_distance(
            &soup_set.parts[0],
            &IDENTITY,
            &soup_set.parts[1],
            &IDENTITY,
            0.5,
        )
        .unwrap();
        assert!((d_soup.distance - 0.2).abs() < 1e-12);

        // part_groups connectivity: base + seat_part touch, far_part floats
        let groups = part_groups(&set, &tfs, |_, _| true, |_, _| false, &[0], 5e-4);
        assert_eq!(groups.group[0], groups.group[1]);
        assert_ne!(groups.group[0], groups.group[2]);
    }
}
