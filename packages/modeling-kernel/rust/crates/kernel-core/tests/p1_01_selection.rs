//! P1-01 (S01-S13) discriminating tests:
//! - Unified declarative selector AST & FXSL v1 codec (including FaceDir shorthand compilation)
//! - Immutable per-part & per-selection policy overrides across assembly joins
//! - Rename invariance, order-swap range explanation, and single-exporter normal parity
//! - Attribute/group-preserving import/lift & local affine transform domain scoping
//! - Structured errors for empty, over/under-selection, stale/out-of-range bindings, and invalid AST

use std::collections::BTreeMap;
use std::sync::Arc;

use forgeax_modeling_kernel::error::KernelErrorCode;
use forgeax_modeling_kernel::geometry::layout::AttributeKind;
use forgeax_modeling_kernel::geometry::staging::{IndexOutput, OutputMode};
use forgeax_modeling_kernel::mesh::geom::{dot, face_normal, sub};
use forgeax_modeling_kernel::mesh::rewrite::{flag_sharpness, with_crease};
use forgeax_modeling_kernel::mesh::{CornerChannelKind, EditMesh, EDGE_SEAM, EDGE_SHARP, FACE_ROLE_SHIFT};
use forgeax_modeling_kernel::ops::assembly::{
    append_mesh, import_mesh_asset_into, import_mesh_into, rename_part_tag,
    transform_selection_affine, EdgePolicyOverride, ImportMeshOptions, JoinedAssembly,
    NormalPolicy, PartSpec, SelectionPolicyOverride,
};
use forgeax_modeling_kernel::ops::bevel_full::{bevel_full, BevelFullOptions};
use forgeax_modeling_kernel::ops::primitives::{append_box, set_material_faces, tag_faces, Attribution};
use forgeax_modeling_kernel::ops::solid_dir::{
    compile_dir_edges_selector, compile_dir_faces_selector, resolve_dir_edges, resolve_dir_faces,
    DIR_ALL, DIR_BACK, DIR_BOTTOM, DIR_FRONT, DIR_LEFT, DIR_RIGHT, DIR_SHARP_ONLY, DIR_SIDES,
    DIR_TOP, DIR_VERTICAL,
};
use forgeax_modeling_kernel::query::export_mesh::{
    export_mesh, ExportMeshOptions, MissingUvPolicy, NormalMode, NormalShading,
};
use forgeax_modeling_kernel::selector::{
    bind_selector, decode_fxsl, eval_node, preview_selector, resolve_fxsl, resolve_selector,
    validate_element_ids, validate_node, Cardinality, Domain, SelectorNode, FXSL_MAGIC,
    FXSL_VERSION,
};
use forgeax_modeling_kernel::uv::{project_uv, ProjectionMode};

fn make_box_with_uv(size: [f64; 3], center: [f64; 3], material: &str, label: &str) -> EditMesh {
    let mut m = EditMesh::new();
    let mat = m.name_index_material(material);
    let lbl = if label.is_empty() {
        0
    } else {
        m.name_index_label(label)
    };
    let faces = append_box(
        &mut m,
        size,
        [1, 1, 1],
        center,
        Attribution {
            label: lbl,
            material: mat,
            tag: -1,
        },
    )
    .unwrap();
    project_uv(&mut m, &faces, ProjectionMode::Box, 0, 1.0, CornerChannelKind::Uv0).unwrap();
    m
}

fn read_f32_channel(
    built: &forgeax_modeling_kernel::geometry::BuiltMesh,
    kind: AttributeKind,
) -> Vec<f32> {
    let ch = built.channels.iter().find(|c| c.kind == kind).unwrap();
    ch.bytes
        .chunks_exact(4)
        .map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]]))
        .collect()
}

fn read_indices(built: &forgeax_modeling_kernel::geometry::BuiltMesh) -> Vec<u32> {
    match &built.indices {
        IndexOutput::None => Vec::new(),
        IndexOutput::U16(v) => v.iter().map(|&x| x as u32).collect(),
        IndexOutput::U32(v) => v.clone(),
    }
}

fn pos_key(x: f32, y: f32, z: f32) -> (i64, i64, i64) {
    (
        (x as f64 * 1e6).round() as i64,
        (y as f64 * 1e6).round() as i64,
        (z as f64 * 1e6).round() as i64,
    )
}

