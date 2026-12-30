//! P1-05 UV pipeline parity tests:
//! U01 scale unit contract, F08 generic box UV projection, seam marking,
//! explicit unwrap strategies (no silent fallback masking failed LSCM/SLIM),
//! direct plan/pack/straighten, UV1 lightmap (non-overlapping, mip padding),
//! fromPatch, mirror-island chirality, hole islands, and back-to-back thin sheets.

use forgeax_modeling_kernel::error::KernelErrorCode;
use forgeax_modeling_kernel::mesh::geom::{cross, dot, face_centroid, face_normal, sub};
use forgeax_modeling_kernel::mesh::{CornerChannelKind, EditMesh, EDGE_SEAM, EDGE_SHARP, FACE_MIRRORED};
use forgeax_modeling_kernel::ops::primitives::{
    append_box, append_plane, append_sphere, mark_edge_flags, Attribution,
};
use forgeax_modeling_kernel::ops::wave2::mirror;
use forgeax_modeling_kernel::uv::ops::uv_overlap_pairs;
use forgeax_modeling_kernel::uv::pack_full::{
    run_pack_mesh_full, PackJobParams, PackMethod, PackOrient, PackStack,
};
use forgeax_modeling_kernel::uv::plan_full::{
    run_plan_seams_full, PlanMirrorMode, PlanSeamsParams,
};
use forgeax_modeling_kernel::uv::sparse_full::WorkBudget;
use forgeax_modeling_kernel::uv::straighten_full::run_straighten_mesh_full;
use forgeax_modeling_kernel::uv::unwrap_full::{PinMode, UnwrapMethod};
use forgeax_modeling_kernel::uv::{
    default_protect_mip, lightmap_uv_full, mark_seams, padding_texels, project_box_uv_ex,
    project_uv, unwrap_uv_lscm, unwrap_uv_pipeline, uv_from_patch_mesh, BoxUvAlignAxis,
    BoxUvOptions, BoxUvOrigin, LightmapOptionsFull, PatchUvMode, ProjectionMode, SeamSource,
    UnwrapStrategy, UvPaddingSpec, UvScale, UvScaleUnit, CANONICAL_UV_SCALE_UNIT,
};

fn default_pack_params(resolution: usize, padding: usize, stack: PackStack) -> PackJobParams {
    PackJobParams {
        resolution,
        padding,
        rotate: true,
        normalize: true,
        method: PackMethod::Skyline,
        rotate_step: 90,
        stack,
        mirror_tolerance: None,
        orient: PackOrient::Straight,
        snap: false,
        groups: None,
        fill: None,
        tiles: None,
        priority: None,
        density: None,
    }
}

fn make_box(size: [f64; 3], segs: [u32; 3], center: [f64; 3]) -> EditMesh {
    let mut m = EditMesh::new();
    append_box(&mut m, size, segs, center, Attribution::default()).unwrap();
    m
}

fn uv_bounds(mesh: &EditMesh, faces: &[i32], channel: CornerChannelKind) -> [f64; 4] {
    let mut lo = [f64::INFINITY; 2];
    let mut hi = [f64::NEG_INFINITY; 2];
    for &f in faces {
        for h in mesh.face_halves(f) {
            let uv = mesh.corner(channel, h).unwrap();
            lo[0] = lo[0].min(uv[0] as f64);
            lo[1] = lo[1].min(uv[1] as f64);
            hi[0] = hi[0].max(uv[0] as f64);
            hi[1] = hi[1].max(uv[1] as f64);
        }
    }
    [lo[0], lo[1], hi[0], hi[1]]
}

fn signed_uv_area_of_face(mesh: &EditMesh, f: i32, channel: CornerChannelKind) -> f64 {
    let halves = mesh.face_halves(f);
    let a = mesh.corner(channel, halves[0]).unwrap();
    let mut sum = 0.0;
    for k in 1..(halves.len() - 1) {
        let b = mesh.corner(channel, halves[k]).unwrap();
        let c = mesh.corner(channel, halves[k + 1]).unwrap();
        sum += ((b[0] - a[0]) as f64) * ((c[1] - a[1]) as f64)
            - ((c[0] - a[0]) as f64) * ((b[1] - a[1]) as f64);
    }
    sum * 0.5
}

