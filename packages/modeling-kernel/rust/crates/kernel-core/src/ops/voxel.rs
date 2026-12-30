//! Narrow-band signed distance grids (`FXSD` v1) and multi-sheet manifold Surface Nets
//! with dual-contouring sharp Hermite placement.
//! Powers `voxel.fromMesh`, `voxel.toMesh`, `voxel.union`, `voxel.offset`, and `voxel.fillHoles`.

use std::collections::{BTreeMap, HashMap, HashSet};

use crate::error::KernelError;
use crate::mesh::geom::{cross, dot, length, sub, Vec3};
use crate::mesh::rewrite::triangulate_loop;
use crate::mesh::EditMesh;
use crate::ops::primitives::Attribution;

pub const SDF_MAGIC: u32 = 0x4453_5846; // 'FXSD'
pub const SDF_VERSION: u32 = 1;
pub const SDF_HEADER: usize = 56;
pub const MAX_SDF_SAMPLES: usize = 1 << 24;

/// Lattice phase in voxels so authored geometry on round multiples of `h` does not sit on samples.
const PHASE: f64 = 0.381_966_011_250_105_1;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VoxelSign {
    Winding = 0,
    Parity = 1,
}

#[derive(Debug, Clone)]
pub struct SdfGrid {
    pub origin: Vec3,
    pub voxel_size: f64,
    pub dims: [u32; 3],
    pub band: u32,
    pub values: Vec<f64>,
    pub nearest: Vec<i32>,
}

impl SdfGrid {
    pub fn encode(&self) -> Vec<u8> {
        let n = self.values.len();
        let mut out = vec![0u8; SDF_HEADER + n * 12];
        out[0..4].copy_from_slice(&SDF_MAGIC.to_le_bytes());
        out[4..8].copy_from_slice(&SDF_VERSION.to_le_bytes());
        out[8..12].copy_from_slice(&self.dims[0].to_le_bytes());
        out[12..16].copy_from_slice(&self.dims[1].to_le_bytes());
        out[16..20].copy_from_slice(&self.dims[2].to_le_bytes());
        out[20..24].copy_from_slice(&self.band.to_le_bytes());
        out[24..32].copy_from_slice(&self.origin[0].to_le_bytes());
        out[32..40].copy_from_slice(&self.origin[1].to_le_bytes());
        out[40..48].copy_from_slice(&self.origin[2].to_le_bytes());
        out[48..56].copy_from_slice(&self.voxel_size.to_le_bytes());
        for (i, &v) in self.values.iter().enumerate() {
            let off = SDF_HEADER + i * 8;
            out[off..off + 8].copy_from_slice(&v.to_le_bytes());
        }
        let n_base = SDF_HEADER + n * 8;
        for (i, &idx) in self.nearest.iter().enumerate() {
            let off = n_base + i * 4;
            out[off..off + 4].copy_from_slice(&idx.to_le_bytes());
        }
        out
    }

    pub fn decode(bytes: &[u8]) -> Result<Self, KernelError> {
        if bytes.len() < SDF_HEADER {
            return Err(KernelError::invalid_value("sdf", "FXSD buffer too short"));
        }
        let magic = u32::from_le_bytes(bytes[0..4].try_into().unwrap());
        let ver = u32::from_le_bytes(bytes[4..8].try_into().unwrap());
        if magic != SDF_MAGIC || ver != SDF_VERSION {
            return Err(KernelError::invalid_value(
                "sdf",
                "invalid FXSD magic or version",
            ));
        }
        let dims = [
            u32::from_le_bytes(bytes[8..12].try_into().unwrap()),
            u32::from_le_bytes(bytes[12..16].try_into().unwrap()),
            u32::from_le_bytes(bytes[16..20].try_into().unwrap()),
        ];
        let n = (dims[0] as usize)
            .saturating_mul(dims[1] as usize)
            .saturating_mul(dims[2] as usize);
        if dims.iter().any(|&d| d < 2) || n > MAX_SDF_SAMPLES || bytes.len() != SDF_HEADER + n * 12
        {
            return Err(KernelError::invalid_value("sdf", "invalid FXSD dimensions"));
        }
        let band = u32::from_le_bytes(bytes[20..24].try_into().unwrap());
        let origin = [
            f64::from_le_bytes(bytes[24..32].try_into().unwrap()),
            f64::from_le_bytes(bytes[32..40].try_into().unwrap()),
            f64::from_le_bytes(bytes[40..48].try_into().unwrap()),
        ];
        let voxel_size = f64::from_le_bytes(bytes[48..56].try_into().unwrap());
        let mut values = Vec::with_capacity(n);
        for i in 0..n {
            let off = SDF_HEADER + i * 8;
            values.push(f64::from_le_bytes(bytes[off..off + 8].try_into().unwrap()));
        }
        let n_base = SDF_HEADER + n * 8;
        let mut nearest = Vec::with_capacity(n);
        for i in 0..n {
            let off = n_base + i * 4;
            nearest.push(i32::from_le_bytes(bytes[off..off + 4].try_into().unwrap()));
        }
        Ok(Self {
            origin,
            voxel_size,
            dims,
            band,
            values,
            nearest,
        })
    }

    pub fn sample(&self, values: &[f64], p: Vec3) -> f64 {
        let [nx, ny, nz] = [
            self.dims[0] as usize,
            self.dims[1] as usize,
            self.dims[2] as usize,
        ];
        let fx = ((p[0] - self.origin[0]) / self.voxel_size).clamp(0.0, (nx - 1) as f64);
        let fy = ((p[1] - self.origin[1]) / self.voxel_size).clamp(0.0, (ny - 1) as f64);
        let fz = ((p[2] - self.origin[2]) / self.voxel_size).clamp(0.0, (nz - 1) as f64);
        let i = (fx.floor() as usize).min(nx - 2);
        let j = (fy.floor() as usize).min(ny - 2);
        let k = (fz.floor() as usize).min(nz - 2);
        let u = fx - (i as f64);
        let v = fy - (j as f64);
        let w = fz - (k as f64);
        let at = |a: usize, b: usize, c: usize| values[i + a + nx * (j + b + ny * (k + c))];
        let x00 = at(0, 0, 0) * (1.0 - u) + at(1, 0, 0) * u;
        let x10 = at(0, 1, 0) * (1.0 - u) + at(1, 1, 0) * u;
        let x01 = at(0, 0, 1) * (1.0 - u) + at(1, 0, 1) * u;
        let x11 = at(0, 1, 1) * (1.0 - u) + at(1, 1, 1) * u;
        (x00 * (1.0 - v) + x10 * v) * (1.0 - w) + (x01 * (1.0 - v) + x11 * v) * w
    }
}

fn spend_work(spent: &mut f64, budget: f64, units: usize) -> Result<(), KernelError> {
    *spent += units as f64;
    if *spent > budget {
        return Err(KernelError::precondition(
            "work-budget",
            format!("work:{}:budget:{budget}", *spent as u64),
        ));
    }
    Ok(())
}

// ---- Exact Shewchuk orient2d (floating-point filter + expansion fallback) ----

#[inline]
fn two_sum(a: f64, b: f64) -> (f64, f64) {
    let x = a + b;
    let bvirt = x - a;
    let avirt = x - bvirt;
    let bround = b - bvirt;
    let around = a - avirt;
    (x, around + bround)
}

#[inline]
fn two_diff(a: f64, b: f64) -> (f64, f64) {
    let x = a - b;
    let bvirt = a - x;
    let avirt = x + bvirt;
    let bround = bvirt - b;
    let around = a - avirt;
    (x, around + bround)
}

#[inline]
fn split_f64(a: f64) -> (f64, f64) {
    const SPLITTER: f64 = 134_217_729.0; // 2^27 + 1
    let c = SPLITTER * a;
    let abig = c - a;
    let ahi = c - abig;
    let alo = a - ahi;
    (ahi, alo)
}

#[inline]
fn two_product(a: f64, b: f64) -> (f64, f64) {
    let x = a * b;
    let (ahi, alo) = split_f64(a);
    let (bhi, blo) = split_f64(b);
    let err1 = x - (ahi * bhi);
    let err2 = err1 - (alo * bhi);
    let err3 = err2 - (ahi * blo);
    let y = (alo * blo) - err3;
    (x, y)
}

fn grow_expansion(e: &[f64], b: f64) -> Vec<f64> {
    let mut out = Vec::with_capacity(e.len() + 1);
    let mut q = b;
    for &en in e {
        let (new_q, hh) = two_sum(q, en);
        q = new_q;
        if hh != 0.0 {
            out.push(hh);
        }
    }
    if q != 0.0 || out.is_empty() {
        out.push(q);
    }
    out
}

fn expansion_sum(e: &[f64], f: &[f64]) -> Vec<f64> {
    let mut h = e.to_vec();
    for &v in f {
        h = grow_expansion(&h, v);
    }
    h
}

