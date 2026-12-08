//! Structural validation of an indexed [`BrepShape`]: field sanity, finiteness, tolerances,
//! orthonormal frames, NURBS validity, index bounds, and topological ownership,
//! matching `@forgeax/engine-modeling`'s `src/brep/structure.ts`.

use std::collections::BTreeMap;

use crate::brep::ops::bump_finite_checks;
use crate::brep::surfaces::frame_defect;
use crate::brep::tolerance::TOL_FLOOR;
use crate::brep::types::{
    brep_err, BrepDetailCode, BrepShape, Curve, Frame, PCurve, Surface, BREP_LIMITS_EDGES,
    BREP_LIMITS_FACES, DEGENERATE_CURVE,
};
use crate::nurbs::basis::{check_curve, check_surface};
use crate::nurbs::types::{NurbsCurve, NurbsSurface};
use crate::ops::bevel_full::BevelError;

/// One structural or topological validity issue on a [`BrepShape`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StructureIssue {
    pub code: BrepDetailCode,
    pub message: String,
    pub ids: BTreeMap<&'static str, usize>,
}

/// Alias matching TypeScript `BrepIssue`.
pub type BrepIssue = StructureIssue;

impl StructureIssue {
    /// Format `ids` as comma-separated JSON key-value pairs in deterministic sorted-key order.
    pub fn ids_json_fields(&self) -> String {
        let mut out = String::new();
        for (i, (k, v)) in self.ids.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            out.push_str(&format!("\"{k}\":{v}"));
        }
        out
    }

    /// Convert this issue into a structured `BevelError` carrying `"brep"` and hint.
    pub fn to_error(&self) -> BevelError {
        let fields = self.ids_json_fields();
        let extra = if fields.is_empty() {
            None
        } else {
            Some(fields.as_str())
        };
        brep_err(self.code, self.message.clone(), extra)
    }
}

#[inline]
fn check_f64(v: f64) -> bool {
    bump_finite_checks(1);
    !v.is_finite()
}

#[inline]
fn check_int_finite() -> bool {
    bump_finite_checks(1);
    false
}

#[inline]
fn check_p3(p: &[f64; 3]) -> bool {
    check_f64(p[0]) || check_f64(p[1]) || check_f64(p[2])
}

#[inline]
fn check_p2(p: &[f64; 2]) -> bool {
    check_f64(p[0]) || check_f64(p[1])
}

fn check_frame_finite(f: &Frame) -> bool {
    check_p3(&f.o) || check_p3(&f.x) || check_p3(&f.y) || check_p3(&f.z)
}

fn check_nurbs_curve_finite(c: &NurbsCurve) -> bool {
    if check_int_finite() {
        return true;
    }
    for p in &c.points {
        if check_p3(p) {
            return true;
        }
    }
    if let Some(ws) = &c.weights {
        for &w in ws {
            if check_f64(w) {
                return true;
            }
        }
    }
    for &k in &c.knots {
        if check_f64(k) {
            return true;
        }
    }
    false
}

fn check_nurbs_surface_finite(s: &NurbsSurface) -> bool {
    if check_int_finite() || check_int_finite() {
        return true;
    }
    for p in &s.points {
        if check_p3(p) {
            return true;
        }
    }
    if let Some(ws) = &s.weights {
        for &w in ws {
            if check_f64(w) {
                return true;
            }
        }
    }
    for &k in &s.knots_u {
        if check_f64(k) {
            return true;
        }
    }
    for &k in &s.knots_v {
        if check_f64(k) {
            return true;
        }
    }
    false
}

fn vertices_have_non_finite(shape: &BrepShape) -> bool {
    for v in &shape.vertices {
        if check_p3(&v.p) || check_f64(v.tol) {
            return true;
        }
    }
    false
}

fn curves_have_non_finite(shape: &BrepShape) -> bool {
    for c in &shape.curves {
        let non_finite = match c {
            Curve::Line { o, d } => check_p3(o) || check_p3(d),
            Curve::Circle { frame, radius } => check_frame_finite(frame) || check_f64(*radius),
            Curve::Ellipse { frame, a, b } => {
                check_frame_finite(frame) || check_f64(*a) || check_f64(*b)
            }
            Curve::Nurbs(nc) => check_nurbs_curve_finite(nc),
        };
        if non_finite {
            return true;
        }
    }
    false
}

