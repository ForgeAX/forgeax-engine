//! Closed-form area, divergence-theorem volume, and first volume moments on exact B-Rep faces
//! via 8-point composite Gauss-Legendre quadrature and Green-boundary loop integrals — no tessellation.
//!
//! Matches `@forgeax/engine-modeling`'s `src/brep/measure.ts` verbatim.

use crate::brep::curves::{pcurve_point, pcurve_tangent};
use crate::brep::faces::{
    grid_of, integrate, integrate_default, is_trim_eligible_grid_failure, loop_signed_area,
    DEFAULT_QUAD_PIECE,
};
use crate::brep::structure::structure_error;
use crate::brep::surfaces::{surface_derivatives, surface_point};
use crate::brep::types::{
    brep_fail, BrepDetailCode, BrepShape, Face, Frame, PCurve, Surface,
};
use crate::brep::vec::{cross3, dot3, len3, P3};
use crate::dmath::{cos, sin};
use crate::ops::bevel_full::BevelError;

/// Exact area and signed volume contribution of one face or shell.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct FaceMeasure {
    pub area: f64,
    /// Signed contribution to the enclosed volume, `(1/3) int p . n dA` along the oriented normal.
    pub volume: f64,
}

/// Closed-form shape measurement: total area, signed volume, volume centroid, and per-face / per-shell breakdowns.
#[derive(Debug, Clone, PartialEq)]
pub struct ShapeMeasurement {
    pub area: f64,
    pub volume: f64,
    pub centroid: Option<P3>,
    pub faces: Vec<FaceMeasure>,
    pub shells: Vec<FaceMeasure>,
}

/// Alias matching TypeScript `Measure`.
pub type Measure = ShapeMeasurement;

/// Green-boundary exact measurement of a single trimmed face.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct TrimmedFaceMeasure {
    pub area: f64,
    pub volume: f64,
    /// Signed first volume moment about the world coordinate planes.
    pub moment: P3,
}

/// Alias for single-face measurement.
pub type FaceMeasurement = TrimmedFaceMeasure;

/// Volume-only measurement result (bit-equal to `measure(shape).volume` and per-shell volumes).
#[derive(Debug, Clone, PartialEq)]
pub struct VolumeMeasure {
    pub volume: f64,
    pub shells: Vec<f64>,
}

fn fmt_json_f64(v: f64) -> String {
    if !v.is_finite() {
        "null".to_string()
    } else if v == 0.0 {
        "0".to_string()
    } else {
        format!("{v}")
    }
}

fn fmt_json_p3(p: P3) -> String {
    format!(
        "[{},{},{}]",
        fmt_json_f64(p[0]),
        fmt_json_f64(p[1]),
        fmt_json_f64(p[2])
    )
}

impl FaceMeasure {
    pub fn to_json(&self) -> String {
        format!(
            "{{\"area\":{},\"volume\":{}}}",
            fmt_json_f64(self.area),
            fmt_json_f64(self.volume)
        )
    }
}

impl TrimmedFaceMeasure {
    pub fn to_json(&self) -> String {
        format!(
            "{{\"area\":{},\"volume\":{},\"moment\":{}}}",
            fmt_json_f64(self.area),
            fmt_json_f64(self.volume),
            fmt_json_p3(self.moment)
        )
    }
}

impl VolumeMeasure {
    pub fn to_json(&self) -> String {
        let shells: Vec<String> = self.shells.iter().map(|&v| fmt_json_f64(v)).collect();
        format!(
            "{{\"volume\":{},\"shells\":[{}]}}",
            fmt_json_f64(self.volume),
            shells.join(",")
        )
    }
}

impl ShapeMeasurement {
    /// Serialize matching TypeScript `JSON.stringify(measure(shape).value)`.
    pub fn to_json(&self) -> String {
        let centroid = match self.centroid {
            Some(c) => fmt_json_p3(c),
            None => "null".to_string(),
        };
        let faces: Vec<String> = self.faces.iter().map(FaceMeasure::to_json).collect();
        let shells: Vec<String> = self.shells.iter().map(FaceMeasure::to_json).collect();
        format!(
            "{{\"area\":{},\"volume\":{},\"centroid\":{},\"faces\":[{}],\"shells\":[{}]}}",
            fmt_json_f64(self.area),
            fmt_json_f64(self.volume),
            centroid,
            faces.join(","),
            shells.join(",")
        )
    }
}

#[derive(Debug, Clone, Copy)]
enum Field {
    Area,
    Volume,
    Moment(usize),
}

#[inline]
fn length_piece(s: &Surface) -> f64 {
    if matches!(s, Surface::Plane { .. }) {
        f64::INFINITY
    } else {
        DEFAULT_QUAD_PIECE
    }
}

#[inline]
fn grid_piece(s: &Surface) -> f64 {
    if matches!(s, Surface::Cylinder { .. } | Surface::Cone { .. }) {
        f64::INFINITY
    } else {
        DEFAULT_QUAD_PIECE
    }
}

#[inline]
fn boundary_piece(surface: &Surface, pcurve: &PCurve) -> f64 {
    let PCurve::Line { d, .. } = pcurve else {
        return DEFAULT_QUAD_PIECE;
    };
    if matches!(surface, Surface::Plane { .. }) {
        return f64::INFINITY;
    }
    if matches!(surface, Surface::Cylinder { .. } | Surface::Cone { .. }) && d[0] == 0.0 {
        return f64::INFINITY;
    }
    DEFAULT_QUAD_PIECE
}

fn area_integral(surface: &Surface, u: f64, v: f64) -> f64 {
    match surface {
        Surface::Plane { .. } => {
            let d = surface_derivatives(surface, u, v);
            u * len3(cross3(d.du, d.dv))
        }
        Surface::Cylinder { radius, .. } => *radius * u,
        Surface::Cone {
            radius, half_angle, ..
        } => u * (*radius + v * sin(*half_angle)),
        Surface::Sphere { radius, .. } => *radius * *radius * u * cos(v),
        Surface::Torus { major, minor, .. } => u * *minor * (*major + *minor * cos(v)),
        Surface::Nurbs(_) => integrate_default(
            |s| {
                let d = surface_derivatives(surface, s, v);
                len3(cross3(d.du, d.dv))
            },
            0.0,
            u,
        ),
    }
}

fn potential(surface: &Surface, u: f64, v: f64, field: Field) -> f64 {
    match field {
        Field::Area => area_integral(surface, u, v),
        Field::Volume => {
            integrate(
                |s| {
                    let d = surface_derivatives(surface, s, v);
                    dot3(surface_point(surface, s, v), cross3(d.du, d.dv))
                },
                0.0,
                u,
                length_piece(surface),
            ) / 3.0
        }
        Field::Moment(axis) => integrate(
            |s| {
                let d = surface_derivatives(surface, s, v);
                let pt = surface_point(surface, s, v);
                (pt[axis] * pt[axis] * cross3(d.du, d.dv)[axis]) / 2.0
            },
            0.0,
            u,
            length_piece(surface),
        ),
    }
}

