//! P1-04 (`D01-D09`, `D15`) discriminating integration tests covering deformers,
//! subdivision/limit evaluation, QEM simplify / isotropic remesh with hard-constraint
//! unmet-target reporting, volumetric/network cancellation & budgets, and non-destructive
//! branching on a thin two-material shell.

use std::collections::{BTreeSet, HashSet};
use std::sync::atomic::{AtomicUsize, Ordering};

use forgeax_modeling_kernel::error::KernelErrorCode;
use forgeax_modeling_kernel::mesh::geom::{dot, is_closed, length, newell, volume_about, Vec3};
use forgeax_modeling_kernel::mesh::{EditMesh, EDGE_SEAM, EDGE_SHARP};
use forgeax_modeling_kernel::ops::cage::{cage_deform_copy, CageOptions};
use forgeax_modeling_kernel::ops::cleanup::cleanup_planar_report_with_budget;
use forgeax_modeling_kernel::ops::deform::{
    apply_draft_copy, arap_copy, bend_copy, curve_deform_copy, implicit_smooth_copy, lattice_copy,
    shrinkwrap_copy, taper_copy, taubin_smooth_copy, twist_copy, ArapOptions, BendOptions,
    CurveDeformOptions, DraftOptions, ImplicitSmoothOptions, LatticeOptions, ShrinkwrapOptions,
    TaperOptions, TaubinSmoothOptions, TwistOptions,
};
use forgeax_modeling_kernel::ops::pipe_network::{
    pipe_network_copy, pipe_network_with_cancel, PipeNetworkParams,
};
use forgeax_modeling_kernel::ops::primitives::{append_box, Attribution};
use forgeax_modeling_kernel::ops::remesh::{qem_simplify, PreserveConstraints, SimplifyOptions};
use forgeax_modeling_kernel::ops::remesh_job::{
    run_remesh_job_with_cancel, RemeshConstraintLevel, RemeshJobConstraints, RemeshJobOp,
    RemeshJobParams, RemeshQuadricKind, UnmetTargetReason,
};
use forgeax_modeling_kernel::ops::soft::{
    spherize_copy, FalloffCurve, FalloffDistance, FalloffSpec, OpBudget, SpherizeOptions,
};
use forgeax_modeling_kernel::ops::strands::{
    exec_strands_copy, exec_strands_with_budget, StrandsOptions,
};
use forgeax_modeling_kernel::ops::path_extrude::RampSpec;
use forgeax_modeling_kernel::ops::subd_limit::{snap_to_limit_copy, LimitBoundary, SubdLimitOptions};
use forgeax_modeling_kernel::ops::subdivide::{
    subdivide_copy, SubdivideOptions, SubdivisionBoundary, SubdivisionScheme,
};
use forgeax_modeling_kernel::ops::voxel::{
    build_voxel_field_with_cancel, surface_nets_full_with_cancel, VoxelFieldOptions, VoxelSign,
    VoxelSurfaceOptions,
};

#[derive(Debug, PartialEq, Eq)]
struct MeshFingerprint {
    verts: Vec<[u64; 3]>,
    faces: Vec<(Vec<[u64; 3]>, String, String, String, Vec<u32>)>,
    flagged_edges: Vec<([u64; 3], [u64; 3], u8)>,
}

fn bits3(p: Vec3) -> [u64; 3] {
    [p[0].to_bits(), p[1].to_bits(), p[2].to_bits()]
}

fn canonical_fingerprint(mesh: &EditMesh) -> MeshFingerprint {
    let mut verts: Vec<[u64; 3]> = mesh.vertices().into_iter().map(|v| bits3(mesh.position(v))).collect();
    verts.sort();

    let mut faces = Vec::new();
    for f in mesh.faces() {
        let fu = f as usize;
        let pts: Vec<[u64; 3]> = mesh
            .face_vertices(f)
            .into_iter()
            .map(|v| bits3(mesh.position(v)))
            .collect();
        let mat = mesh
            .material_names
            .get(mesh.f_material[fu].max(0) as usize)
            .cloned()
            .unwrap_or_default();
        let lbl = mesh
            .label_names
            .get(mesh.f_label[fu].max(0) as usize)
            .cloned()
            .unwrap_or_default();
        let role = mesh
            .role_names
            .get(mesh.f_role[fu].max(0) as usize)
            .cloned()
            .unwrap_or_default();
        let tags = mesh.f_tags[fu * mesh.tag_words..(fu + 1) * mesh.tag_words].to_vec();
        faces.push((pts, mat, lbl, role, tags));
    }
    faces.sort();

    let mut flagged_edges = Vec::new();
    for e in mesh.edges() {
        let fl = mesh.e_flags[e as usize];
        if fl == 0 {
            continue;
        }
        let [a, b] = mesh.edge_vertices(e);
        let pa = bits3(mesh.position(a));
        let pb = bits3(mesh.position(b));
        flagged_edges.push(if pa <= pb { (pa, pb, fl) } else { (pb, pa, fl) });
    }
    flagged_edges.sort();

    MeshFingerprint {
        verts,
        faces,
        flagged_edges,
    }
}