fn surfaces_have_non_finite(shape: &BrepShape) -> bool {
    for s in &shape.surfaces {
        let non_finite = match s {
            Surface::Plane { frame } => check_frame_finite(frame),
            Surface::Cylinder { frame, radius } | Surface::Sphere { frame, radius } => {
                check_frame_finite(frame) || check_f64(*radius)
            }
            Surface::Cone {
                frame,
                radius,
                half_angle,
            } => check_frame_finite(frame) || check_f64(*radius) || check_f64(*half_angle),
            Surface::Torus {
                frame,
                major,
                minor,
            } => check_frame_finite(frame) || check_f64(*major) || check_f64(*minor),
            Surface::Nurbs(ns) => check_nurbs_surface_finite(ns),
        };
        if non_finite {
            return true;
        }
    }
    false
}

fn edges_have_non_finite(shape: &BrepShape) -> bool {
    for e in &shape.edges {
        if check_int_finite()
            || check_f64(e.t0)
            || check_f64(e.t1)
            || check_int_finite()
            || check_int_finite()
            || check_f64(e.tol)
        {
            return true;
        }
    }
    false
}

fn coedges_have_non_finite(shape: &BrepShape) -> bool {
    for c in &shape.coedges {
        if check_int_finite() {
            return true;
        }
        let non_finite = match &c.pcurve {
            PCurve::Line { o, d } => check_p2(o) || check_p2(d),
            PCurve::Circle { c, r, phase, .. } => {
                check_p2(c) || check_f64(*r) || check_f64(*phase) || check_int_finite()
            }
            PCurve::Nurbs(nc) => check_nurbs_curve_finite(nc),
        };
        if non_finite {
            return true;
        }
    }
    false
}

