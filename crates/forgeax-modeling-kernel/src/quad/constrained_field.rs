//! B-Rep feature-constrained 4-RoSy cross field driver, matching `@forgeax/engine-modeling`'s
//! `src/quad/constrained-field.ts` verbatim.
//!
//! Tessellates the [`BrepShape`] once (sharing every edge's samples between faces), derives exact
//! feature constraints via [`derive_feature_constraints_with_options`], maps each `align-tangent`
//! and hard `trim-loop` constraint edge through those samples to `TriMesh` vertex pairs, and calls
//! [`cross_field`] with native `ZonePinOptions` in-process.

use std::collections::{BTreeMap, BTreeSet};

use crate::brep::continuity::ContinuityOptions;
use crate::brep::feature_constraints::{
    derive_feature_constraints_with_options, ConstraintKind, ConstraintOrigin, FeatureConstraint,
    FeatureConstraintSet,
};
use crate::brep::tessellate::{tessellate_sampled, TessellateOptions};
use crate::brep::types::BrepShape;
use crate::mesh::triangulate::triangulate_loop;
use crate::mesh::EditMesh;
use crate::ops::bevel_full::BevelError;
use crate::quad::cross_field::{
    cross_field, CrossFieldOptions, CrossFieldReport, ZonePinOptions,
};
use crate::quad::field::CrossField;
use crate::quad::trimesh::{fmt_f64_json, quad_err, TriMesh};

/// Options controlling [`constrained_face_field`].
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ConstrainedFieldOptions {
    pub tessellate: TessellateOptions,
    /// B-Rep faces to mesh (`None` = all). Mesh edges on the border of the selection are boundary features.
    pub faces: Option<Vec<usize>>,
    /// Half-width of the no-singularity zone, in median hard-loop segment lengths (default `2.0`).
    /// `0.0` turns the zone off.
    pub zone_width: Option<f64>,
    /// Largest disagreement, in degrees mod 90, between neighbouring zone pins (default `40.0`, at most `45.0`).
    pub max_pin_jump_degrees: Option<f64>,
}

/// Summary report returned inside [`ConstrainedField`].
#[derive(Debug, Clone, PartialEq)]
pub struct ConstrainedFieldReport {
    pub cross: CrossFieldReport,
    /// Mesh edges (vertex pairs) taken from `align-tangent` constraints.
    pub aligned_edges: usize,
    /// Segments of the loops that carry a hard constraint.
    pub hard_segments: usize,
    /// Zone half-width in mesh units: `zone_width` times the median hard-loop segment length.
    pub zone_distance: f64,
    pub zone_triangles: usize,
    /// Largest mod-90 disagreement between neighbouring pinned zone triangles, in degrees.
    pub max_pin_jump_degrees: f64,
    /// Nonzero-index vertices of the solved field, and how many touch a zone triangle (0 on success).
    pub singularities: usize,
    pub singularities_in_zone: usize,
}

/// Solved feature-constrained cross field over selected B-Rep faces.
#[derive(Debug, Clone, PartialEq)]
pub struct ConstrainedField {
    pub field: CrossField,
    /// B-Rep face id of each triangle of `field.mesh`.
    pub face_of: Vec<u32>,
    /// `1` for triangles of the no-singularity zone, per triangle of `field.mesh`.
    pub zone: Vec<u8>,
    /// Mesh-vertex pairs (ids of `field.mesh`) of the aligned feature edges.
    pub aligned: Vec<[u32; 2]>,
    /// Mesh-vertex pairs (ids of `field.mesh`) of the hard-loop segments.
    pub hard_loops: Vec<[u32; 2]>,
    pub constraints: FeatureConstraintSet,
    pub report: ConstrainedFieldReport,
}

struct Soup {
    mesh: TriMesh,
    face_of: Vec<u32>,
    vertex_of: BTreeMap<i32, u32>,
}

#[inline]
fn invalid_arg(message: &str, detail_json: String) -> BevelError {
    quad_err("model-invalid-argument", message, detail_json)
}

#[inline]
fn partial(detail_json: String) -> BevelError {
    quad_err(
        "model-partial",
        "a feature-constrained cross field",
        detail_json,
    )
}

