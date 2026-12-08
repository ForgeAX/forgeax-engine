//! Quad-dominant triangle pairing remesher with feature preservation and certified verification.
//!
//! Matches `packages/modeling/src/quad/remesh.ts` including precondition checks, attribute/channel/bend/
//! convexity/planarity eligibility gates, deterministic greedy pairing, canonical compaction, provenance,
//! and post-remesh certified feature deviation verification (`feature-off-mesh` vs `feature-outside-selection`).

use std::collections::BTreeSet;
use std::f64::consts::PI;

use crate::dmath::cos;
use crate::mesh::geom::{cross, dot, face_normal, sub, Vec3};
use crate::mesh::rewrite::{rewrite_faces, CornerSource, FaceRewrite};
use crate::mesh::{CornerChannelKind, EditMesh, NONE};
use crate::ops::bevel_full::BevelError;
use crate::query::export_mesh::compact_edit_mesh;

use super::features::{
    constraint_segments, feature_deviation, protected_edges, FeatureConstraint,
    FeatureDeviationEntry,
};
use super::quality::{quality_of, QuadQuality};

pub const DEFAULT_SHARP: f64 = 30.0;
pub const DEFAULT_ANGLE: f64 = 15.0;
pub const DEFAULT_PLANARITY: f64 = 0.02;
const STRAIGHT_CORNER: f64 = -0.9848;

/// Options controlling `quad_remesh`.
#[derive(Debug, Clone)]
pub struct QuadRemeshOptions {
    pub constraints: Vec<FeatureConstraint>,
    /// Dihedral angle in degrees above which an input edge is a sharp feature (default 30).
    pub sharp_degrees: f64,
    /// Largest angle in degrees between the two triangle normals of a pair (default 15).
    pub max_angle: f64,
    /// Largest pair planarity over the longer diagonal (default 0.02).
    pub max_planarity: f64,
}

impl Default for QuadRemeshOptions {
    fn default() -> Self {
        Self {
            constraints: Vec::new(),
            sharp_degrees: DEFAULT_SHARP,
            max_angle: DEFAULT_ANGLE,
            max_planarity: DEFAULT_PLANARITY,
        }
    }
}

/// Origin category of one output face in the selected region.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QuadFaceKind {
    /// A selected triangle pair merged into one quad.
    Quad,
    /// A selected triangle no partner paired.
    Residual,
    /// A selected non-triangle carried unchanged, never a triangle left over.
    Passthrough,
}

impl QuadFaceKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Quad => "quad",
            Self::Residual => "residual",
            Self::Passthrough => "passthrough",
        }
    }
}

/// Mapping from a compacted output face back to its source input face(s).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QuadFaceProvenance {
    /// Output face id after compaction.
    pub face: i32,
    /// Input face ids this output face came from: two for a quad pair, one otherwise.
    pub sources: Vec<i32>,
    pub kind: QuadFaceKind,
}

/// Per-constraint deviation report attached to `QuadRemeshReport`.
#[derive(Debug, Clone, PartialEq)]
pub struct QuadRemeshFeatureDeviation {
    pub max: f64,
    pub by_constraint: Vec<(String, FeatureDeviationEntry)>,
}

/// Quality, deviation, and residual summary of a `quad_remesh` run.
#[derive(Debug, Clone, PartialEq)]
pub struct QuadRemeshReport {
    pub quality: QuadQuality,
    pub feature_deviation: QuadRemeshFeatureDeviation,
    pub unresolved_features: Vec<String>,
    /// Selected triangles left unpaired: no partner passed the pairing gates. Input quads and n-gons are not counted.
    pub residual_triangles: usize,
    pub scope: &'static str,
    pub measured_faces: usize,
}

/// Successful output of `quad_remesh`.
#[derive(Clone)]
pub struct QuadRemeshResult {
    pub mesh: EditMesh,
    pub provenance: Vec<QuadFaceProvenance>,
    pub report: QuadRemeshReport,
}

struct Candidate {
    score: f64,
    edge: i32,
    f: i32,
    g: i32,
    loop_corners: Vec<CornerSource>,
}

fn fmt_json_f64(v: f64) -> String {
    if v.is_finite() {
        format!("{v}")
    } else {
        "null".to_string()
    }
}

fn json_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\x08' => out.push_str("\\b"),
            '\x0c' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                out.push_str(&format!("\\u{:04x}", c as u32));
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn invalid_arg(message: &str, detail_json: String, hint: Option<&str>) -> BevelError {
    BevelError {
        code: "model-invalid-argument",
        message: message.to_string(),
        detail_json,
        hint: hint.map(str::to_string),
    }
}