fn boundary_integral(
    shape: &BrepShape,
    surface: &Surface,
    coedge_index: usize,
    field: Field,
) -> f64 {
    let Some(coedge) = shape.coedges.get(coedge_index) else {
        return 0.0;
    };
    let Some(edge) = shape.edges.get(coedge.edge) else {
        return 0.0;
    };
    if edge.curve < 0 {
        return 0.0;
    }
    let ta = if coedge.reversed { edge.t1 } else { edge.t0 };
    let tb = if coedge.reversed { edge.t0 } else { edge.t1 };
    integrate(
        |t| {
            let [u, v] = pcurve_point(&coedge.pcurve, t);
            potential(surface, u, v, field) * pcurve_tangent(&coedge.pcurve, t)[1]
        },
        ta,
        tb,
        boundary_piece(surface, &coedge.pcurve),
    )
}

fn measure_trimmed_volume_unchecked(shape: &BrepShape, face_index: usize) -> f64 {
    let face = &shape.faces[face_index];
    let surface = &shape.surfaces[face.surface];
    let mut volume = 0.0;
    for &loop_index in &face.loops {
        let Some(lp) = shape.loops.get(loop_index) else {
            continue;
        };
        for &ci in &lp.coedges {
            volume += boundary_integral(shape, surface, ci, Field::Volume);
        }
    }
    (if face.reversed { -1.0 } else { 1.0 }) * volume
}

fn measure_trimmed_face_unchecked(shape: &BrepShape, face_index: usize) -> TrimmedFaceMeasure {
    let face = &shape.faces[face_index];
    let surface = &shape.surfaces[face.surface];
    let mut area = 0.0;
    let mut volume = 0.0;
    let mut moment = [0.0_f64; 3];
    for &loop_index in &face.loops {
        let Some(lp) = shape.loops.get(loop_index) else {
            continue;
        };
        for &ci in &lp.coedges {
            area += boundary_integral(shape, surface, ci, Field::Area);
            volume += boundary_integral(shape, surface, ci, Field::Volume);
            for (axis, slot) in moment.iter_mut().enumerate() {
                *slot += boundary_integral(shape, surface, ci, Field::Moment(axis));
            }
        }
    }
    let sign = if face.reversed { -1.0 } else { 1.0 };
    TrimmedFaceMeasure {
        area: area.abs(),
        volume: sign * volume,
        moment: [sign * moment[0], sign * moment[1], sign * moment[2]],
    }
}

/// Oriented volume of a trimmed face: bit-equal to `measure_trimmed_face(shape, face_index)?.volume`.
pub fn measure_trimmed_volume(shape: &BrepShape, face_index: usize) -> Result<f64, BevelError> {
    let Some(face) = shape.faces.get(face_index) else {
        return brep_fail(
            BrepDetailCode::IndexRange,
            "face index inside the face array",
            Some(&format!("\"face\":{face_index}")),
        );
    };
    if face.surface >= shape.surfaces.len() {
        return brep_fail(
            BrepDetailCode::IndexRange,
            "face surface inside the surface array",
            Some(&format!("\"face\":{face_index}")),
        );
    }
    Ok(measure_trimmed_volume_unchecked(shape, face_index))
}

/// Green-boundary integrals on the face's oriented loops, including every hole and degenerate trim.
pub fn measure_trimmed_face(
    shape: &BrepShape,
    face_index: usize,
) -> Result<TrimmedFaceMeasure, BevelError> {
    let Some(face) = shape.faces.get(face_index) else {
        return brep_fail(
            BrepDetailCode::IndexRange,
            "face index inside the face array",
            Some(&format!("\"face\":{face_index}")),
        );
    };
    if face.surface >= shape.surfaces.len() {
        return brep_fail(
            BrepDetailCode::IndexRange,
            "face surface inside the surface array",
            Some(&format!("\"face\":{face_index}")),
        );
    }
    Ok(measure_trimmed_face_unchecked(shape, face_index))
}

fn measure_plane(shape: &BrepShape, face: &Face, frame: &Frame) -> FaceMeasure {
    let mut area = 0.0;
    for &l in &face.loops {
        area += loop_signed_area(shape, &shape.loops[l].coedges);
    }
    let sign = if face.reversed { -1.0 } else { 1.0 };
    FaceMeasure {
        area: area.abs(),
        volume: (sign * dot3(frame.o, frame.z) * area) / 3.0,
    }
}

#[inline]
fn grid_inner(surface: &Surface, u: f64, v: f64) -> (f64, f64) {
    let d = surface_derivatives(surface, u, v);
    let n = cross3(d.du, d.dv);
    (len3(n), dot3(surface_point(surface, u, v), n))
}

fn integrate_grid(
    shape: &BrepShape,
    f: usize,
    face: &Face,
    surface: &Surface,
    with_area: bool,
) -> Result<FaceMeasure, BevelError> {
    let g = grid_of(shape, f)?;
    let piece = grid_piece(surface);
    let area = if with_area {
        integrate_default(
            |u| integrate(|v| grid_inner(surface, u, v).0, g.v0, g.v1, piece),
            g.u0,
            g.u1,
        )
    } else {
        0.0
    };
    let flux = integrate_default(
        |u| integrate(|v| grid_inner(surface, u, v).1, g.v0, g.v1, piece),
        g.u0,
        g.u1,
    );
    let sign = if face.reversed { -1.0 } else { 1.0 };
    Ok(FaceMeasure {
        area,
        volume: (sign * flux) / 3.0,
    })
}

/// Shell volumes alone, without integrating area or moments; agrees bit-for-bit with [`measure`].
pub fn measure_volume(shape: &BrepShape) -> Result<VolumeMeasure, BevelError> {
    if let Some(broken) = structure_error(shape) {
        return Err(broken);
    }
    let mut faces: Vec<f64> = Vec::with_capacity(shape.faces.len());
    for f in 0..shape.faces.len() {
        let face = &shape.faces[f];
        let surface = &shape.surfaces[face.surface];
        if let Surface::Plane { frame } = surface {
            faces.push(measure_plane(shape, face, frame).volume);
            continue;
        }
        match integrate_grid(shape, f, face, surface, false) {
            Ok(v) => faces.push(v.volume),
            Err(e) if is_trim_eligible_grid_failure(&e) => {
                faces.push(measure_trimmed_volume_unchecked(shape, f));
            }
            Err(_) => {
                return brep_fail(
                    BrepDetailCode::FaceUnsupported,
                    "a measurable face",
                    Some(&format!("\"face\":{f}")),
                );
            }
        }
    }
    let shells: Vec<f64> = shape
        .shells
        .iter()
        .map(|s| s.faces.iter().fold(0.0, |sum, &f| sum + faces[f]))
        .collect();
    let volume = shells.iter().fold(0.0, |a, &b| a + b);
    Ok(VolumeMeasure { volume, shells })
}