fn two_diff_two_product(a: f64, b: f64, c: f64, d: f64) -> Vec<f64> {
    let (ab_hi, ab_lo) = two_diff(a, b);
    let (cd_hi, cd_lo) = two_diff(c, d);
    let (p1_hi, p1_lo) = two_product(ab_hi, cd_hi);
    let (p2_hi, p2_lo) = two_product(ab_hi, cd_lo);
    let (p3_hi, p3_lo) = two_product(ab_lo, cd_hi);
    let (p4_hi, p4_lo) = two_product(ab_lo, cd_lo);
    let mut s = vec![p1_lo, p1_hi];
    s = expansion_sum(&s, &[p2_lo, p2_hi]);
    s = expansion_sum(&s, &[p3_lo, p3_hi]);
    expansion_sum(&s, &[p4_lo, p4_hi])
}

fn orient2d(ax: f64, ay: f64, bx: f64, by: f64, cx: f64, cy: f64) -> f64 {
    const EPSILON: f64 = 1.110_223_024_625_156_5e-16;
    const CCW_ERR_BOUND: f64 = (3.0 + 16.0 * EPSILON) * EPSILON;
    let left = (ax - cx) * (by - cy);
    let right = (ay - cy) * (bx - cx);
    let det = left - right;
    if det.abs() > CCW_ERR_BOUND * (left.abs() + right.abs()) {
        return det;
    }
    if (ax == cx && bx == cx)
        || (ay == cy && by == cy)
        || (ax == cx && ay == cy)
        || (bx == cx && by == cy)
        || (ax == bx && ay == by)
    {
        return 0.0;
    }
    let l = two_diff_two_product(ax, cx, by, cy);
    let r: Vec<f64> = two_diff_two_product(ay, cy, bx, cx)
        .into_iter()
        .map(|v| -v)
        .collect();
    let diff = expansion_sum(&l, &r);
    let exact: f64 = diff.iter().copied().sum();
    if exact == 0.0 {
        0.0
    } else if exact > 0.0 {
        det.abs().max(f64::MIN_POSITIVE)
    } else {
        -det.abs().max(f64::MIN_POSITIVE)
    }
}

// ---- Geometry helpers ----

/// Squared distance from point `p` to triangle `(a, b, c)` (Ericson 5.1.5) using exact
/// barycentric combination matching `mesh-query.ts::settle`.
#[inline]
fn settle_dist2(p: Vec3, a: Vec3, b: Vec3, c: Vec3, u: f64, v: f64, w: f64) -> f64 {
    let qx = a[0] * u + b[0] * v + c[0] * w;
    let qy = a[1] * u + b[1] * v + c[1] * w;
    let qz = a[2] * u + b[2] * v + c[2] * w;
    let dx = p[0] - qx;
    let dy = p[1] - qy;
    let dz = p[2] - qz;
    dx * dx + dy * dy + dz * dz
}

fn triangle_distance2(p: Vec3, a: Vec3, b: Vec3, c: Vec3) -> f64 {
    let ab = sub(b, a);
    let ac = sub(c, a);
    let ap = sub(p, a);
    let d1 = dot(ab, ap);
    let d2 = dot(ac, ap);
    if d1 <= 0.0 && d2 <= 0.0 {
        return settle_dist2(p, a, b, c, 1.0, 0.0, 0.0);
    }
    let bp = sub(p, b);
    let d3 = dot(ab, bp);
    let d4 = dot(ac, bp);
    if d3 >= 0.0 && d4 <= d3 {
        return settle_dist2(p, a, b, c, 0.0, 1.0, 0.0);
    }
    let vc = d1 * d4 - d3 * d2;
    if vc <= 0.0 && d1 >= 0.0 && d3 <= 0.0 {
        let v = d1 / (d1 - d3);
        return settle_dist2(p, a, b, c, 1.0 - v, v, 0.0);
    }
    let cp = sub(p, c);
    let d5 = dot(ab, cp);
    let d6 = dot(ac, cp);
    if d6 >= 0.0 && d5 <= d6 {
        return settle_dist2(p, a, b, c, 0.0, 0.0, 1.0);
    }
    let vb = d5 * d2 - d1 * d6;
    if vb <= 0.0 && d2 >= 0.0 && d6 <= 0.0 {
        let w = d2 / (d2 - d6);
        return settle_dist2(p, a, b, c, 1.0 - w, 0.0, w);
    }
    let va = d3 * d6 - d5 * d4;
    if va <= 0.0 && (d4 - d3) >= 0.0 && (d5 - d6) >= 0.0 {
        let w = (d4 - d3) / ((d4 - d3) + (d5 - d6));
        return settle_dist2(p, a, b, c, 0.0, 1.0 - w, w);
    }
    let denom = 1.0 / (va + vb + vc);
    let v = vb * denom;
    let w = vc * denom;
    settle_dist2(p, a, b, c, 1.0 - v - w, v, w)
}

fn segment_triangle(a: Vec3, b: Vec3, p: Vec3, q: Vec3, r: Vec3) -> Option<f64> {
    let d = sub(b, a);
    let e1 = sub(q, p);
    let e2 = sub(r, p);
    let h = cross(d, e2);
    let det = dot(e1, h);
    if det == 0.0 {
        return None;
    }
    let inv = 1.0 / det;
    let s = sub(a, p);
    let u = dot(s, h) * inv;
    if !(0.0..=1.0).contains(&u) {
        return None;
    }
    let k = cross(s, e1);
    let v = dot(d, k) * inv;
    if v < 0.0 || u + v > 1.0 {
        return None;
    }
    let t = dot(e2, k) * inv;
    if (0.0..=1.0).contains(&t) {
        Some(t)
    } else {
        None
    }
}

/// Jacobi eigensolver for 3x3 symmetric PSD QEF system with relative singular-value cutoff.
fn solve_symmetric_3x3(mut a: [f64; 9], rhs: [f64; 3], relative_cutoff: f64) -> ([f64; 3], usize) {
    let mut v = [1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0];
    for _sweep in 0..64 {
        let mut off = 0.0;
        let mut diag = 0.0;
        for p in 0..3 {
            diag += a[p * 3 + p].abs();
            for q in (p + 1)..3 {
                off += a[p * 3 + q].abs();
            }
        }
        if off <= 1e-15 * diag || off < 1e-300 {
            break;
        }
        for p in 0..3 {
            for q in (p + 1)..3 {
                let apq = a[p * 3 + q];
                if apq.abs() < 1e-300 {
                    continue;
                }
                let theta = (a[q * 3 + q] - a[p * 3 + p]) / (2.0 * apq);
                let sign = if theta < 0.0 { -1.0 } else { 1.0 };
                let t = sign / (theta.abs() + (theta * theta + 1.0).sqrt());
                let c = 1.0 / (t * t + 1.0).sqrt();
                let s = t * c;
                for k in 0..3 {
                    let akp = a[k * 3 + p];
                    let akq = a[k * 3 + q];
                    a[k * 3 + p] = c * akp - s * akq;
                    a[k * 3 + q] = s * akp + c * akq;
                }
                for k in 0..3 {
                    let apk = a[p * 3 + k];
                    let aqk = a[q * 3 + k];
                    a[p * 3 + k] = c * apk - s * aqk;
                    a[q * 3 + k] = s * apk + c * aqk;
                }
                for k in 0..3 {
                    let vkp = v[k * 3 + p];
                    let vkq = v[k * 3 + q];
                    v[k * 3 + p] = c * vkp - s * vkq;
                    v[k * 3 + q] = s * vkp + c * vkq;
                }
            }
        }
    }
    let largest = a[0].abs().max(a[4].abs()).max(a[8].abs());
    let cutoff = largest * relative_cutoff;
    let mut x = [0.0; 3];
    let mut rank = 0usize;
    for k in 0..3 {
        let lambda = a[k * 3 + k];
        if lambda.abs() <= cutoff || lambda == 0.0 {
            continue;
        }
        rank += 1;
        let proj = v[k] * rhs[0] + v[3 + k] * rhs[1] + v[6 + k] * rhs[2];
        let coeff = proj / lambda;
        x[0] += coeff * v[k];
        x[1] += coeff * v[3 + k];
        x[2] += coeff * v[6 + k];
    }
    (x, rank)
}

fn soup_volume(points: &[Vec3], corners: &[usize]) -> f64 {
    let mut vol = 0.0;
    for tri in corners.chunks_exact(3) {
        let a = points[tri[0]];
        let b = points[tri[1]];
        let c = points[tri[2]];
        vol += dot(a, cross(b, c));
    }
    vol / 6.0
}

fn mesh_closed_volume(mesh: &EditMesh) -> f64 {
    let mut vol = 0.0;
    for f in mesh.faces() {
        let vs = mesh.face_vertices(f);
        if vs.len() < 3 {
            continue;
        }
        let a = mesh.position(vs[0]);
        for i in 1..vs.len().saturating_sub(1) {
            vol += dot(a, cross(mesh.position(vs[i]), mesh.position(vs[i + 1])));
        }
    }
    vol / 6.0
}

// ---- Triangle Soup & Union Operands ----

struct Soup {
    points: Vec<Vec3>,
    corners: Vec<usize>,
    /// Source face id for each triangle.
    face: Vec<i32>,
}

