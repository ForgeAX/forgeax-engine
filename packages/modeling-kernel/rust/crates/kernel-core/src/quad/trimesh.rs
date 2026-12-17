//! Plain indexed triangle mesh and half-edge topology for the quad-remeshing stages.
//!
//! Half-edge `h = 3 * t + k` runs from `triangles[3 * t + k]` to `triangles[3 * t + (k + 1) % 3]`.

use std::collections::HashMap;

use crate::dmath::{atan2, cos, hypot3};
use crate::ops::bevel_full::BevelError;

pub type Vec3 = [f64; 3];

/// Inputs farther than this many bounding diagonals from the origin fail closed.
const RANGE: f64 = 1_048_576.0;
/// A triangle with `|cross|` at or below this times `diag^2` is degenerate (`2^-40`).
const DEGENERATE_AREA: f64 = 9.094_947_017_729_282e-13;

#[derive(Debug, Clone, PartialEq)]
pub struct TriMesh {
    /// Packed `x, y, z` per vertex.
    pub positions: Vec<f64>,
    /// Three vertex ids per triangle, counterclockwise about the outward normal.
    pub triangles: Vec<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TriTopology {
    pub vertex_count: usize,
    pub face_count: usize,
    /// Opposite half-edge, or `-1` on a boundary.
    pub twin: Vec<i32>,
    /// Outgoing half-edges of each vertex in CCW order: `ring_start[v]..ring_start[v + 1]` into `ring`.
    pub ring_start: Vec<u32>,
    pub ring: Vec<u32>,
    /// `1` for a vertex on a boundary edge, else `0`.
    pub boundary: Vec<u8>,
    pub closed: bool,
    /// `V - E + F` over referenced vertices.
    pub chi: i64,
}

#[derive(Debug, Clone, Default)]
pub struct FeatureOptions {
    /// Dihedral angle in degrees above which an edge is a feature (default `30.0`).
    pub sharp_degrees: Option<f64>,
    /// Extra feature edges as vertex-id pairs (author crease intent).
    pub edges: Vec<[u32; 2]>,
}

#[inline]
pub(crate) fn fmt_f64_json(v: f64) -> String {
    if v.is_finite() {
        format!("{v}")
    } else {
        "null".to_string()
    }
}

/// ECMAScript `Math.round(x)`: rounds half-way ties toward `+Infinity`.
#[inline]
pub(crate) fn js_round(x: f64) -> f64 {
    if !x.is_finite() || x == 0.0 || x.abs() >= 4_503_599_627_370_496.0 {
        return x;
    }
    let f = x.floor();
    if x - f >= 0.5 {
        f + 1.0
    } else {
        f
    }
}

#[inline]
pub(crate) fn quad_err(code: &'static str, message: impl Into<String>, detail_json: String) -> BevelError {
    BevelError {
        code,
        message: message.into(),
        detail_json,
        hint: None,
    }
}

#[inline]
pub fn sub3(a: Vec3, b: Vec3) -> Vec3 {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}

#[inline]
pub fn add3(a: Vec3, b: Vec3) -> Vec3 {
    [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
}

#[inline]
pub fn scale3(a: Vec3, s: f64) -> Vec3 {
    [a[0] * s, a[1] * s, a[2] * s]
}

#[inline]
pub fn dot3(a: Vec3, b: Vec3) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

#[inline]
pub fn cross3(a: Vec3, b: Vec3) -> Vec3 {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}

#[inline]
pub fn norm3(a: Vec3) -> f64 {
    hypot3(a[0], a[1], a[2])
}

#[inline]
pub fn unit3(a: Vec3) -> Vec3 {
    let l = norm3(a);
    if l > 0.0 {
        [a[0] / l, a[1] / l, a[2] / l]
    } else {
        [0.0, 0.0, 0.0]
    }
}

#[inline]
pub fn vec(values: &[f64], i: usize) -> Vec3 {
    let o = 3 * i;
    [values[o], values[o + 1], values[o + 2]]
}

#[inline]
pub fn corner(mesh: &TriMesh, h: usize) -> usize {
    mesh.triangles[h] as usize
}

#[inline]
pub fn next_halfedge(h: usize) -> usize {
    if h % 3 == 2 {
        h - 2
    } else {
        h + 1
    }
}

#[inline]
pub fn prev_halfedge(h: usize) -> usize {
    if h % 3 == 0 {
        h + 2
    } else {
        h - 1
    }
}

#[inline]
pub fn head_of(mesh: &TriMesh, h: usize) -> usize {
    mesh.triangles[next_halfedge(h)] as usize
}

pub fn diagonal(mesh: &TriMesh) -> f64 {
    let mut lo: Vec3 = [f64::INFINITY, f64::INFINITY, f64::INFINITY];
    let mut hi: Vec3 = [f64::NEG_INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY];
    for (i, &c) in mesh.positions.iter().enumerate() {
        let k = i % 3;
        if c < lo[k] {
            lo[k] = c;
        }
        if c > hi[k] {
            hi[k] = c;
        }
    }
    norm3(sub3(hi, lo))
}

fn range_issue(mesh: &TriMesh, diag: f64) -> Option<BevelError> {
    let n = mesh.positions.len() / 3;
    let limit = RANGE * diag;
    for v in 0..n {
        if norm3(vec(&mesh.positions, v)) > limit {
            return Some(quad_err(
                "model-invalid-argument",
                "coordinates within 2^20 diagonals of the origin",
                format!(
                    "{{\"reason\":\"out-of-range\",\"range\":{{\"vertex\":{v},\"diag\":{}}}}}",
                    fmt_f64_json(diag)
                ),
            ));
        }
    }
    None
}

/// Validate coordinates, triangle areas and manifoldness, then build the half-edge topology.
pub fn tri_topology(mesh: &TriMesh) -> Result<TriTopology, BevelError> {
    if mesh.positions.len() % 3 != 0 || mesh.triangles.len() % 3 != 0 || mesh.triangles.is_empty() {
        return Err(quad_err(
            "model-invalid-argument",
            "positions has 3n and triangles 3m > 0 entries",
            "{\"reason\":\"bad-array-length\"}".to_string(),
        ));
    }
    let vertex_count = mesh.positions.len() / 3;
    let face_count = mesh.triangles.len() / 3;
    for (i, &c) in mesh.positions.iter().enumerate() {
        if !c.is_finite() {
            return Err(quad_err(
                "model-invalid-argument",
                "finite coordinates",
                format!("{{\"reason\":\"non-finite\",\"vertex\":{}}}", i / 3),
            ));
        }
    }
    let diag = diagonal(mesh);
    if !(diag > 0.0) {
        return Err(quad_err(
            "model-degenerate",
            "a mesh with positive extent",
            "{\"reason\":\"zero-extent\"}".to_string(),
        ));
    }
    if let Some(err) = range_issue(mesh, diag) {
        return Err(err);
    }
    let min_area2 = DEGENERATE_AREA * diag * diag;
    for t in 0..face_count {
        let a = mesh.triangles[3 * t] as usize;
        let b = mesh.triangles[3 * t + 1] as usize;
        let c = mesh.triangles[3 * t + 2] as usize;
        if a >= vertex_count || b >= vertex_count || c >= vertex_count {
            return Err(quad_err(
                "model-invalid-argument",
                "vertex ids in range",
                format!("{{\"reason\":\"index-out-of-range\",\"face\":{t}}}"),
            ));
        }
        let area2 = norm3(cross3(
            sub3(vec(&mesh.positions, b), vec(&mesh.positions, a)),
            sub3(vec(&mesh.positions, c), vec(&mesh.positions, a)),
        ));
        if a == b || b == c || a == c || area2 <= min_area2 {
            return Err(quad_err(
                "model-degenerate",
                "triangles with positive area",
                format!("{{\"reason\":\"degenerate-triangle\",\"face\":{t}}}"),
            ));
        }
    }
    let half_count = 3 * face_count;
    let mut twin = vec![-1i32; half_count];
    let mut directed: HashMap<(usize, usize), usize> = HashMap::with_capacity(half_count);
    for h in 0..half_count {
        let a = mesh.triangles[h] as usize;
        let b = head_of(mesh, h);
        if directed.insert((a, b), h).is_some() {
            return Err(quad_err(
                "model-precondition",
                "a consistently oriented manifold mesh",
                format!("{{\"reason\":\"non-manifold-edge\",\"edge\":[{a},{b}]}}"),
            ));
        }
    }
    let mut edges: usize = 0;
    for h in 0..half_count {
        let a = mesh.triangles[h] as usize;
        let b = head_of(mesh, h);
        match directed.get(&(b, a)) {
            Some(&o) => {
                twin[h] = o as i32;
                if a < b {
                    edges += 1;
                }
            }
            None => {
                edges += 1;
            }
        }
    }
    let mut out: Vec<Vec<usize>> = vec![Vec::new(); vertex_count];
    for h in 0..half_count {
        out[mesh.triangles[h] as usize].push(h);
    }
    let mut boundary = vec![0u8; vertex_count];
    let mut ring_start = vec![0u32; vertex_count + 1];
    let mut ring: Vec<u32> = Vec::with_capacity(half_count);
    let mut referenced: usize = 0;
    for v in 0..vertex_count {
        ring_start[v] = ring.len() as u32;
        let hs = &out[v];
        if hs.is_empty() {
            continue;
        }
        referenced += 1;
        let mut start = hs[0];
        for &h in hs {
            if twin[h] == -1 {
                start = h;
                boundary[v] = 1;
            }
        }
        let mut order: Vec<u32> = Vec::with_capacity(hs.len());
        let mut h = start;
        loop {
            order.push(h as u32);
            let back = twin[prev_halfedge(h)];
            if back == -1 {
                break;
            }
            h = back as usize;
            if h == start || order.len() > hs.len() {
                break;
            }
        }
        if order.len() != hs.len() {
            return Err(quad_err(
                "model-precondition",
                "a manifold vertex (one fan of triangles)",
                format!("{{\"reason\":\"non-manifold-vertex\",\"vertex\":{v}}}"),
            ));
        }
        ring.extend_from_slice(&order);
    }
    ring_start[vertex_count] = ring.len() as u32;
    let closed = !twin.contains(&-1);
    Ok(TriTopology {
        vertex_count,
        face_count,
        twin,
        ring_start,
        ring,
        boundary,
        closed,
        chi: referenced as i64 - edges as i64 + face_count as i64,
    })
}

pub fn triangle_cross(mesh: &TriMesh, t: usize) -> Vec3 {
    let a = vec(&mesh.positions, mesh.triangles[3 * t] as usize);
    let b = vec(&mesh.positions, mesh.triangles[3 * t + 1] as usize);
    let c = vec(&mesh.positions, mesh.triangles[3 * t + 2] as usize);
    cross3(sub3(b, a), sub3(c, a))
}

/// Unit normal of each triangle, 3 numbers per triangle.
pub fn face_normals(mesh: &TriMesh) -> Vec<f64> {
    let face_count = mesh.triangles.len() / 3;
    let mut normals = vec![0.0; 3 * face_count];
    for t in 0..face_count {
        let n = unit3(triangle_cross(mesh, t));
        normals[3 * t] = n[0];
        normals[3 * t + 1] = n[1];
        normals[3 * t + 2] = n[2];
    }
    normals
}

pub fn face_areas(mesh: &TriMesh) -> Vec<f64> {
    let face_count = mesh.triangles.len() / 3;
    let mut areas = vec![0.0; face_count];
    for t in 0..face_count {
        areas[t] = norm3(triangle_cross(mesh, t)) / 2.0;
    }
    areas
}

/// Interior angle of the triangle at the tail of half-edge `h`.
pub fn corner_angle(mesh: &TriMesh, h: usize) -> f64 {
    let p = vec(&mesh.positions, corner(mesh, h));
    let a = sub3(vec(&mesh.positions, head_of(mesh, h)), p);
    let b = sub3(vec(&mesh.positions, corner(mesh, prev_halfedge(h))), p);
    atan2(norm3(cross3(a, b)), dot3(a, b))
}

/// Angle defect `2 pi - sum(corner_angles)` at each interior vertex; boundary vertices get `0`.
pub fn angle_defects(mesh: &TriMesh, topo: &TriTopology) -> Vec<f64> {
    let mut defects = vec![0.0; topo.vertex_count];
    for v in 0..topo.vertex_count {
        let start = topo.ring_start[v] as usize;
        let end = topo.ring_start[v + 1] as usize;
        if topo.boundary[v] == 1 || start == end {
            continue;
        }
        let mut sum = 0.0;
        for i in start..end {
            sum += corner_angle(mesh, topo.ring[i] as usize);
        }
        defects[v] = 2.0 * std::f64::consts::PI - sum;
    }
    defects
}

/// Feature mark per half-edge (both half-edges of an edge agree). Boundary edges are features.
/// A pair in `options.edges` that is not a mesh edge fails as `model-invalid-argument`.
pub fn feature_edges(
    mesh: &TriMesh,
    topo: &TriTopology,
    options: &FeatureOptions,
) -> Result<Vec<u8>, BevelError> {
    let degrees = options.sharp_degrees.unwrap_or(30.0);
    if !(degrees >= 0.0 && degrees <= 180.0) {
        return Err(quad_err(
            "model-invalid-argument",
            "sharpDegrees in [0, 180]",
            format!(
                "{{\"reason\":\"bad-sharp-degrees\",\"sharpDegrees\":{}}}",
                fmt_f64_json(degrees)
            ),
        ));
    }
    let normals = face_normals(mesh);
    let threshold = cos((degrees * std::f64::consts::PI) / 180.0);
    let half_count = 3 * topo.face_count;
    let mut marks = vec![0u8; half_count];
    for h in 0..half_count {
        let o = topo.twin[h];
        if o == -1 {
            marks[h] = 1;
            continue;
        }
        let f = h / 3;
        let g = (o as usize) / 3;
        if dot3(vec(&normals, f), vec(&normals, g)) < threshold {
            marks[h] = 1;
        }
    }
    if !options.edges.is_empty() {
        let mut lookup: HashMap<(usize, usize), usize> = HashMap::with_capacity(half_count);
        for h in 0..half_count {
            lookup.insert((mesh.triangles[h] as usize, head_of(mesh, h)), h);
        }
        for &[a_u32, b_u32] in &options.edges {
            let a = a_u32 as usize;
            let b = b_u32 as usize;
            let found = if a >= topo.vertex_count || b >= topo.vertex_count {
                None
            } else {
                lookup.get(&(a, b)).or_else(|| lookup.get(&(b, a))).copied()
            };
            let Some(h) = found else {
                return Err(quad_err(
                    "model-invalid-argument",
                    "feature edges are mesh edges",
                    format!("{{\"reason\":\"unknown-feature-edge\",\"edge\":[{a_u32},{b_u32}]}}"),
                ));
            };
            marks[h] = 1;
            let o = topo.twin[h];
            if o != -1 {
                marks[o as usize] = 1;
            }
        }
    }
    Ok(marks)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tetra() -> TriMesh {
        TriMesh {
            positions: vec![0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0],
            triangles: vec![0, 2, 1, 0, 1, 3, 0, 3, 2, 1, 2, 3],
        }
    }

    #[test]
    fn tetra_topology_euler_and_closed() {
        let m = tetra();
        let topo = tri_topology(&m).unwrap();
        assert_eq!(topo.vertex_count, 4);
        assert_eq!(topo.face_count, 4);
        assert_eq!(topo.chi, 2);
        assert!(topo.closed);
        assert_eq!(topo.boundary, vec![0, 0, 0, 0]);
        // Sum of angle defects on closed genus-0 mesh equals 2 * pi * chi = 4 * pi (Gauss-Bonnet).
        let defects = angle_defects(&m, &topo);
        let sum: f64 = defects.iter().sum();
        assert!((sum - 4.0 * std::f64::consts::PI).abs() < 1e-12);
    }

    #[test]
    fn rejects_invalid_and_non_manifold_inputs() {
        let mut nan = tetra();
        nan.positions[4] = f64::NAN;
        let e = tri_topology(&nan).unwrap_err();
        assert_eq!(e.code, "model-invalid-argument");
        assert!(e.detail_json.contains("\"non-finite\""));

        let mut flat = tetra();
        flat.positions[6..9].copy_from_slice(&[0.5, 0.5, 0.0]);
        flat.positions[9..12].copy_from_slice(&[0.5, 0.5, 0.0]);
        let e = tri_topology(&flat).unwrap_err();
        assert_eq!(e.code, "model-degenerate");
        assert!(e.detail_json.contains("\"degenerate-triangle\""));

        let mut twice = tetra();
        twice.triangles.extend_from_slice(&[0, 2, 1]);
        let e = tri_topology(&twice).unwrap_err();
        assert_eq!(e.code, "model-precondition");
        assert!(e.detail_json.contains("\"non-manifold-edge\""));

        let mut far = tetra();
        for c in &mut far.positions {
            *c += 1e7;
        }
        let e = tri_topology(&far).unwrap_err();
        assert_eq!(e.code, "model-invalid-argument");
        assert!(e.detail_json.contains("\"out-of-range\""));
    }

    #[test]
    fn feature_edges_validates_options() {
        let m = tetra();
        let topo = tri_topology(&m).unwrap();
        let e = feature_edges(
            &m,
            &topo,
            &FeatureOptions {
                sharp_degrees: Some(200.0),
                edges: vec![],
            },
        )
        .unwrap_err();
        assert_eq!(e.code, "model-invalid-argument");
        assert!(e.detail_json.contains("\"bad-sharp-degrees\""));

        let e = feature_edges(
            &m,
            &topo,
            &FeatureOptions {
                sharp_degrees: None,
                edges: vec![[0, 9]],
            },
        )
        .unwrap_err();
        assert_eq!(e.code, "model-invalid-argument");
        assert!(e.detail_json.contains("\"unknown-feature-edge\""));

        let marks = feature_edges(&m, &topo, &FeatureOptions::default()).unwrap();
        assert!(marks.iter().all(|&x| x == 1));
    }

    #[test]
    fn js_round_matches_ecmascript_ties() {
        assert_eq!(js_round(0.5), 1.0);
        assert_eq!(js_round(-0.5), 0.0);
        assert_eq!(js_round(-1.5), -1.0);
        assert_eq!(js_round(1.5), 2.0);
        assert_eq!(js_round(0.49999999999999994), 0.0);
        assert_eq!(js_round(-0.5000000000000001), -1.0);
    }
}