/// Closed-form area, divergence-theorem volume, and centroid per face, summed per shell; no tessellation.
pub fn measure(shape: &BrepShape) -> Result<ShapeMeasurement, BevelError> {
    if let Some(broken) = structure_error(shape) {
        return Err(broken);
    }
    let mut faces: Vec<FaceMeasure> = Vec::with_capacity(shape.faces.len());
    let mut moments: Vec<P3> = Vec::with_capacity(shape.faces.len());
    for f in 0..shape.faces.len() {
        let face = &shape.faces[f];
        let surface = &shape.surfaces[face.surface];
        if let Surface::Plane { frame } = surface {
            let trimmed = measure_trimmed_face_unchecked(shape, f);
            faces.push(FaceMeasure {
                area: trimmed.area,
                volume: measure_plane(shape, face, frame).volume,
            });
            moments.push(trimmed.moment);
            continue;
        }
        match integrate_grid(shape, f, face, surface, true) {
            Ok(m) => {
                faces.push(m);
                moments.push(measure_trimmed_face_unchecked(shape, f).moment);
            }
            Err(e) if is_trim_eligible_grid_failure(&e) => {
                let trimmed = measure_trimmed_face_unchecked(shape, f);
                faces.push(FaceMeasure {
                    area: trimmed.area,
                    volume: trimmed.volume,
                });
                moments.push(trimmed.moment);
            }
            Err(_) => {
                return brep_fail(
                    BrepDetailCode::FaceUnsupported,
                    "a measurable face",
                    Some(&format!("\"face\":{f}")),
                );
            }
        }
    }
    let shells: Vec<FaceMeasure> = shape
        .shells
        .iter()
        .map(|s| {
            let mut area = 0.0;
            let mut volume = 0.0;
            for &f in &s.faces {
                area += faces[f].area;
                volume += faces[f].volume;
            }
            FaceMeasure { area, volume }
        })
        .collect();
    let mut area = 0.0;
    let mut volume = 0.0;
    let mut mx = 0.0;
    let mut my = 0.0;
    let mut mz = 0.0;
    for moment in &moments {
        mx += moment[0];
        my += moment[1];
        mz += moment[2];
    }
    for s in &shells {
        area += s.area;
        volume += s.volume;
    }
    let centroid = if volume == 0.0 {
        None
    } else {
        Some([mx / volume, my / volume, mz / volume])
    };
    Ok(ShapeMeasurement {
        area,
        volume,
        centroid,
        faces,
        shells,
    })
}

#[cfg(test)]
pub(crate) mod test_fixtures {
    use crate::brep::curves::pcurve_for;
    use crate::brep::types::{
        BrepShape, Coedge, Curve, Edge, Face, Frame, Loop, PCurve, Shell, Surface, Vertex,
        DEGENERATE_CURVE,
    };
    use crate::brep::vec::{madd3, sub3, unit3, HALF_PI, P3, PI, TWO_PI};

    pub const ID_FRAME: Frame = Frame {
        o: [0.0, 0.0, 0.0],
        x: [1.0, 0.0, 0.0],
        y: [0.0, 1.0, 0.0],
        z: [0.0, 0.0, 1.0],
    };

    /// Exact closed box centered at `center` with dimensions `[sx, sy, sz]`.
    pub fn make_box(sx: f64, sy: f64, sz: f64, center: P3, label: &str, role: &str) -> BrepShape {
        let hx = sx * 0.5;
        let hy = sy * 0.5;
        let hz = sz * 0.5;
        let cx = center[0];
        let cy = center[1];
        let cz = center[2];
        let corners: [P3; 8] = [
            [cx - hx, cy - hy, cz - hz], // 0
            [cx + hx, cy - hy, cz - hz], // 1
            [cx + hx, cy + hy, cz - hz], // 2
            [cx - hx, cy + hy, cz - hz], // 3
            [cx - hx, cy - hy, cz + hz], // 4
            [cx + hx, cy - hy, cz + hz], // 5
            [cx + hx, cy + hy, cz + hz], // 6
            [cx - hx, cy + hy, cz + hz], // 7
        ];
        let vertices: Vec<Vertex> = corners.iter().map(|&p| Vertex { p, tol: 1e-6 }).collect();

        let edge_pairs: [(usize, usize); 12] = [
            (0, 1), (1, 2), (2, 3), (3, 0), // bottom 0..4
            (4, 5), (5, 6), (6, 7), (7, 4), // top 4..8
            (0, 4), (1, 5), (2, 6), (3, 7), // vertical 8..12
        ];
        let mut curves = Vec::new();
        let mut edges = Vec::new();
        for (i, &(v0, v1)) in edge_pairs.iter().enumerate() {
            let d = sub3(corners[v1], corners[v0]);
            let len = (d[0] * d[0] + d[1] * d[1] + d[2] * d[2]).sqrt();
            curves.push(Curve::Line {
                o: corners[v0],
                d: unit3(d),
            });
            edges.push(Edge {
                curve: i as i32,
                t0: 0.0,
                t1: len,
                v0,
                v1,
                tol: 1e-6,
            });
        }

        // 6 faces: px, nx, py, ny, pz, nz
        // Each tuple: (name, frame, [(edge_idx, reversed); 4]) with CCW winding in plane (x, y)
        let face_specs: [(&str, Frame, [(usize, bool); 4]); 6] = [
            (
                "px",
                Frame {
                    o: [cx + hx, cy, cz],
                    x: [0.0, 1.0, 0.0],
                    y: [0.0, 0.0, 1.0],
                    z: [1.0, 0.0, 0.0],
                },
                [(1, false), (10, false), (5, true), (9, true)],
            ),
            (
                "nx",
                Frame {
                    o: [cx - hx, cy, cz],
                    x: [0.0, -1.0, 0.0],
                    y: [0.0, 0.0, 1.0],
                    z: [-1.0, 0.0, 0.0],
                },
                [(3, false), (8, false), (7, true), (11, true)],
            ),
            (
                "py",
                Frame {
                    o: [cx, cy + hy, cz],
                    x: [-1.0, 0.0, 0.0],
                    y: [0.0, 0.0, 1.0],
                    z: [0.0, 1.0, 0.0],
                },
                [(2, false), (11, false), (6, true), (10, true)],
            ),
            (
                "ny",
                Frame {
                    o: [cx, cy - hy, cz],
                    x: [1.0, 0.0, 0.0],
                    y: [0.0, 0.0, 1.0],
                    z: [0.0, -1.0, 0.0],
                },
                [(0, false), (9, false), (4, true), (8, true)],
            ),
            (
                "pz",
                Frame {
                    o: [cx, cy, cz + hz],
                    x: [1.0, 0.0, 0.0],
                    y: [0.0, 1.0, 0.0],
                    z: [0.0, 0.0, 1.0],
                },
                [(4, false), (5, false), (6, false), (7, false)],
            ),
            (
                "nz",
                Frame {
                    o: [cx, cy, cz - hz],
                    x: [1.0, 0.0, 0.0],
                    y: [0.0, -1.0, 0.0],
                    z: [0.0, 0.0, -1.0],
                },
                [(3, true), (2, true), (1, true), (0, true)],
            ),
        ];

        let mut surfaces = Vec::new();
        let mut coedges = Vec::new();
        let mut loops = Vec::new();
        let mut faces = Vec::new();

        for (fi, (suffix, frame, f_edges)) in face_specs.iter().enumerate() {
            let surf = Surface::Plane { frame: *frame };
            let mut l_coedges = Vec::new();
            for &(ei, rev) in f_edges {
                let e = &edges[ei];
                let pc = pcurve_for(&surf, &curves[e.curve as usize], e.t0, e.t1)
                    .expect("box line pcurve");
                let ci = coedges.len();
                coedges.push(Coedge {
                    edge: ei,
                    reversed: rev,
                    pcurve: pc,
                });
                l_coedges.push(ci);
            }
            surfaces.push(surf);
            let li = loops.len();
            loops.push(Loop {
                coedges: l_coedges,
                outer: true,
            });
            faces.push(Face {
                surface: fi,
                loops: vec![li],
                reversed: false,
                label: if label.is_empty() {
                    (*suffix).to_string()
                } else {
                    format!("{label}.{suffix}")
                },
                role: role.to_string(),
            });
        }

        BrepShape {
            tol: 1e-6,
            max_tol: 1e-4,
            vertices,
            curves,
            surfaces,
            edges,
            coedges,
            loops,
            faces,
            shells: vec![Shell {
                faces: (0..6).collect(),
            }],
        }
    }

