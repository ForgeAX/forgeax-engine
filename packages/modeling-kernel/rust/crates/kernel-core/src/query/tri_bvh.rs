//! Standalone 16-bin SAH `TriangleBvh` matching `packages/modeling/src/compute/bvh.ts`.
//!
//! Features:
//! - Binned surface area heuristic splits (16 bins per axis, at most 4 triangles per leaf,
//!   median fallback past depth 48 or when `median` mode is requested).
//! - Deterministic closest-hit and any-hit ray queries (double-sided or backface-culled),
//!   breaking distance ties by triangle index so results are independent of tree structure.
//! - Deterministic nearest-point queries (Ericson 5.1.5) breaking ties by triangle index.
//! - Vectorized `raycast_batch` and `nearest_batch` entrypoints for bulk callers.
//! - Pure `std` f64 arithmetic with zero external dependencies.

use std::cell::{Cell, OnceCell};
use std::fmt;

use crate::dmath::atan2;
use crate::mesh::geom::{cross, dot, length, normalize, sub};

const LEAF: usize = 4;
const BOX_PAD: f64 = 1e-8;
const PRUNE_SLACK: f64 = 1e-9;
const BINS: usize = 16;
const SAH_DEPTH: usize = 48;
const EDGE_SLACK: f64 = 1e-9;

#[inline]
fn box_limit(distance: f64) -> f64 {
    if distance.is_finite() {
        distance + distance * PRUNE_SLACK + PRUNE_SLACK
    } else {
        distance
    }
}

#[inline]
fn finite3(v: [f64; 3]) -> bool {
    v[0].is_finite() && v[1].is_finite() && v[2].is_finite()
}

/// Validation error returned when constructing a [`TriangleBvh`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TriBvhError {
    pub field: &'static str,
    pub message: String,
}

impl TriBvhError {
    fn new(field: &'static str, message: impl Into<String>) -> Self {
        Self {
            field,
            message: message.into(),
        }
    }
}

impl fmt::Display for TriBvhError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.field, self.message)
    }
}

impl std::error::Error for TriBvhError {}

/// Ray-triangle intersection result matching `bvh.ts::RayHit` plus hit point and geometric normal.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct RayHit {
    pub tri_index: u32,
    pub t: f64,
    /// Barycentric weight of the triangle's second vertex.
    pub u: f64,
    /// Barycentric weight of the triangle's third vertex.
    pub v: f64,
    pub point: [f64; 3],
    pub normal: [f64; 3],
}

/// Alias for [`RayHit`].
pub type TriBvhRayHit = RayHit;

/// Surface-nearest query result with triangle/group index, Euclidean distance, point, and
/// angle-weighted barycentric normal (matching `shrinkwrap.ts::SurfacePoint`).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SurfaceNearestHit {
    pub tri_index: i32,
    pub group: i32,
    pub dist: f64,
    pub point: [f64; 3],
    pub normal: [f64; 3],
}

/// Visibility batch sample descriptor matching `visibility-audit.ts::visibilityScene`.
#[derive(Debug, Clone, Copy)]
pub struct VisibilityQuery {
    pub point: [f64; 3],
    pub normal: [f64; 3],
    pub other_normal: [f64; 3],
    pub exclude_a: i32,
    pub exclude_b: i32,
    pub has_other_normal: bool,
}

/// Closest surface point result matching `bvh.ts::NearestPoint` plus world-space point.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct NearestPoint {
    pub tri_index: u32,
    pub u: f64,
    pub v: f64,
    pub dist2: f64,
    pub point: [f64; 3],
}

/// Batch ray query descriptor.
#[derive(Debug, Clone, Copy)]
pub struct RayQuery {
    pub origin: [f64; 3],
    pub dir: [f64; 3],
    pub min_t: Option<f64>,
    pub max_t: f64,
    pub any_hit: bool,
    pub cull_backface: bool,
    /// Optional excluded group ids (used when `tri_groups` is provided to `raycast_batch`).
    /// Negative values mean no exclusion.
    pub exclude_a: i32,
    pub exclude_b: i32,
}

/// Standalone 16-bin SAH triangle bounding volume hierarchy.
pub struct TriangleBvh {
    positions: Vec<f64>,
    indices: Vec<u32>,
    /// Node boxes: six values per node (min xyz, max xyz).
    boxes: Vec<f64>,
    /// Inner nodes: left child (right = left + 1); leaves: `-1 - first_triangle_slot`.
    child: Vec<i32>,
    count: Vec<u8>,
    order: Vec<i32>,
    /// Margin the boxes grow by; hits must lie within it of their triangle's box.
    pad: f64,
    /// Node visits since construction or last reset.
    visits: Cell<u64>,
    /// Optional per-triangle group id (e.g., source face index).
    tri_groups: Vec<i32>,
    /// Lazy cache of unnormalized angle-weighted vertex normals and unit triangle normals.
    surface_normals: OnceCell<(Vec<f64>, Vec<[f64; 3]>)>,
}

struct BuildScratch {
    centroid: Vec<f64>,
    lo: Vec<f64>,
    hi: Vec<f64>,
    order: Vec<i32>,
    bin_counts: [i32; BINS],
    bin_boxes: [f64; BINS * 6],
    right_area: [f64; BINS],
    right_count: [i32; BINS],
    part_scratch: Vec<i32>,
    cb: [f64; 6],
    scan: [f64; 6],
    children: Vec<i32>,
    counts: Vec<u8>,
    median: bool,
}

impl BuildScratch {
    #[inline]
    fn reset_box(box6: &mut [f64], at: usize) {
        for c in 0..3 {
            box6[at + c] = f64::INFINITY;
            box6[at + c + 3] = f64::NEG_INFINITY;
        }
    }

    #[inline]
    fn include_bin(&mut self, bin: usize) {
        let at = bin * 6;
        for c in 0..3 {
            let mn = self.bin_boxes[at + c];
            let mx = self.bin_boxes[at + c + 3];
            if mn < self.scan[c] {
                self.scan[c] = mn;
            }
            if mx > self.scan[c + 3] {
                self.scan[c + 3] = mx;
            }
        }
    }

    #[inline]
    fn scan_area(&self) -> f64 {
        let x = self.scan[3] - self.scan[0];
        let y = self.scan[4] - self.scan[1];
        let z = self.scan[5] - self.scan[2];
        x * y + y * z + z * x
    }

