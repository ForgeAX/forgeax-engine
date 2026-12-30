//! PR 4b robustness & contract tests:
//! 1. Single-material slot authority & contiguous slot compaction across flat/smooth/weighted exports.
//! 2. Curved dome loft shelling (open='bottom' and open='front').
//! 3. 3D curved closed-path & open-path sweep with miter, scale, and twistDeg.
//! 4. Inset (thickness, depth < 0) on flat and curved faces.
//! 5. Thin curved loft visor-hood cut/boss booleans.

use forgeax_modeling_kernel::geometry::OutputMode;
use forgeax_modeling_kernel::mesh::EditMesh;
use forgeax_modeling_kernel::ops::assembly::append_mesh;
use forgeax_modeling_kernel::ops::boolean_full::{
    boolean_op_full, BooleanFullOptions, BooleanOnPartial,
};
use forgeax_modeling_kernel::ops::boolean_job::BooleanJobOp;
use forgeax_modeling_kernel::ops::primitives::{append_box, set_material_faces, Attribution};
use forgeax_modeling_kernel::ops::region::{extrude, inset, RegionMode};
use forgeax_modeling_kernel::ops::shapes::append_loft;
use forgeax_modeling_kernel::ops::shell_full::{shell_full, ShellDirection, ShellFullOptions};
use forgeax_modeling_kernel::ops::solid_dir::{
    resolve_dir_faces, DIR_ALL, DIR_BOTTOM, DIR_FRONT,
};
use forgeax_modeling_kernel::ops::sweep::sweep_polyline_ext;
use forgeax_modeling_kernel::query::export_mesh::{
    export_mesh_to_built, ExportMeshOptions, MissingUvPolicy, NormalMode, NormalShading,
};
use forgeax_modeling_kernel::query::solid_queries::inspect_solid;
use std::collections::BTreeMap;

fn export_built_for_mode(
    mesh: &EditMesh,
    output_mode: OutputMode,
    normal_mode: u8,
    sharp_angle_deg: f64,
) -> forgeax_modeling_kernel::geometry::BuiltMesh {
    let shading = match normal_mode {
        0 => NormalShading::Flat,
        1 => NormalShading::Smooth,
        _ => NormalShading::Weighted {
            bevel_borrow: None,
            face_weight: BTreeMap::new(),
        },
    };
    let opts = ExportMeshOptions {
        normals: NormalMode {
            shading,
            split: None,
            sharp_angle_deg: if normal_mode == 2 {
                Some(sharp_angle_deg)
            } else {
                None
            },
        },
        ..Default::default()
    };
    export_mesh_to_built(mesh, &opts, output_mode, MissingUvPolicy::AutoUnwrap).unwrap()
}

fn build_helmet_ring(
    y: f64,
    half_width: f64,
    front_z: f64,
    back_z: f64,
    power: f64,
    front_taper: f64,
    back_flare: f64,
    segments: usize,
) -> Vec<[f64; 3]> {
    (0..segments)
        .map(|i| {
            let a = (i as f64) / (segments as f64) * std::f64::consts::TAU;
            let sa = a.sin();
            let ca = a.cos();
            let sx = if sa < 0.0 { -1.0 } else { 1.0 };
            let sz = if ca < 0.0 { -1.0 } else { 1.0 };
            let ux = sx * sa.abs().powf(2.0 / power);
            let uz = sz * ca.abs().powf(2.0 / power);
            let mut x = ux * half_width;
            let z = if uz >= 0.0 {
                x *= 1.0 - front_taper * uz.powf(1.35);
                uz * front_z
            } else {
                x *= 1.0 + back_flare * (-uz).powf(1.2);
                uz * back_z
            };
            [x, y, z]
        })
        .collect()
}

fn build_helmet_dome() -> EditMesh {
    let rings = vec![
        build_helmet_ring(0.146, 0.102, 0.098, 0.122, 2.50, 0.16, 0.06, 24),
        build_helmet_ring(0.180, 0.118, 0.118, 0.146, 2.65, 0.12, 0.08, 24),
        build_helmet_ring(0.225, 0.125, 0.130, 0.160, 2.75, 0.10, 0.09, 24),
        build_helmet_ring(0.270, 0.127, 0.134, 0.164, 2.80, 0.09, 0.09, 24),
        build_helmet_ring(0.315, 0.124, 0.130, 0.158, 2.75, 0.11, 0.07, 24),
        build_helmet_ring(0.358, 0.114, 0.118, 0.146, 2.65, 0.15, 0.04, 24),
        build_helmet_ring(0.398, 0.094, 0.098, 0.124, 2.55, 0.18, 0.02, 24),
        build_helmet_ring(0.428, 0.066, 0.070, 0.088, 2.40, 0.18, 0.0, 24),
        build_helmet_ring(0.444, 0.036, 0.040, 0.048, 2.25, 0.14, 0.0, 24),
    ];
    let mut dome = EditMesh::new();
    append_loft(&mut dome, &rings, true, Attribution::default()).unwrap();
    dome
}

