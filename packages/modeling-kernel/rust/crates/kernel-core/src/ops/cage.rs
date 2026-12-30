//! Cage deformation operator (`cage`) using Ju-Schaefer-Warren Mean Value Coordinates
//! over a closed, outward-facing manifold polygon cage.
//!
//! Uses `crate::dmath::{atan2, sin}` for cross-platform bit-exact determinism matching
//! `@forgeax/engine-modeling`'s `deform.ts`.

use std::collections::{HashMap, HashSet};

use crate::dmath::{atan2, sin};
use crate::mesh::geom::{
    cross, dot, face_centroid, face_newell, is_closed, length, scale, sub, volume_about, Vec3,
};
use crate::mesh::rewrite::triangulate_loop;
use crate::mesh::EditMesh;
use crate::ops::packet::{
    json_f64, json_vec3, BinReader, OpDiagnosticMsg, OpError, OpPacketResult, OpReportPacket,
};
use crate::error::KernelError;
use crate::ops::soft::{face_folded, OpBudget, MAX_REPORTED};

#[derive(Debug, Clone, Copy)]
pub struct CageOptions<'a> {
    pub points: &'a [Vec3],
    pub deformed: &'a [Vec3],
    pub faces: &'a [Vec<i32>],
    pub tolerance: f64,
}

fn kernel_err_to_op(err: KernelError) -> OpError {
    OpError::new(err.code.to_modeling_code(), err.reason)
}

#[inline]
fn d_asin(x: f64) -> f64 {
    let c = x.clamp(-1.0, 1.0);
    atan2(c, (1.0 - c * c).max(0.0).sqrt())
}

/// Format a finite `f64` similarly to ECMAScript `Number.prototype.toPrecision(p)`.
fn format_precision(v: f64, p: usize) -> String {
    if !v.is_finite() {
        return format!("{v}");
    }
    let prec = p.max(1);
    if v == 0.0 {
        return if prec == 1 {
            "0".to_string()
        } else {
            format!("0.{}", "0".repeat(prec - 1))
        };
    }
    let neg = v < 0.0;
    let sci = format!("{:.*e}", prec - 1, v.abs());
    let Some((mantissa, exp_str)) = sci.split_once('e') else {
        return format!("{v}");
    };
    let exp: isize = exp_str.parse().unwrap_or(0);
    let digits: String = mantissa.chars().filter(|&c| c != '.').collect();
    let sign = if neg { "-" } else { "" };

    if exp < -6 || exp >= prec as isize {
        let exp_sign = if exp >= 0 { "+" } else { "-" };
        if digits.len() == 1 {
            format!("{sign}{digits}e{exp_sign}{}", exp.abs())
        } else {
            format!(
                "{sign}{}.{}e{exp_sign}{}",
                &digits[..1],
                &digits[1..],
                exp.abs()
            )
        }
    } else if exp < 0 {
        let zeros = (-exp - 1) as usize;
        format!("{sign}0.{}{digits}", "0".repeat(zeros))
    } else {
        let int_len = (exp + 1) as usize;
        if int_len >= digits.len() {
            format!("{sign}{digits}{}", "0".repeat(int_len - digits.len()))
        } else {
            format!("{sign}{}.{}", &digits[..int_len], &digits[int_len..])
        }
    }
}