/// Distance between the diagonal lines `ac` and `bd` of quad `abcd`, over the longer diagonal.
pub fn quad_planarity(p: [Vec3; 4]) -> f64 {
    let [a, b, c, d] = p;
    let u = sub(c, a);
    let v = sub(d, b);
    let n = cross(u, v);
    let l = dot(n, n).sqrt();
    let lu = dot(u, u).sqrt();
    let lv = dot(v, v).sqrt();
    let diagonal = if lu.is_nan() || lv.is_nan() {
        f64::NAN
    } else if lu > lv {
        lu
    } else {
        lv
    };
    if !(l > 0.0) || !(diagonal > 0.0) {
        return f64::INFINITY;
    }
    dot(sub(b, a), n).abs() / l / diagonal
}

/// Pair selected triangles into quads across non-protected edges, then verify each constraint against the output.
/// A constraint the output cannot hold within its tolerance returns `model-partial` with the constraint ids.
pub fn quad_remesh(
    input: &EditMesh,
    faces: &[i32],
    options: &QuadRemeshOptions,
) -> Result<QuadRemeshResult, BevelError> {
    let sharp_degrees = options.sharp_degrees;
    let max_angle = options.max_angle;
    let max_planarity = options.max_planarity;

    if !(sharp_degrees >= 0.0 && sharp_degrees < 180.0) {
        return Err(invalid_arg(
            "sharpDegrees is in [0, 180)",
            format!("{{\"sharpDegrees\":{}}}", fmt_json_f64(sharp_degrees)),
            None,
        ));
    }
    if !(max_angle >= 0.0 && max_angle < 90.0) {
        return Err(invalid_arg(
            "maxAngle is in [0, 90)",
            format!("{{\"maxAngle\":{}}}", fmt_json_f64(max_angle)),
            None,
        ));
    }
    if !(max_planarity >= 0.0 && max_planarity.is_finite()) {
        return Err(invalid_arg(
            "maxPlanarity is finite and >= 0",
            format!("{{\"maxPlanarity\":{}}}", fmt_json_f64(max_planarity)),
            None,
        ));
    }
    for vertex in input.vertices() {
        let point = input.position(vertex);
        for (axis, &coord) in point.iter().enumerate() {
            if coord.is_finite() {
                continue;
            }
            return Err(invalid_arg(
                "every input mesh vertex coordinate is finite",
                format!(
                    "{{\"vertex\":{},\"axis\":{},\"coordinate\":{}}}",
                    vertex,
                    axis,
                    fmt_json_f64(coord)
                ),
                Some("repair the first input vertex with a non-finite coordinate"),
            ));
        }
    }

    let constraints = &options.constraints;
    let mut seen_ids: BTreeSet<&str> = BTreeSet::new();
    for c in constraints {
        if !seen_ids.insert(c.id.as_str()) {
            return Err(invalid_arg(
                "constraint ids are unique",
                format!("{{\"id\":{}}}", json_escape(&c.id)),
                None,
            ));
        }
        if !(c.tolerance > 0.0 && c.tolerance.is_finite())
            || c.polyline.len() < 2
            || c.polyline
                .iter()
                .any(|pt| pt.iter().any(|coord| !coord.is_finite()))
        {
            return Err(invalid_arg(
                "a constraint has two or more points and tolerance > 0",
                format!("{{\"id\":{}}}", json_escape(&c.id)),
                None,
            ));
        }
    }

    let selected: BTreeSet<i32> = faces
        .iter()
        .copied()
        .filter(|&f| input.is_face_alive(f))
        .collect();
    let protect = protected_edges(input, sharp_degrees, constraints);
    let mut candidates = pair_candidates(input, &selected, &protect, max_angle, max_planarity);
    candidates.sort_by(|a, b| a.score.total_cmp(&b.score).then_with(|| a.edge.cmp(&b.edge)));

    let mut used: BTreeSet<i32> = BTreeSet::new();
    let mut rewrites: Vec<FaceRewrite> = Vec::new();
    let mut pairs: Vec<(i32, i32)> = Vec::new();
    for c in candidates {
        if used.contains(&c.f) || used.contains(&c.g) {
            continue;
        }
        used.insert(c.f);
        used.insert(c.g);
        rewrites.push(FaceRewrite {
            face: c.f,
            loops: vec![c.loop_corners],
        });
        rewrites.push(FaceRewrite {
            face: c.g,
            loops: Vec::new(),
        });
        pairs.push((c.f, c.g));
    }

    let mut out = input.clone();
    // rewrite_faces replaces each pair's first face with the quad (its only created face) and removes the second.
    let mut quad_ids: Vec<i32> = Vec::new();
    if !rewrites.is_empty() {
        let done = rewrite_faces(&mut out, &rewrites).map_err(BevelError::from_kernel)?;
        for row in done {
            quad_ids.extend(row);
        }
    }

    let compacted = compact_edit_mesh(&out);
    let mesh = compacted.mesh;
    // compacted.face_map maps compacted_face -> pre_compaction_face; invert to get old -> new.
    let mut old_to_new = vec![NONE; out.face_high_water as usize];
    for (new_f, &old_f) in compacted.face_map.iter().enumerate() {
        if old_f != u32::MAX && (old_f as usize) < old_to_new.len() {
            old_to_new[old_f as usize] = new_f as i32;
        }
    }
    let output_of = |f: i32| -> i32 { old_to_new[f as usize] };

    let mut provenance: Vec<QuadFaceProvenance> = Vec::with_capacity(selected.len());
    for (i, &(f, g)) in pairs.iter().enumerate() {
        let Some(&created) = quad_ids.get(i) else {
            continue;
        };
        provenance.push(QuadFaceProvenance {
            face: output_of(created),
            sources: vec![f, g],
            kind: QuadFaceKind::Quad,
        });
    }
    for &f in &selected {
        if used.contains(&f) {
            continue;
        }
        let face = output_of(f);
        let kind = if mesh.face_halves(face).len() == 3 {
            QuadFaceKind::Residual
        } else {
            QuadFaceKind::Passthrough
        };
        provenance.push(QuadFaceProvenance {
            face,
            sources: vec![f],
            kind,
        });
    }
    provenance.sort_by_key(|entry| entry.face);

    let selected_output_faces: Vec<i32> = provenance.iter().map(|entry| entry.face).collect();
    let deviation = feature_deviation(
        &mesh,
        &constraint_segments(constraints),
        Some(&selected_output_faces),
    );
    let mut unresolved = deviation.unresolved;
    unresolved.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    unresolved.dedup();

    let residual_triangles = provenance
        .iter()
        .filter(|entry| entry.kind == QuadFaceKind::Residual)
        .count();
    let report = QuadRemeshReport {
        quality: quality_of(&mesh, Some(&selected_output_faces)),
        feature_deviation: QuadRemeshFeatureDeviation {
            max: deviation.max,
            by_constraint: deviation.by_constraint,
        },
        unresolved_features: unresolved.clone(),
        residual_triangles,
        scope: "selected-faces",
        measured_faces: selected_output_faces.len(),
    };

    if !unresolved.is_empty() {
        let reason = unresolved_reason(input, constraints, &unresolved);
        let unresolved_json = unresolved
            .iter()
            .map(|id| json_escape(id))
            .collect::<Vec<_>>()
            .join(",");
        return Err(BevelError {
            code: "model-partial",
            message: "every constraint polyline is preserved in the quad output within its tolerance"
                .to_string(),
            detail_json: format!(
                "{{\"constraint\":{},\"unresolvedFeatures\":[{}],\"reason\":{}}}",
                json_escape(&unresolved[0]),
                unresolved_json,
                json_escape(reason)
            ),
            hint: Some(
                "loosen the tolerance or annotate a polyline that lies on the input surface"
                    .to_string(),
            ),
        });
    }

    Ok(QuadRemeshResult {
        mesh,
        provenance,
        report,
    })
}