    /// Exact closed cylinder centered at `[0, 0, z_center]` with given radius and height.
    pub fn make_cylinder(radius: f64, height: f64, z_center: f64) -> BrepShape {
        let z0 = z_center - height * 0.5;
        let z1 = z_center + height * 0.5;
        let vertices = vec![
            Vertex {
                p: [radius, 0.0, z0],
                tol: 1e-6,
            },
            Vertex {
                p: [radius, 0.0, z1],
                tol: 1e-6,
            },
        ];
        let bot_frame = Frame {
            o: [0.0, 0.0, z0],
            x: [1.0, 0.0, 0.0],
            y: [0.0, 1.0, 0.0],
            z: [0.0, 0.0, 1.0],
        };
        let top_frame = Frame {
            o: [0.0, 0.0, z1],
            x: [1.0, 0.0, 0.0],
            y: [0.0, 1.0, 0.0],
            z: [0.0, 0.0, 1.0],
        };
        let cyl_frame = Frame {
            o: [0.0, 0.0, z_center],
            ..ID_FRAME
        };
        let curves = vec![
            Curve::Circle {
                frame: bot_frame,
                radius,
            },
            Curve::Circle {
                frame: top_frame,
                radius,
            },
            Curve::Line {
                o: [radius, 0.0, z0],
                d: [0.0, 0.0, 1.0],
            },
        ];
        let edges = vec![
            Edge {
                curve: 0,
                t0: 0.0,
                t1: TWO_PI,
                v0: 0,
                v1: 0,
                tol: 1e-6,
            },
            Edge {
                curve: 1,
                t0: 0.0,
                t1: TWO_PI,
                v0: 1,
                v1: 1,
                tol: 1e-6,
            },
            Edge {
                curve: 2,
                t0: 0.0,
                t1: height,
                v0: 0,
                v1: 1,
                tol: 1e-6,
            },
        ];
        let half_h = height * 0.5;
        let surfaces = vec![
            Surface::Cylinder {
                frame: cyl_frame,
                radius,
            },
            Surface::Plane {
                frame: Frame {
                    o: [0.0, 0.0, z0],
                    x: [1.0, 0.0, 0.0],
                    y: [0.0, -1.0, 0.0],
                    z: [0.0, 0.0, -1.0],
                },
            },
            Surface::Plane { frame: top_frame },
        ];
        // Cylinder side outer loop: bottom (+u at -h/2), seam at u=2pi (+v), top (-u at +h/2), seam at u=0 (-v)
        let coedges = vec![
            Coedge {
                edge: 0,
                reversed: false,
                pcurve: PCurve::Line {
                    o: [0.0, -half_h],
                    d: [1.0, 0.0],
                },
            },
            Coedge {
                edge: 2,
                reversed: false,
                pcurve: PCurve::Line {
                    o: [TWO_PI, -half_h],
                    d: [0.0, 1.0],
                },
            },
            Coedge {
                edge: 1,
                reversed: true,
                pcurve: PCurve::Line {
                    o: [0.0, half_h],
                    d: [1.0, 0.0],
                },
            },
            Coedge {
                edge: 2,
                reversed: true,
                pcurve: PCurve::Line {
                    o: [0.0, -half_h],
                    d: [0.0, 1.0],
                },
            },
            // Bottom cap (plane z=-1): circle dir=-1, reversed=true -> traverses CCW in (u, v)!
            Coedge {
                edge: 0,
                reversed: true,
                pcurve: PCurve::Circle {
                    c: [0.0, 0.0],
                    r: radius,
                    phase: 0.0,
                    dir: -1,
                },
            },
            // Top cap (plane z=+1): circle dir=+1, reversed=false -> traverses CCW in (u, v)!
            Coedge {
                edge: 1,
                reversed: false,
                pcurve: PCurve::Circle {
                    c: [0.0, 0.0],
                    r: radius,
                    phase: 0.0,
                    dir: 1,
                },
            },
        ];
        let loops = vec![
            Loop {
                coedges: vec![0, 1, 2, 3],
                outer: true,
            },
            Loop {
                coedges: vec![4],
                outer: true,
            },
            Loop {
                coedges: vec![5],
                outer: true,
            },
        ];
        let faces = vec![
            Face {
                surface: 0,
                loops: vec![0],
                reversed: false,
                label: "cyl.side".to_string(),
                role: "shaft".to_string(),
            },
            Face {
                surface: 1,
                loops: vec![1],
                reversed: false,
                label: "cyl.bottom".to_string(),
                role: "cap".to_string(),
            },
            Face {
                surface: 2,
                loops: vec![2],
                reversed: false,
                label: "cyl.top".to_string(),
                role: "cap".to_string(),
            },
        ];
        BrepShape {
            tol: 1e-6,
            max_tol: 1e-4,
            vertices,
            curves,
            surfaces,
            edges,
            coedges,
            loops,
            faces,
            shells: vec![Shell {
                faces: vec![0, 1, 2],
            }],
        }
    }