#[test]
fn u01_scale_units_are_explicit_and_never_silently_inverted() {
    assert_eq!(CANONICAL_UV_SCALE_UNIT, "metersPerUv");
    assert_eq!(UvScaleUnit::from_u8(0), Some(UvScaleUnit::MetersPerUv));
    assert_eq!(UvScaleUnit::from_u8(1), Some(UvScaleUnit::UvPerMeter));
    assert_eq!(UvScaleUnit::from_u8(2), None);

    let m_per_uv = UvScale::MetersPerUv(4.0);
    let uv_per_m = UvScale::UvPerMeter(4.0);
    assert!((m_per_uv.meters_per_uv().unwrap() - 4.0).abs() < 1e-12);
    assert!((m_per_uv.uv_per_meter().unwrap() - 0.25).abs() < 1e-12);
    assert!((uv_per_m.uv_per_meter().unwrap() - 4.0).abs() < 1e-12);
    assert!((uv_per_m.meters_per_uv().unwrap() - 0.25).abs() < 1e-12);

    let round = UvScale::from_unit_code(1, 2.0).unwrap();
    assert_eq!(round, UvScale::UvPerMeter(2.0));
    assert!((round.meters_per_uv().unwrap() - 0.5).abs() < 1e-12);

    for bad in [0.0, -2.0, f64::NAN, f64::INFINITY, 1e-320] {
        assert!(UvScale::MetersPerUv(bad).uv_per_meter().is_err());
        assert!(UvScale::UvPerMeter(bad).meters_per_uv().is_err());
    }
    assert!(UvScale::from_unit_code(9, 1.0).is_err());
}

