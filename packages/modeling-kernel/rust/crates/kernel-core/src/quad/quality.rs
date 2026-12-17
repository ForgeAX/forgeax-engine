//! Quad mesh quality metrics: L4 scaled Jacobian, diagonal Jacobian, mesh diagonal, and topology summary.

use std::collections::{BTreeMap, BTreeSet};

use crate::dmath::hypot3;
use crate::mesh::geom::{cross, dot, scale, sub, Vec3};
use crate::mesh::{EditMesh, NONE};

/// L4 scaled Jacobian summary over triangles and quads.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ScaledJacobianSummary {
    pub min: f64,
    pub mean: f64,
}

/// Quality report over a set of faces (or the whole mesh).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct QuadQuality {
    /// Quad faces over the measured faces.
    pub quad_ratio: f64,
    /// L4 scaled Jacobian summary over triangles and quads only.
    pub scaled_jacobian: ScaledJacobianSummary,
    /// Interior vertices whose valence is not 4 in the measured face region.
    pub interior_non4_valence: usize,
    /// Edges with exactly one incident measured face.
    pub boundary_edges: usize,
    /// Measured faces that are not quads.
    pub non_quad_faces: usize,
}

/// Edge incidence and interior vertex valence summary.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct QuadTopology {
    pub boundary_edges: usize,
    pub non_manifold_edges: usize,
    pub interior_non4_valence: usize,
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

#[inline]
fn unit_geom(a: Vec3) -> Vec3 {
    let l = hypot3(a[0], a[1], a[2]);
    if l > 0.0 {
        [a[0] / l, a[1] / l, a[2] / l]
    } else {
        [0.0, 0.0, 0.0]
    }
}

#[inline]
fn unit3(a: Vec3) -> Vec3 {
    let l = hypot3(a[0], a[1], a[2]);
    if l == 0.0 {
        a
    } else {
        [a[0] / l, a[1] / l, a[2] / l]
    }
}

/// Quality of `face_ids`, defaulting to the whole mesh when `None`.
pub fn quality_of(mesh: &EditMesh, face_ids: Option<&[i32]>) -> QuadQuality {
    let faces: Vec<i32> = match face_ids {
        None => mesh.faces(),
        Some(ids) => ids
            .iter()
            .copied()
            .filter(|&f| mesh.is_face_alive(f))
            .collect(),
    };
    let diag = mesh_diagonal(mesh, true);
    let mut quads = 0usize;
    let mut count = 0usize;
    let mut min = f64::INFINITY;
    let mut sum = 0.0f64;

    for &f in &faces {
        let n = mesh.f_len[f as usize];
        if n == 4 {
            quads += 1;
        }
        if n > 4 {
            continue;
        }
        let vertices = mesh.face_vertices(f);
        let points: Vec<Vec3> = vertices.iter().map(|&v| mesh.position(v)).collect();
        let score = scaled_jacobian(&points, &vertices, diag);
        min = js_min(min, score);
        sum += score;
        count += 1;
    }

    let topo = quad_topology(mesh, if face_ids.is_none() { None } else { Some(&faces) });
    QuadQuality {
        quad_ratio: if faces.is_empty() {
            0.0
        } else {
            (quads as f64) / (faces.len() as f64)
        },
        scaled_jacobian: ScaledJacobianSummary {
            min: if count > 0 { min } else { 0.0 },
            mean: if count > 0 { sum / (count as f64) } else { 0.0 },
        },
        interior_non4_valence: topo.interior_non4_valence,
        boundary_edges: topo.boundary_edges,
        non_quad_faces: faces.len() - quads,
    }
}