/// Triangle soup of the selected B-Rep faces; vertex ids are compacted in first-seen order
/// (matching `IndexedFaceTriangles` in `src/face-triangles.ts`).
fn soup_of(
    mesh: &EditMesh,
    owner: &[usize],
    keep: Option<&BTreeSet<usize>>,
) -> Result<Soup, BevelError> {
    let mut vertex_of: BTreeMap<i32, u32> = BTreeMap::new();
    let mut positions: Vec<f64> = Vec::new();
    let mut triangles: Vec<u32> = Vec::new();
    let mut face_of: Vec<u32> = Vec::new();

    for f in mesh.faces() {
        let brep_face = owner[f as usize];
        if let Some(keep_set) = keep {
            if !keep_set.contains(&brep_face) {
                continue;
            }
        }
        let vertices = mesh.face_vertices(f);
        let local: Vec<usize> = if vertices.len() == 3 {
            vec![0, 1, 2]
        } else {
            let pts: Vec<[f64; 3]> = vertices.iter().map(|&v| mesh.position(v)).collect();
            match triangulate_loop(&pts) {
                Some(tris) => tris,
                None => {
                    return Err(partial(format!(
                        "{{\"reason\":\"face-not-triangulable\",\"face\":{brep_face},\"meshFace\":{f}}}"
                    )));
                }
            }
        };
        for &loc in &local {
            let v = vertices[loc];
            let index = match vertex_of.get(&v) {
                Some(&idx) => idx,
                None => {
                    let idx = vertex_of.len() as u32;
                    vertex_of.insert(v, idx);
                    let offset = (v as usize) * 3;
                    positions.push(mesh.pos[offset]);
                    positions.push(mesh.pos[offset + 1]);
                    positions.push(mesh.pos[offset + 2]);
                    idx
                }
            };
            triangles.push(index);
        }
        for _ in (0..local.len()).step_by(3) {
            face_of.push(brep_face as u32);
        }
    }

    Ok(Soup {
        mesh: TriMesh {
            positions,
            triangles,
        },
        face_of,
        vertex_of,
    })
}

#[inline]
fn undirected_key(a: u32, b: u32) -> (u32, u32) {
    if a < b {
        (a, b)
    } else {
        (b, a)
    }
}

/// The mesh-vertex pairs along the sampled B-Rep edges of a constraint.
fn segments_of(
    constraint: &FeatureConstraint,
    samples: &BTreeMap<usize, Vec<i32>>,
    vertex_of: &BTreeMap<i32, u32>,
) -> Vec<[u32; 2]> {
    let mut out = Vec::new();
    for &e in &constraint.edges {
        let Some(s) = samples.get(&e) else {
            continue;
        };
        for w in s.windows(2) {
            if let (Some(&a), Some(&b)) = (vertex_of.get(&w[0]), vertex_of.get(&w[1])) {
                if a != b {
                    out.push([a, b]);
                }
            }
        }
    }
    out
}