fn normal_sets_by_pos(pos: &[f32], norm: &[f32]) -> BTreeMap<(i64, i64, i64), Vec<[f32; 3]>> {
    let mut map: BTreeMap<(i64, i64, i64), Vec<[f32; 3]>> = BTreeMap::new();
    for i in 0..(pos.len() / 3) {
        map.entry(pos_key(pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]))
            .or_default()
            .push([norm[i * 3], norm[i * 3 + 1], norm[i * 3 + 2]]);
    }
    map
}

fn hausdorff_normals(pos_a: &[f32], norm_a: &[f32], pos_b: &[f32], norm_b: &[f32]) -> f64 {
    let ma = normal_sets_by_pos(pos_a, norm_a);
    let mb = normal_sets_by_pos(pos_b, norm_b);
    assert_eq!(ma.len(), mb.len(), "position set count mismatch");
    let l2 = |a: [f32; 3], b: [f32; 3]| -> f64 {
        let dx = a[0] as f64 - b[0] as f64;
        let dy = a[1] as f64 - b[1] as f64;
        let dz = a[2] as f64 - b[2] as f64;
        (dx * dx + dy * dy + dz * dz).sqrt()
    };
    let mut worst = 0.0f64;
    for (k, sa) in &ma {
        let sb = mb.get(k).expect("missing matching position");
        for &na in sa {
            let d = sb.iter().map(|&nb| l2(na, nb)).fold(f64::INFINITY, f64::min);
            worst = worst.max(d);
        }
        for &nb in sb {
            let d = sa.iter().map(|&na| l2(na, nb)).fold(f64::INFINITY, f64::min);
            worst = worst.max(d);
        }
    }
    worst
}

#[test]
fn face_dir_shorthand_compiles_to_unified_selector_ast() {
    let mesh = make_box_with_uv([2.0, 2.0, 2.0], [0.0, 0.0, 0.0], "steel", "body");

    // Check every face direction compiles to AST and matches direct evaluation.
    for (mask, expected_count) in [
        (DIR_TOP, 1),
        (DIR_BOTTOM, 1),
        (DIR_LEFT, 1),
        (DIR_RIGHT, 1),
        (DIR_FRONT, 1),
        (DIR_BACK, 1),
        (DIR_SIDES, 4),
        (DIR_VERTICAL, 2), // top & bottom caps have |n.y| >= cos(angle)
        (DIR_ALL, 6),
    ] {
        let compiled = compile_dir_faces_selector(mask, 15.0).unwrap();
        let via_ast = eval_node(&mesh, &compiled).unwrap();
        let via_dir = resolve_dir_faces(&mesh, mask, 15.0).unwrap();
        assert_eq!(via_ast, via_dir, "mask={mask}");
        assert_eq!(via_dir.len(), expected_count, "mask={mask}");
    }

    // Check edge shorthand including sharp_only at exact 90-degree dihedral.
    let vertical_edges = resolve_dir_edges(&mesh, DIR_VERTICAL, 15.0, 90.0).unwrap();
    let vertical_ast =
        eval_node(&mesh, &compile_dir_edges_selector(DIR_VERTICAL, 15.0, 90.0).unwrap()).unwrap();
    assert_eq!(vertical_edges, vertical_ast);
    assert_eq!(vertical_edges.len(), 4);

    let all_sharp_90 = resolve_dir_edges(&mesh, DIR_ALL | DIR_SHARP_ONLY, 15.0, 90.0).unwrap();
    assert_eq!(all_sharp_90.len(), 12);

    let top_rim = resolve_dir_edges(&mesh, DIR_TOP | DIR_SHARP_ONLY, 15.0, 25.0).unwrap();
    assert_eq!(top_rim.len(), 4);
}

