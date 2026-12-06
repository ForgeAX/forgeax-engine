//! Smooth 2-RoSy tangent line field (Instant Meshes orientation phase mod pi).

use std::collections::{BTreeMap, BTreeSet, HashSet};

use crate::dmath::{atan2, cos, sin};
use crate::mesh::geom::{cross, dot, length, sub, Vec3};

#[derive(Debug, Clone)]
pub enum Flow {
    Along(Vec3),
    Around { axis: Vec3, center: Vec3 },
    From(Vec3),
    Curve(Vec<Vec3>),
}

#[derive(Debug, Clone)]
pub struct RemeshGuide {
    pub faces: Option<HashSet<i32>>,
    pub flow: Flow,
    pub anisotropy: Option<f64>,
}

pub fn tangent(d: Vec3, n: Vec3) -> Option<Vec3> {
    let k = dot(d, n);
    let t = [d[0] - k * n[0], d[1] - k * n[1], d[2] - k * n[2]];
    let l = length(t);
    if l > 1e-12 {
        Some([t[0] / l, t[1] / l, t[2] / l])
    } else {
        None
    }
}

pub fn flow_at(flow: &Flow, p: Vec3, n: Vec3) -> Option<Vec3> {
    match flow {
        Flow::Along(dir) => tangent(*dir, n),
        Flow::Around { axis, center } => tangent(cross(*axis, sub(p, *center)), n),
        Flow::From(origin) => tangent(sub(p, *origin), n),
        Flow::Curve(points) => {
            let mut best: Option<Vec3> = None;
            let mut best_d2 = f64::INFINITY;
            for i in 0..points.len().saturating_sub(1) {
                let a = points[i];
                let b = points[i + 1];
                let ab = sub(b, a);
                let l2 = dot(ab, ab);
                if l2 == 0.0 {
                    continue;
                }
                let t = (dot(sub(p, a), ab) / l2).clamp(0.0, 1.0);
                let q = [a[0] + ab[0] * t, a[1] + ab[1] * t, a[2] + ab[2] * t];
                let dq = sub(p, q);
                let d2 = dot(dq, dq);
                if d2 < best_d2 {
                    best_d2 = d2;
                    best = Some(ab);
                }
            }
            best.and_then(|ab| tangent(ab, n))
        }
    }
}

pub fn line_angle(a: Vec3, b: Vec3) -> f64 {
    let denom = length(a) * length(b);
    let c = if denom > 0.0 {
        dot(a, b).abs() / denom
    } else {
        0.0
    };
    let k = c.min(1.0);
    atan2((1.0 - k * k).max(0.0).sqrt(), k) * 180.0 / std::f64::consts::PI
}

fn solve3(a_in: &[f64; 9], r_in: &[f64; 3]) -> Option<[f64; 3]> {
    let mut m = *a_in;
    let mut b = *r_in;
    for c in 0..3 {
        let mut pivot = c;
        for i in (c + 1)..3 {
            if m[i * 3 + c].abs() > m[pivot * 3 + c].abs() {
                pivot = i;
            }
        }
        if m[pivot * 3 + c].abs() < 1e-12 {
            return None;
        }
        for k in 0..3 {
            m.swap(c * 3 + k, pivot * 3 + k);
        }
        b.swap(c, pivot);
        for i in 0..3 {
            if i == c {
                continue;
            }
            let q = m[i * 3 + c] / m[c * 3 + c];
            for k in 0..3 {
                m[i * 3 + k] -= q * m[c * 3 + k];
            }
            b[i] -= q * b[c];
        }
    }
    Some([b[0] / m[0], b[1] / m[4], b[2] / m[8]])
}

fn tangent_frame(n: Vec3) -> (Vec3, Vec3) {
    let helper = if n[0].abs() < 0.9 {
        [1.0, 0.0, 0.0]
    } else {
        [0.0, 1.0, 0.0]
    };
    let t1 = tangent(helper, n).unwrap_or([1.0, 0.0, 0.0]);
    (t1, cross(n, t1))
}

fn doubled(d: Vec3, frame: (Vec3, Vec3)) -> Option<[f64; 2]> {
    let c = dot(d, frame.0);
    let s = dot(d, frame.1);
    let l2 = c * c + s * s;
    if !(l2 > 1e-24) {
        return None;
    }
    Some([(c * c - s * s) / l2, (2.0 * c * s) / l2])
}