fn material_names_used(mesh: &EditMesh) -> BTreeSet<String> {
    mesh.faces()
        .into_iter()
        .map(|f| {
            mesh.material_names
                .get(mesh.f_material[f as usize].max(0) as usize)
                .cloned()
                .unwrap_or_default()
        })
        .collect()
}

fn count_edge_flag(mesh: &EditMesh, flag: u8) -> usize {
    mesh.edges()
        .into_iter()
        .filter(|&e| (mesh.e_flags[e as usize] & flag) != 0)
        .count()
}

fn build_thin_shell() -> EditMesh {
    let mut mesh = EditMesh::new();
    let shell_label = mesh.name_index_label("shell");
    let top_mat = mesh.name_index_material("shell_top");
    let bot_mat = mesh.name_index_material("shell_bottom");
    append_box(
        &mut mesh,
        [1.6, 0.08, 0.8],
        [8, 1, 4],
        [0.0, 0.0, 0.0],
        Attribution {
            label: shell_label,
            material: top_mat,
            tag: -1,
        },
    )
    .unwrap();

    for f in mesh.faces() {
        let pts: Vec<Vec3> = mesh
            .face_vertices(f)
            .into_iter()
            .map(|v| mesh.position(v))
            .collect();
        let n = newell(&pts);
        if length(n) > 0.0 && n[1] < 0.0 {
            mesh.f_material[f as usize] = bot_mat;
        }
    }

    for e in mesh.edges() {
        let [va, vb] = mesh.edge_vertices(e);
        let pa = mesh.position(va);
        let pb = mesh.position(vb);
        // Mark sharp rim where top/side meet.
        if (pa[1] - 0.04).abs() < 1e-6 && (pb[1] - 0.04).abs() < 1e-6 {
            let on_rim = (pa[0].abs() - 0.8).abs() < 1e-6 && (pb[0].abs() - 0.8).abs() < 1e-6
                || (pa[2].abs() - 0.4).abs() < 1e-6 && (pb[2].abs() - 0.4).abs() < 1e-6;
            if on_rim {
                mesh.e_flags[e as usize] |= EDGE_SHARP;
            }
        }
        // Mark seam along centerline x == 0.
        if pa[0].abs() < 1e-6 && pb[0].abs() < 1e-6 && (pa[1] - 0.04).abs() < 1e-6 && (pb[1] - 0.04).abs() < 1e-6 {
            mesh.e_flags[e as usize] |= EDGE_SEAM;
        }
    }
    mesh
}

fn tri_soup_of(mesh: &EditMesh) -> (Vec<f64>, Vec<u32>) {
    let mut pos = Vec::new();
    let mut idx = Vec::new();
    let mut map = std::collections::HashMap::new();
    for f in mesh.faces() {
        let vs = mesh.face_vertices(f);
        let mut ids = Vec::with_capacity(vs.len());
        for v in vs {
            let id = *map.entry(v).or_insert_with(|| {
                let p = mesh.position(v);
                let next = (pos.len() / 3) as u32;
                pos.extend_from_slice(&p);
                next
            });
            ids.push(id);
        }
        for i in 1..ids.len().saturating_sub(1) {
            idx.extend_from_slice(&[ids[0], ids[i], ids[i + 1]]);
        }
    }
    (pos, idx)
}

fn count_degenerate_faces(mesh: &EditMesh, tol: f64) -> usize {
    let area_eps = tol * tol;
    mesh.faces()
        .into_iter()
        .filter(|&f| {
            let pts: Vec<Vec3> = mesh
                .face_vertices(f)
                .into_iter()
                .map(|v| mesh.position(v))
                .collect();
            length(newell(&pts)) * 0.5 <= area_eps
        })
        .count()
}

