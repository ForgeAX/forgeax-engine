//! Exact B-Rep geometric queries: OBB, trim-index, distance, clearance, contours, stitch, section, silhouette.

pub mod clearance;
pub mod contour;
pub mod distance;
pub mod obb;
pub mod pair_search;
pub mod pieces;
pub mod section;
pub mod silhouette;
pub mod stitch;
pub mod trim_index;

pub use clearance::{
    clearance_between, Clearance, ClearanceKind, ClearanceOptions, ClearanceOwner, DeepestSample,
};
pub use contour::{contour_face, FaceContours, FaceCurve};
pub use distance::{
    closed_shells, closest_on_edge, closest_on_face, closest_on_shape, inside_at, shape_distance,
    shape_lower_bound, shape_pieces, signed_distance, Closest, Contact, ContainmentInner,
    ShapeDistance, SignedDistance,
};
pub use obb::{obb_distance, obb_of_points, obb_point_distance, obb_size, ortho_frame, Obb};
pub use pair_search::{search_pairs, PairResult, SearchOptions, WorkQueue};
pub use pieces::{
    edge_roots, face_roots, point_piece, vertex_roots, Foot, Piece, PieceKind, Stationarity,
    StationarityKind,
};
pub use section::{section_by_plane, unit_plane, Plane, PlaneSection, SectionOptions};
pub use silhouette::{silhouette, Camera, Silhouette, SilhouetteOptions};
pub use stitch::{
    join_branches, stitch, ChainEnd, ChainEndReason, JoinBranch, JoinedChain, JoinedCurve,
};
pub use trim_index::{trim_index_of, TrimIndex, TRIM_SAGITTA};

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::surfaces::make_frame;
    use crate::brep::types::{
        BrepShape, Coedge, Curve, Edge, Face, Loop, PCurve, Shell, Surface, Vertex,
        DEGENERATE_CURVE,
    };
    use crate::brep::vec::{dist3, HALF_PI, P3, TWO_PI};
    use crate::dmath::{cos, sin};

    /// Build a closed axis-aligned box `[x0, x1] x [y0, y1] x [z0, z1]` directly from primitives
    /// (without depending on `brep::build`).
    fn make_box(lo: P3, hi: P3) -> BrepShape {
        let [x0, y0, z0] = lo;
        let [x1, y1, z1] = hi;
        let tol = 1e-6;
        let pts = [
            [x0, y0, z0], // 0
            [x1, y0, z0], // 1
            [x1, y1, z0], // 2
            [x0, y1, z0], // 3
            [x0, y0, z1], // 4
            [x1, y0, z1], // 5
            [x1, y1, z1], // 6
            [x0, y1, z1], // 7
        ];
        let vertices: Vec<Vertex> = pts.iter().map(|&p| Vertex { p, tol }).collect();

        // 12 edges
        let edge_defs: [(usize, usize); 12] = [
            (0, 1), // 0: bottom -y
            (1, 2), // 1: bottom +x
            (2, 3), // 2: bottom +y
            (3, 0), // 3: bottom -x
            (4, 5), // 4: top -y
            (5, 6), // 5: top +x
            (6, 7), // 6: top +y
            (7, 4), // 7: top -x
            (0, 4), // 8: vert (x0, y0)
            (1, 5), // 9: vert (x1, y0)
            (2, 6), // 10: vert (x1, y1)
            (3, 7), // 11: vert (x0, y1)
        ];
        let mut curves = Vec::new();
        let mut edges = Vec::new();
        for (i, &(v0, v1)) in edge_defs.iter().enumerate() {
            let p0 = pts[v0];
            let p1 = pts[v1];
            let l = dist3(p0, p1);
            let d = [(p1[0] - p0[0]) / l, (p1[1] - p0[1]) / l, (p1[2] - p0[2]) / l];
            curves.push(Curve::Line { o: p0, d });
            edges.push(Edge {
                curve: i as i32,
                t0: 0.0,
                t1: l,
                v0,
                v1,
                tol,
            });
        }

        // 6 outward-facing planar surfaces with right-handed frames
        let face_specs: [(P3, P3, P3, [(usize, bool); 4]); 6] = [
            // -Z (bottom): outward normal (0, 0, -1), x = (1, 0, 0), y = (0, -1, 0)
            // Vertices CCW looking from outside (-Z): 0 -> 3 -> 2 -> 1
            (
                [x0, y0, z0],
                [0.0, 0.0, -1.0],
                [1.0, 0.0, 0.0],
                [(3, true), (2, true), (1, true), (0, true)],
            ),
            // +Z (top): outward normal (0, 0, 1), x = (1, 0, 0), y = (0, 1, 0)
            // Vertices CCW: 4 -> 5 -> 6 -> 7
            (
                [x0, y0, z1],
                [0.0, 0.0, 1.0],
                [1.0, 0.0, 0.0],
                [(4, false), (5, false), (6, false), (7, false)],
            ),
            // -Y (front): outward normal (0, -1, 0), x = (1, 0, 0), y = (0, 0, 1)
            // Vertices CCW: 0 -> 1 -> 5 -> 4
            (
                [x0, y0, z0],
                [0.0, -1.0, 0.0],
                [1.0, 0.0, 0.0],
                [(0, false), (9, false), (4, true), (8, true)],
            ),
            // +Y (back): outward normal (0, 1, 0), x = (-1, 0, 0), y = (0, 0, 1)
            // Vertices CCW: 2 -> 3 -> 7 -> 6
            (
                [x1, y1, z0],
                [0.0, 1.0, 0.0],
                [-1.0, 0.0, 0.0],
                [(2, false), (11, false), (6, true), (10, true)],
            ),
            // +X (right): outward normal (1, 0, 0), x = (0, 1, 0), y = (0, 0, 1)
            // Vertices CCW: 1 -> 2 -> 6 -> 5
            (
                [x1, y0, z0],
                [1.0, 0.0, 0.0],
                [0.0, 1.0, 0.0],
                [(1, false), (10, false), (5, true), (9, true)],
            ),
            // -X (left): outward normal (-1, 0, 0), x = (0, -1, 0), y = (0, 0, 1)
            // Vertices CCW: 3 -> 0 -> 4 -> 7
            (
                [x0, y1, z0],
                [-1.0, 0.0, 0.0],
                [0.0, -1.0, 0.0],
                [(3, false), (8, false), (7, true), (11, true)],
            ),
        ];

        let mut surfaces = Vec::new();
        let mut coedges = Vec::new();
        let mut loops = Vec::new();
        let mut faces = Vec::new();

        for (fi, &(o, n, x_hint, ces)) in face_specs.iter().enumerate() {
            let frame = make_frame(o, n, Some(x_hint));
            surfaces.push(Surface::Plane { frame });
            let mut loop_ces = Vec::new();
            for &(edge_id, reversed) in &ces {
                let c_idx = coedges.len();
                let Curve::Line { o: co_o, d: co_d } = curves[edge_id] else {
                    unreachable!();
                };
                let od = [co_o[0] - frame.o[0], co_o[1] - frame.o[1], co_o[2] - frame.o[2]];
                let pcurve = PCurve::Line {
                    o: [
                        od[0] * frame.x[0] + od[1] * frame.x[1] + od[2] * frame.x[2],
                        od[0] * frame.y[0] + od[1] * frame.y[1] + od[2] * frame.y[2],
                    ],
                    d: [
                        co_d[0] * frame.x[0] + co_d[1] * frame.x[1] + co_d[2] * frame.x[2],
                        co_d[0] * frame.y[0] + co_d[1] * frame.y[1] + co_d[2] * frame.y[2],
                    ],
                };
                coedges.push(Coedge {
                    edge: edge_id,
                    reversed,
                    pcurve,
                });
                loop_ces.push(c_idx);
            }
            loops.push(Loop {
                coedges: loop_ces,
                outer: true,
            });
            faces.push(Face {
                surface: fi,
                loops: vec![fi],
                reversed: false,
                label: format!("f{fi}"),
                role: "wall".to_string(),
            });
        }

        BrepShape {
            tol,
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

    /// Build a closed sphere of radius `r` centered at `center` (1 face, 1 seam meridian, 2 degenerate poles).
    fn make_sphere(center: P3, radius: f64) -> BrepShape {
        let tol = 1e-6;
        let frame = make_frame(center, [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0]));
        let south = [center[0], center[1], center[2] - radius];
        let north = [center[0], center[1], center[2] + radius];
        // Meridian circle in XZ plane: at t in [-pi/2, pi/2], p = center + r*(cos(t)*x + sin(t)*z)
        let meridian_frame = make_frame(center, [0.0, -1.0, 0.0], Some([1.0, 0.0, 0.0]));
        BrepShape {
            tol,
            max_tol: 1e-4,
            vertices: vec![
                Vertex { p: south, tol },
                Vertex { p: north, tol },
            ],
            curves: vec![Curve::Circle {
                frame: meridian_frame,
                radius,
            }],
            surfaces: vec![Surface::Sphere { frame, radius }],
            edges: vec![
                // 0: south pole (degenerate)
                Edge { curve: DEGENERATE_CURVE, t0: 0.0, t1: TWO_PI, v0: 0, v1: 0, tol },
                // 1: seam meridian u=0 / u=2pi
                Edge { curve: 0, t0: -HALF_PI, t1: HALF_PI, v0: 0, v1: 1, tol },
                // 2: north pole (degenerate)
                Edge { curve: DEGENERATE_CURVE, t0: 0.0, t1: TWO_PI, v0: 1, v1: 1, tol },
            ],
            coedges: vec![
                Coedge { edge: 0, reversed: false, pcurve: PCurve::Line { o: [0.0, -HALF_PI], d: [1.0, 0.0] } },
                Coedge { edge: 1, reversed: false, pcurve: PCurve::Line { o: [TWO_PI, 0.0], d: [0.0, 1.0] } },
                Coedge { edge: 2, reversed: true, pcurve: PCurve::Line { o: [0.0, HALF_PI], d: [1.0, 0.0] } },
                Coedge { edge: 1, reversed: true, pcurve: PCurve::Line { o: [0.0, 0.0], d: [0.0, 1.0] } },
            ],
            loops: vec![Loop { coedges: vec![0, 1, 2, 3], outer: true }],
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

    #[test]
    fn closest_and_signed_distance_on_box_and_vertex_nudge() {
        let b = make_box([0.0, 0.0, 0.0], [2.0, 2.0, 2.0]);
        assert!(closed_shells(&b));

        // Outside face normal
        let c = closest_on_shape(&b, [5.0, 1.0, 1.0], SearchOptions::default()).unwrap();
        assert!((c.distance - 3.0).abs() < 1e-8);
        assert!(dist3(c.point, [2.0, 1.0, 1.0]) < 1e-8);

        // Outside corner (vertex foot) — exercises vertex nudge inside signed_distance!
        let sd_corner = signed_distance(&b, [3.0, 3.0, 3.0], SearchOptions::default()).unwrap();
        assert!((sd_corner.value - 3.0_f64.sqrt()).abs() < 1e-8);

        // Strictly inside
        let sd_in = signed_distance(&b, [0.5, 1.0, 1.0], SearchOptions::default()).unwrap();
        assert!((sd_in.value - (-0.5)).abs() < 1e-8);

        // On surface within tol
        let sd_on = signed_distance(&b, [2.0, 1.0, 1.0], SearchOptions::default()).unwrap();
        assert_eq!(sd_on.value, 0.0);

        // Out-of-range face/edge errors
        let err_f = closest_on_face(&b, 99, [0.0; 3], SearchOptions::default()).unwrap_err();
        assert_eq!(err_f.code, "model-precondition");
        assert!(err_f.detail_json.contains("\"brep\":\"brep-index-range\""));
        let err_e = closest_on_edge(&b, 99, [0.0; 3], SearchOptions::default()).unwrap_err();
        assert!(err_e.detail_json.contains("\"edge\":99"));
    }

    #[test]
    fn shape_distance_and_clearance_cover_clear_touching_interfering_and_contained() {
        let a = make_box([0.0, 0.0, 0.0], [2.0, 2.0, 2.0]);

        // Clear
        let b_clear = make_box([4.0, 0.0, 0.0], [6.0, 2.0, 2.0]);
        let lb = shape_lower_bound(&a, &b_clear).unwrap();
        assert!(lb >= 1.99 && lb <= 2.0 + 1e-9);
        let d_clear = shape_distance(&a, &b_clear, SearchOptions::default()).unwrap();
        assert_eq!(d_clear.contact, Contact::Separate);
        assert!((d_clear.distance - 2.0).abs() < 1e-8);
        let cl_clear = clearance_between(&a, &b_clear, ClearanceOptions::default()).unwrap();
        assert_eq!(cl_clear.kind, ClearanceKind::Clear);
        assert!((cl_clear.gap - 2.0).abs() < 1e-8);

        // Touching face-to-face at x = 2
        let b_touch = make_box([2.0, 0.0, 0.0], [4.0, 2.0, 2.0]);
        let cl_touch = clearance_between(&a, &b_touch, ClearanceOptions::default()).unwrap();
        assert_eq!(cl_touch.kind, ClearanceKind::Touching);
        assert!(cl_touch.gap <= a.tol + b_touch.tol);

        // Interfering (overlap by 0.5 along X)
        let b_inter = make_box([1.5, 0.0, 0.0], [3.5, 2.0, 2.0]);
        let cl_inter = clearance_between(&a, &b_inter, ClearanceOptions::default()).unwrap();
        assert_eq!(cl_inter.kind, ClearanceKind::Interfering);
        assert!(cl_inter.depth > 0.2);
        assert!(cl_inter.deepest.is_some());

        // Contained: inner box [0.5, 1.5]^3 inside [0, 2]^3 -> clearance 0.5
        let b_inner = make_box([0.5, 0.5, 0.5], [1.5, 1.5, 1.5]);
        let d_cont = shape_distance(&a, &b_inner, SearchOptions::default()).unwrap();
        assert_eq!(d_cont.distance, 0.0);
        match d_cont.contact {
            Contact::Containment { inner, clearance } => {
                assert_eq!(inner, ContainmentInner::B);
                assert!((clearance - 0.5).abs() < 1e-8);
            }
            other => panic!("expected containment, got {other:?}"),
        }
        let cl_cont = clearance_between(&a, &b_inner, ClearanceOptions::default()).unwrap();
        assert_eq!(cl_cont.kind, ClearanceKind::Contained);
        assert!((cl_cont.gap - 0.5).abs() < 1e-8);
    }

    #[test]
    fn section_by_plane_cuts_box_and_sphere_accurately() {
        let b = make_box([0.0, 0.0, 0.0], [2.0, 2.0, 2.0]);
        let sec = section_by_plane(
            &b,
            Plane {
                origin: [0.0, 0.0, 1.0],
                normal: [0.0, 0.0, 1.0],
            },
            SectionOptions {
                resolution: Some(16),
                flat_tol: None,
            },
        )
        .unwrap();
        assert!(sec.coplanar_faces.is_empty());
        assert_eq!(sec.curves.len(), 1);
        assert!(sec.curves[0].closed);
        assert_eq!(sec.curves[0].faces.len(), 4);
        assert!(sec.residual < 1e-10);

        // Coplanar cut at z = 0 reports bottom face 0
        let coplanar_sec = section_by_plane(
            &b,
            Plane {
                origin: [0.0, 0.0, 0.0],
                normal: [0.0, 0.0, 1.0],
            },
            SectionOptions {
                resolution: Some(8),
                flat_tol: None,
            },
        )
        .unwrap();
        assert_eq!(coplanar_sec.coplanar_faces, vec![0]);

        // Equatorial section of radius-2 sphere produces a closed circle of radius 2
        let sp = make_sphere([0.0, 0.0, 0.0], 2.0);
        let sp_sec = section_by_plane(
            &sp,
            Plane {
                origin: [0.0, 0.0, 0.0],
                normal: [0.0, 0.0, 1.0],
            },
            SectionOptions {
                resolution: Some(32),
                flat_tol: None,
            },
        )
        .unwrap();
        assert_eq!(sp_sec.curves.len(), 1);
        assert!(sp_sec.curves[0].closed);
        assert!(sp_sec.residual < 1e-10);
        for &p in &sp_sec.curves[0].points {
            assert!((dist3(p, [0.0, 0.0, 0.0]) - 2.0).abs() < 1e-10);
            assert!(p[2].abs() < 1e-10);
        }
    }

    #[test]
    fn silhouette_finds_sphere_contour_and_box_crease_edges() {
        let sp = make_sphere([0.0, 0.0, 0.0], 2.0);
        let sil_sp = silhouette(
            &sp,
            Camera::Orthographic {
                direction: [0.0, 0.0, -1.0],
            },
            SilhouetteOptions {
                resolution: Some(32),
                edge_samples: Some(8),
            },
        )
        .unwrap();
        assert!(!sil_sp.contours.is_empty());
        assert!(sil_sp.residual < 1e-10);
        for c in &sil_sp.contours {
            for &p in &c.points {
                // Smooth contour of sphere viewed along -Z lies on the equator z = 0
                assert!(p[2].abs() < 1e-9);
                assert!((dist3(p, [0.0, 0.0, 0.0]) - 2.0).abs() < 1e-9);
            }
        }

        // Orthographic diagonal view of a box yields 6 silhouette edges (hexagon outline)
        let b = make_box([0.0, 0.0, 0.0], [2.0, 2.0, 2.0]);
        let sil_box = silhouette(
            &b,
            Camera::Orthographic {
                direction: [-1.0, -1.0, -1.0],
            },
            SilhouetteOptions {
                resolution: Some(8),
                edge_samples: Some(4),
            },
        )
        .unwrap();
        assert!(sil_box.contours.is_empty());
        assert_eq!(sil_box.edges.len(), 6);
        assert_eq!(sil_box.edges[0].len(), 5);

        // Verify sphere point distance too (exercises analytic sphere pieces)
        let p = [3.0 * cos(0.7), 3.0 * sin(0.7), 0.0];
        let sd = signed_distance(&sp, p, SearchOptions::default()).unwrap();
        assert!((sd.value - 1.0).abs() < 1e-8);
        let sd_in = signed_distance(&sp, [0.5, 0.0, 0.0], SearchOptions::default()).unwrap();
        assert!((sd_in.value - (-1.5)).abs() < 1e-8);

        // Perspective silhouette of sphere from eye [0, 0, 4]: tangent cone has z = r^2 / d = 4 / 4 = 1.0
        let sil_persp = silhouette(
            &sp,
            Camera::Perspective { eye: [0.0, 0.0, 4.0] },
            SilhouetteOptions {
                resolution: Some(32),
                edge_samples: Some(8),
            },
        )
        .unwrap();
        assert!(!sil_persp.contours.is_empty());
        assert!(sil_persp.residual < 1e-10);
        for c in &sil_persp.contours {
            for &pt in &c.points {
                assert!((pt[2] - 1.0).abs() < 1e-8);
            }
        }
    }

    #[test]
    fn nurbs_face_and_edge_pieces_and_op_counts_work() {
        use crate::brep::ops::count_ops;
        use crate::nurbs::types::{NurbsCurve, NurbsSurface};

        // Parabolic NURBS surface patch z = 0.5 * (u^2 + v^2) on [0, 2] x [0, 2]
        // Quadratic Bezier on [0, 2]: u -> [0, 1, 2], z(u) = 0.5*u^2 has Bezier ordinates [0, 0, 2]
        let mut pts = Vec::with_capacity(9);
        let xs = [0.0, 1.0, 2.0];
        let z_ord = [0.0, 0.0, 2.0];
        for i in 0..3 {
            for j in 0..3 {
                pts.push([xs[i], xs[j], z_ord[i] + z_ord[j]]);
            }
        }
        let ns = NurbsSurface {
            degree_u: 2,
            degree_v: 2,
            nu: 3,
            nv: 3,
            points: pts,
            weights: None,
            knots_u: vec![0.0, 0.0, 0.0, 1.0, 1.0, 1.0],
            knots_v: vec![0.0, 0.0, 0.0, 1.0, 1.0, 1.0],
        };
        // Quadratic NURBS boundary curve along v = 0: [2*t, 0, 2*t^2] on t in [0, 1]
        let nc = NurbsCurve {
            degree: 2,
            points: vec![[0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [2.0, 0.0, 2.0]],
            weights: None,
            knots: vec![0.0, 0.0, 0.0, 1.0, 1.0, 1.0],
        };
        let shape = BrepShape {
            tol: 1e-6,
            max_tol: 1e-4,
            vertices: vec![
                Vertex { p: [0.0, 0.0, 0.0], tol: 1e-6 },
                Vertex { p: [2.0, 0.0, 2.0], tol: 1e-6 },
                Vertex { p: [2.0, 2.0, 4.0], tol: 1e-6 },
                Vertex { p: [0.0, 2.0, 2.0], tol: 1e-6 },
            ],
            curves: vec![
                Curve::Nurbs(nc),
                Curve::Line { o: [2.0, 0.0, 2.0], d: [0.0, 1.0, 0.0] },
                Curve::Line { o: [2.0, 2.0, 4.0], d: [-1.0, 0.0, 0.0] },
                Curve::Line { o: [0.0, 2.0, 2.0], d: [0.0, -1.0, 0.0] },
            ],
            surfaces: vec![Surface::Nurbs(ns)],
            edges: vec![
                Edge { curve: 0, t0: 0.0, t1: 1.0, v0: 0, v1: 1, tol: 1e-6 },
                Edge { curve: 1, t0: 0.0, t1: 2.0, v0: 1, v1: 2, tol: 1e-6 },
                Edge { curve: 2, t0: 0.0, t1: 2.0, v0: 2, v1: 3, tol: 1e-6 },
                Edge { curve: 3, t0: 0.0, t1: 2.0, v0: 3, v1: 0, tol: 1e-6 },
            ],
            coedges: vec![
                Coedge { edge: 0, reversed: false, pcurve: PCurve::Line { o: [0.0, 0.0], d: [1.0, 0.0] } },
                Coedge { edge: 1, reversed: false, pcurve: PCurve::Line { o: [1.0, 0.0], d: [0.0, 0.5] } },
                Coedge { edge: 2, reversed: false, pcurve: PCurve::Line { o: [1.0, 1.0], d: [-0.5, 0.0] } },
                Coedge { edge: 3, reversed: false, pcurve: PCurve::Line { o: [0.0, 1.0], d: [0.0, -0.5] } },
            ],
            loops: vec![Loop { coedges: vec![0, 1, 2, 3], outer: true }],
            faces: vec![Face {
                surface: 0,
                loops: vec![0],
                reversed: false,
                label: "nurbs".to_string(),
                role: "body".to_string(),
            }],
            shells: vec![Shell { faces: vec![0] }],
        };

        // Closest point on NURBS edge 0 to [0, 0, -1] is origin [0, 0, 0] at dist 1
        let (ce, ce_counts) = count_ops(|| {
            closest_on_edge(&shape, 0, [0.0, 0.0, -1.0], SearchOptions::default()).unwrap()
        });
        assert!((ce.distance - 1.0).abs() < 1e-8);
        assert!(ce_counts.curve_evals > 0);

        // Closest point on NURBS face 0 to [1, 1, 1.0] (which sits right on the surface: u=0.5, v=0.5 -> [1, 1, 1])
        let (cf, cf_counts) = count_ops(|| {
            closest_on_face(&shape, 0, [1.0, 1.0, 1.0], SearchOptions::default()).unwrap()
        });
        assert!(cf.distance < 1e-8);
        assert!(cf_counts.surface_evals > 0);

        // Open shape rejects signed_distance and clearance_between with structured error codes
        let err_sd = signed_distance(&shape, [1.0, 1.0, 2.0], SearchOptions::default()).unwrap_err();
        assert_eq!(err_sd.code, "model-partial");
        assert!(err_sd.detail_json.contains("\"reason\":\"containment-open-shape\""));

        let err_cl = clearance_between(&shape, &shape, ClearanceOptions::default()).unwrap_err();
        assert_eq!(err_cl.code, "model-partial");
        assert!(err_cl.detail_json.contains("\"reason\":\"clearance-open-shape\""));
    }

    #[test]
    fn error_paths_match_ts_codes_and_reasons() {
        let b = make_box([0.0, 0.0, 0.0], [1.0, 1.0, 1.0]);

        // Bad section plane
        let e1 = section_by_plane(
            &b,
            Plane { origin: [0.0; 3], normal: [0.0; 3] },
            SectionOptions::default(),
        )
        .unwrap_err();
        assert_eq!(e1.code, "model-invalid-argument");
        assert!(e1.detail_json.contains("\"reason\":\"section-plane\""));

        // Bad section resolution
        let e2 = section_by_plane(
            &b,
            Plane { origin: [0.0; 3], normal: [0.0, 0.0, 1.0] },
            SectionOptions { resolution: Some(1), flat_tol: None },
        )
        .unwrap_err();
        assert!(e2.detail_json.contains("\"reason\":\"section-resolution\""));

        // Bad silhouette camera
        let e3 = silhouette(
            &b,
            Camera::Orthographic { direction: [0.0; 3] },
            SilhouetteOptions::default(),
        )
        .unwrap_err();
        assert_eq!(e3.code, "model-invalid-argument");
        assert!(e3.detail_json.contains("\"reason\":\"silhouette-camera\""));

        // Empty piece sets in search_pairs
        let e4 = search_pairs(&[], &[], SearchOptions::default()).unwrap_err();
        assert_eq!(e4.code, "model-invalid-argument");
        assert!(e4.detail_json.contains("\"reason\":\"distance-empty\""));
    }
}