fn build_curved_visor_solid(
    yaw_half: f64,
    yaw_segs: usize,
    y_bot_c: f64,
    y_bot_o: f64,
    y_top_c: f64,
    y_top_o: f64,
    outer_rx: f64,
    outer_rz: f64,
    inner_rx: f64,
    inner_rz: f64,
    center_z: f64,
    rows: usize,
) -> EditMesh {
    let pt = |yaw: f64, y: f64, rx: f64, rz: f64| [yaw.sin() * rx, y, center_z + yaw.cos() * rz];
    let mut profiles = Vec::with_capacity(rows + 1);
    for r in 0..=rows {
        let v = (r as f64) / (rows as f64);
        let bulge = (v * std::f64::consts::PI).sin() * 0.008;
        let mut ring = Vec::with_capacity((yaw_segs + 1) * 2);
        for i in 0..=yaw_segs {
            let s = (i as f64) / (yaw_segs as f64) * 2.0 - 1.0;
            let a = s.abs();
            let yaw = s * yaw_half;
            let yb = y_bot_c + (y_bot_o - y_bot_c) * a.powf(1.35);
            let yt = y_top_c + (y_top_o - y_top_c) * a.powf(1.15);
            ring.push(pt(yaw, yb + (yt - yb) * v, outer_rx + bulge, outer_rz + bulge));
        }
        for i in (0..=yaw_segs).rev() {
            let s = (i as f64) / (yaw_segs as f64) * 2.0 - 1.0;
            let a = s.abs();
            let yaw = s * yaw_half;
            let yb = y_bot_c + (y_bot_o - y_bot_c) * a.powf(1.35);
            let yt = y_top_c + (y_top_o - y_top_c) * a.powf(1.15);
            ring.push(pt(
                yaw,
                yb + (yt - yb) * v,
                inner_rx + bulge * 0.5,
                inner_rz + bulge * 0.5,
            ));
        }
        profiles.push(ring);
    }
    let mut m = EditMesh::new();
    append_loft(&mut m, &profiles, true, Attribution::default()).unwrap();
    m
}

#[test]
fn single_and_mixed_material_slots_compact_contiguously() {
    for normal_mode in [0u8, 1, 2] {
        // Never-assigned mesh keeps ['Default'] at slot 0.
        let mut plain = EditMesh::new();
        append_box(&mut plain, [1.0, 1.0, 1.0], [1, 1, 1], [0.0; 3], Attribution::default()).unwrap();
        let pb = export_built_for_mode(&plain, OutputMode::Interleaved, normal_mode, 35.0);
        assert_eq!(pb.material_slots, vec!["Default"]);
        assert_eq!(pb.submeshes.len(), 1);
        assert_eq!(pb.submeshes[0].material_slot, 0);

        // Single non-Default material 'visor' emits ['visor'] at slot 0 (no dangling 'Default').
        let mut visor = EditMesh::new();
        append_box(&mut visor, [1.0, 1.0, 1.0], [1, 1, 1], [0.0; 3], Attribution::default()).unwrap();
        let all = resolve_dir_faces(&visor, DIR_ALL, 35.0).unwrap();
        set_material_faces(&mut visor, &all, "visor").unwrap();
        let vb = export_built_for_mode(&visor, OutputMode::Interleaved, normal_mode, 35.0);
        assert_eq!(vb.material_slots, vec!["visor"]);
        assert_eq!(vb.submeshes.len(), 1);
        assert_eq!(vb.submeshes[0].material_slot, 0);

        // Mixed Default + 'visor' stays contiguous [0, 1].
        let mut mixed = EditMesh::new();
        append_box(&mut mixed, [1.0, 1.0, 1.0], [1, 1, 1], [0.0; 3], Attribution::default()).unwrap();
        let front = resolve_dir_faces(&mixed, DIR_FRONT, 35.0).unwrap();
        set_material_faces(&mut mixed, &front, "visor").unwrap();
        let mb = export_built_for_mode(&mixed, OutputMode::Interleaved, normal_mode, 35.0);
        assert_eq!(mb.material_slots, vec!["Default", "visor"]);
        assert_eq!(mb.submeshes.len(), 2);
        assert_eq!(mb.submeshes[0].material_slot, 0);
        assert_eq!(mb.submeshes[1].material_slot, 1);

        // Merged two non-Default solids drop unused 'Default' and stay contiguous [0, 1].
        let mut armor = EditMesh::new();
        append_box(&mut armor, [0.5, 0.5, 0.5], [1, 1, 1], [2.0, 0.0, 0.0], Attribution::default()).unwrap();
        let af = armor.faces();
        set_material_faces(&mut armor, &af, "armor").unwrap();
        let mut merged = EditMesh::new();
        append_mesh(&mut merged, &armor, [0.0; 3], Attribution::default()).unwrap();
        append_mesh(&mut merged, &visor, [0.0; 3], Attribution::default()).unwrap();
        let gb = export_built_for_mode(&merged, OutputMode::Interleaved, normal_mode, 35.0);
        assert_eq!(gb.material_slots, vec!["armor", "visor"]);
        assert_eq!(gb.submeshes.len(), 2);
        assert_eq!(gb.submeshes[0].material_slot, 0);
        assert_eq!(gb.submeshes[1].material_slot, 1);
    }
}