fn format_i32_array(items: &[i32]) -> String {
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

fn format_vec3_array(items: &[Vec3]) -> String {
    let mut s = String::from("[");
    for (i, &v) in items.iter().enumerate() {
        if i > 0 {
            s.push(',');
        }
        s.push_str(&json_vec3(v));
    }
    s.push(']');
    s
}

fn bounds_of(mesh: &EditMesh, vertices: &[i32]) -> (Vec3, Vec3) {
    let mut lo = [f64::INFINITY; 3];
    let mut hi = [f64::NEG_INFINITY; 3];
    for &v in vertices {
        if !mesh.is_vertex_alive(v) {
            continue;
        }
        let p = mesh.position(v);
        for k in 0..3 {
            lo[k] = lo[k].min(p[k]);
            hi[k] = hi[k].max(p[k]);
        }
    }
    if !lo[0].is_finite() {
        return ([0.0; 3], [0.0; 3]);
    }
    (lo, hi)
}

/// Mean value coordinates of `x` against a closed triangle cage; returns `None` when
/// every triangle degenerates.
pub fn mean_value_weights(
    x: Vec3,
    points: &[Vec3],
    triangles: &[[usize; 3]],
    epsilon: f64,
) -> Option<Vec<f64>> {
    let n = points.len();
    let mut weights = vec![0.0f64; n];
    let mut d = vec![0.0f64; n];
    let mut u: Vec<Vec3> = Vec::with_capacity(n);

    for (j, &p) in points.iter().enumerate() {
        let r = sub(p, x);
        let dj = length(r);
        d[j] = dj;
        if dj < epsilon {
            weights[j] = 1.0;
            return Some(weights);
        }
        u.push(scale(r, 1.0 / dj));
    }

    let mut total = 0.0f64;
    for &tri in triangles {
        let uu = [u[tri[0]], u[tri[1]], u[tri[2]]];
        let mut theta = [0.0f64; 3];
        for i in 0..3 {
            theta[i] = 2.0 * d_asin(length(sub(uu[(i + 1) % 3], uu[(i + 2) % 3])) * 0.5);
        }
        let h = (theta[0] + theta[1] + theta[2]) * 0.5;
        if std::f64::consts::PI - h < epsilon {
            // `x` lies on this triangle: barycentric weights.
            weights.fill(0.0);
            let mut sum = 0.0f64;
            for i in 0..3 {
                let w = sin(theta[i]) * d[tri[(i + 2) % 3]] * d[tri[(i + 1) % 3]];
                weights[tri[i]] += w;
                sum += w;
            }
            if !(sum > 0.0) {
                return None;
            }
            for w in &mut weights {
                *w /= sum;
            }
            return Some(weights);
        }

        let sin_h = sin(h);
        let sin_theta = [sin(theta[0]), sin(theta[1]), sin(theta[2])];
        let mut c = [0.0f64; 3];
        for i in 0..3 {
            c[i] = (2.0 * sin_h * sin(h - theta[i]))
                / (sin_theta[(i + 1) % 3] * sin_theta[(i + 2) % 3])
                - 1.0;
        }
        let det = dot(uu[0], cross(uu[1], uu[2]));
        let sign = if det < 0.0 { -1.0 } else { 1.0 };
        let mut s = [0.0f64; 3];
        let mut degenerate = false;
        for i in 0..3 {
            let sq = 1.0 - c[i] * c[i];
            let si = sign * sq.max(0.0).sqrt();
            if !si.is_finite() || si.abs() <= epsilon {
                degenerate = true;
                break;
            }
            s[i] = si;
        }
        if degenerate {
            continue;
        }
        for i in 0..3 {
            let prev = (i + 2) % 3;
            let next = (i + 1) % 3;
            let w = (theta[i] - c[next] * theta[prev] - c[prev] * theta[next])
                / (d[tri[i]] * sin_theta[next] * s[prev]);
            weights[tri[i]] += w;
            total += w;
        }
    }

    if !(total.abs() > 0.0) {
        return None;
    }
    for w in &mut weights {
        *w /= total;
    }
    Some(weights)
}

fn eval_cage_point(
    p: Vec3,
    points: &[Vec3],
    deformed: &[Vec3],
    triangles: &[[usize; 3]],
    eps: f64,
    max_reproduction: &mut f64,
    failed: &mut Option<Vec3>,
) -> Vec3 {
    let Some(w) = mean_value_weights(p, points, triangles, eps) else {
        *failed = Some(p);
        return p;
    };
    let mut rest = [0.0f64; 3];
    let mut moved = [0.0f64; 3];
    for (j, &wj) in w.iter().enumerate() {
        let a = points[j];
        let b = deformed[j];
        for k in 0..3 {
            rest[k] += wj * a[k];
            moved[k] += wj * b[k];
        }
    }
    *max_reproduction = (*max_reproduction).max(length(sub(rest, p)));
    moved
}

#[allow(clippy::too_many_arguments)]
fn jacobian_sign_cage(
    p: Vec3,
    h: f64,
    points: &[Vec3],
    deformed: &[Vec3],
    triangles: &[[usize; 3]],
    eps: f64,
    max_reproduction: &mut f64,
    failed: &mut Option<Vec3>,
) -> f64 {
    let mut cols = [[0.0f64; 3]; 3];
    for k in 0..3 {
        let mut a = p;
        let mut b = p;
        a[k] += h;
        b[k] -= h;
        let qa = eval_cage_point(a, points, deformed, triangles, eps, max_reproduction, failed);
        let qb = eval_cage_point(b, points, deformed, triangles, eps, max_reproduction, failed);
        cols[k] = sub(qa, qb);
    }
    let det = dot(cols[0], cross(cols[1], cols[2]));
    if det > 0.0 {
        1.0
    } else if det < 0.0 {
        -1.0
    } else {
        0.0
    }
}

/// Core `cage` deformation operator matching `packages/modeling/src/deform.ts::cage`.
pub fn cage_deform_full(
    mesh: &mut EditMesh,
    vertices: &[i32],
    points: &[Vec3],
    deformed: &[Vec3],
    faces: &[Vec<i32>],
    tolerance: f64,
) -> OpPacketResult {
    cage_deform_full_with_budget(
        mesh,
        vertices,
        points,
        deformed,
        faces,
        tolerance,
        &OpBudget::default(),
    )
}

/// Budgeted `cage` deformation operator with cooperative cancellation and upfront work check.
pub fn cage_deform_full_with_budget(
    mesh: &mut EditMesh,
    vertices: &[i32],
    points: &[Vec3],
    deformed: &[Vec3],
    faces: &[Vec<i32>],
    tolerance: f64,
    budget: &OpBudget<'_>,
) -> OpPacketResult {
    budget.validate("cage").map_err(kernel_err_to_op)?;
    budget.check_cancel("cage").map_err(kernel_err_to_op)?;
    budget
        .check_faces("cage", mesh.face_count())
        .map_err(kernel_err_to_op)?;
    if !tolerance.is_finite() || tolerance < 0.0 {
        return Err(OpError::invalid_argument("tolerance is finite and >= 0"));
    }
    if points.len() < 4 || faces.len() < 4 {
        return Err(OpError::invalid_argument(
            "cage has at least 4 points and 4 faces",
        ));
    }
    for &p in points {
        if !p.iter().all(|c| c.is_finite()) {
            return Err(OpError::invalid_argument("cage point is three finite numbers")
                .with_detail(format!("{{\"cage point\":{}}}", json_vec3(p))));
        }
    }
    if deformed.len() != points.len() {
        return Err(
            OpError::invalid_argument("deformed has one point per cage point").with_detail(
                format!(
                    "{{\"points\":{},\"deformed\":{}}}",
                    points.len(),
                    deformed.len()
                ),
            ),
        );
    }
    for &p in deformed {
        if !p.iter().all(|c| c.is_finite()) {
            return Err(
                OpError::invalid_argument("deformed point is three finite numbers")
                    .with_detail(format!("{{\"deformed point\":{}}}", json_vec3(p))),
            );
        }
    }

    let mut directed: HashMap<(i32, i32), usize> = HashMap::new();
    let mut directed_order: Vec<(i32, i32)> = Vec::new();
    let mut triangles: Vec<[usize; 3]> = Vec::new();

    for (index, face) in faces.iter().enumerate() {
        if face.len() < 3
            || !face
                .iter()
                .all(|&j| j >= 0 && (j as usize) < points.len())
        {
            return Err(
                OpError::invalid_argument("cage faces list at least 3 valid point indices")
                    .with_detail(format!("{{\"face\":{index}}}")),
            );
        }
        let m = face.len();
        for i in 0..m {
            let key = (face[i], face[(i + 1) % m]);
            let entry = directed.entry(key).or_insert(0);
            if *entry == 0 {
                directed_order.push(key);
            }
            *entry += 1;
        }
        let face_pts: Vec<Vec3> = face.iter().map(|&j| points[j as usize]).collect();
        let Some(local) = triangulate_loop(&face_pts) else {
            return Err(
                OpError::degenerate("every cage face can be triangulated")
                    .with_detail(format!("{{\"face\":{index}}}")),
            );
        };
        for tri in local.chunks_exact(3) {
            triangles.push([
                face[tri[0]] as usize,
                face[tri[1]] as usize,
                face[tri[2]] as usize,
            ]);
        }
    }

    for &(a, b) in &directed_order {
        let count = directed[&(a, b)];
        let rev = directed.get(&(b, a)).copied().unwrap_or(0);
        if count != 1 || rev != 1 {
            return Err(
                OpError::precondition("the cage is a closed, consistently oriented manifold")
                    .with_detail(format!("{{\"edge\":[{a},{b}]}}"))
                    .with_hint("every cage edge must be used once in each direction"),
            );
        }
    }

    let mut volume = 0.0f64;
    for &[a, b, c] in &triangles {
        volume += dot(points[a], cross(points[b], points[c])) / 6.0;
    }
    if volume <= 0.0 {
        return Err(
            OpError::precondition("the cage faces point outward (positive volume)")
                .with_detail(format!("{{\"volume\":{}}}", json_f64(volume)))
                .with_hint("reverse the order of every cage face"),
        );
    }

    let eps = tolerance * 1e-3;
    let mut spent = 0.0f64;
    let est_units = vertices.len().saturating_mul(triangles.len());
    budget
        .spend_work(&mut spent, "cage", est_units)
        .map_err(kernel_err_to_op)?;
    let mut max_reproduction = 0.0f64;
    let mut failed: Option<Vec3> = None;

    let mut moved: HashMap<i32, Vec3> = HashMap::new();
    let mut moved_order: Vec<i32> = Vec::new();
    let mut max_displacement = 0.0f64;
    let mut max_vertex = -1i32;

    for &v in vertices {
        if !mesh.is_vertex_alive(v) {
            continue;
        }
        let p = mesh.position(v);
        let q = eval_cage_point(
            p,
            points,
            deformed,
            &triangles,
            eps,
            &mut max_reproduction,
            &mut failed,
        );
        if !q.iter().all(|c| c.is_finite()) {
            return Err(OpError::degenerate("cage yields finite positions")
                .with_detail(format!(
                    "{{\"vertex\":{v},\"position\":{}}}",
                    json_vec3(q)
                )));
        }
        let d = length(sub(q, p));
        if d > 0.0 && moved.insert(v, q).is_none() {
            moved_order.push(v);
        }
        if d > max_displacement {
            max_displacement = d;
            max_vertex = v;
        }
    }

    let max_reproduction_verts = max_reproduction;

    if let Some(pos) = failed {
        return Err(
            OpError::degenerate("mean value coordinates exist for every vertex")
                .with_detail(format!("{{\"position\":{}}}", json_vec3(pos))),
        );
    }

    if max_displacement <= tolerance {
        return Err(
            OpError::no_effect("cage moves at least one vertex farther than the tolerance")
                .with_detail(format!(
                    "{{\"maxDisplacement\":{},\"tolerance\":{},\"vertices\":{},\"maxReproductionError\":{}}}",
                    json_f64(max_displacement),
                    json_f64(tolerance),
                    vertices.len(),
                    json_f64(max_reproduction_verts)
                ))
                .with_hint(
                    "check that the deformation range, offsets or angle reach the selected vertices",
                ),
        );
    }

    let mut touched: Vec<i32> = Vec::new();
    for f in mesh.faces() {
        if mesh.face_vertices(f).iter().any(|v| moved.contains_key(v)) {
            touched.push(f);
        }
    }

    let (lo, hi) = bounds_of(mesh, vertices);
    let h = tolerance.max(length(sub(hi, lo)) * 1e-5);
    budget.check_cancel("cage").map_err(kernel_err_to_op)?;
    let mut reversed: HashSet<i32> = HashSet::new();
    for &v in &moved_order {
        if jacobian_sign_cage(
            mesh.position(v),
            h,
            points,
            deformed,
            &triangles,
            eps,
            &mut max_reproduction,
            &mut failed,
        ) <= 0.0
        {
            reversed.insert(v);
        }
    }

    if let Some(pos) = failed {
        return Err(
            OpError::degenerate("mean value coordinates exist for every vertex")
                .with_detail(format!("{{\"position\":{}}}", json_vec3(pos))),
        );
    }

    let mut folded_before: HashSet<i32> = HashSet::new();
    for &f in &touched {
        if face_folded(mesh, f) {
            folded_before.insert(f);
        }
    }
    let closed = is_closed(mesh);
    let volume_before = if closed {
        volume_about(mesh, [0.0, 0.0, 0.0])
    } else {
        0.0
    };

    for &v in &moved_order {
        let q = moved[&v];
        mesh.set_position(v, q[0], q[1], q[2]);
    }

    let mut inverted: Vec<i32> = Vec::new();
    let mut collapsed: Vec<i32> = Vec::new();
    let mut folded: Vec<i32> = Vec::new();
    let area_eps = tolerance * tolerance;
    for &f in &touched {
        let n1 = face_newell(mesh, f);
        if length(n1) * 0.5 <= area_eps {
            collapsed.push(f);
        } else if mesh
            .face_vertices(f)
            .iter()
            .any(|v| reversed.contains(v))
        {
            inverted.push(f);
        } else if !folded_before.contains(&f) && face_folded(mesh, f) {
            folded.push(f);
        }
    }

    let volume_after = if closed {
        volume_about(mesh, [0.0, 0.0, 0.0])
    } else {
        0.0
    };
    let max_at = if max_vertex >= 0 {
        mesh.position(max_vertex)
    } else {
        [0.0, 0.0, 0.0]
    };

    let mut report = OpReportPacket::new().with_role("moved", touched.len() as u32);

    let volume_fields = if closed {
        format!(
            ",\"volumeBefore\":{},\"volumeAfter\":{}",
            json_f64(volume_before),
            json_f64(volume_after)
        )
    } else {
        String::new()
    };
    let info_detail = format!(
        "{{\"maxDisplacement\":{},\"at\":{},\"movedVertices\":{},\"faces\":{}{volume_fields},\"maxReproductionError\":{}}}",
        json_f64(max_displacement),
        json_vec3(max_at),
        moved.len(),
        touched.len(),
        json_f64(max_reproduction_verts)
    );
    report.push_diag(
        OpDiagnosticMsg::info(format!(
            "cage moved {} vertices by up to {} m",
            moved.len(),
            format_precision(max_displacement, 4)
        ))
        .with_detail(info_detail),
    );

    if !inverted.is_empty() || !collapsed.is_empty() || !folded.is_empty() {
        let mut flagged: Vec<i32> =
            Vec::with_capacity(inverted.len() + collapsed.len() + folded.len());
        flagged.extend_from_slice(&inverted);
        flagged.extend_from_slice(&collapsed);
        flagged.extend_from_slice(&folded);
        let flagged_at: Vec<Vec3> = flagged
            .iter()
            .take(MAX_REPORTED)
            .map(|&f| face_centroid(mesh, f))
            .collect();
        let inv_slice = &inverted[..inverted.len().min(MAX_REPORTED)];
        let col_slice = &collapsed[..collapsed.len().min(MAX_REPORTED)];
        let fold_slice = &folded[..folded.len().min(MAX_REPORTED)];
        let warn_detail = format!(
            "{{\"invertedFaces\":{},\"collapsedFaces\":{},\"foldedFaces\":{},\"at\":{}}}",
            format_i32_array(inv_slice),
            format_i32_array(col_slice),
            format_i32_array(fold_slice),
            format_vec3_array(&flagged_at)
        );
        report.push_diag(
            OpDiagnosticMsg::warn(format!(
                "cage inverted {}, collapsed {} and folded {} face(s)",
                inverted.len(),
                collapsed.len(),
                folded.len()
            ))
            .with_detail(warn_detail),
        );
    }

    if max_reproduction > tolerance * 10.0 {
        report.push_diag(
            OpDiagnosticMsg::warn(format!(
                "mean value coordinates reproduce rest positions only within {} m (a vertex lies outside or on the cage)",
                format_precision(max_reproduction, 3)
            ))
            .with_detail(format!(
                "{{\"maxReproductionError\":{}}}",
                json_f64(max_reproduction)
            )),
        );
    }

    Ok(report)
}

/// Non-destructive `cage` deform returning a derived mesh and leaving `mesh` untouched.
pub fn cage_deform_copy(
    mesh: &EditMesh,
    vertices: &[i32],
    opts: &CageOptions<'_>,
    budget: &OpBudget<'_>,
) -> Result<(EditMesh, OpReportPacket), OpError> {
    let mut copy = mesh.clone();
    let report = cage_deform_full_with_budget(
        &mut copy,
        vertices,
        opts.points,
        opts.deformed,
        opts.faces,
        opts.tolerance,
        budget,
    )?;
    Ok((copy, report))
}

/// Binary packet entrypoint for `cage`.
///
/// Packet layout (little-endian):
/// 1. `vertices`: `vec_i32` (`u32` count followed by `count * i32` vertex IDs)
/// 2. `tolerance`: `f64`
/// 3. `points`: `u32` point count followed by `count * vec3` (`3 * f64` each)
/// 4. `deformed`: `u32` deformed point count followed by `count * vec3` (`3 * f64` each)
/// 5. `faces`: `u32` face count followed by `count * vec_i32` (each face is `u32` len + `len * i32` point indices)
pub fn exec_cage_packet(mesh: &mut EditMesh, reader: &mut BinReader<'_>) -> OpPacketResult {
    let vertices = reader.vec_i32()?;
    let tolerance = reader.f64()?;
    let point_count = reader.u32()? as usize;
    let mut points = Vec::with_capacity(point_count);
    for _ in 0..point_count {
        points.push(reader.vec3()?);
    }
    let deformed_count = reader.u32()? as usize;
    let mut deformed = Vec::with_capacity(deformed_count);
    for _ in 0..deformed_count {
        deformed.push(reader.vec3()?);
    }
    let face_count = reader.u32()? as usize;
    let mut faces = Vec::with_capacity(face_count);
    for _ in 0..face_count {
        faces.push(reader.vec_i32()?);
    }
    cage_deform_full(mesh, &vertices, &points, &deformed, &faces, tolerance)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ops::primitives::{append_sphere, Attribution};

    const CUBE: [Vec3; 8] = [
        [-1.0, -1.0, -1.0],
        [1.0, -1.0, -1.0],
        [1.0, 1.0, -1.0],
        [-1.0, 1.0, -1.0],
        [-1.0, -1.0, 1.0],
        [1.0, -1.0, 1.0],
        [1.0, 1.0, 1.0],
        [-1.0, 1.0, 1.0],
    ];

    fn cube_faces() -> Vec<Vec<i32>> {
        vec![
            vec![0, 3, 2, 1],
            vec![4, 5, 6, 7],
            vec![0, 1, 5, 4],
            vec![2, 3, 7, 6],
            vec![1, 2, 6, 5],
            vec![0, 4, 7, 3],
        ]
    }

    fn sphere_mesh() -> EditMesh {
        let mut mesh = EditMesh::new();
        append_sphere(
            &mut mesh,
            0.5,
            12,
            8,
            [0.1, 0.2, -0.1],
            Attribution::default(),
        )
        .unwrap();
        mesh
    }

    fn encode_packet(
        verts: &[i32],
        tolerance: f64,
        points: &[Vec3],
        deformed: &[Vec3],
        faces: &[Vec<i32>],
    ) -> Vec<u8> {
        let mut buf = Vec::new();
        buf.extend_from_slice(&(verts.len() as u32).to_le_bytes());
        for &v in verts {
            buf.extend_from_slice(&v.to_le_bytes());
        }
        buf.extend_from_slice(&tolerance.to_le_bytes());
        buf.extend_from_slice(&(points.len() as u32).to_le_bytes());
        for p in points {
            for c in p {
                buf.extend_from_slice(&c.to_le_bytes());
            }
        }
        buf.extend_from_slice(&(deformed.len() as u32).to_le_bytes());
        for p in deformed {
            for c in p {
                buf.extend_from_slice(&c.to_le_bytes());
            }
        }
        buf.extend_from_slice(&(faces.len() as u32).to_le_bytes());
        for f in faces {
            buf.extend_from_slice(&(f.len() as u32).to_le_bytes());
            for &idx in f {
                buf.extend_from_slice(&idx.to_le_bytes());
            }
        }
        buf
    }

    #[test]
    fn reproduces_linear_maps_exactly() {
        let mut mesh = sphere_mesh();
        let verts = mesh.vertices();
        let before: Vec<Vec3> = verts.iter().map(|&v| mesh.position(v)).collect();
        let deformed: Vec<Vec3> = CUBE
            .iter()
            .map(|&[x, y, z]| [2.0 * x + 0.3, y - z, z + 0.5])
            .collect();
        let faces = cube_faces();
        let pkt = encode_packet(&verts, 1e-6, &CUBE, &deformed, &faces);
        let report = exec_cage_packet(&mut mesh, &mut BinReader::new(&pkt)).unwrap();
        assert_eq!(report.roles, vec![("moved".to_string(), mesh.face_count() as u32)]);
        assert_eq!(report.diagnostics.len(), 1);
        assert_eq!(report.diagnostics[0].severity, "info");

        for (v, [x, y, z]) in verts.into_iter().zip(before) {
            let q = mesh.position(v);
            assert!((q[0] - (2.0 * x + 0.3)).abs() < 1e-9);
            assert!((q[1] - (y - z)).abs() < 1e-9);
            assert!((q[2] - (z + 0.5)).abs() < 1e-9);
        }
    }

    #[test]
    fn deforms_smoothly_when_one_corner_moves() {
        let mut mesh = sphere_mesh();
        let verts = mesh.vertices();
        let mut deformed = CUBE.to_vec();
        deformed[6] = [1.6, 1.6, 1.6];
        let report = cage_deform_full(&mut mesh, &verts, &CUBE, &deformed, &cube_faces(), 1e-6)
            .unwrap();
        let max_x = mesh
            .vertices()
            .into_iter()
            .map(|v| mesh.position(v)[0])
            .fold(f64::NEG_INFINITY, f64::max);
        assert!(max_x > 0.6);
        assert!(!report
            .diagnostics
            .iter()
            .any(|d| d.severity == "warn" && d.message.contains("inverted")));

        let w = mean_value_weights([0.0, 0.0, 0.0], &CUBE, &[[0, 1, 2]], 1e-12);
        assert!(w.is_some());
    }

    #[test]
    fn rejects_unmoved_open_inverted_and_mismatched_cages() {
        let faces = cube_faces();

        // Unmoved cage -> model-op-no-effect
        let mut m = sphere_mesh();
        let verts = m.vertices();
        let err = cage_deform_full(&mut m, &verts, &CUBE, &CUBE, &faces, 1e-6).unwrap_err();
        assert_eq!(err.code, "model-op-no-effect");

        // Open cage -> model-precondition
        let mut m = sphere_mesh();
        let verts = m.vertices();
        let err = cage_deform_full(&mut m, &verts, &CUBE, &CUBE, &faces[1..], 1e-6).unwrap_err();
        assert_eq!(err.code, "model-precondition");

        // Inside-out cage -> model-precondition
        let rev_faces: Vec<Vec<i32>> = faces
            .iter()
            .map(|f| f.iter().copied().rev().collect())
            .collect();
        let mut m = sphere_mesh();
        let verts = m.vertices();
        let err = cage_deform_full(&mut m, &verts, &CUBE, &CUBE, &rev_faces, 1e-6).unwrap_err();
        assert_eq!(err.code, "model-precondition");

        // Mismatched deformed length -> model-invalid-argument
        let mut m = sphere_mesh();
        let verts = m.vertices();
        let err = cage_deform_full(&mut m, &verts, &CUBE, &CUBE[1..], &faces, 1e-6).unwrap_err();
        assert_eq!(err.code, "model-invalid-argument");
    }
}