    /// Exact closed sphere centered at the origin with two degenerate pole edges and one meridian seam.
    pub fn make_sphere(radius: f64) -> BrepShape {
        let vertices = vec![
            Vertex {
                p: [0.0, 0.0, -radius],
                tol: 1e-6,
            },
            Vertex {
                p: [0.0, 0.0, radius],
                tol: 1e-6,
            },
        ];
        let seam_frame = Frame {
            o: [0.0, 0.0, 0.0],
            x: [1.0, 0.0, 0.0],
            y: [0.0, 0.0, 1.0],
            z: [0.0, -1.0, 0.0],
        };
        let curves = vec![Curve::Circle {
            frame: seam_frame,
            radius,
        }];
        let edges = vec![
            Edge {
                curve: DEGENERATE_CURVE,
                t0: 0.0,
                t1: TWO_PI,
                v0: 0,
                v1: 0,
                tol: 1e-6,
            },
            Edge {
                curve: 0,
                t0: -HALF_PI,
                t1: HALF_PI,
                v0: 0,
                v1: 1,
                tol: 1e-6,
            },
            Edge {
                curve: DEGENERATE_CURVE,
                t0: 0.0,
                t1: TWO_PI,
                v0: 1,
                v1: 1,
                tol: 1e-6,
            },
        ];
        let coedges = vec![
            Coedge {
                edge: 0,
                reversed: false,
                pcurve: PCurve::Line {
                    o: [0.0, -HALF_PI],
                    d: [1.0, 0.0],
                },
            },
            Coedge {
                edge: 1,
                reversed: false,
                pcurve: PCurve::Line {
                    o: [TWO_PI, 0.0],
                    d: [0.0, 1.0],
                },
            },
            Coedge {
                edge: 2,
                reversed: false,
                pcurve: PCurve::Line {
                    o: [TWO_PI, HALF_PI],
                    d: [-1.0, 0.0],
                },
            },
            Coedge {
                edge: 1,
                reversed: true,
                pcurve: PCurve::Line {
                    o: [0.0, 0.0],
                    d: [0.0, 1.0],
                },
            },
        ];
        BrepShape {
            tol: 1e-6,
            max_tol: 1e-4,
            vertices,
            curves,
            surfaces: vec![Surface::Sphere {
                frame: ID_FRAME,
                radius,
            }],
            edges,
            coedges,
            loops: vec![Loop {
                coedges: vec![0, 1, 2, 3],
                outer: true,
            }],
            faces: vec![Face {
                surface: 0,
                loops: vec![0],
                reversed: false,
                label: "sphere".to_string(),
                role: "body".to_string(),
            }],
            shells: vec![Shell { faces: vec![0] }],
        }
    }

    /// Exact closed box `[-1, 1]^3` with a circular through-hole of radius `r` along the Z axis.
    pub fn make_box_with_bore(radius: f64) -> BrepShape {
        let mut shape = make_box(2.0, 2.0, 2.0, [0.0, 0.0, 0.0], "box", "body");
        // Add bore vertices, curves, edges, cylinder surface, bore face, and hole loops on pz (face 4) & nz (face 5)
        let v_bot = shape.vertices.len();
        shape.vertices.push(Vertex {
            p: [radius, 0.0, -1.0],
            tol: 1e-6,
        });
        let v_top = shape.vertices.len();
        shape.vertices.push(Vertex {
            p: [radius, 0.0, 1.0],
            tol: 1e-6,
        });

        let c_bot = shape.curves.len();
        shape.curves.push(Curve::Circle {
            frame: Frame {
                o: [0.0, 0.0, -1.0],
                ..ID_FRAME
            },
            radius,
        });
        let c_top = shape.curves.len();
        shape.curves.push(Curve::Circle {
            frame: Frame {
                o: [0.0, 0.0, 1.0],
                ..ID_FRAME
            },
            radius,
        });
        let c_seam = shape.curves.len();
        shape.curves.push(Curve::Line {
            o: [radius, 0.0, -1.0],
            d: [0.0, 0.0, 1.0],
        });

        let e_bot = shape.edges.len();
        shape.edges.push(Edge {
            curve: c_bot as i32,
            t0: 0.0,
            t1: TWO_PI,
            v0: v_bot,
            v1: v_bot,
            tol: 1e-6,
        });
        let e_top = shape.edges.len();
        shape.edges.push(Edge {
            curve: c_top as i32,
            t0: 0.0,
            t1: TWO_PI,
            v0: v_top,
            v1: v_top,
            tol: 1e-6,
        });
        let e_seam = shape.edges.len();
        shape.edges.push(Edge {
            curve: c_seam as i32,
            t0: 0.0,
            t1: 2.0,
            v0: v_bot,
            v1: v_top,
            tol: 1e-6,
        });

        let s_cyl = shape.surfaces.len();
        shape.surfaces.push(Surface::Cylinder {
            frame: ID_FRAME,
            radius,
        });

        // Hole on pz (face 4, frame z=+1): CW in (u,v) => dir=+1, reversed=true
        let co_top_hole = shape.coedges.len();
        shape.coedges.push(Coedge {
            edge: e_top,
            reversed: true,
            pcurve: PCurve::Circle {
                c: [0.0, 0.0],
                r: radius,
                phase: 0.0,
                dir: 1,
            },
        });
        let l_top_hole = shape.loops.len();
        shape.loops.push(Loop {
            coedges: vec![co_top_hole],
            outer: false,
        });
        shape.faces[4].loops.push(l_top_hole);

        // Hole on nz (face 5, frame y=(0,-1,0), z=(0,0,-1)): dir=-1, reversed=false => CW in (u,v)
        let co_bot_hole = shape.coedges.len();
        shape.coedges.push(Coedge {
            edge: e_bot,
            reversed: false,
            pcurve: PCurve::Circle {
                c: [0.0, 0.0],
                r: radius,
                phase: 0.0,
                dir: -1,
            },
        });
        let l_bot_hole = shape.loops.len();
        shape.loops.push(Loop {
            coedges: vec![co_bot_hole],
            outer: false,
        });
        shape.faces[5].loops.push(l_bot_hole);

        // Bore cylinder face (reversed = true so outward normal points INTO the hole):
        // Outer loop is CCW in (u, v): bottom (+u), seam (+v), top (-u), seam (-v).
        // Edge senses:
        //   e_top on pz (face.reversed=false): co.reversed=true => sense = true.
        //   e_top on bore (face.reversed=true): co.reversed=true => sense = false (OPPOSITE!).
        //   e_bot on nz (face.reversed=false): co.reversed=false => sense = false.
        //   e_bot on bore (face.reversed=true): co.reversed=false => sense = true (OPPOSITE!).
        let co_b0 = shape.coedges.len();
        shape.coedges.push(Coedge {
            edge: e_bot,
            reversed: false,
            pcurve: PCurve::Line {
                o: [0.0, -1.0],
                d: [1.0, 0.0],
            },
        });
        shape.coedges.push(Coedge {
            edge: e_seam,
            reversed: false,
            pcurve: PCurve::Line {
                o: [TWO_PI, -1.0],
                d: [0.0, 1.0],
            },
        });
        shape.coedges.push(Coedge {
            edge: e_top,
            reversed: true,
            pcurve: PCurve::Line {
                o: [0.0, 1.0],
                d: [1.0, 0.0],
            },
        });
        shape.coedges.push(Coedge {
            edge: e_seam,
            reversed: true,
            pcurve: PCurve::Line {
                o: [0.0, -1.0],
                d: [0.0, 1.0],
            },
        });
        let l_bore = shape.loops.len();
        shape.loops.push(Loop {
            coedges: vec![co_b0, co_b0 + 1, co_b0 + 2, co_b0 + 3],
            outer: true,
        });
        let f_bore = shape.faces.len();
        shape.faces.push(Face {
            surface: s_cyl,
            loops: vec![l_bore],
            reversed: true,
            label: "box.bore".to_string(),
            role: "bore".to_string(),
        });
        shape.shells[0].faces.push(f_bore);
        shape
    }

