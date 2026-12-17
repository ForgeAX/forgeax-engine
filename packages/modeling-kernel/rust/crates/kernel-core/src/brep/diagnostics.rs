//! Exact NURBS surface conversion and diagnostic patch extraction for [`BrepShape`] faces,
//! matching `@forgeax/engine-modeling`'s `src/brep/diagnostics.ts` verbatim.

use std::collections::BTreeMap;

use crate::brep::curves::pcurve_point;
use crate::brep::structure::structure_error;
use crate::brep::types::{BrepShape, Curve, Face, Frame, PCurve, Surface};
use crate::brep::vec::{HALF_PI, P2, P3, PI, TWO_PI};
use crate::dmath::{cos, sin, tan};
use crate::nurbs::algebra::{surface_normalize, surface_split};
use crate::nurbs::basis::surface_domain as nurbs_domain;
use crate::nurbs::types::{NurbsSurface, SurfaceDirection};
use crate::ops::bevel_full::BevelError;

/// One converted face patch in normalized `[0, 1] x [0, 1]` NURBS form.
#[derive(Debug, Clone, PartialEq)]
pub struct ShapePatch {
    pub name: String,
    pub surface: NurbsSurface,
    /// Boundary loops of the regions trimmed away, in the normalized domain (`[0, 1] x [0, 1]`).
    pub trims: Vec<Vec<P2>>,
}

/// A face skipped during [`shape_surfaces`] conversion, with the reason.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SkippedFace {
    pub face: usize,
    pub reason: String,
}

/// Exact NURBS views of [`BrepShape`] faces, with the source face index for every emitted patch.
#[derive(Debug, Clone, PartialEq)]
pub struct ShapeSurfaces {
    pub surfaces: Vec<ShapePatch>,
    pub faces: Vec<usize>,
    pub skipped: Vec<SkippedFace>,
}

/// Options for [`shape_surfaces_with_options`].
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ShapeSurfacesOptions {
    /// Circular carrier spans are split into exact rational arcs no wider than this angle (`90` or `120`; default `90`).
    pub arc_degrees: Option<u16>,
}

#[derive(Debug, Clone, Copy)]
struct Bounds {
    u0: f64,
    u1: f64,
    v0: f64,
    v1: f64,
}

#[derive(Debug, Clone, Copy)]
struct Arc {
    a0: f64,
    a1: f64,
    points: [P2; 3],
    weights: [f64; 3],
}

fn invalid_arg(expected: impl Into<String>, detail_json: String) -> BevelError {
    BevelError {
        code: "model-invalid-argument",
        message: expected.into(),
        detail_json,
        hint: None,
    }
}

fn make_patch(
    degree_u: usize,
    degree_v: usize,
    nu: usize,
    nv: usize,
    points: Vec<P3>,
    weights: Option<Vec<f64>>,
) -> NurbsSurface {
    let knots_u = if degree_u == 1 {
        vec![0.0, 0.0, 1.0, 1.0]
    } else {
        vec![0.0, 0.0, 0.0, 1.0, 1.0, 1.0]
    };
    let knots_v = if degree_v == 1 {
        vec![0.0, 0.0, 1.0, 1.0]
    } else {
        vec![0.0, 0.0, 0.0, 1.0, 1.0, 1.0]
    };
    NurbsSurface {
        degree_u,
        degree_v,
        nu,
        nv,
        points,
        weights,
        knots_u,
        knots_v,
    }
}

fn make_arc(a0: f64, a1: f64) -> Arc {
    let half = (a1 - a0) / 2.0;
    let middle = (a0 + a1) / 2.0;
    let weight = cos(half);
    Arc {
        a0,
        a1,
        points: [
            [cos(a0), sin(a0)],
            [cos(middle) / weight, sin(middle) / weight],
            [cos(a1), sin(a1)],
        ],
        weights: [1.0, weight, 1.0],
    }
}

fn split_range(lo: f64, hi: f64, max_degrees: u16) -> Vec<Arc> {
    let raw = (((hi - lo) * 180.0) / (PI * (max_degrees as f64)) - 1e-12).ceil();
    let count = (raw as isize).max(1) as usize;
    (0..count)
        .map(|i| {
            let a0 = lo + ((hi - lo) * (i as f64)) / (count as f64);
            let a1 = lo + ((hi - lo) * ((i + 1) as f64)) / (count as f64);
            make_arc(a0, a1)
        })
        .collect()
}

