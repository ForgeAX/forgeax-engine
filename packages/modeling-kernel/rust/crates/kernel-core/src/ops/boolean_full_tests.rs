use super::*;
use crate::mesh::geom::{is_closed, volume_about};
use crate::ops::cleanup::{mark_float, mark_part_role};
use crate::ops::primitives::{append_box, append_cylinder, mark_edge_flags, tag_faces};
use crate::ops::wave2::flip_faces;

fn make_box(size: Vec3, center: Vec3) -> EditMesh {
    let mut m = EditMesh::new();
    append_box(
        &mut m,
        size,
        [1, 1, 1],
        center,
        Attribution {
            label: 0,
            material: 0,
            tag: -1,
        },
    )
    .unwrap();
    m
}

fn make_box_with_role(size: Vec3, center: Vec3, role: PartRole) -> EditMesh {
    let mut m = make_box(size, center);
    let faces = m.faces();
    mark_part_role(&mut m, &faces, role);
    m
}

fn make_hollow(outer: f64, inner: f64) -> EditMesh {
    let mut m = EditMesh::new();
    append_box(
        &mut m,
        [outer, outer, outer],
        [1, 1, 1],
        [0.0, 0.0, 0.0],
        Attribution {
            label: 0,
            material: 0,
            tag: -1,
        },
    )
    .unwrap();
    let before = m.face_count();
    append_box(
        &mut m,
        [inner, inner, inner],
        [1, 1, 1],
        [0.0, 0.0, 0.0],
        Attribution {
            label: 0,
            material: 0,
            tag: -1,
        },
    )
    .unwrap();
    let inner_faces: Vec<i32> = m.faces().into_iter().skip(before).collect();
    flip_faces(&mut m, &inner_faces).unwrap();
    m
}

fn mesh_vol(m: &EditMesh) -> f64 {
    volume_about(m, [0.0, 0.0, 0.0])
}

#[test]
fn extract_faces_preserves_attributes_corners_and_edge_flags() {
    let mut src = make_box([1.0, 1.0, 1.0], [0.0, 0.0, 0.0]);
    let lbl = src.name_index_label("plate");
    let role = src.name_index_role("body");
    let mat = src.name_index_material("steel");
    let tag = src.tag_index("top", true);
    let f0 = src.faces()[0];
    src.f_label[f0 as usize] = lbl;
    src.f_role[f0 as usize] = role;
    src.f_material[f0 as usize] = mat;
    src.f_flags[f0 as usize] = FACE_FLOAT;
    src.add_tag(f0, tag);
    for (i, h) in src.face_halves(f0).into_iter().enumerate() {
        src.set_corner(CornerChannelKind::Uv0, h, &[i as f32 * 0.25, 0.5]);
        mark_edge_flags(&mut src, &[h >> 1], EDGE_SHARP, true);
    }

    let extracted = extract_faces_mesh(&src, &[f0 as u32]);
    assert_eq!(extracted.face_count(), 1);
    assert_eq!(extracted.vertex_count(), 4);
    let g = extracted.faces()[0];
    assert_eq!(
        extracted.label_names[extracted.f_label[g as usize] as usize],
        "plate"
    );
    assert_eq!(
        extracted.role_names[extracted.f_role[g as usize] as usize],
        "body"
    );
    assert_eq!(
        extracted.material_names[extracted.f_material[g as usize] as usize],
        "steel"
    );
    assert_eq!(extracted.f_flags[g as usize], FACE_FLOAT);
    assert!(extracted.has_tag(g, extracted.find_tag_index("top")));
    for (i, h) in extracted.face_halves(g).into_iter().enumerate() {
        let uv = extracted.corner(CornerChannelKind::Uv0, h).unwrap();
        assert!((uv[0] - i as f32 * 0.25).abs() < 1e-6);
        assert!((uv[1] - 0.5).abs() < 1e-6);
        assert_ne!(extracted.e_flags[(h >> 1) as usize] & EDGE_SHARP, 0);
    }
}