fn halved(xy: [f64; 2], frame: (Vec3, Vec3)) -> Vec3 {
    let theta = atan2(xy[1], xy[0]) / 2.0;
    let c = cos(theta);
    let s = sin(theta);
    [
        c * frame.0[0] + s * frame.1[0],
        c * frame.0[1] + s * frame.1[1],
        c * frame.0[2] + s * frame.1[2],
    ]
}

pub struct LineField {
    pub field: Vec<f64>,
    pub normals: Vec<f64>,
    pub constrained: usize,
    pub roughness: f64,
}

pub fn build_line_field<F>(
    positions: &[f64],
    triangles: &[i32],
    principal: bool,
    constraints: &[(usize, usize)],
    data_fn: Option<F>,
) -> LineField
where
    F: FnMut(usize, Vec3, Vec3) -> Option<Vec3>,
{
    build_line_field_with_options(
        positions,
        triangles,
        principal,
        constraints,
        4.0,
        30,
        data_fn,
    )
}

pub fn build_line_field_with_options<F>(
    positions: &[f64],
    triangles: &[i32],
    principal: bool,
    constraints: &[(usize, usize)],
    data_weight: f64,
    iterations: usize,
    mut data_fn: Option<F>,
) -> LineField
where
    F: FnMut(usize, Vec3, Vec3) -> Option<Vec3>,
{
    let n = positions.len() / 3;
    let p = |v: usize| [positions[v * 3], positions[v * 3 + 1], positions[v * 3 + 2]];
    let mut normals = vec![0.0; n * 3];
    let mut neighbours: Vec<BTreeSet<usize>> = vec![BTreeSet::new(); n];
    let mut data: Vec<Option<[f64; 2]>> = vec![None; n];
    let mut data_sum = vec![[0.0, 0.0]; n];
    let tri_count = triangles.len() / 3;
    let mut tri_data: Vec<Option<Vec3>> = Vec::with_capacity(tri_count);

    for t in 0..tri_count {
        let ids = [
            triangles[t * 3] as usize,
            triangles[t * 3 + 1] as usize,
            triangles[t * 3 + 2] as usize,
        ];
        let a = p(ids[0]);
        let b = p(ids[1]);
        let c = p(ids[2]);
        let face = cross(sub(b, a), sub(c, a));
        for &v in &ids {
            normals[v * 3] += face[0];
            normals[v * 3 + 1] += face[1];
            normals[v * 3 + 2] += face[2];
            for &u in &ids {
                if u != v {
                    neighbours[v].insert(u);
                }
            }
        }
        let l = length(face);
        let unit = if l > 0.0 {
            [face[0] / l, face[1] / l, face[2] / l]
        } else {
            [0.0, 0.0, 1.0]
        };
        let centroid = [
            (a[0] + b[0] + c[0]) / 3.0,
            (a[1] + b[1] + c[1]) / 3.0,
            (a[2] + b[2] + c[2]) / 3.0,
        ];
        tri_data.push(data_fn.as_mut().and_then(|f| f(t, centroid, unit)));
    }

    for v in 0..n {
        let m = [normals[v * 3], normals[v * 3 + 1], normals[v * 3 + 2]];
        let l = length(m);
        let unit = if l > 0.0 {
            [m[0] / l, m[1] / l, m[2] / l]
        } else {
            [0.0, 0.0, 1.0]
        };
        normals[v * 3] = unit[0];
        normals[v * 3 + 1] = unit[1];
        normals[v * 3 + 2] = unit[2];
    }
    let n_of = |v: usize| [normals[v * 3], normals[v * 3 + 1], normals[v * 3 + 2]];
    let frames: Vec<(Vec3, Vec3)> = (0..n).map(|v| tangent_frame(n_of(v))).collect();

    for t in 0..tri_count {
        let Some(d) = tri_data[t] else { continue };
        for k in 0..3 {
            let v = triangles[t * 3 + k] as usize;
            if let Some(w) = doubled(d, frames[v]) {
                data_sum[v][0] += w[0];
                data_sum[v][1] += w[1];
            }
        }
    }

    if principal {
        for v in 0..n {
            let nv = n_of(v);
            let f = frames[v];
            let mut a = [0.0; 9];
            let mut r = [0.0; 3];
            for &u in &neighbours[v] {
                let e = sub(p(u), p(v));
                let l2 = dot(e, e);
                let Some(w) = doubled(e, f) else { continue };
                if l2 == 0.0 {
                    continue;
                }
                let kappa = dot(sub(n_of(u), nv), e) / l2;
                let row = [1.0, w[0], w[1]];
                for i in 0..3 {
                    r[i] += row[i] * kappa;
                    for k in 0..3 {
                        a[i * 3 + k] += row[i] * row[k];
                    }
                }
            }
            if let Some(x) = solve3(&a, &r) {
                data_sum[v][0] -= x[1];
                data_sum[v][1] -= x[2];
            }
        }
    }

    for v in 0..n {
        let s = data_sum[v];
        let l = (s[0] * s[0] + s[1] * s[1]).sqrt();
        if l > 1e-12 {
            data[v] = Some([s[0] / l, s[1] / l]);
        }
    }

    let mut fixed_sum: BTreeMap<usize, [f64; 2]> = BTreeMap::new();
    for &(a, b) in constraints {
        if a >= n || b >= n {
            continue;
        }
        let e = sub(p(b), p(a));
        for v in [a, b] {
            if let Some(w) = doubled(e, frames[v]) {
                let s = fixed_sum.entry(v).or_insert([0.0, 0.0]);
                s[0] += w[0];
                s[1] += w[1];
            }
        }
    }

    let mut fixed: HashSet<usize> = HashSet::new();
    let mut current: Vec<Option<[f64; 2]>> = data.clone();
    for (v, s) in fixed_sum {
        let l = (s[0] * s[0] + s[1] * s[1]).sqrt();
        if !(l > 1e-6) {
            continue;
        }
        fixed.insert(v);
        let along = [s[0] / l, s[1] / l];
        let across = data[v].is_some_and(|d| along[0] * d[0] + along[1] * d[1] < 0.0);
        current[v] = Some(if across {
            [-along[0], -along[1]]
        } else {
            along
        });
    }

    for _pass in 0..iterations {
        for v in 0..n {
            if fixed.contains(&v) {
                continue;
            }
            let f = frames[v];
            let (mut x, mut y) = match data[v] {
                Some(d) => (data_weight * d[0], data_weight * d[1]),
                None => (0.0, 0.0),
            };
            for &u in &neighbours[v] {
                let Some(cu) = current[u] else { continue };
                let wu = halved(cu, frames[u]);
                let Some(w) = doubled(wu, f) else { continue };
                x += w[0];
                y += w[1];
            }
            let l = (x * x + y * y).sqrt();
            if l > 1e-12 {
                current[v] = Some([x / l, y / l]);
            }
        }
    }

    let mut field = vec![0.0; n * 3];
    for v in 0..n {
        if let Some(cv) = current[v] {
            let w = halved(cv, frames[v]);
            field[v * 3] = w[0];
            field[v * 3 + 1] = w[1];
            field[v * 3 + 2] = w[2];
        }
    }

    let mut total = 0.0;
    let mut edges = 0usize;
    for v in 0..n {
        let a = [field[v * 3], field[v * 3 + 1], field[v * 3 + 2]];
        for &u in &neighbours[v] {
            if u < v {
                continue;
            }
            let b = [field[u * 3], field[u * 3 + 1], field[u * 3 + 2]];
            let carried = if length(a) == 0.0 || length(b) == 0.0 {
                None
            } else {
                tangent(b, n_of(v))
            };
            if let Some(c) = carried {
                total += line_angle(a, c);
                edges += 1;
            }
        }
    }

    LineField {
        field,
        normals,
        constrained: fixed.len(),
        roughness: if edges == 0 {
            0.0
        } else {
            total / (edges as f64)
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn planar_quad_grid_aligns_smoothly_to_constant_flow() {
        let pos = [
            0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 1.0, 0.0, 0.0, 1.0, 0.0,
        ];
        let tris = [0, 1, 2, 0, 2, 3];
        let out = build_line_field_with_options(
            &pos,
            &tris,
            false,
            &[],
            4.0,
            20,
            Some(|_, _, n| flow_at(&Flow::Along([1.0, 0.0, 0.0]), [0.0; 3], n)),
        );
        assert_eq!(out.field.len(), 12);
        assert_eq!(out.normals.len(), 12);
        assert!(out.roughness < 1e-6);
        for v in 0..4 {
            assert!((out.field[v * 3].abs() - 1.0).abs() < 1e-9);
            assert!((out.normals[v * 3 + 2] - 1.0).abs() < 1e-9);
        }
    }
}
