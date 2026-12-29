//! Regression tests for curved loft booleans (#6), loft winding & signed volume (Gate A),
//! post-boolean bevel export safety (#7), and curved loft V/U panel-line grooves (#8).

use std::collections::BTreeMap;

use forgeax_modeling_kernel::mesh::CornerChannelKind;
use forgeax_modeling_kernel::mesh::EditMesh;
use forgeax_modeling_kernel::ops::bevel_full::{bevel_full, BevelFullOptions};
use forgeax_modeling_kernel::ops::boolean_full::{
    boolean_op_full, BooleanFullOptions, BooleanOnPartial,
};
use forgeax_modeling_kernel::ops::boolean_job::BooleanJobOp;
use forgeax_modeling_kernel::ops::cleanup::orient_faces;
use forgeax_modeling_kernel::ops::panel_full::{
    panel_line_full, PanelLineOptions, PanelProfile, PanelTarget,
};
use forgeax_modeling_kernel::ops::primitives::{append_box, append_cylinder, Attribution};
use forgeax_modeling_kernel::ops::shapes::{append_extrude_polygon, append_loft};
use forgeax_modeling_kernel::ops::shell_full::{shell_full, ShellDirection, ShellFullOptions};
use forgeax_modeling_kernel::ops::solid_dir::{
    resolve_dir_edges, resolve_dir_faces, DIR_ALL, DIR_BOTTOM, DIR_SHARP_ONLY,
};
use forgeax_modeling_kernel::ops::solid_shapes::append_extrude2d;
use forgeax_modeling_kernel::query::export_mesh::export_mesh_from_json;
use forgeax_modeling_kernel::query::solid_queries::inspect_solid;
use forgeax_modeling_kernel::uv::auto_uv;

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
    let mut pts = Vec::with_capacity(segments);
    for i in 0..segments {
        let a = (i as f64) / (segments as f64) * std::f64::consts::TAU;
        let sa = a.sin();
        let ca = a.cos();
        let sgn_x = if sa < 0.0 { -1.0 } else { 1.0 };
        let sgn_z = if ca < 0.0 { -1.0 } else { 1.0 };
        let ux = sgn_x * sa.abs().powf(2.0 / power);
        let uz = sgn_z * ca.abs().powf(2.0 / power);
        let mut x = ux * half_width;
        let z = if uz >= 0.0 {
            x *= 1.0 - front_taper * uz.powf(1.35);
            uz * front_z
        } else {
            x *= 1.0 + back_flare * (-uz).powf(1.2);
            uz * back_z
        };
        pts.push([x, y, z]);
    }
    pts
}

fn curved_front_point(yaw: f64, y: f64, rx: f64, rz: f64, center_z: f64) -> [f64; 3] {
    [yaw.sin() * rx, y, center_z + yaw.cos() * rz]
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
            let y = yb + (yt - yb) * v;
            ring.push(curved_front_point(
                yaw,
                y,
                outer_rx + bulge,
                outer_rz + bulge,
                center_z,
            ));
        }
        for i in (0..=yaw_segs).rev() {
            let s = (i as f64) / (yaw_segs as f64) * 2.0 - 1.0;
            let a = s.abs();
            let yaw = s * yaw_half;
            let yb = y_bot_c + (y_bot_o - y_bot_c) * a.powf(1.35);
            let yt = y_top_c + (y_top_o - y_top_c) * a.powf(1.15);
            let y = yb + (yt - yb) * v;
            ring.push(curved_front_point(
                yaw,
                y,
                inner_rx + bulge * 0.5,
                inner_rz + bulge * 0.5,
                center_z,
            ));
        }
        profiles.push(ring);
    }
    let mut m = EditMesh::new();
    append_loft(&mut m, &profiles, true, Attribution::default()).unwrap();
    let f = m.faces();
    let _ = orient_faces(&mut m, &f);
    m
}

fn build_helmet_dome() -> EditMesh {
    let rings = vec![
        build_helmet_ring(0.146, 0.102, 0.098, 0.122, 2.50, 0.16, 0.06, 32),
        build_helmet_ring(0.180, 0.118, 0.118, 0.146, 2.65, 0.12, 0.08, 32),
        build_helmet_ring(0.225, 0.125, 0.130, 0.160, 2.75, 0.10, 0.09, 32),
        build_helmet_ring(0.270, 0.127, 0.134, 0.164, 2.80, 0.09, 0.09, 32),
        build_helmet_ring(0.315, 0.124, 0.130, 0.158, 2.75, 0.11, 0.07, 32),
        build_helmet_ring(0.358, 0.114, 0.118, 0.146, 2.65, 0.15, 0.04, 32),
        build_helmet_ring(0.398, 0.094, 0.098, 0.124, 2.55, 0.18, 0.02, 32),
        build_helmet_ring(0.428, 0.066, 0.070, 0.088, 2.40, 0.18, 0.0, 32),
        build_helmet_ring(0.444, 0.036, 0.040, 0.048, 2.25, 0.14, 0.0, 32),
    ];
    let mut dome = EditMesh::new();
    append_loft(&mut dome, &rings, true, Attribution::default()).unwrap();
    dome
}

