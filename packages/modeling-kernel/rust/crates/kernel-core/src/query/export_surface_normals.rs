//! Exact NURBS patch normals (`normals.mode == "surface"`), P2-S1 `SurfaceContract`
//! diagnostics (`options.surface`), JSON option parsing for surface/contract inputs, and
//! JSON-driven `edge_kinds` query matching `packages/modeling/src/finish.ts` and
//! `packages/modeling/src/surface-contract.ts`.

use std::collections::{BTreeMap, BTreeSet};
#[cfg(all(feature = "bake", feature = "nurbs"))]
use std::f64::consts::PI;

#[cfg(all(feature = "bake", feature = "nurbs"))]
use crate::bake::analytic::{exact_patch_normal, patch_tags};
#[cfg(all(feature = "bake", feature = "nurbs"))]
use crate::dmath::cos;
use crate::mesh::geom::Vec3;
#[cfg(all(feature = "bake", feature = "nurbs"))]
use crate::mesh::geom::{add, dot, length, scale, sub};
use crate::mesh::triangulate::triangulate_loop;
#[cfg(all(feature = "bake", feature = "nurbs"))]
use crate::mesh::FACE_EDGE_ROUND;
#[cfg(all(feature = "bake", feature = "nurbs"))]
use crate::mesh::NONE;
use crate::mesh::{CornerChannelKind, EditMesh};
#[cfg(all(feature = "bake", feature = "nurbs"))]
use crate::nurbs::basis::{check_surface, surface_domain};
#[cfg(all(feature = "bake", feature = "nurbs"))]
use crate::nurbs::eval::surface_point;
#[cfg(all(feature = "bake", feature = "nurbs"))]
use crate::nurbs::types::{NurbsSurface, P3};
use crate::ops::remesh_query::orient2d;

use super::{
    edge_kinds, fmt_string_array, json_escape, parse_normal_mode_json, ExportError, JsonCursor,
    NormalMode, UnionFind,
};

/// Largest distance between a vertex and its patch point for an exact surface normal (meters).
pub const SURFACE_TOLERANCE: f64 = 2e-5;

/// Largest angle between exact normals averaged into one normal group (degrees).
#[cfg(all(feature = "bake", feature = "nurbs"))]
const SEAM_ANGLE_DEG: f64 = 1.0;

/// Slack on cell and unit-square borders for `SurfaceContract` checks (UV units).
const CONTRACT_EDGE_SLACK: f64 = 1e-6;

/// Maximum face IDs or overlap pairs included in a single `SurfaceContract` diagnostic.
const CONTRACT_MAX_FACES: usize = 32;

/// One recorded NURBS patch attached to a modeling session for `{ mode: "surface" }`.
#[derive(Debug, Clone)]
pub struct RecordedPatch {
    pub name: String,
    #[cfg(all(feature = "bake", feature = "nurbs"))]
    pub surface: NurbsSurface,
}

/// Channels checked by `SurfaceContract.need`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SurfaceChannel {
    Color,
    Uv0,
    Uv1,
}

impl SurfaceChannel {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Color => "color",
            Self::Uv0 => "uv0",
            Self::Uv1 => "uv1",
        }
    }

    pub const fn channel_kind(self) -> CornerChannelKind {
        match self {
            Self::Color => CornerChannelKind::Color,
            Self::Uv0 => CornerChannelKind::Uv0,
            Self::Uv1 => CornerChannelKind::Uv1,
        }
    }

    pub fn from_name(name: &str) -> Option<Self> {
        match name {
            "color" => Some(Self::Color),
            "uv0" => Some(Self::Uv0),
            "uv1" => Some(Self::Uv1),
            _ => None,
        }
    }
}

/// P2-S1 surface contract checked by `export_mesh` (`options.surface`).
#[derive(Debug, Clone, Default)]
pub struct SurfaceContract {
    /// Face tag -> zone cell `[i, j]`: faces carrying the tag lie in `floor(uv0) = [i, j]`.
    pub zones: Option<BTreeMap<String, [i64; 2]>>,
    /// Tags exempt from both zone checks (order preserved for diagnostic reporting).
    pub tiling: Vec<String>,
    /// Channels that must exist (default: `color`, `uv0`, `uv1`).
    pub need: Option<Vec<SurfaceChannel>>,
    /// Also require `uv1` to be one unique non-overlapping layout (`uv1-overlap`).
    pub unique_uv1: bool,
}

/// One diagnostic entry emitted in `ExportReport.diagnostics` (`OpDiagnostic` parity).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExportDiagnostic {
    pub severity: &'static str,
    pub message: String,
    pub detail_json: String,
}

impl ExportDiagnostic {
    pub fn to_json(&self) -> String {
        format!(
            "{{\"severity\":{},\"message\":{},\"detail\":{}}}",
            json_escape(self.severity),
            json_escape(&self.message),
            self.detail_json,
        )
    }
}

/// Serialize a slice of `ExportDiagnostic` entries as a JSON array.
pub(super) fn format_diagnostics_json(diagnostics: &[ExportDiagnostic]) -> String {
    let mut out = String::from("[");
    for (idx, diag) in diagnostics.iter().enumerate() {
        if idx > 0 {
            out.push(',');
        }
        out.push_str(&diag.to_json());
    }
    out.push(']');
    out
}

/// Exact patch normals per normal group (a vertex's smooth corner fan), matching
/// `surfaceNormals` in `packages/modeling/src/finish.ts`.
///
/// Returns unnormalized sums per normal-group root; the caller normalizes each vertex normal
/// identically to `finish.ts`.
#[cfg(all(feature = "bake", feature = "nurbs"))]
pub(super) fn validate_surface_domain_attributes(
    mesh: &EditMesh,
    faces: &[i32],
    surfaces: &[RecordedPatch],
    domain: CornerChannelKind,
) -> Result<(), ExportError> {
    if domain != CornerChannelKind::Domain {
        return Ok(());
    }
    let has_domain = mesh.channels[domain as usize].is_some();
    if has_domain {
        for &f in faces {
            let h0 = mesh.f_half[f as usize];
            if h0 == NONE {
                continue;
            }
            let mut h = h0;
            loop {
                if let Some(dom) = mesh.corner(domain, h) {
                    let pid = dom[0].round() as i32;
                    if pid < 0 || (pid as usize) >= surfaces.len() {
                        return Err(ExportError::new(
                            "model-precondition",
                            "analytic surface evaluation has a patch descriptor for every tracked surface domain patchId",
                            format!("{{\"code\":\"missing-surface-patch\",\"patchId\":{pid},\"recordedPatches\":{},\"face\":{f}}}", surfaces.len()),
                            Some("snapshots lack analytic surface evaluators unless recorded on the session; supply matching patch descriptors or use weighted normals".to_string()),
                        ));
                    }
                }
                h = mesh.h_next[h as usize];
                if h == h0 {
                    break;
                }
            }
        }
    } else if !surfaces.is_empty() {
        let patch_tag_sets: Vec<Vec<i32>> =
            surfaces.iter().map(|p| patch_tags(mesh, &p.name)).collect();
        for &f in faces {
            if (mesh.f_flags[f as usize] & FACE_EDGE_ROUND) != 0 {
                continue;
            }
            let tagged = patch_tag_sets
                .iter()
                .any(|tags| tags.iter().any(|&t| t >= 0 && mesh.has_tag(f, t)));
            if tagged {
                return Err(ExportError::new(
                    "model-precondition",
                    "analytic surface evaluation requires the surface domain corner attribute on tracked patch faces",
                    format!("{{\"code\":\"missing-surface-domain\",\"face\":{f}}}"),
                    Some("the surface domain attribute is missing on tracked patch faces; analytic surface evaluation cannot continue".to_string()),
                ));
            }
        }
    }
    Ok(())
}

#[cfg(not(all(feature = "bake", feature = "nurbs")))]
pub(super) fn validate_surface_domain_attributes(
    _mesh: &EditMesh,
    _faces: &[i32],
    _surfaces: &[RecordedPatch],
    _domain: CornerChannelKind,
) -> Result<(), ExportError> {
    Ok(())
}

/// Transparent hit/miss breakdown returned by [`surface_normals_with_stats`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SurfaceNormalReport {
    /// Corners whose smooth group resolved an exact analytic NURBS normal.
    pub hit_corners: usize,
    /// Corners that fell back to weighted normals.
    pub miss_corners: usize,
    /// Smooth corner groups that resolved a consistent exact normal.
    pub hit_groups: usize,
    /// Smooth corner groups that fell back to weighted normals.
    pub miss_groups: usize,
    /// Groups failed because the requested domain corner channel is absent.
    pub missing_domain_channel: usize,
    /// Groups failed because a corner lacked a domain attribute value.
    pub missing_corner_domain: usize,
    /// Groups failed because neither explicit `patchId` nor patch tags matched.
    pub no_candidate_patch: usize,
    /// Groups failed because explicit `patchId` was outside `surfaces`.
    pub patch_not_found: usize,
    /// Groups failed because normalized `(s, t)` lay outside `[0, 1]`.
    pub domain_out_of_range: usize,
    /// Groups failed because at least one corner deviated from its patch by > `SURFACE_TOLERANCE`.
    pub off_patch: usize,
    /// Groups failed because `exact_patch_normal` returned `None` (singular Jacobian/pole limit).
    pub singular_normal: usize,
    /// Groups failed because incident corners disagreed by more than `SEAM_ANGLE_DEG`.
    pub normal_discontinuity: usize,
}