fn make_remesh_params(
    op: RemeshJobOp,
    level: RemeshConstraintLevel,
    target_faces: Option<usize>,
    max_error: Option<f64>,
    clearance: Option<f64>,
    target_edge_length: Option<f64>,
    iterations: Option<usize>,
) -> RemeshJobParams {
    RemeshJobParams {
        operation: op,
        faces: None,
        constraints: RemeshJobConstraints {
            boundary: level,
            sharp: level,
            seam: level,
            material: level,
            label: level,
        },
        quadric: RemeshQuadricKind::Volume,
        target_faces,
        max_error,
        clearance,
        max_aspect: None,
        max_valence: None,
        silhouette_eyes: Vec::new(),
        silhouette_weight: None,
        target_edge_length,
        adaptive: None,
        iterations,
        smoothing: Some(0.15),
        direction: None,
    }
}

#[test]
fn thin_shell_chain_preserves_attributes_fit_volume_and_leaves_source_untouched() {
    let source = build_thin_shell();
    let source_fp = canonical_fingerprint(&source);
    let source_vol = volume_about(&source, [0.0; 3]);
    let sharp_before = count_edge_flag(&source, EDGE_SHARP);
    let seam_before = count_edge_flag(&source, EDGE_SEAM);
    assert!(sharp_before > 0 && seam_before > 0);
    assert!(is_closed(&source));
    assert!((source_vol - 1.6 * 0.08 * 0.8).abs() < 1e-6);

    let budget = OpBudget::unbounded();

    // Branch A: bend -> shrinkwrap -> taubin smooth -> subdivide -> simplify
    let src_verts = source.vertices();
    let (bent, bend_rep, radius) = bend_copy(
        &source,
        &src_verts,
        &BendOptions {
            axis: 0,
            toward: 2, // +y
            angle_deg: 35.0,
            range: None,
            origin: Some([0.0, 0.0, 0.0]),
            tolerance: 1e-6,
        },
        &budget,
    )
    .unwrap();
    assert!(radius > 0.0);
    assert!(bend_rep.inverted.is_empty());
    assert!(bend_rep.collapsed.is_empty());
    assert!(bend_rep.folded.is_empty());
    assert!(is_closed(&bent));
    assert!(
        (volume_about(&bent, [0.0; 3]) - source_vol).abs() / source_vol < 0.05,
        "bend volume drifted: {} vs {}",
        volume_about(&bent, [0.0; 3]),
        source_vol
    );

    // Shrinkwrap the top-surface vertices onto a slightly raised copy of the bent shell.
    let mut target_shell = bent.clone();
    for v in target_shell.vertices() {
        let p = target_shell.position(v);
        target_shell.set_position(v, p[0], p[1] + 0.015, p[2]);
    }
    let (target_pos, target_idx) = tri_soup_of(&target_shell);
    let bent_verts = bent.vertices();
    let (wrapped, wrap_rep) = shrinkwrap_copy(
        &bent,
        &bent_verts,
        &ShrinkwrapOptions {
            target_pos: &target_pos,
            target_indices: &target_idx,
            same_mesh_target_faces: None,
            mode: 0, // nearest
            project_dir: [0.0, 1.0, 0.0],
            offset: 0.0,
            max_distance: 0.2,
            falloff: None,
            tolerance: 1e-6,
        },
        &budget,
    )
    .unwrap();
    assert_eq!(wrap_rep.missed_count, 0);
    assert_eq!(wrap_rep.wrapped, bent_verts.len());
    assert!(wrap_rep.max_residual <= 1e-9);
    assert!(wrap_rep.mean_residual <= 1e-9);
    assert!(wrap_rep.deform.inverted.is_empty());
    assert!(wrap_rep.deform.collapsed.is_empty());
    assert!(wrap_rep.deform.folded.is_empty());

    // Smooth interior vertices while pinning sharp rim edges.
    let wrap_verts = wrapped.vertices();
    let (smoothed, smooth_rep, pinned, rough_before, rough_after) = taubin_smooth_copy(
        &wrapped,
        &wrap_verts,
        &TaubinSmoothOptions {
            iterations: 3,
            lambda: 0.4,
            mu: -0.42,
            pin_boundary: true,
            pin_sharp: true,
            tolerance: 1e-6,
        },
        &budget,
    )
    .unwrap();
    assert!(pinned > 0);
    assert!(smooth_rep.inverted.is_empty());
    assert!(smooth_rep.collapsed.is_empty());
    assert!(rough_before >= 0.0 && rough_after.is_finite());

    // Subdivide 1 level (Catmull-Clark with sharp creases preserved).
    let smooth_faces = smoothed.faces();
    let (subdiv, sub_rep) = subdivide_copy(
        &smoothed,
        &smooth_faces,
        &SubdivideOptions {
            levels: 1,
            scheme: SubdivisionScheme::CatmullClark,
            boundary: SubdivisionBoundary::EdgeAndCorner,
            crease_sharpness: f64::INFINITY,
            tolerance: 1e-6,
        },
        &budget,
    )
    .unwrap();
    assert_eq!(sub_rep.out_faces, smooth_faces.len() * 4);
    assert_eq!(sub_rep.folded_count, 0);
    assert!(is_closed(&subdiv));
    assert!(count_edge_flag(&subdiv, EDGE_SHARP) >= sharp_before * 2);
    assert!(count_edge_flag(&subdiv, EDGE_SEAM) >= seam_before * 2);
    assert_eq!(
        material_names_used(&subdiv),
        BTreeSet::from(["shell_top".to_string(), "shell_bottom".to_string()])
    );

    // Simplify while keeping boundary/sharp/seam/material/label curves.
    let target_tris = (sub_rep.out_faces * 2) / 2;
    let simp_params = make_remesh_params(
        RemeshJobOp::Simplify,
        RemeshConstraintLevel::Slide,
        Some(target_tris),
        None,
        None,
        None,
        None,
    );
    let simp = run_remesh_job_with_cancel(&subdiv, &simp_params, 1e9, None).unwrap();
    assert!(simp.metrics.triangles_after < simp.metrics.triangles_before);
    assert!(simp.metrics.hausdorff.is_finite() && simp.metrics.hausdorff < 0.05);
    assert_eq!(count_degenerate_faces(&simp.mesh, 1e-6), 0);
    assert!(is_closed(&simp.mesh));
    assert!(simp.metrics.volume_after.unwrap() > 0.0);
    assert!(count_edge_flag(&simp.mesh, EDGE_SHARP) > 0);
    assert!(count_edge_flag(&simp.mesh, EDGE_SEAM) > 0);
    assert_eq!(
        material_names_used(&simp.mesh),
        BTreeSet::from(["shell_top".to_string(), "shell_bottom".to_string()])
    );
    assert!(simp.provenance.iter().all(|&p| p >= 0 && subdiv.is_face_alive(p)));

    // Source operand must remain bit-for-bit untouched for branching.
    assert_eq!(canonical_fingerprint(&source), source_fp);

    // Branch B from the exact same unmodified source operand.
    let (twisted, twist_rep) = twist_copy(
        &source,
        &src_verts,
        &TwistOptions {
            axis: 0,
            angle_deg: 25.0,
            range: None,
            origin: Some([0.0, 0.0, 0.0]),
            tolerance: 1e-6,
        },
        &budget,
    )
    .unwrap();
    assert!(twist_rep.inverted.is_empty());
    let (sphered, sph_rep) = spherize_copy(
        &twisted,
        &[src_verts[0]],
        &SpherizeOptions {
            factor: 0.35,
            center: Some([0.0, 0.0, 0.0]),
            radii: Some([0.9, 0.4, 0.6]),
            falloff: Some(FalloffSpec {
                radius: 0.5,
                curve: FalloffCurve::Smooth,
                distance: FalloffDistance::Euclidean,
            }),
            tolerance: 1e-6,
        },
        &budget,
    )
    .unwrap();
    assert!(sph_rep.weighted > 0);
    let iso_params = make_remesh_params(
        RemeshJobOp::Isotropic,
        RemeshConstraintLevel::Slide,
        None,
        None,
        None,
        Some(0.25),
        Some(2),
    );
    let iso = run_remesh_job_with_cancel(&sphered, &iso_params, 1e9, None).unwrap();
    assert!(is_closed(&iso.mesh));
    assert!(iso.metrics.edge_length_mean.unwrap() > 0.0);
    assert_ne!(canonical_fingerprint(&iso.mesh), canonical_fingerprint(&simp.mesh));
    assert_eq!(canonical_fingerprint(&source), source_fp);
}

