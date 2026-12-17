//! Field contract shared by the quad-meshing stages: cross field (4-RoSy),
//! Instant Meshes position field (4-PoSy), and QuadriFlow integer offset rounding.

use super::trimesh::{dot3, js_round, TriMesh, Vec3};

/// Where a field stores its samples: one per triangle or one per mesh vertex.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FieldSite {
    Face,
    Vertex,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Singularity {
    /// Vertex id for a face field, triangle id for a vertex field.
    pub at: u32,
    /// Index in quarter turns (`+1` = `+1/4`); never `0`.
    pub index: i32,
}

/// A 4-RoSy cross field storing unit normal and representative unit tangent `q` per site.
#[derive(Debug, Clone, PartialEq)]
pub struct CrossField {
    pub site: FieldSite,
    pub mesh: TriMesh,
    /// Unit normal per site, 3 numbers per site.
    pub normal: Vec<f64>,
    /// Unit tangent representative `q` per site, 3 numbers per site, orthogonal to `normal`.
    pub direction: Vec<f64>,
    /// `1` where the site was a hard constraint (feature alignment or pin), else `0`.
    pub fixed: Vec<u8>,
    /// Nonzero indices in quarter turns. On a closed mesh the indices sum to `4 * chi`.
    pub singularities: Vec<Singularity>,
}

/// A 4-PoSy position field (Instant Meshes): local quad lattice per vertex with spacing `scale`.
#[derive(Debug, Clone, PartialEq)]
pub struct PositionField {
    pub orientation: CrossField,
    /// Target edge length of the quad lattice, in mesh units.
    pub scale: f64,
    /// Lattice origin per vertex, 3 numbers per vertex.
    pub origin: Vec<f64>,
    /// Input vertex id per field-mesh vertex.
    pub vertex_source: Vec<u32>,
}

