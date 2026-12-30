//! Hair cards / strand array (`strands`) with exact semantic parity to
//! `@forgeax/engine-modeling`'s `strands.ts`.
//!
//! Grows `count` strands (1..=512) from evenly distributed farthest-point roots over a
//! face region, grouping `rootFaces` pinch-free edge-adjacent faces per root, placing an
//! authored path in each root's surface or world comb frame with deterministic Park-Miller
//! variation, tagging each strand `strand:<i>` with roles `strand` and `tip`, and reporting
//! strand-to-strand crossings via `intersect::face_contacts`.

use std::collections::{HashMap, HashSet};
use std::f64::consts::PI;

use crate::dmath::hypot3;
use crate::mesh::dmath::{cos, sin};
use crate::mesh::geom::{
    add, cross, dot, face_area, face_centroid, face_normal, length, normalize, scale, sub, Vec3,
};
use crate::mesh::{EditMesh, NONE};
use crate::ops::intersect::{face_contacts, Contact};
use crate::ops::packet::{
    json_f64, json_vec3, BinReader, OpDiagnosticMsg, OpError, OpPacketResult, OpReportPacket,
};
use crate::ops::path_extrude::{
    path_extrude_faces, read_ramp, FrameMode, PathExtrudeOptions, PathSpec, RampSpec,
    SharedVerticesMode,
};
use crate::ops::primitives::mark_role;
use crate::ops::soft::OpBudget;

const MAX_STRANDS: usize = 512;
const MAX_REPORTED: usize = 32;

fn json_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn inject_strand_detail(detail_json: &str, strand: usize) -> String {
    let trimmed = detail_json.trim();
    if trimmed == "{}" || trimmed.is_empty() {
        format!("{{\"strand\":{strand}}}")
    } else if let Some(prefix) = trimmed.strip_suffix('}') {
        format!("{prefix},\"strand\":{strand}}}")
    } else {
        format!("{{\"strand\":{strand}}}")
    }
}

/// Adding `f` to the patch `group` would make a vertex where the patch meets itself.
fn pinches(mesh: &EditMesh, group: &HashSet<i32>, f: i32) -> bool {
    let inside = |g: i32| g == f || group.contains(&g);
    for v in mesh.face_vertices(f) {
        let mut outgoing = 0usize;
        for g in group.iter().copied().chain(std::iter::once(f)) {
            for h in mesh.face_halves(g) {
                if mesh.h_vert[h as usize] != v {
                    continue;
                }
                let across = mesh.h_face[(h ^ 1) as usize];
                if across == NONE || !inside(across) {
                    outgoing += 1;
                }
            }
        }
        if outgoing > 1 {
            return true;
        }
    }
    false
}

pub struct StrandsOptions {
    pub count: f64,
    pub root_faces: f64,
    pub path: Vec<Vec3>,
    pub comb: Vec3,
    pub comb_frame: String,
    pub scale: RampSpec,
    pub vary_length: [f64; 2],
    pub vary_turn: f64,
    pub seed: f64,
    pub label: i32,
    pub tolerance: f64,
}

pub fn exec_strands(
    mesh: &mut EditMesh,
    faces: &[i32],
    options: &StrandsOptions,
) -> OpPacketResult {
    exec_strands_with_budget(mesh, faces, options, &OpBudget::default())
}

/// Non-destructive `strands` leaving `mesh` untouched for branching or on failure.
pub fn exec_strands_copy(
    mesh: &EditMesh,
    faces: &[i32],
    options: &StrandsOptions,
    budget: &OpBudget<'_>,
) -> Result<(EditMesh, OpReportPacket), OpError> {
    let mut copy = mesh.clone();
    let report = exec_strands_with_budget(&mut copy, faces, options, budget)?;
    Ok((copy, report))
}