#[test]
fn f08_project_box_uv_ex_handles_dual_scale_offset_align_origin_and_matches_uv_projection() {
    // Parity check with UvProjection (Y-aligned, world origin, metersPerUv).
    let mut a = make_box([2.0, 3.0, 4.0], [1, 1, 1], [0.5, -0.5, 1.0]);
    let mut b = a.clone();
    let faces = a.faces();
    project_uv(&mut a, &faces, ProjectionMode::Box, 0, 2.0, CornerChannelKind::Uv0).unwrap();
    let rep = project_box_uv_ex(
        &mut b,
        &faces,
        &BoxUvOptions {
            scale: [UvScale::MetersPerUv(2.0), UvScale::MetersPerUv(2.0)],
            offset: [0.0, 0.0],
            align_axis: BoxUvAlignAxis::Y,
            origin: BoxUvOrigin::Origin,
            channel: CornerChannelKind::Uv0,
        },
    )
    .unwrap();
    assert_eq!(rep.projected_faces, 6);
    assert_eq!(rep.degenerate_faces, 0);
    assert_eq!(rep.resolved_align_axis, BoxUvAlignAxis::Y);
    for &f in &faces {
        for h in a.face_halves(f) {
            let ua = a.corner(CornerChannelKind::Uv0, h).unwrap();
            let ub = b.corner(CornerChannelKind::Uv0, h).unwrap();
            assert!((ua[0] - ub[0]).abs() < 1e-6 && (ua[1] - ub[1]).abs() < 1e-6);
        }
    }

    // Dual-axis scale + offset + Longest (elongated along X) + AabbMin.
    let mut beam = make_box([6.0, 1.0, 2.0], [1, 1, 1], [3.0, 0.5, -1.0]);
    let bfaces = beam.faces();
    let brep = project_box_uv_ex(
        &mut beam,
        &bfaces,
        &BoxUvOptions {
            scale: [UvScale::MetersPerUv(2.0), UvScale::UvPerMeter(3.0)],
            offset: [0.25, -0.5],
            align_axis: BoxUvAlignAxis::Longest,
            origin: BoxUvOrigin::AabbMin,
            channel: CornerChannelKind::Uv1,
        },
    )
    .unwrap();
    assert_eq!(brep.resolved_align_axis, BoxUvAlignAxis::X);
    // On +Z face aligned to X: u = -y (span 1m -> 0.5 UV), v = +x (span 6m -> 18 UV).
    let pz = bfaces
        .iter()
        .copied()
        .find(|&f| face_normal(&beam, f)[2] > 0.9)
        .unwrap();
    let b = uv_bounds(&beam, &[pz], CornerChannelKind::Uv1);
    assert!((b[0] - 0.25).abs() < 1e-5);
    assert!((b[2] - 0.75).abs() < 1e-5);
    assert!((b[1] - (-0.5)).abs() < 1e-5);
    assert!((b[3] - 17.5).abs() < 1e-5);

    // Every alignment preserves strictly right-handed basis (dP/du x dP/dv agrees with outward normal).
    for align in [BoxUvAlignAxis::X, BoxUvAlignAxis::Y, BoxUvAlignAxis::Z] {
        let mut cube = make_box([1.0, 1.0, 1.0], [1, 1, 1], [0.0, 0.0, 0.0]);
        let cfaces = cube.faces();
        project_box_uv_ex(
            &mut cube,
            &cfaces,
            &BoxUvOptions {
                scale: [UvScale::MetersPerUv(1.0), UvScale::MetersPerUv(1.0)],
                offset: [0.0, 0.0],
                align_axis: align,
                origin: BoxUvOrigin::Origin,
                channel: CornerChannelKind::Uv0,
            },
        )
        .unwrap();
        for &f in &cfaces {
            assert!(
                signed_uv_area_of_face(&cube, f, CornerChannelKind::Uv0) > 0.9,
                "negative UV chirality on face {f} for align {align:?}"
            );
            let n = face_normal(&cube, f);
            let hs = cube.face_halves(f);
            let p0 = cube.position(cube.h_vert[hs[0] as usize]);
            let p1 = cube.position(cube.h_vert[hs[1] as usize]);
            let p2 = cube.position(cube.h_vert[hs[2] as usize]);
            let fn3 = cross(sub(p1, p0), sub(p2, p0));
            assert!(dot(fn3, n) > 0.0);
        }
    }

    // Explicit Point origin and invalid input rejections.
    let mut pt_box = make_box([2.0, 2.0, 2.0], [1, 1, 1], [5.0, 5.0, 5.0]);
    let pfaces = pt_box.faces();
    project_box_uv_ex(
        &mut pt_box,
        &pfaces,
        &BoxUvOptions {
            origin: BoxUvOrigin::Point([4.0, 4.0, 4.0]),
            ..BoxUvOptions::default()
        },
    )
    .unwrap();
    let pbounds = uv_bounds(&pt_box, &pfaces, CornerChannelKind::Uv0);
    assert!(pbounds[0] >= -2.01 && pbounds[2] <= 2.01);
    assert!(project_box_uv_ex(&mut pt_box, &[], &BoxUvOptions::default()).is_err());
    assert!(project_box_uv_ex(
        &mut pt_box,
        &pfaces,
        &BoxUvOptions {
            offset: [f64::NAN, 0.0],
            ..BoxUvOptions::default()
        }
    )
    .is_err());
    assert!(project_box_uv_ex(
        &mut pt_box,
        &pfaces,
        &BoxUvOptions {
            channel: CornerChannelKind::Color,
            ..BoxUvOptions::default()
        }
    )
    .is_err());
}

#[test]
fn u04_mark_seams_toggles_only_seam_bit_and_validates_edges() {
    let mut m = make_box([1.0, 1.0, 1.0], [1, 1, 1], [0.0, 0.0, 0.0]);
    let edges = m.edges();
    mark_edge_flags(&mut m, &edges[..2], EDGE_SHARP, true);
    let changed = mark_seams(&mut m, &edges[..2], true).unwrap();
    assert_eq!(changed, 2);
    assert_eq!(mark_seams(&mut m, &edges[..2], true).unwrap(), 0);
    for &e in &edges[..2] {
        assert_ne!(m.e_flags[e as usize] & EDGE_SEAM, 0);
        assert_ne!(m.e_flags[e as usize] & EDGE_SHARP, 0);
    }
    assert_eq!(mark_seams(&mut m, &edges[..2], false).unwrap(), 2);
    for &e in &edges[..2] {
        assert_eq!(m.e_flags[e as usize] & EDGE_SEAM, 0);
        assert_ne!(m.e_flags[e as usize] & EDGE_SHARP, 0);
    }
    assert!(mark_seams(&mut m, &[9999], true).is_err());
    assert!(mark_seams(&mut m, &[-1], true).is_err());
}

