//! Surface sampling, triangle soup refinement, angle-weighted pseudo-normals,
//! and unsigned/signed surface deviation queries matching `compute/mesh-query.ts`.

use std::collections::HashMap;

use crate::dmath::atan2;
use crate::mesh::bvh::TriSoupBvh;
use crate::mesh::geom::{cross, dot, length, sub, Vec3};
use crate::mesh::rewrite::triangulate_loop;
use crate::mesh::{EditMesh, FxBuildHasher};

/// A barycentric weight at most this is treated as zero (closest point lies on the opposite edge).
const ON_FEATURE: f64 = 1e-9;

/// Welded indexed triangle soup with owning face id per triangle.
#[derive(Debug, Clone)]
pub struct TriSoup {
    /// Packed vertex coordinates (`3 * vertex_count`).
    pub pos: Vec<f64>,
    /// Triangle corner indices into `pos` (`3 * tri_count`).
    pub tris: Vec<u32>,
    /// Owning `EditMesh` face id for each triangle (`tri_count`).
    pub face_of_tri: Vec<i32>,
}

/// Closest-point query result for a single surface sample.
#[derive(Debug, Clone, Copy)]
pub struct SampleDistance {
    /// Unsigned distance to the closest triangle (`NaN` if the target soup is empty).
    pub dist: f64,
    /// Target triangle index (`u32::MAX` if the target soup is empty).
    pub tri: u32,
    /// Barycentric weights `[w_a, w_b, w_c]` on the target triangle (`NaN` if empty).
    pub bary: [f64; 3],
    /// Closest point on the target triangle (`NaN` if empty).
    pub point: [f64; 3],
}

/// Deviation statistics for one side (inside or outside) of a reference surface.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SideDeviation {
    /// Largest distance of a sample on this side.
    pub max: f64,
    /// Area-weighted 95th percentile over all samples (zero for samples on the other side).
    pub p95: f64,
}

/// Signed deviation split into inside (negative pseudo-normal side) and outside (non-negative side).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SignedDeviation {
    pub inside: SideDeviation,
    pub outside: SideDeviation,
}

/// Unsigned distance summary across sampled surface points.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct DistanceStats {
    pub max: f64,
    pub mean: f64,
    pub rms: f64,
}

/// Combined two-sided unsigned Hausdorff distance and one-sided signed deviation
/// (subject against reference), matching `mesh-query.ts:surfaceDeviation`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SurfaceDeviation {
    pub distance: DistanceStats,
    pub signed: SignedDeviation,
}

#[inline]
fn vertex_at(pos: &[f64], index: usize) -> Vec3 {
    let o = index * 3;
    [pos[o], pos[o + 1], pos[o + 2]]
}

#[inline]
fn unit(a: Vec3) -> Vec3 {
    let l = length(a);
    if l > 0.0 {
        [a[0] / l, a[1] / l, a[2] / l]
    } else {
        [0.0, 0.0, 0.0]
    }
}

#[inline]
fn edge_key_u32(a: u32, b: u32) -> u64 {
    let (lo, hi) = if a < b {
        (a as u64, b as u64)
    } else {
        (b as u64, a as u64)
    };
    (lo << 32) | hi
}

/// Extract a welded indexed triangle soup from `mesh` (all live faces, or the given `faces` subset).
///
/// Vertices are compacted in first-used order so shared edges and vertices remain welded for
/// angle-weighted pseudo-normal evaluation, matching `face-triangles.ts:IndexedFaceTriangles`.
pub fn extract_tri_soup(mesh: &EditMesh, faces: Option<&[i32]>) -> TriSoup {
    let mut pos = Vec::new();
    let mut tris = Vec::new();
    let mut face_of_tri = Vec::new();
    let mut vert_map = vec![u32::MAX; mesh.vertex_high_water.max(0) as usize];

    let all_faces: Vec<i32>;
    let face_slice: &[i32] = match faces {
        Some(f) => f,
        None => {
            all_faces = mesh.faces();
            &all_faces
        }
    };

    for &f in face_slice {
        if !mesh.is_face_alive(f) {
            continue;
        }
        let verts = mesh.face_vertices(f);
        if verts.len() < 3 {
            continue;
        }
        let pts: Vec<Vec3> = verts.iter().map(|&v| mesh.position(v)).collect();
        let local_tris = if verts.len() == 3 {
            vec![0usize, 1, 2]
        } else {
            let Some(t) = triangulate_loop(&pts) else {
                continue;
            };
            t
        };
        for &local in &local_tris {
            let v = verts[local];
            let vu = v as usize;
            let mapped = if vert_map[vu] != u32::MAX {
                vert_map[vu]
            } else {
                let idx = (pos.len() / 3) as u32;
                vert_map[vu] = idx;
                let p = mesh.position(v);
                pos.extend_from_slice(&p);
                idx
            };
            tris.push(mapped);
        }
        for _ in 0..(local_tris.len() / 3) {
            face_of_tri.push(f);
        }
    }

    TriSoup {
        pos,
        tris,
        face_of_tri,
    }
}