    /// Exact closed torus centered at the origin.
    pub fn make_torus(major: f64, minor: f64) -> BrepShape {
        let vertices = vec![Vertex {
            p: [major + minor, 0.0, 0.0],
            tol: 1e-6,
        }];
        let curves = vec![
            Curve::Circle {
                frame: ID_FRAME,
                radius: major + minor,
            },
            Curve::Circle {
                frame: Frame {
                    o: [major, 0.0, 0.0],
                    x: [1.0, 0.0, 0.0],
                    y: [0.0, 0.0, 1.0],
                    z: [0.0, -1.0, 0.0],
                },
                radius: minor,
            },
        ];
        let edges = vec![
            Edge {
                curve: 0,
                t0: 0.0,
                t1: TWO_PI,
                v0: 0,
                v1: 0,
                tol: 1e-6,
            },
            Edge {
                curve: 1,
                t0: 0.0,
                t1: TWO_PI,
                v0: 0,
                v1: 0,
                tol: 1e-6,
            },
        ];
        let coedges = vec![
            Coedge {
                edge: 0,
                reversed: false,
                pcurve: PCurve::Line {
                    o: [0.0, 0.0],
                    d: [1.0, 0.0],
                },
            },
            Coedge {
                edge: 1,
                reversed: false,
                pcurve: PCurve::Line {
                    o: [TWO_PI, 0.0],
                    d: [0.0, 1.0],
                },
            },
            Coedge {
                edge: 0,
                reversed: true,
                pcurve: PCurve::Line {
                    o: [0.0, TWO_PI],
                    d: [1.0, 0.0],
                },
            },
            Coedge {
                edge: 1,
                reversed: true,
                pcurve: PCurve::Line {
                    o: [0.0, 0.0],
                    d: [0.0, 1.0],
                },
            },
        ];
        BrepShape {
            tol: 1e-6,
            max_tol: 1e-4,
            vertices,
            curves,
            surfaces: vec![Surface::Torus {
                frame: ID_FRAME,
                major,
                minor,
            }],
            edges,
            coedges,
            loops: vec![Loop {
                coedges: vec![0, 1, 2, 3],
                outer: true,
            }],
            faces: vec![Face {
                surface: 0,
                loops: vec![0],
                reversed: false,
                label: "torus".to_string(),
                role: "body".to_string(),
            }],
            shells: vec![Shell { faces: vec![0] }],
        }
    }

    /// Two tangent-continuous patches meeting along `x = 0, z = 0, y in [0, 1]`:
    /// - Face 0: plane `z = 0`, `x in [-1, 0]`, `y in [0, 1]`, outward normal `+z`
    /// - Face 1: quarter-cylinder of radius `R` centered at `[0, 0, -R]` along Y, `x >= 0`, outward normal `+z` at `x = 0`!
    /// Returns a 2-face open shell with 1 interior tangent edge (G1, curvature jump `1/R`) at edge index 0.
    pub fn make_tangent_plane_cylinder_join(radius: f64) -> BrepShape {
        let vertices = vec![
            Vertex { p: [0.0, 0.0, 0.0], tol: 1e-6 },     // 0
            Vertex { p: [0.0, 1.0, 0.0], tol: 1e-6 },     // 1
            Vertex { p: [-1.0, 1.0, 0.0], tol: 1e-6 },    // 2
            Vertex { p: [-1.0, 0.0, 0.0], tol: 1e-6 },    // 3
            Vertex { p: [radius, 0.0, -radius], tol: 1e-6 }, // 4
            Vertex { p: [radius, 1.0, -radius], tol: 1e-6 }, // 5
        ];
        // Cylinder frame: axis along -Y so that u=0 is +Z, u=pi/2 is +X, and dp/du x dp/dv = +radial (outward)
        // Frame: o = [0, 0, -R], x = [0, 0, 1], y = [1, 0, 0], z = [0, 1, 0] => x cross y = [0, 1, 0] = z (right-handed!)
        // At u=0, v=y: p = [0, y, 0], normal = +Z!
        // At u=pi/2, v=y: p = [R, y, -R], normal = +X!
        let cyl_frame = Frame {
            o: [0.0, 0.0, -radius],
            x: [0.0, 0.0, 1.0],
            y: [1.0, 0.0, 0.0],
            z: [0.0, 1.0, 0.0],
        };
        let curves = vec![
            // 0: shared tangent edge (0 -> 1) along +Y
            Curve::Line { o: [0.0, 0.0, 0.0], d: [0.0, 1.0, 0.0] },
            // 1..3: plane boundary
            Curve::Line { o: [0.0, 1.0, 0.0], d: [-1.0, 0.0, 0.0] },
            Curve::Line { o: [-1.0, 1.0, 0.0], d: [0.0, -1.0, 0.0] },
            Curve::Line { o: [-1.0, 0.0, 0.0], d: [1.0, 0.0, 0.0] },
            // 4: bottom arc (0 -> 4) at y=0
            Curve::Circle { frame: cyl_frame, radius },
            // 5: far edge (4 -> 5) along +Y
            Curve::Line { o: [radius, 0.0, -radius], d: [0.0, 1.0, 0.0] },
            // 6: top arc (1 -> 5) at y=1
            Curve::Circle {
                frame: Frame {
                    o: madd3(cyl_frame.o, cyl_frame.z, 1.0),
                    ..cyl_frame
                },
                radius,
            },
        ];
        let edges = vec![
            Edge { curve: 0, t0: 0.0, t1: 1.0, v0: 0, v1: 1, tol: 1e-6 },
            Edge { curve: 1, t0: 0.0, t1: 1.0, v0: 1, v1: 2, tol: 1e-6 },
            Edge { curve: 2, t0: 0.0, t1: 1.0, v0: 2, v1: 3, tol: 1e-6 },
            Edge { curve: 3, t0: 0.0, t1: 1.0, v0: 3, v1: 0, tol: 1e-6 },
            Edge { curve: 4, t0: 0.0, t1: HALF_PI, v0: 0, v1: 4, tol: 1e-6 },
            Edge { curve: 5, t0: 0.0, t1: 1.0, v0: 4, v1: 5, tol: 1e-6 },
            Edge { curve: 6, t0: 0.0, t1: HALF_PI, v0: 1, v1: 5, tol: 1e-6 },
        ];
        let surfaces = vec![
            Surface::Plane { frame: ID_FRAME },
            Surface::Cylinder {
                frame: cyl_frame,
                radius,
            },
        ];
        // Face 0 (plane): CCW loop 0->1->2->3->0
        // Face 1 (cyl): CCW loop in (u,v): (0,0)->(pi/2,0)->(pi/2,1)->(0,1)->(0,0),
        //   so edge 0 is traversed REVERSED (1->0)! Opposite sense to face 0!
        let coedges = vec![
            Coedge { edge: 0, reversed: false, pcurve: PCurve::Line { o: [0.0, 0.0], d: [0.0, 1.0] } },
            Coedge { edge: 1, reversed: false, pcurve: PCurve::Line { o: [0.0, 1.0], d: [-1.0, 0.0] } },
            Coedge { edge: 2, reversed: false, pcurve: PCurve::Line { o: [-1.0, 1.0], d: [0.0, -1.0] } },
            Coedge { edge: 3, reversed: false, pcurve: PCurve::Line { o: [-1.0, 0.0], d: [1.0, 0.0] } },
            Coedge { edge: 4, reversed: false, pcurve: PCurve::Line { o: [0.0, 0.0], d: [1.0, 0.0] } },
            Coedge { edge: 5, reversed: false, pcurve: PCurve::Line { o: [HALF_PI, 0.0], d: [0.0, 1.0] } },
            Coedge { edge: 6, reversed: true, pcurve: PCurve::Line { o: [0.0, 1.0], d: [1.0, 0.0] } },
            Coedge { edge: 0, reversed: true, pcurve: PCurve::Line { o: [0.0, 0.0], d: [0.0, 1.0] } },
        ];
        let _ = PI;
        BrepShape {
            tol: 1e-6,
            max_tol: 1e-4,
            vertices,
            curves,
            surfaces,
            edges,
            coedges,
            loops: vec![
                Loop { coedges: vec![0, 1, 2, 3], outer: true },
                Loop { coedges: vec![4, 5, 6, 7], outer: true },
            ],
            faces: vec![
                Face {
                    surface: 0,
                    loops: vec![0],
                    reversed: false,
                    label: "flat".to_string(),
                    role: "wall".to_string(),
                },
                Face {
                    surface: 1,
                    loops: vec![1],
                    reversed: false,
                    label: "fillet".to_string(),
                    role: "fillet".to_string(),
                },
            ],
            shells: vec![Shell { faces: vec![0, 1] }],
        }
    }
}