#[test]
fn u03_u05_explicit_unwrap_never_silently_falls_back_and_separates_strategies() {
    // Closed box with NO seams: BOTH legacy unwrap_uv_lscm and Conformal pipeline MUST fail closed.
    let mut closed = make_box([1.0, 1.0, 1.0], [1, 1, 1], [0.0, 0.0, 0.0]);
    let cfaces = closed.faces();
    let legacy_err = unwrap_uv_lscm(&mut closed, &cfaces, SeamSource::Marked, CornerChannelKind::Uv0)
        .unwrap_err();
    assert_eq!(legacy_err.code, KernelErrorCode::Precondition);

    let mut work = WorkBudget::new(10_000_000.0);
    let conformal_err = unwrap_uv_pipeline(
        &mut closed,
        &cfaces,
        CornerChannelKind::Uv0,
        &UnwrapStrategy::Conformal {
            method: UnwrapMethod::Lscm,
            pins: PinMode::Boundary,
            seams: SeamSource::Marked,
            refine_slim: false,
            require_slim_accept: false,
            tolerance: 1e-9,
            max_iterations: None,
        },
        None,
        &mut work,
    )
    .unwrap_err();
    assert_eq!(conformal_err.code, KernelErrorCode::Precondition);
    assert!(closed.channels[CornerChannelKind::Uv0 as usize].is_none());

    // Sharp edges marked + SeamSource::Sharp + pack succeeds with 6 islands and zero overlaps.
    let mut sharp_box = make_box([1.0, 1.0, 1.0], [1, 1, 1], [0.0, 0.0, 0.0]);
    let edges = sharp_box.edges();
    mark_edge_flags(&mut sharp_box, &edges, EDGE_SHARP, true);
    let sfaces = sharp_box.faces();
    let pack = default_pack_params(256, 4, PackStack::None);
    let rep = unwrap_uv_pipeline(
        &mut sharp_box,
        &sfaces,
        CornerChannelKind::Uv0,
        &UnwrapStrategy::Conformal {
            method: UnwrapMethod::Lscm,
            pins: PinMode::Boundary,
            seams: SeamSource::Sharp,
            refine_slim: false,
            require_slim_accept: false,
            tolerance: 1e-9,
            max_iterations: None,
        },
        Some(&pack),
        &mut work,
    )
    .unwrap();
    assert_eq!(rep.strategy, "conformal");
    assert_eq!(rep.islands, 6);
    assert!(rep.packed);
    assert_eq!(rep.overlaps, 0);
    assert_eq!(rep.fallbacks, 0);

    // Explicit PlanarFast vs AutoChart strategies on a closed sphere; authored e_flags preserved.
    let mut sphere_fast = EditMesh::new();
    append_sphere(&mut sphere_fast, 1.0, 16, 10, [0.0, 0.0, 0.0], Attribution::default()).unwrap();
    let sf_faces = sphere_fast.faces();
    let fast_rep = unwrap_uv_pipeline(
        &mut sphere_fast,
        &sf_faces,
        CornerChannelKind::Uv0,
        &UnwrapStrategy::PlanarFast {
            max_normal_deviation_deg: 45.0,
            respect_sharp: true,
            allow_rotate: true,
        },
        Some(&pack),
        &mut work,
    )
    .unwrap();
    assert_eq!(fast_rep.strategy, "planar-fast");
    assert!(fast_rep.islands >= 6);
    assert_eq!(fast_rep.overlaps, 0);

    let mut sphere_auto = EditMesh::new();
    append_sphere(&mut sphere_auto, 1.0, 16, 10, [0.0, 0.0, 0.0], Attribution::default()).unwrap();
    let orig_flags = sphere_auto.e_flags.clone();
    let sa_faces = sphere_auto.faces();
    let auto_rep = unwrap_uv_pipeline(
        &mut sphere_auto,
        &sa_faces,
        CornerChannelKind::Uv0,
        &UnwrapStrategy::AutoChart {
            max_charts: 32,
            max_distortion: 1.5,
            max_normal_deviation_deg: 45.0,
            respect_sharp: true,
            method: UnwrapMethod::Lscm,
            refine_slim: true,
            tolerance: 1e-9,
            max_iterations: None,
        },
        Some(&pack),
        &mut work,
    )
    .unwrap();
    assert_eq!(auto_rep.strategy, "auto-chart");
    assert!(auto_rep.islands > 1);
    assert_eq!(auto_rep.overlaps, 0);
    assert_eq!(sphere_auto.e_flags, orig_flags, "AutoChart must not leak temp seams");

    // AutoChart rejects strict face subset explicitly.
    let subset_err = unwrap_uv_pipeline(
        &mut sphere_auto,
        &sa_faces[..1],
        CornerChannelKind::Uv0,
        &UnwrapStrategy::AutoChart {
            max_charts: 8,
            max_distortion: 1.5,
            max_normal_deviation_deg: 45.0,
            respect_sharp: true,
            method: UnwrapMethod::Lscm,
            refine_slim: false,
            tolerance: 1e-9,
            max_iterations: None,
        },
        None,
        &mut work,
    )
    .unwrap_err();
    assert_eq!(subset_err.code, KernelErrorCode::Precondition);
}