/// Budgeted, cancellable `strands` with pre-allocation face-budget check and atomic rollback.
pub fn exec_strands_with_budget(
    mesh: &mut EditMesh,
    faces: &[i32],
    options: &StrandsOptions,
    budget: &OpBudget<'_>,
) -> OpPacketResult {
    let map_kerr = |e: crate::error::KernelError| OpError::new(e.code.to_modeling_code(), e.reason);
    budget.validate("strands").map_err(map_kerr)?;
    budget.check_cancel("strands").map_err(map_kerr)?;
    if faces.is_empty() {
        return Err(OpError::new(
            "model-selection-empty",
            "strands requires at least one selected face",
        ));
    }

    if !options.count.is_finite()
        || options.count.fract() != 0.0
        || options.count < 1.0
        || options.count > (MAX_STRANDS as f64)
    {
        return Err(
            OpError::invalid_argument(format!("count is an integer from 1 to {MAX_STRANDS}"))
                .with_detail(format!("{{\"count\":{}}}", json_f64(options.count))),
        );
    }
    let count = options.count as usize;

    if !options.root_faces.is_finite()
        || options.root_faces.fract() != 0.0
        || options.root_faces < 1.0
    {
        return Err(
            OpError::invalid_argument("rootFaces is an integer >= 1")
                .with_detail(format!("{{\"rootFaces\":{}}}", json_f64(options.root_faces))),
        );
    }
    let root_faces = options.root_faces as usize;

    if count.saturating_mul(root_faces) > faces.len() {
        return Err(
            OpError::invalid_argument("the region has count x rootFaces faces").with_detail(
                format!(
                    "{{\"count\":{count},\"rootFaces\":{root_faces},\"faces\":{}}}",
                    faces.len()
                ),
            ),
        );
    }

    if options.path.len() < 2
        || options
            .path
            .iter()
            .any(|p| !p[0].is_finite() || !p[1].is_finite() || !p[2].is_finite())
    {
        return Err(OpError::invalid_argument(
            "path is two or more [x, y, z] points",
        ));
    }
    // Pre-allocation face budget guard before cloning or extruding strands.
    let path_spans = options.path.len().saturating_sub(1);
    let est_added = count
        .saturating_mul(root_faces)
        .saturating_mul(path_spans.saturating_mul(4).saturating_add(1));
    budget
        .check_faces("strands", mesh.face_count().saturating_add(est_added))
        .map_err(map_kerr)?;
    let mut work_spent = 0.0f64;
    budget
        .spend_work(&mut work_spent, "strands", est_added)
        .map_err(map_kerr)?;

    if !options.comb[0].is_finite()
        || !options.comb[1].is_finite()
        || !options.comb[2].is_finite()
        || length(options.comb) == 0.0
    {
        return Err(
            OpError::invalid_argument("comb is three finite numbers, not all zero")
                .with_detail(format!("{{\"comb\":{}}}", json_vec3(options.comb))),
        );
    }

    let comb_frame = options.comb_frame.as_str();
    if comb_frame != "surface" && comb_frame != "world" {
        return Err(
            OpError::invalid_argument("combFrame is 'surface' or 'world'")
                .with_detail(format!("{{\"combFrame\":{}}}", json_escape(comb_frame))),
        );
    }

    let range = options.vary_length;
    let turn = options.vary_turn;
    if !(range[0].is_finite()
        && range[1].is_finite()
        && range[0] > 0.0
        && range[1] >= range[0])
        || !turn.is_finite()
    {
        return Err(OpError::invalid_argument(
            "vary.length is [min, max] with 0 < min <= max; vary.turn is finite degrees",
        )
        .with_detail(format!(
            "{{\"vary\":{{\"length\":[{},{}],\"turn\":{}}}}}",
            json_f64(range[0]),
            json_f64(range[1]),
            json_f64(turn)
        )));
    }

    // Deterministic Park-Miller MINSTD RNG matching strands.ts.
    let mut rng_state: i64 = if options.seed.is_finite() {
        let m = (options.seed.floor() as i64) % 2_147_483_647;
        if m == 0 {
            1
        } else {
            m
        }
    } else {
        1
    };
    let mut random = || -> f64 {
        rng_state = (rng_state * 48_271) % 2_147_483_647;
        (rng_state as f64) / 2_147_483_647.0
    };

    // Roots: farthest-point order over face centroids, starting from the largest face.
    let mut centers: HashMap<i32, Vec3> = HashMap::with_capacity(faces.len());
    let mut areas: HashMap<i32, f64> = HashMap::with_capacity(faces.len());
    for &f in faces {
        centers.insert(f, face_centroid(mesh, f));
        areas.insert(f, face_area(mesh, f));
    }
    let mut sorted: Vec<i32> = faces.to_vec();
    sorted.sort_by(|a, b| areas[b].total_cmp(&areas[a]).then_with(|| a.cmp(b)));

    let xyz: Vec<Vec3> = faces.iter().map(|f| centers[f]).collect();
    let mut nearest = vec![f64::INFINITY; faces.len()];
    let mut roots: Vec<i32> = Vec::with_capacity(count);
    let mut next = faces.iter().position(|&f| f == sorted[0]).unwrap();
    while roots.len() < count {
        roots.push(faces[next]);
        let [cx, cy, cz] = xyz[next];
        let mut best = 0usize;
        let mut far = -1.0f64;
        for i in 0..faces.len() {
            let d = nearest[i].min(hypot3(xyz[i][0] - cx, xyz[i][1] - cy, xyz[i][2] - cz));
            nearest[i] = d;
            let f = faces[i];
            if d > far || (d == far && f < faces[best]) {
                far = d;
                best = i;
            }
        }
        next = best;
    }

    // Root groups: each root grows over edge-adjacent free faces, nearest first, pinch-free.
    let region: HashSet<i32> = faces.iter().copied().collect();
    let mut taken: HashSet<i32> = HashSet::with_capacity(count * root_faces);
    let mut short = 0usize;

    struct RootGroup {
        group: Vec<i32>,
        center: Vec3,
        normal: Vec3,
    }
    let mut groups: Vec<RootGroup> = Vec::with_capacity(roots.len());

    for seed_face in roots {
        let c = centers[&seed_face];
        let mut root = seed_face;
        if taken.contains(&root) {
            let mut best_distance = f64::INFINITY;
            for &f in faces {
                if taken.contains(&f) {
                    continue;
                }
                let d = length(sub(centers[&f], c));
                if d < best_distance {
                    best_distance = d;
                    root = f;
                }
            }
        }
        let mut group = vec![root];
        let mut in_group: HashSet<i32> = HashSet::with_capacity(root_faces);
        in_group.insert(root);
        taken.insert(root);

        while group.len() < root_faces {
            let mut best: i32 = -1;
            let mut best_distance = f64::INFINITY;
            for &f in &group {
                for h in mesh.face_halves(f) {
                    let g = mesh.h_face[(h ^ 1) as usize];
                    if g == NONE || !region.contains(&g) || taken.contains(&g) || in_group.contains(&g) {
                        continue;
                    }
                    let d = length(sub(centers[&g], c));
                    if d < best_distance || (d == best_distance && g < best) {
                        if pinches(mesh, &in_group, g) {
                            continue;
                        }
                        best = g;
                        best_distance = d;
                    }
                }
            }
            if best < 0 {
                break;
            }
            group.push(best);
            in_group.insert(best);
            taken.insert(best);
        }
        if group.len() < root_faces {
            short += 1;
        }
        groups.push(RootGroup {
            group,
            center: c,
            normal: face_normal(mesh, root),
        });
    }

    // Single pass over the mesh to compute each group's shared vertices before any extrusion.
    let mut group_of: HashMap<i32, usize> = HashMap::new();
    let mut groups_at: HashMap<i32, Vec<usize>> = HashMap::new();
    for (i, rg) in groups.iter().enumerate() {
        for &f in &rg.group {
            group_of.insert(f, i);
            for v in mesh.face_vertices(f) {
                let entry = groups_at.entry(v).or_default();
                if !entry.contains(&i) {
                    entry.push(i);
                }
            }
        }
    }
    let mut shared_of: Vec<HashSet<i32>> = vec![HashSet::new(); groups.len()];
    for h in 0..mesh.half_high_water {
        let f = mesh.h_face[h as usize];
        if f == NONE {
            continue;
        }
        let v = mesh.h_vert[h as usize];
        let own = group_of.get(&f).copied();
        if let Some(at) = groups_at.get(&v) {
            for &gi in at {
                if Some(gi) != own {
                    shared_of[gi].insert(v);
                }
            }
        }
        if let Some(gi) = own {
            if mesh.h_face[(h ^ 1) as usize] == NONE {
                shared_of[gi].insert(v);
                shared_of[gi].insert(mesh.h_vert[mesh.h_next[h as usize] as usize]);
            }
        }
    }

    let comb = normalize(options.comb);
    let effective_scale = match &options.scale {
        RampSpec::None => RampSpec::List(vec![1.0, 0.2]),
        other => other.clone(),
    };

    let mut report = OpReportPacket::new();
    let mut strand_faces: Vec<Vec<i32>> = Vec::with_capacity(groups.len());
    let mut comb_degenerate = 0usize;
    let backup = mesh.clone();

    let grow_result: Result<(), OpError> = (|| {
    for (i, rg) in groups.iter().enumerate() {
        budget.check_cancel("strands").map_err(map_kerr)?;
        let normal = rg.normal;
        let center = rg.center;
        let a = ((random() * 2.0 - 1.0) * turn * PI) / 180.0;
        let t: Vec3;
        let mut across: Vec3;

        if comb_frame == "world" {
            let ca = cos(a);
            let sa = sin(a);
            t = add(
                add(scale(comb, ca), scale(cross(normal, comb), sa)),
                scale(normal, dot(normal, comb) * (1.0 - ca)),
            );
            across = cross(normal, t);
            if length(across) < 0.1 {
                comb_degenerate += 1;
                let fb = if normal[0].abs() < 0.9 {
                    [1.0, 0.0, 0.0]
                } else {
                    [0.0, 1.0, 0.0]
                };
                across = cross(normal, fb);
            }
            across = normalize(across);
        } else {
            let mut tangent = sub(comb, scale(normal, dot(comb, normal)));
            if length(tangent) < 0.1 {
                comb_degenerate += 1;
                let fb = if normal[0].abs() < 0.9 {
                    [1.0, 0.0, 0.0]
                } else {
                    [0.0, 1.0, 0.0]
                };
                tangent = normalize(cross(normal, fb));
            }
            tangent = normalize(tangent);
            let across0 = normalize(cross(normal, tangent));
            t = add(scale(tangent, cos(a)), scale(across0, sin(a)));
            across = normalize(cross(normal, t));
        }

        let k = range[0] + (range[1] - range[0]) * random();
        let strand_path: Vec<Vec3> = options
            .path
            .iter()
            .map(|&p| {
                add(
                    center,
                    add(
                        add(scale(across, p[0] * k), scale(normal, p[1] * k)),
                        scale(t, p[2] * k),
                    ),
                )
            })
            .collect();

        let live_group: Vec<i32> = rg
            .group
            .iter()
            .copied()
            .filter(|&f| mesh.is_face_alive(f))
            .collect();

        let pe_opts = PathExtrudeOptions {
            path: PathSpec::Polyline {
                points: strand_path,
                bend: None,
            },
            frame: FrameMode::Rmf,
            up: [0.0, 1.0, 0.0],
            scale: effective_scale.clone(),
            twist: RampSpec::None,
        };

        let grown = match path_extrude_faces(
            mesh,
            &live_group,
            &pe_opts,
            0,
            options.tolerance,
            &mut report.diagnostics,
            SharedVerticesMode::Explicit(&shared_of[i]),
        ) {
            Ok(out) => out,
            Err(mut e) => {
                e.detail_json = inject_strand_detail(&e.detail_json, i);
                return Err(e);
            }
        };

        let strand_tag = mesh.tag_index(&format!("strand:{i}"), true);
        let mut combined = Vec::with_capacity(grown.walls.len() + grown.top.len());
        combined.extend_from_slice(&grown.walls);
        combined.extend_from_slice(&grown.top);
        for &f in &combined {
            mesh.add_tag(f, strand_tag);
        }
        strand_faces.push(combined);

        mark_role(mesh, &grown.walls, options.label, "strand");
        mark_role(mesh, &grown.top, options.label, "tip");
        report.add_role("strand", grown.walls.len() as u32);
        report.add_role("tip", grown.top.len() as u32);
    }
    Ok(())
    })();
    if let Err(err) = grow_result {
        *mesh = backup;
        return Err(err);
    }
    budget.check_cancel("strands").map_err(|e| {
        *mesh = backup;
        map_kerr(e)
    })?;

    if short > 0 {
        report.push_diag(
            OpDiagnosticMsg::warn(format!(
                "{short} strand root(s) found fewer than {root_faces} connected free faces; they grew from fewer"
            ))
            .with_detail(format!("{{\"roots\":{short},\"rootFaces\":{root_faces}}}")),
        );
    }

    // Check strand-to-strand crossings on a copy of the strand faces alone.
    let mut strands_only = EditMesh::new();
    let mut copy_of: HashMap<i32, i32> = HashMap::new();
    let mut owner: HashMap<i32, usize> = HashMap::new();
    let mut original: HashMap<i32, i32> = HashMap::new();
    for (i, s_faces) in strand_faces.iter().enumerate() {
        for &f in s_faces {
            let lp: Vec<i32> = mesh
                .face_vertices(f)
                .into_iter()
                .map(|v| {
                    *copy_of.entry(v).or_insert_with(|| {
                        let p = mesh.position(v);
                        strands_only.add_vertex(p[0], p[1], p[2]).unwrap()
                    })
                })
                .collect();
            if let Ok(added) = strands_only.add_face(&lp, 0) {
                owner.insert(added, i);
                original.insert(added, f);
            }
        }
    }

    let (all_contacts, _) = face_contacts(&strands_only, usize::MAX, options.tolerance, None);
    let crossings: Vec<[i32; 2]> = all_contacts
        .into_iter()
        .filter(|c| c.contact == Contact::Cross && owner.get(&c.faces[0]) != owner.get(&c.faces[1]))
        .map(|c| c.faces)
        .collect();

    if !crossings.is_empty() {
        let mut seen_pairs: HashSet<(usize, usize)> = HashSet::new();
        let mut pairs: Vec<(usize, usize)> = Vec::new();
        for &[fa, fb] in &crossings {
            let a = owner[&fa];
            let b = owner[&fb];
            let key = if a < b { (a, b) } else { (b, a) };
            if seen_pairs.insert(key) {
                pairs.push(key);
            }
        }
        let pairs_json: Vec<String> = pairs
            .iter()
            .take(MAX_REPORTED)
            .map(|&(a, b)| format!("[{a},{b}]"))
            .collect();
        let faces_json: Vec<String> = crossings
            .iter()
            .take(MAX_REPORTED)
            .map(|&[fa, fb]| format!("[{},{}]", original[&fa], original[&fb]))
            .collect();
        report.push_diag(
            OpDiagnosticMsg::warn(format!(
                "{} strand pair(s) cross each other: thin the count, shorten them or vary the comb",
                pairs.len()
            ))
            .with_detail(format!(
                "{{\"pairs\":[{}],\"count\":{},\"faces\":[{}]}}",
                pairs_json.join(","),
                pairs.len(),
                faces_json.join(",")
            )),
        );
    }

    if comb_degenerate > 0 {
        let msg = if comb_frame == "world" {
            format!(
                "{comb_degenerate} root(s) face along the comb direction; their strand cross-sections turn arbitrarily"
            )
        } else {
            format!(
                "{comb_degenerate} root(s) face along the comb direction; their strands comb sideways"
            )
        };
        report.push_diag(
            OpDiagnosticMsg::warn(msg).with_detail(format!("{{\"roots\":{comb_degenerate}}}")),
        );
    }

    report.push_diag(
        OpDiagnosticMsg::info(format!(
            "strands grew {count} strand(s) from {} region faces",
            faces.len()
        ))
        .with_detail(format!(
            "{{\"count\":{count},\"rootFaces\":{root_faces},\"seed\":{}}}",
            json_f64(options.seed)
        )),
    );

    Ok(report)
}

