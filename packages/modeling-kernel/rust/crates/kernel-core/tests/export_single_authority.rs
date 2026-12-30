//! Single-authority exporter parity tests (P0-02 + P0-03).

use std::collections::BTreeMap;

use forgeax_modeling_kernel::geometry::staging::{IndexOutput, OutputMode};
use forgeax_modeling_kernel::mesh::geom::{dot, face_normal, sub};
use forgeax_modeling_kernel::mesh::rewrite::with_crease;
use forgeax_modeling_kernel::mesh::{CornerChannelKind, EditMesh, EDGE_SHARP};
use forgeax_modeling_kernel::ops::bevel_full::{bevel_full, BevelFullOptions};
use forgeax_modeling_kernel::ops::primitives::{
    append_box, append_revolve, append_torus, set_material_faces, Attribution,
};
use forgeax_modeling_kernel::ops::solid_dir::{resolve_dir_edges, DIR_ALL, DIR_SHARP_ONLY};
use forgeax_modeling_kernel::ops::solid_shapes::append_extrude2d;
use forgeax_modeling_kernel::query::export_mesh::{
    export_mesh, export_mesh_to_built, smooth_across, used_material_names, ExportMeshOptions,
    MissingUvPolicy, NormalMode, NormalShading, NormalSplit,
};
use forgeax_modeling_kernel::uv::{project_uv, ProjectionMode};

fn read_f32_channel(
    built: &forgeax_modeling_kernel::geometry::BuiltMesh,
    kind: forgeax_modeling_kernel::geometry::layout::AttributeKind,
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
        (x as f64 * 1e7).round() as i64,
        (y as f64 * 1e7).round() as i64,
        (z as f64 * 1e7).round() as i64,
    )
}

fn l2(a: [f32; 3], b: [f32; 3]) -> f64 {
    let dx = a[0] as f64 - b[0] as f64;
    let dy = a[1] as f64 - b[1] as f64;
    let dz = a[2] as f64 - b[2] as f64;
    (dx * dx + dy * dy + dz * dz).sqrt()
}

fn normal_sets_by_pos(positions: &[f32], normals: &[f32]) -> BTreeMap<(i64, i64, i64), Vec<[f32; 3]>> {
    let mut map: BTreeMap<(i64, i64, i64), Vec<[f32; 3]>> = BTreeMap::new();
    for i in 0..(positions.len() / 3) {
        let k = pos_key(positions[i * 3], positions[i * 3 + 1], positions[i * 3 + 2]);
        map.entry(k)
            .or_default()
            .push([normals[i * 3], normals[i * 3 + 1], normals[i * 3 + 2]]);
    }
    map
}