#[test]
fn u03_slim_refine_gate_is_explicit_on_curved_cap() {
    // Open hemisphere cap: curved disk island where SLIM runs flip-free refinement.
    let mut cap = EditMesh::new();
    append_sphere(&mut cap, 1.0, 14, 10, [0.0, 0.0, 0.0], Attribution::default()).unwrap();
    let drop_faces: Vec<i32> = cap
        .faces()
        .into_iter()
        .filter(|&f| face_centroid(&cap, f)[1] < 0.0)
        .collect();
    for f in drop_faces {
        cap.remove_face(f);
    }
    let faces = cap.faces();
    let mut work = WorkBudget::new(10_000_000.0);
    let rep = unwrap_uv_pipeline(
        &mut cap,
        &faces,
        CornerChannelKind::Uv0,
        &UnwrapStrategy::Conformal {
            method: UnwrapMethod::Lscm,
            pins: PinMode::Boundary,
            seams: SeamSource::Marked,
            refine_slim: true,
            require_slim_accept: true,
            tolerance: 1e-9,
            max_iterations: None,
        },
        None,
        &mut work,
    )
    .unwrap();
    assert_eq!(rep.islands, 1);
    assert_eq!(rep.slim_accepted, 1);
    assert_eq!(rep.slim_rejected, 0);
    assert_eq!(rep.overlaps, 0);
}