/// The smoothest cross field on the selected faces of `shape` that is aligned to every
/// `align-tangent` constraint edge and has no singularity within `zone_width` median segment
/// lengths of a hard loop.
pub fn constrained_face_field(
    shape: &BrepShape,
    options: &ConstrainedFieldOptions,
) -> Result<ConstrainedField, BevelError> {
    let rings = options.zone_width.unwrap_or(2.0);
    let max_jump = options.max_pin_jump_degrees.unwrap_or(40.0);
    if !(rings.is_finite() && rings >= 0.0) {
        return Err(invalid_arg(
            "zoneWidth is a finite number >= 0",
            format!(
                "{{\"reason\":\"bad-zone-width\",\"zoneWidth\":{}}}",
                fmt_f64_json(rings)
            ),
        ));
    }
    if !(max_jump > 0.0 && max_jump <= 45.0) {
        return Err(invalid_arg(
            "maxPinJumpDegrees in (0, 45]",
            format!(
                "{{\"reason\":\"bad-pin-jump\",\"maxPinJumpDegrees\":{}}}",
                fmt_f64_json(max_jump)
            ),
        ));
    }

    let set = derive_feature_constraints_with_options(shape, ContinuityOptions::default())?;
    let sampled = tessellate_sampled(shape, options.tessellate.clone())?;

    let keep: Option<BTreeSet<usize>> = if let Some(ref faces) = options.faces {
        for &f in faces {
            if f >= shape.faces.len() {
                return Err(invalid_arg(
                    "faces are B-rep face ids",
                    format!("{{\"reason\":\"unknown-face\",\"face\":{f}}}"),
                ));
            }
        }
        Some(faces.iter().copied().collect())
    } else {
        None
    };

    let soup = soup_of(&sampled.mesh, &sampled.owner, keep.as_ref())?;
    if soup.face_of.is_empty() {
        let faces_json = match &options.faces {
            Some(list) => {
                let parts: Vec<String> = list.iter().map(ToString::to_string).collect();
                format!("[{}]", parts.join(","))
            }
            None => "\"all\"".to_string(),
        };
        return Err(partial(format!(
            "{{\"reason\":\"no-faces\",\"faces\":{faces_json}}}"
        )));
    }

    let mut aligned: Vec<[u32; 2]> = Vec::new();
    let mut hard: Vec<[u32; 2]> = Vec::new();
    let mut aligned_keys: BTreeSet<(u32, u32)> = BTreeSet::new();
    let mut hard_keys: BTreeSet<(u32, u32)> = BTreeSet::new();
    for c in &set.constraints {
        let is_align = c.kind == ConstraintKind::AlignTangent;
        let is_hard_loop = c.hard && c.origin == ConstraintOrigin::TrimLoop;
        if !is_align && !is_hard_loop {
            continue;
        }
        for [a, b] in segments_of(c, &sampled.samples, &soup.vertex_of) {
            let k = undirected_key(a, b);
            if is_align && aligned_keys.insert(k) {
                aligned.push([a, b]);
            }
            if is_hard_loop && hard_keys.insert(k) {
                hard.push([a, b]);
            }
        }
    }

    let solved = cross_field(
        &soup.mesh,
        &CrossFieldOptions {
            sharp_degrees: Some(180.0),
            edges: aligned.clone(),
            constrain: true,
            max_eigen_iterations: 300,
            curvature_alignment: None,
            pin_triangles: Vec::new(),
            zone_pin: Some(ZonePinOptions {
                hard_loop_edges: hard.clone(),
                zone_width: rings,
                max_pin_jump_degrees: max_jump,
                input_face_of: Some(soup.face_of.clone()),
            }),
        },
    )?;

    let field = solved.field;
    let report = solved.report;
    let triangles = field.mesh.triangles.len() / 3;
    let mut face_of = Vec::with_capacity(triangles);
    for t in 0..triangles {
        let orig = report
            .split_map
            .get(t)
            .copied()
            .unwrap_or(t as u32) as usize;
        face_of.push(soup.face_of.get(orig).copied().unwrap_or(0));
    }

    let (zone, zone_distance, zone_triangles, max_pin_jump_degrees, singularities_in_zone) =
        match report.zone_pin.as_ref() {
            Some(zp) => (
                zp.zone.clone(),
                zp.zone_distance,
                zp.zone_triangles,
                zp.max_pin_jump_degrees,
                zp.singularities_in_zone,
            ),
            None => (vec![0u8; triangles], 0.0, 0, 0.0, 0),
        };
    let singularities = field.singularities.len();
    let aligned_edges = aligned.len();
    let hard_segments = hard.len();

    Ok(ConstrainedField {
        field,
        face_of,
        zone,
        aligned,
        hard_loops: hard,
        constraints: set,
        report: ConstrainedFieldReport {
            cross: report,
            aligned_edges,
            hard_segments,
            zone_distance,
            zone_triangles,
            max_pin_jump_degrees,
            singularities,
            singularities_in_zone,
        },
    })
}