#[test]
fn difference_drills_through_holes_and_cuts_face_holes_into_ngons() {
    let mut plate = EditMesh::new();
    let plate_lbl = plate.name_index_label("plate");
    let plate_tag = plate.tag_index("plate", true);
    append_box(
        &mut plate,
        [0.4, 0.02, 0.25],
        [1, 1, 1],
        [0.0, 0.0, 0.0],
        Attribution {
            label: plate_lbl,
            material: 0,
            tag: plate_tag,
        },
    )
    .unwrap();

    let mut drills = EditMesh::new();
    let tool_tag = drills.tag_index("drill-tool", true);
    for i in 0..3 {
        append_cylinder(
            &mut drills,
            0.01,
            0.01,
            0.05,
            16,
            1,
            false,
            [-0.15 + (i as f64) * 0.1, 0.0, 0.06],
            Attribution {
                label: 0,
                material: 0,
                tag: tool_tag,
            },
        )
        .unwrap();
    }

    let opts = BooleanFullOptions {
        label: Some("drill".to_string()),
        tag: Some("holes".to_string()),
        material: Some("bore".to_string()),
        ..Default::default()
    };
    let report =
        boolean_op_full(&mut plate, Some(&drills), BooleanJobOp::Difference, &opts).unwrap();
    assert_eq!(report.status, "ok");
    assert!(is_closed(&plate));
    assert_eq!(report.boundary_edges, 0);
    assert_eq!(report.roles.get("cutB").copied(), Some(48));

    let prism_vol =
        (16.0 / 2.0) * 0.01 * 0.01 * (2.0 * std::f64::consts::PI / 16.0).sin() * 0.02;
    let expected_vol = 0.4 * 0.02 * 0.25 - 3.0 * prism_vol;
    assert!((mesh_vol(&plate) - expected_vol).abs() < 1e-9);

    // Top and bottom split cleanly through the hole row -> 8 plate faces total.
    let p_idx = plate.label_names.iter().position(|s| s == "plate").unwrap() as i32;
    let plate_face_count = plate
        .faces()
        .into_iter()
        .filter(|&f| plate.f_label[f as usize] == p_idx)
        .count();
    assert_eq!(plate_face_count, 8);

    let mat_idx = plate
        .material_names
        .iter()
        .position(|s| s == "bore")
        .unwrap() as i32;
    let bore_count = plate
        .faces()
        .into_iter()
        .filter(|&f| plate.f_material[f as usize] == mat_idx)
        .count();
    assert_eq!(bore_count, 48);
}

#[test]
fn union_intersection_and_split_match_analytic_volumes() {
    let block = make_box([0.1, 0.1, 0.1], [0.2, 0.01, 0.125]);
    let overlap = 0.05 * 0.02 * 0.05;

    let mut u = make_box([0.4, 0.02, 0.25], [0.0, 0.0, 0.0]);
    let ru = boolean_op_full(
        &mut u,
        Some(&block),
        BooleanJobOp::Union,
        &Default::default(),
    )
    .unwrap();
    assert_eq!(ru.status, "ok");
    assert!(is_closed(&u));
    assert!((mesh_vol(&u) - (0.002 + 0.001 - overlap)).abs() < 1e-9);

    let mut inter = make_box([0.4, 0.02, 0.25], [0.0, 0.0, 0.0]);
    let ri = boolean_op_full(
        &mut inter,
        Some(&block),
        BooleanJobOp::Intersection,
        &Default::default(),
    )
    .unwrap();
    assert_eq!(ri.status, "ok");
    assert!(is_closed(&inter));
    assert!((mesh_vol(&inter) - overlap).abs() < 1e-9);

    let mut sp = make_box([0.4, 0.02, 0.25], [0.0, 0.0, 0.0]);
    let opts = BooleanFullOptions {
        label: Some("cut".to_string()),
        ..Default::default()
    };
    let rs = boolean_op_full(&mut sp, Some(&block), BooleanJobOp::Split, &opts).unwrap();
    assert_eq!(rs.status, "ok");
    assert!(is_closed(&sp));
    assert!((mesh_vol(&sp) - 0.002).abs() < 1e-9);
    assert_eq!(rs.roles.get("piece").copied(), Some(6));
}