#[test]
fn u07_lightmap_uv1_enforces_mip_padding_no_stacking_and_rejects_overlap() {
    assert_eq!(default_protect_mip(128), 0);
    assert_eq!(padding_texels(UvPaddingSpec::Mips(default_protect_mip(128) as u8)).unwrap(), 2);
    assert_eq!(default_protect_mip(256), 1);
    assert_eq!(padding_texels(UvPaddingSpec::Mips(default_protect_mip(256) as u8)).unwrap(), 4);
    assert_eq!(default_protect_mip(512), 2);
    assert_eq!(padding_texels(UvPaddingSpec::Mips(default_protect_mip(512) as u8)).unwrap(), 8);
    assert_eq!(default_protect_mip(1024), 3);
    assert_eq!(padding_texels(UvPaddingSpec::Mips(default_protect_mip(1024) as u8)).unwrap(), 16);
    assert!(padding_texels(UvPaddingSpec::Mips(11)).is_err());

    // Two identical boxes with seams: uv1 must NEVER stack congruent islands.
    let mut m = EditMesh::new();
    append_box(&mut m, [1.0, 1.0, 1.0], [1, 1, 1], [0.0, 0.0, 0.0], Attribution::default()).unwrap();
    append_box(&mut m, [1.0, 1.0, 1.0], [1, 1, 1], [3.0, 0.0, 0.0], Attribution::default()).unwrap();
    let mut work = WorkBudget::new(10_000_000.0);

    // Missing uv0 fails closed.
    assert_eq!(
        lightmap_uv_full(
            &mut m,
            &LightmapOptionsFull {
                resolution: 512,
                padding: None,
                method: PackMethod::Skyline,
                allow_rotate: true,
                snap: false,
            },
            &mut work,
        )
        .unwrap_err()
        .code,
        KernelErrorCode::Precondition
    );

    run_plan_seams_full(&mut m, &PlanSeamsParams::default()).unwrap();
    let lm = lightmap_uv_full(
        &mut m,
        &LightmapOptionsFull {
            resolution: 512,
            padding: None,
            method: PackMethod::Skyline,
            allow_rotate: true,
            snap: false,
        },
        &mut work,
    )
    .unwrap();
    assert_eq!(lm.padding_texels, 8);
    assert_eq!(lm.overlaps, 0);
    let faces = m.faces();
    assert!(uv_overlap_pairs(&m, &faces, CornerChannelKind::Uv1).is_empty());
    let bounds = uv_bounds(&m, &faces, CornerChannelKind::Uv1);
    let half_pad = 2.0 / 512.0 - 1e-6;
    assert!(bounds[0] >= half_pad && bounds[1] >= half_pad);
    assert!(bounds[2] <= 1.0 - half_pad && bounds[3] <= 1.0 - half_pad);

    // Direct straighten on uv1 also runs cleanly with zero FXEM round-trip.
    let straight = run_straighten_mesh_full(
        &mut m,
        None,
        CornerChannelKind::Uv1,
        20.0,
        1.15,
        false,
        &mut work,
    )
    .unwrap();
    assert_eq!(straight.islands.len(), lm.islands);

    // Self-overlapping planar projection on a closed box MUST fail closed in lightmap_uv_full.
    let mut bad = make_box([1.0, 1.0, 1.0], [1, 1, 1], [0.0, 0.0, 0.0]);
    let bfaces = bad.faces();
    project_uv(&mut bad, &bfaces, ProjectionMode::Planar, 2, 1.0, CornerChannelKind::Uv0).unwrap();
    let err = lightmap_uv_full(
        &mut bad,
        &LightmapOptionsFull {
            resolution: 256,
            padding: Some(UvPaddingSpec::Texels(4)),
            method: PackMethod::Skyline,
            allow_rotate: false,
            snap: false,
        },
        &mut work,
    )
    .unwrap_err();
    assert_eq!(err.code, KernelErrorCode::Precondition);
}