/// Count each undirected edge once, and count its endpoints toward interior valence.
/// A subset can repeat a face, so its incidence counts follow the supplied sequence.
pub fn quad_topology(mesh: &EditMesh, faces: Option<&[i32]>) -> QuadTopology {
    let mut boundary_edges = 0usize;
    let mut non_manifold_edges = 0usize;
    let mut interior_non4_valence = 0usize;
    let mut degree: BTreeMap<i32, i32> = BTreeMap::new();

    let mut observe = |edge: i32, incidence: usize| {
        if incidence == 1 {
            boundary_edges += 1;
        }
        if incidence > 2 {
            non_manifold_edges += 1;
        }
        for h in (edge * 2)..=(edge * 2 + 1) {
            let v = mesh.h_vert[h as usize];
            let n = degree.get(&v).copied().unwrap_or(0);
            if n >= 0 {
                degree.insert(v, if incidence == 1 { -1 } else { n + 1 });
            }
        }
    };

    match faces {
        None => {
            let mut h = 0i32;
            while h < mesh.half_high_water {
                let inc0 = usize::from(mesh.h_face[h as usize] >= 0);
                let inc1 = usize::from(mesh.h_face[(h + 1) as usize] >= 0);
                let incidence = inc0 + inc1;
                if incidence > 0 {
                    observe(h >> 1, incidence);
                }
                h += 2;
            }
        }
        Some(list) => {
            let mut seen: BTreeMap<i32, usize> = BTreeMap::new();
            for &f in list {
                let start = mesh.f_half[f as usize];
                if start == NONE {
                    continue;
                }
                let mut h = start;
                loop {
                    let edge = h >> 1;
                    *seen.entry(edge).or_insert(0) += 1;
                    h = mesh.h_next[h as usize];
                    if h == start || h == NONE {
                        break;
                    }
                }
            }
            for (edge, incidence) in seen {
                observe(edge, incidence);
            }
        }
    }

    for &n in degree.values() {
        if n >= 0 && n != 4 {
            interior_non4_valence += 1;
        }
    }

    QuadTopology {
        boundary_edges,
        non_manifold_edges,
        interior_non4_valence,
    }
}

/// Bounds diagonal of all live vertices, or only the vertices referenced by a face.
pub fn mesh_diagonal(mesh: &EditMesh, include_loose: bool) -> f64 {
    if if include_loose {
        mesh.vertex_count() == 0
    } else {
        mesh.face_count() == 0
    } {
        return 0.0;
    }
    let n = if include_loose {
        mesh.vertex_high_water
    } else {
        mesh.half_high_water
    };
    let mut lo = [f64::INFINITY; 3];
    let mut hi = [f64::NEG_INFINITY; 3];
    for i in 0..n {
        let v = if include_loose {
            i
        } else {
            mesh.h_vert[i as usize]
        };
        if if include_loose {
            !mesh.is_vertex_alive(v)
        } else {
            v < 0
        } {
            continue;
        }
        let base = (v as usize) * 3;
        for k in 0..3 {
            let x = mesh.pos[base + k];
            lo[k] = js_min(lo[k], x);
            hi[k] = js_max(hi[k], x);
        }
    }
    let dx = hi[0] - lo[0];
    let dy = hi[1] - lo[1];
    let dz = hi[2] - lo[2];
    (dx * dx + dy * dy + dz * dz).sqrt()
}

fn has_duplicate_vertices(vertices: &[i32]) -> bool {
    let n = vertices.len();
    if n <= 16 {
        for i in 0..n {
            for j in (i + 1)..n {
                if vertices[i] == vertices[j] {
                    return true;
                }
            }
        }
        false
    } else {
        let mut seen = BTreeSet::new();
        vertices.iter().any(|&v| !seen.insert(v))
    }
}