/// Split every triangle of the soup into an `n x n` regular lattice of similar triangles
/// where `n = max(1, ceil(longest_edge / spacing))`, matching `mesh-query.ts:refineSoup`.
pub fn refine_soup(pos: &[f64], tris: &[u32], spacing: f64) -> (Vec<f64>, Vec<u32>) {
    let tri_count = tris.len() / 3;
    let mut out_pos = Vec::new();
    let mut out_tris = Vec::new();
    let valid_spacing = spacing.is_finite() && spacing > 0.0;

    for t in 0..tri_count {
        let a = vertex_at(pos, tris[t * 3] as usize);
        let b = vertex_at(pos, tris[t * 3 + 1] as usize);
        let c = vertex_at(pos, tris[t * 3 + 2] as usize);
        let max_edge = length(sub(b, a))
            .max(length(sub(c, b)))
            .max(length(sub(a, c)));
        let n = if valid_spacing {
            let ratio = max_edge / spacing;
            if ratio.is_finite() && ratio > 1.0 {
                ratio.ceil() as usize
            } else {
                1
            }
        } else {
            1
        };
        let nf = n as f64;
        let base = (out_pos.len() / 3) as u32;
        let index = |i: usize, j: usize| -> u32 {
            base + ((i * (2 * n + 3 - i)) / 2 + j) as u32
        };

        for i in 0..=n {
            let fi = i as f64;
            for j in 0..=(n - i) {
                let fj = j as f64;
                for k in 0..3 {
                    out_pos.push(
                        a[k] + ((b[k] - a[k]) * fi) / nf + ((c[k] - a[k]) * fj) / nf,
                    );
                }
            }
        }
        for i in 0..n {
            for j in 0..(n - i) {
                out_tris.push(index(i, j));
                out_tris.push(index(i + 1, j));
                out_tris.push(index(i, j + 1));
                if j + 1 < n - i {
                    out_tris.push(index(i + 1, j));
                    out_tris.push(index(i + 1, j + 1));
                    out_tris.push(index(i, j + 1));
                }
            }
        }
    }

    (out_pos, out_tris)
}

/// Enumerate surface sample sites (each unique vertex in first-seen order, plus centroid and
/// three edge midpoints per triangle) along with their area weights (0 for vertices, quarter
/// triangle area for each centroid and edge midpoint), matching `mesh-query.ts`.
pub fn surface_sample_areas(pos: &[f64], tris: &[u32]) -> (Vec<f64>, Vec<f64>) {
    let vert_count = pos.len() / 3;
    let tri_count = tris.len() / 3;
    let mut seen = vec![false; vert_count];
    let mut samples = Vec::with_capacity((vert_count + tri_count * 4) * 3);
    let mut areas = Vec::with_capacity(vert_count + tri_count * 4);

    for t in 0..tri_count {
        let i0 = tris[t * 3] as usize;
        let i1 = tris[t * 3 + 1] as usize;
        let i2 = tris[t * 3 + 2] as usize;
        for v in [i0, i1, i2] {
            if v < seen.len() && !seen[v] {
                seen[v] = true;
                let p = vertex_at(pos, v);
                samples.extend_from_slice(&p);
                areas.push(0.0);
            }
        }
        let a = vertex_at(pos, i0);
        let b = vertex_at(pos, i1);
        let c = vertex_at(pos, i2);
        samples.extend_from_slice(&[
            (a[0] + b[0] + c[0]) / 3.0,
            (a[1] + b[1] + c[1]) / 3.0,
            (a[2] + b[2] + c[2]) / 3.0,
        ]);
        samples.extend_from_slice(&[
            (a[0] + b[0]) * 0.5,
            (a[1] + b[1]) * 0.5,
            (a[2] + b[2]) * 0.5,
        ]);
        samples.extend_from_slice(&[
            (b[0] + c[0]) * 0.5,
            (b[1] + c[1]) * 0.5,
            (b[2] + c[2]) * 0.5,
        ]);
        samples.extend_from_slice(&[
            (c[0] + a[0]) * 0.5,
            (c[1] + a[1]) * 0.5,
            (c[2] + a[2]) * 0.5,
        ]);

        let n = cross(sub(b, a), sub(c, a));
        let quarter = length(n) / 8.0;
        areas.extend_from_slice(&[quarter, quarter, quarter, quarter]);
    }

    (samples, areas)
}