fn arc_parameter(a: &Arc, angle: f64) -> f64 {
    let half = (a.a1 - a.a0) / 2.0;
    let q = tan((angle - a.a0) / 2.0);
    let denominator = sin(half) + q * (1.0 - cos(half));
    if denominator == 0.0 {
        0.0
    } else {
        q / denominator
    }
}

#[inline]
fn frame_point(frame: &Frame, x: f64, y: f64, z: f64) -> P3 {
    [
        frame.o[0] + frame.x[0] * x + frame.y[0] * y + frame.z[0] * z,
        frame.o[1] + frame.x[1] * x + frame.y[1] * y + frame.z[1] * z,
        frame.o[2] + frame.x[2] * x + frame.y[2] * y + frame.z[2] * z,
    ]
}

fn analytic_patch(
    carrier: &Surface,
    bounds: Bounds,
    u_arc: Option<&Arc>,
    v_arc: Option<&Arc>,
) -> NurbsSurface {
    match carrier {
        Surface::Plane { frame } => {
            let pt = |u: f64, v: f64| {
                frame_point(
                    frame,
                    bounds.u0 + (bounds.u1 - bounds.u0) * u,
                    bounds.v0 + (bounds.v1 - bounds.v0) * v,
                    0.0,
                )
            };
            let points = vec![pt(0.0, 0.0), pt(0.0, 1.0), pt(1.0, 0.0), pt(1.0, 1.0)];
            make_patch(1, 1, 2, 2, points, None)
        }
        Surface::Cylinder { frame, radius } => {
            let ua = u_arc.expect("cylinder u arc");
            let mut points = Vec::with_capacity(6);
            let mut weights = Vec::with_capacity(6);
            for (i, &[cx, cy]) in ua.points.iter().enumerate() {
                let w = ua.weights[i];
                for v in [bounds.v0, bounds.v1] {
                    points.push(frame_point(frame, *radius * cx, *radius * cy, v));
                    weights.push(w);
                }
            }
            make_patch(2, 1, 3, 2, points, Some(weights))
        }
        Surface::Cone {
            frame,
            radius,
            half_angle,
        } => {
            let ua = u_arc.expect("cone u arc");
            let sa = sin(*half_angle);
            let ca = cos(*half_angle);
            let mut points = Vec::with_capacity(6);
            let mut weights = Vec::with_capacity(6);
            for (i, &[cx, cy]) in ua.points.iter().enumerate() {
                let w = ua.weights[i];
                for v in [bounds.v0, bounds.v1] {
                    let r = *radius + v * sa;
                    points.push(frame_point(frame, r * cx, r * cy, v * ca));
                    weights.push(w);
                }
            }
            make_patch(2, 1, 3, 2, points, Some(weights))
        }
        Surface::Sphere { frame, radius } => {
            let ua = u_arc.expect("sphere u arc");
            let va = v_arc.expect("sphere v arc");
            let mut points = Vec::with_capacity(9);
            let mut weights = Vec::with_capacity(9);
            for (ui, &[ux, uy]) in ua.points.iter().enumerate() {
                let wu = ua.weights[ui];
                for (vi, &[vc, vs]) in va.points.iter().enumerate() {
                    let wv = va.weights[vi];
                    points.push(frame_point(
                        frame,
                        *radius * ux * vc,
                        *radius * uy * vc,
                        *radius * vs,
                    ));
                    weights.push(wu * wv);
                }
            }
            make_patch(2, 2, 3, 3, points, Some(weights))
        }
        Surface::Torus {
            frame,
            major,
            minor,
        } => {
            let ua = u_arc.expect("torus u arc");
            let va = v_arc.expect("torus v arc");
            let mut points = Vec::with_capacity(9);
            let mut weights = Vec::with_capacity(9);
            for (ui, &[ux, uy]) in ua.points.iter().enumerate() {
                let wu = ua.weights[ui];
                for (vi, &[vc, vs]) in va.points.iter().enumerate() {
                    let wv = va.weights[vi];
                    let r = *major + *minor * vc;
                    points.push(frame_point(frame, ux * r, uy * r, *minor * vs));
                    weights.push(wu * wv);
                }
            }
            make_patch(2, 2, 3, 3, points, Some(weights))
        }
        Surface::Nurbs(_) => unreachable!("NURBS carriers handled by normalize_nurbs"),
    }
}

#[inline]
fn include(state: &mut Bounds, p: P2) {
    state.u0 = state.u0.min(p[0]);
    state.u1 = state.u1.max(p[0]);
    state.v0 = state.v0.min(p[1]);
    state.v1 = state.v1.max(p[1]);
}

