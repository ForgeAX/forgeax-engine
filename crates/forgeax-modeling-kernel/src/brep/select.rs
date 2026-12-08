//! Deterministic face reference evaluation and declarative face queries on [`BrepShape`],
//! matching `@forgeax/engine-modeling`'s `src/brep/select.ts` verbatim.

use crate::brep::curves::pcurve_point;
use crate::brep::faces::{coedge_ends, grid_of};
use crate::brep::surfaces::{surface_normal, surface_point};
use crate::brep::types::{
    brep_fail, BrepDetailCode, BrepShape, Face, PCurve, Surface, SurfaceKind,
};
use crate::brep::vec::{dist3, dot3, neg3, unit3, P2, P3, PI};
use crate::dmath::cos;
use crate::ops::bevel_full::BevelError;

/// Outward normal filter: matches faces whose outward normal lies within `angle` radians
/// (default `1e-3`) of `dir`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct NormalQuery {
    pub dir: P3,
    pub angle: Option<f64>,
}

/// Proximity filter: matches faces whose representative point lies within `radius` of `point`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct NearQuery {
    pub point: P3,
    pub radius: f64,
}

/// Every given key must match; an absent key matches all faces.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct FaceQuery {
    /// Exact face label, for example `plate.top`.
    pub label: Option<String>,
    /// Face labels starting with this prefix, for example `plate.`.
    pub label_prefix: Option<String>,
    pub role: Option<String>,
    pub surface: Option<SurfaceKind>,
    /// The outward normal at the face's representative point lies within `angle` radians (default 1e-3) of `dir`.
    pub normal: Option<NormalQuery>,
    /// The face's representative point lies within `radius` of `point`.
    pub near: Option<NearQuery>,
}

/// A face's representative interior point and outward unit normal.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct FaceReference {
    pub point: P3,
    pub normal: P3,
}

const DEFAULT_ANGLE: f64 = 1e-3;
const CIRCLE_SAMPLES: usize = 64;
const SCAN_FRACTIONS: [f64; 5] = [0.5, 0.25, 0.75, 0.375, 0.625];

/// Closed `(u, v)` polygons of a planar face's loops: lines by their end points, non-lines by uniform samples.
fn planar_rings(shape: &BrepShape, face: &Face) -> (Vec<Vec<P2>>, Vec<Vec<P2>>) {
    let mut outer: Vec<Vec<P2>> = Vec::new();
    let mut all: Vec<Vec<P2>> = Vec::new();
    for &l in &face.loops {
        let Some(lp) = shape.loops.get(l) else {
            continue;
        };
        let mut ring: Vec<P2> = Vec::new();
        for &c in &lp.coedges {
            let Some(co) = shape.coedges.get(c) else {
                continue;
            };
            let Some(edge) = shape.edges.get(co.edge) else {
                continue;
            };
            if matches!(co.pcurve, PCurve::Line { .. }) {
                let start = coedge_ends(edge, co).start;
                ring.push(start);
                continue;
            }
            for k in 0..CIRCLE_SAMPLES {
                let t = edge.t0
                    + ((edge.t1 - edge.t0) * (k as f64)) / (CIRCLE_SAMPLES as f64);
                ring.push(pcurve_point(&co.pcurve, t));
            }
        }
        if lp.outer {
            outer.push(ring.clone());
        }
        all.push(ring);
    }
    (outer, all)
}

/// A point inside a planar face: the midpoint of the widest even-odd scan interval across the face's
/// loops on a few horizontal lines of the outline's extent (the middle line first). Holes and notches
/// are never crossed.
fn planar_interior(shape: &BrepShape, face: &Face) -> Option<P2> {
    let (outer, all) = planar_rings(shape, face);
    let mut lo = f64::INFINITY;
    let mut hi = f64::NEG_INFINITY;
    for ring in &outer {
        for p in ring {
            lo = lo.min(p[1]);
            hi = hi.max(p[1]);
        }
    }
    let eps = (hi - lo) * 1e-9;
    let mut ys: Vec<f64> = Vec::new();
    for ring in &all {
        for p in ring {
            ys.push(p[1]);
        }
    }
    ys.sort_by(|a, b| a.total_cmp(b));
    let mut slabs: Vec<f64> = Vec::new();
    for i in 0..ys.len().saturating_sub(1) {
        if ys[i + 1] - ys[i] > eps {
            slabs.push((ys[i] + ys[i + 1]) / 2.0);
        }
    }
    let mut best: Option<P2> = None;
    let mut best_width = 0.0;
    if slabs.is_empty() {
        return best;
    }
    for &fraction in &SCAN_FRACTIONS {
        let target = lo + (hi - lo) * fraction;
        let mut k = 0usize;
        while k + 1 < slabs.len() && slabs[k + 1] <= target {
            k += 1;
        }
        if k + 1 < slabs.len() && (slabs[k + 1] - target).abs() < (slabs[k] - target).abs() {
            k += 1;
        }
        let y = slabs[k];
        let mut xs: Vec<f64> = Vec::new();
        for ring in &all {
            let len = ring.len();
            if len == 0 {
                continue;
            }
            let mut j = len - 1;
            for i in 0..len {
                let a = ring[i];
                let b = ring[j];
                if (a[1] > y) != (b[1] > y) {
                    xs.push(a[0] + ((y - a[1]) * (b[0] - a[0])) / (b[1] - a[1]));
                }
                j = i;
            }
        }
        xs.sort_by(|a, b| a.total_cmp(b));
        let mut i = 0usize;
        while i + 1 < xs.len() {
            let width = xs[i + 1] - xs[i];
            if width > best_width {
                best_width = width;
                best = Some([(xs[i] + xs[i + 1]) / 2.0, y]);
            }
            i += 2;
        }
    }
    best
}