/// Packed surface sample coordinates (`3 * sample_count`) in the same order as `surface_sample_areas`.
pub fn surface_samples(pos: &[f64], tris: &[u32]) -> Vec<f64> {
    surface_sample_areas(pos, tris).0
}

/// Closest point on `(target_pos, target_tris)` for every packed xyz point in `samples`.
pub fn sample_distances(
    samples: &[f64],
    target_pos: &[f64],
    target_tris: &[u32],
    bvh: &TriSoupBvh,
) -> Vec<SampleDistance> {
    let count = samples.len() / 3;
    let mut out = Vec::with_capacity(count);
    let empty_target = bvh.is_empty() || target_tris.is_empty();

    for i in 0..count {
        if empty_target {
            out.push(SampleDistance {
                dist: f64::NAN,
                tri: u32::MAX,
                bary: [f64::NAN; 3],
                point: [f64::NAN; 3],
            });
            continue;
        }
        let p = [samples[i * 3], samples[i * 3 + 1], samples[i * 3 + 2]];
        if let Some(nr) = bvh.nearest_filtered(p, f64::INFINITY, |_| true) {
            let t = nr.triangle;
            let a = vertex_at(target_pos, target_tris[t * 3] as usize);
            let b = vertex_at(target_pos, target_tris[t * 3 + 1] as usize);
            let c = vertex_at(target_pos, target_tris[t * 3 + 2] as usize);
            let bary = [1.0 - nr.u - nr.v, nr.u, nr.v];
            let point = [
                a[0] * bary[0] + b[0] * bary[1] + c[0] * bary[2],
                a[1] * bary[0] + b[1] * bary[1] + c[1] * bary[2],
                a[2] * bary[0] + b[2] * bary[1] + c[2] * bary[2],
            ];
            out.push(SampleDistance {
                dist: nr.distance_squared.max(0.0).sqrt(),
                tri: t as u32,
                bary,
                point,
            });
        } else {
            out.push(SampleDistance {
                dist: f64::NAN,
                tri: u32::MAX,
                bary: [f64::NAN; 3],
                point: [f64::NAN; 3],
            });
        }
    }

    out
}

/// Angle-weighted pseudo-normals of a triangle soup's faces, edges, and vertices,
/// matching `mesh-query.ts:PseudoNormals`.
#[derive(Debug, Clone)]
pub struct PseudoNormals {
    face: Vec<f64>,
    vertex: Vec<f64>,
    edge: HashMap<u64, Vec3, FxBuildHasher>,
    tris: Vec<u32>,
}