fn hausdorff_normals(
    pos_a: &[f32],
    norm_a: &[f32],
    pos_b: &[f32],
    norm_b: &[f32],
) -> f64 {
    let ma = normal_sets_by_pos(pos_a, norm_a);
    let mb = normal_sets_by_pos(pos_b, norm_b);
    assert_eq!(ma.len(), mb.len(), "position set mismatch");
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

fn make_u_shape_mesh() -> EditMesh {
    let mut m = EditMesh::new();
    let pts = [
        [0.0, 0.0],
        [3.0, 0.0],
        [3.0, 3.0],
        [2.0, 3.0],
        [2.0, 1.0],
        [1.0, 1.0],
        [1.0, 3.0],
        [0.0, 3.0],
    ];
    append_extrude2d(&mut m, &pts, &[8], 1.0, 1, Attribution::default()).unwrap();
    let faces = m.faces();
    project_uv(&mut m, &faces, ProjectionMode::Box, 0, 1.0, CornerChannelKind::Uv0).unwrap();
    m
}

fn u_cap_area_and_inversions(positions: &[f32], indices: &[u32]) -> (f64, usize) {
    let mut abs_area = 0.0f64;
    let mut inversions = 0usize;
    for tri in indices.chunks_exact(3) {
        let p = |idx: u32| -> [f64; 3] {
            let o = idx as usize * 3;
            [
                positions[o] as f64,
                positions[o + 1] as f64,
                positions[o + 2] as f64,
            ]
        };
        let a = p(tri[0]);
        let b = p(tri[1]);
        let c = p(tri[2]);
        if (a[2] - 1.0).abs() < 1e-5 && (b[2] - 1.0).abs() < 1e-5 && (c[2] - 1.0).abs() < 1e-5 {
            let e1 = sub(b, a);
            let e2 = sub(c, a);
            let signed_z = 0.5 * (e1[0] * e2[1] - e1[1] * e2[0]);
            abs_area += signed_z.abs();
            if signed_z < -1e-9 {
                inversions += 1;
            }
        }
    }
    (abs_area, inversions)
}

#[test]
fn u_cap_concave_face_has_area_7_and_zero_inversions_across_all_modes() {
    let mut mesh = make_u_shape_mesh();
    let modes = [
        NormalMode {
            shading: NormalShading::Flat,
            split: None,
            sharp_angle_deg: None,
        },
        NormalMode {
            shading: NormalShading::Smooth,
            split: None,
            sharp_angle_deg: None,
        },
        NormalMode {
            shading: NormalShading::Weighted {
                bevel_borrow: None,
                face_weight: BTreeMap::new(),
            },
            split: None,
            sharp_angle_deg: None,
        },
    ];
    for mode in modes {
        let opts = ExportMeshOptions {
            normals: mode,
            ..Default::default()
        };
        let built = export_mesh_to_built(&mesh, &opts, OutputMode::Separate, MissingUvPolicy::Error)
            .unwrap();
        let pos = read_f32_channel(
            &built,
            forgeax_modeling_kernel::geometry::layout::AttributeKind::Position,
        );
        let idx = read_indices(&built);
        let (area, inversions) = u_cap_area_and_inversions(&pos, &idx);
        assert!((area - 7.0).abs() < 1e-5, "expected cap area 7, got {area}");
        assert_eq!(inversions, 0, "expected 0 inverted cap triangles");
    }

    // Legacy EditMesh::build_render_mesh delegates to the same authoritative exporter.
    let direct = mesh.build_render_mesh(OutputMode::Separate).unwrap();
    let pos = read_f32_channel(
        direct,
        forgeax_modeling_kernel::geometry::layout::AttributeKind::Position,
    );
    let idx = read_indices(direct);
    let (area, inversions) = u_cap_area_and_inversions(&pos, &idx);
    assert!((area - 7.0).abs() < 1e-5, "direct build_render_mesh cap area {area}");
    assert_eq!(inversions, 0, "direct build_render_mesh inverted cap triangles");
}

#[test]
fn torus_and_beveled_box_match_export_mesh_and_built_exporter() {
    let mut torus = EditMesh::new();
    append_torus(&mut torus, 0.013, 0.0012, 24, 8, 360.0, [0.0; 3], Attribution::default())
        .unwrap();
    let tf = torus.faces();
    project_uv(&mut torus, &tf, ProjectionMode::Box, 0, 1.0, CornerChannelKind::Uv0).unwrap();

    let mut beveled = EditMesh::new();
    append_box(&mut beveled, [1.0, 1.0, 1.0], [1, 1, 1], [0.0; 3], Attribution::default())
        .unwrap();
    let edges = resolve_dir_edges(&beveled, DIR_ALL | DIR_SHARP_ONLY, 15.0, 25.0).unwrap();
    bevel_full(
        &mut beveled,
        &edges,
        &BevelFullOptions {
            width: 0.08,
            segments: 2,
            material: None,
            tolerance: 1e-6,
            per_edge: BTreeMap::new(),
        },
        Attribution::default(),
    )
    .unwrap();
    let bf = beveled.faces();
    project_uv(&mut beveled, &bf, ProjectionMode::Box, 0, 1.0, CornerChannelKind::Uv0).unwrap();

    let modes = [
        NormalMode {
            shading: NormalShading::Flat,
            split: None,
            sharp_angle_deg: None,
        },
        NormalMode {
            shading: NormalShading::Smooth,
            split: None,
            sharp_angle_deg: None,
        },
        NormalMode {
            shading: NormalShading::Weighted {
                bevel_borrow: None,
                face_weight: BTreeMap::new(),
            },
            split: None,
            sharp_angle_deg: None,
        },
        NormalMode {
            shading: NormalShading::Weighted {
                bevel_borrow: Some(35.0),
                face_weight: BTreeMap::new(),
            },
            split: None,
            sharp_angle_deg: None,
        },
        NormalMode {
            shading: NormalShading::AutoSmooth { angle: 36.0 },
            split: None,
            sharp_angle_deg: None,
        },
    ];
    for (name, mesh) in [("torus", &torus), ("beveled_box", &beveled)] {
        for mode in &modes {
            let opts = ExportMeshOptions {
                normals: mode.clone(),
                ..Default::default()
            };
            let legacy = export_mesh(mesh, &opts).unwrap();
            let built = export_mesh_to_built(
                mesh,
                &opts,
                OutputMode::Separate,
                MissingUvPolicy::Error,
            )
            .unwrap();
            let b_pos = read_f32_channel(
                &built,
                forgeax_modeling_kernel::geometry::layout::AttributeKind::Position,
            );
            let b_norm = read_f32_channel(
                &built,
                forgeax_modeling_kernel::geometry::layout::AttributeKind::Normal,
            );
            let h = hausdorff_normals(&legacy.positions, &legacy.normals, &b_pos, &b_norm);
            assert!(h <= 1e-5, "{name} mode {mode:?} Hausdorff L2 {h} > 1e-5");
            assert_eq!(legacy.vertex_count, built.vertex_count);
            assert_eq!(legacy.indices_u32, read_indices(&built));
        }
    }
}

#[test]
fn smooth_across_unifies_uv_epsilon_and_flat_with_normal_groups() {
    let mut m = EditMesh::new();
    let v0 = m.add_vertex(0.0, 0.0, 0.0).unwrap();
    let v1 = m.add_vertex(1.0, 0.0, 0.0).unwrap();
    let v2 = m.add_vertex(1.0, 1.0, 0.0).unwrap();
    let v3 = m.add_vertex(0.0, 1.0, 0.0).unwrap();
    let v4 = m.add_vertex(1.0, 0.0, 1.0).unwrap();
    let v5 = m.add_vertex(0.0, 0.0, 1.0).unwrap();
    let f0 = m.add_face(&[v0, v1, v2, v3], 0).unwrap();
    let f1 = m.add_face(&[v1, v0, v5, v4], 0).unwrap();
    let shared = m.find_half(v0, v1) >> 1;
    m.e_flags[shared as usize] = EDGE_SHARP;

    // Assign UV0 continuous within 5e-7 (< UV_EPSILON 1e-6) but NOT bitwise equal.
    for h in m.face_halves(f0) {
        let p = m.position(m.h_vert[h as usize]);
        m.set_corner(CornerChannelKind::Uv0, h, &[p[0] as f32, p[1] as f32]);
    }
    for h in m.face_halves(f1) {
        let v = m.h_vert[h as usize];
        let p = m.position(v);
        let eps = if v == v0 || v == v1 { 5e-7f32 } else { 0.0 };
        m.set_corner(CornerChannelKind::Uv0, h, &[p[0] as f32 + eps, (p[1] - p[2]) as f32]);
    }

    let flat_seams = NormalMode {
        shading: NormalShading::Flat,
        split: Some(NormalSplit::Seams),
        sharp_angle_deg: None,
    };
    assert!(!smooth_across(&m, shared, &flat_seams));

    let smooth_seams = NormalMode {
        shading: NormalShading::AutoSmooth { angle: 30.0 },
        split: Some(NormalSplit::Seams),
        sharp_angle_deg: None,
    };
    assert!(smooth_across(&m, shared, &smooth_seams));
    let out = export_mesh(
        &m,
        &ExportMeshOptions {
            normals: smooth_seams.clone(),
            ..Default::default()
        },
    )
    .unwrap();
    // Vertices stay split in SplitVertexTable because exact UV bits differ by 5e-7,
    // yet both corners at v0 and v1 share the unified normal group (averaged normal).
    assert_eq!(out.vertex_count, 8);
    let expected_avg = [0.0, std::f64::consts::FRAC_1_SQRT_2, std::f64::consts::FRAC_1_SQRT_2];
    for i in 0..8 {
        let p = [out.positions[i * 3], out.positions[i * 3 + 1], out.positions[i * 3 + 2]];
        if p[1] == 0.0 && p[2] == 0.0 {
            let n = [out.normals[i * 3] as f64, out.normals[i * 3 + 1] as f64, out.normals[i * 3 + 2] as f64];
            assert!(dot(n, expected_avg) > 0.999, "expected unified normal at {p:?}, got {n:?}");
        }
    }

    // UV gap of 2e-6 (> UV_EPSILON 1e-6) must NOT smooth across.
    for h in m.face_halves(f1) {
        let v = m.h_vert[h as usize];
        let p = m.position(v);
        let eps = if v == v0 || v == v1 { 2e-6f32 } else { 0.0 };
        m.set_corner(CornerChannelKind::Uv0, h, &[p[0] as f32 + eps, (p[1] - p[2]) as f32]);
    }
    assert!(!smooth_across(&m, shared, &smooth_seams));
    let split_out = export_mesh(
        &m,
        &ExportMeshOptions {
            normals: smooth_seams,
            ..Default::default()
        },
    )
    .unwrap();
    for i in 0..8 {
        let p = [
            split_out.positions[i * 3],
            split_out.positions[i * 3 + 1],
            split_out.positions[i * 3 + 2],
        ];
        if p[1] == 0.0 && p[2] == 0.0 {
            let n = [
                split_out.normals[i * 3] as f64,
                split_out.normals[i * 3 + 1] as f64,
                split_out.normals[i * 3 + 2] as f64,
            ];
            assert!(dot(n, expected_avg) < 0.8, "expected split normal at {p:?}, got {n:?}");
        }
    }
}

#[test]
fn disconnected_fan_finite_crease_mirrored_uv_and_u32_indices() {
    // 1. Disconnected fan: two triangles touching ONLY at shared vertex v0 (no shared edge).
    let mut fan = EditMesh::new();
    let v0 = fan.add_vertex(0.0, 0.0, 0.0).unwrap();
    let v1 = fan.add_vertex(1.0, 0.0, 0.0).unwrap();
    let v2 = fan.add_vertex(0.0, 1.0, 0.0).unwrap();
    let v3 = fan.add_vertex(-1.0, 0.0, 0.0).unwrap();
    let v4 = fan.add_vertex(0.0, 0.0, 1.0).unwrap();
    let fa = fan.add_face(&[v0, v1, v2], 0).unwrap();
    let fb = fan.add_face(&[v0, v3, v4], 0).unwrap();
    let all = fan.faces();
    project_uv(&mut fan, &all, ProjectionMode::Box, 0, 1.0, CornerChannelKind::Uv0).unwrap();
    let fan_built = export_mesh_to_built(
        &fan,
        &ExportMeshOptions {
            normals: NormalMode {
                shading: NormalShading::Smooth,
                split: None,
                sharp_angle_deg: None,
            },
            ..Default::default()
        },
        OutputMode::Separate,
        MissingUvPolicy::Error,
    )
    .unwrap();
    assert_eq!(fan_built.vertex_count, 6);
    let pos = read_f32_channel(
        &fan_built,
        forgeax_modeling_kernel::geometry::layout::AttributeKind::Position,
    );
    let nrm = read_f32_channel(
        &fan_built,
        forgeax_modeling_kernel::geometry::layout::AttributeKind::Normal,
    );
    let nfa = face_normal(&fan, fa);
    let nfb = face_normal(&fan, fb);
    for i in 0..6 {
        let nv = [nrm[i * 3] as f64, nrm[i * 3 + 1] as f64, nrm[i * 3 + 2] as f64];
        let p = [pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]];
        if p == [0.0, 0.0, 0.0] {
            assert!(dot(nv, nfa) > 0.999 || dot(nv, nfb) > 0.999);
        }
    }

    // 2. Finite crease stays smooth; plain/infinite EDGE_SHARP splits.
    let mut hinge = EditMesh::new();
    let h0 = hinge.add_vertex(0.0, 0.0, 0.0).unwrap();
    let h1 = hinge.add_vertex(1.0, 0.0, 0.0).unwrap();
    let h2 = hinge.add_vertex(1.0, 1.0, 0.0).unwrap();
    let h3 = hinge.add_vertex(0.0, 1.0, 0.0).unwrap();
    let h4 = hinge.add_vertex(1.0, 0.0, 1.0).unwrap();
    let h5 = hinge.add_vertex(0.0, 0.0, 1.0).unwrap();
    let f0 = hinge.add_face(&[h0, h1, h2, h3], 0).unwrap();
    let f1 = hinge.add_face(&[h1, h0, h5, h4], 0).unwrap();
    let e = hinge.find_half(h0, h1) >> 1;
    for h in hinge.face_halves(f0) {
        let p = hinge.position(hinge.h_vert[h as usize]);
        hinge.set_corner(CornerChannelKind::Uv0, h, &[p[0] as f32, p[1] as f32]);
    }
    for h in hinge.face_halves(f1) {
        let p = hinge.position(hinge.h_vert[h as usize]);
        hinge.set_corner(CornerChannelKind::Uv0, h, &[p[0] as f32, (p[1] - p[2]) as f32]);
    }
    hinge.e_flags[e as usize] = with_crease(0, 2.0);
    let smooth_opts = ExportMeshOptions {
        normals: NormalMode {
            shading: NormalShading::Smooth,
            split: None,
            sharp_angle_deg: None,
        },
        ..Default::default()
    };
    let finite_out = export_mesh_to_built(&hinge, &smooth_opts, OutputMode::Separate, MissingUvPolicy::Error).unwrap();
    assert_eq!(finite_out.vertex_count, 6);
    hinge.e_flags[e as usize] = EDGE_SHARP;
    let sharp_out = export_mesh_to_built(&hinge, &smooth_opts, OutputMode::Separate, MissingUvPolicy::Error).unwrap();
    assert_eq!(sharp_out.vertex_count, 8);

    // 3. Mirrored UV chirality splits shared edge vertices even when UVs agree.
    let mut mirror_uv = EditMesh::new();
    let m0 = mirror_uv.add_vertex(0.0, 0.0, 0.0).unwrap();
    let m1 = mirror_uv.add_vertex(1.0, 0.0, 0.0).unwrap();
    let m2 = mirror_uv.add_vertex(0.5, 1.0, 0.0).unwrap();
    let m3 = mirror_uv.add_vertex(0.5, -1.0, 0.0).unwrap();
    let mf0 = mirror_uv.add_face(&[m0, m1, m2], 0).unwrap();
    let mf1 = mirror_uv.add_face(&[m1, m0, m3], 0).unwrap();
    for (h, uv) in mirror_uv
        .face_halves(mf0)
        .into_iter()
        .zip([[0.0, 0.0], [1.0, 0.0], [0.5, 1.0]])
    {
        mirror_uv.set_corner(CornerChannelKind::Uv0, h, &uv);
    }
    // Folded onto the same UV half-plane -> opposite UV chirality.
    for (h, uv) in mirror_uv
        .face_halves(mf1)
        .into_iter()
        .zip([[1.0, 0.0], [0.0, 0.0], [0.5, 1.0]])
    {
        mirror_uv.set_corner(CornerChannelKind::Uv0, h, &uv);
    }
    let mir_out = export_mesh_to_built(
        &mirror_uv,
        &smooth_opts,
        OutputMode::Separate,
        MissingUvPolicy::Error,
    )
    .unwrap();
    assert_eq!(mir_out.vertex_count, 6);

    // 4. 32-bit index upgrade above 65,535 vertices.
    let mut big = EditMesh::new();
    append_box(&mut big, [1.0, 1.0, 1.0], [74, 74, 74], [0.0; 3], Attribution::default()).unwrap();
    let big_faces = big.faces();
    project_uv(&mut big, &big_faces, ProjectionMode::Box, 0, 1.0, CornerChannelKind::Uv0).unwrap();
    let big_out = export_mesh_to_built(
        &big,
        &ExportMeshOptions {
            normals: NormalMode {
                shading: NormalShading::Flat,
                split: None,
                sharp_angle_deg: None,
            },
            ..Default::default()
        },
        OutputMode::Interleaved,
        MissingUvPolicy::Error,
    )
    .unwrap();
    assert!(big_out.vertex_count > 65_535);
    assert!(matches!(big_out.indices, IndexOutput::U32(_)));
}