#[test]
fn handles_freelist_face_holes_on_target_and_operand() {
    // Create meshes with deleted faces (free-list holes where face_high_water != face_count)
    let mut target = make_box([1.0, 1.0, 1.0], [0.0, 0.0, 0.0]);
    let before_t = target.face_count();
    append_box(
        &mut target,
        [0.2, 0.2, 0.2],
        [1, 1, 1],
        [5.0, 0.0, 0.0],
        Attribution {
            label: 0,
            material: 0,
            tag: -1,
        },
    )
    .unwrap();
    for f in target.faces().into_iter().skip(before_t) {
        target.remove_face(f);
    }
    assert!(target.face_high_water as usize > target.face_count());

    let mut operand = make_box([0.5, 0.5, 0.5], [0.25, 0.0, 0.0]);
    let before_o = operand.face_count();
    append_box(
        &mut operand,
        [0.2, 0.2, 0.2],
        [1, 1, 1],
        [-5.0, 0.0, 0.0],
        Attribution {
            label: 0,
            material: 0,
            tag: -1,
        },
    )
    .unwrap();
    for f in operand.faces().into_iter().skip(before_o) {
        operand.remove_face(f);
    }
    assert!(operand.face_high_water as usize > operand.face_count());

    let r = boolean_op_full(
        &mut target,
        Some(&operand),
        BooleanJobOp::Difference,
        &Default::default(),
    )
    .unwrap();
    assert_eq!(r.status, "ok");
    assert!(is_closed(&target));
    assert!((mesh_vol(&target) - (1.0 - 0.5 * 0.5 * 0.5)).abs() < 1e-9);
}