fn soup_of(mesh: &EditMesh, faces: &[i32]) -> Soup {
    let vhw = mesh.vertex_high_water.max(0) as usize;
    let mut points = vec![[0.0; 3]; vhw];
    for v in mesh.vertices() {
        points[v as usize] = mesh.position(v);
    }
    let mut corners = Vec::new();
    let mut face = Vec::new();
    for &f in faces {
        if !mesh.is_face_alive(f) {
            continue;
        }
        let vs = mesh.face_vertices(f);
        if vs.len() < 3 {
            continue;
        }
        let pts: Vec<Vec3> = vs.iter().map(|&v| points[v as usize]).collect();
        if let Some(indices) = triangulate_loop(&pts) {
            for tri in indices.chunks_exact(3) {
                corners.push(vs[tri[0]] as usize);
                corners.push(vs[tri[1]] as usize);
                corners.push(vs[tri[2]] as usize);
                face.push(f);
            }
        } else {
            for i in 1..vs.len().saturating_sub(1) {
                corners.push(vs[0] as usize);
                corners.push(vs[i] as usize);
                corners.push(vs[i + 1] as usize);
                face.push(f);
            }
        }
    }
    Soup {
        points,
        corners,
        face,
    }
}

fn vertex_parts(mesh: &EditMesh, faces: &[i32]) -> Vec<Vec<i32>> {
    let vhw = mesh.vertex_high_water.max(0) as usize;
    let mut parent: Vec<usize> = (0..vhw).collect();
    let find = |parent: &mut [usize], mut v: usize| -> usize {
        let mut r = v;
        while parent[r] != r {
            r = parent[r];
        }
        while parent[v] != r {
            let next = parent[v];
            parent[v] = r;
            v = next;
        }
        r
    };
    for &f in faces {
        if !mesh.is_face_alive(f) {
            continue;
        }
        let vs = mesh.face_vertices(f);
        if vs.is_empty() {
            continue;
        }
        let v0 = vs[0] as usize;
        for &v in &vs[1..] {
            let a = find(&mut parent, v0);
            let b = find(&mut parent, v as usize);
            if a != b {
                parent[a.max(b)] = a.min(b);
            }
        }
    }
    let mut groups: BTreeMap<usize, Vec<i32>> = BTreeMap::new();
    for &f in faces {
        if !mesh.is_face_alive(f) {
            continue;
        }
        let vs = mesh.face_vertices(f);
        if vs.is_empty() {
            continue;
        }
        let root = find(&mut parent, vs[0] as usize);
        groups.entry(root).or_default().push(f);
    }
    let mut out: Vec<Vec<i32>> = groups.into_values().collect();
    for g in &mut out {
        g.sort_unstable();
    }
    out.sort_by_key(|g| g[0]);
    out
}

fn union_operands(
    soup: &Soup,
    groups: &[Vec<i32>],
    face_tris: &HashMap<i32, Vec<usize>>,
) -> Vec<Vec<i32>> {
    struct Fact {
        volume: f64,
        lo: Vec3,
        hi: Vec3,
    }
    let facts: Vec<Fact> = groups
        .iter()
        .map(|group| {
            let mut corners = Vec::new();
            let mut lo = [f64::INFINITY; 3];
            let mut hi = [f64::NEG_INFINITY; 3];
            for &f in group {
                if let Some(ts) = face_tris.get(&f) {
                    for &t in ts {
                        for k in 0..3 {
                            let v = soup.corners[t * 3 + k];
                            corners.push(v);
                            let p = soup.points[v];
                            for c in 0..3 {
                                lo[c] = lo[c].min(p[c]);
                                hi[c] = hi[c].max(p[c]);
                            }
                        }
                    }
                }
            }
            Fact {
                volume: soup_volume(&soup.points, &corners),
                lo,
                hi,
            }
        })
        .collect();
    let holds = |outer: usize, inner: usize| {
        (0..3).all(|c| facts[outer].lo[c] <= facts[inner].lo[c] && facts[outer].hi[c] >= facts[inner].hi[c])
    };
    let size = |g: usize| {
        (facts[g].hi[0] - facts[g].lo[0])
            * (facts[g].hi[1] - facts[g].lo[1])
            * (facts[g].hi[2] - facts[g].lo[2])
    };
    let mut owner: Vec<usize> = (0..groups.len()).collect();
    for (g, fact) in facts.iter().enumerate() {
        if !(fact.volume < 0.0) {
            continue;
        }
        let mut best: Option<usize> = None;
        for (o, other) in facts.iter().enumerate() {
            if o == g || !(other.volume > 0.0) || !holds(o, g) {
                continue;
            }
            if best.map_or(true, |b| size(o) < size(b)) {
                best = Some(o);
            }
        }
        if let Some(b) = best {
            owner[g] = b;
        }
    }
    let mut out: BTreeMap<usize, Vec<i32>> = BTreeMap::new();
    for (g, group) in groups.iter().enumerate() {
        out.entry(owner[g]).or_default().extend_from_slice(group);
    }
    out.into_values()
        .map(|mut fs| {
            fs.sort_unstable();
            fs
        })
        .collect()
}

// ---- Dipole Winding Number Tree ----

struct WindingNode {
    center: Vec3,
    area: Vec3,
    radius: f64,
    left: i32,
    right: i32,
    first: i32,
    last: i32,
}

struct WindingTree<'a> {
    soup: &'a Soup,
    nodes: Vec<WindingNode>,
    order: Vec<usize>,
}

impl<'a> WindingTree<'a> {
    const BETA: f64 = 3.0;
    const LEAF: usize = 8;

    fn new(soup: &'a Soup, tris: &[usize]) -> Self {
        let mut tree = Self {
            soup,
            nodes: Vec::new(),
            order: tris.to_vec(),
        };
        if !tris.is_empty() {
            let n = tree.order.len();
            tree.build(0, n);
        }
        tree
    }

    #[inline]
    fn corner(&self, t: usize, k: usize) -> Vec3 {
        self.soup.points[self.soup.corners[t * 3 + k]]
    }

    fn build(&mut self, first: usize, last: usize) -> i32 {
        let index = self.nodes.len();
        let mut area = [0.0; 3];
        let mut center = [0.0; 3];
        let mut mean = [0.0; 3];
        let mut total = 0.0;
        let mut lo = [f64::INFINITY; 3];
        let mut hi = [f64::NEG_INFINITY; 3];
        for i in first..last {
            let t = self.order[i];
            let a = self.corner(t, 0);
            let b = self.corner(t, 1);
            let c = self.corner(t, 2);
            let ab = sub(b, a);
            let ac = sub(c, a);
            let n = [
                (ab[1] * ac[2] - ab[2] * ac[1]) * 0.5,
                (ab[2] * ac[0] - ab[0] * ac[2]) * 0.5,
                (ab[0] * ac[1] - ab[1] * ac[0]) * 0.5,
            ];
            let len = length(n);
            for d in 0..3 {
                area[d] += n[d];
                let cent = (a[d] + b[d] + c[d]) / 3.0;
                center[d] += cent * len;
                mean[d] += cent;
                lo[d] = lo[d].min(a[d]).min(b[d]).min(c[d]);
                hi[d] = hi[d].max(a[d]).max(b[d]).max(c[d]);
            }
            total += len;
        }
        let count = last - first;
        for d in 0..3 {
            center[d] = if total > 0.0 {
                center[d] / total
            } else {
                mean[d] / (count as f64)
            };
        }
        let mut radius = 0.0f64;
        for i in first..last {
            let t = self.order[i];
            for k in 0..3 {
                let d = length(sub(self.corner(t, k), center));
                if d > radius {
                    radius = d;
                }
            }
        }
        self.nodes.push(WindingNode {
            center,
            area,
            radius,
            left: -1,
            right: -1,
            first: first as i32,
            last: last as i32,
        });
        if count <= Self::LEAF {
            return index as i32;
        }
        let ext = [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]];
        let axis = if ext[0] >= ext[1] && ext[0] >= ext[2] {
            0
        } else if ext[1] >= ext[2] {
            1
        } else {
            2
        };
        let mut slice: Vec<(f64, usize)> = self.order[first..last]
            .iter()
            .map(|&t| {
                let key = (self.corner(t, 0)[axis]
                    + self.corner(t, 1)[axis]
                    + self.corner(t, 2)[axis])
                    / 3.0;
                (key, t)
            })
            .collect();
        slice.sort_by(|x, y| x.0.total_cmp(&y.0).then_with(|| x.1.cmp(&y.1)));
        for (i, &(_, t)) in slice.iter().enumerate() {
            self.order[first + i] = t;
        }
        let mid = first + (count >> 1);
        let left = self.build(first, mid);
        let right = self.build(mid, last);
        self.nodes[index] = WindingNode {
            center,
            area,
            radius,
            left,
            right,
            first: -1,
            last: -1,
        };
        index as i32
    }

    fn at(&self, p: Vec3) -> (f64, usize) {
        if self.nodes.is_empty() {
            return (0.0, 0);
        }
        let mut total = 0.0;
        let mut visits = 0usize;
        let mut stack = Vec::with_capacity(64);
        stack.push(0usize);
        while let Some(ni) = stack.pop() {
            let node = &self.nodes[ni];
            visits += 1;
            let dx = node.center[0] - p[0];
            let dy = node.center[1] - p[1];
            let dz = node.center[2] - p[2];
            let dist = (dx * dx + dy * dy + dz * dz).sqrt();
            if dist > Self::BETA * node.radius && dist > 0.0 {
                total += (node.area[0] * dx + node.area[1] * dy + node.area[2] * dz)
                    / (dist * dist * dist);
                continue;
            }
            if node.first < 0 {
                stack.push(node.right as usize);
                stack.push(node.left as usize);
                continue;
            }
            for i in (node.first as usize)..(node.last as usize) {
                let t = self.order[i];
                let a = sub(self.corner(t, 0), p);
                let b = sub(self.corner(t, 1), p);
                let c = sub(self.corner(t, 2), p);
                let la = length(a);
                let lb = length(b);
                let lc = length(c);
                let num = dot(a, cross(b, c));
                let den = la * lb * lc + dot(a, b) * lc + dot(a, c) * lb + dot(b, c) * la;
                total += 2.0 * crate::dmath::atan2(num, den);
                visits += 1;
            }
        }
        (total / (4.0 * std::f64::consts::PI), visits)
    }
}

