//! Structural, topological, and geometric validation of an exact [`BrepShape`],
//! matching `@forgeax/engine-modeling`'s `src/brep/validate.ts` verbatim.

use std::collections::{BTreeMap, BTreeSet};

use crate::brep::curves::{curve_point, pcurve_point};
use crate::brep::faces::{coedge_ends, face_loops, loop_signed_area, UV_TOL};
use crate::brep::measure::measure_volume;
use crate::brep::profile::ring_defect;
use crate::brep::structure::{structure_issues, BrepIssue};
use crate::brep::surfaces::surface_point;
use crate::brep::types::{json_quote, BrepDetailCode, BrepShape, PCurve, Surface};
use crate::brep::vec::{dist3, P2};

/// Alias for [`BrepIssue`] / [`crate::brep::structure::StructureIssue`].
pub type ValidationIssue = BrepIssue;

/// Per-shell topological summary; degenerate edges (poles, apexes) are not edges of the surface complex.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ShellTopology {
    pub vertices: usize,
    pub edges: usize,
    pub faces: usize,
    pub euler: i64,
    pub genus: f64,
}

/// Exact solid facts, present only when the [`BrepShape`] validates.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SolidReport {
    pub source: &'static str,
    pub volume: f64,
    /// Present only when a `density` option was supplied.
    pub mass: Option<f64>,
}

/// Optional parameters for [`validate_with_options`].
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct ValidationOptions {
    /// Mass density; must be a finite number above 0.
    pub density: Option<f64>,
}

/// Structural, topological, and geometric validation report for a [`BrepShape`].
#[derive(Debug, Clone, PartialEq)]
pub struct ValidationReport {
    pub ok: bool,
    pub issues: Vec<BrepIssue>,
    /// Per shell; degenerate edges (poles, apexes) are not edges of the surface complex.
    pub shells: Vec<ShellTopology>,
    pub solid: Option<SolidReport>,
}

const SAMPLES: usize = 9;

/// Parameter tolerance for a NURBS pcurve domain against its edge.
const DOMAIN_TOL: f64 = 1e-9;

const ARC_SAMPLES: usize = 24;

fn fmt_json_f64(v: f64) -> String {
    if !v.is_finite() {
        "null".to_string()
    } else if v == 0.0 {
        "0".to_string()
    } else {
        format!("{v}")
    }
}

fn issue_to_json(issue: &BrepIssue) -> String {
    format!(
        "{{\"code\":{},\"message\":{},\"ids\":{{{}}}}}",
        json_quote(issue.code.as_str()),
        json_quote(&issue.message),
        issue.ids_json_fields()
    )
}

impl ShellTopology {
    pub fn to_json(&self) -> String {
        format!(
            "{{\"vertices\":{},\"edges\":{},\"faces\":{},\"euler\":{},\"genus\":{}}}",
            self.vertices,
            self.edges,
            self.faces,
            self.euler,
            fmt_json_f64(self.genus)
        )
    }
}

impl SolidReport {
    pub fn to_json(&self) -> String {
        match self.mass {
            Some(mass) => format!(
                "{{\"source\":{},\"volume\":{},\"mass\":{}}}",
                json_quote(self.source),
                fmt_json_f64(self.volume),
                fmt_json_f64(mass)
            ),
            None => format!(
                "{{\"source\":{},\"volume\":{}}}",
                json_quote(self.source),
                fmt_json_f64(self.volume)
            ),
        }
    }
}

impl ValidationReport {
    /// Serialize matching TypeScript `JSON.stringify(validate(shape, options))` verbatim.
    pub fn to_json(&self) -> String {
        let issues: Vec<String> = self.issues.iter().map(issue_to_json).collect();
        let shells: Vec<String> = self.shells.iter().map(ShellTopology::to_json).collect();
        match &self.solid {
            Some(solid) => format!(
                "{{\"ok\":{},\"issues\":[{}],\"shells\":[{}],\"solid\":{}}}",
                self.ok,
                issues.join(","),
                shells.join(","),
                solid.to_json()
            ),
            None => format!(
                "{{\"ok\":{},\"issues\":[{}],\"shells\":[{}]}}",
                self.ok,
                issues.join(","),
                shells.join(",")
            ),
        }
    }
}