#[test]
fn u07_uv_from_patch_mesh_scales_conformally_and_validates_inputs() {
    let mut m = EditMesh::new();
    let p0 = append_plane(&mut m, 1.0, 1.0, 1, 1, [0.0, 0.0, 0.0], Attribution::default()).unwrap();
    let p1 = append_plane(&mut m, 4.0, 1.0, 1, 1, [5.0, 0.0, 0.0], Attribution::default()).unwrap();
    let all = m.faces();

    // Missing domain channel fails closed.
    assert_eq!(
        uv_from_patch_mesh(&mut m, &all, CornerChannelKind::Uv0, PatchUvMode::Intrinsic, [0, 0], None)
            .unwrap_err()
            .code,
        KernelErrorCode::Precondition
    );

    // Degenerate domain (constant t) must be skipped cleanly rather than writing NaN UVs.
    for (patch_id, face_list, width) in [(0.0f32, &p0, 1.0f64), (1.0f32, &p1, 4.0f64)] {
        let base_x = if patch_id == 0.0 { -0.5 } else { 3.0 };
        for &f in face_list {
            for h in m.face_halves(f) {
                let p = m.position(m.h_vert[h as usize]);
                let s = ((p[0] - base_x) / width) as f32;
                m.set_corner(CornerChannelKind::Domain, h, &[patch_id, s, 0.5]);
            }
        }
    }
    let skipped = uv_from_patch_mesh(
        &mut m,
        &all,
        CornerChannelKind::Uv0,
        PatchUvMode::Intrinsic,
        [0, 0],
        None,
    )
    .unwrap();
    assert_eq!(skipped.groups, 0);
    assert_eq!(skipped.skipped_groups, 2);

    // Populate Domain channel [patch_id, s, t] in [0, 1]^2 for both XY planes.
    for (patch_id, face_list, width) in [(0.0f32, &p0, 1.0f64), (1.0f32, &p1, 4.0f64)] {
        let base_x = if patch_id == 0.0 { -0.5 } else { 3.0 };
        for &f in face_list {
            for h in m.face_halves(f) {
                let p = m.position(m.h_vert[h as usize]);
                let s = ((p[0] - base_x) / width) as f32;
                let t = (p[1] + 0.5) as f32;
                m.set_corner(CornerChannelKind::Domain, h, &[patch_id, s, t]);
            }
        }
    }

    let intr = uv_from_patch_mesh(
        &mut m,
        &all,
        CornerChannelKind::Uv0,
        PatchUvMode::Intrinsic,
        [2, -1],
        None,
    )
    .unwrap();
    assert_eq!(intr.groups, 2);
    assert_eq!(intr.patched_faces, 2);
    assert_eq!(intr.skipped_groups, 0);
    let b0 = uv_bounds(&m, &p0, CornerChannelKind::Uv0);
    assert!((b0[0] - 2.0).abs() < 1e-6 && (b0[1] - (-1.0)).abs() < 1e-6);

    let conf = uv_from_patch_mesh(
        &mut m,
        &all,
        CornerChannelKind::Uv1,
        PatchUvMode::ConformalScaled,
        [0, 0],
        None,
    )
    .unwrap();
    assert_eq!(conf.groups, 2);
    assert!((conf.period - 4.0).abs() < 1e-5);
    assert!((conf.density_spread - 1.0).abs() < 1e-4);

    assert!(uv_from_patch_mesh(&mut m, &all, CornerChannelKind::Uv0, PatchUvMode::Intrinsic, [1025, 0], None).is_err());
    assert!(uv_from_patch_mesh(&mut m, &all, CornerChannelKind::Uv0, PatchUvMode::Intrinsic, [0, 0], Some(1.0)).is_err());
    assert!(uv_from_patch_mesh(&mut m, &all, CornerChannelKind::Uv0, PatchUvMode::ConformalScaled, [0, 0], Some(0.0)).is_err());
    assert!(uv_from_patch_mesh(&mut m, &all, CornerChannelKind::Color, PatchUvMode::Intrinsic, [0, 0], None).is_err());
}

#[test]
fn mirror_islands_preserve_opposite_chirality_when_stacked() {
    let mut m = make_box([1.0, 1.0, 1.0], [1, 1, 1], [0.5, 0.0, 0.0]);
    let on_plane: Vec<i32> = m
        .faces()
        .into_iter()
        .filter(|&f| face_centroid(&m, f)[0].abs() < 1e-6)
        .collect();
    for f in on_plane {
        m.remove_face(f);
    }
    mirror(&mut m, 0, 1e-5).unwrap();
    let plan = run_plan_seams_full(
        &mut m,
        &PlanSeamsParams {
            mirror: PlanMirrorMode::Mirrored,
            ..PlanSeamsParams::default()
        },
    )
    .unwrap();
    assert_eq!(plan.mirror.unwrap().unpaired.len(), 0);

    let mut work = WorkBudget::new(10_000_000.0);
    let mut pack_params = default_pack_params(256, 4, PackStack::Mirrored);
    pack_params.mirror_tolerance = Some(1e-5);
    let packed = run_pack_mesh_full(&mut m, None, CornerChannelKind::Uv0, &pack_params, &mut work)
        .unwrap();
    assert!(packed.placements.iter().any(|p| p.mirrored));

    let mut orig_positive = 0usize;
    let mut copy_negative = 0usize;
    for f in m.faces() {
        let area = signed_uv_area_of_face(&m, f, CornerChannelKind::Uv0);
        if (m.f_flags[f as usize] & FACE_MIRRORED) != 0 {
            if area < 0.0 {
                copy_negative += 1;
            }
        } else if area > 0.0 {
            orig_positive += 1;
        }
    }
    assert!(orig_positive > 0 && copy_negative == orig_positive);
}