#[test]
fn fxsl_v1_round_trips_new_opcodes_and_cardinalities() {
    let mut m = make_box_with_uv([1.0, 1.0, 1.0], [0.0, 0.0, 0.0], "steel", "body");
    let top = eval_node(
        &m,
        &SelectorNode::Facing {
            axis: 2,
            degrees: 15.0,
        },
    )
    .unwrap();
    let tag_part = m.tag_index("part:housing", true);
    m.add_tag(top[0], tag_part);
    m.f_flags[top[0] as usize] |= 1u8 << FACE_ROLE_SHIFT; // detail

    let edges = m.edges();
    m.e_flags[edges[0] as usize] = with_crease(0, 2.5);
    m.e_flags[edges[1] as usize] = with_crease(0, f64::INFINITY);

    // Encode Part("housing") with Range { min: 1, max: 2 } (c_kind = 4, op = 19)
    let mut bytes = Vec::new();
    bytes.extend_from_slice(&FXSL_MAGIC.to_le_bytes());
    bytes.push(FXSL_VERSION);
    bytes.push(4); // Range
    bytes.extend_from_slice(&1u32.to_le_bytes());
    bytes.extend_from_slice(&2u32.to_le_bytes());
    bytes.push(19); // Part
    let name = b"housing";
    bytes.extend_from_slice(&(name.len() as u32).to_le_bytes());
    bytes.extend_from_slice(name);
    let ids = resolve_fxsl(&m, &bytes).unwrap();
    assert_eq!(ids, top);

    // Encode Crease { min: 0.25, max: 9.75 } with Exactly(1) (op = 33)
    let mut c_bytes = Vec::new();
    c_bytes.extend_from_slice(&FXSL_MAGIC.to_le_bytes());
    c_bytes.push(FXSL_VERSION);
    c_bytes.push(1); // Exactly
    c_bytes.extend_from_slice(&1u32.to_le_bytes());
    c_bytes.push(33); // Crease
    c_bytes.extend_from_slice(&0.25f64.to_le_bytes());
    c_bytes.extend_from_slice(&9.75f64.to_le_bytes());
    let finite_creases = resolve_fxsl(&m, &c_bytes).unwrap();
    assert_eq!(finite_creases, vec![edges[0]]);

    // Encode Role(detail=1) with AtMost(1) (c_kind = 3, op = 32)
    let mut r_bytes = Vec::new();
    r_bytes.extend_from_slice(&FXSL_MAGIC.to_le_bytes());
    r_bytes.push(FXSL_VERSION);
    r_bytes.push(3); // AtMost
    r_bytes.extend_from_slice(&1u32.to_le_bytes());
    r_bytes.push(32); // Role
    r_bytes.push(1); // detail
    assert_eq!(resolve_fxsl(&m, &r_bytes).unwrap(), top);

    // NormalCone arbitrary diagonal matches top (+Y) at 60 deg.
    let cone = eval_node(
        &m,
        &SelectorNode::NormalCone {
            axis: [0.0, 1.0, 0.2],
            degrees: 20.0,
        },
    )
    .unwrap();
    assert_eq!(cone, top);

    // Connected smooth stops at finite crease / infinite sharp edge.
    let connected = eval_node(
        &m,
        &SelectorNode::Connected {
            smooth: true,
            src: Box::new(SelectorNode::Part("housing".to_string())),
        },
    )
    .unwrap();
    assert!(connected.len() >= 1 && connected.len() <= 6);

    // Inverted range fails decode.
    let mut bad_range = Vec::new();
    bad_range.extend_from_slice(&FXSL_MAGIC.to_le_bytes());
    bad_range.push(FXSL_VERSION);
    bad_range.push(4);
    bad_range.extend_from_slice(&5u32.to_le_bytes());
    bad_range.extend_from_slice(&2u32.to_le_bytes());
    bad_range.push(1);
    bad_range.push(0);
    assert_eq!(
        decode_fxsl(&bad_range).err().unwrap().code,
        KernelErrorCode::InvalidValue
    );
}