fn push_issue(
    issues: &mut Vec<BrepIssue>,
    code: BrepDetailCode,
    message: impl Into<String>,
    pairs: &[(&'static str, usize)],
) {
    let mut ids = BTreeMap::new();
    for &(k, v) in pairs {
        ids.insert(k, v);
    }
    issues.push(BrepIssue {
        code,
        message: message.into(),
        ids,
    });
}

fn check_tolerance(shape: &BrepShape, issues: &mut Vec<BrepIssue>) {
    for (i, v) in shape.vertices.iter().enumerate() {
        if !(v.tol <= shape.max_tol) {
            push_issue(
                issues,
                BrepDetailCode::TolExceeded,
                "vertex tolerance <= maxTol",
                &[("vertex", i)],
            );
        }
    }
    for (i, e) in shape.edges.iter().enumerate() {
        if !(e.tol <= shape.max_tol) {
            push_issue(
                issues,
                BrepDetailCode::TolExceeded,
                "edge tolerance <= maxTol",
                &[("edge", i)],
            );
        }
    }
}

fn check_edges(shape: &BrepShape, issues: &mut Vec<BrepIssue>) {
    for (i, e) in shape.edges.iter().enumerate() {
        let v0 = &shape.vertices[e.v0];
        let v1 = &shape.vertices[e.v1];
        if e.curve < 0 {
            if e.v0 != e.v1 {
                push_issue(
                    issues,
                    BrepDetailCode::VertexMismatch,
                    "a degenerate edge with one vertex",
                    &[("edge", i)],
                );
            }
            continue;
        }
        let c = &shape.curves[e.curve as usize];
        if dist3(curve_point(c, e.t0), v0.p) > v0.tol.max(e.tol)
            || dist3(curve_point(c, e.t1), v1.p) > v1.tol.max(e.tol)
        {
            push_issue(
                issues,
                BrepDetailCode::VertexMismatch,
                "curve ends at the edge vertices",
                &[("edge", i)],
            );
        }
    }
}

fn face_of_coedge(shape: &BrepShape) -> Vec<Option<usize>> {
    let mut owner = vec![None; shape.coedges.len()];
    for (fi, f) in shape.faces.iter().enumerate() {
        for &l in &f.loops {
            for &c in &shape.loops[l].coedges {
                owner[c] = Some(fi);
            }
        }
    }
    owner
}

fn check_coedge_geometry(
    shape: &BrepShape,
    owner: &[Option<usize>],
    issues: &mut Vec<BrepIssue>,
) {
    for (ci, co) in shape.coedges.iter().enumerate() {
        let Some(fi) = owner[ci] else {
            push_issue(
                issues,
                BrepDetailCode::LoopOpen,
                "every coedge belongs to a face loop",
                &[("coedge", ci)],
            );
            continue;
        };
        let e = &shape.edges[co.edge];
        let surface = &shape.surfaces[shape.faces[fi].surface];
        if let PCurve::Nurbs(nc) = &co.pcurve {
            let lo = nc.knots.get(nc.degree).copied();
            let hi = nc.knots.get(nc.points.len()).copied();
            let domain_ok = match (lo, hi) {
                (Some(lo), Some(hi)) => {
                    (lo - e.t0).abs() <= DOMAIN_TOL && (hi - e.t1).abs() <= DOMAIN_TOL
                }
                _ => false,
            };
            if !domain_ok {
                push_issue(
                    issues,
                    BrepDetailCode::PCurveMismatch,
                    "a NURBS pcurve spans the edge parameter range [t0, t1]",
                    &[("coedge", ci), ("edge", co.edge), ("face", fi)],
                );
                continue;
            }
        }
        let tol = e.tol.max(shape.tol);
        for k in 0..=SAMPLES {
            let t = e.t0 + ((e.t1 - e.t0) * (k as f64)) / (SAMPLES as f64);
            let [u, v] = pcurve_point(&co.pcurve, t);
            let q = surface_point(surface, u, v);
            let target = if e.curve < 0 {
                shape.vertices[e.v0].p
            } else {
                curve_point(&shape.curves[e.curve as usize], t)
            };
            if dist3(q, target) > tol {
                push_issue(
                    issues,
                    BrepDetailCode::PCurveMismatch,
                    "surface(pcurve(t)) = curve(t)",
                    &[("coedge", ci), ("edge", co.edge), ("face", fi)],
                );
                break;
            }
        }
    }
}

fn check_loops(shape: &BrepShape, issues: &mut Vec<BrepIssue>) {
    for (li, lp) in shape.loops.iter().enumerate() {
        let n = lp.coedges.len();
        if n == 0 {
            push_issue(
                issues,
                BrepDetailCode::LoopOpen,
                "a non-empty loop",
                &[("loop", li)],
            );
            continue;
        }
        let mut open = false;
        for k in 0..n {
            if open {
                break;
            }
            let a = &shape.coedges[lp.coedges[k]];
            let b = &shape.coedges[lp.coedges[(k + 1) % n]];
            let ea = &shape.edges[a.edge];
            let eb = &shape.edges[b.edge];
            let end_vertex = if a.reversed { ea.v0 } else { ea.v1 };
            let start_vertex = if b.reversed { eb.v1 } else { eb.v0 };
            if end_vertex != start_vertex {
                let d = dist3(shape.vertices[end_vertex].p, shape.vertices[start_vertex].p);
                if d > shape.max_tol {
                    open = true;
                }
            }
            let ue = coedge_ends(ea, a).end;
            let us = coedge_ends(eb, b).start;
            if (ue[0] - us[0]).abs() > UV_TOL || (ue[1] - us[1]).abs() > UV_TOL {
                open = true;
            }
        }
        if open {
            push_issue(
                issues,
                BrepDetailCode::LoopOpen,
                "coedges head to tail in 3D and in (u, v)",
                &[("loop", li)],
            );
            continue;
        }
        let area = loop_signed_area(shape, &lp.coedges);
        if if lp.outer { !(area > 0.0) } else { !(area < 0.0) } {
            push_issue(
                issues,
                BrepDetailCode::Orientation,
                if lp.outer {
                    "outer loop counter-clockwise"
                } else {
                    "inner loop clockwise"
                },
                &[("loop", li)],
            );
        }
    }
}

/// A loop of a planar face as a closed polygon in `(u, v)`: line ends, circle/NURBS arcs sampled;
/// degenerate edges skipped.
fn planar_ring(shape: &BrepShape, coedges: &[usize]) -> Vec<P2> {
    let mut ring: Vec<P2> = Vec::new();
    for &c in coedges {
        let co = &shape.coedges[c];
        let e = &shape.edges[co.edge];
        if e.curve < 0 {
            continue;
        }
        let ta = if co.reversed { e.t1 } else { e.t0 };
        let tb = if co.reversed { e.t0 } else { e.t1 };
        let n = if matches!(co.pcurve, PCurve::Line { .. }) {
            1
        } else {
            ARC_SAMPLES
        };
        for k in 0..n {
            ring.push(pcurve_point(
                &co.pcurve,
                ta + ((tb - ta) * (k as f64)) / (n as f64),
            ));
        }
    }
    ring
}

/// A planar face's loops must not cross or touch each other or themselves, and holes must nest in the outer loop.
fn check_planar_faces(shape: &BrepShape, issues: &mut Vec<BrepIssue>) {
    for (fi, f) in shape.faces.iter().enumerate() {
        if !matches!(shape.surfaces[f.surface], Surface::Plane { .. }) {
            continue;
        }
        let loops = face_loops(shape, fi);
        let mut rings: Vec<Vec<P2>> = Vec::with_capacity(1 + loops.holes.len());
        rings.push(planar_ring(shape, &loops.outer));
        for hole in &loops.holes {
            rings.push(planar_ring(shape, hole));
        }
        if rings.iter().any(|r| r.len() < 3) {
            continue;
        }
        if let Some(defect) = ring_defect(&rings, shape.tol, "face loop") {
            push_issue(
                issues,
                BrepDetailCode::SelfIntersection,
                defect.expected,
                &[("face", fi)],
            );
        }
    }
}

fn check_edge_uses(shape: &BrepShape, owner: &[Option<usize>], issues: &mut Vec<BrepIssue>) {
    let mut uses: Vec<Vec<bool>> = vec![Vec::new(); shape.edges.len()];
    for (ci, co) in shape.coedges.iter().enumerate() {
        let Some(fi) = owner[ci] else {
            continue;
        };
        uses[co.edge].push(co.reversed != shape.faces[fi].reversed);
    }
    for (i, e) in shape.edges.iter().enumerate() {
        let u = &uses[i];
        let degenerate = e.curve < 0;
        let wanted = if degenerate { 1 } else { 2 };
        if u.len() != wanted || (!degenerate && u[0] == u[1]) {
            push_issue(
                issues,
                BrepDetailCode::EdgeUse,
                if degenerate {
                    "a degenerate edge used once"
                } else {
                    "an edge used by two faces in opposite senses"
                },
                &[("edge", i), ("uses", u.len())],
            );
        }
    }
}

fn topology(shape: &BrepShape) -> Vec<ShellTopology> {
    shape
        .shells
        .iter()
        .map(|s| {
            let mut vs: BTreeSet<usize> = BTreeSet::new();
            let mut es: BTreeSet<usize> = BTreeSet::new();
            let mut holes: usize = 0;
            for &f in &s.faces {
                for &l in &shape.faces[f].loops {
                    let lp = &shape.loops[l];
                    if !lp.outer {
                        holes += 1;
                    }
                    for &c in &lp.coedges {
                        let co = &shape.coedges[c];
                        let e = &shape.edges[co.edge];
                        vs.insert(e.v0);
                        vs.insert(e.v1);
                        if e.curve >= 0 {
                            es.insert(co.edge);
                        }
                    }
                }
            }
            let euler =
                (vs.len() as i64) - (es.len() as i64) + (s.faces.len() as i64) - (holes as i64);
            ShellTopology {
                vertices: vs.len(),
                edges: es.len(),
                faces: s.faces.len(),
                euler,
                genus: (2.0 - (euler as f64)) / 2.0,
            }
        })
        .collect()
}

/// Structural, topological, and geometric consistency of a [`BrepShape`]; never panics.
pub fn validate(shape: &BrepShape) -> ValidationReport {
    validate_with_options(shape, ValidationOptions::default())
}

/// Structural, topological, and geometric consistency of a [`BrepShape`] with optional density
/// for exact mass calculation; never panics.
pub fn validate_with_options(
    shape: &BrepShape,
    options: ValidationOptions,
) -> ValidationReport {
    if let Some(density) = options.density {
        if !(density.is_finite() && density > 0.0) {
            return ValidationReport {
                ok: false,
                issues: vec![BrepIssue {
                    code: BrepDetailCode::BadArgument,
                    message: "a finite density above 0".to_string(),
                    ids: BTreeMap::new(),
                }],
                shells: Vec::new(),
                solid: None,
            };
        }
    }
    let mut issues = structure_issues(shape);
    if !issues.is_empty() {
        return ValidationReport {
            ok: false,
            issues,
            shells: Vec::new(),
            solid: None,
        };
    }
    check_tolerance(shape, &mut issues);
    check_edges(shape, &mut issues);
    let owner = face_of_coedge(shape);
    check_coedge_geometry(shape, &owner, &mut issues);
    check_loops(shape, &mut issues);
    check_planar_faces(shape, &mut issues);
    check_edge_uses(shape, &owner, &mut issues);
    let mut solid: Option<SolidReport> = None;
    if issues.is_empty() {
        if let Ok(m) = measure_volume(shape) {
            for (i, &v) in m.shells.iter().enumerate() {
                if !(v > 0.0) {
                    push_issue(
                        &mut issues,
                        BrepDetailCode::Orientation,
                        "a shell with positive enclosed volume",
                        &[("shell", i)],
                    );
                }
            }
            if issues.is_empty() {
                let volume = m.volume;
                solid = Some(SolidReport {
                    source: "exact",
                    volume,
                    mass: options.density.map(|d| volume * d),
                });
            }
        }
    }
    ValidationReport {
        ok: issues.is_empty(),
        issues,
        shells: topology(shape),
        solid,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::measure::measure;
    use crate::brep::measure::test_fixtures::*;
    use crate::brep::types::{Coedge, PCurve};

    #[test]
    fn validates_closed_primitives_and_reports_exact_topology_and_solid() {
        let cases: [(&str, BrepShape, i64, f64); 5] = [
            ("box", make_box(2.0, 3.0, 4.0, [0.0; 3], "b", "body"), 2, 0.0),
            ("cylinder", make_cylinder(1.5, 2.5, 0.0), 2, 0.0),
            ("sphere", make_sphere(2.0), 2, 0.0),
            ("torus", make_torus(3.0, 0.5), 0, 1.0),
            ("box_with_bore", make_box_with_bore(0.35), 0, 1.0),
        ];
        for (name, shape, expected_euler, expected_genus) in cases {
            let report = validate(&shape);
            assert!(report.ok, "{name} issues: {:?}", report.issues);
            assert!(report.issues.is_empty());
            assert_eq!(report.shells.len(), 1);
            assert_eq!(report.shells[0].euler, expected_euler, "{name} euler");
            assert_eq!(report.shells[0].genus, expected_genus, "{name} genus");
            let solid = report.solid.expect("solid present");
            assert_eq!(solid.source, "exact");
            assert_eq!(solid.volume.to_bits(), measure(&shape).unwrap().volume.to_bits());
            assert!(solid.mass.is_none());

            let with_mass =
                validate_with_options(&shape, ValidationOptions { density: Some(2700.0) });
            assert!(with_mass.ok);
            let m = with_mass.solid.unwrap().mass.unwrap();
            assert!((m - solid.volume * 2700.0).abs() < 1e-9);
        }
    }

    #[test]
    fn rejects_invalid_density_and_reports_no_solid() {
        let b = make_box(1.0, 1.0, 1.0, [0.0; 3], "b", "body");
        for density in [0.0, -1.0, f64::NAN, f64::INFINITY] {
            let r = validate_with_options(
                &b,
                ValidationOptions {
                    density: Some(density),
                },
            );
            assert!(!r.ok);
            assert!(r.solid.is_none());
            assert_eq!(r.issues[0].code, BrepDetailCode::BadArgument);
        }
    }

    #[test]
    fn catches_inverted_shell_vertex_mismatch_pcurve_mismatch_open_and_non_manifold() {
        // 1. Inverted box (all faces reversed => negative volume)
        let mut inv = make_box(2.0, 2.0, 2.0, [0.0; 3], "b", "body");
        for f in &mut inv.faces {
            f.reversed = !f.reversed;
        }
        let r_inv = validate(&inv);
        assert!(!r_inv.ok);
        assert!(r_inv.solid.is_none());
        assert!(r_inv
            .issues
            .iter()
            .any(|i| i.code == BrepDetailCode::Orientation
                && i.message == "a shell with positive enclosed volume"));

        // 2. Vertex moved by 1e-3 => brep-vertex-mismatch
        let mut vm = make_box(2.0, 3.0, 4.0, [0.0; 3], "b", "body");
        vm.vertices[0].p[0] += 1e-3;
        let r_vm = validate(&vm);
        assert!(!r_vm.ok);
        assert!(r_vm
            .issues
            .iter()
            .any(|i| i.code == BrepDetailCode::VertexMismatch));

        // 3. Tolerance exceeded
        let mut te = make_box(1.0, 1.0, 1.0, [0.0; 3], "b", "body");
        te.vertices[0].tol = 1.0;
        let r_te = validate(&te);
        assert!(!r_te.ok);
        assert!(r_te
            .issues
            .iter()
            .any(|i| i.code == BrepDetailCode::TolExceeded));

        // 4. Interior pcurve mismatch on cylinder rim
        let mut pm = make_cylinder(1.0, 2.0, 0.0);
        if let PCurve::Line { ref mut d, .. } = pm.coedges[0].pcurve {
            d[0] = -1.0;
        }
        let r_pm = validate(&pm);
        assert!(!r_pm.ok);
        assert!(r_pm
            .issues
            .iter()
            .any(|i| i.code == BrepDetailCode::PCurveMismatch));

        // 5. Open shell (two-face tangent patch has boundary edges)
        let open = make_tangent_plane_cylinder_join(0.5);
        let r_open = validate(&open);
        assert!(!r_open.ok);
        assert!(r_open
            .issues
            .iter()
            .any(|i| i.code == BrepDetailCode::EdgeUse));

        // 6. Self-intersecting planar face: slide bore hole outside the top face outline
        let mut si = make_box_with_bore(0.35);
        // Coedge 24 is top hole circle on pz
        if let PCurve::Circle { ref mut c, .. } = si.coedges[24].pcurve {
            c[0] += 5.0;
        }
        let r_si = validate(&si);
        assert!(!r_si.ok);
        assert!(r_si
            .issues
            .iter()
            .any(|i| i.code == BrepDetailCode::SelfIntersection));

        // 7. Non-manifold / orphaned coedge
        let mut orphan = make_box(1.0, 1.0, 1.0, [0.0; 3], "b", "body");
        orphan.coedges.push(Coedge {
            edge: 0,
            reversed: false,
            pcurve: PCurve::Line {
                o: [0.0, 0.0],
                d: [1.0, 0.0],
            },
        });
        let r_or = validate(&orphan);
        assert!(!r_or.ok);
        assert!(r_or
            .issues
            .iter()
            .any(|i| i.code == BrepDetailCode::LoopOpen));
    }

    #[test]
    fn json_serialization_matches_ts_schema_verbatim() {
        let b = make_box(2.0, 3.0, 4.0, [0.0; 3], "b", "body");
        let r = validate(&b);
        assert_eq!(
            r.to_json(),
            "{\"ok\":true,\"issues\":[],\"shells\":[{\"vertices\":8,\"edges\":12,\"faces\":6,\"euler\":2,\"genus\":0}],\"solid\":{\"source\":\"exact\",\"volume\":24}}"
        );
        let r_mass = validate_with_options(&b, ValidationOptions { density: Some(2.0) });
        assert_eq!(
            r_mass.to_json(),
            "{\"ok\":true,\"issues\":[],\"shells\":[{\"vertices\":8,\"edges\":12,\"faces\":6,\"euler\":2,\"genus\":0}],\"solid\":{\"source\":\"exact\",\"volume\":24,\"mass\":48}}"
        );
    }
}