/// Why a constraint is unresolved, decided against the input surface: a polyline the input does not hold within
/// tolerance is `feature-off-mesh`. One the input holds but the output does not is `feature-outside-selection`: the
/// selection excludes its faces, or the pairing merged away the input edge it follows.
fn unresolved_reason(
    input: &EditMesh,
    constraints: &[FeatureConstraint],
    unresolved: &[String],
) -> &'static str {
    let pending_constraints: Vec<FeatureConstraint> = constraints
        .iter()
        .filter(|c| unresolved.iter().any(|id| id == &c.id))
        .cloned()
        .collect();
    let pending = constraint_segments(&pending_constraints);
    let on_input = feature_deviation(input, &pending, None);
    if !on_input.unresolved.is_empty() {
        "feature-off-mesh"
    } else {
        "feature-outside-selection"
    }
}

fn pair_candidates(
    mesh: &EditMesh,
    selected: &BTreeSet<i32>,
    protect: &BTreeSet<i32>,
    max_angle: f64,
    max_planarity: f64,
) -> Vec<Candidate> {
    let min_cos = cos((max_angle * PI) / 180.0);
    let mut candidates = Vec::new();
    for &f in selected {
        let f_halves = mesh.face_halves(f);
        if f_halves.len() != 3 {
            continue;
        }
        for &h in &f_halves {
            let twin = h ^ 1;
            let g = mesh.h_face[twin as usize];
            if g == NONE || g <= f || !selected.contains(&g) {
                continue;
            }
            if mesh.face_halves(g).len() != 3 {
                continue;
            }
            if protect.contains(&(h >> 1)) {
                continue;
            }
            let fu = f as usize;
            let gu = g as usize;
            if mesh.f_material[fu] != mesh.f_material[gu]
                || mesh.f_label[fu] != mesh.f_label[gu]
                || mesh.f_role[fu] != mesh.f_role[gu]
                || mesh.f_flags[fu] != mesh.f_flags[gu]
                || !same_face_tags(mesh, f, g)
            {
                continue;
            }
            if !same_corner_layout(mesh, f, g) {
                continue;
            }
            if !same_shared_corner_values(mesh, f, g, h) {
                continue;
            }
            let bend = dot(face_normal(mesh, f), face_normal(mesh, g));
            if bend < min_cos {
                continue;
            }
            // h runs a -> b in f; the quad is a, (g's apex), b, (f's apex).
            let h_next = mesh.h_next[h as usize];
            let f_apex = mesh.h_next[h_next as usize];
            let g_apex = mesh.h_next[mesh.h_next[twin as usize] as usize];
            let v0 = mesh.h_vert[h as usize];
            let v1 = mesh.h_vert[g_apex as usize];
            let v2 = mesh.h_vert[h_next as usize];
            let v3 = mesh.h_vert[f_apex as usize];
            let loop_corners = vec![
                CornerSource::from_corner(v0, h),
                CornerSource::from_corner(v1, g_apex),
                CornerSource::from_corner(v2, h_next),
                CornerSource::from_corner(v3, f_apex),
            ];
            let p = [
                mesh.position(v0),
                mesh.position(v1),
                mesh.position(v2),
                mesh.position(v3),
            ];
            if !convex_quad(p) {
                continue;
            }
            let planarity = quad_planarity(p);
            if planarity > max_planarity {
                continue;
            }
            candidates.push(Candidate {
                score: planarity + (1.0 - bend) + square_corners(p) / 4.0,
                edge: h >> 1,
                f,
                g,
                loop_corners,
            });
        }
    }
    candidates
}