/// `(u, v)` of a face's reference: the grid centre; else, on a plane, a point inside the face region
/// (holes and notches excluded); else the start of the first outer coedge, which lies on the face.
fn reference_uv(shape: &BrepShape, f: usize) -> P2 {
    if let Ok(grid) = grid_of(shape, f) {
        return [(grid.u0 + grid.u1) / 2.0, (grid.v0 + grid.v1) / 2.0];
    }
    let face = &shape.faces[f];
    if matches!(shape.surfaces[face.surface], Surface::Plane { .. }) {
        return planar_interior(shape, face).unwrap_or([0.0, 0.0]);
    }
    for &l in &face.loops {
        let Some(lp) = shape.loops.get(l) else {
            continue;
        };
        if !lp.outer {
            continue;
        }
        let Some(&ci) = lp.coedges.first() else {
            continue;
        };
        let Some(co) = shape.coedges.get(ci) else {
            continue;
        };
        let Some(edge) = shape.edges.get(co.edge) else {
            continue;
        };
        return coedge_ends(edge, co).start;
    }
    [0.0, 0.0]
}

/// A face's reference point and outward unit normal; selectors and tests use the same evaluation.
pub fn face_reference(shape: &BrepShape, f: usize) -> Result<FaceReference, BevelError> {
    let Some(face) = shape.faces.get(f) else {
        return brep_fail(
            BrepDetailCode::IndexRange,
            "face index inside the face array",
            Some(&format!("\"face\":{f}")),
        );
    };
    let Some(surface) = shape.surfaces.get(face.surface) else {
        return brep_fail(
            BrepDetailCode::IndexRange,
            "face surface inside the surface array",
            Some(&format!("\"face\":{f}")),
        );
    };
    let [u, v] = reference_uv(shape, f);
    let n = unit3(surface_normal(surface, u, v));
    Ok(FaceReference {
        point: surface_point(surface, u, v),
        normal: if face.reversed { neg3(n) } else { n },
    })
}

/// Face indices, ascending, whose label, role, surface kind, normal and position all match `query`.
pub fn select_faces(shape: &BrepShape, query: &FaceQuery) -> Result<Vec<usize>, BevelError> {
    if let Some(normal) = query.normal {
        let d = normal.dir;
        let length2 = d[0] * d[0] + d[1] * d[1] + d[2] * d[2];
        if !(length2.is_finite() && length2 > 0.0) {
            return brep_fail(
                BrepDetailCode::BadArgument,
                "a finite nonzero normal direction",
                Some("\"key\":\"normal\""),
            );
        }
        if let Some(angle) = normal.angle {
            if !(angle >= 0.0 && angle <= PI) {
                return brep_fail(
                    BrepDetailCode::BadArgument,
                    "a normal angle in [0, pi]",
                    Some("\"key\":\"normal.angle\""),
                );
            }
        }
    }
    if let Some(near) = query.near {
        let p = near.point;
        if !(p[0].is_finite() && p[1].is_finite() && p[2].is_finite()) {
            return brep_fail(
                BrepDetailCode::BadArgument,
                "a finite near point",
                Some("\"key\":\"near.point\""),
            );
        }
        if !(near.radius >= 0.0 && near.radius.is_finite()) {
            return brep_fail(
                BrepDetailCode::BadArgument,
                "a finite non-negative radius",
                Some("\"key\":\"near.radius\""),
            );
        }
    }

    let min_dot = query
        .normal
        .map_or(0.0, |n| cos(n.angle.unwrap_or(DEFAULT_ANGLE)));
    let dir = query.normal.map(|n| unit3(n.dir));
    let mut out: Vec<usize> = Vec::new();
    for (f, face) in shape.faces.iter().enumerate() {
        if let Some(ref label) = query.label {
            if &face.label != label {
                continue;
            }
        }
        if let Some(ref prefix) = query.label_prefix {
            if !face.label.starts_with(prefix.as_str()) {
                continue;
            }
        }
        if let Some(ref role) = query.role {
            if &face.role != role {
                continue;
            }
        }
        if let Some(surface_kind) = query.surface {
            let Some(surface) = shape.surfaces.get(face.surface) else {
                continue;
            };
            if surface.kind() != surface_kind {
                continue;
            }
        }
        if dir.is_some() || query.near.is_some() {
            let reference = face_reference(shape, f)?;
            if let Some(d) = dir {
                if dot3(reference.normal, d) < min_dot {
                    continue;
                }
            }
            if let Some(near) = query.near {
                if dist3(reference.point, near.point) > near.radius {
                    continue;
                }
            }
        }
        out.push(f);
    }
    Ok(out)
}