    fn sah_split(&mut self, start: usize, end: usize) -> Option<usize> {
        let mut best_cost = f64::INFINITY;
        let mut best_axis: i32 = -1;
        let mut best_bin: usize = 0;
        let mut best_left_count: usize = 0;

        for axis in 0..3 {
            let c_lo = self.cb[axis];
            let extent = self.cb[axis + 3] - c_lo;
            if !(extent > 0.0) {
                continue;
            }
            let inv_extent = (BINS as f64) / extent;
            self.bin_counts.fill(0);
            for b in 0..BINS {
                Self::reset_box(&mut self.bin_boxes, b * 6);
            }
            for i in start..end {
                let t = self.order[i] as usize;
                let raw = ((self.centroid[t * 3 + axis] - c_lo) * inv_extent).floor() as isize;
                let b = raw.clamp(0, (BINS - 1) as isize) as usize;
                self.bin_counts[b] += 1;
                let o = b * 6;
                let t3 = t * 3;
                for c in 0..3 {
                    let mn = self.lo[t3 + c];
                    let mx = self.hi[t3 + c];
                    if mn < self.bin_boxes[o + c] {
                        self.bin_boxes[o + c] = mn;
                    }
                    if mx > self.bin_boxes[o + c + 3] {
                        self.bin_boxes[o + c + 3] = mx;
                    }
                }
            }
            Self::reset_box(&mut self.scan, 0);
            let mut n = 0i32;
            for b in (1..BINS).rev() {
                self.include_bin(b);
                n += self.bin_counts[b];
                self.right_area[b] = if n > 0 { self.scan_area() } else { 0.0 };
                self.right_count[b] = n;
            }
            Self::reset_box(&mut self.scan, 0);
            let mut m = 0i32;
            for b in 1..BINS {
                self.include_bin(b - 1);
                m += self.bin_counts[b - 1];
                let r = self.right_count[b];
                if m == 0 || r == 0 {
                    continue;
                }
                let cost = self.scan_area() * (m as f64) + self.right_area[b] * (r as f64);
                if cost < best_cost {
                    best_cost = cost;
                    best_axis = axis as i32;
                    best_bin = b;
                    best_left_count = m as usize;
                }
            }
        }

        if best_axis < 0 {
            return None;
        }
        let axis = best_axis as usize;
        let c_lo = self.cb[axis];
        let inv_extent = (BINS as f64) / (self.cb[axis + 3] - c_lo);
        let mut left = 0usize;
        let mut right = best_left_count;
        for i in start..end {
            let t = self.order[i];
            let tu = t as usize;
            let raw = ((self.centroid[tu * 3 + axis] - c_lo) * inv_extent).floor() as isize;
            let b = raw.clamp(0, (BINS - 1) as isize) as usize;
            if b < best_bin {
                self.part_scratch[left] = t;
                left += 1;
            } else {
                self.part_scratch[right] = t;
                right += 1;
            }
        }
        let len = end - start;
        self.order[start..end].copy_from_slice(&self.part_scratch[..len]);
        Some(start + best_left_count)
    }

    fn build(&mut self, node: usize, start: usize, end: usize, depth: usize) {
        if end - start <= LEAF {
            self.children[node] = -1 - (start as i32);
            self.counts[node] = (end - start) as u8;
            return;
        }
        Self::reset_box(&mut self.cb, 0);
        for i in start..end {
            let t = self.order[i] as usize;
            for c in 0..3 {
                let x = self.centroid[t * 3 + c];
                if x < self.cb[c] {
                    self.cb[c] = x;
                }
                if x > self.cb[c + 3] {
                    self.cb[c + 3] = x;
                }
            }
        }
        let at = if !self.median && depth < SAH_DEPTH {
            self.sah_split(start, end)
        } else {
            None
        };
        let mid = match at {
            Some(m) => m,
            None => {
                let mut axis = 0usize;
                for c in 1..3 {
                    if self.cb[c + 3] - self.cb[c] > self.cb[axis + 3] - self.cb[axis] {
                        axis = c;
                    }
                }
                let centroid = &self.centroid;
                self.order[start..end].sort_by(|&x, &y| {
                    let cx = centroid[(x as usize) * 3 + axis];
                    let cy = centroid[(y as usize) * 3 + axis];
                    cx.total_cmp(&cy).then_with(|| x.cmp(&y))
                });
                (start + end) >> 1
            }
        };
        let left = self.children.len();
        self.children[node] = left as i32;
        self.counts[node] = 0;
        self.children.push(0);
        self.children.push(0);
        self.counts.push(0);
        self.counts.push(0);
        self.build(left, start, mid, depth + 1);
        self.build(left + 1, mid, end, depth + 1);
    }
}