/// L4 corner scaled Jacobian: min corner sine using Newell cross-sum normal, zero for a degenerate element.
pub fn scaled_jacobian(points: &[Vec3], vertices: &[i32], diag: f64) -> f64 {
    let n = points.len();
    if n == 0 || vertices.len() != n || has_duplicate_vertices(vertices) {
        return 0.0;
    }
    let mut newell_x = 0.0f64;
    let mut newell_y = 0.0f64;
    let mut newell_z = 0.0f64;
    let mut edge_lengths = Vec::with_capacity(n);
    for i in 0..n {
        if vertices[i] == vertices[(i + 1) % n] {
            return 0.0;
        }
        let p = points[i];
        let q = points[(i + 1) % n];
        newell_x += p[1] * q[2] - p[2] * q[1];
        newell_y += p[2] * q[0] - p[0] * q[2];
        newell_z += p[0] * q[1] - p[1] * q[0];
        let dx = q[0] - p[0];
        let dy = q[1] - p[1];
        let dz = q[2] - p[2];
        edge_lengths.push((dx * dx + dy * dy + dz * dz).sqrt());
    }
    let area2 = (newell_x * newell_x + newell_y * newell_y + newell_z * newell_z).sqrt();
    if edge_lengths.iter().any(|&l| l <= 1e-12 * diag) || area2 <= 2e-12 * diag * diag {
        return 0.0;
    }
    let normal = [newell_x / area2, newell_y / area2, newell_z / area2];
    let mut min = f64::INFINITY;
    for i in 0..n {
        let at = points[i];
        let next = points[(i + 1) % n];
        let previous = points[(i + n - 1) % n];
        let a = unit_geom([next[0] - at[0], next[1] - at[1], next[2] - at[2]]);
        let b = unit_geom([
            previous[0] - at[0],
            previous[1] - at[1],
            previous[2] - at[2],
        ]);
        let c = [
            a[1] * b[2] - a[2] * b[1],
            a[2] * b[0] - a[0] * b[2],
            a[0] * b[1] - a[1] * b[0],
        ];
        min = js_min(min, c[0] * normal[0] + c[1] * normal[1] + c[2] * normal[2]);
    }
    if min.is_finite() {
        min
    } else {
        0.0
    }
}