impl PseudoNormals {
    pub fn new(pos: &[f64], tris: &[u32]) -> Self {
        let tri_count = tris.len() / 3;
        let mut face = vec![0.0; tri_count * 3];
        let mut vertex = vec![0.0; pos.len()];
        let mut edge: HashMap<u64, Vec3, FxBuildHasher> =
            HashMap::with_capacity_and_hasher(tri_count * 2, FxBuildHasher);

        for t in 0..tri_count {
            let v = [tris[t * 3], tris[t * 3 + 1], tris[t * 3 + 2]];
            let p = [
                vertex_at(pos, v[0] as usize),
                vertex_at(pos, v[1] as usize),
                vertex_at(pos, v[2] as usize),
            ];
            let nrm = unit(cross(sub(p[1], p[0]), sub(p[2], p[0])));
            face[t * 3] = nrm[0];
            face[t * 3 + 1] = nrm[1];
            face[t * 3 + 2] = nrm[2];

            for k in 0..3 {
                let o = p[k];
                let e1 = sub(p[(k + 1) % 3], o);
                let e2 = sub(p[(k + 2) % 3], o);
                let c = cross(e1, e2);
                let angle = atan2(length(c), dot(e1, e2));
                let vi = (v[k] as usize) * 3;
                vertex[vi] += angle * nrm[0];
                vertex[vi + 1] += angle * nrm[1];
                vertex[vi + 2] += angle * nrm[2];

                let key = edge_key_u32(v[(k + 1) % 3], v[(k + 2) % 3]);
                let entry = edge.entry(key).or_insert([0.0, 0.0, 0.0]);
                entry[0] += nrm[0];
                entry[1] += nrm[1];
                entry[2] += nrm[2];
            }
        }

        Self {
            face,
            vertex,
            edge,
            tris: tris.to_vec(),
        }
    }

    /// Unnormalized pseudo-normal at triangle `tri` with barycentric weights `bary`.
    pub fn at(&self, tri: u32, bary: [f64; 3]) -> Vec3 {
        let zero = [
            bary[0] <= ON_FEATURE,
            bary[1] <= ON_FEATURE,
            bary[2] <= ON_FEATURE,
        ];
        let zeros = zero.iter().filter(|&&z| z).count();
        let t = tri as usize;

        if zeros >= 2 {
            let k = zero.iter().position(|&z| !z).unwrap_or(0);
            let vi = (self.tris[t * 3 + k] as usize) * 3;
            return [self.vertex[vi], self.vertex[vi + 1], self.vertex[vi + 2]];
        }
        if zeros == 1 {
            let k = zero.iter().position(|&z| z).unwrap();
            let key = edge_key_u32(
                self.tris[t * 3 + (k + 1) % 3],
                self.tris[t * 3 + (k + 2) % 3],
            );
            if let Some(&e) = self.edge.get(&key) {
                return e;
            }
        }
        [self.face[t * 3], self.face[t * 3 + 1], self.face[t * 3 + 2]]
    }
}

/// Area-weighted quantile `q` (in `[0, 1]`) over `values` with non-negative `weights`.
/// Ties break deterministically by ascending sample index.
pub fn weighted_quantile(values: &[f64], weights: &[f64], q: f64) -> f64 {
    let n = values.len().min(weights.len());
    if n == 0 {
        return 0.0;
    }
    let total: f64 = weights[..n].iter().copied().sum();
    let target = q * total;
    let mut order: Vec<usize> = (0..n).collect();
    order.sort_by(|&a, &b| values[a].total_cmp(&values[b]).then_with(|| a.cmp(&b)));
    let mut acc = 0.0;
    for i in order {
        acc += weights[i];
        if acc >= target {
            return values[i];
        }
    }
    0.0
}

#[derive(Default)]
struct DistanceAccumulator {
    max: f64,
    sum: f64,
    sum_sq: f64,
    count: usize,
}

impl DistanceAccumulator {
    #[inline]
    fn add(&mut self, d: f64) {
        if d.is_nan() {
            return;
        }
        if d > self.max {
            self.max = d;
        }
        self.sum += d;
        self.sum_sq += d * d;
        self.count += 1;
    }

    fn finish(&self) -> DistanceStats {
        if self.count == 0 {
            DistanceStats {
                max: 0.0,
                mean: 0.0,
                rms: 0.0,
            }
        } else {
            let n = self.count as f64;
            DistanceStats {
                max: self.max,
                mean: self.sum / n,
                rms: (self.sum_sq / n).sqrt(),
            }
        }
    }
}