impl SurfaceNormalReport {
    #[allow(dead_code)] // Re-exported when `export_mesh.rs` wires `exactNormalStats`.
    pub fn to_json(&self) -> String {
        format!(
            "{{\"hitCorners\":{},\"missCorners\":{},\"hitGroups\":{},\"missGroups\":{},\"reasons\":{{\"missingDomainChannel\":{},\"missingCornerDomain\":{},\"noCandidatePatch\":{},\"patchNotFound\":{},\"domainOutOfRange\":{},\"offPatch\":{},\"singularNormal\":{},\"normalDiscontinuity\":{}}}}}",
            self.hit_corners,
            self.miss_corners,
            self.hit_groups,
            self.miss_groups,
            self.missing_domain_channel,
            self.missing_corner_domain,
            self.no_candidate_patch,
            self.patch_not_found,
            self.domain_out_of_range,
            self.off_patch,
            self.singular_normal,
            self.normal_discontinuity,
        )
    }

    #[allow(dead_code)] // Re-exported when `export_mesh.rs` wires `exactNormalStats`.
    pub fn summary_diagnostic(
        &self,
        patch_count: usize,
        vertex_count: usize,
    ) -> Option<ExportDiagnostic> {
        if patch_count == 0 {
            return None;
        }
        if self.hit_groups == 0 {
            return Some(ExportDiagnostic {
                severity: "info",
                message: "no render vertex lies on a recorded patch: every normal is weighted (a transform after m.surface leaves the patches behind)".to_string(),
                detail_json: format!(
                    "{{\"patches\":{patch_count},\"vertices\":{vertex_count},\"stats\":{}}}",
                    self.to_json()
                ),
            });
        }
        if self.miss_groups > 0 {
            return Some(ExportDiagnostic {
                severity: "info",
                message: "some corner groups fell back from exact surface normals to weighted normals".to_string(),
                detail_json: format!(
                    "{{\"patches\":{patch_count},\"vertices\":{vertex_count},\"stats\":{}}}",
                    self.to_json()
                ),
            });
        }
        None
    }
}

#[cfg(all(feature = "bake", feature = "nurbs"))]
pub fn surface_normals_with_stats(
    mesh: &EditMesh,
    faces: &[i32],
    face_normal_f64: &[f64],
    groups: &mut UnionFind,
    surfaces: &[RecordedPatch],
    domain: CornerChannelKind,
) -> (BTreeMap<usize, Vec3>, SurfaceNormalReport) {
    #[derive(Clone, Copy, PartialEq, Eq)]
    enum MissReason {
        MissingDomainChannel,
        MissingCornerDomain,
        NoCandidatePatch,
        PatchNotFound,
        DomainOutOfRange,
        SingularNormal,
    }

    let patches: Vec<(&NurbsSurface, Vec<i32>)> = surfaces
        .iter()
        .map(|p| (&p.surface, patch_tags(mesh, &p.name)))
        .collect();
    let mut failed: BTreeMap<usize, MissReason> = BTreeMap::new();
    let mut found: BTreeMap<usize, Vec<Vec3>> = BTreeMap::new();
    let mut constraints: BTreeMap<usize, Vec<Vec3>> = BTreeMap::new();
    let mut all_groups: BTreeSet<usize> = BTreeSet::new();
    let mut corner_groups: Vec<usize> = Vec::new();
    let has_domain = mesh.channels[domain as usize].is_some();

    let mut candidates: Vec<usize> = Vec::new();
    for &f in faces {
        candidates.clear();
        for (idx, (_, tags)) in patches.iter().enumerate() {
            if tags.iter().any(|&t| t >= 0 && mesh.has_tag(f, t)) {
                candidates.push(idx);
            }
        }
        let f3 = (f as usize) * 3;
        let face_n = [
            face_normal_f64[f3],
            face_normal_f64[f3 + 1],
            face_normal_f64[f3 + 2],
        ];
        let h0 = mesh.f_half[f as usize];
        if h0 == NONE {
            continue;
        }
        let mut h = h0;
        loop {
            let root = groups.find(h as usize);
            all_groups.insert(root);
            corner_groups.push(root);
            if !failed.contains_key(&root) {
                if !has_domain {
                    failed.insert(root, MissReason::MissingDomainChannel);
                } else if let Some(st) = mesh.corner(domain, h) {
                    let (explicit_pid, s, t) = if st.len() >= 3 {
                        (Some(st[0].round() as isize), st[1] as f64, st[2] as f64)
                    } else {
                        (None, st[0] as f64, st[1] as f64)
                    };
                    if explicit_pid.is_none() && candidates.is_empty() {
                        failed.insert(root, MissReason::NoCandidatePatch);
                    } else if (-1e-9..=1.0 + 1e-9).contains(&s) && (-1e-9..=1.0 + 1e-9).contains(&t)
                    {
                        let p = mesh.position(mesh.h_vert[h as usize]);
                        let mut nearest: Option<&NurbsSurface> = None;
                        let mut offset = f64::INFINITY;
                        let mut explicit_missing = false;
                        if let Some(pid) = explicit_pid {
                            if pid >= 0 && (pid as usize) < patches.len() {
                                let surf = patches[pid as usize].0;
                                let ((u0, u1), (v0, v1)) = surface_domain(surf);
                                let q = surface_point(surf, u0 + (u1 - u0) * s, v0 + (v1 - v0) * t);
                                offset = length(sub(q, p));
                                nearest = Some(surf);
                            } else {
                                explicit_missing = true;
                            }
                        } else {
                            for &idx in &candidates {
                                let surf = patches[idx].0;
                                let ((u0, u1), (v0, v1)) = surface_domain(surf);
                                let q = surface_point(surf, u0 + (u1 - u0) * s, v0 + (v1 - v0) * t);
                                let d = length(sub(q, p));
                                if d < offset {
                                    offset = d;
                                    nearest = Some(surf);
                                }
                            }
                        }
                        if let Some(surf) = nearest {
                            let cs = s.clamp(0.0, 1.0);
                            let ct = t.clamp(0.0, 1.0);
                            if let Some(m) = exact_patch_normal(surf, cs, ct) {
                                let oriented = if dot(m, face_n) < 0.0 {
                                    scale(m, -1.0)
                                } else {
                                    m
                                };
                                if offset > SURFACE_TOLERANCE {
                                    constraints.entry(root).or_default().push(oriented);
                                } else {
                                    found.entry(root).or_default().push(oriented);
                                }
                            } else {
                                failed.insert(root, MissReason::SingularNormal);
                            }
                        } else if explicit_missing {
                            failed.insert(root, MissReason::PatchNotFound);
                        } else {
                            failed.insert(root, MissReason::NoCandidatePatch);
                        }
                    } else {
                        failed.insert(root, MissReason::DomainOutOfRange);
                    }
                } else {
                    failed.insert(root, MissReason::MissingCornerDomain);
                }
            }
            h = mesh.h_next[h as usize];
            if h == h0 {
                break;
            }
        }
    }

    let seam_cos = cos((SEAM_ANGLE_DEG * PI) / 180.0);
    let mut out: BTreeMap<usize, Vec3> = BTreeMap::new();
    let mut discontinuous: BTreeSet<usize> = BTreeSet::new();
    let mut report = SurfaceNormalReport::default();
    for (root, list) in found {
        if failed.contains_key(&root) {
            continue;
        }
        let extra = constraints.get(&root).map(Vec::as_slice).unwrap_or(&[]);
        let consistent = list.iter().chain(extra.iter()).all(|&a| {
            list.iter()
                .chain(extra.iter())
                .all(|&b| dot(a, b) >= seam_cos)
        });
        if consistent {
            let mut sum = [0.0, 0.0, 0.0];
            for &v in &list {
                sum = add(sum, v);
            }
            out.insert(root, sum);
        } else {
            discontinuous.insert(root);
        }
    }

    for &root in &all_groups {
        if out.contains_key(&root) {
            report.hit_groups += 1;
        } else {
            report.miss_groups += 1;
            if let Some(reason) = failed.get(&root) {
                match reason {
                    MissReason::MissingDomainChannel => report.missing_domain_channel += 1,
                    MissReason::MissingCornerDomain => report.missing_corner_domain += 1,
                    MissReason::NoCandidatePatch => report.no_candidate_patch += 1,
                    MissReason::PatchNotFound => report.patch_not_found += 1,
                    MissReason::DomainOutOfRange => report.domain_out_of_range += 1,
                    MissReason::SingularNormal => report.singular_normal += 1,
                }
            } else if discontinuous.contains(&root) {
                report.normal_discontinuity += 1;
            } else if constraints.contains_key(&root) {
                report.off_patch += 1;
            }
        }
    }
    for root in corner_groups {
        if out.contains_key(&root) {
            report.hit_corners += 1;
        } else {
            report.miss_corners += 1;
        }
    }
    (out, report)
}

#[cfg(not(all(feature = "bake", feature = "nurbs")))]
pub fn surface_normals_with_stats(
    _mesh: &EditMesh,
    _faces: &[i32],
    _face_normal_f64: &[f64],
    _groups: &mut UnionFind,
    _surfaces: &[RecordedPatch],
    _domain: CornerChannelKind,
) -> (BTreeMap<usize, Vec3>, SurfaceNormalReport) {
    (BTreeMap::new(), SurfaceNormalReport::default())
}

// ---------------------------------------------------------------------------
// P2-S1 SurfaceContract diagnostics (`surfaceDiagnostics` from `surface-contract.ts`)
// ---------------------------------------------------------------------------