/// Two faces may pair only when every channel has a value on the same corners of both (or on neither).
fn same_corner_layout(mesh: &EditMesh, f: i32, g: i32) -> bool {
    let hf = mesh.face_halves(f);
    let hg = mesh.face_halves(g);
    for kind in CornerChannelKind::ALL {
        if mesh.channels[kind as usize].is_none() {
            continue;
        }
        for i in 0..3 {
            let a = mesh.corner(kind, hf[i]).is_some();
            let b = mesh.corner(kind, hg[i]).is_some();
            if a != b {
                return false;
            }
        }
    }
    true
}

fn same_shared_corner_values(mesh: &EditMesh, f: i32, g: i32, shared: i32) -> bool {
    let a = mesh.h_vert[shared as usize];
    let b = mesh.h_vert[mesh.h_next[shared as usize] as usize];
    let f_halves = mesh.face_halves(f);
    let g_halves = mesh.face_halves(g);
    for kind in CornerChannelKind::ALL {
        if mesh.channels[kind as usize].is_none() {
            continue;
        }
        for vertex in [a, b] {
            let Some(&hf) = f_halves.iter().find(|&&h| mesh.h_vert[h as usize] == vertex) else {
                return false;
            };
            let Some(&hg) = g_halves.iter().find(|&&h| mesh.h_vert[h as usize] == vertex) else {
                return false;
            };
            match (mesh.corner(kind, hf), mesh.corner(kind, hg)) {
                (None, None) => {}
                (Some(first), Some(second)) => {
                    if first.len() != second.len()
                        || first.iter().zip(second.iter()).any(|(&x, &y)| x != y)
                    {
                        return false;
                    }
                }
                _ => return false,
            }
        }
    }
    true
}

fn same_face_tags(mesh: &EditMesh, f: i32, g: i32) -> bool {
    let f_base = (f as usize) * mesh.tag_words;
    let g_base = (g as usize) * mesh.tag_words;
    for word in 0..mesh.tag_words {
        if mesh.f_tags[f_base + word] != mesh.f_tags[g_base + word] {
            return false;
        }
    }
    true
}

fn convex_quad(p: [Vec3; 4]) -> bool {
    let n = cross(sub(p[2], p[0]), sub(p[3], p[1]));
    for i in 0..4 {
        let at = p[i];
        let u = sub(p[(i + 1) % 4], at);
        let w = sub(p[(i + 3) % 4], at);
        if dot(cross(u, w), n) <= 0.0 {
            return false;
        }
        if corner_cos(u, w) < STRAIGHT_CORNER {
            return false;
        }
    }
    true
}

fn square_corners(p: [Vec3; 4]) -> f64 {
    let mut total = 0.0f64;
    for i in 0..4 {
        let at = p[i];
        total += corner_cos(sub(p[(i + 1) % 4], at), sub(p[(i + 3) % 4], at)).abs();
    }
    total
}