// ---- Field Construction ----

struct Lattice {
    origin: Vec3,
    h: f64,
    dims: [usize; 3],
}

fn build_lattice(soup: &Soup, h: f64, margin: f64) -> Result<Lattice, KernelError> {
    let mut min = [f64::INFINITY; 3];
    let mut max = [f64::NEG_INFINITY; 3];
    for &v in &soup.corners {
        let p = soup.points[v];
        for d in 0..3 {
            if p[d] < min[d] {
                min[d] = p[d];
            }
            if p[d] > max[d] {
                max[d] = p[d];
            }
        }
    }
    let mut lo = [0.0; 3];
    let mut hi = [0.0; 3];
    let mut dims = [0usize; 3];
    for d in 0..3 {
        lo[d] = ((min[d] - margin) / h - PHASE).floor();
        hi[d] = ((max[d] + margin) / h - PHASE).ceil();
        dims[d] = ((hi[d] - lo[d]) as isize + 1).max(2) as usize;
    }
    let samples = (dims[0] as u64)
        .saturating_mul(dims[1] as u64)
        .saturating_mul(dims[2] as u64);
    if samples > MAX_SDF_SAMPLES as u64 {
        return Err(KernelError::precondition(
            "work-budget-dims",
            format!("{},{},{},{}", dims[0], dims[1], dims[2], samples),
        ));
    }
    Ok(Lattice {
        origin: [
            (lo[0] + PHASE) * h,
            (lo[1] + PHASE) * h,
            (lo[2] + PHASE) * h,
        ],
        h,
        dims,
    })
}

fn band_distances(
    soup: &Soup,
    tris: &[usize],
    grid: &Lattice,
    band_distance: f64,
    spent: &mut f64,
    budget: f64,
) -> Result<(Vec<f64>, Vec<i32>), KernelError> {
    let [nx, ny, nz] = grid.dims;
    let n = nx * ny * nz;
    let mut d2 = vec![band_distance * band_distance; n];
    let mut nearest = vec![-1i32; n];
    for &t in tris {
        let pa = soup.points[soup.corners[t * 3]];
        let pb = soup.points[soup.corners[t * 3 + 1]];
        let pc = soup.points[soup.corners[t * 3 + 2]];
        let mut lo = [0isize; 3];
        let mut hi = [0isize; 3];
        for d in 0..3 {
            let mn = pa[d].min(pb[d]).min(pc[d]) - band_distance;
            let mx = pa[d].max(pb[d]).max(pc[d]) + band_distance;
            lo[d] = (((mn - grid.origin[d]) / grid.h).ceil() as isize).max(0);
            hi[d] =
                (((mx - grid.origin[d]) / grid.h).floor() as isize).min(grid.dims[d] as isize - 1);
        }
        let count = ((hi[0] - lo[0] + 1).max(0) as usize)
            * ((hi[1] - lo[1] + 1).max(0) as usize)
            * ((hi[2] - lo[2] + 1).max(0) as usize);
        spend_work(spent, budget, count + 1)?;
        let face = soup.face[t];
        for k in lo[2]..=hi[2] {
            let z = grid.origin[2] + (k as f64) * grid.h;
            for j in lo[1]..=hi[1] {
                let y = grid.origin[1] + (j as f64) * grid.h;
                let row = nx * ((j as usize) + ny * (k as usize));
                for i in lo[0]..=hi[0] {
                    let x = grid.origin[0] + (i as f64) * grid.h;
                    let s = (i as usize) + row;
                    let d = triangle_distance2([x, y, z], pa, pb, pc);
                    if d < d2[s] {
                        d2[s] = d;
                        nearest[s] = face;
                    }
                }
            }
        }
    }
    for v in &mut d2 {
        *v = v.sqrt();
    }
    Ok((d2, nearest))
}

fn parity_inside(
    soup: &Soup,
    tris: &[usize],
    grid: &Lattice,
    spent: &mut f64,
    budget: f64,
) -> Result<Vec<u8>, KernelError> {
    let [nx, ny, nz] = grid.dims;
    let n = nx * ny * nz;
    let mut votes = vec![0u8; n];
    let coord = |d: usize, i: usize| grid.origin[d] + (i as f64) * grid.h;

    for axis in 0..3 {
        let u = (axis + 1) % 3;
        let w = (axis + 2) % 3;
        let nu = grid.dims[u];
        let nw = grid.dims[w];
        let na = grid.dims[axis];
        let mut lines: BTreeMap<usize, Vec<(f64, i32)>> = BTreeMap::new();

        for &t in tris {
            let v0 = soup.points[soup.corners[t * 3]];
            let v1 = soup.points[soup.corners[t * 3 + 1]];
            let v2 = soup.points[soup.corners[t * 3 + 2]];
            let mut q = [
                [v0[u], v0[w], v0[axis]],
                [v1[u], v1[w], v1[axis]],
                [v2[u], v2[w], v2[axis]],
            ];
            let area = orient2d(q[0][0], q[0][1], q[1][0], q[1][1], q[2][0], q[2][1]);
            if area == 0.0 {
                continue;
            }
            let enter = if area > 0.0 { -1 } else { 1 };
            if area < 0.0 {
                q.swap(1, 2);
            }
            let min_u = (((q[0][0].min(q[1][0]).min(q[2][0]) - grid.origin[u]) / grid.h).ceil()
                as isize)
                .max(0);
            let max_u = (((q[0][0].max(q[1][0]).max(q[2][0]) - grid.origin[u]) / grid.h).floor()
                as isize)
                .min(nu as isize - 1);
            let min_w = (((q[0][1].min(q[1][1]).min(q[2][1]) - grid.origin[w]) / grid.h).ceil()
                as isize)
                .max(0);
            let max_w = (((q[0][1].max(q[1][1]).max(q[2][1]) - grid.origin[w]) / grid.h).floor()
                as isize)
                .min(nw as isize - 1);
            let span = (((max_u - min_u + 1).max(0) as usize)
                * ((max_w - min_w + 1).max(0) as usize))
                .max(1);
            spend_work(spent, budget, span)?;
            for iw in min_w..=max_w {
                let y = coord(w, iw as usize);
                for iu in min_u..=max_u {
                    let x = coord(u, iu as usize);
                    let mut inside = true;
                    let mut e = [0.0; 3];
                    for k in 0..3 {
                        let a = q[k];
                        let b = q[(k + 1) % 3];
                        let o = orient2d(a[0], a[1], b[0], b[1], x, y);
                        e[k] = o;
                        if o < 0.0 {
                            inside = false;
                            break;
                        } else if o == 0.0 {
                            let top_left = b[1] < a[1] || (b[1] == a[1] && b[0] < a[0]);
                            if !top_left {
                                inside = false;
                                break;
                            }
                        }
                    }
                    if !inside {
                        continue;
                    }
                    let total = e[0] + e[1] + e[2];
                    let wa = e[1] / total;
                    let wb = e[2] / total;
                    let wc = e[0] / total;
                    let at = wa * q[0][2] + wb * q[1][2] + wc * q[2][2];
                    let key = (iu as usize) + nu * (iw as usize);
                    lines.entry(key).or_default().push((at, enter));
                }
            }
        }

        for (key, mut list) in lines {
            list.sort_by(|x, y| x.0.total_cmp(&y.0).then_with(|| x.1.cmp(&y.1)));
            let iu = key % nu;
            let iw = key / nu;
            let mut count = 0i32;
            let mut c = 0usize;
            for ia in 0..na {
                let x = coord(axis, ia);
                while c < list.len() && list[c].0 < x {
                    count += list[c].1;
                    c += 1;
                }
                if count == 0 {
                    continue;
                }
                let mut idx = [0usize; 3];
                idx[axis] = ia;
                idx[u] = iu;
                idx[w] = iw;
                let s = idx[0] + nx * (idx[1] + ny * idx[2]);
                votes[s] += 1;
            }
        }
    }

    Ok(votes.into_iter().map(|v| u8::from(v >= 2)).collect())
}