fn fmt_i32_array(vals: &[i32]) -> String {
    let mut out = String::from("[");
    for (idx, &v) in vals.iter().enumerate() {
        if idx > 0 {
            out.push(',');
        }
        use std::fmt::Write as _;
        let _ = write!(out, "{v}");
    }
    out.push(']');
    out
}

fn fmt_pair_array(pairs: &[[i32; 2]]) -> String {
    let mut out = String::from("[");
    for (idx, pair) in pairs.iter().enumerate() {
        if idx > 0 {
            out.push(',');
        }
        use std::fmt::Write as _;
        let _ = write!(out, "[{},{}]", pair[0], pair[1]);
    }
    out.push(']');
    out
}

fn triangles_overlap_2d_exact(a: &[[f64; 2]; 3], b: &[[f64; 2]; 3]) -> bool {
    let sign_o = |p: [f64; 2], q: [f64; 2], r: [f64; 2]| -> i32 {
        let v = orient2d(p[0], p[1], q[0], q[1], r[0], r[1]);
        if v > 0.0 {
            1
        } else if v < 0.0 {
            -1
        } else {
            0
        }
    };
    let strictly_inside = |p: [f64; 2], t: &[[f64; 2]; 3]| -> bool {
        sign_o(t[0], t[1], p) > 0 && sign_o(t[1], t[2], p) > 0 && sign_o(t[2], t[0], p) > 0
    };
    let centroid = |t: &[[f64; 2]; 3]| -> [f64; 2] {
        [
            (t[0][0] + t[1][0] + t[2][0]) / 3.0,
            (t[0][1] + t[1][1] + t[2][1]) / 3.0,
        ]
    };
    if strictly_inside(centroid(a), b) || strictly_inside(centroid(b), a) {
        return true;
    }
    for k in 0..3 {
        if strictly_inside(a[k], b) || strictly_inside(b[k], a) {
            return true;
        }
        let p = a[k];
        let q = a[(k + 1) % 3];
        for l in 0..3 {
            let r = b[l];
            let t = b[(l + 1) % 3];
            if sign_o(p, q, r) * sign_o(p, q, t) < 0 && sign_o(r, t, p) * sign_o(r, t, q) < 0 {
                return true;
            }
        }
    }
    false
}

fn uv_overlap_pairs_exact(
    mesh: &EditMesh,
    faces: &[i32],
    channel: CornerChannelKind,
) -> Vec<[i32; 2]> {
    struct UvTri {
        face: i32,
        p: [[f64; 2]; 3],
        lo: f64,
        hi: f64,
    }
    let mut tris = Vec::new();
    for &f in faces {
        let halves = mesh.face_halves(f);
        let mut uvs = Vec::with_capacity(halves.len());
        let mut complete = true;
        for &h in &halves {
            if let Some(uv) = mesh.corner(channel, h) {
                uvs.push([uv[0] as f64, uv[1] as f64]);
            } else {
                complete = false;
                break;
            }
        }
        if !complete {
            continue;
        }
        let pts3: Vec<Vec3> = halves
            .iter()
            .map(|&h| mesh.position(mesh.h_vert[h as usize]))
            .collect();
        let Some(indices) = triangulate_loop(&pts3) else {
            continue;
        };
        for ch in indices.chunks_exact(3) {
            let mut p = [uvs[ch[0]], uvs[ch[1]], uvs[ch[2]]];
            let turn = orient2d(p[0][0], p[0][1], p[1][0], p[1][1], p[2][0], p[2][1]);
            if turn == 0.0 {
                continue;
            }
            if turn < 0.0 {
                p.reverse();
            }
            let lo = p[0][0].min(p[1][0]).min(p[2][0]);
            let hi = p[0][0].max(p[1][0]).max(p[2][0]);
            tris.push(UvTri { face: f, p, lo, hi });
        }
    }
    tris.sort_by(|a, b| a.lo.total_cmp(&b.lo));
    let mut seen: BTreeSet<(i32, i32)> = BTreeSet::new();
    let mut pairs: Vec<[i32; 2]> = Vec::new();
    for i in 0..tris.len() {
        let a = &tris[i];
        for b in tris.iter().skip(i + 1) {
            if b.lo >= a.hi {
                break;
            }
            if a.face == b.face {
                continue;
            }
            let lo = a.face.min(b.face);
            let hi = a.face.max(b.face);
            if seen.contains(&(lo, hi)) || !triangles_overlap_2d_exact(&a.p, &b.p) {
                continue;
            }
            seen.insert((lo, hi));
            pairs.push([lo, hi]);
        }
    }
    pairs
}

fn push_surface_diag(
    out: &mut Vec<ExportDiagnostic>,
    severity: &'static str,
    check: &'static str,
    extra_fields: &str,
) {
    let detail_json = if extra_fields.is_empty() {
        format!("{{\"check\":{}}}", json_escape(check))
    } else {
        format!("{{\"check\":{},{extra_fields}}}", json_escape(check))
    };
    out.push(ExportDiagnostic {
        severity,
        message: format!("surface {check}"),
        detail_json,
    });
}

/// Evaluate the P2-S1 `SurfaceContract` checks as `ExportDiagnostic` entries, matching
/// `surfaceDiagnostics` in `packages/modeling/src/surface-contract.ts`.
pub fn surface_contract_diagnostics(
    mesh: &EditMesh,
    contract: &SurfaceContract,
) -> Vec<ExportDiagnostic> {
    let mut out = Vec::new();
    let faces = mesh.faces();
    let default_need = [
        SurfaceChannel::Color,
        SurfaceChannel::Uv0,
        SurfaceChannel::Uv1,
    ];
    let need = contract.need.as_deref().unwrap_or(&default_need);
    let missing: Vec<String> = need
        .iter()
        .filter(|c| mesh.channels[c.channel_kind() as usize].is_none())
        .map(|c| c.as_str().to_string())
        .collect();
    if !missing.is_empty() {
        push_surface_diag(
            &mut out,
            "warn",
            "channel-missing",
            &format!("\"channels\":{}", fmt_string_array(&missing)),
        );
    }

    if mesh.channels[CornerChannelKind::Color as usize].is_some() {
        let mut bad = Vec::new();
        for &f in &faces {
            let off = mesh.face_halves(f).into_iter().any(|h| {
                mesh.corner(CornerChannelKind::Color, h)
                    .is_some_and(|c| c.iter().any(|&v| !v.is_finite() || v < 0.0 || v > 1.0))
            });
            if off {
                bad.push(f);
            }
        }
        if !bad.is_empty() {
            let capped = &bad[..bad.len().min(CONTRACT_MAX_FACES)];
            push_surface_diag(
                &mut out,
                "warn",
                "color-range",
                &format!(
                    "\"count\":{},\"faces\":{}",
                    bad.len(),
                    fmt_i32_array(capped)
                ),
            );
        }
    }

    if mesh.channels[CornerChannelKind::Uv1 as usize].is_some() {
        let mut bad = Vec::new();
        for &f in &faces {
            let off = mesh.face_halves(f).into_iter().any(|h| {
                mesh.corner(CornerChannelKind::Uv1, h).is_some_and(|c| {
                    c.iter().any(|&raw| {
                        let v = raw as f64;
                        !(v >= -CONTRACT_EDGE_SLACK && v <= 1.0 + CONTRACT_EDGE_SLACK)
                    })
                })
            });
            if off {
                bad.push(f);
            }
        }
        if !bad.is_empty() {
            let capped = &bad[..bad.len().min(CONTRACT_MAX_FACES)];
            push_surface_diag(
                &mut out,
                "warn",
                "uv1-range",
                &format!(
                    "\"count\":{},\"faces\":{}",
                    bad.len(),
                    fmt_i32_array(capped)
                ),
            );
        }
        if contract.unique_uv1 {
            let pairs = uv_overlap_pairs_exact(mesh, &faces, CornerChannelKind::Uv1);
            if !pairs.is_empty() {
                let capped = &pairs[..pairs.len().min(CONTRACT_MAX_FACES)];
                push_surface_diag(
                    &mut out,
                    "warn",
                    "uv1-overlap",
                    &format!(
                        "\"count\":{},\"pairs\":{}",
                        pairs.len(),
                        fmt_pair_array(capped)
                    ),
                );
            }
        }
    }

    if mesh.channels[CornerChannelKind::Uv0 as usize].is_none() {
        return out;
    }

    let mut exempt: BTreeSet<i32> = BTreeSet::new();
    for name in &contract.tiling {
        let tag = mesh.find_tag_index(name);
        if tag < 0 {
            continue;
        }
        for &f in &faces {
            if mesh.has_tag(f, tag) {
                exempt.insert(f);
            }
        }
    }

    let mut straddle = Vec::new();
    let mut non_finite = Vec::new();
    let mut cell_of: Vec<(i32, [i64; 2])> = Vec::new();
    for &f in &faces {
        if exempt.contains(&f) {
            continue;
        }
        let mut corners: Vec<[f64; 2]> = Vec::new();
        for h in mesh.face_halves(f) {
            if let Some(c) = mesh.corner(CornerChannelKind::Uv0, h) {
                corners.push([c[0] as f64, c[1] as f64]);
            }
        }
        if corners.is_empty() {
            continue;
        }
        if corners
            .iter()
            .any(|c| !c[0].is_finite() || !c[1].is_finite())
        {
            non_finite.push(f);
            continue;
        }
        let inv = 1.0 / (corners.len() as f64);
        let u = corners.iter().map(|c| c[0]).sum::<f64>() * inv;
        let v = corners.iter().map(|c| c[1]).sum::<f64>() * inv;
        let cell = [u.floor() as i64, v.floor() as i64];
        cell_of.push((f, cell));
        let lo_u = (cell[0] as f64) - CONTRACT_EDGE_SLACK;
        let hi_u = (cell[0] as f64) + 1.0 + CONTRACT_EDGE_SLACK;
        let lo_v = (cell[1] as f64) - CONTRACT_EDGE_SLACK;
        let hi_v = (cell[1] as f64) + 1.0 + CONTRACT_EDGE_SLACK;
        if corners
            .iter()
            .any(|c| c[0] < lo_u || c[0] > hi_u || c[1] < lo_v || c[1] > hi_v)
        {
            straddle.push(f);
        }
    }

    if !non_finite.is_empty() {
        let capped = &non_finite[..non_finite.len().min(CONTRACT_MAX_FACES)];
        push_surface_diag(
            &mut out,
            "warn",
            "uv0-range",
            &format!(
                "\"count\":{},\"faces\":{}",
                non_finite.len(),
                fmt_i32_array(capped)
            ),
        );
    }
    if !straddle.is_empty() {
        let capped = &straddle[..straddle.len().min(CONTRACT_MAX_FACES)];
        push_surface_diag(
            &mut out,
            "warn",
            "zone-straddle",
            &format!(
                "\"count\":{},\"faces\":{}",
                straddle.len(),
                fmt_i32_array(capped)
            ),
        );
    }

    if let Some(zones) = &contract.zones {
        let resolved: Vec<(i32, [i64; 2])> = zones
            .iter()
            .filter_map(|(name, &cell)| {
                let tag = mesh.find_tag_index(name);
                if tag >= 0 {
                    Some((tag, cell))
                } else {
                    None
                }
            })
            .collect();
        // Preserve first-seen reason order matching JS `Map<string, number[]>`.
        let mut rows: Vec<(&'static str, Vec<i32>)> = Vec::new();
        let mut add_row = |reason: &'static str, face: i32| {
            if let Some((_, list)) = rows.iter_mut().find(|(r, _)| *r == reason) {
                list.push(face);
            } else {
                rows.push((reason, vec![face]));
            }
        };
        let mut wanted: Vec<[i64; 2]> = Vec::new();
        for &(f, cell) in &cell_of {
            wanted.clear();
            for &(tag, zcell) in &resolved {
                if mesh.has_tag(f, tag) {
                    wanted.push(zcell);
                }
            }
            if wanted.is_empty() {
                add_row("no-zone", f);
                continue;
            }
            let first = wanted[0];
            if wanted.iter().any(|&w| w != first) {
                add_row("ambiguous", f);
            } else if first != cell {
                add_row("mismatch", f);
            }
        }
        for (reason, list) in rows {
            let capped = &list[..list.len().min(CONTRACT_MAX_FACES)];
            push_surface_diag(
                &mut out,
                "warn",
                "zone-unknown",
                &format!(
                    "\"reason\":{},\"count\":{},\"faces\":{}",
                    json_escape(reason),
                    list.len(),
                    fmt_i32_array(capped)
                ),
            );
        }
    }

    if !exempt.is_empty() {
        push_surface_diag(
            &mut out,
            "info",
            "zone-unknown",
            &format!(
                "\"reason\":\"exempt\",\"tags\":{},\"count\":{}",
                fmt_string_array(&contract.tiling),
                exempt.len()
            ),
        );
    }

    out
}