#[test]
fn simplify_reports_honest_unmet_target_reasons_under_hard_constraints() {
    let shell = build_thin_shell();
    let faces = shell.faces();
    let (subdiv, _) = subdivide_copy(
        &shell,
        &faces,
        &SubdivideOptions {
            levels: 1,
            scheme: SubdivisionScheme::CatmullClark,
            boundary: SubdivisionBoundary::EdgeAndCorner,
            crease_sharpness: f64::INFINITY,
            tolerance: 1e-6,
        },
        &OpBudget::unbounded(),
    )
    .unwrap();

    // 1. All feature classes pinned -> FeatureConstraints
    let pin_params = make_remesh_params(
        RemeshJobOp::Simplify,
        RemeshConstraintLevel::Pin,
        Some(12),
        None,
        None,
        None,
        None,
    );
    let pinned = run_remesh_job_with_cancel(&subdiv, &pin_params, 1e9, None).unwrap();
    assert!(!pinned.metrics.target_met);
    assert_eq!(pinned.metrics.unmet_reason, UnmetTargetReason::FeatureConstraints);
    let bd = pinned.metrics.blocked_breakdown.expect("breakdown populated");
    assert!(bd.sharp > 0 && bd.seam > 0 && bd.material > 0);
    // Free interior vertices collapse, then pinned sharp/seam/material curves stop reduction before target 12.
    assert!(pinned.metrics.triangles_after > 12);
    assert!(pinned.metrics.triangles_after < pinned.metrics.triangles_before);
    assert_eq!(
        count_edge_flag(&pinned.mesh, EDGE_SHARP),
        count_edge_flag(&subdiv, EDGE_SHARP)
    );
    assert_eq!(
        count_edge_flag(&pinned.mesh, EDGE_SEAM),
        count_edge_flag(&subdiv, EDGE_SEAM)
    );
    assert_eq!(
        material_names_used(&pinned.mesh),
        BTreeSet::from(["shell_top".to_string(), "shell_bottom".to_string()])
    );

    // 2. Tiny max_error -> MaxError
    let err_params = make_remesh_params(
        RemeshJobOp::Simplify,
        RemeshConstraintLevel::Free,
        Some(4),
        Some(1e-12),
        None,
        None,
        None,
    );
    let err_out = run_remesh_job_with_cancel(&subdiv, &err_params, 1e9, None).unwrap();
    assert!(!err_out.metrics.target_met);
    assert_eq!(err_out.metrics.unmet_reason, UnmetTargetReason::MaxError);

    // 3. Clearance guard on thin shell -> Clearance (or blocked before reaching target)
    let clear_params = make_remesh_params(
        RemeshJobOp::Simplify,
        RemeshConstraintLevel::Slide,
        Some(4),
        None,
        Some(0.079),
        None,
        None,
    );
    let clear_out = run_remesh_job_with_cancel(&subdiv, &clear_params, 1e9, None).unwrap();
    assert!(!clear_out.metrics.target_met);
    assert_ne!(clear_out.metrics.unmet_reason, UnmetTargetReason::None);

    // 4. Legacy remesh.rs qem_simplify enforces max_valence and rejects invalid options.
    let mut legacy = subdiv.clone();
    let l_faces = legacy.faces();
    let bad = qem_simplify(
        &mut legacy,
        &l_faces,
        &SimplifyOptions {
            target_faces: Some(12),
            max_error: Some(-1.0),
            volume_preserving: true,
            max_aspect: None,
            max_valence: Some(6),
            constraints: PreserveConstraints::default(),
            silhouette_weight: 0.0,
        },
        &[],
    );
    assert_eq!(bad.unwrap_err().code, KernelErrorCode::InvalidValue);
}