#[test]
fn missing_uv_policy_and_live_material_slots_hold() {
    let mut plain = EditMesh::new();
    append_box(&mut plain, [1.0, 1.0, 1.0], [1, 1, 1], [0.0; 3], Attribution::default()).unwrap();
    let faces = plain.faces();
    set_material_faces(&mut plain, &faces, "alloy").unwrap();

    // Strict mode rejects missing UV0.
    let strict_err = export_mesh_to_built(
        &plain,
        &ExportMeshOptions::default(),
        OutputMode::Interleaved,
        MissingUvPolicy::Error,
    );
    assert!(strict_err.is_err());

    // Solid AutoUnwrap succeeds with info diagnostic and leaves source mesh unmutated.
    let built = export_mesh_to_built(
        &plain,
        &ExportMeshOptions::default(),
        OutputMode::Interleaved,
        MissingUvPolicy::AutoUnwrap,
    )
    .unwrap();
    assert!(built
        .diagnostics
        .iter()
        .any(|d| d.contains("auto-unwrapped-missing-uv0")));
    assert!(plain.channels[CornerChannelKind::Uv0 as usize].is_none());
    assert_eq!(used_material_names(&plain), vec!["alloy"]);
    assert_eq!(built.material_slots, vec!["alloy"]);

    // Mixed missing UV0: AutoUnwrap non-destructively box-projects only the missing faces
    // while keeping face 0's authored UVs intact and emitting an info diagnostic.
    project_uv(&mut plain, &[faces[0]], ProjectionMode::Box, 0, 1.0, CornerChannelKind::Uv0)
        .unwrap();
    let authored_f0: Vec<[f32; 2]> = plain
        .face_halves(faces[0])
        .into_iter()
        .map(|h| {
            let u = plain.corner(CornerChannelKind::Uv0, h).unwrap();
            [u[0], u[1]]
        })
        .collect();
    let mixed_built = export_mesh_to_built(
        &plain,
        &ExportMeshOptions::default(),
        OutputMode::Interleaved,
        MissingUvPolicy::AutoUnwrap,
    )
    .expect("AutoUnwrap must fill partial missing uv0");
    assert!(mixed_built
        .diagnostics
        .iter()
        .any(|d| d.contains("auto-projected-missing-uv0") && d.contains("\"missingFaces\":5")));
    // Source mesh stays unmutated.
    assert!(plain
        .face_halves(faces[1])
        .into_iter()
        .all(|h| plain.corner(CornerChannelKind::Uv0, h).is_none()));
    // Authored face 0 UVs remain untouched verbatim.
    let after_f0: Vec<[f32; 2]> = plain
        .face_halves(faces[0])
        .into_iter()
        .map(|h| {
            let u = plain.corner(CornerChannelKind::Uv0, h).unwrap();
            [u[0], u[1]]
        })
        .collect();
    assert_eq!(after_f0, authored_f0);

    // Strict Error policy still rejects mixed missing UV0 with exact count.
    let mixed_err = export_mesh_to_built(
        &plain,
        &ExportMeshOptions::default(),
        OutputMode::Interleaved,
        MissingUvPolicy::Error,
    )
    .err()
    .expect("strict Error policy must reject mixed missing uv0");
    assert_eq!(mixed_err.code, "model-precondition");
    assert!(mixed_err.detail_json.contains("\"missingFaces\":5"));
    assert!(mixed_err.detail_json.contains("\"firstFace\":"));
}