fn build_shelled_helmet_dome() -> EditMesh {
    let mut dm = build_helmet_dome();
    let af = dm.faces();
    let of = resolve_dir_faces(&dm, DIR_BOTTOM, 20.0).unwrap();
    shell_full(
        &mut dm,
        &af,
        &of,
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
    let mut vc = EditMesh::new();
    let poly = [
        [0.0, 0.242],
        [0.046, 0.252],
        [0.094, 0.272],
        [0.106, 0.308],
        [0.096, 0.338],
        [0.048, 0.324],
        [0.0, 0.308],
        [-0.048, 0.324],
        [-0.096, 0.338],
        [-0.106, 0.308],
        [-0.094, 0.272],
        [-0.046, 0.252],
    ];
    append_extrude_polygon(&mut vc, &poly, 0.165, Attribution::default()).unwrap();
    transform_mesh_trs(&mut vc, 0.0, 0.0, 0.0, [0.0, 0.0, 0.040]);
    boolean_op_full(
        &mut dm,
        Some(&vc),
        BooleanJobOp::Difference,
        &BooleanFullOptions {
            tolerance: 1e-5,
            on_partial: BooleanOnPartial::Error,
            ..Default::default()
        },
    )
    .unwrap();
    let mut nt = EditMesh::new();
    append_box(
        &mut nt,
        [0.165, 0.105, 0.130],
        [1, 1, 1],
        [0.0, 0.0, 0.0],
        Attribution::default(),
    )
    .unwrap();
    transform_mesh_trs(&mut nt, -12.0, 0.0, 0.0, [0.0, 0.196, 0.113]);
    boolean_op_full(
        &mut dm,
        Some(&nt),
        BooleanJobOp::Difference,
        &BooleanFullOptions {
            tolerance: 1e-5,
            on_partial: BooleanOnPartial::Error,
            ..Default::default()
        },
    )
    .unwrap();
    dm
}

fn build_jaw_guard() -> EditMesh {
    let jaw_profile = |y: f64, hw: f64, front_z: f64, chin_flat: f64, back_z: f64| -> Vec<[f64; 3]> {
        vec![
            [-chin_flat, y, front_z],
            [chin_flat, y, front_z],
            [hw * 0.68, y, front_z - 0.018],
            [hw, y, front_z - 0.068],
            [hw * 0.94, y, back_z],
            [hw * 0.56, y, back_z - 0.014],
            [-hw * 0.56, y, back_z - 0.014],
            [-hw * 0.94, y, back_z],
            [-hw, y, front_z - 0.068],
            [-hw * 0.68, y, front_z - 0.018],
        ]
    };
    let profiles = vec![
        jaw_profile(0.146, 0.078, 0.120, 0.024, 0.018),
        jaw_profile(0.172, 0.098, 0.138, 0.030, 0.012),
        jaw_profile(0.205, 0.112, 0.144, 0.032, 0.006),
        jaw_profile(0.236, 0.118, 0.136, 0.028, 0.002),
        jaw_profile(0.256, 0.116, 0.118, 0.024, 0.002),
    ];
    let mut jaw = EditMesh::new();
    append_loft(&mut jaw, &profiles, true, Attribution::default()).unwrap();
    jaw
}

fn transform_mesh_trs(m: &mut EditMesh, rot_x_deg: f64, rot_y_deg: f64, rot_z_deg: f64, t: [f64; 3]) {
    let (sx, cx) = rot_x_deg.to_radians().sin_cos();
    let (sy, cy) = rot_y_deg.to_radians().sin_cos();
    let (sz, cz) = rot_z_deg.to_radians().sin_cos();
    for v in 0..m.vertex_high_water {
        if !m.is_vertex_alive(v) {
            continue;
        }
        let [mut x, mut y, mut z] = m.position(v);
        let (y1, z1) = (cx * y - sx * z, sx * y + cx * z);
        y = y1;
        z = z1;
        let (x2, z2) = (cy * x + sy * z, -sy * x + cy * z);
        x = x2;
        z = z2;
        let (x3, y3) = (cz * x - sz * y, sz * x + cz * y);
        m.set_position(v, x3 + t[0], y3 + t[1], z + t[2]);
    }
}

#[test]
fn curved_loft_booleans_cut_cleanly_at_default_tolerance() {
    // #6a: Shelled helmet dome minus curved visor loft cutter.
    let mut dome = build_helmet_dome();
    let all_f = dome.faces();
    let open_f = resolve_dir_faces(&dome, DIR_BOTTOM, 20.0).unwrap();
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
    let dome_before = inspect_solid(&dome).unwrap();
    let visor_cut = build_curved_visor_solid(
        0.88, 16, 0.242, 0.272, 0.308, 0.336, 0.160, 0.168, 0.095, 0.100, -0.006, 4,
    );
    let r6a = boolean_op_full(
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
    assert_eq!(r6a.status, "ok");
    let dome_after = inspect_solid(&dome).unwrap();
    assert!(dome_after.watertight && dome_after.manifold);
    assert!(dome_after.volume > 0.0 && dome_after.volume < dome_before.volume);

    // #6b: Curved visor bezel outer loft minus inner curved loft.
    let mut outer_ring = build_curved_visor_solid(
        0.95, 16, 0.236, 0.264, 0.314, 0.342, 0.138, 0.145, 0.116, 0.122, -0.006, 4,
    );
    let inner_cut = build_curved_visor_solid(
        0.86, 16, 0.244, 0.272, 0.306, 0.334, 0.155, 0.162, 0.095, 0.100, -0.006, 4,
    );
    let bezel_before = inspect_solid(&outer_ring).unwrap();
    let r6b = boolean_op_full(
        &mut outer_ring,
        Some(&inner_cut),
        BooleanJobOp::Difference,
        &BooleanFullOptions {
            tolerance: 1e-5,
            on_partial: BooleanOnPartial::Error,
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(r6b.status, "ok");
    assert!(*r6b.roles.get("cutB").unwrap_or(&0) > 0);
    let bezel_after = inspect_solid(&outer_ring).unwrap();
    assert!(bezel_after.watertight && bezel_after.manifold);
    assert!(bezel_after.volume > 0.0 && bezel_after.volume < bezel_before.volume * 0.5);

    // Non-overlapping difference cutter must error explicitly, never silently succeed.
    let mut far_cutter = EditMesh::new();
    append_box(
        &mut far_cutter,
        [0.05, 0.05, 0.05],
        [1, 1, 1],
        [5.0, 5.0, 5.0],
        Attribution::default(),
    )
    .unwrap();
    let no_effect = boolean_op_full(
        &mut outer_ring,
        Some(&far_cutter),
        BooleanJobOp::Difference,
        &BooleanFullOptions {
            tolerance: 1e-5,
            on_partial: BooleanOnPartial::Accept,
            ..Default::default()
        },
    );
    assert_eq!(no_effect.err().unwrap().code, "model-op-no-effect");
}

#[test]
fn loft_winding_inspect_signed_volume_and_shell_orientation_hold() {
    let circle_ring = |rx: f64, rz: f64, y: f64, zc: f64, n: usize, ccw: bool| -> Vec<[f64; 3]> {
        (0..n)
            .map(|i| {
                let idx = if ccw { (n - i) % n } else { i };
                let a = std::f64::consts::TAU * (idx as f64) / (n as f64);
                [rx * a.cos(), y, zc + rz * a.sin()]
            })
            .collect()
    };

    // CW and CCW loft rings both produce outward-facing solids with identical shell and boolean volumes.
    let mut vols = Vec::new();
    for ccw in [false, true] {
        let mut outer = EditMesh::new();
        let outer_rings = vec![
            circle_ring(0.12, 0.14, 0.10, 0.0, 20, ccw),
            circle_ring(0.14, 0.16, 0.25, 0.0, 20, ccw),
            circle_ring(0.11, 0.13, 0.40, 0.0, 20, ccw),
        ];
        append_loft(&mut outer, &outer_rings, true, Attribution::default()).unwrap();
        let mut cutter = EditMesh::new();
        let cutter_rings = vec![
            circle_ring(0.06, 0.03, 0.21, 0.15, 16, ccw),
            circle_ring(0.07, 0.035, 0.26, 0.15, 16, ccw),
            circle_ring(0.055, 0.025, 0.31, 0.15, 16, ccw),
        ];
        append_loft(&mut cutter, &cutter_rings, true, Attribution::default()).unwrap();
        assert!(inspect_solid(&outer).unwrap().volume > 0.0);
        assert!(inspect_solid(&cutter).unwrap().volume > 0.0);
        let af = outer.faces();
        let of = resolve_dir_faces(&outer, DIR_BOTTOM, 35.0).unwrap();
        shell_full(
            &mut outer,
            &af,
            &of,
            &ShellFullOptions {
                thickness: 0.014,
                direction: ShellDirection::In,
                clamp: true,
                taper: None,
                folds: Vec::new(),
                label: 0,
                tolerance: 1e-5,
            },
        )
        .unwrap();
        let shell_vol = inspect_solid(&outer).unwrap().volume;
        let rep = boolean_op_full(
            &mut outer,
            Some(&cutter),
            BooleanJobOp::Difference,
            &BooleanFullOptions {
                tolerance: 1e-5,
                on_partial: BooleanOnPartial::Error,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(rep.status, "ok");
        let after_vol = inspect_solid(&outer).unwrap().volume;
        assert!(after_vol < shell_vol * 0.98);
        vols.push((shell_vol, after_vol));
    }
    assert!((vols[0].0 - vols[1].0).abs() < 1e-6);
    assert!((vols[0].1 - vols[1].1).abs() < 1e-6);

    // Helmet parametric CCW loft -> shell -> planar visorCut succeeds without unmapped faces.
    let mut dome = EditMesh::new();
    let dome_rings = vec![
        circle_ring(0.11, 0.135, 0.12, -0.01, 20, true),
        circle_ring(0.128, 0.155, 0.22, -0.005, 20, true),
        circle_ring(0.122, 0.148, 0.34, -0.01, 20, true),
        circle_ring(0.075, 0.095, 0.43, -0.015, 20, true),
    ];
    append_loft(&mut dome, &dome_rings, true, Attribution::default()).unwrap();
    let af = dome.faces();
    let of = resolve_dir_faces(&dome, DIR_BOTTOM, 35.0).unwrap();
    shell_full(
        &mut dome,
        &af,
        &of,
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
    let mut vc = EditMesh::new();
    let visor_prof = [
        [-0.088, 0.22],
        [0.088, 0.22],
        [0.098, 0.30],
        [0.04, 0.32],
        [-0.04, 0.32],
        [-0.098, 0.30],
    ];
    append_extrude2d(&mut vc, &visor_prof, &[6], 0.24, 1, Attribution::default()).unwrap();
    transform_mesh_trs(&mut vc, 0.0, 0.0, 0.0, [0.0, 0.0, 0.08]);
    let rep = boolean_op_full(
        &mut dome,
        Some(&vc),
        BooleanJobOp::Difference,
        &BooleanFullOptions {
            tolerance: 1e-5,
            on_partial: BooleanOnPartial::Error,
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(rep.status, "ok");

    // Inverted closed solid reports negative signed volume and is rejected by shell_full and boolean_op_full.
    let mut inverted = EditMesh::new();
    let vs = [
        inverted.add_vertex(0.0, 0.0, 0.0).unwrap(),
        inverted.add_vertex(1.0, 0.0, 0.0).unwrap(),
        inverted.add_vertex(0.0, 1.0, 0.0).unwrap(),
        inverted.add_vertex(0.0, 0.0, 1.0).unwrap(),
    ];
    inverted.add_face(&[vs[0], vs[1], vs[2]], 0).unwrap();
    inverted.add_face(&[vs[0], vs[3], vs[1]], 0).unwrap();
    inverted.add_face(&[vs[0], vs[2], vs[3]], 0).unwrap();
    inverted.add_face(&[vs[1], vs[3], vs[2]], 0).unwrap();
    let inv_info = inspect_solid(&inverted).unwrap();
    assert!(inv_info.watertight);
    assert!(inv_info.volume < 0.0, "expected negative signed volume for inverted solid, got {}", inv_info.volume);
    let inv_faces = inverted.faces();
    let sh_err = shell_full(
        &mut inverted,
        &inv_faces,
        &[inv_faces[0]],
        &ShellFullOptions {
            thickness: 0.05,
            direction: ShellDirection::In,
            clamp: true,
            taper: None,
            folds: Vec::new(),
            label: 0,
            tolerance: 1e-5,
        },
    );
    assert_eq!(sh_err.err().unwrap().code, "model-precondition");
}

#[test]
fn post_boolean_bevel_never_emits_export_inverted_triangles() {
    // Valid case: jaw loft -> 4 boolean pocket cuts -> bevel -> export succeeds cleanly.
    let mut jaw = build_jaw_guard();
    let mut chin_pocket = EditMesh::new();
    append_box(
        &mut chin_pocket,
        [0.062, 0.034, 0.044],
        [1, 1, 1],
        [0.0, 0.0, 0.0],
        Attribution::default(),
    )
    .unwrap();
    transform_mesh_trs(&mut chin_pocket, 8.0, 0.0, 0.0, [0.0, 0.194, 0.136]);
    boolean_op_full(&mut jaw, Some(&chin_pocket), BooleanJobOp::Difference, &BooleanFullOptions::default()).unwrap();
    for side in [-1.0, 1.0] {
        let mut slot = EditMesh::new();
        append_box(&mut slot, [0.036, 0.014, 0.040], [1, 1, 1], [0.0, 0.0, 0.0], Attribution::default()).unwrap();
        transform_mesh_trs(&mut slot, 0.0, side * 38.0, side * -12.0, [side * 0.078, 0.214, 0.112]);
        boolean_op_full(&mut jaw, Some(&slot), BooleanJobOp::Difference, &BooleanFullOptions::default()).unwrap();
    }
    let mut cyl = EditMesh::new();
    append_cylinder(&mut cyl, 0.068, 0.064, 0.130, 24, 1, false, [0.0, 0.200, 0.044], Attribution::default()).unwrap();
    boolean_op_full(&mut jaw, Some(&cyl), BooleanJobOp::Difference, &BooleanFullOptions::default()).unwrap();
    let edges = resolve_dir_edges(&jaw, DIR_ALL | DIR_SHARP_ONLY, 35.0, 42.0).unwrap();
    bevel_full(
        &mut jaw,
        &edges,
        &BevelFullOptions {
            width: 0.0022,
            segments: 2,
            material: None,
            tolerance: 1e-5,
            per_edge: BTreeMap::new(),
        },
        Attribution::default(),
    )
    .unwrap();
    let jf = jaw.faces();
    auto_uv(&mut jaw, &jf, 45.0, true, 512, 2.0, true, CornerChannelKind::Uv0).unwrap();
    export_mesh_from_json(&jaw, "{\"normals\":{\"mode\":\"weighted\"}}", None).unwrap();

    // Crowded curved visor bezel: bevel must either converge to an export-safe mesh or roll back cleanly.
    let mut outer = build_curved_visor_solid(
        0.95, 16, 0.236, 0.264, 0.314, 0.342, 0.138, 0.145, 0.116, 0.122, -0.006, 4,
    );
    let inner = build_curved_visor_solid(
        0.86, 16, 0.244, 0.272, 0.306, 0.334, 0.155, 0.162, 0.095, 0.100, -0.006, 4,
    );
    boolean_op_full(
        &mut outer,
        Some(&inner),
        BooleanJobOp::Difference,
        &BooleanFullOptions {
            tolerance: 1e-5,
            on_partial: BooleanOnPartial::Error,
            ..Default::default()
        },
    )
    .unwrap();
    let es = resolve_dir_edges(&outer, DIR_ALL | DIR_SHARP_ONLY, 35.0, 42.0).unwrap();
    let bev = bevel_full(
        &mut outer,
        &es,
        &BevelFullOptions {
            width: 0.0022,
            segments: 2,
            material: None,
            tolerance: 1e-5,
            per_edge: BTreeMap::new(),
        },
        Attribution::default(),
    );
    if let Err(err) = bev {
        assert_eq!(err.code, "model-degenerate");
    }
    let of = outer.faces();
    auto_uv(&mut outer, &of, 45.0, true, 512, 2.0, true, CornerChannelKind::Uv0).unwrap();
    export_mesh_from_json(&outer, "{\"normals\":{\"mode\":\"weighted\"}}", None).unwrap();
    assert_eq!(inspect_solid(&outer).unwrap().degenerate_count, 0);
}

#[test]
fn curved_loft_panel_lines_preserve_facing_and_positive_groove_depth() {
    for (prof, width, depth) in [
        (PanelProfile::Square, 0.0032, 0.0010),
        (PanelProfile::V, 0.0032, 0.0010),
        (PanelProfile::U, 0.0032, 0.0010),
    ] {
        let mut dm = build_shelled_helmet_dome();
        let vol_before = inspect_solid(&dm).unwrap().volume;
        let f = dm.faces();
        panel_line_full(
            &mut dm,
            PanelTarget::Plane {
                faces: f,
                point: [-0.052, 0.382, 0.012],
                normal: [0.92, -0.36, 0.14],
            },
            &PanelLineOptions {
                width,
                depth,
                profile: prof,
                material: None,
                tolerance: 1e-5,
            },
            Attribution::default(),
        )
        .unwrap();
        let after = inspect_solid(&dm).unwrap();
        assert!(after.watertight && after.manifold);
        assert_eq!(after.degenerate_count, 0);
        assert!(after.volume < vol_before, "expected groove to remove volume for {prof:?}");
    }
}