/// Binary packet entrypoint for `strands`:
/// 1. `faces`: `vec_i32`
/// 2. `count`: `f64`
/// 3. `root_faces`: `f64` (default `1.0`)
/// 4. `path`: `u32 len`, followed by `len` × `vec3` (`[f64; 3]`)
/// 5. `comb`: `vec3`
/// 6. `comb_frame`: `string` (`"surface"` or `"world"`; default `"surface"`)
/// 7. `scale`: tagged `RampSpec` (`u8 kind`: `0=none` -> defaults to `[1.0, 0.2]`, `1=single f64`, `2=vec_f64`)
/// 8. `vary_length`: `vec2` (`[min, max]`, default `[1.0, 1.0]`)
/// 9. `vary_turn`: `f64` (default `0.0`)
/// 10. `seed`: `f64` (default `1.0`)
/// 11. `label`: `i32` (0 if unlabeled)
/// 12. `tolerance`: `f64`
pub fn exec_strands_packet(mesh: &mut EditMesh, reader: &mut BinReader<'_>) -> OpPacketResult {
    let faces = reader.vec_i32()?;
    let count = reader.f64()?;
    let root_faces = reader.f64()?;
    let path_len = reader.u32()? as usize;
    let mut path = Vec::with_capacity(path_len);
    for _ in 0..path_len {
        path.push(reader.vec3()?);
    }
    let comb = reader.vec3()?;
    let comb_frame = reader.string()?;
    let scale = read_ramp(reader)?;
    let vary_length = reader.vec2()?;
    let vary_turn = reader.f64()?;
    let seed = reader.f64()?;
    let label = reader.i32()?;
    let tolerance = reader.f64()?;

    exec_strands(
        mesh,
        &faces,
        &StrandsOptions {
            count,
            root_faces,
            path,
            comb,
            comb_frame,
            scale,
            vary_length,
            vary_turn,
            seed,
            label,
            tolerance,
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mesh::geom::is_closed;
    use crate::ops::primitives::{append_sphere, Attribution};

    fn make_scalp() -> (EditMesh, Vec<i32>) {
        let mut mesh = EditMesh::new();
        let head = mesh.tag_index("head", true);
        append_sphere(
            &mut mesh,
            0.1,
            32,
            16,
            [0.0, 0.0, 0.0],
            Attribution {
                label: 0,
                material: 0,
                tag: head,
            },
        )
        .unwrap();
        let cap: Vec<i32> = mesh
            .faces()
            .into_iter()
            .filter(|&f| {
                mesh.face_vertices(f)
                    .into_iter()
                    .all(|v| mesh.position(v)[1] >= 0.04)
            })
            .collect();
        (mesh, cap)
    }

    #[test]
    fn strands_grow_closed_tagged_and_deterministic() {
        let (mut mesh, cap) = make_scalp();
        let label = mesh.name_index_label("hair");
        let rep = exec_strands(
            &mut mesh,
            &cap,
            &StrandsOptions {
                count: 12.0,
                root_faces: 1.0,
                path: vec![
                    [0.0, 0.0, 0.0],
                    [0.0, 0.03, 0.02],
                    [0.0, 0.04, 0.06],
                    [0.0, 0.01, 0.1],
                ],
                comb: [0.0, 0.0, -1.0],
                comb_frame: "surface".to_string(),
                scale: RampSpec::None,
                vary_length: [1.0, 1.0],
                vary_turn: 0.0,
                seed: 1.0,
                label,
                tolerance: 1e-6,
            },
        )
        .unwrap();
        assert!(is_closed(&mesh));
        let tip_count = rep
            .roles
            .iter()
            .find(|(k, _)| k == "tip")
            .map(|&(_, c)| c)
            .unwrap_or(0);
        assert_eq!(tip_count, 12);
        for i in 0..12 {
            let tag = mesh.find_tag_index(&format!("strand:{i}"));
            assert!(tag >= 0);
            let cnt = mesh.faces().into_iter().filter(|&f| mesh.has_tag(f, tag)).count();
            assert!(cnt > 0);
        }
    }

    #[test]
    fn strands_rejects_bad_arguments() {
        let (mut mesh, cap) = make_scalp();
        let make = || StrandsOptions {
            count: 2.0,
            root_faces: 1.0,
            path: vec![[0.0, 0.0, 0.0], [0.0, 0.03, 0.02]],
            comb: [0.0, 0.0, 1.0],
            comb_frame: "surface".to_string(),
            scale: RampSpec::None,
            vary_length: [1.0, 1.0],
            vary_turn: 0.0,
            seed: 1.0,
            label: 0,
            tolerance: 1e-6,
        };
        assert_eq!(
            exec_strands(&mut mesh, &cap, &StrandsOptions { count: 0.0, ..make() })
                .unwrap_err()
                .code,
            "model-invalid-argument"
        );
        assert_eq!(
            exec_strands(
                &mut mesh,
                &cap,
                &StrandsOptions {
                    comb: [0.0, 0.0, 0.0],
                    ..make()
                }
            )
            .unwrap_err()
            .code,
            "model-invalid-argument"
        );
        assert_eq!(
            exec_strands(
                &mut mesh,
                &cap,
                &StrandsOptions {
                    comb_frame: "up".to_string(),
                    ..make()
                }
            )
            .unwrap_err()
            .code,
            "model-invalid-argument"
        );
        assert_eq!(
            exec_strands(
                &mut mesh,
                &cap,
                &StrandsOptions {
                    vary_length: [0.0, 1.0],
                    ..make()
                }
            )
            .unwrap_err()
            .code,
            "model-invalid-argument"
        );
    }
}