#[cfg(test)]
mod tests {
    use super::test_fixtures::*;
    use super::*;
    use crate::brep::ops::count_ops;
    use crate::brep::vec::PI;

    #[test]
    fn measures_box_cylinder_sphere_and_torus_exactly() {
        let b = make_box(2.0, 3.0, 4.0, [1.0, -2.0, 3.0], "b", "body");
        let mb = measure(&b).expect("measure box");
        assert!((mb.volume - 24.0).abs() < 1e-11);
        assert!((mb.area - 52.0).abs() < 1e-11);
        let c = mb.centroid.expect("centroid");
        assert!((c[0] - 1.0).abs() < 1e-11);
        assert!((c[1] + 2.0).abs() < 1e-11);
        assert!((c[2] - 3.0).abs() < 1e-11);

        let cyl = make_cylinder(2.0, 3.0, 0.45);
        let mc = measure(&cyl).expect("measure cylinder");
        assert!((mc.area - 20.0 * PI).abs() < 1e-9);
        assert!((mc.volume - 12.0 * PI).abs() < 1e-9);
        let cc = mc.centroid.expect("cyl centroid");
        assert!(cc[0].abs() < 1e-9 && cc[1].abs() < 1e-9 && (cc[2] - 0.45).abs() < 1e-9);

        let sp = make_sphere(2.0);
        let ms = measure(&sp).expect("measure sphere");
        assert!((ms.area - 16.0 * PI).abs() < 1e-9);
        assert!((ms.volume - (32.0 * PI) / 3.0).abs() < 1e-9);
        let cs = ms.centroid.expect("sphere centroid");
        assert!(cs[0].abs() < 1e-9 && cs[1].abs() < 1e-9 && cs[2].abs() < 1e-9);

        let tor = make_torus(3.0, 0.5);
        let mt = measure(&tor).expect("measure torus");
        assert!((mt.area - 4.0 * PI * PI * 3.0 * 0.5).abs() < 1e-9);
        assert!((mt.volume - 2.0 * PI * PI * 3.0 * 0.25).abs() < 1e-9);
    }

    #[test]
    fn measures_box_with_through_bore_and_reversed_face_sign() {
        let r = 0.35;
        let shape = make_box_with_bore(r);
        let m = measure(&shape).expect("measure box with bore");
        assert!((m.volume - (8.0 - 2.0 * PI * r * r)).abs() < 1e-9);
        assert!((m.area - (24.0 - 2.0 * PI * r * r + 4.0 * PI * r)).abs() < 1e-9);
        let c = m.centroid.expect("centroid");
        assert!(c[0].abs() < 1e-9 && c[1].abs() < 1e-9 && c[2].abs() < 1e-9);

        // Reversing bore flips its signed volume contribution
        let bore_idx = 6;
        let mut flipped = shape.clone();
        flipped.faces[bore_idx].reversed = !flipped.faces[bore_idx].reversed;
        let t0 = measure_trimmed_face(&shape, bore_idx).expect("trim 0");
        let t1 = measure_trimmed_face(&flipped, bore_idx).expect("trim 1");
        assert!((t0.volume + t1.volume).abs() < 1e-12);
        assert!((t0.area - t1.area).abs() < 1e-12);
        assert_eq!(
            measure_trimmed_volume(&shape, bore_idx).unwrap().to_bits(),
            t0.volume.to_bits()
        );
    }

    #[test]
    fn measure_volume_agrees_bit_for_bit_with_measure() {
        for shape in [
            make_box(2.0, 3.0, 4.0, [0.5, -0.5, 1.0], "b", "body"),
            make_cylinder(1.5, 2.5, 0.2),
            make_sphere(1.75),
            make_torus(2.5, 0.6),
            make_box_with_bore(0.4),
        ] {
            let full = measure(&shape).expect("measure");
            let lean = measure_volume(&shape).expect("measure_volume");
            assert_eq!(lean.volume.to_bits(), full.volume.to_bits());
            let full_shells: Vec<f64> = full.shells.iter().map(|s| s.volume).collect();
            assert_eq!(lean.shells, full_shells);
        }
    }

    #[test]
    fn cylinder_quadrature_cost_does_not_scale_with_height() {
        let short = make_cylinder(1.0, 1.0, 0.0);
        let tall = make_cylinder(1.0, 1e4, 0.0);
        let (m_short, c_short) = count_ops(|| measure(&short));
        let (m_tall, c_tall) = count_ops(|| measure(&tall));
        assert!(m_short.is_ok() && m_tall.is_ok());
        assert!((m_tall.unwrap().volume / (PI * 1e4) - 1.0).abs() < 1e-9);
        assert_eq!(c_short.quadrature_evals, c_tall.quadrature_evals);
    }

    #[test]
    fn rejects_invalid_structure_and_out_of_range_face_index() {
        let mut bad = make_box(1.0, 1.0, 1.0, [0.0; 3], "b", "body");
        bad.edges[0].curve = 99;
        let err = measure(&bad).unwrap_err();
        assert_eq!(err.code, "model-precondition");
        assert!(err.detail_json.contains("\"brep\":\"brep-index-range\""));

        let ok_box = make_box(1.0, 1.0, 1.0, [0.0; 3], "b", "body");
        let idx_err = measure_trimmed_face(&ok_box, 99).unwrap_err();
        assert!(idx_err.detail_json.contains("\"brep\":\"brep-index-range\""));

        let m = measure(&ok_box).unwrap();
        assert!((m.area - 6.0).abs() < 1e-12);
        assert!((m.volume - 1.0).abs() < 1e-12);
        let json = m.to_json();
        assert!(json.starts_with("{\"area\":"));
        assert!(json.contains(",\"volume\":"));
        assert!(json.contains(",\"centroid\":["));
        assert!(json.contains("],\"faces\":["));
        assert!(json.contains("],\"shells\":["));
    }

