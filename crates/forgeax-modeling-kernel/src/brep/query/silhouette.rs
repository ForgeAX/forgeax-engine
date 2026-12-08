//! Exact smooth contour and crease-edge silhouette extraction,
//! matching `@forgeax/engine-modeling`'s `src/brep/query/silhouette.ts`.

use crate::brep::curves::curve_point;
use crate::brep::query::contour::{contour_face, FaceCurve};
use crate::brep::query::stitch::{stitch, JoinedCurve};
use crate::brep::query::trim_index::trim_index_of;
use crate::brep::surfaces::{surface_inverse, surface_normal, surface_point};
use crate::brep::types::{brep_fail, BrepDetailCode, BrepShape, Surface};
use crate::brep::vec::{dot3, len3, scale3, sub3, P3};
use crate::ops::bevel_full::BevelError;

/// An orthographic view along `direction` (from the viewer into the scene) or a perspective eye.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Camera {
    Orthographic { direction: P3 },
    Perspective { eye: P3 },
}

/// Options for [`silhouette`].
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct SilhouetteOptions {
    pub resolution: Option<usize>,
    /// Samples per edge when classifying and emitting edge silhouettes (default `24`).
    pub edge_samples: Option<usize>,
}

/// Smooth surface silhouette contours and sharp/boundary silhouette edges.
#[derive(Debug, Clone, PartialEq)]
pub struct Silhouette {
    /// Smooth contours (the surface turns edge-on) joined across faces.
    pub contours: Vec<JoinedCurve>,
    /// Edges whose two faces face opposite ways, and open boundary edges; polylines on the edge.
    pub edges: Vec<Vec<P3>>,
    /// Largest `|n . view|` at a contour vertex (near rounding: vertices are bisected onto the contour).
    pub residual: f64,
}

fn outward(shape: &BrepShape, f: usize, p: P3) -> P3 {
    let face = &shape.faces[f];
    let surface = &shape.surfaces[face.surface];
    let q = surface_inverse(surface, p);
    let n = surface_normal(surface, q.u, q.v);
    if face.reversed {
        scale3(n, -1.0)
    } else {
        n
    }
}

/// Direction from the viewer to `p`.
#[inline]
fn view_of(camera: Camera, p: P3) -> P3 {
    match camera {
        Camera::Orthographic { direction } => direction,
        Camera::Perspective { eye } => sub3(p, eye),
    }
}

/// Extract smooth silhouette contours and sharp/open silhouette edges for `shape` from `camera`.
pub fn silhouette(
    shape: &BrepShape,
    camera: Camera,
    options: SilhouetteOptions,
) -> Result<Silhouette, BevelError> {
    let vec = match camera {
        Camera::Orthographic { direction } => direction,
        Camera::Perspective { eye } => eye,
    };
    if !vec.iter().all(|v| v.is_finite())
        || (matches!(camera, Camera::Orthographic { .. }) && !(len3(vec) > 1e-12))
    {
        return brep_fail(
            BrepDetailCode::BadArgument,
            "a finite camera with a non-zero direction",
            Some("\"reason\":\"silhouette-camera\""),
        );
    }
    let res = options.resolution.unwrap_or(64);
    let samples = options.edge_samples.unwrap_or(24);
    let mut curves: Vec<FaceCurve> = Vec::new();
    let mut residual = 0.0_f64;

    for f in 0..shape.faces.len() {
        let face = &shape.faces[f];
        let surface = &shape.surfaces[face.surface];
        if matches!(surface, Surface::Plane { .. }) {
            continue;
        }
        let trim = trim_index_of(shape, f)?;
        let facing = |u: f64, v: f64| -> f64 {
            let p = surface_point(surface, u, v);
            let w = view_of(camera, p);
            let n = surface_normal(surface, u, v);
            let lw = len3(w);
            dot3(n, w) / if lw != 0.0 && !lw.is_nan() { lw } else { 1.0 }
        };
        let c = contour_face(f, surface, &trim, facing, res, 0.0);
        curves.extend(c.curves);
        if c.residual > residual {
            residual = c.residual;
        }
    }

    let mut users: Vec<Vec<usize>> = vec![Vec::new(); shape.edges.len()];
    let mut uses = vec![0u8; shape.edges.len()];
    for (f, face) in shape.faces.iter().enumerate() {
        for &l in &face.loops {
            for &c in &shape.loops[l].coedges {
                let e = shape.coedges[c].edge;
                uses[e] = uses[e].saturating_add(1);
                if !users[e].contains(&f) {
                    users[e].push(f);
                }
            }
        }
    }

    let mut edges: Vec<Vec<P3>> = Vec::new();
    for (e, edge) in shape.edges.iter().enumerate() {
        if edge.curve < 0 {
            continue;
        }
        let curve = &shape.curves[edge.curve as usize];
        let faces = &users[e];
        let mid = curve_point(curve, (edge.t0 + edge.t1) * 0.5);
        let side = |f: usize| -> f64 { dot3(outward(shape, f, mid), view_of(camera, mid)) };
        let open = uses[e] == 1;
        let turns = faces.len() == 2 && side(faces[0]) * side(faces[1]) < 0.0;
        if !open && !turns {
            continue;
        }
        let mut poly = Vec::with_capacity(samples + 1);
        for i in 0..=samples {
            let t = edge.t0 + ((edge.t1 - edge.t0) * (i as f64)) / (samples as f64);
            poly.push(curve_point(curve, t));
        }
        edges.push(poly);
    }

    Ok(Silhouette {
        contours: stitch(&curves, shape.tol.max(1e-6)),
        edges,
        residual,
    })
}