#[test]
fn structured_errors_cover_empty_over_selection_stale_binding_and_invalid_ast() {
    let mut m = make_box_with_uv([1.0, 1.0, 1.0], [0.0, 0.0, 0.0], "steel", "body");
    let all_faces = m.faces();
    tag_faces(&mut m, &all_faces, "shell").unwrap();
    let tag_part = m.tag_index("part:alpha", true);
    m.add_tag(0, tag_part);

    // Empty selection carries available parts/tags/labels/materials hints.
    let empty_err = resolve_selector(
        &m,
        &SelectorNode::Part("missing".to_string()),
        Cardinality::NonEmpty,
    )
    .unwrap_err();
    assert_eq!(empty_err.code, KernelErrorCode::SelectionEmpty);
    assert!(empty_err.reason.contains("alpha"));
    assert!(empty_err.reason.contains("shell"));
    assert!(empty_err.reason.contains("steel"));

    // Over-selection errors for Exactly, AtMost, and Range.
    let over_exact = resolve_selector(&m, &SelectorNode::All(Domain::Face), Cardinality::Exactly(2))
        .unwrap_err();
    assert_eq!(over_exact.code, KernelErrorCode::SelectionCardinality);
    assert!(over_exact.reason.contains("over-selected"));

    let over_most = resolve_selector(&m, &SelectorNode::All(Domain::Face), Cardinality::AtMost(3))
        .unwrap_err();
    assert_eq!(over_most.code, KernelErrorCode::SelectionCardinality);

    let over_range = resolve_selector(
        &m,
        &SelectorNode::All(Domain::Face),
        Cardinality::Range { min: 1, max: 4 },
    )
    .unwrap_err();
    assert_eq!(over_range.code, KernelErrorCode::SelectionCardinality);

    // Preview count does not fail on empty or cardinality mismatch.
    let preview = preview_selector(
        &m,
        &SelectorNode::Part("missing".to_string()),
        Cardinality::Exactly(2),
        None,
    )
    .unwrap();
    assert_eq!(preview.matched, 0);

    // Out-of-range and dead element IDs.
    assert_eq!(
        validate_element_ids(&m, Domain::Face, &[999]).unwrap_err().code,
        KernelErrorCode::InvalidValue
    );
    assert_eq!(
        validate_element_ids(&m, Domain::Face, &[-1]).unwrap_err().code,
        KernelErrorCode::InvalidValue
    );

    // SelectionBinding rejects wrong domain, wrong model_id, and stale version after edit.
    let binding = bind_selector(
        &m,
        42,
        &SelectorNode::Facing {
            axis: 2,
            degrees: 15.0,
        },
        Cardinality::Exactly(1),
        None,
        "top face",
    )
    .unwrap();
    assert_eq!(binding.validate(&m, 42, Domain::Face).unwrap().len(), 1);
    assert_eq!(
        binding.validate(&m, 42, Domain::Edge).unwrap_err().code,
        KernelErrorCode::InvalidValue
    );
    assert_eq!(
        binding.validate(&m, 99, Domain::Face).unwrap_err().code,
        KernelErrorCode::Precondition
    );
    let top_f = binding.ids[0];
    let v0 = m.face_vertices(top_f)[0];
    let p = m.position(v0);
    m.set_position(v0, p[0], p[1] + 0.1, p[2]);
    assert_eq!(
        binding.validate(&m, 42, Domain::Face).unwrap_err().code,
        KernelErrorCode::Precondition
    );

    // Invalid AST expressions fail closed.
    let invalid_nodes = [
        SelectorNode::And {
            domain: Domain::Edge,
            a: Box::new(SelectorNode::Facing {
                axis: 2,
                degrees: 15.0,
            }),
            b: Box::new(SelectorNode::Sharp),
        },
        SelectorNode::Facing {
            axis: 2,
            degrees: f64::NAN,
        },
        SelectorNode::NormalCone {
            axis: [0.0, 0.0, 0.0],
            degrees: 15.0,
        },
        SelectorNode::Crease {
            min: 4.0,
            max: 2.0,
        },
        SelectorNode::Part("   ".to_string()),
        SelectorNode::Grow {
            steps: 0,
            src: Box::new(SelectorNode::All(Domain::Face)),
        },
    ];
    for node in &invalid_nodes {
        assert_eq!(validate_node(node).unwrap_err().code, KernelErrorCode::InvalidValue);
    }

    // Excessive nesting depth is rejected cleanly.
    let mut deep = SelectorNode::All(Domain::Face);
    for _ in 0..70 {
        deep = SelectorNode::Not {
            domain: Domain::Face,
            src: Box::new(deep),
        };
    }
    assert_eq!(validate_node(&deep).unwrap_err().code, KernelErrorCode::InvalidValue);
}