#[test]
fn revolve_emits_metric_uv_and_preserves_across_bevel_export() {
    let mut mesh = EditMesh::new();
    let profile = [
        [0.0, 0.0],
        [0.3, 0.0],
        [0.25, 0.2],
        [0.2, 0.4],
        [0.0, 0.4],
    ];
    let faces = append_revolve(&mut mesh, &profile, 24, 360.0, Attribution::default()).unwrap();
    assert!(!faces.is_empty());
    // Every face of append_revolve already carries finite metric cylindrical / cap uv0.
    for &f in &faces {
        for h in mesh.face_halves(f) {
            let uv = mesh
                .corner(CornerChannelKind::Uv0, h)
                .expect("revolve face must emit uv0");
            assert!(uv[0].is_finite() && uv[1].is_finite());
        }
    }
    // Verify strict Error export succeeds directly on append_revolve without manual unwrap.
    let strict = export_mesh_to_built(
        &mesh,
        &ExportMeshOptions::default(),
        OutputMode::Interleaved,
        MissingUvPolicy::Error,
    )
    .expect("revolve must export in strict mode with default cylindrical UVs");
    assert!(strict.diagnostics.iter().all(|d| !d.contains("missing-uv0")));

    // Clearing uv0 on one cap simulates a topology edit leaving partial missing UVs:
    // AutoUnwrap must fill only that face and preserve cylindrical UVs elsewhere.
    let side_face = faces[0];
    let orig_side_uv: Vec<[f32; 2]> = mesh
        .face_halves(side_face)
        .into_iter()
        .map(|h| {
            let u = mesh.corner(CornerChannelKind::Uv0, h).unwrap();
            [u[0], u[1]]
        })
        .collect();
    let cleared_face = *faces.last().unwrap();
    let cleared_halves = mesh.face_halves(cleared_face);
    if let Some(ch) = mesh.channels[CornerChannelKind::Uv0 as usize].as_mut() {
        for h in cleared_halves {
            ch.set[h as usize] = 0;
        }
    }
    let repaired = export_mesh_to_built(
        &mesh,
        &ExportMeshOptions::default(),
        OutputMode::Separate,
        MissingUvPolicy::AutoUnwrap,
    )
    .expect("AutoUnwrap must repair partial missing uv0 on revolved mesh");
    assert!(repaired
        .diagnostics
        .iter()
        .any(|d| d.contains("auto-projected-missing-uv0") && d.contains("\"missingFaces\":1")));
    // Verify untouched side_face UV coordinates appear verbatim in exported UVs.
    let exported_uv = read_f32_channel(&repaired, forgeax_modeling_kernel::geometry::layout::AttributeKind::Uv);
    for uv in orig_side_uv {
        let found = exported_uv
            .chunks_exact(2)
            .any(|p| (p[0] - uv[0]).abs() < 1e-6 && (p[1] - uv[1]).abs() < 1e-6);
        assert!(found, "expected untouched cylindrical uv {uv:?} in exported mesh");
    }
}