/// Alias for [`constrained_face_field`].
pub fn constrained_field(
    shape: &BrepShape,
    options: &ConstrainedFieldOptions,
) -> Result<ConstrainedField, BevelError> {
    constrained_face_field(shape, options)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::boolean::{boolean_solids, BooleanOp};
    use crate::brep::build::{build_box, build_cylinder, BoxOptions, CylinderOptions};
    use crate::brep::fillet::{fillet_prism, FilletPrismOptions};
    use crate::brep::surfaces::{make_frame, surface_point};
    use crate::brep::types::{Coedge, Curve, Edge, Face, Loop, PCurve, Shell, Surface, Vertex};
    use crate::brep::vec::{P2, P3, PI, TWO_PI};
    use crate::dmath::{atan2, cos, sin};
    use crate::nurbs::types::NurbsSurface;
    use crate::quad::trimesh::{cross3, dot3, sub3, unit3, vec};

    /// Build a domed NURBS patch [0, 20] x [0, 20] with a centred circular hole of radius 3.
    fn domed_holed_nurbs_face() -> BrepShape {
        let mut points: Vec<P3> = Vec::with_capacity(9);
        for i in 0..3 {
            let x = (i as f64) * 10.0;
            for j in 0..3 {
                let y = (j as f64) * 10.0;
                let z = if i == 1 && j == 1 {
                    2.5
                } else if i == 1 || j == 1 {
                    1.0
                } else {
                    0.0
                };
                points.push([x, y, z]);
            }
        }
        let ns = NurbsSurface {
            degree_u: 2,
            degree_v: 2,
            nu: 3,
            nv: 3,
            points,
            weights: None,
            knots_u: vec![0.0, 0.0, 0.0, 1.0, 1.0, 1.0],
            knots_v: vec![0.0, 0.0, 0.0, 1.0, 1.0, 1.0],
        };
        let surf = Surface::Nurbs(ns);

        // Outer square in UV: [0, 1]^2 (4 line pcurves) + circular hole at (0.5, 0.5) r=0.15
        let mut vertices = Vec::new();
        let mut curves = Vec::new();
        let mut edges = Vec::new();
        let mut coedges = Vec::new();

        let corners: [P2; 4] = [[0.0, 0.0], [1.0, 0.0], [1.0, 1.0], [0.0, 1.0]];
        for &[u, v] in &corners {
            vertices.push(Vertex {
                p: surface_point(&surf, u, v),
                tol: 1e-6,
            });
        }
        let make_nurbs_edge = |a_uv: P2, b_uv: P2| -> Curve {
            let p0 = surface_point(&surf, a_uv[0], a_uv[1]);
            let pm = surface_point(&surf, (a_uv[0] + b_uv[0]) * 0.5, (a_uv[1] + b_uv[1]) * 0.5);
            let p1 = surface_point(&surf, b_uv[0], b_uv[1]);
            let ctrl = [
                2.0 * pm[0] - 0.5 * (p0[0] + p1[0]),
                2.0 * pm[1] - 0.5 * (p0[1] + p1[1]),
                2.0 * pm[2] - 0.5 * (p0[2] + p1[2]),
            ];
            Curve::Nurbs(crate::nurbs::types::NurbsCurve {
                degree: 2,
                points: vec![p0, ctrl, p1],
                weights: None,
                knots: vec![0.0, 0.0, 0.0, 1.0, 1.0, 1.0],
            })
        };
        for k in 0..4 {
            let a = corners[k];
            let b = corners[(k + 1) % 4];
            let ci = curves.len() as i32;
            curves.push(make_nurbs_edge(a, b));
            let ei = edges.len();
            edges.push(Edge {
                curve: ci,
                t0: 0.0,
                t1: 1.0,
                v0: k,
                v1: (k + 1) % 4,
                tol: 1e-6,
            });
            coedges.push(Coedge {
                edge: ei,
                reversed: false,
                pcurve: PCurve::Line {
                    o: a,
                    d: [b[0] - a[0], b[1] - a[1]],
                },
            });
        }

        // Hole as a 24-segment clockwise polygon in UV around (0.5, 0.5) r=0.15 (15 deg/step < 40 deg)
        let h_n = 24usize;
        let h_base = vertices.len();
        let h_uv: Vec<P2> = (0..h_n)
            .map(|k| {
                let ang = -((k as f64) * TWO_PI / (h_n as f64));
                [0.5 + 0.15 * cos(ang), 0.5 + 0.15 * sin(ang)]
            })
            .collect();
        for &[u, v] in &h_uv {
            vertices.push(Vertex {
                p: surface_point(&surf, u, v),
                tol: 1e-6,
            });
        }
        let mut h_coedges = Vec::with_capacity(h_n);
        for k in 0..h_n {
            let a = h_uv[k];
            let b = h_uv[(k + 1) % h_n];
            let ci = curves.len() as i32;
            curves.push(make_nurbs_edge(a, b));
            let ei = edges.len();
            edges.push(Edge {
                curve: ci,
                t0: 0.0,
                t1: 1.0,
                v0: h_base + k,
                v1: h_base + (k + 1) % h_n,
                tol: 1e-6,
            });
            let co_idx = coedges.len();
            coedges.push(Coedge {
                edge: ei,
                reversed: false,
                pcurve: PCurve::Line {
                    o: a,
                    d: [b[0] - a[0], b[1] - a[1]],
                },
            });
            h_coedges.push(co_idx);
        }

        BrepShape {
            tol: 1e-6,
            max_tol: 1e-4,
            vertices,
            curves,
            surfaces: vec![surf],
            edges,
            coedges,
            loops: vec![
                Loop {
                    coedges: vec![0, 1, 2, 3],
                    outer: true,
                },
                Loop {
                    coedges: h_coedges,
                    outer: false,
                },
            ],
            faces: vec![Face {
                surface: 0,
                loops: vec![0, 1],
                reversed: false,
                label: "dome".to_string(),
                role: "skin".to_string(),
            }],
            shells: vec![Shell { faces: vec![0] }],
        }
    }

    fn off_axis_deg(field: &CrossField, t: usize, a: u32, b: u32) -> f64 {
        let m = &field.mesh;
        let e = unit3(sub3(vec(&m.positions, b as usize), vec(&m.positions, a as usize)));
        let q = vec(&field.direction, t);
        let n = vec(&field.normal, t);
        let ang = atan2(dot3(cross3(q, e), n), dot3(q, e));
        let r = ang.abs() % (PI / 2.0);
        let fold = if r > PI / 4.0 { PI / 2.0 - r } else { r };
        (fold * 180.0) / PI
    }

    #[test]
    fn constrained_field_on_holed_nurbs_dome_aligns_and_protects_zone() {
        let shape = domed_holed_nurbs_face();
        let fine_tess = TessellateOptions {
            angle: Some(PI / 24.0),
            chord: Some(0.004),
            ..Default::default()
        };
        let opts_on = ConstrainedFieldOptions {
            tessellate: fine_tess.clone(),
            zone_width: Some(2.0),
            ..Default::default()
        };
        let res = constrained_face_field(&shape, &opts_on)
            .expect("constrained field on domed holed patch");
        assert!(res.report.aligned_edges > 0);
        assert_eq!(res.report.aligned_edges, res.report.hard_segments);
        assert!(res.report.zone_triangles > 0);
        assert_eq!(res.report.singularities_in_zone, 0);
        assert!(res.report.cross.feature_angle_error.max < 1e-6);

        // Every triangle in the zone is pinned
        for (t, &z) in res.zone.iter().enumerate() {
            if z == 1 {
                assert_eq!(res.field.fixed[t], 1);
            }
        }

        // Aligned segments align tightly to adjacent fixed triangles
        let m = &res.field.mesh;
        let tri_count = m.triangles.len() / 3;
        let mut worst = 0.0_f64;
        for &[a, b] in &res.aligned {
            for t in 0..tri_count {
                let ids = [
                    m.triangles[3 * t],
                    m.triangles[3 * t + 1],
                    m.triangles[3 * t + 2],
                ];
                if ids.contains(&a) && ids.contains(&b) && res.field.fixed[t] == 1 {
                    let err = off_axis_deg(&res.field, t, a, b);
                    if err > worst {
                        worst = err;
                    }
                }
            }
        }
        assert!(worst < 1e-6, "worst feature misalignment {worst} deg");

        // Falsifier: zone_width = 0 disables the zone
        let off = constrained_field(
            &shape,
            &ConstrainedFieldOptions {
                tessellate: fine_tess,
                zone_width: Some(0.0),
                ..Default::default()
            },
        )
        .expect("zone_width = 0");
        assert_eq!(off.report.zone_triangles, 0);
        let pinned_on: usize = res.field.fixed.iter().map(|&v| v as usize).sum();
        let pinned_off: usize = off.field.fixed.iter().map(|&v| v as usize).sum();
        assert!(
            pinned_on > pinned_off,
            "expected zone pinning to pin extra interior triangles (on={pinned_on}, off={pinned_off})"
        );

        // Determinism
        let again = constrained_face_field(&shape, &opts_on).unwrap();
        assert_eq!(again.field.direction, res.field.direction);
        assert_eq!(again.report.zone_triangles, res.report.zone_triangles);
    }

    #[test]
    fn constrained_field_on_boolean_holed_plate_and_filleted_prism() {
        let bx = build_box(&BoxOptions {
            size: [4.0, 4.0, 1.0],
            ..Default::default()
        })
        .unwrap();
        let cyl = build_cylinder(&CylinderOptions {
            radius: 0.6,
            height: 3.0,
            ..Default::default()
        })
        .unwrap();
        let plate = boolean_solids(&bx, &cyl, BooleanOp::Difference).unwrap();
        // Find a holed planar face
        let holed_face = (0..plate.faces.len())
            .find(|&f| plate.faces[f].loops.len() > 1)
            .expect("holed face");
        let res = constrained_face_field(
            &plate,
            &ConstrainedFieldOptions {
                faces: Some(vec![holed_face]),
                zone_width: Some(1.0),
                ..Default::default()
            },
        )
        .expect("constrained field on holed boolean face");
        assert!(res.face_of.iter().all(|&f| f == holed_face as u32));
        assert!(res.report.aligned_edges > 0);
        assert_eq!(res.report.singularities_in_zone, 0);

        // Filleted prism top face
        let fprism = fillet_prism(&FilletPrismOptions {
            profile: vec![[0.0, 0.0], [4.0, 0.0], [4.0, 3.0], [0.0, 3.0]],
            height: 1.0,
            radii: vec![0.5, 0.5, 0.5, 0.5],
            ..Default::default()
        })
        .unwrap();
        let cap_face = (0..fprism.faces.len())
            .find(|&f| matches!(fprism.surfaces[fprism.faces[f].surface], Surface::Plane { .. }) && fprism.loops[fprism.faces[f].loops[0]].coedges.len() == 8)
            .expect("filleted cap face");
        let cap_res = constrained_face_field(
            &fprism,
            &ConstrainedFieldOptions {
                faces: Some(vec![cap_face]),
                zone_width: Some(1.0),
                ..Default::default()
            },
        )
        .expect("constrained field on filleted cap");
        assert_eq!(cap_res.report.singularities_in_zone, 0);
        assert!(cap_res.report.aligned_edges > 0);
    }

    #[test]
    fn constrained_field_fails_closed_on_invalid_arguments_and_empty_selection() {
        let plane = Surface::Plane {
            frame: make_frame([0.0; 3], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0])),
        };
        let shape = build_box(&BoxOptions {
            size: [1.0, 1.0, 1.0],
            ..Default::default()
        })
        .unwrap();
        let _ = plane;

        let bad_w = constrained_face_field(
            &shape,
            &ConstrainedFieldOptions {
                zone_width: Some(-1.0),
                ..Default::default()
            },
        )
        .unwrap_err();
        assert_eq!(bad_w.code, "model-invalid-argument");
        assert!(bad_w.detail_json.contains("\"bad-zone-width\""));

        let bad_j = constrained_face_field(
            &shape,
            &ConstrainedFieldOptions {
                max_pin_jump_degrees: Some(90.0),
                ..Default::default()
            },
        )
        .unwrap_err();
        assert_eq!(bad_j.code, "model-invalid-argument");
        assert!(bad_j.detail_json.contains("\"bad-pin-jump\""));

        let bad_f = constrained_face_field(
            &shape,
            &ConstrainedFieldOptions {
                faces: Some(vec![99]),
                ..Default::default()
            },
        )
        .unwrap_err();
        assert_eq!(bad_f.code, "model-invalid-argument");
        assert!(bad_f.detail_json.contains("\"unknown-face\""));

        let empty_f = constrained_face_field(
            &shape,
            &ConstrainedFieldOptions {
                faces: Some(vec![]),
                ..Default::default()
            },
        )
        .unwrap_err();
        assert_eq!(empty_f.code, "model-partial");
        assert!(empty_f.detail_json.contains("\"no-faces\""));
    }
}