    #[test]
    fn measures_cone_and_spherical_cap_trimmed_faces() {
        use crate::brep::types::{
            Coedge, Curve, Edge, Face, Frame, Loop, PCurve, Shell, Surface, Vertex,
            DEGENERATE_CURVE,
        };
        use crate::brep::vec::{unit3, HALF_PI, TWO_PI};
        use crate::dmath::atan2;

        // Right circular cone: base radius R=1.1 at z=0, apex at z=H=2.2
        let r: f64 = 1.1;
        let h: f64 = 2.2;
        let slant = (r * r + h * h).sqrt();
        let half_angle = -atan2(r, h);
        let vertices = vec![
            Vertex { p: [r, 0.0, 0.0], tol: 1e-6 },
            Vertex { p: [0.0, 0.0, h], tol: 1e-6 },
        ];
        let gen_dir = unit3([-r, 0.0, h]);
        let curves = vec![
            Curve::Circle { frame: ID_FRAME, radius: r },
            Curve::Line { o: [r, 0.0, 0.0], d: gen_dir },
        ];
        let edges = vec![
            Edge { curve: 0, t0: 0.0, t1: TWO_PI, v0: 0, v1: 0, tol: 1e-6 },
            Edge { curve: 1, t0: 0.0, t1: slant, v0: 0, v1: 1, tol: 1e-6 },
            Edge { curve: DEGENERATE_CURVE, t0: 0.0, t1: TWO_PI, v0: 1, v1: 1, tol: 1e-6 },
        ];
        let surfaces = vec![
            Surface::Cone { frame: ID_FRAME, radius: r, half_angle },
            Surface::Plane {
                frame: Frame {
                    o: [0.0, 0.0, 0.0],
                    x: [1.0, 0.0, 0.0],
                    y: [0.0, -1.0, 0.0],
                    z: [0.0, 0.0, -1.0],
                },
            },
        ];
        let coedges = vec![
            Coedge { edge: 0, reversed: false, pcurve: PCurve::Line { o: [0.0, 0.0], d: [1.0, 0.0] } },
            Coedge { edge: 1, reversed: false, pcurve: PCurve::Line { o: [TWO_PI, 0.0], d: [0.0, 1.0] } },
            Coedge { edge: 2, reversed: false, pcurve: PCurve::Line { o: [TWO_PI, slant], d: [-1.0, 0.0] } },
            Coedge { edge: 1, reversed: true, pcurve: PCurve::Line { o: [0.0, 0.0], d: [0.0, 1.0] } },
            Coedge { edge: 0, reversed: true, pcurve: PCurve::Circle { c: [0.0, 0.0], r, phase: 0.0, dir: -1 } },
        ];
        let cone = BrepShape {
            tol: 1e-6,
            max_tol: 1e-4,
            vertices,
            curves,
            surfaces,
            edges,
            coedges,
            loops: vec![
                Loop { coedges: vec![0, 1, 2, 3], outer: true },
                Loop { coedges: vec![4], outer: true },
            ],
            faces: vec![
                Face { surface: 0, loops: vec![0], reversed: false, label: "cone.side".to_string(), role: "body".to_string() },
                Face { surface: 1, loops: vec![1], reversed: false, label: "cone.base".to_string(), role: "cap".to_string() },
            ],
            shells: vec![Shell { faces: vec![0, 1] }],
        };
        let mc = measure(&cone).expect("measure cone");
        assert!((mc.volume - (PI * r * r * h) / 3.0).abs() < 1e-9);
        assert!((mc.area - (PI * r * (r + slant))).abs() < 1e-9);
        let cc = mc.centroid.expect("cone centroid");
        assert!((cc[2] - h / 4.0).abs() < 1e-9);

        // Spherical cap above z = 0.75 on radius = 2.0
        let sr = 2.0;
        let z = 0.75;
        let v0 = atan2(z, (sr * sr - z * z).sqrt());
        let cr = (sr * sr - z * z).sqrt();
        let cap_h = sr - z;
        let seam_frame = Frame { o: [0.0; 3], x: [1.0, 0.0, 0.0], y: [0.0, 0.0, 1.0], z: [0.0, -1.0, 0.0] };
        let cap = BrepShape {
            tol: 1e-6,
            max_tol: 1e-4,
            vertices: vec![
                Vertex { p: [cr, 0.0, z], tol: 1e-6 },
                Vertex { p: [0.0, 0.0, sr], tol: 1e-6 },
            ],
            curves: vec![
                Curve::Circle { frame: Frame { o: [0.0, 0.0, z], ..ID_FRAME }, radius: cr },
                Curve::Circle { frame: seam_frame, radius: sr },
            ],
            surfaces: vec![
                Surface::Sphere { frame: ID_FRAME, radius: sr },
                Surface::Plane {
                    frame: Frame {
                        o: [0.0, 0.0, z],
                        x: [1.0, 0.0, 0.0],
                        y: [0.0, -1.0, 0.0],
                        z: [0.0, 0.0, -1.0],
                    },
                },
            ],
            edges: vec![
                Edge { curve: 0, t0: 0.0, t1: TWO_PI, v0: 0, v1: 0, tol: 1e-6 },
                Edge { curve: 1, t0: v0, t1: HALF_PI, v0: 0, v1: 1, tol: 1e-6 },
                Edge { curve: DEGENERATE_CURVE, t0: 0.0, t1: TWO_PI, v0: 1, v1: 1, tol: 1e-6 },
            ],
            coedges: vec![
                Coedge { edge: 0, reversed: false, pcurve: PCurve::Line { o: [0.0, v0], d: [1.0, 0.0] } },
                Coedge { edge: 1, reversed: false, pcurve: PCurve::Line { o: [TWO_PI, 0.0], d: [0.0, 1.0] } },
                Coedge { edge: 2, reversed: false, pcurve: PCurve::Line { o: [TWO_PI, HALF_PI], d: [-1.0, 0.0] } },
                Coedge { edge: 1, reversed: true, pcurve: PCurve::Line { o: [0.0, 0.0], d: [0.0, 1.0] } },
                Coedge { edge: 0, reversed: true, pcurve: PCurve::Circle { c: [0.0, 0.0], r: cr, phase: 0.0, dir: -1 } },
            ],
            loops: vec![
                Loop { coedges: vec![0, 1, 2, 3], outer: true },
                Loop { coedges: vec![4], outer: true },
            ],
            faces: vec![
                Face { surface: 0, loops: vec![0], reversed: false, label: "cap".to_string(), role: "body".to_string() },
                Face { surface: 1, loops: vec![1], reversed: false, label: "base".to_string(), role: "cap".to_string() },
            ],
            shells: vec![Shell { faces: vec![0, 1] }],
        };
        let mcap = measure(&cap).expect("measure cap");
        assert!((mcap.area - (2.0 * PI * sr * cap_h + PI * (sr * sr - z * z))).abs() < 1e-9);
        assert!((mcap.volume - PI * cap_h * cap_h * (sr - cap_h / 3.0)).abs() < 1e-9);
        let cz = mcap.centroid.expect("cap centroid")[2];
        assert!((cz - (z + (cap_h * (4.0 * sr - cap_h)) / (4.0 * (3.0 * sr - cap_h)))).abs() < 1e-9);
    }
}