/// Exactly one matching face; zero or several matches is `brep-bad-argument` with the match count.
pub fn select_face(shape: &BrepShape, query: &FaceQuery) -> Result<usize, BevelError> {
    let all = select_faces(shape, query)?;
    if all.len() != 1 {
        return brep_fail(
            BrepDetailCode::BadArgument,
            "a query matching exactly one face",
            Some(&format!("\"matches\":{}", all.len())),
        );
    }
    Ok(all[0])
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::measure::test_fixtures::*;
    use crate::dmath::hypot2;

    fn labels(shape: &BrepShape, faces: &[usize]) -> Vec<String> {
        faces.iter().map(|&f| shape.faces[f].label.clone()).collect()
    }

    #[test]
    fn empty_label_prefix_role_and_surface_queries() {
        let plate = make_box(2.0, 3.0, 4.0, [0.0; 3], "plate", "body");
        let post = make_cylinder(1.0, 2.0, 0.0);

        assert_eq!(select_faces(&plate, &FaceQuery::default()).unwrap(), vec![0, 1, 2, 3, 4, 5]);
        assert_eq!(
            labels(
                &plate,
                &select_faces(
                    &plate,
                    &FaceQuery {
                        label: Some("plate.pz".to_string()),
                        ..Default::default()
                    }
                )
                .unwrap()
            ),
            vec!["plate.pz"]
        );
        assert_eq!(
            select_faces(
                &plate,
                &FaceQuery {
                    label_prefix: Some("plate.".to_string()),
                    ..Default::default()
                }
            )
            .unwrap()
            .len(),
            6
        );
        assert_eq!(
            select_faces(
                &plate,
                &FaceQuery {
                    role: Some("lid".to_string()),
                    ..Default::default()
                }
            )
            .unwrap(),
            Vec::<usize>::new()
        );
        assert_eq!(
            select_faces(
                &post,
                &FaceQuery {
                    surface: Some(SurfaceKind::Cylinder),
                    ..Default::default()
                }
            )
            .unwrap(),
            vec![0]
        );
        assert_eq!(
            select_faces(
                &post,
                &FaceQuery {
                    surface: Some(SurfaceKind::Plane),
                    ..Default::default()
                }
            )
            .unwrap(),
            vec![1, 2]
        );
    }

    #[test]
    fn normal_reversed_near_and_and_combination_queries() {
        let plate = make_box(2.0, 3.0, 4.0, [0.0; 3], "plate", "body");

        assert_eq!(
            labels(
                &plate,
                &select_faces(
                    &plate,
                    &FaceQuery {
                        normal: Some(NormalQuery {
                            dir: [0.0, 0.0, 1.0],
                            angle: None,
                        }),
                        ..Default::default()
                    }
                )
                .unwrap()
            ),
            vec!["plate.pz"]
        );
        assert_eq!(
            labels(
                &plate,
                &select_faces(
                    &plate,
                    &FaceQuery {
                        normal: Some(NormalQuery {
                            dir: [0.0, 0.0, -5.0],
                            angle: None,
                        }),
                        ..Default::default()
                    }
                )
                .unwrap()
            ),
            vec!["plate.nz"]
        );
        assert_eq!(
            select_faces(
                &plate,
                &FaceQuery {
                    normal: Some(NormalQuery {
                        dir: [1.0, 1.0, 1.0],
                        angle: Some(PI),
                    }),
                    ..Default::default()
                }
            )
            .unwrap()
            .len(),
            6
        );

        // Reversed face flips reported outward normal
        let mut flipped = plate.clone();
        for f in &mut flipped.faces {
            f.reversed = !f.reversed;
        }
        assert_eq!(
            labels(
                &flipped,
                &select_faces(
                    &flipped,
                    &FaceQuery {
                        normal: Some(NormalQuery {
                            dir: [0.0, 0.0, 1.0],
                            angle: None,
                        }),
                        ..Default::default()
                    }
                )
                .unwrap()
            ),
            vec!["plate.nz"]
        );

        // Near query on top face (z = +2)
        let top = select_faces(
            &plate,
            &FaceQuery {
                near: Some(NearQuery {
                    point: [0.0, 0.0, 2.0],
                    radius: 0.1,
                }),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(labels(&plate, &top), vec!["plate.pz"]);

        // select_face single match vs multi/zero match
        assert_eq!(
            select_face(
                &plate,
                &FaceQuery {
                    label: Some("plate.nx".to_string()),
                    ..Default::default()
                }
            )
            .unwrap(),
            1
        );
        let multi = select_face(
            &plate,
            &FaceQuery {
                role: Some("body".to_string()),
                ..Default::default()
            },
        )
        .unwrap_err();
        assert!(multi.detail_json.contains("\"matches\":6"));
        let zero = select_face(
            &plate,
            &FaceQuery {
                label: Some("nope".to_string()),
                ..Default::default()
            },
        )
        .unwrap_err();
        assert!(zero.detail_json.contains("\"matches\":0"));
    }

    #[test]
    fn disc_cap_and_holed_face_references_stay_strictly_interior() {
        let post = make_cylinder(1.0, 2.0, 0.0);
        let caps = select_faces(
            &post,
            &FaceQuery {
                surface: Some(SurfaceKind::Plane),
                ..Default::default()
            },
        )
        .unwrap();
        for f in caps {
            let r = face_reference(&post, f).unwrap();
            assert!(hypot2(r.point[0], r.point[1]) < 0.9);
            assert!((r.normal[2].abs() - 1.0).abs() < 1e-12);
        }

        // Box with bore: top face reference must avoid the central hole of radius 0.35!
        let bored = make_box_with_bore(0.35);
        let top = select_face(
            &bored,
            &FaceQuery {
                label: Some("box.pz".to_string()),
                ..Default::default()
            },
        )
        .unwrap();
        let r = face_reference(&bored, top).unwrap();
        assert!((r.point[2] - 1.0).abs() < 1e-12);
        let radial = hypot2(r.point[0], r.point[1]);
        assert!(radial > 0.35 && r.point[0].abs() < 1.0 && r.point[1].abs() < 1.0);
        // Querying near the hole center must NOT select the top face
        let near_hole = select_faces(
            &bored,
            &FaceQuery {
                normal: Some(NormalQuery {
                    dir: [0.0, 0.0, 1.0],
                    angle: None,
                }),
                near: Some(NearQuery {
                    point: [0.0, 0.0, 1.0],
                    radius: 0.2,
                }),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(near_hole.is_empty());
    }

    #[test]
    fn rejects_malformed_queries_and_out_of_range_face() {
        let plate = make_box(2.0, 3.0, 4.0, [0.0; 3], "plate", "body");
        let bad = [
            FaceQuery {
                normal: Some(NormalQuery {
                    dir: [0.0, 0.0, 0.0],
                    angle: None,
                }),
                ..Default::default()
            },
            FaceQuery {
                normal: Some(NormalQuery {
                    dir: [f64::NAN, 0.0, 1.0],
                    angle: None,
                }),
                ..Default::default()
            },
            FaceQuery {
                normal: Some(NormalQuery {
                    dir: [0.0, 0.0, 1.0],
                    angle: Some(-0.1),
                }),
                ..Default::default()
            },
            FaceQuery {
                normal: Some(NormalQuery {
                    dir: [0.0, 0.0, 1.0],
                    angle: Some(4.0),
                }),
                ..Default::default()
            },
            FaceQuery {
                near: Some(NearQuery {
                    point: [f64::INFINITY, 0.0, 0.0],
                    radius: 1.0,
                }),
                ..Default::default()
            },
            FaceQuery {
                near: Some(NearQuery {
                    point: [0.0, 0.0, 0.0],
                    radius: -1.0,
                }),
                ..Default::default()
            },
        ];
        for q in &bad {
            let err = select_faces(&plate, q).unwrap_err();
            assert_eq!(err.code, "model-invalid-argument");
            assert!(err.detail_json.contains("\"brep\":\"brep-bad-argument\""));
        }
        assert!(face_reference(&plate, 99)
            .unwrap_err()
            .detail_json
            .contains("\"brep\":\"brep-index-range\""));
    }
}