#[test]
fn curved_dome_shell_bottom_and_front_openings_stay_watertight() {
    for (dir_mask, angle_deg) in [(DIR_BOTTOM, 35.0), (DIR_FRONT, 45.0)] {
        let mut dome = build_helmet_dome();
        let before = inspect_solid(&dome).unwrap();
        assert!(before.watertight && before.manifold && before.volume > 0.0);
        let all_f = dome.faces();
        let open_f = resolve_dir_faces(&dome, dir_mask, angle_deg).unwrap();
        shell_full(
            &mut dome,
            &all_f,
            &open_f,
            &ShellFullOptions {
                thickness: 0.012,
                direction: ShellDirection::In,
                clamp: true,
                taper: None,
                folds: Vec::new(),
                label: 0,
                tolerance: 1e-5,
            },
        )
        .unwrap();
        let after = inspect_solid(&dome).unwrap();
        assert!(after.watertight && after.manifold, "dir_mask={dir_mask}: not watertight/manifold");
        assert!(after.volume > 0.0 && after.volume < before.volume);
        assert_eq!(after.degenerate_count, 0);
    }
}

#[test]
fn curved_3d_sweep_closed_and_open_with_scale_and_twist_are_watertight() {
    let profile = [
        [-0.008, -0.005],
        [0.005, -0.006],
        [0.008, 0.0],
        [0.005, 0.006],
        [-0.008, 0.005],
    ];

    // Closed 3D non-planar visor bezel rail loop (holonomy-compensated, welded seam, zero open edges).
    let mut bezel_path = Vec::new();
    let n = 24usize;
    for i in 0..n {
        let a = (i as f64) * std::f64::consts::TAU / (n as f64);
        let yaw = a.cos() * 0.85;
        let y = 0.29 + a.sin() * 0.045 + (2.0 * a).cos() * 0.006;
        bezel_path.push([yaw.sin() * 0.132, y, -0.006 + yaw.cos() * 0.138]);
    }
    let mut closed_sweep = EditMesh::new();
    sweep_polyline_ext(
        &mut closed_sweep,
        &profile,
        &bezel_path,
        true,
        false,
        42.0,
        [0.0, 1.0, 0.0],
        1.0,
        1.0,
        0.0,
        Attribution::default(),
    )
    .unwrap();
    let ci = inspect_solid(&closed_sweep).unwrap();
    assert!(ci.watertight && ci.manifold, "closed 3D sweep must be watertight/manifold: {ci:?}");
    assert!(ci.volume > 0.0);
    assert_eq!(ci.degenerate_count, 0);

    // Closed sweep with mismatched scale or fractional twist is rejected explicitly.
    let mut bad = EditMesh::new();
    assert!(sweep_polyline_ext(
        &mut bad,
        &profile,
        &bezel_path,
        true,
        false,
        42.0,
        [0.0, 1.0, 0.0],
        1.0,
        0.5,
        0.0,
        Attribution::default(),
    )
    .is_err());
    assert!(sweep_polyline_ext(
        &mut bad,
        &profile,
        &bezel_path,
        true,
        false,
        42.0,
        [0.0, 1.0, 0.0],
        1.0,
        1.0,
        90.0,
        Attribution::default(),
    )
    .is_err());

    // Open curved 3D path with miter bend, linear taper scale [1.2 -> 0.45], and 120° axial twist.
    let open_path = [
        [0.0, 0.0, 0.0],
        [0.0, 0.12, 0.02],
        [0.06, 0.22, 0.08],
        [0.14, 0.26, 0.04],
        [0.20, 0.24, -0.05],
    ];
    let mut open_sweep = EditMesh::new();
    sweep_polyline_ext(
        &mut open_sweep,
        &profile,
        &open_path,
        false,
        true,
        42.0,
        [0.0, 0.0, 1.0],
        1.2,
        0.45,
        120.0,
        Attribution::default(),
    )
    .unwrap();
    let oi = inspect_solid(&open_sweep).unwrap();
    assert!(oi.watertight && oi.manifold, "open tapered+twisted sweep must be watertight: {oi:?}");
    assert!(oi.volume > 0.0);
    assert_eq!(oi.degenerate_count, 0);
}