fn push_issue(
    issues: &mut Vec<StructureIssue>,
    code: BrepDetailCode,
    message: impl Into<String>,
    pairs: &[(&'static str, usize)],
) {
    let mut ids = BTreeMap::new();
    for &(k, v) in pairs {
        ids.insert(k, v);
    }
    issues.push(StructureIssue {
        code,
        message: message.into(),
        ids,
    });
}

fn check_fields(shape: &BrepShape, issues: &mut Vec<StructureIssue>) {
    if !(shape.tol.is_finite() && shape.max_tol.is_finite())
        || shape.tol < TOL_FLOOR
        || shape.max_tol < shape.tol
    {
        push_issue(
            issues,
            BrepDetailCode::BadArgument,
            "finite tol >= 1e-9 and maxTol >= tol",
            &[],
        );
    }
    if shape.shells.is_empty() {
        push_issue(issues, BrepDetailCode::BadArgument, "at least one shell", &[]);
    }
    if vertices_have_non_finite(shape) {
        push_issue(
            issues,
            BrepDetailCode::BadArgument,
            "finite vertex coordinates and tolerances",
            &[],
        );
    }
    if curves_have_non_finite(shape) {
        push_issue(
            issues,
            BrepDetailCode::BadArgument,
            "finite curve parameters",
            &[],
        );
    }
    if surfaces_have_non_finite(shape) {
        push_issue(
            issues,
            BrepDetailCode::BadArgument,
            "finite surface parameters",
            &[],
        );
    }
    if edges_have_non_finite(shape) {
        push_issue(
            issues,
            BrepDetailCode::BadArgument,
            "finite edge parameters",
            &[],
        );
    }
    if coedges_have_non_finite(shape) {
        push_issue(
            issues,
            BrepDetailCode::BadArgument,
            "finite pcurve parameters",
            &[],
        );
    }

    for (i, v) in shape.vertices.iter().enumerate() {
        if !(v.tol >= 0.0) {
            push_issue(issues, BrepDetailCode::BadArgument, "vertex p and tol", &[("vertex", i)]);
        }
    }
    for (i, e) in shape.edges.iter().enumerate() {
        if !(e.tol >= 0.0) {
            push_issue(issues, BrepDetailCode::BadArgument, "edge tol", &[("edge", i)]);
        }
    }
    for (i, surface) in shape.surfaces.iter().enumerate() {
        match surface {
            Surface::Nurbs(ns) => {
                if check_surface(ns).is_err() {
                    push_issue(
                        issues,
                        BrepDetailCode::BadArgument,
                        "a valid NURBS surface",
                        &[("surface", i)],
                    );
                }
            }
            _ => {
                if let Some(frame) = surface.frame() {
                    if let Some(defect) = frame_defect(frame) {
                        push_issue(
                            issues,
                            BrepDetailCode::BadArgument,
                            format!("surface frame is right-handed orthonormal ({defect})"),
                            &[("surface", i)],
                        );
                    }
                }
            }
        }
    }
    for (i, curve) in shape.curves.iter().enumerate() {
        match curve {
            Curve::Circle { frame, .. } | Curve::Ellipse { frame, .. } => {
                if let Some(defect) = frame_defect(frame) {
                    push_issue(
                        issues,
                        BrepDetailCode::BadArgument,
                        format!("curve frame is right-handed orthonormal ({defect})"),
                        &[("curve", i)],
                    );
                }
            }
            Curve::Nurbs(nc) => {
                if check_curve(nc).is_err() {
                    push_issue(
                        issues,
                        BrepDetailCode::BadArgument,
                        "a valid NURBS curve",
                        &[("curve", i)],
                    );
                }
            }
            Curve::Line { .. } => {}
        }
    }
    for (i, coedge) in shape.coedges.iter().enumerate() {
        match &coedge.pcurve {
            PCurve::Nurbs(nc) => {
                if check_curve(nc).is_err() {
                    push_issue(
                        issues,
                        BrepDetailCode::BadArgument,
                        "a valid NURBS pcurve",
                        &[("coedge", i)],
                    );
                }
            }
            PCurve::Circle { dir, .. } => {
                if *dir != 1 && *dir != -1 {
                    push_issue(
                        issues,
                        BrepDetailCode::BadArgument,
                        "circle pcurve dir is 1 or -1",
                        &[("coedge", i)],
                    );
                }
            }
            PCurve::Line { .. } => {}
        }
    }
}

fn check_indices(shape: &BrepShape, issues: &mut Vec<StructureIssue>) {
    for (i, e) in shape.edges.iter().enumerate() {
        let curve_ok = e.curve == DEGENERATE_CURVE
            || (e.curve >= 0 && (e.curve as usize) < shape.curves.len());
        if !curve_ok || e.v0 >= shape.vertices.len() || e.v1 >= shape.vertices.len() {
            push_issue(
                issues,
                BrepDetailCode::IndexRange,
                "edge indices inside their arrays",
                &[("edge", i)],
            );
        }
    }
    for (i, c) in shape.coedges.iter().enumerate() {
        if c.edge >= shape.edges.len() {
            push_issue(
                issues,
                BrepDetailCode::IndexRange,
                "coedge edge inside the edge array",
                &[("coedge", i)],
            );
        }
    }
    for (i, l) in shape.loops.iter().enumerate() {
        if l.coedges.iter().any(|&c| c >= shape.coedges.len()) {
            push_issue(
                issues,
                BrepDetailCode::IndexRange,
                "loop coedges inside the coedge array",
                &[("loop", i)],
            );
        }
    }
    for (i, f) in shape.faces.iter().enumerate() {
        if f.surface >= shape.surfaces.len()
            || f.loops.iter().any(|&l| l >= shape.loops.len())
        {
            push_issue(
                issues,
                BrepDetailCode::IndexRange,
                "face surface and loops inside their arrays",
                &[("face", i)],
            );
        }
    }
    for (i, s) in shape.shells.iter().enumerate() {
        if s.faces.iter().any(|&f| f >= shape.faces.len()) {
            push_issue(
                issues,
                BrepDetailCode::IndexRange,
                "shell faces inside the face array",
                &[("shell", i)],
            );
        }
    }
}

fn check_ownership(shape: &BrepShape, issues: &mut Vec<StructureIssue>) {
    let mut in_shell = vec![0usize; shape.faces.len()];
    for s in &shape.shells {
        for &f in &s.faces {
            in_shell[f] += 1;
        }
    }
    for (face, &n) in in_shell.iter().enumerate() {
        if n != 1 {
            push_issue(
                issues,
                BrepDetailCode::EdgeUse,
                "every face in exactly one shell",
                &[("face", face), ("shells", n)],
            );
        }
    }

    let mut loop_uses = vec![0usize; shape.loops.len()];
    for (face, f) in shape.faces.iter().enumerate() {
        let mut outer = 0usize;
        for &l in &f.loops {
            loop_uses[l] += 1;
            if shape.loops[l].outer {
                outer += 1;
            }
        }
        if outer != 1 {
            push_issue(
                issues,
                BrepDetailCode::Orientation,
                "exactly one outer loop per face",
                &[("face", face), ("outer", outer)],
            );
        }
    }
    for (loop_idx, &n) in loop_uses.iter().enumerate() {
        if n != 1 {
            push_issue(
                issues,
                BrepDetailCode::LoopOpen,
                "every loop used by exactly one face",
                &[("loop", loop_idx), ("uses", n)],
            );
        }
    }

    let mut coedge_uses = vec![0usize; shape.coedges.len()];
    for l in &shape.loops {
        for &c in &l.coedges {
            coedge_uses[c] += 1;
        }
    }
    for (coedge, &n) in coedge_uses.iter().enumerate() {
        if n > 1 {
            push_issue(
                issues,
                BrepDetailCode::EdgeUse,
                "every coedge in at most one loop",
                &[("coedge", coedge), ("uses", n)],
            );
        }
    }
}

/// Fields, indices, and ownership: what every consumer indexes into without guarding.
pub fn structure_issues(shape: &BrepShape) -> Vec<StructureIssue> {
    let mut issues = Vec::new();
    check_fields(shape, &mut issues);
    if !issues.is_empty() {
        return issues;
    }
    check_indices(shape, &mut issues);
    if !issues.is_empty() {
        return issues;
    }
    check_ownership(shape, &mut issues);
    issues
}

/// The first structural issue as a `BevelError`, or `None` when the shape is safe to index.
pub fn structure_error(shape: &BrepShape) -> Option<BevelError> {
    structure_issues(shape).first().map(StructureIssue::to_error)
}

/// Check session work-budget limits (`BREP_LIMITS_FACES`, `BREP_LIMITS_EDGES`).
pub fn check_brep_limits(shape: &BrepShape) -> Result<(), BevelError> {
    if shape.faces.len() > BREP_LIMITS_FACES || shape.edges.len() > BREP_LIMITS_EDGES {
        return Err(BevelError {
            code: "model-work-budget",
            message: format!(
                "shape within BREP_LIMITS (faces <= {BREP_LIMITS_FACES}, edges <= {BREP_LIMITS_EDGES})"
            ),
            detail_json: format!(
                "{{\"faces\":{},\"edges\":{},\"maxFaces\":{BREP_LIMITS_FACES},\"maxEdges\":{BREP_LIMITS_EDGES}}}",
                shape.faces.len(),
                shape.edges.len()
            ),
            hint: Some(
                "reduce face/edge count or simplify the profile before keeping the shape in a session"
                    .to_string(),
            ),
        });
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::ops::count_ops;
    use crate::brep::surfaces::make_frame;
    use crate::brep::types::{Coedge, Edge, Face, Loop, Shell, Vertex};

    fn valid_single_face_shape() -> BrepShape {
        let frame = make_frame([0.0; 3], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0]));
        BrepShape {
            tol: 1e-6,
            max_tol: 1e-4,
            vertices: vec![
                Vertex { p: [0.0, 0.0, 0.0], tol: 1e-6 },
                Vertex { p: [1.0, 0.0, 0.0], tol: 1e-6 },
                Vertex { p: [0.0, 1.0, 0.0], tol: 1e-6 },
            ],
            curves: vec![
                Curve::Line { o: [0.0, 0.0, 0.0], d: [1.0, 0.0, 0.0] },
                Curve::Line { o: [1.0, 0.0, 0.0], d: [-0.7071067811865476, 0.7071067811865476, 0.0] },
                Curve::Line { o: [0.0, 1.0, 0.0], d: [0.0, -1.0, 0.0] },
            ],
            surfaces: vec![Surface::Plane { frame }],
            edges: vec![
                Edge { curve: 0, t0: 0.0, t1: 1.0, v0: 0, v1: 1, tol: 1e-6 },
                Edge { curve: 1, t0: 0.0, t1: 2.0_f64.sqrt(), v0: 1, v1: 2, tol: 1e-6 },
                Edge { curve: 2, t0: 0.0, t1: 1.0, v0: 2, v1: 0, tol: 1e-6 },
            ],
            coedges: vec![
                Coedge { edge: 0, reversed: false, pcurve: PCurve::Line { o: [0.0, 0.0], d: [1.0, 0.0] } },
                Coedge { edge: 1, reversed: false, pcurve: PCurve::Line { o: [1.0, 0.0], d: [-0.7071067811865476, 0.7071067811865476] } },
                Coedge { edge: 2, reversed: false, pcurve: PCurve::Line { o: [0.0, 1.0], d: [0.0, -1.0] } },
            ],
            loops: vec![Loop { coedges: vec![0, 1, 2], outer: true }],
            faces: vec![Face {
                surface: 0,
                loops: vec![0],
                reversed: false,
                label: "tri".to_string(),
                role: "cap".to_string(),
            }],
            shells: vec![Shell { faces: vec![0] }],
        }
    }

    #[test]
    fn valid_shape_passes_and_tallies_finite_checks() {
        let shape = valid_single_face_shape();
        let (issues, counts) = count_ops(|| structure_issues(&shape));
        assert!(issues.is_empty());
        assert!(counts.finite_checks > 50);
        assert!(structure_error(&shape).is_none());
        assert!(check_brep_limits(&shape).is_ok());
    }

    #[test]
    fn catches_tolerance_frame_nurbs_index_and_ownership_defects() {
        // Bad tolerance
        let mut s = valid_single_face_shape();
        s.tol = 1e-12;
        let err = structure_error(&s).unwrap();
        assert_eq!(err.code, "model-invalid-argument");
        assert!(err.detail_json.contains("\"brep\":\"brep-bad-argument\""));

        // Non-finite vertex
        let mut s = valid_single_face_shape();
        s.vertices[0].p[1] = f64::NAN;
        assert_eq!(structure_issues(&s)[0].code, BrepDetailCode::BadArgument);

        // Left-handed frame
        let mut s = valid_single_face_shape();
        if let Surface::Plane { ref mut frame } = s.surfaces[0] {
            frame.z = [0.0, 0.0, -1.0];
        }
        assert!(structure_issues(&s)[0].message.contains("left-handed"));

        // Invalid NURBS pcurve
        let mut s = valid_single_face_shape();
        s.coedges[0].pcurve = PCurve::Nurbs(NurbsCurve {
            degree: 2,
            points: vec![[0.0; 3]; 3],
            weights: Some(vec![1.0, -1.0, 1.0]),
            knots: vec![0.0, 0.0, 0.0, 1.0, 1.0, 1.0],
        });
        assert_eq!(structure_issues(&s)[0].message, "a valid NURBS pcurve");

        // Out-of-range face surface index
        let mut s = valid_single_face_shape();
        s.faces[0].surface = 99;
        let err = structure_error(&s).unwrap();
        assert_eq!(err.code, "model-precondition");
        assert!(err.detail_json.contains("\"brep\":\"brep-index-range\""));
        assert!(err.detail_json.contains("\"face\":0"));

        // Ownership: missing outer loop
        let mut s = valid_single_face_shape();
        s.loops[0].outer = false;
        assert_eq!(structure_issues(&s)[0].code, BrepDetailCode::Orientation);

        // Ownership: face in 2 shells
        let mut s = valid_single_face_shape();
        s.shells.push(Shell { faces: vec![0] });
        assert_eq!(structure_issues(&s)[0].code, BrepDetailCode::EdgeUse);
    }
}