fn pcurve_bounds(pcurve: &PCurve, t0: f64, t1: f64) -> Vec<P2> {
    match pcurve {
        PCurve::Line { .. } => vec![pcurve_point(pcurve, t0), pcurve_point(pcurve, t1)],
        PCurve::Nurbs(nc) => nc.points.iter().map(|p| [p[0], p[1]]).collect(),
        PCurve::Circle { phase, dir, .. } => {
            let df = *dir as f64;
            let a = *phase + df * t0;
            let b = *phase + df * t1;
            let lo = a.min(b);
            let hi = a.max(b);
            let tmin = t0.min(t1);
            let tmax = t0.max(t1);
            let mut points = vec![pcurve_point(pcurve, t0), pcurve_point(pcurve, t1)];
            for base in [0.0, HALF_PI, PI, 1.5 * PI] {
                let first = ((lo - base) / TWO_PI).ceil() as i64;
                let last = ((hi - base) / TWO_PI).floor() as i64;
                for k in first..=last {
                    let t = (base + (k as f64) * TWO_PI - *phase) / df;
                    if t >= tmin && t <= tmax {
                        points.push(pcurve_point(pcurve, t));
                    }
                }
            }
            points
        }
    }
}

fn face_bounds(shape: &BrepShape, face: &Face, carrier: &Surface) -> Option<Bounds> {
    let mut bounds = Bounds {
        u0: f64::INFINITY,
        u1: f64::NEG_INFINITY,
        v0: f64::INFINITY,
        v1: f64::NEG_INFINITY,
    };
    let periodic_u = matches!(
        carrier,
        Surface::Cylinder { .. }
            | Surface::Cone { .. }
            | Surface::Sphere { .. }
            | Surface::Torus { .. }
    );
    let periodic_v = matches!(carrier, Surface::Torus { .. });
    for &loop_id in &face.loops {
        let lp = shape.loops.get(loop_id)?;
        for &coedge_id in &lp.coedges {
            let coedge = shape.coedges.get(coedge_id)?;
            let edge = shape.edges.get(coedge.edge)?;
            let t0 = if coedge.reversed { edge.t1 } else { edge.t0 };
            let t1 = if coedge.reversed { edge.t0 } else { edge.t1 };
            for p in pcurve_bounds(&coedge.pcurve, t0, t1) {
                include(&mut bounds, p);
            }
            if let PCurve::Line { d, .. } = &coedge.pcurve {
                if edge.curve >= 0 {
                    let is_circle = matches!(
                        shape.curves.get(edge.curve as usize),
                        Some(Curve::Circle { .. })
                    );
                    if periodic_u
                        && is_circle
                        && (edge.t1 - edge.t0 - TWO_PI).abs() < 1e-12
                        && d[0] != 0.0
                    {
                        let u0 = pcurve_point(&coedge.pcurve, t0)[0];
                        bounds.u0 = bounds.u0.min(u0);
                        bounds.u1 = bounds.u1.max(u0 + TWO_PI);
                    }
                    if periodic_v
                        && is_circle
                        && (edge.t1 - edge.t0 - TWO_PI).abs() < 1e-12
                        && d[1] != 0.0
                    {
                        let v0 = pcurve_point(&coedge.pcurve, t0)[1];
                        bounds.v0 = bounds.v0.min(v0);
                        bounds.v1 = bounds.v1.max(v0 + TWO_PI);
                    }
                }
            }
        }
    }
    if (bounds.u0 + bounds.u1 + bounds.v0 + bounds.v1).is_finite() {
        Some(bounds)
    } else {
        None
    }
}

fn canonical_periodic_bounds(
    bounds: Bounds,
    carrier: &Surface,
    shape: &BrepShape,
    face: &Face,
) -> Bounds {
    let full_turn = |axis: usize, lo: f64, hi: f64| -> bool {
        if hi - lo >= TWO_PI - 1e-9 {
            return true;
        }
        face.loops.iter().any(|&loop_id| {
            let Some(lp) = shape.loops.get(loop_id) else {
                return false;
            };
            lp.coedges.iter().any(|&coedge_id| {
                let Some(coedge) = shape.coedges.get(coedge_id) else {
                    return false;
                };
                let Some(edge) = shape.edges.get(coedge.edge) else {
                    return false;
                };
                if edge.curve < 0 {
                    return false;
                }
                let is_circle = matches!(
                    shape.curves.get(edge.curve as usize),
                    Some(Curve::Circle { .. })
                );
                let PCurve::Line { d, .. } = &coedge.pcurve else {
                    return false;
                };
                is_circle && (edge.t1 - edge.t0 - TWO_PI).abs() < 1e-12 && d[axis] != 0.0
            })
        })
    };
    let u_full = full_turn(0, bounds.u0, bounds.u1);
    let v_full = matches!(carrier, Surface::Torus { .. }) && full_turn(1, bounds.v0, bounds.v1);
    let u0 = bounds.u0;
    let u1 = if u_full { u0 + TWO_PI } else { bounds.u1 };
    let v0 = bounds.v0;
    let v1 = if v_full { v0 + TWO_PI } else { bounds.v1 };
    Bounds { u0, u1, v0, v1 }
}