// ---------------------------------------------------------------------------
// JSON parsers for `domain`, `surfaces`, `surface`, and `edge_kinds_from_json`
// ---------------------------------------------------------------------------

pub(super) fn parse_corner_channel_name(name: &str) -> Option<CornerChannelKind> {
    match name {
        "uv0" => Some(CornerChannelKind::Uv0),
        "uv1" => Some(CornerChannelKind::Uv1),
        "uv2" => Some(CornerChannelKind::Uv2),
        "uv3" => Some(CornerChannelKind::Uv3),
        "uv4" => Some(CornerChannelKind::Uv4),
        "uv5" => Some(CornerChannelKind::Uv5),
        "uv6" => Some(CornerChannelKind::Uv6),
        "uv7" => Some(CornerChannelKind::Uv7),
        "color" => Some(CornerChannelKind::Color),
        "domain" => Some(CornerChannelKind::Domain),
        _ => None,
    }
}

fn bad_arg(msg: &str) -> ExportError {
    ExportError::new("model-invalid-argument", msg, "{}", None)
}

#[cfg(all(feature = "bake", feature = "nurbs"))]
fn parse_f64_array(cur: &mut JsonCursor<'_>, ctx: &str) -> Result<Vec<f64>, ExportError> {
    if !cur.eat(b'[') {
        return Err(bad_arg(ctx));
    }
    let mut out = Vec::new();
    if cur.eat(b']') {
        return Ok(out);
    }
    loop {
        let v = cur.parse_f64().ok_or_else(|| bad_arg(ctx))?;
        out.push(v);
        if cur.eat(b',') {
            continue;
        }
        if cur.eat(b']') {
            return Ok(out);
        }
        return Err(bad_arg(ctx));
    }
}

#[cfg(all(feature = "bake", feature = "nurbs"))]
fn parse_p3(cur: &mut JsonCursor<'_>) -> Result<P3, ExportError> {
    let ctx = "surface control point must be [x, y, z]";
    if !cur.eat(b'[') {
        return Err(bad_arg(ctx));
    }
    let x = cur.parse_f64().ok_or_else(|| bad_arg(ctx))?;
    if !cur.eat(b',') {
        return Err(bad_arg(ctx));
    }
    let y = cur.parse_f64().ok_or_else(|| bad_arg(ctx))?;
    if !cur.eat(b',') {
        return Err(bad_arg(ctx));
    }
    let z = cur.parse_f64().ok_or_else(|| bad_arg(ctx))?;
    if !cur.eat(b']') {
        return Err(bad_arg(ctx));
    }
    Ok([x, y, z])
}

#[cfg(all(feature = "bake", feature = "nurbs"))]
fn parse_points_grid(cur: &mut JsonCursor<'_>) -> Result<(usize, usize, Vec<P3>), ExportError> {
    let ctx = "surface.points must be a non-empty 2D grid of [x, y, z]";
    if !cur.eat(b'[') {
        return Err(bad_arg(ctx));
    }
    if cur.eat(b']') {
        return Err(bad_arg(ctx));
    }
    let mut rows: Vec<Vec<P3>> = Vec::new();
    loop {
        if !cur.eat(b'[') {
            return Err(bad_arg(ctx));
        }
        let mut row = Vec::new();
        if !cur.eat(b']') {
            loop {
                row.push(parse_p3(cur)?);
                if cur.eat(b',') {
                    continue;
                }
                if cur.eat(b']') {
                    break;
                }
                return Err(bad_arg(ctx));
            }
        }
        rows.push(row);
        if cur.eat(b',') {
            continue;
        }
        if cur.eat(b']') {
            break;
        }
        return Err(bad_arg(ctx));
    }
    let nu = rows.len();
    let nv = rows.first().map_or(0, Vec::len);
    if nu == 0 || nv == 0 || rows.iter().any(|r| r.len() != nv) {
        return Err(bad_arg(ctx));
    }
    let mut flat = Vec::with_capacity(nu * nv);
    for row in rows {
        flat.extend(row);
    }
    Ok((nu, nv, flat))
}

#[cfg(all(feature = "bake", feature = "nurbs"))]
fn parse_weights_grid(cur: &mut JsonCursor<'_>) -> Result<(usize, usize, Vec<f64>), ExportError> {
    let ctx = "surface.weights must be a 2D grid of positive numbers";
    if !cur.eat(b'[') {
        return Err(bad_arg(ctx));
    }
    if cur.eat(b']') {
        return Ok((0, 0, Vec::new()));
    }
    let mut rows: Vec<Vec<f64>> = Vec::new();
    loop {
        rows.push(parse_f64_array(cur, ctx)?);
        if cur.eat(b',') {
            continue;
        }
        if cur.eat(b']') {
            break;
        }
        return Err(bad_arg(ctx));
    }
    let nu = rows.len();
    let nv = rows.first().map_or(0, Vec::len);
    if rows.iter().any(|r| r.len() != nv) {
        return Err(bad_arg(ctx));
    }
    let mut flat = Vec::with_capacity(nu * nv);
    for row in rows {
        flat.extend(row);
    }
    Ok((nu, nv, flat))
}