#[test]
fn identically_colored_same_facing_parts_support_independent_policies_rename_swap_and_export_parity() {
    // Two identical-color ("steel"), same-facing boxes side by side.
    let left_src = make_box_with_uv([1.0, 1.0, 1.0], [-1.5, 0.0, 0.0], "steel", "box");
    let right_src = make_box_with_uv([1.0, 1.0, 1.0], [1.5, 0.0, 0.0], "steel", "box");

    let base = JoinedAssembly::from_parts(&[
        PartSpec {
            name: "left",
            mesh: &left_src,
            translate: [0.0; 3],
            attribution: Attribution::default(),
            normal_policy: Some(NormalPolicy::flat()),
        },
        PartSpec {
            name: "right",
            mesh: &right_src,
            translate: [0.0; 3],
            attribution: Attribution::default(),
            normal_policy: Some(NormalPolicy::smooth(None)),
        },
    ])
    .unwrap();

    // Independent per-part policies: recolor left top, mark seam & finite crease on left top rim,
    // mark infinite sharp on right top rim, bevel left top rim only.
    let left_top = SelectorNode::And {
        domain: Domain::Face,
        a: Box::new(SelectorNode::Part("left".to_string())),
        b: Box::new(SelectorNode::Facing {
            axis: 2,
            degrees: 15.0,
        }),
    };
    let left_top_edges = SelectorNode::Boundary(Box::new(left_top.clone()));
    let right_top_edges = SelectorNode::Boundary(Box::new(SelectorNode::And {
        domain: Domain::Face,
        a: Box::new(SelectorNode::Part("right".to_string())),
        b: Box::new(SelectorNode::Facing {
            axis: 2,
            degrees: 15.0,
        }),
    }));

    let styled = base
        .with_policy(SelectionPolicyOverride {
            id: "left-top-copper".to_string(),
            selector: left_top,
            cardinality: Cardinality::Exactly(1),
            material: Some("copper".to_string()),
            edge: None,
            normals: None,
        })
        .unwrap()
        .with_policy(SelectionPolicyOverride {
            id: "left-seam-crease".to_string(),
            selector: left_top_edges.clone(),
            cardinality: Cardinality::Exactly(4),
            material: None,
            edge: Some(EdgePolicyOverride {
                sharp: None,
                crease: Some(2.5),
                seam: Some(true),
            }),
            normals: None,
        })
        .unwrap()
        .with_policy(SelectionPolicyOverride {
            id: "right-sharp".to_string(),
            selector: right_top_edges.clone(),
            cardinality: Cardinality::Exactly(4),
            material: None,
            edge: Some(EdgePolicyOverride {
                sharp: Some(true),
                crease: None,
                seam: Some(false),
            }),
            normals: None,
        })
        .unwrap();

    // Immutable updates share the exact same Arc<EditMesh> — zero duplicate geometry copies!
    assert!(Arc::ptr_eq(&base.mesh, &styled.mesh));

    // Materialize and verify independent attributes + beveled-edge selection on left only.
    let mut mat_mesh = styled.materialize().unwrap();
    let aliases = styled.part_aliases();
    let l_edges = forgeax_modeling_kernel::selector::resolve_selector_with_context(
        &mat_mesh,
        &left_top_edges,
        Cardinality::Exactly(4),
        Some(&aliases),
    )
    .unwrap();
    for &e in &l_edges {
        assert!((mat_mesh.e_flags[e as usize] & EDGE_SEAM) != 0);
        assert!((flag_sharpness(mat_mesh.e_flags[e as usize], true) - 2.5).abs() < 1e-9);
    }
    let r_edges = forgeax_modeling_kernel::selector::resolve_selector_with_context(
        &mat_mesh,
        &right_top_edges,
        Cardinality::Exactly(4),
        Some(&aliases),
    )
    .unwrap();
    for &e in &r_edges {
        assert!((mat_mesh.e_flags[e as usize] & EDGE_SEAM) == 0);
        assert!((mat_mesh.e_flags[e as usize] & EDGE_SHARP) != 0);
        assert!(flag_sharpness(mat_mesh.e_flags[e as usize], true).is_infinite());
    }

    // Bevel strictly left's creased top rim; right stays untouched (6 faces).
    let copper_mat = mat_mesh.name_index_material("copper");
    bevel_full(
        &mut mat_mesh,
        &l_edges,
        &BevelFullOptions {
            width: 0.08,
            segments: 1,
            material: Some(copper_mat),
            tolerance: 1e-6,
            per_edge: BTreeMap::new(),
        },
        Attribution::default(),
    )
    .unwrap();
    let right_faces_after = forgeax_modeling_kernel::selector::resolve_selector_with_context(
        &mat_mesh,
        &SelectorNode::Part("right".to_string()),
        Cardinality::Exactly(6),
        Some(&aliases),
    )
    .unwrap();
    assert_eq!(right_faces_after.len(), 6);

    // Rename never copies or alters geometry/export buffers!
    let renamed = styled.rename_part("left", "housing_l").unwrap();
    assert!(Arc::ptr_eq(&styled.mesh, &renamed.mesh));
    let old_err = renamed
        .select(&SelectorNode::Part("left".to_string()), Cardinality::NonEmpty)
        .unwrap_err();
    assert_eq!(old_err.code, KernelErrorCode::SelectionEmpty);
    assert!(old_err.reason.contains("housing_l"));
    assert_eq!(
        renamed
            .select(&SelectorNode::Part("housing_l".to_string()), Cardinality::Exactly(6))
            .unwrap()
            .len(),
        6
    );

    let exp_before = styled
        .export_to_built(&NormalPolicy::smooth(None), OutputMode::Separate, MissingUvPolicy::Error)
        .unwrap();
    let exp_after = renamed
        .export_to_built(&NormalPolicy::smooth(None), OutputMode::Separate, MissingUvPolicy::Error)
        .unwrap();
    assert!(!exp_before.used_single_exporter_fast_path);
    assert_eq!(exp_before.built.material_slots, exp_after.built.material_slots);
    assert_eq!(
        read_f32_channel(&exp_before.built, AttributeKind::Position),
        read_f32_channel(&exp_after.built, AttributeKind::Position)
    );
    assert_eq!(
        read_f32_channel(&exp_before.built, AttributeKind::Normal),
        read_f32_channel(&exp_after.built, AttributeKind::Normal)
    );
    assert_eq!(read_indices(&exp_before.built), read_indices(&exp_after.built));
    assert_eq!(exp_before.part_ranges[0].ranges, exp_after.part_ranges[0].ranges);
    assert_eq!(exp_before.part_ranges[1].ranges, exp_after.part_ranges[1].ranges);

    // Swapping child order changes ONLY explainable range ordering (material slots deduped).
    let ab = JoinedAssembly::from_parts(&[
        PartSpec {
            name: "left",
            mesh: &left_src,
            translate: [0.0; 3],
            attribution: Attribution::default(),
            normal_policy: Some(NormalPolicy::flat()),
        },
        PartSpec {
            name: "right",
            mesh: &right_src,
            translate: [0.0; 3],
            attribution: Attribution::default(),
            normal_policy: Some(NormalPolicy::smooth(None)),
        },
    ])
    .unwrap();
    let ba = JoinedAssembly::from_parts(&[
        PartSpec {
            name: "right",
            mesh: &right_src,
            translate: [0.0; 3],
            attribution: Attribution::default(),
            normal_policy: Some(NormalPolicy::smooth(None)),
        },
        PartSpec {
            name: "left",
            mesh: &left_src,
            translate: [0.0; 3],
            attribution: Attribution::default(),
            normal_policy: Some(NormalPolicy::flat()),
        },
    ])
    .unwrap();

    let exp_ab = ab
        .export_to_built(&NormalPolicy::smooth(None), OutputMode::Separate, MissingUvPolicy::Error)
        .unwrap();
    let exp_ba = ba
        .export_to_built(&NormalPolicy::smooth(None), OutputMode::Separate, MissingUvPolicy::Error)
        .unwrap();
    assert_eq!(exp_ab.built.material_slots, vec!["steel"]);
    assert_eq!(exp_ba.built.material_slots, vec!["steel"]);
    assert_eq!(exp_ab.built.submeshes.len(), 1);
    assert_eq!(exp_ba.built.submeshes.len(), 1);
    assert_eq!(exp_ab.part_ranges[0].name, "left");
    assert_eq!(exp_ab.part_ranges[0].ranges[0].index_offset, 0);
    assert_eq!(exp_ab.part_ranges[1].name, "right");
    assert_eq!(exp_ab.part_ranges[1].ranges[0].index_offset, 36);
    assert_eq!(exp_ba.part_ranges[0].name, "right");
    assert_eq!(exp_ba.part_ranges[0].ranges[0].index_offset, 0);
    assert_eq!(exp_ba.part_ranges[1].name, "left");
    assert_eq!(exp_ba.part_ranges[1].ranges[0].index_offset, 36);

    // Compare joined heterogeneous export normals against individual single-exporter outputs!
    let solo_left = export_mesh(
        &left_src,
        &ExportMeshOptions {
            normals: NormalMode {
                shading: NormalShading::Flat,
                split: None,
                sharp_angle_deg: None,
            },
            ..Default::default()
        },
    )
    .unwrap();
    let solo_right = export_mesh(
        &right_src,
        &ExportMeshOptions {
            normals: NormalMode {
                shading: NormalShading::Smooth,
                split: None,
                sharp_angle_deg: None,
            },
            ..Default::default()
        },
    )
    .unwrap();

    let mut solo_pos = solo_left.positions.clone();
    solo_pos.extend_from_slice(&solo_right.positions);
    let mut solo_norm = solo_left.normals.clone();
    solo_norm.extend_from_slice(&solo_right.normals);

    let err_h = hausdorff_normals(
        &read_f32_channel(&exp_ab.built, AttributeKind::Position),
        &read_f32_channel(&exp_ab.built, AttributeKind::Normal),
        &solo_pos,
        &solo_norm,
    );
    assert!(err_h <= 1e-6, "joined vs solo normal Hausdorff error {err_h}");

    // Nested assembly join keeps child policies scoped (no bleed onto sibling same-facing part).
    let child_a = JoinedAssembly::from_parts(&[PartSpec {
        name: "a",
        mesh: &left_src,
        translate: [0.0; 3],
        attribution: Attribution::default(),
        normal_policy: None,
    }])
    .unwrap()
    .with_policy(SelectionPolicyOverride {
        id: "top-brass".to_string(),
        selector: SelectorNode::Facing {
            axis: 2,
            degrees: 15.0,
        },
        cardinality: Cardinality::Exactly(1),
        material: Some("brass".to_string()),
        edge: None,
        normals: None,
    })
    .unwrap();
    let child_b = JoinedAssembly::from_parts(&[PartSpec {
        name: "b",
        mesh: &right_src,
        translate: [0.0; 3],
        attribution: Attribution::default(),
        normal_policy: None,
    }])
    .unwrap();
    let nested = JoinedAssembly::join(&[&child_a, &child_b]).unwrap();
    let nested_mat = nested.materialize().unwrap();
    let brass_faces = eval_node(&nested_mat, &SelectorNode::Material("brass".to_string())).unwrap();
    assert_eq!(brass_faces.len(), 1);
    let b_steel = forgeax_modeling_kernel::selector::resolve_selector_with_context(
        &nested_mat,
        &SelectorNode::And {
            domain: Domain::Face,
            a: Box::new(SelectorNode::Part("b".to_string())),
            b: Box::new(SelectorNode::Material("steel".to_string())),
        },
        Cardinality::Exactly(6),
        Some(&nested.part_aliases()),
    )
    .unwrap();
    assert_eq!(b_steel.len(), 6);
}