fn loop_polygon(shape: &BrepShape, loop_id: usize) -> Vec<P2> {
    let Some(lp) = shape.loops.get(loop_id) else {
        return Vec::new();
    };
    let mut points: Vec<P2> = Vec::new();
    for &coedge_id in &lp.coedges {
        let Some(coedge) = shape.coedges.get(coedge_id) else {
            continue;
        };
        let Some(edge) = shape.edges.get(coedge.edge) else {
            continue;
        };
        let t0 = if coedge.reversed { edge.t1 } else { edge.t0 };
        let t1 = if coedge.reversed { edge.t0 } else { edge.t1 };
        let steps: usize = if matches!(coedge.pcurve, PCurve::Line { .. }) {
            1
        } else {
            64
        };
        for k in 0..steps {
            let p = pcurve_point(
                &coedge.pcurve,
                t0 + ((t1 - t0) * (k as f64)) / (steps as f64),
            );
            if points
                .last()
                .is_none_or(|last| p[0] != last[0] || p[1] != last[1])
            {
                points.push(p);
            }
        }
    }
    points
}

fn clip_polygon(points: &[P2], bounds: Bounds) -> Vec<P2> {
    let mut polygon = points.to_vec();
    let clip = |poly: &mut Vec<P2>, axis: usize, limit: f64, greater: bool| {
        let input = std::mem::take(poly);
        if input.is_empty() {
            return;
        }
        let inside = |p: P2| if greater { p[axis] >= limit } else { p[axis] <= limit };
        let n = input.len();
        for i in 0..n {
            let a = input[i];
            let b = input[(i + 1) % n];
            let ia = inside(a);
            let ib = inside(b);
            if ia {
                poly.push(a);
            }
            if ia == ib {
                continue;
            }
            let t = (limit - a[axis]) / (b[axis] - a[axis]);
            if axis == 0 {
                poly.push([limit, a[1] + (b[1] - a[1]) * t]);
            } else {
                poly.push([a[0] + (b[0] - a[0]) * t, limit]);
            }
        }
    };
    clip(&mut polygon, 0, bounds.u0, true);
    clip(&mut polygon, 0, bounds.u1, false);
    clip(&mut polygon, 1, bounds.v0, true);
    clip(&mut polygon, 1, bounds.v1, false);
    polygon
}

fn normalize_nurbs(source: &NurbsSurface, bounds: Bounds) -> Result<NurbsSurface, BevelError> {
    let mut current = source.clone();
    for (dir, lo, hi) in [
        (SurfaceDirection::U, bounds.u0, bounds.u1),
        (SurfaceDirection::V, bounds.v0, bounds.v1),
    ] {
        let ((u0, u1), (v0, v1)) = nurbs_domain(&current);
        let (start, mut end) = match dir {
            SurfaceDirection::U => (u0, u1),
            SurfaceDirection::V => (v0, v1),
        };
        if lo > start {
            let (_, after) = surface_split(&current, dir, lo)?;
            current = after;
            let ((_, u1), (_, v1)) = nurbs_domain(&current);
            end = match dir {
                SurfaceDirection::U => u1,
                SurfaceDirection::V => v1,
            };
        }
        if hi < end {
            let (before, _) = surface_split(&current, dir, hi)?;
            current = before;
        }
        current = surface_normalize(&current, dir);
    }
    Ok(current)
}