fn signed_deviation_with_bvh(
    from_pos: &[f64],
    from_tris: &[u32],
    to_pos: &[f64],
    to_tris: &[u32],
    to_bvh: &TriSoupBvh,
    mut summary: Option<&mut DistanceAccumulator>,
) -> SignedDeviation {
    let normals = PseudoNormals::new(to_pos, to_tris);
    let (samples, areas) = surface_sample_areas(from_pos, from_tris);
    let n = areas.len();
    let mut inside = vec![0.0f64; n];
    let mut outside = vec![0.0f64; n];
    let mut max_in = 0.0f64;
    let mut max_out = 0.0f64;

    let hits = sample_distances(&samples, to_pos, to_tris, to_bvh);
    for (i, hit) in hits.iter().enumerate() {
        if hit.dist.is_nan() {
            continue;
        }
        let d = hit.dist;
        if let Some(acc) = summary.as_deref_mut() {
            acc.add(d);
        }
        if !(d > 0.0) {
            continue;
        }
        let s = [samples[i * 3], samples[i * 3 + 1], samples[i * 3 + 2]];
        let q = hit.point;
        let m = normals.at(hit.tri, hit.bary);
        let proj = (s[0] - q[0]) * m[0] + (s[1] - q[1]) * m[1] + (s[2] - q[2]) * m[2];
        if proj < 0.0 {
            inside[i] = d;
            if d > max_in {
                max_in = d;
            }
        } else {
            outside[i] = d;
            if d > max_out {
                max_out = d;
            }
        }
    }

    SignedDeviation {
        inside: SideDeviation {
            max: max_in,
            p95: weighted_quantile(&inside, &areas, 0.95),
        },
        outside: SideDeviation {
            max: max_out,
            p95: weighted_quantile(&outside, &areas, 0.95),
        },
    }
}

/// One-sided signed deviation of `from` against closed, outward-oriented `to`,
/// matching `mesh-query.ts:signedDeviation`.
pub fn signed_deviation(
    from_pos: &[f64],
    from_tris: &[u32],
    to_pos: &[f64],
    to_tris: &[u32],
) -> SignedDeviation {
    let to_bvh = TriSoupBvh::build(to_pos, to_tris, None);
    signed_deviation_with_bvh(from_pos, from_tris, to_pos, to_tris, &to_bvh, None)
}

/// Two-sided unsigned distance and one-sided signed deviation (subject against reference),
/// matching `mesh-query.ts:surfaceDeviation`.
pub fn surface_deviation(
    ref_pos: &[f64],
    ref_tris: &[u32],
    subj_pos: &[f64],
    subj_tris: &[u32],
) -> SurfaceDeviation {
    let mut acc = DistanceAccumulator::default();
    let subj_bvh = TriSoupBvh::build(subj_pos, subj_tris, None);
    let ref_samples = surface_samples(ref_pos, ref_tris);
    for hit in sample_distances(&ref_samples, subj_pos, subj_tris, &subj_bvh) {
        acc.add(hit.dist);
    }
    let ref_bvh = TriSoupBvh::build(ref_pos, ref_tris, None);
    let signed = signed_deviation_with_bvh(
        subj_pos,
        subj_tris,
        ref_pos,
        ref_tris,
        &ref_bvh,
        Some(&mut acc),
    );
    SurfaceDeviation {
        distance: acc.finish(),
        signed,
    }
}