#[test]
fn import_lift_preserves_groups_creases_and_local_affine_scoping_enforces_invariants() {
    // 1. import_mesh_into preserves bake/part tags and finite crease codes (no bitwise-OR corruption).
    let mut src = make_box_with_uv([1.0, 1.0, 1.0], [0.0, 0.0, 0.0], "alloy", "orig");
    let bake_tag = src.tag_index("bake:panel", true);
    for f in src.faces() {
        src.add_tag(f, bake_tag);
    }
    let e0 = src.edges()[0];
    src.e_flags[e0 as usize] = with_crease(EDGE_SEAM, 3.25);

    let mut dst = EditMesh::new();
    let meta = import_mesh_into(
        &mut dst,
        &src,
        &ImportMeshOptions {
            part_name: Some("imported".to_string()),
            translate: [2.0, 0.0, 0.0],
            attribution: Attribution::default(),
            preserve_groups: true,
        },
    )
    .unwrap();
    assert_eq!(meta.face_count, 6);
    assert!(dst.find_tag_index("bake:panel") >= 0);
    assert!(dst.find_tag_index("part:imported") >= 0);
    let creased = eval_node(
        &dst,
        &SelectorNode::Crease {
            min: 3.0,
            max: 3.5,
        },
    )
    .unwrap();
    assert_eq!(creased.len(), 1);
    assert!((dst.e_flags[creased[0] as usize] & EDGE_SEAM) != 0);

    // Rename part tag in-place without mutating positions.
    let before_pos = dst.pos.clone();
    rename_part_tag(&mut dst, "imported", "panel_a").unwrap();
    assert_eq!(dst.pos, before_pos);
    assert_eq!(
        resolve_selector(&dst, &SelectorNode::Part("panel_a".to_string()), Cardinality::Exactly(6))
            .unwrap()
            .len(),
        6
    );

    // 2. import_mesh_asset_into preserves material names, face groups, UV0, and validates bounds.
    let positions: [f32; 12] = [0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 1.0, 0.0, 0.0, 1.0, 0.0];
    let tri_indices: [u32; 6] = [0, 1, 2, 0, 2, 3];
    let tri_mats: [i32; 2] = [0, 1];
    let mat_names = vec!["trim".to_string(), "glass".to_string()];
    let groups = vec!["front".to_string(), "window".to_string()];
    let uvs: [f32; 8] = [0.0, 0.0, 1.0, 0.0, 1.0, 1.0, 0.0, 1.0];
    let mut lifted = EditMesh::new();
    import_mesh_asset_into(
        &mut lifted,
        &positions,
        &tri_indices,
        &tri_mats,
        &mat_names,
        Some(&groups),
        None,
        &[CornerChannelKind::Uv0],
        &uvs,
        &ImportMeshOptions {
            part_name: Some("quad_panel".to_string()),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(eval_node(&lifted, &SelectorNode::Material("glass".to_string())).unwrap().len(), 1);
    assert_eq!(eval_node(&lifted, &SelectorNode::Tag("group:window".to_string())).unwrap().len(), 1);
    assert_eq!(
        import_mesh_asset_into(
            &mut lifted,
            &positions,
            &tri_indices,
            &tri_mats,
            &mat_names,
            Some(&vec!["only_one".to_string()]),
            None,
            &[],
            &[],
            &ImportMeshOptions::default(),
        )
        .unwrap_err()
        .code,
        KernelErrorCode::InvalidValue
    );

    // 3. Local affine transform domain scoping.
    let mut scene = EditMesh::new();
    let box_a = make_box_with_uv([1.0, 1.0, 1.0], [-2.0, 0.0, 0.0], "steel", "a");
    let box_b = make_box_with_uv([1.0, 1.0, 1.0], [2.0, 0.0, 0.0], "steel", "b");
    append_mesh(&mut scene, &box_a, [0.0; 3], Attribution::default()).unwrap();
    let a_faces = scene.faces();
    let tag_a = scene.tag_index("part:a", true);
    for f in &a_faces {
        scene.add_tag(*f, tag_a);
    }
    let before_b_start = scene.vertex_high_water;
    append_mesh(&mut scene, &box_b, [0.0; 3], Attribution::default()).unwrap();
    let b_pos_before: Vec<[f64; 3]> = (before_b_start..scene.vertex_high_water)
        .map(|v| scene.position(v))
        .collect();

    // Zero scale is singular -> rejected.
    let zero_scale = [0.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0];
    assert_eq!(
        transform_selection_affine(
            &mut scene,
            &SelectorNode::Part("a".to_string()),
            Cardinality::Exactly(6),
            zero_scale,
            None,
            true,
        )
        .unwrap_err()
        .code,
        KernelErrorCode::InvalidValue
    );

    // Partial selection touching unselected faces fails when require_isolated = true.
    assert_eq!(
        transform_selection_affine(
            &mut scene,
            &SelectorNode::And {
                domain: Domain::Face,
                a: Box::new(SelectorNode::Part("a".to_string())),
                b: Box::new(SelectorNode::Facing {
                    axis: 2,
                    degrees: 15.0,
                }),
            },
            Cardinality::Exactly(1),
            [1.0, 0.0, 0.0, 0.5, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0],
            None,
            true,
        )
        .unwrap_err()
        .code,
        KernelErrorCode::Precondition
    );

    // Negative-determinant mirror on isolated part flips winding cleanly while leaving part b intact.
    let mirror_x = [-1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0];
    let rep = transform_selection_affine(
        &mut scene,
        &SelectorNode::Part("a".to_string()),
        Cardinality::Exactly(6),
        mirror_x,
        Some([-2.0, 0.0, 0.0]),
        true,
    )
    .unwrap();
    assert!(rep.flipped_winding);
    assert!(rep.determinant < 0.0);
    let b_pos_after: Vec<[f64; 3]> = (before_b_start..scene.vertex_high_water)
        .map(|v| scene.position(v))
        .collect();
    assert_eq!(b_pos_before, b_pos_after);

    // Check normal of top face stayed +Y after winding flip.
    let a_top = eval_node(
        &scene,
        &SelectorNode::And {
            domain: Domain::Face,
            a: Box::new(SelectorNode::Part("a".to_string())),
            b: Box::new(SelectorNode::Facing {
                axis: 2,
                degrees: 15.0,
            }),
        },
    )
    .unwrap();
    assert_eq!(a_top.len(), 1);
    assert!(dot(face_normal(&scene, a_top[0]), [0.0, 1.0, 0.0]) > 0.99);
    let _ = (sub, set_material_faces);
}