fn winding_inside(
    soup: &Soup,
    tris: &[usize],
    grid: &Lattice,
    nearest: &[i32],
    spent: &mut f64,
    budget: f64,
) -> Result<Vec<u8>, KernelError> {
    let [nx, ny, nz] = grid.dims;
    let n = nx * ny * nz;
    let tree = WindingTree::new(soup, tris);
    let mut inside = vec![0u8; n];
    let point = |s: usize| -> Vec3 {
        let i = s % nx;
        let j = (s / nx) % ny;
        let k = s / (nx * ny);
        [
            grid.origin[0] + (i as f64) * grid.h,
            grid.origin[1] + (j as f64) * grid.h,
            grid.origin[2] + (k as f64) * grid.h,
        ]
    };
    for s in 0..n {
        if nearest[s] >= 0 {
            let (w, visits) = tree.at(point(s));
            inside[s] = u8::from(w >= 0.5);
            spend_work(spent, budget, visits)?;
        }
    }
    let mut region = vec![-1i32; n];
    let mut queue = Vec::with_capacity(n.min(4096));
    let mut regions = 0i32;
    for seed in 0..n {
        if nearest[seed] >= 0 || region[seed] >= 0 {
            continue;
        }
        queue.clear();
        queue.push(seed);
        region[seed] = regions;
        let mut head = 0usize;
        let mut ins = 0usize;
        let mut outs = 0usize;
        while head < queue.len() {
            let s = queue[head];
            head += 1;
            let i = s % nx;
            let j = (s / nx) % ny;
            let k = s / (nx * ny);
            let nbrs = [
                (i > 0).then_some(s.wrapping_sub(1)),
                (i + 1 < nx).then_some(s + 1),
                (j > 0).then_some(s.wrapping_sub(nx)),
                (j + 1 < ny).then_some(s + nx),
                (k > 0).then_some(s.wrapping_sub(nx * ny)),
                (k + 1 < nz).then_some(s + nx * ny),
            ];
            for t in nbrs.into_iter().flatten() {
                if nearest[t] >= 0 {
                    if inside[t] == 1 {
                        ins += 1;
                    } else {
                        outs += 1;
                    }
                } else if region[t] < 0 {
                    region[t] = regions;
                    queue.push(t);
                }
            }
        }
        spend_work(spent, budget, queue.len())?;
        if ins == 0 || outs == 0 {
            let val = u8::from(ins > 0 && outs == 0);
            for &q in &queue {
                inside[q] = val;
            }
        } else {
            for &q in &queue {
                let (w, visits) = tree.at(point(q));
                inside[q] = u8::from(w >= 0.5);
                spend_work(spent, budget, visits)?;
            }
        }
        regions += 1;
    }
    Ok(inside)
}

#[inline]
fn smooth_min(a: f64, b: f64, k: f64) -> f64 {
    if k <= 0.0 {
        return a.min(b);
    }
    let diff = (a - b).abs();
    let h = if diff < k { (k - diff) / k } else { 0.0 };
    a.min(b) - (h * h * k) * 0.25
}

pub struct VoxelFieldOptions {
    pub voxel_size: f64,
    pub band: u32,
    pub sign: VoxelSign,
    pub is_union: bool,
    pub radius: f64,
    pub margin: f64,
    pub work_budget: f64,
}

pub struct VoxelFieldReport {
    pub grid: SdfGrid,
    pub parts: usize,
    pub inside_samples: usize,
    pub work_spent: f64,
}

pub fn build_voxel_field(
    mesh: &EditMesh,
    faces: &[i32],
    opts: &VoxelFieldOptions,
) -> Result<VoxelFieldReport, KernelError> {
    build_voxel_field_with_cancel(mesh, faces, opts, None)
}

pub fn build_voxel_field_with_cancel(
    mesh: &EditMesh,
    faces: &[i32],
    opts: &VoxelFieldOptions,
    cancel: Option<&dyn Fn() -> bool>,
) -> Result<VoxelFieldReport, KernelError> {
    if cancel.is_some_and(|f| f()) {
        return Err(KernelError::new(
            crate::error::KernelErrorCode::Cancelled,
            "voxel",
            "operation cancelled",
        ));
    }
    if !opts.voxel_size.is_finite() || opts.voxel_size <= 0.0 {
        return Err(KernelError::invalid_value("voxelSize", "must be > 0"));
    }
    if !opts.margin.is_finite() || opts.margin < 0.0 {
        return Err(KernelError::invalid_value("margin", "must be finite and >= 0"));
    }
    if !opts.radius.is_finite() || opts.radius < 0.0 {
        return Err(KernelError::invalid_value("radius", "must be finite and >= 0"));
    }
    if opts.work_budget.is_nan() || opts.work_budget <= 0.0 {
        return Err(KernelError::invalid_value(
            "workBudget",
            "must be > 0 (finite or Infinity)",
        ));
    }
    let soup = soup_of(mesh, faces);
    if soup.face.is_empty() {
        return Err(KernelError::precondition(
            "faces",
            "the voxelized faces have area",
        ));
    }
    let h = opts.voxel_size;
    let band = opts.band.max(1);
    let grid = build_lattice(&soup, h, ((band + 2) as f64) * h + opts.margin)?;
    let [nx, ny, nz] = grid.dims;
    let n = nx * ny * nz;
    let mut spent = 0.0f64;
    spend_work(&mut spent, opts.work_budget, n >> 4)?;

    let mut face_tris: HashMap<i32, Vec<usize>> = HashMap::new();
    for (t, &f) in soup.face.iter().enumerate() {
        face_tris.entry(f).or_default().push(t);
    }
    let groups = if opts.is_union {
        union_operands(&soup, &vertex_parts(mesh, faces), &face_tris)
    } else {
        vec![faces.to_vec()]
    };

    let band_dist = (band as f64) * h;
    let mut values: Option<Vec<f64>> = None;
    let mut nearest: Option<Vec<i32>> = None;
    for group in &groups {
        if cancel.is_some_and(|f| f()) {
            return Err(KernelError::new(
                crate::error::KernelErrorCode::Cancelled,
                "voxel",
                "operation cancelled",
            ));
        }
        let mut tris = Vec::new();
        for f in group {
            if let Some(ts) = face_tris.get(f) {
                tris.extend_from_slice(ts);
            }
        }
        if tris.is_empty() {
            continue;
        }
        let (dist, near) = band_distances(&soup, &tris, &grid, band_dist, &mut spent, opts.work_budget)?;
        let inside = match opts.sign {
            VoxelSign::Parity => parity_inside(&soup, &tris, &grid, &mut spent, opts.work_budget)?,
            VoxelSign::Winding => {
                winding_inside(&soup, &tris, &grid, &near, &mut spent, opts.work_budget)?
            }
        };
        let mut signed = Vec::with_capacity(n);
        for s in 0..n {
            signed.push(if inside[s] == 1 { -dist[s] } else { dist[s] });
        }
        match (&mut values, &mut nearest) {
            (None, None) => {
                values = Some(signed);
                nearest = Some(near);
            }
            (Some(vals), Some(nrs)) => {
                for s in 0..n {
                    let a = vals[s];
                    let b = signed[s];
                    if b < a || (b == a && nrs[s] < 0) {
                        nrs[s] = near[s];
                    }
                    vals[s] = smooth_min(a, b, opts.radius);
                }
                spend_work(&mut spent, opts.work_budget, n >> 4)?;
            }
            _ => unreachable!(),
        }
    }

    let mut out = values.unwrap_or_else(|| vec![band_dist; n]);
    let near = nearest.unwrap_or_else(|| vec![-1; n]);
    for v in &mut out {
        if *v > band_dist {
            *v = band_dist;
        } else if *v < -band_dist {
            *v = -band_dist;
        }
    }
    for k in 0..nz {
        for j in 0..ny {
            for i in 0..nx {
                if i > 0 && j > 0 && k > 0 && i + 1 < nx && j + 1 < ny && k + 1 < nz {
                    continue;
                }
                let s = i + nx * (j + ny * k);
                if out[s] < band_dist {
                    out[s] = band_dist;
                }
            }
        }
    }
    let inside_samples = out.iter().filter(|&&v| v < 0.0).count();
    Ok(VoxelFieldReport {
        grid: SdfGrid {
            origin: grid.origin,
            voxel_size: h,
            dims: [nx as u32, ny as u32, nz as u32],
            band,
            values: out,
            nearest: near,
        },
        parts: groups.len(),
        inside_samples,
        work_spent: spent,
    })
}

// ---- Spatial Grid for Hermite Edge Crossings ----

struct HermiteGrid {
    soup: Soup,
    origin: Vec3,
    cell: f64,
    dims: [usize; 3],
    buckets: HashMap<usize, Vec<usize>>,
}