fn normalized_trims(
    shape: &BrepShape,
    face: &Face,
    bounds: Bounds,
    u_arc: Option<&Arc>,
    v_arc: Option<&Arc>,
    source_bounds: Option<Bounds>,
) -> Vec<Vec<P2>> {
    let mut out: Vec<Vec<P2>> = Vec::new();
    for &loop_id in &face.loops {
        if shape.loops.get(loop_id).is_none_or(|lp| lp.outer) {
            continue;
        }
        let source = source_bounds.unwrap_or(bounds);
        let clipped = clip_polygon(&loop_polygon(shape, loop_id), source);
        if clipped.len() < 3 {
            continue;
        }
        let selected: Vec<P2> = if u_arc.is_none() && v_arc.is_none() {
            clip_polygon(&clipped, bounds)
        } else {
            clipped
                .into_iter()
                .filter(|&[u, v]| {
                    u >= bounds.u0 && u <= bounds.u1 && v >= bounds.v0 && v <= bounds.v1
                })
                .collect()
        };
        if selected.len() < 3 {
            continue;
        }
        let normalized: Vec<P2> = selected
            .into_iter()
            .map(|[u, v]| {
                [
                    match u_arc {
                        None => (u - bounds.u0) / (bounds.u1 - bounds.u0),
                        Some(ua) => arc_parameter(ua, u),
                    },
                    match v_arc {
                        None => (v - bounds.v0) / (bounds.v1 - bounds.v0),
                        Some(va) => arc_parameter(va, v),
                    },
                ]
            })
            .collect();
        if normalized
            .iter()
            .all(|p| p[0].is_finite() && p[1].is_finite())
        {
            out.push(normalized);
        }
    }
    out
}

fn face_label(face: &Face, face_index: usize) -> String {
    if !face.label.is_empty() {
        face.label.clone()
    } else {
        format!("face-{face_index}")
    }
}

/// Convert analytic carriers and rectangular NURBS domains exactly into normalized NURBS patches
/// using the default `arc_degrees = 90`.
pub fn shape_surfaces(shape: &BrepShape) -> Result<ShapeSurfaces, BevelError> {
    shape_surfaces_with_options(shape, ShapeSurfacesOptions::default())
}