/// Two-sided sampled Hausdorff distance between two triangle soups.
pub fn hausdorff_soup(
    a_pos: &[f64],
    a_tris: &[u32],
    b_pos: &[f64],
    b_tris: &[u32],
) -> DistanceStats {
    let mut acc = DistanceAccumulator::default();
    let bvh_b = TriSoupBvh::build(b_pos, b_tris, None);
    let samples_a = surface_samples(a_pos, a_tris);
    for hit in sample_distances(&samples_a, b_pos, b_tris, &bvh_b) {
        acc.add(hit.dist);
    }
    let bvh_a = TriSoupBvh::build(a_pos, a_tris, None);
    let samples_b = surface_samples(b_pos, b_tris);
    for hit in sample_distances(&samples_b, a_pos, a_tris, &bvh_a) {
        acc.add(hit.dist);
    }
    acc.finish()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn welded_box_soup(lo: Vec3, hi: Vec3) -> (Vec<f64>, Vec<u32>) {
        let mut pos = Vec::with_capacity(24);
        for i in 0..8 {
            pos.push(if (i & 1) != 0 { hi[0] } else { lo[0] });
            pos.push(if (i & 2) != 0 { hi[1] } else { lo[1] });
            pos.push(if (i & 4) != 0 { hi[2] } else { lo[2] });
        }
        let quads: [[u32; 4]; 6] = [
            [0, 2, 3, 1],
            [4, 5, 7, 6],
            [0, 1, 5, 4],
            [2, 6, 7, 3],
            [0, 4, 6, 2],
            [1, 3, 7, 5],
        ];
        let mut tris = Vec::with_capacity(36);
        for [a, b, c, d] in quads {
            tris.extend_from_slice(&[a, b, c, a, c, d]);
        }
        (pos, tris)
    }

    fn edit_mesh_box(lo: Vec3, hi: Vec3) -> EditMesh {
        let mut mesh = EditMesh::new();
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
        for [a, b, c, d] in quads {
            mesh.add_face(&[v[a], v[b], v[c], v[d]], 0).unwrap();
        }
        mesh
    }

    #[test]
    fn refine_soup_splits_edges_within_spacing() {
        let pos = vec![0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0];
        let tris = vec![0u32, 1, 2];
        let spacing = 0.4;
        let (rpos, rtris) = refine_soup(&pos, &tris, spacing);
        // Longest edge is sqrt(2) ~= 1.4142 => ceil(1.4142 / 0.4) = 4 => 16 triangles.
        assert_eq!(rtris.len() / 3, 16);
        for t in 0..(rtris.len() / 3) {
            let a = vertex_at(&rpos, rtris[t * 3] as usize);
            let b = vertex_at(&rpos, rtris[t * 3 + 1] as usize);
            let c = vertex_at(&rpos, rtris[t * 3 + 2] as usize);
            for (u, v) in [(a, b), (b, c), (c, a)] {
                assert!(length(sub(v, u)) <= spacing + 1e-12);
            }
        }
        // Area preserved.
        let (_, orig_areas) = surface_sample_areas(&pos, &tris);
        let (_, ref_areas) = surface_sample_areas(&rpos, &rtris);
        let orig_total: f64 = orig_areas.iter().sum();
        let ref_total: f64 = ref_areas.iter().sum();
        assert!((orig_total - 0.5).abs() < 1e-12);
        assert!((ref_total - orig_total).abs() < 1e-12);
    }

    #[test]
    fn extract_tri_soup_preserves_welded_vertices() {
        let mesh = edit_mesh_box([-0.5, -0.5, -0.5], [0.5, 0.5, 0.5]);
        let soup = extract_tri_soup(&mesh, None);
        assert_eq!(soup.pos.len() / 3, 8);
        assert_eq!(soup.tris.len() / 3, 12);
        assert_eq!(soup.face_of_tri.len(), 12);
    }

    #[test]
    fn signed_deviation_splits_shrunk_and_grown_boxes() {
        let (cube_p, cube_t) = welded_box_soup([-0.5, -0.5, -0.5], [0.5, 0.5, 0.5]);
        let (sh_p, sh_t) = welded_box_soup([-0.45, -0.45, -0.45], [0.45, 0.45, 0.45]);
        let shrunk = signed_deviation(&sh_p, &sh_t, &cube_p, &cube_t);
        assert!((shrunk.inside.max - 0.05).abs() < 1e-12);
        assert!((shrunk.inside.p95 - 0.05).abs() < 1e-12);
        assert_eq!(shrunk.outside.max, 0.0);
        assert_eq!(shrunk.outside.p95, 0.0);

        let (gr_p, gr_t) = welded_box_soup([-0.55, -0.55, -0.55], [0.55, 0.55, 0.55]);
        let grown = signed_deviation(&gr_p, &gr_t, &cube_p, &cube_t);
        assert!((grown.outside.max - 0.05 * 3.0_f64.sqrt()).abs() < 1e-12);
        assert_eq!(grown.inside.max, 0.0);
        assert_eq!(grown.inside.p95, 0.0);
    }

    #[test]
    fn signed_deviation_reports_both_sides_on_shifted_box() {
        let (cube_p, cube_t) = welded_box_soup([-0.5, -0.5, -0.5], [0.5, 0.5, 0.5]);
        let (from_p, from_t) = welded_box_soup([-0.5, -0.48, -0.5], [0.53, 0.5, 0.5]);
        let r = signed_deviation(&from_p, &from_t, &cube_p, &cube_t);
        assert!((r.outside.max - 0.03).abs() < 1e-12);
        assert!((r.inside.max - 0.02).abs() < 1e-12);

        let bvh = TriSoupBvh::build(&cube_p, &cube_t, None);
        let samples = surface_samples(&from_p, &from_t);
        let unsigned = sample_distances(&samples, &cube_p, &cube_t, &bvh)
            .iter()
            .map(|h| h.dist)
            .fold(0.0f64, f64::max);
        assert!((r.inside.max.max(r.outside.max) - unsigned).abs() < 1e-15);
    }

    #[test]
    fn signed_deviation_sharp_wedge_edge_uses_edge_pseudo_normal() {
        let t = (15.0 * std::f64::consts::PI / 180.0).tan();
        let wedge_pos = vec![
            0.0, 0.0, -1.0, // 0
            -1.0, t, -1.0, // 1
            -1.0, -t, -1.0, // 2
            0.0, 0.0, 1.0, // 3
            -1.0, t, 1.0, // 4
            -1.0, -t, 1.0, // 5
        ];
        let wedge_tris: Vec<u32> = vec![
            0, 1, 4, 0, 4, 3, 0, 3, 5, 0, 5, 2, 1, 2, 5, 1, 5, 4, 0, 2, 1, 3, 4, 5,
        ];
        let rad = 15.0 * std::f64::consts::PI / 180.0;
        let upper = [rad.sin(), rad.cos(), 0.0];
        let lower = [upper[0], -upper[1], 0.0];
        let dir = [
            0.9 * lower[0] + 0.1 * upper[0],
            0.9 * lower[1] + 0.1 * upper[1],
            0.0,
        ];
        let len = length(dir);
        let p = [0.01 * dir[0] / len, 0.01 * dir[1] / len, 0.0];
        let e = 1e-6;
        let from_pos = vec![
            p[0], p[1], p[2], p[0], p[1], p[2] + e, p[0], p[1] + e, p[2],
        ];
        let from_tris = vec![0u32, 1, 2];

        let bvh = TriSoupBvh::build(&wedge_pos, &wedge_tris, None);
        let sampled = sample_distances(&surface_samples(&from_pos, &from_tris), &wedge_pos, &wedge_tris, &bvh);
        assert!(sampled[0].tri < 2);
        assert!(p[0] * upper[0] + p[1] * upper[1] < 0.0);

        let r = signed_deviation(&from_pos, &from_tris, &wedge_pos, &wedge_tris);
        assert_eq!(r.inside.max, 0.0);
        assert!((r.outside.max - 0.01).abs() < 1e-5);
    }

    #[test]
    fn surface_deviation_matches_two_sided_stats_on_octahedron_sphere_pair() {
        let mesh_a = edit_mesh_box([-0.5, -0.5, -0.5], [0.5, 0.5, 0.5]);
        let mesh_b = edit_mesh_box([-0.52, -0.52, -0.52], [0.52, 0.52, 0.52]);
        let sa = extract_tri_soup(&mesh_a, None);
        let sb = extract_tri_soup(&mesh_b, None);
        let dev = surface_deviation(&sa.pos, &sa.tris, &sb.pos, &sb.tris);
        assert!((dev.distance.max - 0.02 * 3.0_f64.sqrt()).abs() < 1e-12);
        assert!(dev.distance.mean > 0.015);
        assert!(dev.distance.rms >= dev.distance.mean);
        assert_eq!(dev.signed.inside.max, 0.0);
        assert!((dev.signed.outside.max - 0.02 * 3.0_f64.sqrt()).abs() < 1e-12);
    }

    #[test]
    fn empty_soups_return_zero_deviation_and_nan_sample_distances() {
        let bvh = TriSoupBvh::build(&[], &[], None);
        let hits = sample_distances(&[0.0, 0.0, 0.0], &[], &[], &bvh);
        assert_eq!(hits.len(), 1);
        assert!(hits[0].dist.is_nan());
        assert_eq!(hits[0].tri, u32::MAX);

        let dev = surface_deviation(&[], &[], &[], &[]);
        assert_eq!(dev.distance.max, 0.0);
        assert_eq!(dev.distance.mean, 0.0);
        assert_eq!(dev.signed.inside.max, 0.0);
        assert_eq!(dev.signed.outside.max, 0.0);
    }
}