#[cfg(all(feature = "bake", feature = "nurbs"))]
fn parse_nurbs_surface_json(cur: &mut JsonCursor<'_>) -> Result<NurbsSurface, ExportError> {
    let ctx = "surface must be a valid NurbsSurface JSON object";
    if !cur.eat(b'{') {
        return Err(bad_arg(ctx));
    }
    let mut degree_u: Option<usize> = None;
    let mut degree_v: Option<usize> = None;
    let mut points_grid: Option<(usize, usize, Vec<P3>)> = None;
    let mut weights_grid: Option<(usize, usize, Vec<f64>)> = None;
    let mut knots_u: Option<Vec<f64>> = None;
    let mut knots_v: Option<Vec<f64>> = None;

    if !cur.eat(b'}') {
        loop {
            let key = cur.parse_string().ok_or_else(|| bad_arg(ctx))?;
            if !cur.eat(b':') {
                return Err(bad_arg(ctx));
            }
            match key.as_str() {
                "degreeU" => {
                    let v = cur.parse_f64().ok_or_else(|| bad_arg(ctx))?;
                    if !v.is_finite() || v < 0.0 || v.fract() != 0.0 {
                        return Err(bad_arg(ctx));
                    }
                    degree_u = Some(v as usize);
                }
                "degreeV" => {
                    let v = cur.parse_f64().ok_or_else(|| bad_arg(ctx))?;
                    if !v.is_finite() || v < 0.0 || v.fract() != 0.0 {
                        return Err(bad_arg(ctx));
                    }
                    degree_v = Some(v as usize);
                }
                "points" => points_grid = Some(parse_points_grid(cur)?),
                "weights" => {
                    if !cur.eat_null() {
                        weights_grid = Some(parse_weights_grid(cur)?);
                    }
                }
                "knotsU" => knots_u = Some(parse_f64_array(cur, ctx)?),
                "knotsV" => knots_v = Some(parse_f64_array(cur, ctx)?),
                _ => {
                    cur.skip_value().ok_or_else(|| bad_arg(ctx))?;
                }
            }
            if cur.eat(b',') {
                continue;
            }
            if cur.eat(b'}') {
                break;
            }
            return Err(bad_arg(ctx));
        }
    }

    let (nu, nv, points) = points_grid.ok_or_else(|| bad_arg(ctx))?;
    let weights = match weights_grid {
        Some((wnu, wnv, ws)) => {
            if wnu != nu || wnv != nv {
                return Err(bad_arg(
                    "surface.weights dimensions must match surface.points",
                ));
            }
            Some(ws)
        }
        None => None,
    };
    let surface = NurbsSurface {
        degree_u: degree_u.ok_or_else(|| bad_arg(ctx))?,
        degree_v: degree_v.ok_or_else(|| bad_arg(ctx))?,
        nu,
        nv,
        points,
        weights,
        knots_u: knots_u.ok_or_else(|| bad_arg(ctx))?,
        knots_v: knots_v.ok_or_else(|| bad_arg(ctx))?,
    };
    check_surface(&surface)
        .map_err(|e| ExportError::new("model-invalid-argument", e.message, e.detail_json, None))?;
    Ok(surface)
}

#[cfg(all(feature = "bake", feature = "nurbs"))]
fn parse_recorded_patch_json(cur: &mut JsonCursor<'_>) -> Result<RecordedPatch, ExportError> {
    let ctx = "recorded patch must be { name, surface }";
    if !cur.eat(b'{') {
        return Err(bad_arg(ctx));
    }
    let mut name: Option<String> = None;
    let mut surface: Option<NurbsSurface> = None;
    if !cur.eat(b'}') {
        loop {
            let key = cur.parse_string().ok_or_else(|| bad_arg(ctx))?;
            if !cur.eat(b':') {
                return Err(bad_arg(ctx));
            }
            match key.as_str() {
                "name" => name = Some(cur.parse_string().ok_or_else(|| bad_arg(ctx))?),
                "surface" => surface = Some(parse_nurbs_surface_json(cur)?),
                _ => {
                    cur.skip_value().ok_or_else(|| bad_arg(ctx))?;
                }
            }
            if cur.eat(b',') {
                continue;
            }
            if cur.eat(b'}') {
                break;
            }
            return Err(bad_arg(ctx));
        }
    }
    Ok(RecordedPatch {
        name: name.ok_or_else(|| bad_arg(ctx))?,
        surface: surface.ok_or_else(|| bad_arg(ctx))?,
    })
}

#[cfg(all(feature = "bake", feature = "nurbs"))]
pub(super) fn parse_recorded_patches_json(
    cur: &mut JsonCursor<'_>,
) -> Result<Vec<RecordedPatch>, ExportError> {
    let ctx = "surfaces must be a JSON array of { name, surface }";
    if !cur.eat(b'[') {
        return Err(bad_arg(ctx));
    }
    let mut out = Vec::new();
    if cur.eat(b']') {
        return Ok(out);
    }
    loop {
        out.push(parse_recorded_patch_json(cur)?);
        if cur.eat(b',') {
            continue;
        }
        if cur.eat(b']') {
            return Ok(out);
        }
        return Err(bad_arg(ctx));
    }
}

#[cfg(not(all(feature = "bake", feature = "nurbs")))]
pub(super) fn parse_recorded_patches_json(
    cur: &mut JsonCursor<'_>,
) -> Result<Vec<RecordedPatch>, ExportError> {
    let ctx = "surfaces must be a JSON array of { name, surface }";
    if !cur.eat(b'[') {
        return Err(bad_arg(ctx));
    }
    if cur.eat(b']') {
        return Ok(Vec::new());
    }
    Err(bad_arg(
        "recorded NURBS surface normals require the 'bake' and 'nurbs' kernel features",
    ))
}

pub(super) fn parse_recorded_patches_str(json: &str) -> Result<Vec<RecordedPatch>, ExportError> {
    let trimmed = json.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    let mut cur = JsonCursor::new(trimmed);
    if cur.eat_null() {
        return Ok(Vec::new());
    }
    parse_recorded_patches_json(&mut cur)
}

fn parse_string_array(cur: &mut JsonCursor<'_>, ctx: &str) -> Result<Vec<String>, ExportError> {
    if !cur.eat(b'[') {
        return Err(bad_arg(ctx));
    }
    let mut out = Vec::new();
    if cur.eat(b']') {
        return Ok(out);
    }
    loop {
        out.push(cur.parse_string().ok_or_else(|| bad_arg(ctx))?);
        if cur.eat(b',') {
            continue;
        }
        if cur.eat(b']') {
            return Ok(out);
        }
        return Err(bad_arg(ctx));
    }
}

fn parse_zones_map(cur: &mut JsonCursor<'_>) -> Result<BTreeMap<String, [i64; 2]>, ExportError> {
    let ctx = "surface.zones must map tag names to [i, j] integer cells";
    if !cur.eat(b'{') {
        return Err(bad_arg(ctx));
    }
    let mut map = BTreeMap::new();
    if cur.eat(b'}') {
        return Ok(map);
    }
    loop {
        let key = cur.parse_string().ok_or_else(|| bad_arg(ctx))?;
        if !cur.eat(b':') || !cur.eat(b'[') {
            return Err(bad_arg(ctx));
        }
        let u = cur.parse_f64().ok_or_else(|| bad_arg(ctx))?;
        if !cur.eat(b',') {
            return Err(bad_arg(ctx));
        }
        let v = cur.parse_f64().ok_or_else(|| bad_arg(ctx))?;
        if !cur.eat(b']') || !u.is_finite() || !v.is_finite() {
            return Err(bad_arg(ctx));
        }
        map.insert(key, [u as i64, v as i64]);
        if cur.eat(b',') {
            continue;
        }
        if cur.eat(b'}') {
            return Ok(map);
        }
        return Err(bad_arg(ctx));
    }
}

pub(super) fn parse_surface_contract_json(
    cur: &mut JsonCursor<'_>,
) -> Result<SurfaceContract, ExportError> {
    let ctx = "surface must be a valid SurfaceContract JSON object";
    if !cur.eat(b'{') {
        return Err(bad_arg(ctx));
    }
    let mut contract = SurfaceContract::default();
    if cur.eat(b'}') {
        return Ok(contract);
    }
    loop {
        let key = cur.parse_string().ok_or_else(|| bad_arg(ctx))?;
        if !cur.eat(b':') {
            return Err(bad_arg(ctx));
        }
        match key.as_str() {
            "zones" => {
                if !cur.eat_null() {
                    contract.zones = Some(parse_zones_map(cur)?);
                }
            }
            "tiling" => {
                if !cur.eat_null() {
                    contract.tiling = parse_string_array(cur, ctx)?;
                }
            }
            "need" => {
                if !cur.eat_null() {
                    let raw = parse_string_array(cur, ctx)?;
                    let mut channels = Vec::with_capacity(raw.len());
                    for s in raw {
                        let ch = SurfaceChannel::from_name(&s).ok_or_else(|| {
                            bad_arg("surface.need channels must be color, uv0, or uv1")
                        })?;
                        channels.push(ch);
                    }
                    contract.need = Some(channels);
                }
            }
            "uniqueUv1" => {
                if !cur.eat_null() {
                    contract.unique_uv1 = cur.parse_bool().ok_or_else(|| bad_arg(ctx))?;
                }
            }
            _ => {
                cur.skip_value().ok_or_else(|| bad_arg(ctx))?;
            }
        }
        if cur.eat(b',') {
            continue;
        }
        if cur.eat(b'}') {
            break;
        }
        return Err(bad_arg(ctx));
    }
    Ok(contract)
}

/// Compute `edge_kinds` from a JSON-encoded `NormalMode` (defaulting to `smooth` if empty).
pub fn edge_kinds_from_json(mesh: &EditMesh, normals_json: &str) -> Result<Vec<u8>, ExportError> {
    let trimmed = normals_json.trim();
    let normals = if trimmed.is_empty() {
        NormalMode::default()
    } else {
        let mut cur = JsonCursor::new(trimmed);
        if cur.eat_null() {
            NormalMode::default()
        } else {
            parse_normal_mode_json(&mut cur, None)?
        }
    };
    Ok(edge_kinds(mesh, &normals))
}