#[test]
fn remaining_deformers_limit_surface_and_cleanup_preserve_source_and_report() {
    let mut box_mesh = EditMesh::new();
    append_box(
        &mut box_mesh,
        [1.0, 1.0, 1.0],
        [2, 2, 2],
        [0.0, 0.5, 0.0],
        Attribution::default(),
    )
    .unwrap();
    let fp = canonical_fingerprint(&box_mesh);
    let verts = box_mesh.vertices();
    let budget = OpBudget::unbounded();

    // Taper
    let (tapered, _tap_rep) = taper_copy(
        &box_mesh,
        &verts,
        &TaperOptions {
            axis: 1,
            factor: 0.6,
            axes_mask: 0,
            range: None,
            origin: None,
            tolerance: 1e-6,
        },
        &budget,
    )
    .unwrap();
    assert!(volume_about(&tapered, [0.0; 3]) < volume_about(&box_mesh, [0.0; 3]));

    // Lattice
    let (lat, _lat_rep, outside) = lattice_copy(
        &box_mesh,
        &verts,
        &LatticeOptions {
            resolution: [2, 2, 2],
            bounds: None,
            offsets: vec![([1, 1, 1], [0.25, 0.0, 0.0])],
            tolerance: 1e-6,
        },
        &budget,
    )
    .unwrap();
    assert_eq!(outside, 0);
    assert_ne!(canonical_fingerprint(&lat), fp);

    // Cage (unit box around mesh)
    let cpts: Vec<Vec3> = vec![
        [-1.0, -0.5, -1.0],
        [1.0, -0.5, -1.0],
        [1.0, 1.5, -1.0],
        [-1.0, 1.5, -1.0],
        [-1.0, -0.5, 1.0],
        [1.0, -0.5, 1.0],
        [1.0, 1.5, 1.0],
        [-1.0, 1.5, 1.0],
    ];
    let mut def = cpts.clone();
    def[6] = [1.5, 1.8, 1.5];
    let cfaces = vec![
        vec![0, 3, 2, 1],
        vec![4, 5, 6, 7],
        vec![0, 1, 5, 4],
        vec![2, 3, 7, 6],
        vec![1, 2, 6, 5],
        vec![0, 4, 7, 3],
    ];
    let (caged, cage_rep) = cage_deform_copy(
        &box_mesh,
        &verts,
        &CageOptions {
            points: &cpts,
            deformed: &def,
            faces: &cfaces,
            tolerance: 1e-6,
        },
        &budget,
    )
    .unwrap();
    assert!(!cage_rep.roles.is_empty());
    assert_ne!(canonical_fingerprint(&caged), fp);

    // Curve deform (two stations along +Y with slight X bend)
    let stations = vec![
        0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0, // s=0
        1.0, 0.2, 1.0, 0.0, 0.0, 0.0, 1.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0, // s=1
    ];
    let (curved, _creport, total_len, stretch) = curve_deform_copy(
        &box_mesh,
        &verts,
        &CurveDeformOptions {
            stations_flat: stations,
            axis: 1,
            origin: Some([0.0, 0.0, 0.0]),
            stretch: false,
            tolerance: 1e-6,
        },
        &budget,
    )
    .unwrap();
    assert!(total_len > 0.9 && (stretch - 1.0).abs() < 1e-12);
    assert_ne!(canonical_fingerprint(&curved), fp);

    // Apply draft on a 1x1x1 cube
    let mut prism = EditMesh::new();
    append_box(&mut prism, [1.0, 1.0, 1.0], [1, 1, 1], [0.0, 0.5, 0.0], Attribution::default()).unwrap();
    let prism_fp = canonical_fingerprint(&prism);
    let side_faces: Vec<i32> = prism
        .faces()
        .into_iter()
        .filter(|&f| {
            let pts: Vec<Vec3> = prism.face_vertices(f).into_iter().map(|v| prism.position(v)).collect();
            let n = newell(&pts);
            dot(n, [0.0, 1.0, 0.0]).abs() < 1e-6
        })
        .collect();
    let bottom_faces: Vec<i32> = prism
        .faces()
        .into_iter()
        .filter(|&f| {
            let pts: Vec<Vec3> = prism.face_vertices(f).into_iter().map(|v| prism.position(v)).collect();
            let n = newell(&pts);
            n[1] < -0.5
        })
        .collect();
    let (drafted, draft_rep) = apply_draft_copy(
        &prism,
        &side_faces,
        &bottom_faces,
        &DraftOptions {
            direction: [0.0, 1.0, 0.0],
            angle_deg: 5.0,
            tolerance: 1e-6,
        },
        &budget,
    )
    .unwrap();
    assert_eq!(draft_rep.drafted_faces, 4);
    assert_eq!(draft_rep.moved_vertices, 4);
    assert_eq!(canonical_fingerprint(&prism), prism_fp);
    assert_ne!(canonical_fingerprint(&drafted), prism_fp);

    // Implicit smooth
    let (imp, imp_rep) = implicit_smooth_copy(
        &box_mesh,
        &verts,
        &ImplicitSmoothOptions {
            lambda: 0.1,
            iterations: 2,
            extra_pins: HashSet::new(),
            pin_boundary: false,
            pin_sharp: false,
            preserve_volume: true,
            solver_tol: 1e-10,
            solver_max_iter: None,
            tolerance: 1e-6,
        },
        &budget,
    )
    .unwrap();
    assert_eq!(imp_rep.solves, 6);
    assert!(is_closed(&imp));

    // ARAP (pin bottom y==0, shift top y==1 by +0.15 X)
    let id3 = [1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0];
    let mut handles = Vec::new();
    for &v in &verts {
        let p = box_mesh.position(v);
        if (p[1] - 1.0).abs() < 1e-6 {
            handles.push((v, [p[0] + 0.15, p[1], p[2]], id3));
        } else if p[1].abs() < 1e-6 {
            handles.push((v, p, id3));
        }
    }
    let (_arap_m, arap_rep) = arap_copy(
        &box_mesh,
        &verts,
        &ArapOptions {
            handle_targets: handles,
            extra_pins: HashSet::new(),
            pin_boundary: false,
            pin_sharp: false,
            iterations: 4,
            solver_tol: 1e-10,
            solver_max_iter: None,
            tolerance: 1e-6,
        },
        &budget,
    )
    .unwrap();
    assert_eq!(arap_rep.solves, 12);
    assert!(arap_rep.max_edge_strain.is_finite());

    // Limit surface snap copy
    let (limited, lim_surf) = snap_to_limit_copy(
        &prism,
        &SubdLimitOptions {
            vertices: None,
            boundary: LimitBoundary::EdgeAndCorner,
            crease_sharpness: f64::INFINITY,
        },
        &budget,
    )
    .unwrap();
    assert_eq!(lim_surf.vertices.len(), 8);
    assert_ne!(canonical_fingerprint(&limited), prism_fp);

    // Cleanup planar report with budget
    let mut clean_mesh = box_mesh.clone();
    let cfaces = clean_mesh.faces();
    let clean_rep = cleanup_planar_report_with_budget(&mut clean_mesh, &cfaces, 1e-5, &budget).unwrap();
    assert_eq!(clean_rep.merged_groups, 6);

    // Original untouched through all copy operations.
    assert_eq!(canonical_fingerprint(&box_mesh), fp);
}