/// Quarter-turn rotation in `0..4`.
pub type QuarterTurn = u8;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ExtrinsicMatch {
    pub a: QuarterTurn,
    pub b: QuarterTurn,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PositionMatch {
    /// Lattice point of vertex `i` nearest the shared middle point.
    pub pi: Vec3,
    /// Lattice point of vertex `j` matched to `pi`.
    pub pj: Vec3,
    /// Squared distance between `pi` and `pj`; zero when the two lattices agree.
    pub error: f64,
    /// Integer offset from origin `i` to origin `j` in vertex `i`'s frame `{q_i, n_i x q_i}`.
    pub offset: [f64; 2],
}

#[inline]
fn at(values: &[f64], site: usize) -> Vec3 {
    let o = 3 * site;
    [values[o], values[o + 1], values[o + 2]]
}

#[inline]
fn axpy(o: Vec3, a: Vec3, sa: f64, b: Vec3, sb: f64) -> Vec3 {
    [
        o[0] + a[0] * sa + b[0] * sb,
        o[1] + a[1] * sa + b[1] * sb,
        o[2] + a[2] * sa + b[2] * sb,
    ]
}

/// The `k`-th quarter turn of `q` about `n`: `q`, `n x q`, `-q`, `-(n x q)`.
#[inline]
pub fn rotate_quarter(q: Vec3, n: Vec3, k: i32) -> Vec3 {
    let t = [
        n[1] * q[2] - n[2] * q[1],
        n[2] * q[0] - n[0] * q[2],
        n[0] * q[1] - n[1] * q[0],
    ];
    match k.rem_euclid(4) {
        0 => q,
        1 => t,
        2 => [-q[0], -q[1], -q[2]],
        _ => [-t[0], -t[1], -t[2]],
    }
}

/// Extrinsic 4-RoSy matching of Jakob et al. 2015 (`compat_orientation_extrinsic_4`).
pub fn match_extrinsic(field: &CrossField, a: usize, b: usize) -> ExtrinsicMatch {
    let qa = at(&field.direction, a);
    let na = at(&field.normal, a);
    let qb = at(&field.direction, b);
    let nb = at(&field.normal, b);
    let a_axes = [qa, rotate_quarter(qa, na, 1)];
    let b_axes = [qb, rotate_quarter(qb, nb, 1)];
    let mut best = f64::NEG_INFINITY;
    let mut ka: QuarterTurn = 0;
    let mut kb: QuarterTurn = 0;
    for (i, &ai) in a_axes.iter().enumerate() {
        for (j, &bj) in b_axes.iter().enumerate() {
            let d = ai[0] * bj[0] + ai[1] * bj[1] + ai[2] * bj[2];
            let ad = d.abs();
            if ad > best {
                best = ad;
                ka = i as QuarterTurn;
                kb = (if d < 0.0 { j + 2 } else { j }) as QuarterTurn;
            }
        }
    }
    ExtrinsicMatch { a: ka, b: kb }
}

/// Jakob et al. 2015 `middle_point`: midpoint corrected toward both tangent planes.
pub fn middle_point(p0: Vec3, n0: Vec3, p1: Vec3, n1: Vec3) -> Vec3 {
    let n0p0 = dot3(n0, p0);
    let n0p1 = dot3(n0, p1);
    let n1p0 = dot3(n1, p0);
    let n1p1 = dot3(n1, p1);
    let n0n1 = dot3(n0, n1);
    let denom = 1.0 / (1.0 - n0n1 * n0n1 + 1e-4);
    let l0 = 2.0 * (n0p1 - n0p0 - n0n1 * (n1p0 - n1p1)) * denom;
    let l1 = 2.0 * (n1p0 - n1p1 - n0n1 * (n0p1 - n0p0)) * denom;
    [
        0.5 * (p0[0] + p1[0]) - 0.25 * (n0[0] * l0 + n1[0] * l1),
        0.5 * (p0[1] + p1[1]) - 0.25 * (n0[1] * l0 + n1[1] * l1),
        0.5 * (p0[2] + p1[2]) - 0.25 * (n0[2] * l0 + n1[2] * l1),
    ]
}

/// Integer lattice index `(a, b)` of `p` in `{o + scale * (a * q + b * (n x q))}`, floored.
pub fn position_floor_index(o: Vec3, q: Vec3, n: Vec3, p: Vec3, scale: f64) -> [f64; 2] {
    let t = rotate_quarter(q, n, 1);
    let d = [p[0] - o[0], p[1] - o[1], p[2] - o[2]];
    [(dot3(q, d) / scale).floor(), (dot3(t, d) / scale).floor()]
}

/// The lattice point at index `(a, b)`: `o + scale * (a * q + b * (n x q))`.
pub fn lattice_point(o: Vec3, q: Vec3, n: Vec3, index: [f64; 2], scale: f64) -> Vec3 {
    axpy(o, q, index[0] * scale, rotate_quarter(q, n, 1), index[1] * scale)
}

/// Jakob et al. 2015 `position_round_4`: nearest lattice point to `p`'s tangent-plane projection.
pub fn position_round(o: Vec3, q: Vec3, n: Vec3, p: Vec3, scale: f64) -> Vec3 {
    let t = rotate_quarter(q, n, 1);
    let d = [p[0] - o[0], p[1] - o[1], p[2] - o[2]];
    lattice_point(
        o,
        q,
        n,
        [js_round(dot3(q, d) / scale), js_round(dot3(t, d) / scale)],
        scale,
    )
}

/// Real-valued lattice coordinates of `p` in vertex `v`'s lattice.
pub fn lattice_coordinates(field: &PositionField, v: usize, p: Vec3) -> [f64; 2] {
    let o = at(&field.origin, v);
    let q = at(&field.orientation.direction, v);
    let t = rotate_quarter(q, at(&field.orientation.normal, v), 1);
    let d = [p[0] - o[0], p[1] - o[1], p[2] - o[2]];
    [dot3(q, d) / field.scale, dot3(t, d) / field.scale]
}

/// Extrinsic 4-PoSy matching of Jakob et al. 2015 (`compat_position_extrinsic_index_4`).
/// Always evaluates the unordered pair with the smaller index first so corner ties agree
/// in both edge directions.
pub fn match_position(field: &PositionField, i: usize, j: usize) -> PositionMatch {
    if i > j {
        let m = match_position_ordered(field, j, i);
        return PositionMatch {
            pi: m.pj,
            pj: m.pi,
            error: m.error,
            offset: [-m.offset[0], -m.offset[1]],
        };
    }
    match_position_ordered(field, i, j)
}

fn match_position_ordered(field: &PositionField, i: usize, j: usize) -> PositionMatch {
    let cross = &field.orientation;
    let s = field.scale;
    let ni = at(&cross.normal, i);
    let nj = at(&cross.normal, j);
    let turn = match_extrinsic(cross, i, j);
    let qi = rotate_quarter(at(&cross.direction, i), ni, turn.a as i32);
    let qj = rotate_quarter(at(&cross.direction, j), nj, turn.b as i32);
    let oi = at(&field.origin, i);
    let oj = at(&field.origin, j);
    let middle = middle_point(
        at(&cross.mesh.positions, i),
        ni,
        at(&cross.mesh.positions, j),
        nj,
    );
    let fi = position_floor_index(oi, qi, ni, middle, s);
    let fj = position_floor_index(oj, qj, nj, middle, s);
    let mut best = f64::INFINITY;
    let mut bi = fi;
    let mut bj = fj;
    for ci in 0..4usize {
        let ii = [fi[0] + (ci & 1) as f64, fi[1] + (ci >> 1) as f64];
        let pi = lattice_point(oi, qi, ni, ii, s);
        for cj in 0..4usize {
            let jj = [fj[0] + (cj & 1) as f64, fj[1] + (cj >> 1) as f64];
            let pj = lattice_point(oj, qj, nj, jj, s);
            let dx = pi[0] - pj[0];
            let dy = pi[1] - pj[1];
            let dz = pi[2] - pj[2];
            let e = dx * dx + dy * dy + dz * dz;
            if e < best {
                best = e;
                bi = ii;
                bj = jj;
            }
        }
    }
    let raw = [bi[0] - bj[0], bi[1] - bj[1]];
    PositionMatch {
        pi: lattice_point(oi, qi, ni, bi, s),
        pj: lattice_point(oj, qj, nj, bj, s),
        error: best,
        offset: if turn.a == 1 {
            [-raw[1], raw[0]]
        } else {
            raw
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::quad::trimesh::unit3;

    fn pair(p: [Vec3; 2], n: [Vec3; 2], q: [Vec3; 2], o: [Vec3; 2], scale: f64) -> PositionField {
        PositionField {
            orientation: CrossField {
                site: FieldSite::Vertex,
                mesh: TriMesh {
                    positions: vec![
                        p[0][0], p[0][1], p[0][2], p[1][0], p[1][1], p[1][2], 0.0, 0.0, 0.0,
                    ],
                    triangles: vec![0, 1, 2],
                },
                normal: vec![n[0][0], n[0][1], n[0][2], n[1][0], n[1][1], n[1][2]],
                direction: vec![q[0][0], q[0][1], q[0][2], q[1][0], q[1][1], q[1][2]],
                fixed: vec![0, 0],
                singularities: vec![],
            },
            scale,
            origin: vec![o[0][0], o[0][1], o[0][2], o[1][0], o[1][1], o[1][2]],
            vertex_source: vec![0, 1],
        }
    }

    fn world_offset(field: &PositionField, offset: [f64; 2]) -> Vec3 {
        let q = at(&field.orientation.direction, 0);
        let n = at(&field.orientation.normal, 0);
        let t = rotate_quarter(q, n, 1);
        let s = field.scale;
        [
            s * (offset[0] * q[0] + offset[1] * t[0]),
            s * (offset[0] * q[1] + offset[1] * t[1]),
            s * (offset[0] * q[2] + offset[1] * t[2]),
        ]
    }

    #[test]
    fn middle_point_flat_and_curved() {
        let m = middle_point([0.0, 0.0, 0.0], [0.0, 0.0, 1.0], [2.0, 4.0, 0.0], [0.0, 0.0, 1.0]);
        assert!((m[0] - 1.0).abs() < 1e-12);
        assert!((m[1] - 2.0).abs() < 1e-12);
        assert!(m[2].abs() < 1e-12);

        let p0 = unit3([1.0, 0.0, 0.3]);
        let p1 = unit3([0.3, 0.0, 1.0]);
        let mc = middle_point(p0, p0, p1, p1);
        let plane = |p: Vec3, x: Vec3| p[0] * (x[0] - p[0]) + p[1] * (x[1] - p[1]) + p[2] * (x[2] - p[2]);
        let chord = [0.5 * (p0[0] + p1[0]), 0.5 * (p0[1] + p1[1]), 0.5 * (p0[2] + p1[2])];
        assert!(plane(p0, mc).abs() < 0.05 * plane(p0, chord).abs());
        assert!(plane(p1, mc).abs() < 0.05 * plane(p1, chord).abs());
    }

    #[test]
    fn position_round_idempotent() {
        let o = [0.1, 0.2, 0.0];
        let q = unit3([1.0, 1.0, 0.0]);
        let n = [0.0, 0.0, 1.0];
        for k in 0..20 {
            let p = [0.37 * k as f64 - 3.0, 0.53 * ((k * 7) % 11) as f64 - 2.0, 0.0];
            let r = position_round(o, q, n, p, 0.5);
            let d = ((r[0] - p[0]).powi(2) + (r[1] - p[1]).powi(2)).sqrt();
            assert!(d <= 0.5 * std::f64::consts::FRAC_1_SQRT_2 + 1e-12);
            let again = position_round(o, q, n, r, 0.5);
            assert!((again[0] - r[0]).abs() < 1e-12);
            assert!((again[1] - r[1]).abs() < 1e-12);
        }
    }

    #[test]
    fn match_position_recovers_offsets_and_is_antisymmetric() {
        let s = 0.25;
        let cases: [(&str, [Vec3; 2], [Vec3; 2]); 3] = [
            (
                "flat-aligned",
                [[0.0, 0.0, 1.0], [0.0, 0.0, 1.0]],
                [unit3([1.0, 0.2, 0.0]), unit3([1.0, 0.2, 0.0])],
            ),
            (
                "flat-turned",
                [[0.0, 0.0, 1.0], [0.0, 0.0, 1.0]],
                [unit3([1.0, 0.2, 0.0]), unit3([-0.2, 1.0, 0.0])],
            ),
            (
                "tilted-a1",
                [[0.0, 0.0, 1.0], unit3([0.6, 0.0, 0.8])],
                [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0]],
            ),
        ];
        for (name, n, q) in cases {
            for [a, b] in [[0, 0], [1, 0], [0, 1], [-1, 0], [0, -1], [1, 1]] {
                for k in 0..4 {
                    let qi = rotate_quarter(q[0], n[0], k);
                    let ti = rotate_quarter(q[0], n[0], 1);
                    let oi = [0.01, -0.02, 0.0];
                    let oj = [
                        oi[0] + s * (a as f64 * q[0][0] + b as f64 * ti[0]),
                        oi[1] + s * (a as f64 * q[0][1] + b as f64 * ti[1]),
                        oi[2] + s * (a as f64 * q[0][2] + b as f64 * ti[2]),
                    ];
                    let field = pair([[0.0, 0.0, 0.0], [0.3 * s, 0.2 * s, 0.0]], n, [qi, q[1]], [oi, oj], s);
                    let m = match_position(&field, 0, 1);
                    let rev = match_position(&field, 1, 0);
                    assert_eq!(rev.offset, [-m.offset[0], -m.offset[1]]);
                    assert_eq!(rev.pi, m.pj);
                    assert_eq!(rev.pj, m.pi);
                    let w = world_offset(&field, m.offset);
                    let want = [oj[0] - oi[0], oj[1] - oi[1], oj[2] - oi[2]];
                    if name.starts_with("flat") {
                        assert!(m.error < 1e-20);
                        for axis in 0..3 {
                            assert!((w[axis] - want[axis]).abs() < 1e-12);
                        }
                    } else {
                        assert!(w[2].abs() < 1e-12);
                        assert!((w[0] - want[0]).abs() < 1e-12);
                        assert!((w[1] - want[1]).abs() < 1e-12);
                    }
                }
            }
        }
    }

    #[test]
    fn lattice_coordinates_inverts_parametrization() {
        let q = unit3([1.0, 2.0, 0.0]);
        let n = [[0.0, 0.0, 1.0], [0.0, 0.0, 1.0]];
        let field = pair(
            [[0.0, 0.0, 0.0], [1.0, 0.0, 0.0]],
            n,
            [q, q],
            [[1.0, 1.0, 0.0], [0.0, 0.0, 0.0]],
            0.5,
        );
        let t = rotate_quarter(q, [0.0, 0.0, 1.0], 1);
        let p = [
            1.0 + 0.5 * (3.0 * q[0] - 2.0 * t[0]),
            1.0 + 0.5 * (3.0 * q[1] - 2.0 * t[1]),
            0.0,
        ];
        let [a, b] = lattice_coordinates(&field, 0, p);
        assert!((a - 3.0).abs() < 1e-12);
        assert!((b + 2.0).abs() < 1e-12);
    }
}