impl TriangleBvh {
    /// Build a `TriangleBvh` from vertex positions (`vertices * 3`) and triangle indices (`triangles * 3`).
    ///
    /// Matches `bvh.ts::TriangleBvh` constructor validation and 16-bin SAH construction.
    pub fn new(positions: Vec<f64>, indices: Vec<u32>, median: bool) -> Result<Self, TriBvhError> {
        if positions.len() % 3 != 0 {
            return Err(TriBvhError::new(
                "positions",
                format!("positions length {} is not a multiple of 3", positions.len()),
            ));
        }
        if indices.len() % 3 != 0 {
            return Err(TriBvhError::new(
                "indices",
                format!("indices length {} is not a multiple of 3", indices.len()),
            ));
        }
        let vertices = positions.len() / 3;
        let triangles = indices.len() / 3;
        for (i, &v) in indices.iter().enumerate() {
            if (v as usize) >= vertices {
                return Err(TriBvhError::new(
                    "indices",
                    format!("triangle index {i} is {v}, outside the {vertices} positions"),
                ));
            }
        }
        for (i, &p) in positions.iter().enumerate() {
            if !p.is_finite() {
                return Err(TriBvhError::new(
                    "positions",
                    format!("position value {i} is not finite"),
                ));
            }
        }

        let mut centroid = vec![0.0f64; triangles * 3];
        let mut lo = vec![0.0f64; triangles * 3];
        let mut hi = vec![0.0f64; triangles * 3];
        for t in 0..triangles {
            for c in 0..3 {
                let mut a = f64::INFINITY;
                let mut b = f64::NEG_INFINITY;
                for k in 0..3 {
                    let x = positions[(indices[t * 3 + k] as usize) * 3 + c];
                    if x < a {
                        a = x;
                    }
                    if x > b {
                        b = x;
                    }
                }
                lo[t * 3 + c] = a;
                hi[t * 3 + c] = b;
                centroid[t * 3 + c] = (a + b) * 0.5;
            }
        }

        let order: Vec<i32> = (0..triangles as i32).collect();
        let mut scratch = BuildScratch {
            centroid,
            lo,
            hi,
            order,
            bin_counts: [0; BINS],
            bin_boxes: [0.0; BINS * 6],
            right_area: [0.0; BINS],
            right_count: [0; BINS],
            part_scratch: vec![0; triangles],
            cb: [0.0; 6],
            scan: [0.0; 6],
            children: vec![0],
            counts: vec![0],
            median,
        };

        if triangles > 0 {
            scratch.build(0, 0, triangles, 0);
        }

        let node_count = scratch.children.len();
        let mut boxes = vec![0.0f64; if triangles > 0 { node_count * 6 } else { 0 }];
        if triangles > 0 {
            for node in (0..node_count).rev() {
                let child = scratch.children[node];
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
                        let end = first + (scratch.counts[node] as usize);
                        for i in first..end {
                            let offset = (scratch.order[i] as usize) * 3 + c;
                            let v_lo = scratch.lo[offset];
                            let v_hi = scratch.hi[offset];
                            if v_lo < mn {
                                mn = v_lo;
                            }
                            if v_hi > mx {
                                mx = v_hi;
                            }
                        }
                        boxes[at + c] = mn;
                        boxes[at + c + 3] = mx;
                    }
                }
            }
        }

        let diag_sq = if triangles > 0 {
            let mut sum = 0.0f64;
            for c in 0..3 {
                let d = boxes[c + 3] - boxes[c];
                if d.is_finite() {
                    sum += d * d;
                }
            }
            sum
        } else {
            0.0
        };
        let pad = BOX_PAD * (diag_sq + 1.0).sqrt();
        for chunk in boxes.chunks_exact_mut(6) {
            for c in 0..3 {
                chunk[c] -= pad;
                chunk[c + 3] += pad;
            }
        }

        Ok(Self {
            positions,
            indices,
            boxes,
            child: scratch.children,
            count: scratch.counts,
            order: scratch.order,
            pad,
            visits: Cell::new(0),
            tri_groups: Vec::new(),
            surface_normals: OnceCell::new(),
        })
    }

    /// Build a `TriangleBvh` directly from flat triangle vertices (`n * 9` f64s: ax,ay,az,bx,by,bz,cx,cy,cz).
    pub fn from_flat_triangles(flat_vertices: &[f64], median: bool) -> Result<Self, TriBvhError> {
        if flat_vertices.len() % 9 != 0 {
            return Err(TriBvhError::new(
                "positions",
                format!(
                    "flat triangle vertex buffer length {} is not a multiple of 9",
                    flat_vertices.len()
                ),
            ));
        }
        let vertex_count = flat_vertices.len() / 3;
        let indices: Vec<u32> = (0..vertex_count as u32).collect();
        Self::new(flat_vertices.to_vec(), indices, median)
    }

    #[inline]
    pub fn nodes(&self) -> usize {
        self.child.len()
    }

    #[inline]
    pub fn triangle_count(&self) -> usize {
        self.order.len()
    }

    #[inline]
    pub fn visits(&self) -> u64 {
        self.visits.get()
    }

    #[inline]
    pub fn reset_visits(&self) {
        self.visits.set(0);
    }

    #[inline]
    pub fn positions(&self) -> &[f64] {
        &self.positions
    }

    #[inline]
    pub fn indices(&self) -> &[u32] {
        &self.indices
    }

    /// Attach per-triangle group ids (e.g., source face ids) used by group-filtered queries.
    pub fn set_groups(&mut self, groups: Vec<i32>) {
        self.tri_groups = groups;
    }

    /// Return attached per-triangle group ids (empty when unset).
    #[inline]
    pub fn groups(&self) -> &[i32] {
        &self.tri_groups
    }

    /// Lazily compute unnormalized angle-weighted vertex normals and unit triangle normals
    /// matching `packages/modeling/src/shrinkwrap.ts::SurfaceQuery::surfaceNormals`.
    fn surface_normals(&self) -> &(Vec<f64>, Vec<[f64; 3]>) {
        self.surface_normals.get_or_init(|| {
            let pos = &self.positions;
            let idx = &self.indices;
            let mut vert_normals = vec![0.0_f64; pos.len()];
            let tri_count = idx.len() / 3;
            let mut tri_normals = Vec::with_capacity(tri_count);
            for t in 0..tri_count {
                let ids = [
                    idx[t * 3] as usize,
                    idx[t * 3 + 1] as usize,
                    idx[t * 3 + 2] as usize,
                ];
                let pts = [
                    [pos[ids[0] * 3], pos[ids[0] * 3 + 1], pos[ids[0] * 3 + 2]],
                    [pos[ids[1] * 3], pos[ids[1] * 3 + 1], pos[ids[1] * 3 + 2]],
                    [pos[ids[2] * 3], pos[ids[2] * 3 + 1], pos[ids[2] * 3 + 2]],
                ];
                let n = normalize(cross(sub(pts[1], pts[0]), sub(pts[2], pts[0])));
                tri_normals.push(n);
                for k in 0..3 {
                    let here = pts[k];
                    let next = sub(pts[(k + 1) % 3], here);
                    let prev = sub(pts[(k + 2) % 3], here);
                    let angle = atan2(length(cross(next, prev)), dot(next, prev));
                    let base = ids[k] * 3;
                    vert_normals[base] += n[0] * angle;
                    vert_normals[base + 1] += n[1] * angle;
                    vert_normals[base + 2] += n[2] * angle;
                }
            }
            (vert_normals, tri_normals)
        })
    }

    /// Geometric unit normal of triangle `tri_index`.
    #[inline]
    pub fn triangle_normal(&self, tri_index: u32) -> [f64; 3] {
        let t = tri_index as usize;
        let a = (self.indices[t * 3] as usize) * 3;
        let b = (self.indices[t * 3 + 1] as usize) * 3;
        let c = (self.indices[t * 3 + 2] as usize) * 3;
        let ax = self.positions[a];
        let ay = self.positions[a + 1];
        let az = self.positions[a + 2];
        let e1x = self.positions[b] - ax;
        let e1y = self.positions[b + 1] - ay;
        let e1z = self.positions[b + 2] - az;
        let e2x = self.positions[c] - ax;
        let e2y = self.positions[c + 1] - ay;
        let e2z = self.positions[c + 2] - az;
        let nx = e1y * e2z - e1z * e2y;
        let ny = e1z * e2x - e1x * e2z;
        let nz = e1x * e2y - e1y * e2x;
        let len = (nx * nx + ny * ny + nz * nz).sqrt();
        if len > 0.0 && len.is_finite() {
            [nx / len, ny / len, nz / len]
        } else {
            [0.0, 0.0, 0.0]
        }
    }

    #[inline]
    fn slab(&self, node: usize, o: [f64; 3], inv: [f64; 3], tmax: f64) -> f64 {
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
            let mn = if a <= b { a } else { b };
            let mx = if a >= b { a } else { b };
            if mn > near {
                near = mn;
            }
            if mx < far {
                far = mx;
            }
            if !(near <= far) {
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
    fn intersect(
        &self,
        t: u32,
        o: [f64; 3],
        d: [f64; 3],
        tmax: f64,
        min_t: Option<f64>,
        cull_backface: bool,
    ) -> Option<(f64, f64, f64)> {
        let tu = t as usize;
        let a = (self.indices[tu * 3] as usize) * 3;
        let b = (self.indices[tu * 3 + 1] as usize) * 3;
        let c = (self.indices[tu * 3 + 2] as usize) * 3;
        let pos = &self.positions;
        let ax = pos[a];
        let ay = pos[a + 1];
        let az = pos[a + 2];
        let e1x = pos[b] - ax;
        let e1y = pos[b + 1] - ay;
        let e1z = pos[b + 2] - az;
        let e2x = pos[c] - ax;
        let e2y = pos[c + 1] - ay;
        let e2z = pos[c + 2] - az;
        let px = d[1] * e2z - d[2] * e2y;
        let py = d[2] * e2x - d[0] * e2z;
        let pz = d[0] * e2y - d[1] * e2x;
        let det = e1x * px + e1y * py + e1z * pz;
        if cull_backface {
            if !(det > 0.0) {
                return None;
            }
        } else if det == 0.0 {
            return None;
        }
        let inv = 1.0 / det;
        let sx = o[0] - ax;
        let sy = o[1] - ay;
        let sz = o[2] - az;
        let u = (sx * px + sy * py + sz * pz) * inv;
        if !(u >= -EDGE_SLACK && u <= 1.0 + EDGE_SLACK) {
            return None;
        }
        let qx = sy * e1z - sz * e1y;
        let qy = sz * e1x - sx * e1z;
        let qz = sx * e1y - sy * e1x;
        let v = (d[0] * qx + d[1] * qy + d[2] * qz) * inv;
        if !(v >= -EDGE_SLACK && u + v <= 1.0 + EDGE_SLACK) {
            return None;
        }
        let hit = (e2x * qx + e2y * qy + e2z * qz) * inv;
        let min_ok = match min_t {
            None => hit >= 0.0,
            Some(mt) => hit > mt,
        };
        if !(hit <= tmax && min_ok) {
            return None;
        }
        for axis in 0..3 {
            let x = o[axis] + d[axis] * hit;
            let v0 = pos[a + axis];
            let v1 = pos[b + axis];
            let v2 = pos[c + axis];
            let vmin = v0.min(v1).min(v2);
            let vmax = v0.max(v1).max(v2);
            if x < vmin - self.pad || x > vmax + self.pad {
                return None;
            }
        }
        let cu = u.clamp(0.0, 1.0);
        let cv = v.clamp(0.0, 1.0 - cu);
        Some((if hit == 0.0 { 0.0 } else { hit }, cu, cv))
    }

    fn raycast_with_stack(
        &self,
        origin: [f64; 3],
        dir: [f64; 3],
        min_t: Option<f64>,
        max_t: f64,
        any_hit: bool,
        cull_backface: bool,
        stack: &mut Vec<usize>,
        mut accept: impl FnMut(u32) -> bool,
    ) -> Option<RayHit> {
        if self.order.is_empty()
            || !finite3(origin)
            || dir[0].is_nan()
            || dir[1].is_nan()
            || dir[2].is_nan()
            || max_t.is_nan()
        {
            return None;
        }
        let inv = [1.0 / dir[0], 1.0 / dir[1], 1.0 / dir[2]];
        let mut best: Option<(u32, f64, f64, f64)> = None;
        let mut limit = max_t;
        let mut far = box_limit(limit);
        stack.clear();
        stack.push(0);
        let mut local_visits = 0u64;

        while let Some(node) = stack.pop() {
            local_visits += 1;
            if (node == 0 || best.is_some()) && self.slab(node, origin, inv, far) == f64::INFINITY {
                continue;
            }
            let c = self.child[node];
            if c < 0 {
                let start = (-1 - c) as usize;
                let end = start + (self.count[node] as usize);
                for i in start..end {
                    let t = self.order[i] as u32;
                    if !accept(t) {
                        continue;
                    }
                    let Some((hit_t, cu, cv)) =
                        self.intersect(t, origin, dir, limit, min_t, cull_backface)
                    else {
                        continue;
                    };
                    let better = match best {
                        None => true,
                        Some((bt, bhit, _, _)) => hit_t < bhit || (hit_t == bhit && t < bt),
                    };
                    if better {
                        best = Some((t, hit_t, cu, cv));
                        limit = hit_t;
                        far = box_limit(limit);
                    }
                    if any_hit {
                        self.visits.set(self.visits.get() + local_visits);
                        return best.map(|(tri, ht, u, v)| self.finalize_hit(tri, origin, dir, ht, u, v));
                    }
                }
                continue;
            }
            let left = c as usize;
            let right = left + 1;
            let a = self.slab(left, origin, inv, far);
            let b = self.slab(right, origin, inv, far);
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

        self.visits.set(self.visits.get() + local_visits);
        best.map(|(tri, ht, u, v)| self.finalize_hit(tri, origin, dir, ht, u, v))
    }

    /// Closest hit within `[0, max_t]` (or `(min_t, max_t]`) among accepted triangles,
    /// or first hit found when `any_hit` is true.
    pub fn raycast_filtered(
        &self,
        origin: [f64; 3],
        dir: [f64; 3],
        min_t: Option<f64>,
        max_t: f64,
        any_hit: bool,
        cull_backface: bool,
        accept: impl FnMut(u32) -> bool,
    ) -> Option<RayHit> {
        let mut stack = Vec::with_capacity(64);
        self.raycast_with_stack(
            origin,
            dir,
            min_t,
            max_t,
            any_hit,
            cull_backface,
            &mut stack,
            accept,
        )
    }

    #[inline]
    fn finalize_hit(
        &self,
        tri_index: u32,
        origin: [f64; 3],
        dir: [f64; 3],
        t: f64,
        u: f64,
        v: f64,
    ) -> RayHit {
        RayHit {
            tri_index,
            t,
            u,
            v,
            point: [
                origin[0] + dir[0] * t,
                origin[1] + dir[1] * t,
                origin[2] + dir[2] * t,
            ],
            normal: self.triangle_normal(tri_index),
        }
    }

    /// Unfiltered raycast query matching `bvh.ts::raycast`.
    pub fn raycast(
        &self,
        origin: [f64; 3],
        dir: [f64; 3],
        min_t: Option<f64>,
        max_t: f64,
        any_hit: bool,
        cull_backface: bool,
    ) -> Option<RayHit> {
        self.raycast_filtered(origin, dir, min_t, max_t, any_hit, cull_backface, |_| true)
    }

    /// Raycast excluding up to two group ids (or triangle indices when `tri_groups` is empty).
    /// Sentinel `-1` disables exclusion for that slot.
    pub fn raycast_exclude(
        &self,
        origin: [f64; 3],
        dir: [f64; 3],
        min_t: Option<f64>,
        max_t: f64,
        any_hit: bool,
        cull_backface: bool,
        exclude_a: i32,
        exclude_b: i32,
    ) -> Option<TriBvhRayHit> {
        if exclude_a == -1 && exclude_b == -1 {
            return self.raycast(origin, dir, min_t, max_t, any_hit, cull_backface);
        }
        if self.tri_groups.is_empty() {
            self.raycast_filtered(origin, dir, min_t, max_t, any_hit, cull_backface, |t| {
                let g = t as i32;
                (exclude_a == -1 || g != exclude_a) && (exclude_b == -1 || g != exclude_b)
            })
        } else {
            let groups = &self.tri_groups;
            self.raycast_filtered(origin, dir, min_t, max_t, any_hit, cull_backface, |t| {
                let g = groups.get(t as usize).copied().unwrap_or(t as i32);
                (exclude_a == -1 || g != exclude_a) && (exclude_b == -1 || g != exclude_b)
            })
        }
    }

    /// Vectorized multi-ray query with optional per-triangle group exclusion.
    pub fn raycast_batch(
        &self,
        rays: &[RayQuery],
        tri_groups: Option<&[i32]>,
    ) -> Vec<Option<RayHit>> {
        let effective_groups = tri_groups.or_else(|| {
            if self.tri_groups.is_empty() {
                None
            } else {
                Some(self.tri_groups.as_slice())
            }
        });
        let mut stack = Vec::with_capacity(64);
        let mut out = Vec::with_capacity(rays.len());
        for ray in rays {
            let hit = match effective_groups {
                Some(groups) if ray.exclude_a >= 0 || ray.exclude_b >= 0 => {
                    let ea = ray.exclude_a;
                    let eb = ray.exclude_b;
                    self.raycast_with_stack(
                        ray.origin,
                        ray.dir,
                        ray.min_t,
                        ray.max_t,
                        ray.any_hit,
                        ray.cull_backface,
                        &mut stack,
                        |tri| {
                            let g = groups.get(tri as usize).copied().unwrap_or(-1);
                            g != ea && g != eb
                        },
                    )
                }
                _ => self.raycast_with_stack(
                    ray.origin,
                    ray.dir,
                    ray.min_t,
                    ray.max_t,
                    ray.any_hit,
                    ray.cull_backface,
                    &mut stack,
                    |_| true,
                ),
            };
            out.push(hit);
        }
        out
    }

    /// Batch visibility audit matching `packages/modeling/src/visibility-audit.ts::visibilityScene`.
    ///
    /// Returns `(exposures, seen_views)` where each exposure is `[facing, seen]` and `seen_views`
    /// has length `eyes.len()` when `record_seen` is true (else empty).
    pub fn visibility_batch(
        &self,
        tri_groups: &[i32],
        eyes: &[[f64; 3]],
        queries: &[VisibilityQuery],
        facing_cos: f64,
        record_seen: bool,
    ) -> (Vec<[u32; 2]>, Vec<u8>) {
        let groups = if tri_groups.is_empty() {
            self.tri_groups.as_slice()
        } else {
            tri_groups
        };
        let mut exposures = Vec::with_capacity(queries.len());
        let mut seen_views = if record_seen {
            vec![0u8; eyes.len()]
        } else {
            Vec::new()
        };
        let mut stack = Vec::with_capacity(64);

        for q in queries {
            let mut facing = 0u32;
            let mut seen = 0u32;
            let ea = q.exclude_a;
            let eb = q.exclude_b;
            for (v, &eye) in eyes.iter().enumerate() {
                let dx = eye[0] - q.point[0];
                let dy = eye[1] - q.point[1];
                let dz = eye[2] - q.point[2];
                let distance = (dx * dx + dy * dy + dz * dz).sqrt();
                let dir = if distance > 0.0 {
                    [dx / distance, dy / distance, dz / distance]
                } else {
                    [0.0, 0.0, 0.0]
                };
                let d1 = dir[0] * q.normal[0] + dir[1] * q.normal[1] + dir[2] * q.normal[2];
                let ok_facing = d1 >= facing_cos
                    || (q.has_other_normal
                        && (dir[0] * q.other_normal[0]
                            + dir[1] * q.other_normal[1]
                            + dir[2] * q.other_normal[2])
                            >= facing_cos);
                if !ok_facing {
                    continue;
                }
                facing += 1;
                let occluded = if groups.is_empty() {
                    self.raycast_with_stack(
                        q.point,
                        dir,
                        None,
                        distance,
                        true,
                        false,
                        &mut stack,
                        |tri| {
                            let g = tri as i32;
                            (ea == -1 || g != ea) && (eb == -1 || g != eb)
                        },
                    )
                    .is_some()
                } else {
                    self.raycast_with_stack(
                        q.point,
                        dir,
                        None,
                        distance,
                        true,
                        false,
                        &mut stack,
                        |tri| {
                            let g = groups.get(tri as usize).copied().unwrap_or(tri as i32);
                            (ea == -1 || g != ea) && (eb == -1 || g != eb)
                        },
                    )
                    .is_some()
                };
                if occluded {
                    continue;
                }
                seen += 1;
                if record_seen {
                    seen_views[v] = 1;
                }
            }
            exposures.push([facing, seen]);
        }

        (exposures, seen_views)
    }

    #[inline]
    fn box_distance(&self, node: usize, p: [f64; 3]) -> f64 {
        let base = node * 6;
        let mut s = 0.0f64;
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

    /// Closest point on triangle `t` to `p` (Ericson, Real-Time Collision Detection 5.1.5).
    #[inline]
    fn closest(&self, t: u32, px: f64, py: f64, pz: f64) -> NearestPoint {
        let tu = t as usize;
        let pos = &self.positions;
        let idx = &self.indices;
        let i0 = (idx[tu * 3] as usize) * 3;
        let i1 = (idx[tu * 3 + 1] as usize) * 3;
        let i2 = (idx[tu * 3 + 2] as usize) * 3;
        let ax = pos[i0];
        let ay = pos[i0 + 1];
        let az = pos[i0 + 2];
        let abx = pos[i1] - ax;
        let aby = pos[i1 + 1] - ay;
        let abz = pos[i1 + 2] - az;
        let acx = pos[i2] - ax;
        let acy = pos[i2 + 1] - ay;
        let acz = pos[i2 + 2] - az;
        let apx = px - ax;
        let apy = py - ay;
        let apz = pz - az;
        let d1 = abx * apx + aby * apy + abz * apz;
        let d2 = acx * apx + acy * apy + acz * apz;
        let mut u = 0.0f64;
        let mut v = 0.0f64;
        if d1 <= 0.0 && d2 <= 0.0 {
            u = 0.0;
            v = 0.0;
        } else {
            let bpx = px - (ax + abx);
            let bpy = py - (ay + aby);
            let bpz = pz - (az + abz);
            let d3 = abx * bpx + aby * bpy + abz * bpz;
            let d4 = acx * bpx + acy * bpy + acz * bpz;
            if d3 >= 0.0 && d4 <= d3 {
                u = 1.0;
                v = 0.0;
            } else {
                let vc = d1 * d4 - d3 * d2;
                if vc <= 0.0 && d1 >= 0.0 && d3 <= 0.0 {
                    u = d1 / (d1 - d3);
                    v = 0.0;
                } else {
                    let cpx = px - (ax + acx);
                    let cpy = py - (ay + acy);
                    let cpz = pz - (az + acz);
                    let d5 = abx * cpx + aby * cpy + abz * cpz;
                    let d6 = acx * cpx + acy * cpy + acz * cpz;
                    if d6 >= 0.0 && d5 <= d6 {
                        u = 0.0;
                        v = 1.0;
                    } else {
                        let vb = d5 * d2 - d1 * d6;
                        if vb <= 0.0 && d2 >= 0.0 && d6 <= 0.0 {
                            u = 0.0;
                            v = d2 / (d2 - d6);
                        } else {
                            let va = d3 * d6 - d5 * d4;
                            if va <= 0.0 && d4 - d3 >= 0.0 && d5 - d6 >= 0.0 {
                                let w = (d4 - d3) / (d4 - d3 + (d5 - d6));
                                u = 1.0 - w;
                                v = w;
                            } else {
                                let denom = va + vb + vc;
                                if denom > 0.0 {
                                    u = vb / denom;
                                    v = vc / denom;
                                }
                            }
                        }
                    }
                }
            }
        }
        let cx = ax + u * abx + v * acx;
        let cy = ay + u * aby + v * acy;
        let cz = az + u * abz + v * acz;
        let qx = cx - px;
        let qy = cy - py;
        let qz = cz - pz;
        NearestPoint {
            tri_index: t,
            u,
            v,
            dist2: qx * qx + qy * qy + qz * qz,
            point: [cx, cy, cz],
        }
    }

    fn nearest_with_stack(
        &self,
        p: [f64; 3],
        max_dist2: f64,
        stack: &mut Vec<(usize, f64)>,
        mut accept: impl FnMut(u32) -> bool,
    ) -> Option<NearestPoint> {
        if self.order.is_empty() || !finite3(p) || max_dist2.is_nan() || max_dist2 < 0.0 {
            return None;
        }
        let px = p[0];
        let py = p[1];
        let pz = p[2];
        let mut best: Option<NearestPoint> = None;
        let mut best_d2 = max_dist2;
        let mut best_tri = u32::MAX;
        stack.clear();
        stack.push((0, self.box_distance(0, p)));
        let slack = PRUNE_SLACK;
        let mut local_visits = 0u64;

        while let Some((node, distance)) = stack.pop() {
            local_visits += 1;
            if best_d2.is_finite() && distance > best_d2 + best_d2 * slack + slack {
                continue;
            }
            let c = self.child[node];
            if c < 0 {
                let start = (-1 - c) as usize;
                let end = start + (self.count[node] as usize);
                for i in start..end {
                    let t = self.order[i] as u32;
                    if !accept(t) {
                        continue;
                    }
                    let q = self.closest(t, px, py, pz);
                    if q.dist2 > max_dist2 {
                        continue;
                    }
                    if best.is_none()
                        || q.dist2 < best_d2
                        || (q.dist2 == best_d2 && t < best_tri)
                    {
                        best = Some(q);
                        best_d2 = q.dist2;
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

        self.visits.set(self.visits.get() + local_visits);
        best
    }

    /// Nearest surface point to `p` within `max_dist2` among accepted triangles.
    pub fn nearest_filtered(
        &self,
        p: [f64; 3],
        max_dist2: f64,
        accept: impl FnMut(u32) -> bool,
    ) -> Option<NearestPoint> {
        let mut stack = Vec::with_capacity(128);
        self.nearest_with_stack(p, max_dist2, &mut stack, accept)
    }

    /// Unfiltered nearest surface point within `max_dist2` (pass `f64::INFINITY` for unbounded).
    pub fn nearest(&self, p: [f64; 3], max_dist2: f64) -> Option<NearestPoint> {
        self.nearest_filtered(p, max_dist2, |_| true)
    }

    /// Vectorized nearest-point batch query.
    pub fn nearest_batch(&self, points: &[[f64; 3]], max_dist2: f64) -> Vec<Option<NearestPoint>> {
        let mut out = Vec::with_capacity(points.len());
        for &p in points {
            out.push(self.nearest(p, max_dist2));
        }
        out
    }

    /// Vectorized nearest-point batch query preferring triangles whose geometric normal has
    /// positive dot product with the per-point reference normal, falling back to unfiltered
    /// nearest when no matching triangle exists (matches `finish.ts`).
    pub fn nearest_batch_normal_aligned(
        &self,
        points: &[[f64; 3]],
        ref_normals: &[[f64; 3]],
        max_dist2: f64,
    ) -> Vec<Option<NearestPoint>> {
        let tri_count = self.triangle_count();
        let mut face_normals = Vec::with_capacity(tri_count);
        for t in 0..tri_count as u32 {
            face_normals.push(self.triangle_normal(t));
        }
        let mut out = Vec::with_capacity(points.len());
        for (i, &p) in points.iter().enumerate() {
            let rn = ref_normals.get(i).copied().unwrap_or([0.0, 0.0, 0.0]);
            let aligned = self.nearest_filtered(p, max_dist2, |t| {
                let n = face_normals[t as usize];
                n[0] * rn[0] + n[1] * rn[1] + n[2] * rn[2] > 0.0
            });
            out.push(aligned.or_else(|| self.nearest(p, max_dist2)));
        }
        out
    }

    /// Vectorized surface-nearest batch query returning closest point, distance, group id, and
    /// angle-weighted barycentric normal (matching `shrinkwrap.ts::SurfaceQuery::nearest`).
    pub fn surface_nearest_batch(&self, points: &[[f64; 3]]) -> Vec<SurfaceNearestHit> {
        let mut out = Vec::with_capacity(points.len());
        if points.is_empty() {
            return out;
        }
        if self.order.is_empty() {
            out.resize(
                points.len(),
                SurfaceNearestHit {
                    tri_index: -1,
                    group: -1,
                    dist: 0.0,
                    point: [0.0; 3],
                    normal: [0.0; 3],
                },
            );
            return out;
        }
        let (vert_normals, tri_normals) = self.surface_normals();
        let mut stack = Vec::with_capacity(128);
        for &p in points {
            let Some(nr) = self.nearest_with_stack(p, f64::INFINITY, &mut stack, |_| true) else {
                out.push(SurfaceNearestHit {
                    tri_index: -1,
                    group: -1,
                    dist: 0.0,
                    point: [0.0; 3],
                    normal: [0.0; 3],
                });
                continue;
            };
            let tri = nr.tri_index as usize;
            let ids = [
                self.indices[tri * 3] as usize,
                self.indices[tri * 3 + 1] as usize,
                self.indices[tri * 3 + 2] as usize,
            ];
            let weights = [1.0 - nr.u - nr.v, nr.u, nr.v];
            let mut point = [0.0_f64; 3];
            let mut normal = [0.0_f64; 3];
            for k in 0..3 {
                let base = ids[k] * 3;
                let w = weights[k];
                for c in 0..3 {
                    point[c] += self.positions[base + c] * w;
                    normal[c] += vert_normals[base + c] * w;
                }
            }
            let mut n = normalize(normal);
            if length(n) == 0.0 {
                n = tri_normals[tri];
            }
            let group = self.tri_groups.get(tri).copied().unwrap_or(tri as i32);
            out.push(SurfaceNearestHit {
                tri_index: tri as i32,
                group,
                dist: nr.dist2.sqrt(),
                point,
                normal: n,
            });
        }
        out
    }

    /// Maximum nearest-surface Euclidean distance across `points` (directed Hausdorff helper).
    /// Returns `0.0` when `points` is empty, and `f64::INFINITY` when the BVH has 0 triangles.
    pub fn max_nearest_dist(&self, points: &[[f64; 3]]) -> f64 {
        if points.is_empty() {
            return 0.0;
        }
        if self.order.is_empty() {
            return f64::INFINITY;
        }
        let mut worst_d2 = 0.0_f64;
        let mut stack = Vec::with_capacity(128);
        for &p in points {
            if let Some(nr) = self.nearest_with_stack(p, f64::INFINITY, &mut stack, |_| true) {
                if nr.dist2 > worst_d2 {
                    worst_d2 = nr.dist2;
                }
            }
        }
        worst_d2.sqrt()
    }
}

// ---- Unit Tests ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn unit_box_mesh(cx: f64, cy: f64, cz: f64, sx: f64, sy: f64, sz: f64) -> (Vec<f64>, Vec<u32>) {
        let hx = sx * 0.5;
        let hy = sy * 0.5;
        let hz = sz * 0.5;
        let pos = vec![
            cx - hx, cy - hy, cz - hz, // 0
            cx + hx, cy - hy, cz - hz, // 1
            cx + hx, cy + hy, cz - hz, // 2
            cx - hx, cy + hy, cz - hz, // 3
            cx - hx, cy - hy, cz + hz, // 4
            cx + hx, cy - hy, cz + hz, // 5
            cx + hx, cy + hy, cz + hz, // 6
            cx - hx, cy + hy, cz + hz, // 7
        ];
        let idx = vec![
            4, 5, 6, 4, 6, 7, // +Z
            1, 0, 3, 1, 3, 2, // -Z
            5, 1, 2, 5, 2, 6, // +X
            0, 4, 7, 0, 7, 3, // -X
            7, 6, 2, 7, 2, 3, // +Y
            0, 1, 5, 0, 5, 4, // -Y
        ];
        (pos, idx)
    }

    fn grid_scene() -> (Vec<f64>, Vec<u32>) {
        let mut pos = Vec::new();
        let mut idx = Vec::new();
        // Mix a large base slab with dense clusters of small boxes (ideal SAH test)
        let (bp, bi) = unit_box_mesh(0.0, -0.05, 0.0, 2.0, 0.05, 2.0);
        pos.extend_from_slice(&bp);
        idx.extend_from_slice(&bi);
        for ix in 0..10 {
            for iz in 0..10 {
                let base = (pos.len() / 3) as u32;
                let (p, i) = unit_box_mesh(
                    -0.9 + (ix as f64) * 0.2,
                    0.05 + ((ix + iz) % 3) as f64 * 0.04,
                    -0.9 + (iz as f64) * 0.2,
                    0.06,
                    0.06,
                    0.06,
                );
                pos.extend_from_slice(&p);
                idx.extend(i.into_iter().map(|v| v + base));
            }
        }
        (pos, idx)
    }

    #[test]
    fn validates_indices_and_non_finite_positions() {
        let tri = vec![0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0];
        assert!(TriangleBvh::new(tri.clone(), vec![0, 1, 7], false).is_err());
        let nan_tri = vec![0.0, 0.0, 0.0, 1.0, 0.0, 0.0, f64::NAN, 1.0, 0.0];
        assert!(TriangleBvh::new(nan_tri, vec![0, 1, 2], false).is_err());

        let bvh = TriangleBvh::new(tri, vec![0, 1, 2], false).unwrap();
        assert!(bvh.nearest([f64::NAN, 0.0, 0.0], f64::INFINITY).is_none());
        assert!(bvh.nearest([0.0, f64::INFINITY, 0.0], f64::INFINITY).is_none());
    }

    #[test]
    fn ray_on_surface_and_above_surface() {
        let bvh = TriangleBvh::from_flat_triangles(
            &[0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0],
            false,
        )
        .unwrap();
        let up = bvh.raycast([0.2, 0.2, 0.0], [0.0, 0.0, 1.0], None, 10.0, false, false).unwrap();
        let down = bvh.raycast([0.2, 0.2, 0.0], [0.0, 0.0, -1.0], None, 10.0, false, false).unwrap();
        assert_eq!(up.t, 0.0);
        assert_eq!(down.t, 0.0);

        // min_t = Some(0.0) excludes t == 0 (strict >)
        assert!(bvh.raycast([0.2, 0.2, 0.0], [0.0, 0.0, 1.0], Some(0.0), 10.0, false, false).is_none());

        let hit = bvh.raycast([0.2, 0.2, 1.0], [0.0, 0.0, -1.0], None, 10.0, false, false).unwrap();
        assert!((hit.t - 1.0).abs() < 1e-12);
        assert!((hit.u - 0.2).abs() < 1e-12);
        assert!((hit.v - 0.2).abs() < 1e-12);
        assert!((hit.point[2] - 0.0).abs() < 1e-12);
        assert_eq!(hit.normal, [0.0, 0.0, 1.0]);

        // Backface culling: triangle normal is +Z, ray going +Z hits back face, -Z hits front face
        assert!(bvh.raycast([0.2, 0.2, -1.0], [0.0, 0.0, 1.0], None, 10.0, false, true).is_none());
        let front = bvh.raycast([0.2, 0.2, 1.0], [0.0, 0.0, -1.0], None, 10.0, false, true);
        assert!(front.is_some());
    }

    #[test]
    fn sah_and_median_trees_answer_identically_with_fewer_visits() {
        let (pos, idx) = grid_scene();
        let sah = TriangleBvh::new(pos.clone(), idx.clone(), false).unwrap();
        let median = TriangleBvh::new(pos, idx, true).unwrap();

        let count = 600usize;
        for i in 0..count {
            let a = ((i as f64) * 2.399963) % (2.0 * std::f64::consts::PI);
            let z = 1.0 - (2.0 * ((i as f64) + 0.5)) / (count as f64);
            let r = (1.0 - z * z).max(0.0).sqrt();
            let o = [2.0 * r * a.cos(), 2.0 * z, 2.0 * r * a.sin()];
            let tx = (((i * 37) % 101) as f64 / 101.0) * 1.8 - 0.9;
            let ty = (((i * 53) % 97) as f64 / 97.0) * 0.2 - 0.08;
            let tz = (((i * 71) % 89) as f64 / 89.0) * 1.8 - 0.9;
            let dx = tx - o[0];
            let dy = ty - o[1];
            let dz = tz - o[2];
            let l = (dx * dx + dy * dy + dz * dz).sqrt();
            let d = [dx / l, dy / l, dz / l];

            assert_eq!(
                sah.raycast(o, d, None, 10.0, false, false),
                median.raycast(o, d, None, 10.0, false, false),
            );
            assert_eq!(
                sah.raycast(o, d, None, f64::INFINITY, false, false),
                sah.raycast(o, d, None, 10.0, false, false),
            );
            assert_eq!(
                sah.raycast(o, d, None, 10.0, true, false).is_some(),
                median.raycast(o, d, None, 10.0, true, false).is_some(),
            );
            if i < 200 {
                assert_eq!(
                    sah.nearest(o, f64::INFINITY),
                    median.nearest(o, f64::INFINITY),
                );
            }
        }
        assert!(
            sah.visits() < median.visits(),
            "expected SAH visits ({}) < median visits ({})",
            sah.visits(),
            median.visits(),
        );
    }

    #[test]
    fn tie_breaks_by_lowest_triangle_index_and_batch_matches_single() {
        let (pos, idx) = unit_box_mesh(0.0, 0.0, 0.0, 1.0, 1.0, 1.0);
        let bvh = TriangleBvh::new(pos, idx, false).unwrap();

        // Shared corner vertex (0.5, 0.5, 0.5) belongs to triangles 0 (+Z), 1 (+Z), 4 (+X), 7 (+X), 8 (+Y), ...
        let nr = bvh.nearest([0.5, 0.5, 0.5], f64::INFINITY).unwrap();
        assert_eq!(nr.tri_index, 0);
        assert!(nr.dist2 < 1e-24);

        // Max dist2 cutoff
        assert!(bvh.nearest([2.0, 0.0, 0.0], 1.0).is_none());
        let within = bvh.nearest([2.0, 0.0, 0.0], 3.0).unwrap();
        assert!((within.dist2 - 2.25).abs() < 1e-12);

        // Batch raycast with group exclusion
        let groups: Vec<i32> = (0..12).map(|t| t / 2).collect();
        let rays = vec![
            RayQuery {
                origin: [0.0, 0.0, 2.0],
                dir: [0.0, 0.0, -1.0],
                min_t: None,
                max_t: 10.0,
                any_hit: false,
                cull_backface: false,
                exclude_a: -1,
                exclude_b: -1,
            },
            RayQuery {
                origin: [0.0, 0.0, 2.0],
                dir: [0.0, 0.0, -1.0],
                min_t: None,
                max_t: 10.0,
                any_hit: false,
                cull_backface: false,
                exclude_a: 0, // exclude +Z face (tris 0, 1)
                exclude_b: -1,
            },
        ];
        let hits = bvh.raycast_batch(&rays, Some(&groups));
        assert!((hits[0].unwrap().t - 1.5).abs() < 1e-12);
        assert!((hits[1].unwrap().t - 2.5).abs() < 1e-12);
    }

    #[test]
    fn group_exclude_visibility_surface_nearest_and_max_dist() {
        let (pos, idx) = unit_box_mesh(0.0, 0.0, 0.0, 1.0, 1.0, 1.0);
        let mut bvh = TriangleBvh::new(pos, idx, false).unwrap();
        let groups: Vec<i32> = (0..12).map(|t| t / 2).collect();

        // Without groups set, raycast_exclude excludes by triangle index
        let h_no_grp = bvh
            .raycast_exclude([0.0, 0.0, 2.0], [0.0, 0.0, -1.0], None, 10.0, false, false, 0, 1)
            .unwrap();
        assert!((h_no_grp.t - 2.5).abs() < 1e-12);

        // With groups set, raycast_exclude excludes by group id
        bvh.set_groups(groups.clone());
        assert_eq!(bvh.groups(), groups.as_slice());
        let h_grp = bvh
            .raycast_exclude([0.0, 0.0, 2.0], [0.0, 0.0, -1.0], None, 10.0, false, false, 0, -1)
            .unwrap();
        assert!((h_grp.t - 2.5).abs() < 1e-12);
        // Excluding both +Z (group 0) and -Z (group 1) misses completely
        assert!(bvh
            .raycast_exclude([0.0, 0.0, 2.0], [0.0, 0.0, -1.0], None, 10.0, false, false, 0, 1)
            .is_none());

        // Visibility batch: +Z face center seen from +Z eye, occluded from -Z eye
        let eyes = [[0.0, 0.0, 5.0], [0.0, 0.0, -5.0], [5.0, 0.0, 0.0]];
        let queries = [
            VisibilityQuery {
                point: [0.0, 0.0, 0.5],
                normal: [0.0, 0.0, 1.0],
                other_normal: [0.0, 0.0, 0.0],
                exclude_a: 0,
                exclude_b: -1,
                has_other_normal: false,
            },
            // Seam point on +Z/+X edge sees both +Z and +X eyes
            VisibilityQuery {
                point: [0.5, 0.0, 0.5],
                normal: [0.0, 0.0, 1.0],
                other_normal: [1.0, 0.0, 0.0],
                exclude_a: 0,
                exclude_b: 2,
                has_other_normal: true,
            },
        ];
        let (exposures, seen_views) = bvh.visibility_batch(&[], &eyes, &queries, 0.15, true);
        assert_eq!(exposures[0], [1, 1]);
        assert_eq!(exposures[1], [2, 2]);
        assert_eq!(seen_views, vec![1, 0, 1]);

        // Surface nearest batch: corner (0.5, 0.5, 0.5) has angle-weighted normal along (1, 1, 1)/sqrt(3)
        let hits = bvh.surface_nearest_batch(&[[0.5, 0.5, 0.5], [0.0, 0.0, 2.0]]);
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[0].tri_index, 0);
        assert_eq!(hits[0].group, 0);
        assert!(hits[0].dist < 1e-12);
        let inv_sqrt3 = 1.0 / 3.0_f64.sqrt();
        for c in 0..3 {
            assert!((hits[0].normal[c] - inv_sqrt3).abs() < 1e-12);
        }
        assert!((hits[1].dist - 1.5).abs() < 1e-12);
        assert!((hits[1].point[2] - 0.5).abs() < 1e-12);
        assert!((hits[1].normal[2] - 1.0).abs() < 1e-12);

        // Max nearest dist
        let max_d = bvh.max_nearest_dist(&[[0.0, 0.0, 2.0], [0.0, 0.0, 1.0]]);
        assert!((max_d - 1.5).abs() < 1e-12);
        assert_eq!(bvh.max_nearest_dist(&[]), 0.0);
        let empty = TriangleBvh::new(Vec::new(), Vec::new(), false).unwrap();
        assert!(empty.max_nearest_dist(&[[0.0, 0.0, 0.0]]).is_infinite());
    }
}