impl HermiteGrid {
    fn new(soup: Soup) -> Self {
        let mut lo = [f64::INFINITY; 3];
        let mut hi = [f64::NEG_INFINITY; 3];
        for &v in &soup.corners {
            let p = soup.points[v];
            for d in 0..3 {
                lo[d] = lo[d].min(p[d]);
                hi[d] = hi[d].max(p[d]);
            }
        }
        let n_tris = soup.face.len().max(1);
        let span = (hi[0] - lo[0]).max(hi[1] - lo[1]).max(hi[2] - lo[2]).max(1e-6);
        let side = ((n_tris as f64).cbrt().ceil() as usize).clamp(4, 64);
        let cell = span / (side as f64);
        let mut dims = [1usize; 3];
        for d in 0..3 {
            dims[d] = (((hi[d] - lo[d]) / cell).ceil() as usize).clamp(1, 128);
        }
        let mut buckets: HashMap<usize, Vec<usize>> = HashMap::new();
        for t in 0..soup.face.len() {
            let pa = soup.points[soup.corners[t * 3]];
            let pb = soup.points[soup.corners[t * 3 + 1]];
            let pc = soup.points[soup.corners[t * 3 + 2]];
            let mut c0 = [0usize; 3];
            let mut c1 = [0usize; 3];
            for d in 0..3 {
                let mn = pa[d].min(pb[d]).min(pc[d]);
                let mx = pa[d].max(pb[d]).max(pc[d]);
                c0[d] = (((mn - lo[d]) / cell).floor() as isize).clamp(0, dims[d] as isize - 1)
                    as usize;
                c1[d] = (((mx - lo[d]) / cell).floor() as isize).clamp(0, dims[d] as isize - 1)
                    as usize;
            }
            for k in c0[2]..=c1[2] {
                for j in c0[1]..=c1[1] {
                    for i in c0[0]..=c1[0] {
                        let key = i + dims[0] * (j + dims[1] * k);
                        buckets.entry(key).or_default().push(t);
                    }
                }
            }
        }
        Self {
            soup,
            origin: lo,
            cell,
            dims,
            buckets,
        }
    }

    fn crossings(
        &self,
        a: Vec3,
        b: Vec3,
        h: f64,
        spent: &mut f64,
        budget: f64,
    ) -> Result<Vec<(Vec3, Vec3)>, KernelError> {
        let mid = [
            (a[0] + b[0]) * 0.5,
            (a[1] + b[1]) * 0.5,
            (a[2] + b[2]) * 0.5,
        ];
        let mut c0 = [0usize; 3];
        let mut c1 = [0usize; 3];
        for d in 0..3 {
            c0[d] = (((mid[d] - h - self.origin[d]) / self.cell).floor() as isize)
                .clamp(0, self.dims[d] as isize - 1) as usize;
            c1[d] = (((mid[d] + h - self.origin[d]) / self.cell).floor() as isize)
                .clamp(0, self.dims[d] as isize - 1) as usize;
        }
        let mut seen: HashSet<usize> = HashSet::new();
        let mut cands: Vec<usize> = Vec::new();
        for k in c0[2]..=c1[2] {
            for j in c0[1]..=c1[1] {
                for i in c0[0]..=c1[0] {
                    let key = i + self.dims[0] * (j + self.dims[1] * k);
                    if let Some(list) = self.buckets.get(&key) {
                        for &t in list {
                            if seen.insert(t) {
                                cands.push(t);
                            }
                        }
                    }
                }
            }
        }
        cands.sort_unstable();
        spend_work(spent, budget, cands.len() + 1)?;
        let dir = sub(b, a);
        let mut out = Vec::new();
        for t in cands {
            let p = self.soup.points[self.soup.corners[t * 3]];
            let q = self.soup.points[self.soup.corners[t * 3 + 1]];
            let r = self.soup.points[self.soup.corners[t * 3 + 2]];
            let Some(along) = segment_triangle(a, b, p, q, r) else {
                continue;
            };
            let n = cross(sub(q, p), sub(r, p));
            let l = length(n);
            if !(l > 0.0) || dot(n, dir) <= 0.0 {
                continue;
            }
            out.push((
                [
                    a[0] + dir[0] * along,
                    a[1] + dir[1] * along,
                    a[2] + dir[2] * along,
                ],
                [n[0] / l, n[1] / l, n[2] / l],
            ));
        }
        Ok(out)
    }
}

// ---- Multi-Sheet Manifold Surface Nets + Dual Contouring ----

const CUBE_EDGES: [[usize; 2]; 12] = [
    [0, 1],
    [2, 3],
    [4, 5],
    [6, 7],
    [0, 2],
    [1, 3],
    [4, 6],
    [5, 7],
    [0, 4],
    [1, 5],
    [2, 6],
    [3, 7],
];

const CUBE_FACES: [([usize; 4], [usize; 4]); 6] = [
    ([0, 2, 6, 4], [4, 10, 6, 8]),
    ([1, 3, 7, 5], [5, 11, 7, 9]),
    ([0, 1, 5, 4], [0, 9, 2, 8]),
    ([2, 3, 7, 6], [1, 11, 3, 10]),
    ([0, 1, 3, 2], [0, 5, 1, 4]),
    ([4, 5, 7, 6], [2, 7, 3, 6]),
];

fn is_mask_ambiguous(mask: u8) -> bool {
    for &(corners, _) in &CUBE_FACES {
        let b0 = (mask >> corners[0]) & 1;
        let b1 = (mask >> corners[1]) & 1;
        let b2 = (mask >> corners[2]) & 1;
        let b3 = (mask >> corners[3]) & 1;
        if b0 == b2 && b1 == b3 && b0 != b1 {
            return true;
        }
    }
    false
}

pub struct VoxelSurfaceOptions {
    pub iso: f64,
    pub smooth: usize,
    pub sharp: bool,
    pub work_budget: f64,
}

pub struct VoxelSurfaceReport {
    pub mesh: EditMesh,
    pub source_faces: Vec<i32>,
    pub features: usize,
    pub volume: f64,
    pub work_spent: f64,
}

pub fn surface_nets_full(
    grid: &SdfGrid,
    hermite_source: Option<(&EditMesh, &[i32])>,
    opts: &VoxelSurfaceOptions,
    attr: Attribution,
) -> Result<VoxelSurfaceReport, KernelError> {
    surface_nets_full_with_cancel(grid, hermite_source, opts, attr, None)
}

