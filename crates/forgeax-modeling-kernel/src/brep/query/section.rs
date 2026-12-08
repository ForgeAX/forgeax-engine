//! Plane section extraction on exact B-Rep shapes,
//! matching `@forgeax/engine-modeling`'s `src/brep/query/section.ts`.

use crate::brep::query::contour::{contour_face, FaceCurve};
use crate::brep::query::stitch::{stitch, JoinedCurve};
use crate::brep::query::trim_index::trim_index_of;
use crate::brep::surfaces::surface_point;
use crate::brep::types::{brep_fail, BrepDetailCode, BrepShape};
use crate::brep::vec::{len3, scale3, P3};
use crate::ops::bevel_full::BevelError;

/// Cutting plane defined by an origin point and normal direction.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Plane {
    pub origin: P3,
    pub normal: P3,
}

/// Options for [`section_by_plane`].
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct SectionOptions {
    /// Grid cells per side of each face's parameter box (default `64`).
    pub resolution: Option<usize>,
    /// Largest vertex distance from the plane accepted for a coplanar face (default `shape.tol`).
    pub flat_tol: Option<f64>,
}

/// Result of cutting a [`BrepShape`] with a [`Plane`].
#[derive(Debug, Clone, PartialEq)]
pub struct PlaneSection {
    pub plane: Plane,
    /// The cut, with face curves joined across shared edges.
    pub curves: Vec<JoinedCurve>,
    /// Faces that lie in the plane; they are reported, not turned into curves.
    pub coplanar_faces: Vec<usize>,
    /// Largest distance of a curve vertex from the plane (the vertices are bisected onto it).
    pub residual: f64,
    /// Largest distance from the plane of a chord midpoint: sag of the polylines between vertices.
    pub chord_residual: f64,
}

/// Validate and normalize `plane`'s normal vector.
pub fn unit_plane(plane: Plane) -> Result<Plane, BevelError> {
    let n = len3(plane.normal);
    if !(n > 1e-12)
        || !plane.origin.iter().all(|v| v.is_finite())
        || !plane.normal.iter().all(|v| v.is_finite())
    {
        return brep_fail(
            BrepDetailCode::BadArgument,
            "a plane with a finite origin and a non-zero normal",
            Some("\"reason\":\"section-plane\""),
        );
    }
    Ok(Plane {
        origin: plane.origin,
        normal: scale3(plane.normal, 1.0 / n),
    })
}

fn extent_of(shape: &BrepShape) -> f64 {
    let mut m = 0.0_f64;
    for v in &shape.vertices {
        m = m.max(v.p[0].abs()).max(v.p[1].abs()).max(v.p[2].abs());
    }
    m.max(1e-300)
}

/// Traces the intersection of the plane with every face of the shape as polylines on the real surface.
pub fn section_by_plane(
    shape: &BrepShape,
    plane: Plane,
    options: SectionOptions,
) -> Result<PlaneSection, BevelError> {
    let pl = unit_plane(plane)?;
    let res = options.resolution.unwrap_or(64);
    if !(2..=1024).contains(&res) {
        return brep_fail(
            BrepDetailCode::BadArgument,
            "an integer resolution in [2, 1024]",
            Some("\"reason\":\"section-resolution\""),
        );
    }
    let flat_tol = options.flat_tol.unwrap_or(shape.tol);
    let origin = pl.origin;
    let normal = pl.normal;
    let mut curves: Vec<FaceCurve> = Vec::new();
    let mut coplanar: Vec<usize> = Vec::new();
    let mut residual = 0.0_f64;
    let mut chord_residual = 0.0_f64;
    for f in 0..shape.faces.len() {
        let surface = &shape.surfaces[shape.faces[f].surface];
        let trim = trim_index_of(shape, f)?;
        let height = |u: f64, v: f64| -> f64 {
            let p = surface_point(surface, u, v);
            (p[0] - origin[0]) * normal[0]
                + (p[1] - origin[1]) * normal[1]
                + (p[2] - origin[2]) * normal[2]
        };
        let c = contour_face(f, surface, &trim, height, res, flat_tol);
        if c.flat {
            coplanar.push(f);
            continue;
        }
        curves.extend(c.curves);
        if c.residual > residual {
            residual = c.residual;
        }
        if c.chord_residual > chord_residual {
            chord_residual = c.chord_residual;
        }
    }
    let eps = shape.tol.max(1e-6 * extent_of(shape));
    Ok(PlaneSection {
        plane: pl,
        curves: stitch(&curves, eps),
        coplanar_faces: coplanar,
        residual,
        chord_residual,
    })
}