/// Convert analytic carriers and rectangular NURBS domains exactly into normalized NURBS patches.
///
/// Full periodic turns are split into exact rational arcs of at most `arc_degrees` (`90` or `120`).
/// Curved inner trims are sampled polylines; NURBS carrier trims and non-rectangular outer
/// boundaries are not masked because `trims` only represents removed regions.
pub fn shape_surfaces_with_options(
    shape: &BrepShape,
    options: ShapeSurfacesOptions,
) -> Result<ShapeSurfaces, BevelError> {
    let arc_degrees = options.arc_degrees.unwrap_or(90);
    if arc_degrees != 90 && arc_degrees != 120 {
        return Err(invalid_arg(
            "arcDegrees is 90 or 120",
            format!("{{\"arcDegrees\":{arc_degrees}}}"),
        ));
    }
    if let Some(broken) = structure_error(shape) {
        return Err(broken);
    }

    let mut surfaces: Vec<ShapePatch> = Vec::new();
    let mut faces: Vec<usize> = Vec::new();
    let mut skipped: Vec<SkippedFace> = Vec::new();

    let mut counts: BTreeMap<String, usize> = BTreeMap::new();
    for (i, face) in shape.faces.iter().enumerate() {
        let base = face_label(face, i);
        *counts.entry(base).or_insert(0) += 1;
    }

    for (face_index, face) in shape.faces.iter().enumerate() {
        let carrier = &shape.surfaces[face.surface];
        let base = face_label(face, face_index);
        let name = if counts.get(&base).copied().unwrap_or(0) > 1 {
            format!("{base}-face-{face_index}")
        } else {
            base
        };
        let raw_bounds = match carrier {
            Surface::Nurbs(ns) => {
                let ((u0, u1), (v0, v1)) = nurbs_domain(ns);
                Some(Bounds { u0, u1, v0, v1 })
            }
            _ => face_bounds(shape, face, carrier),
        };
        let bounds = match raw_bounds {
            None => None,
            Some(rb) => {
                if matches!(carrier, Surface::Plane { .. } | Surface::Nurbs(_)) {
                    Some(rb)
                } else {
                    Some(canonical_periodic_bounds(rb, carrier, shape, face))
                }
            }
        };
        let Some(bounds) = bounds.filter(|b| b.u1 > b.u0 && b.v1 > b.v0) else {
            skipped.push(SkippedFace {
                face: face_index,
                reason: "trim loops do not enclose a finite parameter rectangle".to_string(),
            });
            continue;
        };

        let u_arcs: Vec<Option<Arc>> =
            if matches!(carrier, Surface::Plane { .. } | Surface::Nurbs(_)) {
                vec![None]
            } else {
                split_range(bounds.u0, bounds.u1, arc_degrees)
                    .into_iter()
                    .map(Some)
                    .collect()
            };
        let v_arcs: Vec<Option<Arc>> =
            if matches!(carrier, Surface::Sphere { .. } | Surface::Torus { .. }) {
                split_range(bounds.v0, bounds.v1, arc_degrees)
                    .into_iter()
                    .map(Some)
                    .collect()
            } else {
                vec![None]
            };
        let patch_count = u_arcs.len() * v_arcs.len();

        for (ui, u_arc) in u_arcs.iter().enumerate() {
            for (vi, v_arc) in v_arcs.iter().enumerate() {
                let patch_bounds = Bounds {
                    u0: u_arc.map_or(bounds.u0, |a| a.a0),
                    u1: u_arc.map_or(bounds.u1, |a| a.a1),
                    v0: v_arc.map_or(bounds.v0, |a| a.a0),
                    v1: v_arc.map_or(bounds.v1, |a| a.a1),
                };
                let patch_surface = match carrier {
                    Surface::Nurbs(ns) => match normalize_nurbs(ns, patch_bounds) {
                        Ok(s) => s,
                        Err(_) => {
                            skipped.push(SkippedFace {
                                face: face_index,
                                reason: "the carrier parameter rectangle cannot be restricted exactly"
                                    .to_string(),
                            });
                            continue;
                        }
                    },
                    _ => analytic_patch(carrier, patch_bounds, u_arc.as_ref(), v_arc.as_ref()),
                };
                let trims = if matches!(carrier, Surface::Nurbs(_)) {
                    Vec::new()
                } else {
                    normalized_trims(
                        shape,
                        face,
                        patch_bounds,
                        u_arc.as_ref(),
                        v_arc.as_ref(),
                        Some(bounds),
                    )
                };
                let patch_name = if patch_count == 1 {
                    name.clone()
                } else {
                    format!("{name}.u{ui}-v{vi}")
                };
                surfaces.push(ShapePatch {
                    name: patch_name,
                    surface: patch_surface,
                    trims,
                });
                faces.push(face_index);
            }
        }
    }

    Ok(ShapeSurfaces {
        surfaces,
        faces,
        skipped,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::build::{
        build_box, build_cone, build_cylinder, build_extrude, build_sphere, build_torus,
        BoxOptions, ConeOptions, CylinderOptions, ExtrudeOptions, SphereOptions, TorusOptions,
    };
    use crate::brep::surfaces::{surface_inverse, surface_point};
    use crate::brep::types::{Coedge, Edge, Loop, Shell, Vertex};
    use crate::brep::vec::dist3;
    use crate::nurbs::eval::{surface_curvature, surface_point as nurbs_point};
    use crate::nurbs::types::NurbsCurve;

    fn exact_eval_error(shape: &BrepShape, options: ShapeSurfacesOptions) -> f64 {
        let converted = shape_surfaces_with_options(shape, options).unwrap();
        assert!(converted.skipped.is_empty(), "skipped: {:?}", converted.skipped);
        let mut worst = 0.0_f64;
        for (idx, patch) in converted.surfaces.iter().enumerate() {
            let face_idx = converted.faces[idx];
            let carrier = &shape.surfaces[shape.faces[face_idx].surface];
            let ((u0, u1), (v0, v1)) = nurbs_domain(&patch.surface);
            assert!((u0 - 0.0).abs() < 1e-14 && (u1 - 1.0).abs() < 1e-14);
            assert!((v0 - 0.0).abs() < 1e-14 && (v1 - 1.0).abs() < 1e-14);
            for fu in [0.07, 0.23, 0.51, 0.79, 0.93] {
                for fv in [0.11, 0.37, 0.63, 0.89] {
                    let u = u0 + (u1 - u0) * fu;
                    let v = v0 + (v1 - v0) * fv;
                    let actual = nurbs_point(&patch.surface, u, v);
                    let inv = surface_inverse(carrier, actual);
                    let on_carrier = surface_point(carrier, inv.u, inv.v);
                    worst = worst.max(dist3(actual, on_carrier)).max(inv.dist);
                }
            }
        }
        worst
    }

    #[test]
    fn box_maps_to_six_exact_bilinear_patches_with_labels() {
        let shape = build_box(&BoxOptions {
            size: [2.0, 3.0, 4.0],
            label: Some("case".into()),
            ..Default::default()
        })
        .unwrap();
        let out = shape_surfaces(&shape).unwrap();
        assert!(out.skipped.is_empty());
        assert_eq!(out.surfaces.len(), 6);
        assert_eq!(out.faces, vec![0, 1, 2, 3, 4, 5]);
        assert_eq!(
            out.surfaces.iter().map(|s| s.name.as_str()).collect::<Vec<_>>(),
            shape.faces.iter().map(|f| f.label.as_str()).collect::<Vec<_>>()
        );
        assert!(out
            .surfaces
            .iter()
            .all(|s| s.surface.degree_u == 1 && s.surface.degree_v == 1 && s.surface.weights.is_none()));
        assert!(exact_eval_error(&shape, ShapeSurfacesOptions::default()) < 1e-12);
    }

    #[test]
    fn cylinder_and_cone_produce_exact_rational_patches_and_curvature() {
        let cyl = build_cylinder(&CylinderOptions {
            radius: 2.0,
            height: 4.0,
            ..Default::default()
        })
        .unwrap();
        let cone = build_cone(&ConeOptions {
            radius: 1.5,
            height: 3.0,
            ..Default::default()
        })
        .unwrap();

        for shape in [&cyl, &cone] {
            let converted = shape_surfaces(shape).unwrap();
            assert!(converted.skipped.is_empty());
            assert!(converted.surfaces.iter().any(|s| s.surface.weights.is_some()));
            assert!(exact_eval_error(shape, ShapeSurfacesOptions::default()) < 1e-12);
        }

        // Cylinder side curvature: gaussian == 0, |mean| == 1 / (2 * r) == 0.25
        let converted = shape_surfaces(&cyl).unwrap();
        let side_face = cyl
            .faces
            .iter()
            .position(|f| matches!(cyl.surfaces[f.surface], Surface::Cylinder { .. }))
            .unwrap();
        let side_patch_idx = converted.faces.iter().position(|&f| f == side_face).unwrap();
        let curv = surface_curvature(&converted.surfaces[side_patch_idx].surface, 0.5, 0.5).unwrap();
        assert!(curv.gaussian.abs() < 1e-12);
        assert!((curv.mean.abs() - 0.25).abs() < 1e-12);
    }

    #[test]
    fn sphere_and_torus_split_into_exact_rational_degree_2x2_patches() {
        let sp = build_sphere(&SphereOptions {
            radius: 1.5,
            ..Default::default()
        })
        .unwrap();
        let tor = build_torus(&TorusOptions {
            major: 3.0,
            minor: 0.75,
            ..Default::default()
        })
        .unwrap();

        for (shape, expected_90, expected_120) in [(&sp, 8usize, 6usize), (&tor, 16usize, 9usize)] {
            let out90 = shape_surfaces(shape).unwrap();
            assert!(out90.skipped.is_empty());
            assert_eq!(out90.surfaces.len(), expected_90);
            assert!(out90
                .surfaces
                .iter()
                .all(|s| s.surface.degree_u == 2 && s.surface.degree_v == 2 && s.surface.weights.is_some()));
            assert!(exact_eval_error(shape, ShapeSurfacesOptions { arc_degrees: Some(90) }) < 1e-12);

            let out120 = shape_surfaces_with_options(
                shape,
                ShapeSurfacesOptions {
                    arc_degrees: Some(120),
                },
            )
            .unwrap();
            assert!(out120.skipped.is_empty());
            assert_eq!(out120.surfaces.len(), expected_120);
            assert!(
                exact_eval_error(shape, ShapeSurfacesOptions { arc_degrees: Some(120) }) < 1e-12
            );
        }
    }

    #[test]
    fn extrude_with_hole_emits_normalized_trim_loops() {
        let plate = build_extrude(&ExtrudeOptions {
            profile: vec![[0.0, 0.0], [4.0, 0.0], [4.0, 4.0], [0.0, 4.0]],
            holes: vec![vec![[1.0, 1.0], [3.0, 1.0], [3.0, 3.0], [1.0, 3.0]]],
            depth: 1.0,
            ..Default::default()
        })
        .unwrap();
        let out = shape_surfaces(&plate).unwrap();
        assert!(out.skipped.is_empty());
        // Bottom (face 0) and top (face 1) each carry 1 hole trim normalized into [0.25, 0.75]^2.
        assert_eq!(out.surfaces[0].trims.len(), 1);
        assert_eq!(out.surfaces[1].trims.len(), 1);
        for trim in [&out.surfaces[0].trims[0], &out.surfaces[1].trims[0]] {
            assert_eq!(trim.len(), 4);
            for &[u, v] in trim {
                assert!((0.0..=1.0).contains(&u), "u out of [0,1]: {u}");
                assert!((0.0..=1.0).contains(&v), "v out of [0,1]: {v}");
            }
        }
    }

    #[test]
    fn nurbs_face_normalizes_non_unit_knot_domain_exactly() {
        // Bilinear NURBS surface defined on [2, 6] x [-1, 3]
        let ns = NurbsSurface {
            degree_u: 1,
            degree_v: 1,
            nu: 2,
            nv: 2,
            points: vec![
                [0.0, 0.0, 0.0],
                [0.0, 4.0, 0.0],
                [4.0, 0.0, 0.0],
                [4.0, 4.0, 2.0],
            ],
            weights: None,
            knots_u: vec![2.0, 2.0, 6.0, 6.0],
            knots_v: vec![-1.0, -1.0, 3.0, 3.0],
        };
        let p00 = [0.0, 0.0, 0.0];
        let p10 = [4.0, 0.0, 0.0];
        let p11 = [4.0, 4.0, 2.0];
        let p01 = [0.0, 4.0, 0.0];
        let shape = BrepShape {
            tol: 1e-6,
            max_tol: 1e-4,
            vertices: vec![
                Vertex { p: p00, tol: 1e-6 },
                Vertex { p: p10, tol: 1e-6 },
                Vertex { p: p11, tol: 1e-6 },
                Vertex { p: p01, tol: 1e-6 },
            ],
            curves: vec![
                Curve::Line { o: p00, d: [1.0, 0.0, 0.0] },
                Curve::Nurbs(NurbsCurve {
                    degree: 1,
                    points: vec![p10, p11],
                    weights: None,
                    knots: vec![0.0, 0.0, 1.0, 1.0],
                }),
                Curve::Nurbs(NurbsCurve {
                    degree: 1,
                    points: vec![p11, p01],
                    weights: None,
                    knots: vec![0.0, 0.0, 1.0, 1.0],
                }),
                Curve::Line { o: p01, d: [0.0, -1.0, 0.0] },
            ],
            surfaces: vec![Surface::Nurbs(ns.clone())],
            edges: vec![
                Edge { curve: 0, t0: 0.0, t1: 4.0, v0: 0, v1: 1, tol: 1e-6 },
                Edge { curve: 1, t0: 0.0, t1: 1.0, v0: 1, v1: 2, tol: 1e-6 },
                Edge { curve: 2, t0: 0.0, t1: 1.0, v0: 2, v1: 3, tol: 1e-6 },
                Edge { curve: 3, t0: 0.0, t1: 4.0, v0: 3, v1: 0, tol: 1e-6 },
            ],
            coedges: vec![
                Coedge { edge: 0, reversed: false, pcurve: PCurve::Line { o: [2.0, -1.0], d: [1.0, 0.0] } },
                Coedge { edge: 1, reversed: false, pcurve: PCurve::Line { o: [6.0, -1.0], d: [0.0, 4.0] } },
                Coedge { edge: 2, reversed: false, pcurve: PCurve::Line { o: [6.0, 3.0], d: [-4.0, 0.0] } },
                Coedge { edge: 3, reversed: false, pcurve: PCurve::Line { o: [2.0, 3.0], d: [0.0, -1.0] } },
            ],
            loops: vec![Loop { coedges: vec![0, 1, 2, 3], outer: true }],
            faces: vec![Face {
                surface: 0,
                loops: vec![0],
                reversed: false,
                label: "patch".into(),
                role: String::new(),
            }],
            shells: vec![Shell { faces: vec![0] }],
        };
        let out = shape_surfaces(&shape).unwrap();
        assert!(out.skipped.is_empty());
        assert_eq!(out.surfaces.len(), 1);
        assert_eq!(out.surfaces[0].name, "patch");
        assert_eq!(nurbs_domain(&out.surfaces[0].surface), ((0.0, 1.0), (0.0, 1.0)));
        for fu in [0.1, 0.5, 0.9] {
            for fv in [0.2, 0.6, 0.8] {
                let p_norm = nurbs_point(&out.surfaces[0].surface, fu, fv);
                let p_orig = nurbs_point(&ns, 2.0 + 4.0 * fu, -1.0 + 4.0 * fv);
                assert!(dist3(p_norm, p_orig) < 1e-12);
            }
        }
    }

    #[test]
    fn rejects_invalid_arc_degrees_and_broken_shapes() {
        let shape = build_box(&BoxOptions {
            size: [1.0, 1.0, 1.0],
            ..Default::default()
        })
        .unwrap();
        let err = shape_surfaces_with_options(
            &shape,
            ShapeSurfacesOptions {
                arc_degrees: Some(60),
            },
        )
        .unwrap_err();
        assert_eq!(err.code, "model-invalid-argument");
        assert!(err.detail_json.contains("\"arcDegrees\":60"));

        let mut broken = shape;
        broken.shells.clear();
        let err = shape_surfaces(&broken).unwrap_err();
        assert_eq!(err.code, "model-invalid-argument");
        assert!(err.detail_json.contains("\"brep\":\"brep-bad-argument\""));
    }
}