#[test]
fn hole_island_and_back_to_back_thin_sheets_unwrap_without_overlap() {
    // Annular quad ring (outer square loop + inner hole square loop).
    let mut ring = EditMesh::new();
    let outer = [[-2.0, -2.0], [2.0, -2.0], [2.0, 2.0], [-2.0, 2.0]];
    let inner = [[-1.0, -1.0], [1.0, -1.0], [1.0, 1.0], [-1.0, 1.0]];
    let ov: Vec<i32> = outer
        .iter()
        .map(|&[x, z]| ring.add_vertex(x, 0.0, z).unwrap())
        .collect();
    let iv: Vec<i32> = inner
        .iter()
        .map(|&[x, z]| ring.add_vertex(x, 0.0, z).unwrap())
        .collect();
    for i in 0..4 {
        let j = (i + 1) % 4;
        ring.add_face(&[ov[i], ov[j], iv[j], iv[i]], 0).unwrap();
    }
    let rfaces = ring.faces();
    let mut work = WorkBudget::new(10_000_000.0);
    let rrep = unwrap_uv_pipeline(
        &mut ring,
        &rfaces,
        CornerChannelKind::Uv0,
        &UnwrapStrategy::Conformal {
            method: UnwrapMethod::Lscm,
            pins: PinMode::Boundary,
            seams: SeamSource::Marked,
            refine_slim: false,
            require_slim_accept: false,
            tolerance: 1e-9,
            max_iterations: None,
        },
        None,
        &mut work,
    )
    .unwrap();
    assert_eq!(rrep.islands, 1);
    assert_eq!(rrep.overlaps, 0);
    for &f in &rfaces {
        assert!(signed_uv_area_of_face(&ring, f, CornerChannelKind::Uv0) > 0.0);
    }

    // Back-to-back thin sheet: two opposite-facing coplanar quads separated by 1e-4 m.
    let mut sheet = EditMesh::new();
    let f0 = [
        sheet.add_vertex(0.0, 0.0, 0.0).unwrap(),
        sheet.add_vertex(1.0, 0.0, 0.0).unwrap(),
        sheet.add_vertex(1.0, 1.0, 0.0).unwrap(),
        sheet.add_vertex(0.0, 1.0, 0.0).unwrap(),
    ];
    let b0 = [
        sheet.add_vertex(0.0, 0.0, -1e-4).unwrap(),
        sheet.add_vertex(0.0, 1.0, -1e-4).unwrap(),
        sheet.add_vertex(1.0, 1.0, -1e-4).unwrap(),
        sheet.add_vertex(1.0, 0.0, -1e-4).unwrap(),
    ];
    sheet.add_face(&f0, 0).unwrap();
    sheet.add_face(&b0, 0).unwrap();
    let sfaces = sheet.faces();
    let srep = unwrap_uv_pipeline(
        &mut sheet,
        &sfaces,
        CornerChannelKind::Uv0,
        &UnwrapStrategy::PlanarFast {
            max_normal_deviation_deg: 45.0,
            respect_sharp: true,
            allow_rotate: true,
        },
        Some(&default_pack_params(256, 4, PackStack::None)),
        &mut work,
    )
    .unwrap();
    assert_eq!(srep.islands, 2);
    assert_eq!(srep.overlaps, 0);
    let lm = lightmap_uv_full(
        &mut sheet,
        &LightmapOptionsFull {
            resolution: 256,
            padding: None,
            method: PackMethod::Skyline,
            allow_rotate: true,
            snap: false,
        },
        &mut work,
    )
    .unwrap();
    assert_eq!(lm.islands, 2);
    assert_eq!(lm.overlaps, 0);
}