#[test]
fn details_omit_float_and_weld_match_part_role_contract() {
    // Omit detail operand
    let mut host = make_box([1.0, 1.0, 1.0], [0.0, 0.0, 0.0]);
    let bolt = make_box_with_role([0.2, 0.2, 0.2], [0.5, 0.5, 0.0], PartRole::Detail);
    let omit_opts = BooleanFullOptions {
        details: BooleanDetailsMode::Omit,
        ..Default::default()
    };
    let r_omit =
        boolean_op_full(&mut host, Some(&bolt), BooleanJobOp::Union, &omit_opts).unwrap();
    assert_eq!(r_omit.roles.get("omitted").copied(), Some(6));
    assert_eq!(host.face_count(), 6);
    assert!(r_omit
        .diagnostics
        .iter()
        .any(|d| d.message.contains("omits a detail operand")));

    // Float detail operand with material and verify passengers survive later booleans
    let float_opts = BooleanFullOptions {
        details: BooleanDetailsMode::Float,
        label: Some("bolt".to_string()),
        material: Some("steel".to_string()),
        ..Default::default()
    };
    let r_float =
        boolean_op_full(&mut host, Some(&bolt), BooleanJobOp::Union, &float_opts).unwrap();
    assert_eq!(r_float.roles.get("float").copied(), Some(6));
    assert_eq!(host.face_count(), 12);
    assert_eq!(floating_faces(&host).len(), 6);

    // Cut right through the floated bolt: bolt stays untouched!
    let cutter = make_box([0.3, 0.3, 0.3], [0.5, 0.5, 0.0]);
    let r_cut = boolean_op_full(
        &mut host,
        Some(&cutter),
        BooleanJobOp::Difference,
        &Default::default(),
    )
    .unwrap();
    assert_eq!(r_cut.status, "ok");
    assert_eq!(floating_faces(&host).len(), 6);

    // Union with an operand that carries floating faces carries them along too
    let mut arm = make_box([0.5, 0.5, 0.5], [0.0, 1.0, 0.0]);
    let arm_bolt = make_box_with_role([0.1, 0.1, 0.1], [0.0, 1.25, 0.0], PartRole::Detail);
    boolean_op_full(
        &mut arm,
        Some(&arm_bolt),
        BooleanJobOp::Union,
        &BooleanFullOptions {
            details: BooleanDetailsMode::Float,
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(floating_faces(&arm).len(), 6);
    boolean_op_full(
        &mut host,
        Some(&arm),
        BooleanJobOp::Union,
        &Default::default(),
    )
    .unwrap();
    assert_eq!(floating_faces(&host).len(), 12);

    // Difference drops operand's floating faces
    let mut diff_tool = make_box([0.2, 0.2, 0.2], [-0.5, 0.0, 0.0]);
    let dt_bolt = make_box_with_role([0.05, 0.05, 0.05], [-0.5, 0.0, 0.2], PartRole::Detail);
    boolean_op_full(
        &mut diff_tool,
        Some(&dt_bolt),
        BooleanJobOp::Union,
        &BooleanFullOptions {
            details: BooleanDetailsMode::Float,
            ..Default::default()
        },
    )
    .unwrap();
    boolean_op_full(
        &mut host,
        Some(&diff_tool),
        BooleanJobOp::Difference,
        &Default::default(),
    )
    .unwrap();
    assert_eq!(floating_faces(&host).len(), 12);

    // Floating-only target fails with model-precondition and markFloat hint
    let mut only_float = make_box([1.0, 1.0, 1.0], [0.0, 0.0, 0.0]);
    let all_f = only_float.faces();
    mark_float(&mut only_float, &all_f, true);
    let err = boolean_op_full(
        &mut only_float,
        Some(&make_box([0.5, 0.5, 0.5], [0.2, 0.0, 0.0])),
        BooleanJobOp::Union,
        &Default::default(),
    )
    .unwrap_err();
    assert_eq!(err.code, "model-precondition");
    assert!(err.hint.as_deref().unwrap_or("").contains("markFloat"));
}

#[test]
fn union_with_covered_and_partial_cavities_and_cavity_faults() {
    // Fully covered cavity is dropped during union -> solid cube of volume 1.0
    for size in [0.8, 0.5, 0.999] {
        let mut target = make_box([size, size, size], [0.0, 0.0, 0.0]);
        let tool = make_hollow(1.0, 0.5);
        let r = boolean_op_full(
            &mut target,
            Some(&tool),
            BooleanJobOp::Union,
            &Default::default(),
        )
        .unwrap();
        assert_eq!(r.status, "ok");
        assert!(is_closed(&target));
        assert!((mesh_vol(&target) - 1.0).abs() < 1e-6);
    }

    // Partially covered cavity keeps the uncovered void
    let mut small = make_box([0.3, 0.3, 0.3], [0.0, 0.0, 0.0]);
    let tool = make_hollow(1.0, 0.5);
    let r = boolean_op_full(
        &mut small,
        Some(&tool),
        BooleanJobOp::Union,
        &Default::default(),
    )
    .unwrap();
    assert_eq!(r.status, "ok");
    assert!((mesh_vol(&small) - (0.875 + 0.027)).abs() < 1e-6);

    // Orphan cavity rejected with model-precondition
    let mut bad_tool = make_box([1.0, 1.0, 1.0], [0.0, 0.0, 0.0]);
    let before = bad_tool.face_count();
    append_box(
        &mut bad_tool,
        [0.5, 0.5, 0.5],
        [1, 1, 1],
        [2.0, 0.0, 0.0],
        Attribution {
            label: 0,
            material: 0,
            tag: -1,
        },
    )
    .unwrap();
    let orphan_faces: Vec<i32> = bad_tool.faces().into_iter().skip(before).collect();
    flip_faces(&mut bad_tool, &orphan_faces).unwrap();

    let mut host = make_box([4.0, 1.0, 1.0], [1.0, 0.0, 0.0]);
    let err = boolean_op_full(
        &mut host,
        Some(&bad_tool),
        BooleanJobOp::Difference,
        &Default::default(),
    )
    .unwrap_err();
    assert_eq!(err.code, "model-precondition");
    assert!(err.detail_json.contains("\"fault\":\"orphan\""));
    // Target untouched on failure
    assert!((mesh_vol(&host) - 4.0).abs() < 1e-9);
}

#[test]
fn face_selector_subset_operand_subtracts_within_single_mesh() {
    let mut m = make_box([0.4, 0.02, 0.25], [0.0, 0.0, 0.0]);
    let before = m.face_count();
    let tool_tag = m.tag_index("tool", true);
    append_cylinder(
        &mut m,
        0.02,
        0.02,
        0.1,
        12,
        1,
        false,
        [0.0, 0.0, 0.0],
        Attribution {
            label: 0,
            material: 0,
            tag: tool_tag,
        },
    )
    .unwrap();
    let tool_faces: Vec<u32> = m
        .faces()
        .into_iter()
        .skip(before)
        .map(|f| f as u32)
        .collect();
    let opts = BooleanFullOptions {
        label: Some("bore".to_string()),
        operand_faces: Some(tool_faces),
        ..Default::default()
    };
    let r = boolean_op_full(&mut m, None, BooleanJobOp::Difference, &opts).unwrap();
    assert_eq!(r.status, "ok");
    assert!(is_closed(&m));
    let prism_vol =
        (12.0 / 2.0) * 0.02 * 0.02 * (2.0 * std::f64::consts::PI / 12.0).sin() * 0.02;
    assert!((mesh_vol(&m) - (0.002 - prism_vol)).abs() < 1e-9);
}

#[test]
fn uv_barycentric_mapping_and_unset_channel_warning() {
    let mut target = make_box([0.4, 0.02, 0.25], [0.0, 0.0, 0.0]);
    for f in target.faces() {
        for h in target.face_halves(f) {
            let p = target.position(target.h_vert[h as usize]);
            target.set_corner(
                CornerChannelKind::Uv0,
                h,
                &[(p[0] * 10.0) as f32, (p[2] * 10.0) as f32],
            );
        }
    }
    let mut tool = EditMesh::new();
    append_cylinder(
        &mut tool,
        0.01,
        0.01,
        0.05,
        16,
        1,
        false,
        [0.0, 0.0, 0.0],
        Attribution {
            label: 0,
            material: 0,
            tag: -1,
        },
    )
    .unwrap();
    let r = boolean_op_full(
        &mut target,
        Some(&tool),
        BooleanJobOp::Difference,
        &Default::default(),
    )
    .unwrap();
    assert_eq!(r.status, "ok");
    assert_eq!(r.unset_channels, vec!["uv0".to_string()]);
    assert!(r
        .diagnostics
        .iter()
        .any(|d| d.severity == "warn" && d.message.contains("uv0")));
}

#[test]
fn json_entrypoint_handles_options_and_errors() {
    let mut a = make_box([1.0, 1.0, 1.0], [0.0, 0.0, 0.0]);
    let b = make_box([0.5, 0.5, 0.5], [0.0, 0.0, 0.0]);
    let json = boolean_op_full_json(
        &mut a,
        Some(&b),
        r#"{"operation":"union","translate":[0.5,0,0],"label":"add","tolerance":1e-5}"#,
    )
    .unwrap();
    assert!(json.contains("\"status\":\"ok\""));
    assert!(json.contains("\"names\":{"));
    assert!(is_closed(&a));
    // Volume = 1.0 + 0.125 - (0.25 * 0.5 * 0.5) = 1.0625
    assert!((mesh_vol(&a) - 1.0625).abs() < 1e-6);

    // Invalid details mode rejected cleanly
    let mut c = make_box([1.0, 1.0, 1.0], [0.0, 0.0, 0.0]);
    let err = boolean_op_full_json(
        &mut c,
        Some(&b),
        r#"{"operation":"union","details":"FLOAT","tolerance":1e-5}"#,
    )
    .unwrap_err();
    assert_eq!(err.code, "model-invalid-argument");
    assert_eq!(err.message, "details is 'weld', 'float' or 'omit'");
    let _ = tag_faces;
}

#[test]
fn pinched_hole_region_splits_into_clean_strips() {
    let mut m = make_box([1.0, 0.2, 1.0], [0.0, 0.0, 0.0]);
    let mut tool = make_box([0.2, 0.4, 0.2], [-0.2, 0.1, 0.0]);
    append_cylinder(
        &mut tool,
        0.2,
        0.2,
        0.4,
        4,
        1,
        false,
        [0.3, 0.1, 0.0],
        Attribution {
            label: 0,
            material: 0,
            tag: -1,
        },
    )
    .unwrap();
    let before = mesh_vol(&m);
    let r = boolean_op_full(
        &mut m,
        Some(&tool),
        BooleanJobOp::Difference,
        &BooleanFullOptions {
            label: Some("cut".to_string()),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(r.status, "ok");
    assert!(is_closed(&m));
    assert!((before - mesh_vol(&m) - (0.2 * 0.2 * 0.2 + 2.0 * 0.2 * 0.2 * 0.2)).abs() < 1e-9);
}

#[test]
fn details_edge_cases_and_all_floating_operand_union() {
    // Difference treats details: 'float' as weld (cuts normally)
    let mut cut = make_box([1.0, 1.0, 1.0], [0.0, 0.0, 0.0]);
    let detail_cutter = make_box_with_role([0.3, 0.3, 0.3], [0.5, 0.0, 0.0], PartRole::Detail);
    let r = boolean_op_full(
        &mut cut,
        Some(&detail_cutter),
        BooleanJobOp::Difference,
        &BooleanFullOptions {
            details: BooleanDetailsMode::Float,
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(r.status, "ok");
    assert!(floating_faces(&cut).is_empty());
    assert!((mesh_vol(&cut) - (1.0 - 0.15 * 0.3 * 0.3)).abs() < 1e-9);

    // Detail-on-detail union welds even with details: 'float'
    let mut grip = make_box_with_role([0.4, 0.4, 0.4], [0.0, 0.0, 0.0], PartRole::Detail);
    let knob = make_box_with_role([0.2, 0.2, 0.2], [0.2, 0.2, 0.0], PartRole::Detail);
    let rg = boolean_op_full(
        &mut grip,
        Some(&knob),
        BooleanJobOp::Union,
        &BooleanFullOptions {
            details: BooleanDetailsMode::Float,
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(rg.status, "ok");
    assert!(floating_faces(&grip).is_empty());

    // details != weld rejected on intersection and on FaceSelector operand
    let mut a = make_box([1.0, 1.0, 1.0], [0.0, 0.0, 0.0]);
    let e1 = boolean_op_full(
        &mut a,
        Some(&detail_cutter),
        BooleanJobOp::Intersection,
        &BooleanFullOptions {
            details: BooleanDetailsMode::Omit,
            ..Default::default()
        },
    )
    .unwrap_err();
    assert_eq!(e1.code, "model-invalid-argument");

    let e2 = boolean_op_full(
        &mut a,
        None,
        BooleanJobOp::Union,
        &BooleanFullOptions {
            details: BooleanDetailsMode::Float,
            operand_faces: Some(vec![0, 1, 2]),
            ..Default::default()
        },
    )
    .unwrap_err();
    assert_eq!(e2.code, "model-invalid-argument");
    assert!(e2.hint.as_deref().unwrap_or("").contains("markRole"));

    // All-floating operand rides along untouched on union, fails on difference
    let mut all_float_op = make_box([0.2, 0.2, 0.2], [2.0, 0.0, 0.0]);
    let f_all = all_float_op.faces();
    mark_float(&mut all_float_op, &f_all, true);
    let mut host = make_box([1.0, 1.0, 1.0], [0.0, 0.0, 0.0]);
    let r_ride = boolean_op_full(
        &mut host,
        Some(&all_float_op),
        BooleanJobOp::Union,
        &Default::default(),
    )
    .unwrap();
    assert_eq!(r_ride.roles.get("float").copied(), Some(6));
    assert_eq!(floating_faces(&host).len(), 6);

    let e_diff = boolean_op_full(
        &mut host,
        Some(&all_float_op),
        BooleanJobOp::Difference,
        &Default::default(),
    )
    .unwrap_err();
    assert_eq!(e_diff.code, "model-precondition");
    assert!(e_diff.detail_json.contains("\"operand\":\"operand\""));
}

#[test]
fn error_contracts_degenerate_no_effect_partial_budget_and_overlap() {
    // 1. Degenerate: operand covers entire target on difference & split
    let mut t1 = make_box([1.0, 1.0, 1.0], [0.0, 0.0, 0.0]);
    let big = make_box([2.0, 2.0, 2.0], [0.0, 0.0, 0.0]);
    assert_eq!(
        boolean_op_full(
            &mut t1,
            Some(&big),
            BooleanJobOp::Difference,
            &Default::default()
        )
        .unwrap_err()
        .code,
        "model-degenerate"
    );
    assert_eq!(
        boolean_op_full(
            &mut t1,
            Some(&big),
            BooleanJobOp::Split,
            &Default::default()
        )
        .unwrap_err()
        .code,
        "model-degenerate"
    );

    // 2. No-effect: disjoint operand on difference, intersection, split
    let far = make_box([0.2, 0.2, 0.2], [5.0, 0.0, 0.0]);
    for op in [
        BooleanJobOp::Difference,
        BooleanJobOp::Intersection,
        BooleanJobOp::Split,
    ] {
        let err = boolean_op_full(&mut t1, Some(&far), op, &Default::default()).unwrap_err();
        assert_eq!(err.code, "model-op-no-effect");
    }

    // 3. Partial non-manifold (edge-touching boxes) rejected even under onPartial: Accept
    let mut edge_a = make_box([1.0, 1.0, 1.0], [0.0, 0.0, 0.0]);
    let edge_b = make_box([1.0, 1.0, 1.0], [1.0, 1.0, 0.0]);
    let err_partial = boolean_op_full(
        &mut edge_a,
        Some(&edge_b),
        BooleanJobOp::Union,
        &BooleanFullOptions {
            on_partial: BooleanOnPartial::Accept,
            ..Default::default()
        },
    )
    .unwrap_err();
    assert_eq!(err_partial.code, "model-partial");
    assert!(err_partial.detail_json.contains("open-edge"));
    assert_eq!(edge_a.face_count(), 6);

    // 4. Work budget exceeded
    let mut plate = make_box([0.4, 0.02, 0.25], [0.0, 0.0, 0.0]);
    let mut drills = EditMesh::new();
    for i in 0..2 {
        append_cylinder(
            &mut drills,
            0.01,
            0.01,
            0.05,
            16,
            1,
            false,
            [-0.1 + (i as f64) * 0.2, 0.0, 0.0],
            Attribution {
                label: 0,
                material: 0,
                tag: -1,
            },
        )
        .unwrap();
    }
    let err_budget = boolean_op_full(
        &mut plate,
        Some(&drills),
        BooleanJobOp::Difference,
        &BooleanFullOptions {
            work_budget: 50.0,
            ..Default::default()
        },
    )
    .unwrap_err();
    assert_eq!(err_budget.code, "model-work-budget");
    assert!(err_budget.hint.as_deref().unwrap_or("").contains("native"));

    // 5. Overlapping target components rejected
    let mut overlap_target = make_box([1.0, 1.0, 1.0], [0.0, 0.0, 0.0]);
    append_box(
        &mut overlap_target,
        [1.0, 1.0, 1.0],
        [1, 1, 1],
        [0.5, 0.0, 0.0],
        Attribution {
            label: 0,
            material: 0,
            tag: -1,
        },
    )
    .unwrap();
    let err_ov = boolean_op_full(
        &mut overlap_target,
        Some(&make_box([0.2, 0.2, 2.0], [0.25, 0.0, 0.0])),
        BooleanJobOp::Difference,
        &Default::default(),
    )
    .unwrap_err();
    assert_eq!(err_ov.code, "model-precondition");
    assert!(err_ov.message.contains("target components do not overlap"));

    // 6. Invalid translate and negative slivers rejected
    assert_eq!(
        boolean_op_full(
            &mut t1,
            Some(&far),
            BooleanJobOp::Union,
            &BooleanFullOptions {
                translate: Some([f64::NAN, 0.0, 0.0]),
                ..Default::default()
            },
        )
        .unwrap_err()
        .code,
        "model-invalid-argument"
    );
    assert_eq!(
        boolean_op_full(
            &mut t1,
            Some(&far),
            BooleanJobOp::Union,
            &BooleanFullOptions {
                slivers: Some(-0.01),
                ..Default::default()
            },
        )
        .unwrap_err()
        .code,
        "model-invalid-argument"
    );
}

#[test]
fn sharp_cut_curve_and_target_edge_intent_preserved() {
    let mut plate = make_box([0.4, 0.02, 0.25], [0.0, 0.0, 0.0]);
    let all_edges = plate.edges();
    mark_edge_flags(&mut plate, &all_edges, EDGE_SHARP, true);
    let mut drill = EditMesh::new();
    append_cylinder(
        &mut drill,
        0.01,
        0.01,
        0.05,
        16,
        1,
        false,
        [0.0, 0.0, 0.0],
        Attribution {
            label: 0,
            material: 0,
            tag: -1,
        },
    )
    .unwrap();
    let r = boolean_op_full(
        &mut plate,
        Some(&drill),
        BooleanJobOp::Difference,
        &Default::default(),
    )
    .unwrap();
    assert_eq!(r.status, "ok");
    let sharp_count = plate
        .edges()
        .into_iter()
        .filter(|&e| (plate.e_flags[e as usize] & EDGE_SHARP) != 0)
        .count();
    // 12 box edges + 4 splits where hole cut lines meet outer rim + 2 * 16 hole rims = 48
    assert_eq!(sharp_count, 12 + 4 + 32);
}

#[test]
fn rotated_box_union_reports_degenerate_face_threshold_and_rust_execution_backend() {
    let sc = 0.01;
    let pivot = [0.5 * sc, 0.5 * sc, 0.5 * sc];
    let mut a = make_box([sc, sc, sc], [0.0, 0.0, 0.0]);
    let mut b = make_box([sc, sc, sc], [0.0, 0.0, 0.0]);
    let b_faces = b.faces();
    crate::ops::primitives::rotate_faces(&mut b, &b_faces, 0, -1.0, Some(pivot)).unwrap();
    crate::ops::primitives::rotate_faces(&mut b, &b_faces, 1, -0.7, Some(pivot)).unwrap();
    let err = boolean_op_full(
        &mut a,
        Some(&b),
        BooleanJobOp::Union,
        &BooleanFullOptions {
            tolerance: 1e-5,
            on_partial: BooleanOnPartial::Error,
            ..Default::default()
        },
    )
    .unwrap_err();
    assert_eq!(err.code, "model-partial");
    assert!(err.detail_json.contains("\"degenerate-face\""));
    assert!(err.detail_json.contains("\"threshold\":1e-10") || err.detail_json.contains("\"threshold\":0.0000000001"));
    assert!(err.detail_json.contains("\"executionBackend\":\"rust\""));
    assert!(err.detail_json.contains("\"backend\":\"ts\""));
    assert!(err.hint.as_deref().unwrap_or("").contains("degenerate-face"));
}

#[test]
fn capped_unmapped_locations_never_relax_fatal_degenerate_failure() {
    let mut locs: Vec<BooleanFullLocation> = (0..BOOLEAN_MAX_LOCATIONS)
        .map(|i| BooleanFullLocation {
            reason: "unmapped-face",
            position: [i as f64, 0.0, 0.0],
            detail_json: Some(format!("{{\"face\":{i}}}")),
        })
        .collect();
    let degen = BooleanFullLocation {
        reason: "degenerate-face",
        position: [0.0, 0.0, 0.0],
        detail_json: Some("{\"face\":99,\"area\":1e-12,\"threshold\":1e-10}".to_string()),
    };
    let (status, broken, should_err) = evaluate_partial_verdict(
        &mut locs,
        true,
        true,
        BOOLEAN_MAX_LOCATIONS + 5,
        BooleanOnPartial::Accept,
        Some(degen),
    );
    assert_eq!(status, "partial");
    assert!(broken);
    assert!(should_err, "onPartial: accept must never bypass a fatal defect");
    assert_eq!(locs.len(), BOOLEAN_MAX_LOCATIONS);
    assert!(locs.iter().any(|l| l.reason == "degenerate-face"));
}