pub fn surface_nets_full_with_cancel(
    grid: &SdfGrid,
    hermite_source: Option<(&EditMesh, &[i32])>,
    opts: &VoxelSurfaceOptions,
    attr: Attribution,
    cancel: Option<&dyn Fn() -> bool>,
) -> Result<VoxelSurfaceReport, KernelError> {
    if cancel.is_some_and(|f| f()) {
        return Err(KernelError::new(
            crate::error::KernelErrorCode::Cancelled,
            "voxel.surface_nets",
            "operation cancelled",
        ));
    }
    if !opts.iso.is_finite() {
        return Err(KernelError::invalid_value("iso", "iso must be finite"));
    }
    if opts.work_budget.is_nan() || opts.work_budget <= 0.0 {
        return Err(KernelError::invalid_value(
            "workBudget",
            "must be > 0 (finite or Infinity)",
        ));
    }
    let [nx, ny, nz] = [
        grid.dims[0] as usize,
        grid.dims[1] as usize,
        grid.dims[2] as usize,
    ];
    let h = grid.voxel_size;
    let f: Vec<f64> = grid.values.iter().map(|&v| v - opts.iso).collect();
    let sample = |i: usize, j: usize, k: usize| i + nx * (j + ny * k);
    let corner = |i: usize, j: usize, k: usize, c: usize| {
        sample(i + (c & 1), j + ((c >> 1) & 1), k + ((c >> 2) & 1))
    };
    let inside = |s: usize| f[s] < 0.0;
    let position = |s: usize| -> Vec3 {
        let i = s % nx;
        let j = (s / nx) % ny;
        let k = s / (nx * ny);
        [
            grid.origin[0] + (i as f64) * h,
            grid.origin[1] + (j as f64) * h,
            grid.origin[2] + (k as f64) * h,
        ]
    };
    let gradient = |s: usize| -> Vec3 {
        let i = s % nx;
        let j = (s / nx) % ny;
        let k = s / (nx * ny);
        let ids = [i, j, k];
        let dims = [nx, ny, nz];
        let strides = [1usize, nx, nx * ny];
        let mut g = [0.0; 3];
        for d in 0..3 {
            let x = ids[d];
            let st = strides[d];
            let lo = if x > 0 { s - st } else { s };
            let hi = if x + 1 < dims[d] { s + st } else { s };
            let denom = if hi == lo {
                h
            } else {
                ((hi - lo) / st) as f64 * h
            };
            g[d] = (f[hi] - f[lo]) / denom;
        }
        g
    };
    let face_center_inside = |mut samples: [usize; 4]| -> bool {
        samples.sort_unstable();
        (f[samples[0]] + f[samples[1]] + f[samples[2]] + f[samples[3]]) < 0.0
    };
    let mask_of = |i: usize, j: usize, k: usize| -> u8 {
        let mut mask = 0u8;
        for c in 0..8 {
            if inside(corner(i, j, k, c)) {
                mask |= 1 << c;
            }
        }
        mask
    };
    let face_key = |i: usize, j: usize, k: usize, face: usize| -> usize {
        let axis = face >> 1;
        let high = face & 1;
        sample(
            i + if axis == 0 { high } else { 0 },
            j + if axis == 1 { high } else { 0 },
            k + if axis == 2 { high } else { 0 },
        ) * 3
            + axis
    };

    let mut flipped: HashSet<usize> = HashSet::new();
    let sheets = |i: usize, j: usize, k: usize, mask: u8, flipped: &HashSet<usize>| {
        let mut crossed = [false; 12];
        for (idx, &[a, b]) in CUBE_EDGES.iter().enumerate() {
            crossed[idx] = ((mask >> a) & 1) != ((mask >> b) & 1);
        }
        let mut parent = [0usize, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
        let find = |parent: &[usize; 12], mut x: usize| -> usize {
            while parent[x] != x {
                x = parent[x];
            }
            x
        };
        let join = |parent: &mut [usize; 12], a: usize, b: usize| {
            let ra = find(parent, a);
            let rb = find(parent, b);
            if ra != rb {
                parent[ra.max(rb)] = ra.min(rb);
            }
        };
        let mut ambiguous: Vec<usize> = Vec::new();
        for (index, &(corners, edges)) in CUBE_FACES.iter().enumerate() {
            let mut hits = [0usize; 4];
            let mut hc = 0usize;
            for &x in &edges {
                if crossed[x] {
                    hits[hc] = x;
                    hc += 1;
                }
            }
            if hc == 2 {
                join(&mut parent, hits[0], hits[1]);
            } else if hc == 4 {
                ambiguous.push(index);
                let samples = [
                    corner(i, j, k, corners[0]),
                    corner(i, j, k, corners[1]),
                    corner(i, j, k, corners[2]),
                    corner(i, j, k, corners[3]),
                ];
                let q0_in = ((mask >> corners[0]) & 1) == 1;
                let pair_first = face_center_inside(samples) == q0_in;
                if pair_first != flipped.contains(&face_key(i, j, k, index)) {
                    join(&mut parent, edges[0], edges[1]);
                    join(&mut parent, edges[2], edges[3]);
                } else {
                    join(&mut parent, edges[3], edges[0]);
                    join(&mut parent, edges[1], edges[2]);
                }
            }
        }
        let mut root = [-1i32; 12];
        for x in 0..12 {
            if crossed[x] {
                root[x] = find(&parent, x) as i32;
            }
        }
        let mut doubled = Vec::new();
        for index in ambiguous {
            let edges = CUBE_FACES[index].1;
            if root[edges[0]] == root[edges[2]] {
                doubled.push(index);
            }
        }
        (crossed, root, doubled)
    };

    let across = |i: usize, j: usize, k: usize, face: usize| -> Option<(usize, usize, usize, usize)> {
        let mut at = [i as isize, j as isize, k as isize];
        let step = if (face & 1) == 1 { 1isize } else { -1isize };
        at[face >> 1] += step;
        if at[0] < 0
            || at[1] < 0
            || at[2] < 0
            || (at[0] as usize) + 1 >= nx
            || (at[1] as usize) + 1 >= ny
            || (at[2] as usize) + 1 >= nz
        {
            return None;
        }
        Some((at[0] as usize, at[1] as usize, at[2] as usize, face ^ 1))
    };

    let mut conflicts: Vec<(usize, usize, usize, usize, usize)> = Vec::new();
    for k in 0..nz.saturating_sub(1) {
        for j in 0..ny.saturating_sub(1) {
            for i in 0..nx.saturating_sub(1) {
                let mask = mask_of(i, j, k);
                if !is_mask_ambiguous(mask) {
                    continue;
                }
                let (_, _, doubled) = sheets(i, j, k, mask, &flipped);
                for face in doubled {
                    if (face & 1) == 0 {
                        continue;
                    }
                    let Some((a, b, c, oface)) = across(i, j, k, face) else {
                        continue;
                    };
                    let (_, _, odoubled) = sheets(a, b, c, mask_of(a, b, c), &flipped);
                    if odoubled.contains(&oface) {
                        conflicts.push((face_key(i, j, k, face), i, j, k, face));
                    }
                }
            }
        }
    }
    for (key, i, j, k, face) in conflicts {
        let Some((a, b, c, oface)) = across(i, j, k, face) else {
            continue;
        };
        if sheets(i, j, k, mask_of(i, j, k), &flipped).2.contains(&face)
            && sheets(a, b, c, mask_of(a, b, c), &flipped).2.contains(&oface)
        {
            flipped.insert(key);
        }
    }

    let hermite_grid = if opts.sharp && opts.iso == 0.0 {
        hermite_source.map(|(m, fs)| HermiteGrid::new(soup_of(m, fs)))
    } else {
        None
    };

    let mut spent = 0.0f64;
    let mut out = EditMesh::new();
    let role_surface = if attr.label != 0 {
        out.name_index_role("surface")
    } else {
        0
    };
    let mut cell_vertex: HashMap<usize, [i32; 12]> = HashMap::new();
    let mut cell_of: Vec<usize> = Vec::new();
    let mut feature_vertex: Vec<bool> = Vec::new();
    let mut features = 0usize;

    for k in 0..nz.saturating_sub(1) {
        for j in 0..ny.saturating_sub(1) {
            for i in 0..nx.saturating_sub(1) {
                let mask = mask_of(i, j, k);
                if mask == 0 || mask == 255 {
                    continue;
                }
                let (crossed, root_of, _) = sheets(i, j, k, mask, &flipped);
                let mut ids = [-1i32; 12];
                let cell = sample(i, j, k);
                for root in 0..12 {
                    if !crossed[root] || root_of[root] != root as i32 {
                        continue;
                    }
                    let mut members = Vec::new();
                    for x in 0..12 {
                        if crossed[x] && root_of[x] == root as i32 {
                            members.push(x);
                        }
                    }
                    let mut points: Vec<Vec3> = Vec::with_capacity(members.len());
                    let mut normals: Vec<Vec3> = Vec::with_capacity(members.len());
                    for &x in &members {
                        let [ca, cb] = CUBE_EDGES[x];
                        let sa = corner(i, j, k, ca);
                        let sb = corner(i, j, k, cb);
                        let fa = f[sa];
                        let fb = f[sb];
                        let t = fa / (fa - fb);
                        let pa = position(sa);
                        let pb = position(sb);
                        let crossing = [
                            pa[0] + (pb[0] - pa[0]) * t,
                            pa[1] + (pb[1] - pa[1]) * t,
                            pa[2] + (pb[2] - pa[2]) * t,
                        ];
                        if opts.sharp {
                            let mut hermite_hit: Option<(Vec3, Vec3)> = None;
                            if let Some(hg) = &hermite_grid {
                                let cands = if fa < 0.0 {
                                    hg.crossings(pa, pb, h, &mut spent, opts.work_budget)?
                                } else {
                                    hg.crossings(pb, pa, h, &mut spent, opts.work_budget)?
                                };
                                let mut level = h * 0.5;
                                for c in cands {
                                    let off = grid.sample(&f, c.0).abs();
                                    if off <= level {
                                        level = off;
                                        hermite_hit = Some(c);
                                    }
                                }
                            }
                            if let Some((hp, hn)) = hermite_hit {
                                points.push(hp);
                                normals.push(hn);
                                continue;
                            }
                            let ga = gradient(sa);
                            let gb = gradient(sb);
                            let g = [
                                ga[0] + (gb[0] - ga[0]) * t,
                                ga[1] + (gb[1] - ga[1]) * t,
                                ga[2] + (gb[2] - ga[2]) * t,
                            ];
                            let gl = length(g);
                            if gl > 0.0 {
                                normals.push([g[0] / gl, g[1] / gl, g[2] / gl]);
                            }
                        }
                        points.push(crossing);
                    }
                    let inv_n = 1.0 / (points.len() as f64);
                    let mut mean = [0.0; 3];
                    for &pt in &points {
                        mean[0] += pt[0] * inv_n;
                        mean[1] += pt[1] * inv_n;
                        mean[2] += pt[2] * inv_n;
                    }
                    let mut p = mean;
                    let mut feature = false;
                    if opts.sharp && normals.len() == points.len() {
                        let mut a_mat = [0.0; 9];
                        let mut b_vec = [0.0; 3];
                        for q in 0..normals.len() {
                            let n = normals[q];
                            let r = points[q];
                            let offset = n[0] * (r[0] - mean[0])
                                + n[1] * (r[1] - mean[1])
                                + n[2] * (r[2] - mean[2]);
                            for x in 0..3 {
                                b_vec[x] += n[x] * offset;
                                for y in 0..3 {
                                    a_mat[x * 3 + y] += n[x] * n[y];
                                }
                            }
                        }
                        let (sol, rank) = solve_symmetric_3x3(a_mat, b_vec, 0.1);
                        let lo = position(cell);
                        let cand = [mean[0] + sol[0], mean[1] + sol[1], mean[2] + sol[2]];
                        if (0..3).all(|d| cand[d] >= lo[d] && cand[d] <= lo[d] + h) {
                            p = cand;
                            feature = rank >= 2;
                        }
                    }
                    let v = out.add_vertex(p[0], p[1], p[2])?;
                    let vu = v as usize;
                    if cell_of.len() <= vu {
                        cell_of.resize(vu + 1, 0);
                        feature_vertex.resize(vu + 1, false);
                    }
                    cell_of[vu] = cell;
                    feature_vertex[vu] = feature;
                    if feature {
                        features += 1;
                    }
                    for &x in &members {
                        ids[x] = v;
                    }
                }
                cell_vertex.insert(cell, ids);
            }
        }
        spend_work(&mut spent, opts.work_budget, nx * ny)?;
    }

    let mut source_faces: Vec<i32> = Vec::new();
    let facing = |out: &EditMesh, x: i32, y: i32, z: i32, axis: usize, sign: f64| -> f64 {
        let p = out.position(x);
        let q = out.position(y);
        let r = out.position(z);
        let n = cross(sub(q, p), sub(r, p));
        sign * n[axis]
    };
    let mut emit_quad =
        |out: &mut EditMesh, a: usize, b: usize, axis: usize, cells: [(usize, usize); 4]| -> Result<(), KernelError> {
            let mut lp = [
                cell_vertex[&cells[0].0][cells[0].1],
                cell_vertex[&cells[1].0][cells[1].1],
                cell_vertex[&cells[2].0][cells[2].1],
                cell_vertex[&cells[3].0][cells[3].1],
            ];
            let sign = if inside(a) { 1.0 } else { -1.0 };
            if sign < 0.0 {
                lp.reverse();
            }
            let [v0, v1, v2, v3] = lp;
            let first = facing(out, v0, v1, v2, axis, sign).min(facing(out, v0, v2, v3, axis, sign));
            let second = facing(out, v1, v2, v3, axis, sign).min(facing(out, v1, v3, v0, axis, sign));
            let na = grid.nearest[a];
            let nb = grid.nearest[b];
            let from = if f[a].abs() <= f[b].abs() {
                if na >= 0 { na } else { nb }
            } else if nb >= 0 {
                nb
            } else {
                na
            };
            let mut push_face = |verts: &[i32]| -> Result<(), KernelError> {
                let fid = out.add_face(verts, attr.material)?;
                out.f_label[fid as usize] = attr.label;
                out.f_role[fid as usize] = role_surface;
                out.f_material[fid as usize] = attr.material;
                if attr.tag >= 0 {
                    out.add_tag(fid, attr.tag);
                }
                if source_faces.len() <= fid as usize {
                    source_faces.resize(fid as usize + 1, -1);
                }
                source_faces[fid as usize] = from;
                Ok(())
            };
            if first > 0.0 && second > 0.0 {
                push_face(&[v0, v1, v2, v3])?;
            } else if first >= second {
                push_face(&[v0, v1, v2])?;
                push_face(&[v0, v2, v3])?;
            } else {
                push_face(&[v1, v2, v3])?;
                push_face(&[v1, v3, v0])?;
            }
            Ok(())
        };

    for k in 1..nz.saturating_sub(1) {
        for j in 1..ny.saturating_sub(1) {
            for i in 0..nx.saturating_sub(1) {
                let a = sample(i, j, k);
                let b = sample(i + 1, j, k);
                if inside(a) == inside(b) {
                    continue;
                }
                emit_quad(
                    &mut out,
                    a,
                    b,
                    0,
                    [
                        (sample(i, j - 1, k - 1), 3),
                        (sample(i, j, k - 1), 2),
                        (sample(i, j, k), 0),
                        (sample(i, j - 1, k), 1),
                    ],
                )?;
            }
        }
    }
    for k in 1..nz.saturating_sub(1) {
        for j in 0..ny.saturating_sub(1) {
            for i in 1..nx.saturating_sub(1) {
                let a = sample(i, j, k);
                let b = sample(i, j + 1, k);
                if inside(a) == inside(b) {
                    continue;
                }
                emit_quad(
                    &mut out,
                    a,
                    b,
                    1,
                    [
                        (sample(i - 1, j, k - 1), 7),
                        (sample(i - 1, j, k), 5),
                        (sample(i, j, k), 4),
                        (sample(i, j, k - 1), 6),
                    ],
                )?;
            }
        }
    }
    for k in 0..nz.saturating_sub(1) {
        for j in 1..ny.saturating_sub(1) {
            for i in 1..nx.saturating_sub(1) {
                let a = sample(i, j, k);
                let b = sample(i, j, k + 1);
                if inside(a) == inside(b) {
                    continue;
                }
                emit_quad(
                    &mut out,
                    a,
                    b,
                    2,
                    [
                        (sample(i - 1, j - 1, k), 11),
                        (sample(i, j - 1, k), 10),
                        (sample(i, j, k), 8),
                        (sample(i - 1, j, k), 9),
                    ],
                )?;
            }
        }
    }
    spend_work(&mut spent, opts.work_budget, out.face_count())?;

    if opts.smooth > 0 {
        let verts = out.vertices();
        let vhw = out.vertex_high_water.max(0) as usize;
        let mut neighbours: Vec<Vec<i32>> = vec![Vec::new(); vhw];
        for e in out.edges() {
            let [a, b] = out.edge_vertices(e);
            neighbours[a as usize].push(b);
            neighbours[b as usize].push(a);
        }
        let step = h * 0.5;
        for _sweep in 0..opts.smooth {
            let mut next: Vec<Vec3> = Vec::with_capacity(verts.len());
            for &v in &verts {
                let vu = v as usize;
                let p = out.position(v);
                let list = &neighbours[vu];
                if feature_vertex.get(vu).copied().unwrap_or(false) || list.is_empty() {
                    next.push(p);
                    continue;
                }
                let inv = 1.0 / (list.len() as f64);
                let mut q = [0.0; 3];
                for &n in list {
                    let r = out.position(n);
                    q[0] += r[0] * inv;
                    q[1] += r[1] * inv;
                    q[2] += r[2] * inv;
                }
                let val = grid.sample(&f, q);
                let mut g = [0.0; 3];
                for d in 0..3 {
                    let mut e_hi = q;
                    let mut e_lo = q;
                    e_hi[d] += step;
                    e_lo[d] -= step;
                    g[d] = (grid.sample(&f, e_hi) - grid.sample(&f, e_lo)) / (2.0 * step);
                }
                let g2 = dot(g, g);
                if g2 > 0.0 {
                    for d in 0..3 {
                        q[d] -= (val * g[d]) / g2;
                    }
                }
                let lo = position(cell_of[vu]);
                for d in 0..3 {
                    q[d] = q[d].clamp(lo[d], lo[d] + h);
                }
                next.push(q);
            }
            for (idx, &v) in verts.iter().enumerate() {
                let p = next[idx];
                out.set_position(v, p[0], p[1], p[2]);
            }
            spend_work(&mut spent, opts.work_budget, verts.len() * 8)?;
            if cancel.is_some_and(|f| f()) {
                return Err(KernelError::new(
                    crate::error::KernelErrorCode::Cancelled,
                    "voxel.surface_nets",
                    "operation cancelled",
                ));
            }
        }
    }

    let volume = mesh_closed_volume(&out);
    Ok(VoxelSurfaceReport {
        mesh: out,
        source_faces,
        features,
        volume,
        work_spent: spent,
    })
}

// ---- Simple legacy wrappers (retained for internal Rust callers) ----

pub fn build_sdf_from_mesh(
    mesh: &EditMesh,
    faces: &[i32],
    voxel_size: f64,
    band: u32,
    margin: f64,
) -> Result<SdfGrid, KernelError> {
    let rep = build_voxel_field(
        mesh,
        faces,
        &VoxelFieldOptions {
            voxel_size,
            band,
            sign: VoxelSign::Winding,
            is_union: false,
            radius: 0.0,
            margin,
            work_budget: f64::INFINITY,
        },
    )?;
    Ok(rep.grid)
}

pub fn surface_nets_to_mesh(
    grid: &SdfGrid,
    iso: f64,
    attr: Attribution,
) -> Result<EditMesh, KernelError> {
    let rep = surface_nets_full(
        grid,
        None,
        &VoxelSurfaceOptions {
            iso,
            smooth: 0,
            sharp: false,
            work_budget: f64::INFINITY,
        },
        attr,
    )?;
    Ok(rep.mesh)
}

pub fn voxel_offset(
    mesh: &EditMesh,
    faces: &[i32],
    distance: f64,
    voxel_size: f64,
    band: u32,
    attr: Attribution,
) -> Result<EditMesh, KernelError> {
    let sdf = build_sdf_from_mesh(mesh, faces, voxel_size, band, distance.abs())?;
    surface_nets_to_mesh(&sdf, distance, attr)
}

pub fn voxel_fill_holes(
    mesh: &EditMesh,
    faces: &[i32],
    voxel_size: f64,
    band: u32,
    attr: Attribution,
) -> Result<EditMesh, KernelError> {
    let sdf = build_sdf_from_mesh(mesh, faces, voxel_size, band, 0.0)?;
    surface_nets_to_mesh(&sdf, 0.0, attr)
}