fn corner_cos(u: Vec3, w: Vec3) -> f64 {
    let l = dot(u, u).sqrt() * dot(w, w).sqrt();
    if l > 0.0 {
        dot(u, w) / l
    } else {
        -1.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mesh::EDGE_SHARP;
    use crate::quad::features::dihedral_of;

    fn unit_triangulated_box() -> EditMesh {
        let mut m = EditMesh::new();
        let coords = [
            [-0.5, -0.5, -0.5],
            [0.5, -0.5, -0.5],
            [0.5, 0.5, -0.5],
            [-0.5, 0.5, -0.5],
            [-0.5, -0.5, 0.5],
            [0.5, -0.5, 0.5],
            [0.5, 0.5, 0.5],
            [-0.5, 0.5, 0.5],
        ];
        let v: Vec<i32> = coords
            .iter()
            .map(|c| m.add_vertex(c[0], c[1], c[2]).unwrap())
            .collect();
        let quads = [
            [0, 3, 2, 1],
            [4, 5, 6, 7],
            [0, 1, 5, 4],
            [2, 3, 7, 6],
            [1, 2, 6, 5],
            [0, 4, 7, 3],
        ];
        for q in quads {
            m.add_face(&[v[q[0]], v[q[1]], v[q[2]]], 0).unwrap();
            m.add_face(&[v[q[0]], v[q[2]], v[q[3]]], 0).unwrap();
        }
        for e in m.edges() {
            if dihedral_of(&m, e) > 0.5 {
                m.e_flags[e as usize] = EDGE_SHARP;
            }
        }
        m
    }

    fn bent_square(degrees: f64) -> (EditMesh, Vec<Vec3>) {
        let mut m = EditMesh::new();
        let h = ((degrees * PI) / 360.0).tan() * std::f64::consts::FRAC_1_SQRT_2;
        let a = m.add_vertex(0.0, 0.0, 0.0).unwrap();
        let b = m.add_vertex(1.0, 0.0, h).unwrap();
        let c = m.add_vertex(1.0, 1.0, 0.0).unwrap();
        let d = m.add_vertex(0.0, 1.0, h).unwrap();
        m.add_face(&[a, b, c], 0).unwrap();
        m.add_face(&[a, c, d], 0).unwrap();
        (m, vec![[0.0, 0.0, 0.0], [1.0, 1.0, 0.0]])
    }

    fn strip(material3: i32) -> (EditMesh, i32) {
        let mut m = EditMesh::new();
        let coords = [
            [0.0, 0.0],
            [1.0, 0.0],
            [2.0, 0.0],
            [0.0, 1.0],
            [1.0, 1.0],
            [2.0, 1.0],
        ];
        let v: Vec<i32> = coords
            .iter()
            .map(|c| m.add_vertex(c[0], c[1], 0.0).unwrap())
            .collect();
        m.add_face(&[v[0], v[1], v[4]], 0).unwrap();
        m.add_face(&[v[0], v[4], v[3]], 0).unwrap();
        let t3 = m.add_face(&[v[1], v[2], v[5]], material3).unwrap();
        m.add_face(&[v[1], v[5], v[4]], 0).unwrap();
        (m, t3)
    }

    fn quad_count(prov: &[QuadFaceProvenance]) -> usize {
        prov.iter().filter(|p| p.kind == QuadFaceKind::Quad).count()
    }

    #[test]
    fn preserves_sharp_box_edges_and_produces_six_perfect_quads() {
        let m = unit_triangulated_box();
        let res = quad_remesh(&m, &m.faces(), &QuadRemeshOptions::default()).unwrap();
        assert!(res.report.unresolved_features.is_empty());
        assert_eq!(res.report.quality.boundary_edges, 0);
        assert_eq!(quad_count(&res.provenance), 6);
        assert_eq!(res.mesh.face_count(), 6);
        assert_eq!(res.report.quality.interior_non4_valence, 8);
        assert!((res.report.quality.scaled_jacobian.min - 1.0).abs() < 1e-9);
        assert!((res.report.quality.scaled_jacobian.mean - 1.0).abs() < 1e-9);
    }

    #[test]
    fn keeps_crease_when_constrained_and_merges_when_unconstrained() {
        for degrees in [1.0, 2.0, 3.0] {
            let (mesh, diagonal) = bent_square(degrees);
            let constrained = quad_remesh(
                &mesh,
                &mesh.faces(),
                &QuadRemeshOptions {
                    constraints: vec![FeatureConstraint {
                        id: "crease".to_string(),
                        polyline: diagonal.clone(),
                        tolerance: 1e-3,
                    }],
                    ..Default::default()
                },
            )
            .unwrap();
            assert_eq!(constrained.report.feature_deviation.by_constraint[0].0, "crease");
            assert!(constrained.report.feature_deviation.by_constraint[0].1.distance < 1e-9);

            // Unconstrained merges across diagonal so diagonal drifts past tolerance.
            let free = quad_remesh(&mesh, &mesh.faces(), &QuadRemeshOptions::default()).unwrap();
            assert_eq!(quad_count(&free.provenance), 1);
            let drift = feature_deviation(
                &free.mesh,
                &constraint_segments(&[FeatureConstraint {
                    id: "crease".to_string(),
                    polyline: diagonal,
                    tolerance: 1e-3,
                }]),
                None,
            );
            assert_eq!(drift.unresolved, vec!["crease"]);
        }
    }

    #[test]
    fn respects_material_role_flags_tags_uv_seams_and_straight_corners() {
        // Material border
        let (m, _) = strip(1);
        let res = quad_remesh(&m, &m.faces(), &QuadRemeshOptions::default()).unwrap();
        assert_eq!(quad_count(&res.provenance), 1);
        assert_eq!(res.mesh.face_count(), 3);

        // Face role
        let (mut m, t3) = strip(0);
        m.f_role[t3 as usize] = 1;
        assert_eq!(
            quad_count(&quad_remesh(&m, &m.faces(), &QuadRemeshOptions::default()).unwrap().provenance),
            1
        );

        // Face flags
        let (mut m, t3) = strip(0);
        m.f_flags[t3 as usize] = 1;
        assert_eq!(
            quad_count(&quad_remesh(&m, &m.faces(), &QuadRemeshOptions::default()).unwrap().provenance),
            1
        );

        // Face tags
        let (mut m, t3) = strip(0);
        let tag = m.tag_index("audit-tag", true);
        m.add_tag(t3, tag);
        assert_eq!(
            quad_count(&quad_remesh(&m, &m.faces(), &QuadRemeshOptions::default()).unwrap().provenance),
            1
        );

        // Corner channel layout mismatch on unshared corner
        let (mut m, t3) = strip(0);
        let unshared = *m
            .face_halves(t3)
            .iter()
            .find(|&&h| m.h_vert[h as usize] == 2)
            .unwrap();
        m.set_corner(CornerChannelKind::Uv0, unshared, &[0.25, 0.75]);
        assert_eq!(
            quad_count(&quad_remesh(&m, &m.faces(), &QuadRemeshOptions::default()).unwrap().provenance),
            1
        );

        // UV seam on shared diagonal
        let mut seam_mesh = EditMesh::new();
        let a = seam_mesh.add_vertex(0.0, 0.0, 0.0).unwrap();
        let b = seam_mesh.add_vertex(1.0, 0.0, 0.0).unwrap();
        let c = seam_mesh.add_vertex(1.0, 1.0, 0.0).unwrap();
        let d = seam_mesh.add_vertex(0.0, 1.0, 0.0).unwrap();
        let f1 = seam_mesh.add_face(&[a, b, c], 0).unwrap();
        let f2 = seam_mesh.add_face(&[a, c, d], 0).unwrap();
        for h in seam_mesh.face_halves(f1) {
            let v = seam_mesh.h_vert[h as usize] as f32;
            seam_mesh.set_corner(CornerChannelKind::Uv0, h, &[v, 0.0]);
        }
        for h in seam_mesh.face_halves(f2) {
            let v = seam_mesh.h_vert[h as usize];
            let u = if v == a { 0.0 } else { 10.0 + (v as f32) };
            seam_mesh.set_corner(CornerChannelKind::Uv0, h, &[u, 0.0]);
        }
        let seam_res = quad_remesh(&seam_mesh, &seam_mesh.faces(), &QuadRemeshOptions::default()).unwrap();
        assert_eq!(quad_count(&seam_res.provenance), 0);
        assert_eq!(seam_res.mesh.face_count(), 2);

        // Straight corner gate (-0.9848)
        let mut straight = EditMesh::new();
        let a = straight.add_vertex(0.0, 0.0, 0.0).unwrap();
        let b = straight.add_vertex(1.0, -0.001, 0.0).unwrap();
        let c = straight.add_vertex(2.0, 0.0, 0.0).unwrap();
        let d = straight.add_vertex(1.0, 1.0, 0.0).unwrap();
        straight.add_face(&[a, b, d], 0).unwrap();
        straight.add_face(&[b, c, d], 0).unwrap();
        let straight_res =
            quad_remesh(&straight, &straight.faces(), &QuadRemeshOptions::default()).unwrap();
        assert_eq!(quad_count(&straight_res.provenance), 0);
    }

    #[test]
    fn distinguishes_feature_off_mesh_vs_feature_outside_selection() {
        let mut mesh = EditMesh::new();
        let h = 0.0185;
        let a = mesh.add_vertex(0.0, 0.0, 0.0).unwrap();
        let b = mesh.add_vertex(1.0, 0.0, h).unwrap();
        let c = mesh.add_vertex(1.0, 1.0, 0.0).unwrap();
        let d = mesh.add_vertex(0.0, 1.0, h).unwrap();
        let f0 = mesh.add_face(&[a, b, c], 0).unwrap();
        let _f1 = mesh.add_face(&[a, c, d], 0).unwrap();

        // Constraint on unselected face -> feature-outside-selection
        let err_sel = quad_remesh(
            &mesh,
            &[f0],
            &QuadRemeshOptions {
                constraints: vec![FeatureConstraint {
                    id: "other-half".to_string(),
                    polyline: vec![[1.0, 1.0, 0.0], [0.0, 1.0, h]],
                    tolerance: 1e-6,
                }],
                ..Default::default()
            },
        )
        .err()
        .unwrap();
        assert_eq!(err_sel.code, "model-partial");
        assert!(err_sel.detail_json.contains("\"reason\":\"feature-outside-selection\""));

        // Constraint floating off the mesh -> feature-off-mesh
        let err_off = quad_remesh(
            &mesh,
            &mesh.faces(),
            &QuadRemeshOptions {
                constraints: vec![FeatureConstraint {
                    id: "floating".to_string(),
                    polyline: vec![[5.0, 5.0, 5.0], [6.0, 5.0, 5.0]],
                    tolerance: 1e-3,
                }],
                ..Default::default()
            },
        )
        .err()
        .unwrap();
        assert_eq!(err_off.code, "model-partial");
        assert!(err_off.detail_json.contains("\"reason\":\"feature-off-mesh\""));

        // Polyline lying on an input edge that pairing drops -> NOT feature-off-mesh
        let (flat, _) = bent_square(0.0);
        let err_dropped = quad_remesh(
            &flat,
            &flat.faces(),
            &QuadRemeshOptions {
                constraints: vec![FeatureConstraint {
                    id: "half".to_string(),
                    polyline: vec![[0.0, 0.0, 0.0], [0.5, 0.5, 0.0]],
                    tolerance: 1e-3,
                }],
                ..Default::default()
            },
        )
        .err()
        .unwrap();
        assert_eq!(err_dropped.code, "model-partial");
        assert!(err_dropped
            .detail_json
            .contains("\"reason\":\"feature-outside-selection\""));
    }

    #[test]
    fn validates_preconditions_and_residual_vs_passthrough_provenance() {
        let m = unit_triangulated_box();
        // Invalid sharp_degrees / max_angle / max_planarity
        assert_eq!(
            quad_remesh(
                &m,
                &m.faces(),
                &QuadRemeshOptions {
                    sharp_degrees: 180.0,
                    ..Default::default()
                }
            )
            .err()
            .unwrap()
            .code,
            "model-invalid-argument"
        );
        assert_eq!(
            quad_remesh(
                &m,
                &m.faces(),
                &QuadRemeshOptions {
                    max_angle: 90.0,
                    ..Default::default()
                }
            )
            .err()
            .unwrap()
            .code,
            "model-invalid-argument"
        );
        assert_eq!(
            quad_remesh(
                &m,
                &m.faces(),
                &QuadRemeshOptions {
                    max_planarity: f64::INFINITY,
                    ..Default::default()
                }
            )
            .err()
            .unwrap()
            .code,
            "model-invalid-argument"
        );

        // Non-finite input vertex coordinate
        let mut bad = EditMesh::new();
        let a = bad.add_vertex(f64::NAN, 0.0, 0.0).unwrap();
        let b = bad.add_vertex(1.0, 0.0, 0.0).unwrap();
        let c = bad.add_vertex(0.0, 1.0, 0.0).unwrap();
        bad.add_face(&[a, b, c], 0).unwrap();
        let err = quad_remesh(&bad, &bad.faces(), &QuadRemeshOptions::default())
            .err()
            .unwrap();
        assert_eq!(err.code, "model-invalid-argument");
        assert!(err.hint.as_deref().unwrap_or("").contains("finite"));
        assert!(err.detail_json.contains("\"vertex\":0,\"axis\":0"));

        // Mixed quad + paired triangles -> 0 residual, 1 passthrough, 1 quad
        let mut mixed = EditMesh::new();
        let v0 = mixed.add_vertex(0.0, 0.0, 0.0).unwrap();
        let v1 = mixed.add_vertex(1.0, 0.0, 0.0).unwrap();
        let v2 = mixed.add_vertex(1.0, 1.0, 0.0).unwrap();
        let v3 = mixed.add_vertex(0.0, 1.0, 0.0).unwrap();
        let v4 = mixed.add_vertex(2.0, 0.0, 0.0).unwrap();
        let v5 = mixed.add_vertex(2.0, 1.0, 0.0).unwrap();
        mixed.add_face(&[v0, v1, v2, v3], 0).unwrap();
        mixed.add_face(&[v1, v4, v5], 0).unwrap();
        mixed.add_face(&[v1, v5, v2], 0).unwrap();
        let res = quad_remesh(&mixed, &mixed.faces(), &QuadRemeshOptions::default()).unwrap();
        assert_eq!(res.report.residual_triangles, 0);
        assert_eq!(
            res.provenance
                .iter()
                .filter(|p| p.kind == QuadFaceKind::Passthrough)
                .count(),
            1
        );
        assert_eq!(quad_count(&res.provenance), 1);
    }

    #[test]
    fn enforces_bend_dihedral_planarity_gates_and_constraint_validation() {
        // 10 deg fold rejected by default planarity
        let (b10, _) = bent_square(10.0);
        assert_eq!(
            quad_count(&quad_remesh(&b10, &b10.faces(), &QuadRemeshOptions::default()).unwrap().provenance),
            0
        );

        // 20 deg fold rejected by bend gate when planarity is relaxed
        let (b20, _) = bent_square(20.0);
        assert_eq!(
            quad_count(
                &quad_remesh(
                    &b20,
                    &b20.faces(),
                    &QuadRemeshOptions {
                        max_planarity: 1.0,
                        max_angle: 15.0,
                        ..Default::default()
                    }
                )
                .unwrap()
                .provenance
            ),
            0
        );

        // 40 deg fold protected by sharp_degrees=30 even when bend and planarity are relaxed
        let (b40, _) = bent_square(40.0);
        assert_eq!(
            quad_count(
                &quad_remesh(
                    &b40,
                    &b40.faces(),
                    &QuadRemeshOptions {
                        max_planarity: 1.0,
                        max_angle: 60.0,
                        ..Default::default()
                    }
                )
                .unwrap()
                .provenance
            ),
            0
        );

        // Duplicate constraint ids and short/non-positive/non-finite constraints
        let m = unit_triangulated_box();
        let c = FeatureConstraint {
            id: "x".to_string(),
            polyline: vec![[0.0, 0.0, 0.0], [1.0, 0.0, 0.0]],
            tolerance: 0.1,
        };
        assert_eq!(
            quad_remesh(
                &m,
                &m.faces(),
                &QuadRemeshOptions {
                    constraints: vec![c.clone(), c],
                    ..Default::default()
                }
            )
            .err()
            .unwrap()
            .code,
            "model-invalid-argument"
        );
        for bad_c in [
            FeatureConstraint {
                id: "short".to_string(),
                polyline: vec![[0.0, 0.0, 0.0]],
                tolerance: 0.1,
            },
            FeatureConstraint {
                id: "zero-tol".to_string(),
                polyline: vec![[-0.5, -0.5, -0.5], [0.5, -0.5, -0.5]],
                tolerance: 0.0,
            },
            FeatureConstraint {
                id: "nan-tol".to_string(),
                polyline: vec![[-0.5, -0.5, -0.5], [0.5, -0.5, -0.5]],
                tolerance: f64::NAN,
            },
            FeatureConstraint {
                id: "inf-coord".to_string(),
                polyline: vec![[0.0, 0.0, 0.0], [1.0, f64::INFINITY, 0.0]],
                tolerance: 0.1,
            },
        ] {
            assert_eq!(
                quad_remesh(
                    &m,
                    &m.faces(),
                    &QuadRemeshOptions {
                        constraints: vec![bad_c],
                        ..Default::default()
                    }
                )
                .err()
                .unwrap()
                .code,
                "model-invalid-argument"
            );
        }

        // Prototype-sensitive constraint ids and max deviation tracking
        let edge_poly = vec![[-0.5, -0.5, -0.5], [0.5, -0.5, -0.5]];
        let proto_res = quad_remesh(
            &m,
            &m.faces(),
            &QuadRemeshOptions {
                constraints: vec![
                    FeatureConstraint {
                        id: "__proto__".to_string(),
                        polyline: edge_poly.clone(),
                        tolerance: 1e-6,
                    },
                    FeatureConstraint {
                        id: "constructor".to_string(),
                        polyline: edge_poly,
                        tolerance: 1e-6,
                    },
                    FeatureConstraint {
                        id: "far".to_string(),
                        polyline: vec![[2.0, 0.0, 0.0], [3.0, 0.0, 0.0]],
                        tolerance: 100.0,
                    },
                ],
                ..Default::default()
            },
        )
        .unwrap();
        let by = &proto_res.report.feature_deviation.by_constraint;
        assert_eq!(by[0].0, "__proto__");
        assert_eq!(by[0].1.distance, 0.0);
        assert_eq!(by[1].0, "constructor");
        assert_eq!(by[1].1.distance, 0.0);
        assert_eq!(by[2].0, "far");
        assert!(by[2].1.distance > 0.0);
        assert!((proto_res.report.feature_deviation.max - by[2].1.distance).abs() < 1e-12);

        // Subnormal short-edge audit repro returns model-partial
        let mut sub_mesh = EditMesh::new();
        let y = f64::from_bits(1) * 8.0;
        let va = sub_mesh.add_vertex(0.0, y, 0.0).unwrap();
        let vb = sub_mesh.add_vertex(1.0, y, 0.0).unwrap();
        let vc = sub_mesh.add_vertex(0.0, y, 1.0).unwrap();
        sub_mesh.add_face(&[va, vb, vc], 0).unwrap();
        let sub_err = quad_remesh(
            &sub_mesh,
            &sub_mesh.faces(),
            &QuadRemeshOptions {
                constraints: vec![FeatureConstraint {
                    id: "subnormal".to_string(),
                    polyline: vec![[0.0, 0.0, 0.0], [1e-300, 0.0, 0.0]],
                    tolerance: f64::from_bits(1),
                }],
                ..Default::default()
            },
        )
        .err()
        .unwrap();
        assert_eq!(sub_err.code, "model-partial");
        assert!(sub_err.detail_json.contains("\"subnormal\""));
    }
}