// ---------------------------------------------------------------------------
// Unit tests
// ---------------------------------------------------------------------------

#[cfg(all(test, feature = "bake", feature = "nurbs", feature = "freeform"))]
mod tests {
    use super::*;
    use crate::freeform::tessellate::{append_surface, SurfaceOptions};
    use crate::freeform::types::SurfacePatch;
    use crate::mesh::EDGE_SHARP;
    use crate::ops::primitives::{
        append_box, append_plane, append_sphere, mark_edge_flags, tag_faces, translate_faces,
        Attribution,
    };
    use crate::ops::wave2::mirror;
    use crate::query::export_mesh::{
        encode_export_packet, export_mesh, export_mesh_from_json,
        export_mesh_with_surface_from_json, ExportMeshOptions, NormalShading, NormalSplit,
        EDGE_KIND_BOUNDARY, EDGE_KIND_CREASE, EDGE_KIND_HARD, EDGE_KIND_SEAM, EDGE_KIND_SMOOTH,
    };
    use crate::uv::{project_uv, ProjectionMode};

    fn cylinder_patch(r: f64, z0: f64, z1: f64) -> NurbsSurface {
        let w = std::f64::consts::FRAC_1_SQRT_2;
        NurbsSurface {
            degree_u: 2,
            degree_v: 1,
            nu: 3,
            nv: 2,
            points: vec![
                [r, 0.0, z0],
                [r, 0.0, z1],
                [r, r, z0],
                [r, r, z1],
                [0.0, r, z0],
                [0.0, r, z1],
            ],
            weights: Some(vec![1.0, 1.0, w, w, 1.0, 1.0]),
            knots_u: vec![0.0, 0.0, 0.0, 1.0, 1.0, 1.0],
            knots_v: vec![0.0, 0.0, 1.0, 1.0],
        }
    }

    fn plane_patch(a: P3, b: P3, c: P3, d: P3) -> NurbsSurface {
        NurbsSurface {
            degree_u: 1,
            degree_v: 1,
            nu: 2,
            nv: 2,
            points: vec![a, b, c, d],
            weights: None,
            knots_u: vec![0.0, 0.0, 1.0, 1.0],
            knots_v: vec![0.0, 0.0, 1.0, 1.0],
        }
    }

    fn mirror_surface_axis(surface: &NurbsSurface, axis: usize) -> NurbsSurface {
        let mut out = surface.clone();
        for pt in &mut out.points {
            pt[axis] = -pt[axis];
        }
        out
    }

    fn build_surface_mesh(
        patches: &[(&str, NurbsSurface)],
        chord: f64,
    ) -> (EditMesh, Vec<RecordedPatch>) {
        let mut mesh = EditMesh::new();
        let inputs: Vec<SurfacePatch> = patches
            .iter()
            .map(|(name, surface)| SurfacePatch {
                name: Some((*name).to_string()),
                surface: surface.clone(),
                trims: Vec::new(),
                imprints: Vec::new(),
                flip: false,
                inflections: None,
                transition: None,
                support: None,
            })
            .collect();
        let mut opts = SurfaceOptions::default();
        opts.patches = inputs;
        opts.chord = Some(chord);
        append_surface(&mut mesh, &opts).unwrap();
        let faces = mesh.faces();
        project_uv(
            &mut mesh,
            &faces,
            ProjectionMode::Box,
            1,
            1.0,
            CornerChannelKind::Uv0,
        )
        .unwrap();
        let recorded = patches
            .iter()
            .map(|(name, surface)| RecordedPatch {
                name: (*name).to_string(),
                surface: surface.clone(),
            })
            .collect();
        (mesh, recorded)
    }

    fn radial_error_deg(positions: &[f32], normals: &[f32]) -> f64 {
        let mut worst = 0.0f64;
        for i in 0..(positions.len() / 3) {
            let rx = positions[3 * i] as f64;
            let ry = positions[3 * i + 1] as f64;
            let l = rx.hypot(ry);
            let c = ((rx * (normals[3 * i] as f64) + ry * (normals[3 * i + 1] as f64)) / l).abs();
            worst = worst.max(c.min(1.0).acos().to_degrees());
        }
        worst
    }

    fn surface_to_json(s: &NurbsSurface) -> String {
        let mut rows = Vec::with_capacity(s.nu);
        for i in 0..s.nu {
            let mut cols = Vec::with_capacity(s.nv);
            for j in 0..s.nv {
                let p = s.point_at(i, j);
                cols.push(format!("[{},{},{}]", p[0], p[1], p[2]));
            }
            rows.push(format!("[{}]", cols.join(",")));
        }
        let weights_part = if let Some(ws) = &s.weights {
            let mut wrows = Vec::with_capacity(s.nu);
            for i in 0..s.nu {
                let mut wcols = Vec::with_capacity(s.nv);
                for j in 0..s.nv {
                    wcols.push(format!("{}", ws[i * s.nv + j]));
                }
                wrows.push(format!("[{}]", wcols.join(",")));
            }
            format!(",\"weights\":[{}]", wrows.join(","))
        } else {
            String::new()
        };
        let ku: Vec<String> = s.knots_u.iter().map(|v| format!("{v}")).collect();
        let kv: Vec<String> = s.knots_v.iter().map(|v| format!("{v}")).collect();
        format!(
            "{{\"degreeU\":{},\"degreeV\":{},\"points\":[{}]{},\"knotsU\":[{}],\"knotsV\":[{}]}}",
            s.degree_u,
            s.degree_v,
            rows.join(","),
            weights_part,
            ku.join(","),
            kv.join(","),
        )
    }

    #[test]
    fn exact_patch_normals_on_coarse_cylinder_beat_weighted_and_match_json_path() {
        let cyl = cylinder_patch(0.3, 0.0, 0.2);
        let (mesh, patches) = build_surface_mesh(&[("barrel", cyl.clone())], 0.002);

        let exact = export_mesh(
            &mesh,
            &ExportMeshOptions {
                normals: NormalMode {
                    shading: NormalShading::Surface,
                    split: None,
                    sharp_angle_deg: None,
                },
                compact: true,
                surfaces: patches.clone(),
                ..Default::default()
            },
        )
        .unwrap();
        let weighted = export_mesh(
            &mesh,
            &ExportMeshOptions {
                normals: NormalMode {
                    shading: NormalShading::Weighted {
                        bevel_borrow: None,
                        face_weight: BTreeMap::new(),
                    },
                    split: None,
                    sharp_angle_deg: None,
                },
                compact: true,
                ..Default::default()
            },
        )
        .unwrap();

        assert!(radial_error_deg(&exact.positions, &exact.normals) < 0.5);
        assert!(radial_error_deg(&weighted.positions, &weighted.normals) > 1.0);
        let [hit, total] = exact.exact_normals.expect("exact_normals reported");
        assert_eq!(hit, total);
        assert!(weighted.exact_normals.is_none());
        assert!(exact.diagnostics.is_empty());

        // Same export via JSON options produces byte-for-byte identical FMEX packet.
        let opts_json = format!(
            "{{\"normals\":{{\"mode\":\"surface\"}},\"compact\":true,\"surfaces\":[{{\"name\":\"barrel\",\"surface\":{}}}]}}",
            surface_to_json(&cyl)
        );
        let from_json = export_mesh_from_json(&mesh, &opts_json, None).unwrap();
        assert_eq!(
            encode_export_packet(&exact),
            encode_export_packet(&from_json)
        );
        assert!(from_json
            .report_json
            .contains(&format!("\"exactNormals\":[{hit},{total}]")));
    }

    #[test]
    fn smooth_seam_shares_exact_normal_and_crease_falls_back_to_weighted() {
        let exact_at = |deg: f64| -> [usize; 2] {
            let t = deg.to_radians();
            let e = [0.1 * t.cos(), 0.0, 0.1 * t.sin()];
            let a = plane_patch(
                [-0.1, 0.0, 0.0],
                [-0.1, 0.1, 0.0],
                [0.0, 0.0, 0.0],
                [0.0, 0.1, 0.0],
            );
            let b = plane_patch([0.0, 0.0, 0.0], [0.0, 0.1, 0.0], e, [e[0], 0.1, e[2]]);
            let (mesh, patches) = build_surface_mesh(&[("a", a), ("b", b)], 0.001);
            let out = export_mesh(
                &mesh,
                &ExportMeshOptions {
                    normals: NormalMode {
                        shading: NormalShading::Surface,
                        split: None,
                        sharp_angle_deg: None,
                    },
                    compact: true,
                    surfaces: patches,
                    ..Default::default()
                },
            )
            .unwrap();
            out.exact_normals.unwrap()
        };
        assert_eq!(exact_at(0.0), [6, 6]);
        assert_eq!(exact_at(90.0), [4, 6]);
    }