#[test]
fn inset_recess_on_flat_and_curved_faces_stays_watertight() {
    // Flat box front inset recess.
    let mut box_m = EditMesh::new();
    append_box(&mut box_m, [0.4, 0.3, 0.2], [1, 1, 1], [0.0; 3], Attribution::default()).unwrap();
    let b0 = inspect_solid(&box_m).unwrap().volume;
    let front = resolve_dir_faces(&box_m, DIR_FRONT, 35.0).unwrap();
    let lbl = box_m.name_index_label("__solid_inset");
    inset(&mut box_m, &front, 0.03, RegionMode::Merged, lbl).unwrap();
    let inner_role = box_m.name_index_role("inner");
    let inner: Vec<i32> = box_m
        .faces()
        .into_iter()
        .filter(|&f| box_m.f_label[f as usize] == lbl && box_m.f_role[f as usize] == inner_role)
        .collect();
    extrude(&mut box_m, &inner, -0.04, RegionMode::Merged, lbl).unwrap();
    let b1 = inspect_solid(&box_m).unwrap();
    assert!(b1.watertight && b1.manifold && b1.volume < b0);

    // Curved dome front inset recess.
    let mut dome = build_helmet_dome();
    let d0 = inspect_solid(&dome).unwrap().volume;
    let front_d = resolve_dir_faces(&dome, DIR_FRONT, 30.0).unwrap();
    let lbl_d = dome.name_index_label("__solid_inset");
    inset(&mut dome, &front_d, 0.006, RegionMode::Merged, lbl_d).unwrap();
    let inner_role_d = dome.name_index_role("inner");
    let inner_d: Vec<i32> = dome
        .faces()
        .into_iter()
        .filter(|&f| dome.f_label[f as usize] == lbl_d && dome.f_role[f as usize] == inner_role_d)
        .collect();
    extrude(&mut dome, &inner_d, -0.008, RegionMode::Merged, lbl_d).unwrap();
    let d1 = inspect_solid(&dome).unwrap();
    assert!(d1.watertight && d1.manifold, "curved inset recess failed: {d1:?}");
    assert!(d1.volume > 0.0 && d1.volume < d0);
}

#[test]
fn thin_curved_visor_hood_boolean_union_and_cut_hold() {
    let mut dome = build_helmet_dome();
    let af = dome.faces();
    let open_f = resolve_dir_faces(&dome, DIR_BOTTOM, 30.0).unwrap();
    shell_full(
        &mut dome,
        &af,
        &open_f,
        &ShellFullOptions {
            thickness: 0.012,
            direction: ShellDirection::In,
            clamp: true,
            taper: None,
            folds: Vec::new(),
            label: 0,
            tolerance: 1e-5,
        },
    )
    .unwrap();
    let hood_boss = build_curved_visor_solid(
        0.92, 14, 0.304, 0.334, 0.338, 0.360, 0.142, 0.150, 0.112, 0.118, -0.006, 2,
    );
    let vol_shelled = inspect_solid(&dome).unwrap().volume;
    let union_rep = boolean_op_full(
        &mut dome,
        Some(&hood_boss),
        BooleanJobOp::Union,
        &BooleanFullOptions {
            tolerance: 1e-5,
            on_partial: BooleanOnPartial::Error,
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(union_rep.status, "ok");
    let vol_unioned = inspect_solid(&dome).unwrap();
    assert!(vol_unioned.watertight && vol_unioned.manifold && vol_unioned.volume > vol_shelled);

    // Now cut a thin visor aperture straight through the shelled dome + hood assembly.
    let visor_cut = build_curved_visor_solid(
        0.86, 14, 0.244, 0.272, 0.306, 0.334, 0.162, 0.170, 0.092, 0.098, -0.006, 3,
    );
    let cut_rep = boolean_op_full(
        &mut dome,
        Some(&visor_cut),
        BooleanJobOp::Difference,
        &BooleanFullOptions {
            tolerance: 1e-5,
            on_partial: BooleanOnPartial::Error,
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(cut_rep.status, "ok");
    let vol_cut = inspect_solid(&dome).unwrap();
    assert!(vol_cut.watertight && vol_cut.manifold && vol_cut.volume < vol_unioned.volume);
}