#[test]
fn cancellation_and_budgets_fail_closed_across_domains_and_rollback_strands() {
    let shell = build_thin_shell();
    let shell_fp = canonical_fingerprint(&shell);
    let verts = shell.vertices();
    let faces = shell.faces();
    let always_cancel = || true;
    let cancel_budget = OpBudget {
        face_budget: None,
        work_budget: f64::INFINITY,
        cancel: Some(&always_cancel),
    };

    assert_eq!(
        bend_copy(
            &shell,
            &verts,
            &BendOptions {
                axis: 0,
                toward: 2,
                angle_deg: 20.0,
                range: None,
                origin: None,
                tolerance: 1e-6,
            },
            &cancel_budget,
        )
        .err()
        .expect("expected cancel error")
        .code,
        KernelErrorCode::Cancelled
    );
    assert_eq!(
        subdivide_copy(&shell, &faces, &SubdivideOptions::default(), &cancel_budget)
            .err()
            .expect("expected cancel error")
            .code,
        KernelErrorCode::Cancelled
    );
    assert_eq!(
        subdivide_copy(
            &shell,
            &faces,
            &SubdivideOptions { levels: 2, ..SubdivideOptions::default() },
            &OpBudget {
                face_budget: Some(100),
                work_budget: f64::INFINITY,
                cancel: None,
            },
        )
        .err()
        .expect("expected work budget error")
        .code,
        KernelErrorCode::WorkBudget
    );
    assert_eq!(
        snap_to_limit_copy(&shell, &SubdLimitOptions::default(), &cancel_budget)
            .err()
            .expect("expected cancel error")
            .code,
        "model-cancelled"
    );
    assert_eq!(
        run_remesh_job_with_cancel(
            &shell,
            &make_remesh_params(
                RemeshJobOp::Simplify,
                RemeshConstraintLevel::Slide,
                Some(12),
                None,
                None,
                None,
                None,
            ),
            1e8,
            Some(&always_cancel),
        )
        .err()
        .expect("expected cancel error")
        .code,
        KernelErrorCode::Cancelled
    );
    assert_eq!(
        build_voxel_field_with_cancel(
            &shell,
            &faces,
            &VoxelFieldOptions {
                voxel_size: 0.05,
                band: 2,
                sign: VoxelSign::Winding,
                is_union: false,
                radius: 0.0,
                margin: 0.0,
                work_budget: 1e8,
            },
            Some(&always_cancel),
        )
        .err()
        .expect("expected cancel error")
        .code,
        KernelErrorCode::Cancelled
    );
    let field = build_voxel_field_with_cancel(
        &shell,
        &faces,
        &VoxelFieldOptions {
            voxel_size: 0.1,
            band: 2,
            sign: VoxelSign::Winding,
            is_union: false,
            radius: 0.0,
            margin: 0.0,
            work_budget: 1e8,
        },
        None,
    )
    .unwrap();
    assert_eq!(
        surface_nets_full_with_cancel(
            &field.grid,
            None,
            &VoxelSurfaceOptions {
                iso: 0.0,
                smooth: 0,
                sharp: false,
                work_budget: 1e8,
            },
            Attribution::default(),
            Some(&always_cancel),
        )
        .err()
        .expect("expected cancel error")
        .code,
        KernelErrorCode::Cancelled
    );

    // Pipe network pre-allocation face budget + cancel
    let pipe_params = PipeNetworkParams {
        tolerance: 1e-5,
        face_budget: 8,
        work_budget: 1e7,
        radius: 0.05,
        nodes: vec![[0.0, 0.0, 0.0], [0.5, 0.0, 0.0], [0.0, 0.5, 0.0]],
        edges: vec![(0.0, 1.0), (0.0, 2.0)],
        node_radius: None,
        edge_radius: None,
        ring_segments: Some(8.0),
        strut_segments: Some(4.0),
        levels: Some(2.0),
        weld: None,
        bend: None,
    };
    let mut pipe_mesh = EditMesh::new();
    assert_eq!(
        pipe_network_with_cancel(&mut pipe_mesh, &pipe_params, None)
            .unwrap_err()
            .code,
        "model-work-budget"
    );
    assert_eq!(
        pipe_network_copy(&pipe_params, Some(&always_cancel))
            .err()
            .expect("expected cancel error")
            .code,
        "model-cancelled"
    );

    // Strands pre-allocation budget + mid-execution cancel rollback
    let top_faces: Vec<i32> = shell
        .faces()
        .into_iter()
        .filter(|&f| {
            let pts: Vec<Vec3> = shell.face_vertices(f).into_iter().map(|v| shell.position(v)).collect();
            newell(&pts)[1] > 0.0
        })
        .collect();
    let strand_opts = StrandsOptions {
        count: 4.0,
        root_faces: 1.0,
        path: vec![[0.0, 0.0, 0.0], [0.0, 0.05, 0.04], [0.0, 0.08, 0.1]],
        comb: [1.0, 0.0, 0.0],
        comb_frame: "surface".to_string(),
        scale: RampSpec::None,
        vary_length: [1.0, 1.0],
        vary_turn: 0.0,
        seed: 7.0,
        label: 0,
        tolerance: 1e-6,
    };
    assert_eq!(
        exec_strands_copy(
            &shell,
            &top_faces,
            &strand_opts,
            &OpBudget {
                face_budget: Some(shell.face_count() + 1),
                work_budget: f64::INFINITY,
                cancel: None,
            },
        )
        .err()
        .expect("expected work budget error")
        .code,
        "model-work-budget"
    );

    let checks = AtomicUsize::new(0);
    let cancel_mid_loop = || checks.fetch_add(1, Ordering::Relaxed) >= 3;
    let mut rollback_mesh = shell.clone();
    assert_eq!(
        exec_strands_with_budget(
            &mut rollback_mesh,
            &top_faces,
            &strand_opts,
            &OpBudget {
                face_budget: None,
                work_budget: f64::INFINITY,
                cancel: Some(&cancel_mid_loop),
            },
        )
        .unwrap_err()
        .code,
        "model-cancelled"
    );
    assert_eq!(canonical_fingerprint(&rollback_mesh), shell_fp);
    assert_eq!(canonical_fingerprint(&shell), shell_fp);
}