    #[test]
    fn translated_corners_fall_back_to_weighted_and_all_moved_emits_info_diagnostic() {
        let (mut mesh, patches) = build_surface_mesh(
            &[
                ("half0", cylinder_patch(0.3, 0.0, 0.1)),
                ("half1", cylinder_patch(0.3, 0.1, 0.2)),
            ],
            0.004,
        );
        let half1_tag = mesh.find_tag_index("half1");
        let half1_faces: Vec<i32> = mesh
            .faces()
            .into_iter()
            .filter(|&f| mesh.has_tag(f, half1_tag))
            .collect();
        translate_faces(&mut mesh, &half1_faces, [0.0, 0.0, 0.01]).unwrap();

        let exact = export_mesh(
            &mesh,
            &ExportMeshOptions {
                normals: NormalMode {
                    shading: NormalShading::Surface,
                    split: None,
                    sharp_angle_deg: None,
                },
                compact: true,
                surfaces: patches.clone(),
                ..Default::default()
            },
        )
        .unwrap();
        let weighted = export_mesh(
            &mesh,
            &ExportMeshOptions {
                normals: NormalMode {
                    shading: NormalShading::Weighted {
                        bevel_borrow: None,
                        face_weight: BTreeMap::new(),
                    },
                    split: None,
                    sharp_angle_deg: None,
                },
                compact: true,
                ..Default::default()
            },
        )
        .unwrap();
        let [hit, total] = exact.exact_normals.unwrap();
        assert!(hit > 0 && hit < total);
        let mut same = 0usize;
        for i in 0..(exact.vertex_count as usize) {
            if exact.positions[3 * i + 2] > 0.15 {
                if exact.normals[3 * i..3 * i + 3] == weighted.normals[3 * i..3 * i + 3] {
                    same += 1;
                }
            }
        }
        assert!(same > 0);

        // Moving all faces off their recorded patches produces exactNormals = [0, total] + info diagnostic.
        let all_faces = mesh.faces();
        translate_faces(&mut mesh, &all_faces, [0.1, 0.0, 0.0]).unwrap();
        let moved = export_mesh(
            &mesh,
            &ExportMeshOptions {
                normals: NormalMode {
                    shading: NormalShading::Surface,
                    split: None,
                    sharp_angle_deg: None,
                },
                compact: true,
                surfaces: patches,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(moved.exact_normals.unwrap()[0], 0);
        assert_eq!(moved.diagnostics.len(), 1);
        assert_eq!(moved.diagnostics[0].severity, "info");
        assert!(moved.report_json.contains("\"patches\":2"));
    }

    #[test]
    fn pole_limit_normal_mirrored_patches_and_custom_domain_channel() {
        // Quarter dome of revolution: t = 1 collapses to a pole with limit normal (0, 0, 1).
        let w = std::f64::consts::FRAC_1_SQRT_2;
        let profile = [[0.1, 0.0, 0.0], [0.1, 0.0, 0.1], [0.0, 0.0, 0.1]];
        let turn = |p: P3, k: usize| -> P3 {
            match k {
                0 => p,
                1 => [p[0], p[0], p[2]],
                _ => [0.0, p[0], p[2]],
            }
        };
        let mut pts = Vec::new();
        for k in 0..3 {
            for &p in &profile {
                pts.push(turn(p, k));
            }
        }
        let dome = NurbsSurface {
            degree_u: 2,
            degree_v: 2,
            nu: 3,
            nv: 3,
            points: pts,
            weights: Some(vec![1.0, 1.0, 1.0, w, w, w, 1.0, 1.0, 1.0]),
            knots_u: vec![0.0, 0.0, 0.0, 1.0, 1.0, 1.0],
            knots_v: vec![0.0, 0.0, 0.0, 1.0, 1.0, 1.0],
        };
        let (mut mesh, patches) = build_surface_mesh(&[("dome", dome)], 0.002);

        // Copy `(u, v)` from `Domain` to `Uv2` to verify custom `domain` and `normalDomain` reporting.
        for f in mesh.faces() {
            for h in mesh.face_halves(f) {
                let dom = mesh.corner(CornerChannelKind::Domain, h).unwrap().to_vec();
                mesh.set_corner(CornerChannelKind::Uv2, h, &[dom[1], dom[2]]);
            }
        }
        let out = export_mesh(
            &mesh,
            &ExportMeshOptions {
                normals: NormalMode {
                    shading: NormalShading::Surface,
                    split: None,
                    sharp_angle_deg: None,
                },
                compact: true,
                surfaces: patches,
                domain: Some(CornerChannelKind::Uv2),
                ..Default::default()
            },
        )
        .unwrap();
        let [hit, total] = out.exact_normals.unwrap();
        assert_eq!(hit, total);
        assert_eq!(out.normal_domain, Some("uv2"));
        assert!(out.report_json.contains("\"normalDomain\":\"uv2\""));
        let mut poles = 0usize;
        for i in 0..(out.vertex_count as usize) {
            let r = (out.positions[3 * i] as f64).hypot(out.positions[3 * i + 1] as f64);
            if r <= 1e-6 {
                poles += 1;
                let deg = (out.normals[3 * i + 2] as f64).min(1.0).acos().to_degrees();
                assert!(deg < 0.01, "pole normal error {deg} deg");
            }
        }
        assert!(poles > 0);

        // Mirrored quarter cylinder: reflected patch `.mirror` reverses su x sv, oriented by face normal.
        let cyl = cylinder_patch(0.3, 0.0, 0.2);
        let (mut m2, mut p2) = build_surface_mesh(&[("barrel", cyl.clone())], 0.002);
        mirror(&mut m2, 0, 1e-6).unwrap();
        p2.push(RecordedPatch {
            name: "barrel.mirror".to_string(),
            surface: mirror_surface_axis(&cyl, 0),
        });
        let out2 = export_mesh(
            &m2,
            &ExportMeshOptions {
                normals: NormalMode {
                    shading: NormalShading::Surface,
                    split: None,
                    sharp_angle_deg: None,
                },
                compact: true,
                surfaces: p2,
                ..Default::default()
            },
        )
        .unwrap();
        let [hit2, total2] = out2.exact_normals.unwrap();
        assert_eq!(hit2, total2);
        assert!(radial_error_deg(&out2.positions, &out2.normals) < 0.5);
    }

    #[test]
    fn cusp_cone_point_rejects_discontinuous_fan_normals() {
        let mut pts = Vec::new();
        for i in 0..4 {
            for j in 0..3 {
                let x = if j == 0 {
                    [0.0, 0.05, 0.05, 0.1][i]
                } else {
                    [0.0, 0.035, 0.065, 0.1][i]
                };
                pts.push([
                    x,
                    (j as f64) * 0.05,
                    0.02 * (x * 30.0).sin() + 0.01 * (j * j) as f64,
                ]);
            }
        }
        let cusp = NurbsSurface {
            degree_u: 2,
            degree_v: 2,
            nu: 4,
            nv: 3,
            points: pts,
            weights: None,
            knots_u: vec![0.0, 0.0, 0.0, 0.5, 1.0, 1.0, 1.0],
            knots_v: vec![0.0, 0.0, 0.0, 1.0, 1.0, 1.0],
        };
        let (mesh, patches) = build_surface_mesh(&[("cusp", cusp)], 0.002);
        let out = export_mesh(
            &mesh,
            &ExportMeshOptions {
                normals: NormalMode {
                    shading: NormalShading::Surface,
                    split: None,
                    sharp_angle_deg: None,
                },
                compact: true,
                surfaces: patches,
                ..Default::default()
            },
        )
        .unwrap();
        let [hit, total] = out.exact_normals.unwrap();
        assert!(hit > 0 && hit < total);
    }

    #[test]
    fn surface_contract_diagnostics_match_all_checks_and_boundaries() {
        let make_asset = || -> EditMesh {
            let mut m = EditMesh::new();
            append_plane(&mut m, 1.0, 1.0, 2, 1, [0.0; 3], Attribution::default()).unwrap();
            let faces = m.faces();
            let mut glass_faces = Vec::new();
            let mut hull_faces = Vec::new();
            for &f in &faces {
                let c = crate::mesh::geom::face_centroid(&m, f);
                if c[0] > 0.0 {
                    glass_faces.push(f);
                } else {
                    hull_faces.push(f);
                }
            }
            tag_faces(&mut m, &glass_faces, "glass").unwrap();
            tag_faces(&mut m, &hull_faces, "hull").unwrap();
            let glass_tag = m.find_tag_index("glass");
            for &f in &faces {
                let cell = if m.has_tag(f, glass_tag) {
                    1.0f32
                } else {
                    0.0f32
                };
                for h in m.face_halves(f) {
                    let p = m.position(m.h_vert[h as usize]);
                    let lx = (p[0] + 0.5).clamp(0.0, 1.0) as f32;
                    let ly = (p[1] + p[2] + 0.5).clamp(0.0, 1.0) as f32;
                    m.set_corner(
                        CornerChannelKind::Uv0,
                        h,
                        &[cell + 0.1 + 0.8 * lx, 0.1 + 0.8 * ly],
                    );
                    m.set_corner(CornerChannelKind::Uv1, h, &[lx, ly]);
                    m.set_corner(CornerChannelKind::Color, h, &[0.5, 0.25, 0.0, 1.0]);
                }
            }
            m
        };

        let mut zones = BTreeMap::new();
        zones.insert("hull".to_string(), [0, 0]);
        zones.insert("glass".to_string(), [1, 0]);
        let contract = SurfaceContract {
            zones: Some(zones.clone()),
            ..Default::default()
        };

        // Clean asset: zero diagnostics.
        let clean = make_asset();
        assert!(surface_contract_diagnostics(&clean, &contract).is_empty());

        // Export with JSON contract on clean mesh vs color-range violation.
        let clean_exp = export_mesh_from_json(
            &clean,
            r#"{"compact":true,"surface":{"zones":{"hull":[0,0],"glass":[1,0]}}}"#,
            None,
        )
        .unwrap();
        assert!(clean_exp.diagnostics.is_empty());

        let mut bad_color = make_asset();
        for h in bad_color.face_halves(0) {
            bad_color.set_corner(CornerChannelKind::Color, h, &[1.5, 0.0, 0.0, 1.0]);
        }
        let color_exp = export_mesh_from_json(
            &bad_color,
            r#"{"compact":true,"surface":{"zones":{"hull":[0,0],"glass":[1,0]}}}"#,
            None,
        )
        .unwrap();
        assert_eq!(color_exp.diagnostics.len(), 1);
        assert_eq!(color_exp.diagnostics[0].message, "surface color-range");
        assert!(color_exp.report_json.contains("\"check\":\"color-range\""));

        // uv1-overlap when uniqueUv1 = true.
        let mut overlap = make_asset();
        for f in overlap.faces() {
            let halves = overlap.face_halves(f);
            let coords = [[0.0f32, 0.0], [1.0, 0.0], [1.0, 1.0], [0.0, 1.0]];
            for (k, h) in halves.into_iter().enumerate() {
                overlap.set_corner(CornerChannelKind::Uv1, h, &coords[k % 4]);
            }
        }
        let ov_contract = SurfaceContract {
            zones: Some(zones.clone()),
            unique_uv1: true,
            ..Default::default()
        };
        let ov_diags = surface_contract_diagnostics(&overlap, &ov_contract);
        assert!(ov_diags.iter().any(|d| d.message == "surface uv1-overlap"));

        // Zone mismatch, straddle, and tiling exempt.
        let mut strad = make_asset();
        let hull_tag = strad.find_tag_index("hull");
        let hull_f = strad
            .faces()
            .into_iter()
            .find(|&f| strad.has_tag(f, hull_tag))
            .unwrap();
        let h0 = strad.face_halves(hull_f)[0];
        strad.set_corner(CornerChannelKind::Uv0, h0, &[1.4, 0.5]);
        let strad_diags = surface_contract_diagnostics(&strad, &contract);
        assert!(strad_diags
            .iter()
            .any(|d| d.message == "surface zone-straddle"));

        let exempt_contract = SurfaceContract {
            zones: Some(zones),
            tiling: vec!["hull".to_string()],
            ..Default::default()
        };
        let exempt_diags = surface_contract_diagnostics(&strad, &exempt_contract);
        assert_eq!(exempt_diags.len(), 1);
        assert_eq!(exempt_diags[0].severity, "info");
        assert!(exempt_diags[0]
            .detail_json
            .contains("\"reason\":\"exempt\""));

        // channel-missing when color and uv1 are absent.
        let mut uv0_only = EditMesh::new();
        append_plane(
            &mut uv0_only,
            1.0,
            1.0,
            1,
            1,
            [0.0; 3],
            Attribution::default(),
        )
        .unwrap();
        let f0 = uv0_only.faces();
        project_uv(
            &mut uv0_only,
            &f0,
            ProjectionMode::Planar,
            2,
            1.0,
            CornerChannelKind::Uv0,
        )
        .unwrap();
        let miss_diags = surface_contract_diagnostics(&uv0_only, &SurfaceContract::default());
        assert_eq!(miss_diags[0].message, "surface channel-missing");
        assert!(miss_diags[0]
            .detail_json
            .contains("\"channels\":[\"color\",\"uv1\"]"));
        let narrowed = surface_contract_diagnostics(
            &uv0_only,
            &SurfaceContract {
                need: Some(vec![SurfaceChannel::Uv0]),
                ..Default::default()
            },
        );
        assert!(!narrowed
            .iter()
            .any(|d| d.message == "surface channel-missing"));
    }

    #[test]
    fn live_transfer_mesh_handle_and_edge_kinds_from_json_work_deterministically() {
        let mut dome = EditMesh::new();
        append_sphere(
            &mut dome,
            2.0,
            32,
            16,
            [0.0, -1.9, 0.0],
            Attribution::default(),
        )
        .unwrap();
        let df = dome.faces();
        project_uv(
            &mut dome,
            &df,
            ProjectionMode::Box,
            1,
            1.0,
            CornerChannelKind::Uv0,
        )
        .unwrap();

        let mut grid = EditMesh::new();
        append_plane(
            &mut grid,
            1.0,
            1.0,
            4,
            4,
            [0.0, 0.05, 0.0],
            Attribution::default(),
        )
        .unwrap();
        let gf = grid.faces();
        project_uv(
            &mut grid,
            &gf,
            ProjectionMode::Box,
            1,
            1.0,
            CornerChannelKind::Uv0,
        )
        .unwrap();

        let out_a = export_mesh_with_surface_from_json(
            &grid,
            r#"{"normals":{"mode":"transfer","sourceNormals":{"mode":"surface"}}}"#,
            None,
            Some(&dome),
            None,
        )
        .unwrap();
        let out_b = export_mesh_with_surface_from_json(
            &grid,
            r#"{"normals":{"mode":"transfer","sourceNormals":{"mode":"surface"}}}"#,
            None,
            Some(&dome),
            None,
        )
        .unwrap();
        assert_eq!(encode_export_packet(&out_a), encode_export_packet(&out_b));

        // edge_kinds_from_json on a planar-UV box vs seam-bounded split.
        let mut cube = EditMesh::new();
        append_box(
            &mut cube,
            [1.0, 1.0, 1.0],
            [1, 1, 1],
            [0.0; 3],
            Attribution::default(),
        )
        .unwrap();
        let cf = cube.faces();
        project_uv(
            &mut cube,
            &cf,
            ProjectionMode::Planar,
            2,
            1.0,
            CornerChannelKind::Uv0,
        )
        .unwrap();
        let e0 = cube.edges()[0];
        mark_edge_flags(&mut cube, &[e0], EDGE_SHARP, true);
        let hard = edge_kinds_from_json(&cube, r#"{"mode":"autoSmooth","angle":45}"#).unwrap();
        let bounded =
            edge_kinds_from_json(&cube, r#"{"mode":"autoSmooth","angle":45,"split":"seams"}"#)
                .unwrap();
        let hard_count = hard.iter().filter(|&&k| (k & EDGE_KIND_HARD) != 0).count();
        let bounded_hard = bounded
            .iter()
            .filter(|&&k| (k & EDGE_KIND_HARD) != 0)
            .count();
        let bounded_smooth = bounded
            .iter()
            .filter(|&&k| (k & EDGE_KIND_SMOOTH) != 0)
            .count();
        assert_eq!(hard_count, 12);
        assert_eq!(bounded_hard, 0);
        assert_eq!(bounded_smooth, 12);
        let _ = (
            EDGE_KIND_BOUNDARY,
            EDGE_KIND_SEAM,
            EDGE_KIND_CREASE,
            NormalSplit::Seams,
        );
    }

    #[test]
    fn surface_normal_report_breaks_down_hit_and_miss_counts_disjointly() {
        let cyl = cylinder_patch(0.3, 0.0, 0.2);
        let (mesh, patches) = build_surface_mesh(&[("barrel", cyl)], 0.002);
        let faces = mesh.faces();
        let max_f = faces.iter().copied().max().unwrap_or(0) as usize + 1;
        let mut f_normals = vec![0.0f64; max_f * 3];
        for &f in &faces {
            let n = crate::mesh::geom::face_normal(&mesh, f);
            f_normals[(f as usize) * 3..(f as usize) * 3 + 3].copy_from_slice(&n);
        }
        let mut groups = UnionFind::new(mesh.half_high_water as usize);
        let (_, report_ok) = surface_normals_with_stats(
            &mesh,
            &faces,
            &f_normals,
            &mut groups,
            &patches,
            CornerChannelKind::Domain,
        );
        assert_eq!(report_ok.miss_groups, 0);
        assert_eq!(report_ok.miss_corners, 0);
        assert!(report_ok.hit_groups > 0);
        assert!(report_ok.summary_diagnostic(patches.len(), 1).is_none());

        // Move the mesh off its recorded patch: all groups classified as off_patch.
        let mut moved = mesh.clone();
        translate_faces(&mut moved, &faces, [0.1, 0.0, 0.0]).unwrap();
        let mut groups_moved = UnionFind::new(moved.half_high_water as usize);
        let (map_moved, report_moved) = surface_normals_with_stats(
            &moved,
            &faces,
            &f_normals,
            &mut groups_moved,
            &patches,
            CornerChannelKind::Domain,
        );
        assert!(map_moved.is_empty());
        assert_eq!(report_moved.hit_groups, 0);
        assert_eq!(report_moved.off_patch, report_moved.miss_groups);
        let diag = report_moved
            .summary_diagnostic(patches.len(), report_moved.miss_corners)
            .expect("summary diagnostic emitted when off patch");
        assert_eq!(diag.severity, "info");
        assert!(diag.detail_json.contains("\"offPatch\":"));

        // Strip patch descriptors: every group reports patch_not_found cleanly.
        let mut groups_missing = UnionFind::new(mesh.half_high_water as usize);
        let (_, report_missing) = surface_normals_with_stats(
            &mesh,
            &faces,
            &f_normals,
            &mut groups_missing,
            &[],
            CornerChannelKind::Domain,
        );
        assert_eq!(report_missing.hit_groups, 0);
        assert_eq!(report_missing.patch_not_found, report_missing.miss_groups);
        assert_eq!(
            report_missing.missing_domain_channel
                + report_missing.missing_corner_domain
                + report_missing.no_candidate_patch
                + report_missing.patch_not_found
                + report_missing.domain_out_of_range
                + report_missing.off_patch
                + report_missing.singular_normal
                + report_missing.normal_discontinuity,
            report_missing.miss_groups
        );
    }
}