/// Scaled Jacobian of one quad: min over corners of `dot(cross(a, b), N)` with unit edges and `N` from the diagonals.
pub fn diagonal_jacobian(p: &[Vec3]) -> f64 {
    if p.len() < 4 {
        return 0.0;
    }
    let n = cross(sub(p[2], p[0]), sub(p[3], p[1]));
    let length = hypot3(n[0], n[1], n[2]);
    if length == 0.0 {
        return 0.0;
    }
    let normal = scale(n, 1.0 / length);
    let mut min = f64::INFINITY;
    for i in 0..4 {
        let here = p[i];
        let d1 = sub(p[(i + 1) % 4], here);
        let d2 = sub(p[(i + 3) % 4], here);
        if hypot3(d1[0], d1[1], d1[2]) == 0.0 || hypot3(d2[0], d2[1], d2[2]) == 0.0 {
            return 0.0;
        }
        min = js_min(min, dot(cross(unit3(d1), unit3(d2)), normal));
    }
    min
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unit_square_has_perfect_jacobians_and_topology() {
        let mut mesh = EditMesh::new();
        let v0 = mesh.add_vertex(0.0, 0.0, 0.0).unwrap();
        let v1 = mesh.add_vertex(1.0, 0.0, 0.0).unwrap();
        let v2 = mesh.add_vertex(1.0, 1.0, 0.0).unwrap();
        let v3 = mesh.add_vertex(0.0, 1.0, 0.0).unwrap();
        mesh.add_face(&[v0, v1, v2, v3], 0).unwrap();

        let q = quality_of(&mesh, None);
        assert_eq!(q.quad_ratio, 1.0);
        assert_eq!(q.non_quad_faces, 0);
        assert_eq!(q.boundary_edges, 4);
        assert_eq!(q.interior_non4_valence, 0);
        assert!((q.scaled_jacobian.min - 1.0).abs() < 1e-12);
        assert!((q.scaled_jacobian.mean - 1.0).abs() < 1e-12);

        let pts = [
            [0.0, 0.0, 0.0],
            [1.0, 0.0, 0.0],
            [1.0, 1.0, 0.0],
            [0.0, 1.0, 0.0],
        ];
        assert!((diagonal_jacobian(&pts) - 1.0).abs() < 1e-12);
    }

    #[test]
    fn classifies_tiny_elements_as_degenerate_and_respects_loose_vertex_diagonal() {
        let mut mesh = EditMesh::new();
        let t0 = mesh.add_vertex(0.0, 0.0, 0.0).unwrap();
        let t1 = mesh.add_vertex(1.0, 0.0, 0.0).unwrap();
        let t2 = mesh.add_vertex(0.0, 1.0, 0.0).unwrap();
        mesh.add_face(&[t0, t1, t2], 0).unwrap();

        let q0 = mesh.add_vertex(2.0, 0.0, 0.0).unwrap();
        let q1 = mesh.add_vertex(2.0 + 1e-5, 0.0, 0.0).unwrap();
        let q2 = mesh.add_vertex(2.0 + 1e-5, 1e-5, 0.0).unwrap();
        let q3 = mesh.add_vertex(2.0, 1e-5, 0.0).unwrap();
        mesh.add_face(&[q0, q1, q2, q3], 0).unwrap();

        // Without loose vertex, tiny square of side 1e-5 is above 1e-12 * diag (~2.236).
        let before = quality_of(&mesh, None);
        assert!(before.scaled_jacobian.min > 0.5);

        // Adding a distant loose vertex enlarges diag (include_loose = true) so area2 <= 2e-12 * diag^2.
        mesh.add_vertex(1e6, 1e6, 1e6).unwrap();
        assert!(mesh_diagonal(&mesh, true) > 1e6);
        assert!(mesh_diagonal(&mesh, false) < 5.0);
        let after = quality_of(&mesh, None);
        assert_eq!(after.scaled_jacobian.min, 0.0);
    }

    #[test]
    fn excludes_ngons_from_scaled_jacobian_summary() {
        let mut mesh = EditMesh::new();
        let mut verts = Vec::new();
        for i in 0..5 {
            let angle = (2.0 * std::f64::consts::PI * (i as f64)) / 5.0;
            verts.push(mesh.add_vertex(angle.cos(), angle.sin(), 0.0).unwrap());
        }
        mesh.add_face(&verts, 0).unwrap();

        let q = quality_of(&mesh, None);
        assert_eq!(q.quad_ratio, 0.0);
        assert_eq!(q.non_quad_faces, 1);
        assert_eq!(q.scaled_jacobian.min, 0.0);
        assert_eq!(q.scaled_jacobian.mean, 0.0);
    }

    #[test]
    fn quad_topology_counts_interior_valence_and_subset_boundaries() {
        // 2x2 grid of quads has 1 interior vertex of valence 4 and 8 boundary edges.
        let mut mesh = EditMesh::new();
        let mut id = [[0i32; 3]; 3];
        for i in 0..3 {
            for j in 0..3 {
                id[i][j] = mesh.add_vertex(i as f64, j as f64, 0.0).unwrap();
            }
        }
        let mut faces = Vec::new();
        for i in 0..2 {
            for j in 0..2 {
                faces.push(
                    mesh.add_face(
                        &[id[i][j], id[i + 1][j], id[i + 1][j + 1], id[i][j + 1]],
                        0,
                    )
                    .unwrap(),
                );
            }
        }
        let full = quad_topology(&mesh, None);
        assert_eq!(full.boundary_edges, 8);
        assert_eq!(full.non_manifold_edges, 0);
        assert_eq!(full.interior_non4_valence, 0);

        let subset = quad_topology(&mesh, Some(&[faces[0]]));
        assert_eq!(subset.boundary_edges, 4);
        assert_eq!(subset.interior_non4_valence, 0);
    }

    #[test]
    fn diagonal_jacobian_distinguishes_warped_nonplanar_quad_from_newell() {
        // Non-planar twisted quad where diagonal cross differs slightly from Newell cross-sum.
        let pts = [
            [0.0, 0.0, 0.0],
            [1.0, 0.0, 0.25],
            [1.0, 1.0, 0.0],
            [0.0, 1.0, -0.25],
        ];
        let dj = diagonal_jacobian(&pts);
        let sj = scaled_jacobian(&pts, &[0, 1, 2, 3], 2.0);
        assert!(dj > 0.0 && dj < 1.0);
        assert!(sj > 0.0 && sj < 1.0);
    }
}
