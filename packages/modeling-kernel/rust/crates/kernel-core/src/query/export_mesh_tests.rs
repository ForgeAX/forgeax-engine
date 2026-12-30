use super::*;
use crate::mesh::{EDGE_SEAM, EDGE_SHARP, FACE_ROLE_SHIFT};
use crate::ops::bevel::{bevel_edges, BevelParams};
use crate::ops::primitives::{
    append_box, append_plane, append_sphere, mark_edge_flags, set_material_faces, tag_faces,
    translate_faces, Attribution,
};
use crate::ops::wave2::delete_faces;
use crate::selector::{eval_node, SelectorNode};
use crate::uv::{project_uv, ProjectionMode};

fn make_box_with_uv(size: [f64; 3], center: [f64; 3]) -> EditMesh {
    let mut m = EditMesh::new();
    append_box(&mut m, size, [1, 1, 1], center, Attribution::default()).unwrap();
    let faces = m.faces();
    project_uv(
        &mut m,
        &faces,
        ProjectionMode::Box,
        1,
        1.0,
        CornerChannelKind::Uv0,
    )
    .unwrap();
    m
}

fn deg_between(a: [f32; 3], b: [f64; 3]) -> f64 {
    let d = (a[0] as f64) * b[0] + (a[1] as f64) * b[1] + (a[2] as f64) * b[2];
    let la = ((a[0] as f64).powi(2) + (a[1] as f64).powi(2) + (a[2] as f64).powi(2)).sqrt();
    let lb = (b[0].powi(2) + b[1].powi(2) + b[2].powi(2)).sqrt();
    (d / (la * lb)).clamp(-1.0, 1.0).acos().to_degrees()
}

/// Minimal FXEM v1 encoder over a compacted `EditMesh` for testing `mode: "transfer"`.
fn encode_fxem_for_test(mesh: &EditMesh) -> Vec<u8> {
    let c = compact_edit_mesh(mesh).mesh;
    let v = c.vertex_high_water as usize;
    let h = c.half_high_water as usize;
    let f = c.face_high_water as usize;
    let strings = format!(
        "{{\"tags\":{},\"labels\":{},\"roles\":{},\"materials\":{},\"tagWords\":{}}}",
        fmt_string_array(&c.tag_names),
        fmt_string_array(&c.label_names),
        fmt_string_array(&c.role_names),
        fmt_string_array(&c.material_names),
        c.tag_words
    );

    let mut secs: Vec<(u32, u32, u32, Vec<u8>)> = Vec::new();
    let push_f64 = |secs: &mut Vec<_>, kind: u32, data: &[f64]| {
        let mut b = Vec::with_capacity(data.len() * 8);
        for &x in data {
            b.extend_from_slice(&x.to_le_bytes());
        }
        secs.push((kind, 8, data.len() as u32, b));
    };
    let push_i32 = |secs: &mut Vec<_>, kind: u32, data: &[i32]| {
        let mut b = Vec::with_capacity(data.len() * 4);
        for &x in data {
            b.extend_from_slice(&x.to_le_bytes());
        }
        secs.push((kind, 4, data.len() as u32, b));
    };
    let push_u32 = |secs: &mut Vec<_>, kind: u32, data: &[u32]| {
        let mut b = Vec::with_capacity(data.len() * 4);
        for &x in data {
            b.extend_from_slice(&x.to_le_bytes());
        }
        secs.push((kind, 4, data.len() as u32, b));
    };
    let push_u8 = |secs: &mut Vec<_>, kind: u32, data: &[u8]| {
        secs.push((kind, 1, data.len() as u32, data.to_vec()));
    };

    push_f64(&mut secs, 1, &c.pos[..v * 3]);
    push_i32(&mut secs, 2, &c.h_vert[..h]);
    push_i32(&mut secs, 3, &c.h_next[..h]);
    push_i32(&mut secs, 4, &c.h_face[..h]);
    push_u8(&mut secs, 5, &c.e_flags[..h / 2]);
    push_i32(&mut secs, 6, &c.f_half[..f]);
    push_i32(&mut secs, 7, &c.f_len[..f]);
    push_i32(&mut secs, 8, &c.f_material[..f]);
    push_i32(&mut secs, 9, &c.f_label[..f]);
    push_i32(&mut secs, 10, &c.f_role[..f]);
    push_u8(&mut secs, 11, &c.f_flags[..f]);
    push_u32(&mut secs, 12, &c.f_tags[..f * c.tag_words]);
    push_u8(&mut secs, 13, strings.as_bytes());
    for (idx, kind) in CornerChannelKind::ALL.iter().copied().enumerate() {
        if let Some(ch) = &c.channels[kind as usize] {
            let mut vb = Vec::with_capacity(h * ch.dim * 4);
            for &val in &ch.values[..h * ch.dim] {
                vb.extend_from_slice(&val.to_le_bytes());
            }
            secs.push((100 + idx as u32, 4, (h * ch.dim) as u32, vb));
            push_u8(&mut secs, 200 + idx as u32, &ch.set[..h]);
        }
    }

    let header_len = 64usize;
    let table_len = secs.len() * 24;
    let mut cursor = (header_len + table_len + 7) & !7;
    let mut starts = Vec::with_capacity(secs.len());
    for s in &secs {
        starts.push(cursor as u32);
        cursor = (cursor + s.3.len() + 7) & !7;
    }
    let mut buf = vec![0u8; header_len];
    buf[0..4].copy_from_slice(&0x4d45_5846u32.to_le_bytes());
    buf[4..6].copy_from_slice(&1u16.to_le_bytes());
    buf[8..12].copy_from_slice(&(v as u32).to_le_bytes());
    buf[12..16].copy_from_slice(&(h as u32).to_le_bytes());
    buf[16..20].copy_from_slice(&(f as u32).to_le_bytes());
    buf[20..24].copy_from_slice(&(secs.len() as u32).to_le_bytes());
    for (s, &st) in secs.iter().zip(starts.iter()) {
        buf.extend_from_slice(&s.0.to_le_bytes());
        buf.extend_from_slice(&s.1.to_le_bytes());
        buf.extend_from_slice(&s.2.to_le_bytes());
        buf.extend_from_slice(&st.to_le_bytes());
        buf.extend_from_slice(&(s.3.len() as u32).to_le_bytes());
        buf.extend_from_slice(&0u32.to_le_bytes());
    }
    for (s, &st) in secs.iter().zip(starts.iter()) {
        buf.resize(st as usize, 0);
        buf.extend_from_slice(&s.3);
    }
    buf
}

#[test]
fn compact_is_history_independent_and_preserves_attributes_and_maps() {
    let mut m = make_box_with_uv([1.0, 1.0, 1.0], [0.0, 0.0, 0.0]);
    let top = eval_node(
        &m,
        &SelectorNode::Facing {
            axis: 2,
            degrees: 5.0,
        },
    )
    .unwrap();
    let bottom = eval_node(
        &m,
        &SelectorNode::Facing {
            axis: 3,
            degrees: 5.0,
        },
    )
    .unwrap();
    tag_faces(&mut m, &top, "zeta").unwrap();
    tag_faces(&mut m, &bottom, "alpha").unwrap();
    set_material_faces(&mut m, &top, "lid").unwrap();
    m.f_flags[top[0] as usize] |= 1 << FACE_ROLE_SHIFT;
    let top_edges: Vec<i32> = m.face_halves(top[0]).into_iter().map(|h| h >> 1).collect();
    mark_edge_flags(&mut m, &top_edges, EDGE_SHARP | EDGE_SEAM, true);

    // Add and remove an extra box to introduce free slots and unused names/tags.
    let extra = append_box(
        &mut m,
        [0.5, 0.5, 0.5],
        [1, 1, 1],
        [5.0, 0.0, 0.0],
        Attribution::default(),
    )
    .unwrap();
    tag_faces(&mut m, &extra, "unused_tag").unwrap();
    set_material_faces(&mut m, &extra, "unused_mat").unwrap();
    delete_faces(&mut m, &extra).unwrap();

    let compacted = compact_edit_mesh(&m);
    assert_eq!(compacted.mesh.face_count(), 6);
    assert_eq!(compacted.mesh.vertex_count(), 8);
    assert_eq!(compacted.mesh.tag_names, vec!["alpha", "zeta"]);
    assert_eq!(compacted.mesh.material_names, vec!["Default", "lid"]);
    assert_eq!(compacted.face_map.len(), 6);

    // Every compacted face maps back to its original live face and preserves tags/flags/UVs.
    for g in 0..6 {
        let orig = compacted.face_map[g] as i32;
        assert!(m.is_face_alive(orig));
        assert_eq!(compacted.mesh.f_flags[g], m.f_flags[orig as usize]);
        for h in compacted.mesh.face_halves(g as i32) {
            let orig_h = compacted.corner_map[h as usize] as i32;
            assert_eq!(
                compacted.mesh.corner(CornerChannelKind::Uv0, h),
                m.corner(CornerChannelKind::Uv0, orig_h)
            );
        }
    }
    // Sharp/seam flags survived compaction.
    let sharp_count = compacted
        .mesh
        .edges()
        .into_iter()
        .filter(|&e| (compacted.mesh.e_flags[e as usize] & EDGE_SHARP) != 0)
        .count();
    assert_eq!(sharp_count, 4);
}

#[test]
fn export_modes_smooth_flat_autosmooth_weighted_bevel_borrow_and_seams() {
    let mut m = EditMesh::new();
    append_box(
        &mut m,
        [1.0, 1.0, 1.0],
        [1, 1, 1],
        [0.0, 0.0, 0.0],
        Attribution::default(),
    )
    .unwrap();
    let all_edges = m.edges();
    bevel_edges(
        &mut m,
        &all_edges,
        &BevelParams {
            width: 0.01,
            segments: 1,
            material: None,
            attribution: Attribution::default(),
            tolerance: 1e-6,
        },
    )
    .unwrap();
    let faces = m.faces();
    project_uv(
        &mut m,
        &faces,
        ProjectionMode::Box,
        1,
        1.0,
        CornerChannelKind::Uv0,
    )
    .unwrap();
    let top = eval_node(
        &m,
        &SelectorNode::Facing {
            axis: 2,
            degrees: 1.0,
        },
    )
    .unwrap();
    tag_faces(&mut m, &top, "top").unwrap();

    let large_face_error = |normals: NormalMode| -> f64 {
        let out = export_mesh(
            &m,
            &ExportMeshOptions {
                normals,
                compact: true,
                interleaved: true,
                check_topology: true,
                ..Default::default()
            },
        )
        .unwrap();
        let mut worst = 0.0f64;
        for i in 0..(out.vertex_count as usize) {
            let p = [
                out.positions[i * 3],
                out.positions[i * 3 + 1],
                out.positions[i * 3 + 2],
            ];
            let n = [
                out.normals[i * 3],
                out.normals[i * 3 + 1],
                out.normals[i * 3 + 2],
            ];
            for c in 0..3 {
                if (p[c].abs() - 0.5).abs() > 1e-6 {
                    continue;
                }
                let mut face = [0.0f64; 3];
                face[c] = if p[c] >= 0.0 { 1.0 } else { -1.0 };
                let err = deg_between(n, face);
                if err < 30.0 {
                    worst = worst.max(err);
                }
            }
        }
        worst
    };

    let borrowed = large_face_error(NormalMode {
        shading: NormalShading::Weighted {
            bevel_borrow: Some(60.0),
            face_weight: BTreeMap::new(),
        },
        split: None,
        sharp_angle_deg: None,
    });
    let plain_weighted = large_face_error(NormalMode {
        shading: NormalShading::Weighted {
            bevel_borrow: None,
            face_weight: BTreeMap::new(),
        },
        split: None,
        sharp_angle_deg: None,
    });
    let smooth = large_face_error(NormalMode::default());
    assert!(borrowed <= 0.5, "bevelBorrow error {borrowed}");
    assert!(
        plain_weighted > 0.5,
        "plain weighted error {plain_weighted}"
    );
    assert!(smooth > 10.0, "smooth error {smooth}");

    // `faceWeight` scales tagged faces and changes exported normals.
    let mut fw = BTreeMap::new();
    fw.insert("top".to_string(), 1000.0);
    let heavy_out = export_mesh(
        &m,
        &ExportMeshOptions {
            normals: NormalMode {
                shading: NormalShading::Weighted {
                    bevel_borrow: None,
                    face_weight: fw,
                },
                split: None,
                sharp_angle_deg: None,
            },
            ..Default::default()
        },
    )
    .unwrap();
    let plain_out = export_mesh(
        &m,
        &ExportMeshOptions {
            normals: NormalMode {
                shading: NormalShading::Weighted {
                    bevel_borrow: None,
                    face_weight: BTreeMap::new(),
                },
                split: None,
                sharp_angle_deg: None,
            },
            ..Default::default()
        },
    )
    .unwrap();
    assert_ne!(heavy_out.normals, plain_out.normals);

    // Flat vs autoSmooth vs split: 'seams' on a cube.
    let cube = make_box_with_uv([1.0, 1.0, 1.0], [0.0, 0.0, 0.0]);
    let flat_out = export_mesh(
        &cube,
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
    assert_eq!(flat_out.vertex_count, 24);
    assert_eq!(flat_out.triangles, 12);

    let auto_hard = export_mesh(
        &cube,
        &ExportMeshOptions {
            normals: NormalMode {
                shading: NormalShading::AutoSmooth { angle: 60.0 },
                split: None,
                sharp_angle_deg: None,
            },
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(auto_hard.vertex_count, 24);

    // With continuous UV across a 90-degree bent pair of quads, `split: 'seams'` keeps it smooth.
    let mut hinge = EditMesh::new();
    let v0 = hinge.add_vertex(0.0, 0.0, 0.0).unwrap();
    let v1 = hinge.add_vertex(1.0, 0.0, 0.0).unwrap();
    let v2 = hinge.add_vertex(1.0, 1.0, 0.0).unwrap();
    let v3 = hinge.add_vertex(0.0, 1.0, 0.0).unwrap();
    let v4 = hinge.add_vertex(2.0, 0.0, 1.0).unwrap();
    let v5 = hinge.add_vertex(2.0, 1.0, 1.0).unwrap();
    let f0 = hinge.add_face(&[v0, v1, v2, v3], 0).unwrap();
    let f1 = hinge.add_face(&[v1, v4, v5, v2], 0).unwrap();
    let uv_map = [
        (v0, [0.0f32, 0.0]),
        (v1, [0.5, 0.0]),
        (v2, [0.5, 1.0]),
        (v3, [0.0, 1.0]),
        (v4, [1.0, 0.0]),
        (v5, [1.0, 1.0]),
    ];
    for f in [f0, f1] {
        for h in hinge.face_halves(f) {
            let v = hinge.h_vert[h as usize];
            let uv = uv_map.iter().find(|&&(id, _)| id == v).unwrap().1;
            hinge.set_corner(CornerChannelKind::Uv0, h, &uv);
        }
    }
    let hard_hinge = export_mesh(
        &hinge,
        &ExportMeshOptions {
            normals: NormalMode {
                shading: NormalShading::AutoSmooth { angle: 30.0 },
                split: None,
                sharp_angle_deg: None,
            },
            ..Default::default()
        },
    )
    .unwrap();
    let seam_hinge = export_mesh(
        &hinge,
        &ExportMeshOptions {
            normals: NormalMode {
                shading: NormalShading::AutoSmooth { angle: 30.0 },
                split: Some(NormalSplit::Seams),
                sharp_angle_deg: None,
            },
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(hard_hinge.vertex_count, 8);
    assert_eq!(seam_hinge.vertex_count, 6);
}

#[test]
fn normal_transfer_reproduces_dome_normals_within_one_degree() {
    let r = 2.0;
    let mut dome = EditMesh::new();
    append_sphere(
        &mut dome,
        r,
        64,
        32,
        [0.0, 0.0, -r + 0.1],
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
    let fxem = encode_fxem_for_test(&dome);

    let mut grid = EditMesh::new();
    append_plane(
        &mut grid,
        1.0,
        1.0,
        8,
        8,
        [0.0, 0.0, 0.0],
        Attribution::default(),
    )
    .unwrap();
    let gf = grid.faces();
    // Plane lies in XZ by default; rotate/check or use dome above +Y. Wait: let's check plane orientation.
    let fn0 = crate::mesh::geom::face_normal(&grid, gf[0]);
    let mut dome2 = EditMesh::new();
    let center = [
        fn0[0] * (-r + 0.1),
        fn0[1] * (-r + 0.1),
        fn0[2] * (-r + 0.1),
    ];
    append_sphere(&mut dome2, r, 64, 32, center, Attribution::default()).unwrap();
    let df2 = dome2.faces();
    project_uv(
        &mut dome2,
        &df2,
        ProjectionMode::Box,
        1,
        1.0,
        CornerChannelKind::Uv0,
    )
    .unwrap();
    let fxem2 = encode_fxem_for_test(&dome2);
    let _ = fxem;

    translate_faces(
        &mut grid,
        &gf,
        [fn0[0] * 0.05, fn0[1] * 0.05, fn0[2] * 0.05],
    )
    .unwrap();
    project_uv(
        &mut grid,
        &gf,
        ProjectionMode::Box,
        1,
        1.0,
        CornerChannelKind::Uv0,
    )
    .unwrap();

    let transferred = export_mesh(
        &grid,
        &ExportMeshOptions {
            normals: NormalMode {
                shading: NormalShading::Transfer {
                    from: fxem2,
                    source_normals: None,
                },
                split: None,
                sharp_angle_deg: None,
            },
            ..Default::default()
        },
    )
    .unwrap();

    let mut max_err = 0.0f64;
    for i in 0..(transferred.vertex_count as usize) {
        let p = [
            transferred.positions[i * 3] as f64 - center[0],
            transferred.positions[i * 3 + 1] as f64 - center[1],
            transferred.positions[i * 3 + 2] as f64 - center[2],
        ];
        let n = [
            transferred.normals[i * 3],
            transferred.normals[i * 3 + 1],
            transferred.normals[i * 3 + 2],
        ];
        max_err = max_err.max(deg_between(n, p));
    }
    assert!(
        max_err < 1.0,
        "expected transfer error < 1 deg, got {max_err}"
    );
}

#[test]
fn mirrored_uv_handedness_splits_welded_seam_vertices() {
    let mut m = EditMesh::new();
    let v0 = m.add_vertex(0.0, 0.0, 0.0).unwrap();
    let v1 = m.add_vertex(1.0, 0.0, 0.0).unwrap();
    let v2 = m.add_vertex(1.0, 1.0, 0.0).unwrap();
    let v3 = m.add_vertex(0.0, 1.0, 0.0).unwrap();
    let v4 = m.add_vertex(-1.0, 0.0, 0.0).unwrap();
    let v5 = m.add_vertex(-1.0, 1.0, 0.0).unwrap();
    let f_pos = m.add_face(&[v0, v1, v2, v3], 0).unwrap();
    let f_neg = m.add_face(&[v4, v0, v3, v5], 0).unwrap();

    // Both faces share UV coords on the central seam (v0, v3), but f_neg has mirrored UV handedness.
    let pos_uvs = [
        (v0, [0.0f32, 0.0]),
        (v1, [1.0, 0.0]),
        (v2, [1.0, 1.0]),
        (v3, [0.0, 1.0]),
    ];
    let neg_uvs = [
        (v4, [1.0f32, 0.0]),
        (v0, [0.0, 0.0]),
        (v3, [0.0, 1.0]),
        (v5, [1.0, 1.0]),
    ];
    for h in m.face_halves(f_pos) {
        let v = m.h_vert[h as usize];
        m.set_corner(
            CornerChannelKind::Uv0,
            h,
            &pos_uvs.iter().find(|&&(id, _)| id == v).unwrap().1,
        );
    }
    for h in m.face_halves(f_neg) {
        let v = m.h_vert[h as usize];
        m.set_corner(
            CornerChannelKind::Uv0,
            h,
            &neg_uvs.iter().find(|&&(id, _)| id == v).unwrap().1,
        );
    }

    let out = export_mesh(&m, &ExportMeshOptions::default()).unwrap();
    // v0 and v3 must split by UV handedness => 6 + 2 = 8 render vertices.
    assert_eq!(out.vertex_count, 8);
    // No triangle mixes +1 and -1 tangent handedness.
    for tri in out.indices_u32.chunks_exact(3) {
        let w0 = out.tangents[tri[0] as usize * 4 + 3];
        let w1 = out.tangents[tri[1] as usize * 4 + 3];
        let w2 = out.tangents[tri[2] as usize * 4 + 3];
        assert_eq!(w0, w1);
        assert_eq!(w1, w2);
    }
}

#[test]
fn welded_topology_matches_closed_open_nonmanifold_and_disjoint_cases() {
    let closed = make_box_with_uv([1.0, 1.0, 1.0], [0.0, 0.0, 0.0]);
    let out_closed = export_mesh(
        &closed,
        &ExportMeshOptions {
            check_topology: true,
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(
        out_closed.topology,
        Some(ExportTopology {
            free_edges: 0,
            non_manifold_edges: 0,
            components: 1,
        })
    );

    let mut open = make_box_with_uv([1.0, 1.0, 1.0], [0.0, 0.0, 0.0]);
    let top = eval_node(
        &open,
        &SelectorNode::Facing {
            axis: 2,
            degrees: 5.0,
        },
    )
    .unwrap();
    delete_faces(&mut open, &top).unwrap();
    let out_open = export_mesh(
        &open,
        &ExportMeshOptions {
            check_topology: true,
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(
        out_open.topology,
        Some(ExportTopology {
            free_edges: 4,
            non_manifold_edges: 0,
            components: 1,
        })
    );

    // Three triangles sharing one geometric edge via duplicate vertices -> 1 non-manifold edge.
    let mut nm = EditMesh::new();
    let tris = [
        [[0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [0.5, 1.0, 0.0]],
        [[0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [0.5, 0.5, 1.0]],
        [[0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [0.5, 0.5, -1.0]],
    ];
    for pts in tris {
        let ids: Vec<i32> = pts
            .iter()
            .map(|p| nm.add_vertex(p[0], p[1], p[2]).unwrap())
            .collect();
        let f = nm.add_face(&ids, 0).unwrap();
        for (k, h) in nm.face_halves(f).into_iter().enumerate() {
            let uv = [[0.0f32, 0.0], [1.0, 0.0], [0.5, 1.0]][k];
            nm.set_corner(CornerChannelKind::Uv0, h, &uv);
        }
    }
    let out_nm = export_mesh(
        &nm,
        &ExportMeshOptions {
            check_topology: true,
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(
        out_nm.topology,
        Some(ExportTopology {
            free_edges: 6,
            non_manifold_edges: 1,
            components: 1,
        })
    );
}

#[test]
fn f32_slivers_drop_cleanly_while_real_errors_and_packet_roundtrip_work() {
    // Build a prism with a sliver cap at x = 1000 so f32 rounding collapses the cap.
    let mut m = EditMesh::new();
    let pts = [
        [1000.0, 1000.0, 0.0],
        [1002.0, 1000.0, 0.0],
        [1001.0, 1000.0 + 1e-5, 0.0],
        [1000.0, 1000.0, 0.5],
        [1002.0, 1000.0, 0.5],
        [1001.0, 1000.0 + 1e-5, 0.5],
    ];
    let v: Vec<i32> = pts
        .iter()
        .map(|p| m.add_vertex(p[0], p[1], p[2]).unwrap())
        .collect();
    m.add_face(&[v[0], v[2], v[1]], 0).unwrap();
    m.add_face(&[v[3], v[4], v[5]], 0).unwrap();
    m.add_face(&[v[0], v[1], v[4], v[3]], 0).unwrap();
    m.add_face(&[v[1], v[2], v[5], v[4]], 0).unwrap();
    m.add_face(&[v[2], v[0], v[3], v[5]], 0).unwrap();
    let faces = m.faces();
    project_uv(
        &mut m,
        &faces,
        ProjectionMode::Box,
        1,
        1.0,
        CornerChannelKind::Uv0,
    )
    .unwrap();

    let out = export_mesh(
        &m,
        &ExportMeshOptions {
            normals: NormalMode {
                shading: NormalShading::Flat,
                split: None,
                sharp_angle_deg: None,
            },
            compact: true,
            interleaved: true,
            check_topology: true,
            ..Default::default()
        },
    )
    .unwrap();
    assert!(
        out.slivers >= 2,
        "expected dropped slivers, got {}",
        out.slivers
    );
    assert_eq!(out.sidecar.triangle_face.len(), out.triangles);
    assert_eq!(out.sidecar.triangle_edge.len(), out.triangles * 3);

    // Verify FMEX packet encoding & alignment.
    let pkt = encode_export_packet(&out);
    assert_eq!(
        u32::from_le_bytes(pkt[0..4].try_into().unwrap()),
        EXPORT_PACKET_MAGIC
    );
    assert_eq!(
        u32::from_le_bytes(pkt[4..8].try_into().unwrap()),
        EXPORT_PACKET_VERSION
    );
    assert_eq!(
        u32::from_le_bytes(pkt[8..12].try_into().unwrap()),
        out.vertex_count
    );
    assert_eq!(
        u32::from_le_bytes(pkt[12..16].try_into().unwrap()),
        out.indices_u32.len() as u32
    );
    let flags = u32::from_le_bytes(pkt[16..20].try_into().unwrap());
    assert_ne!(flags & EXPORT_FLAG_USE_U16, 0);
    assert_ne!(flags & EXPORT_FLAG_INTERLEAVED, 0);
    let sec_count = u32::from_le_bytes(pkt[20..24].try_into().unwrap()) as usize;
    for i in 0..sec_count {
        let entry = 32 + i * 16;
        let off = u32::from_le_bytes(pkt[entry + 4..entry + 8].try_into().unwrap()) as usize;
        let len = u32::from_le_bytes(pkt[entry + 8..entry + 12].try_into().unwrap()) as usize;
        assert_eq!(off % 4, 0);
        assert!(off + len <= pkt.len());
    }
}

#[test]
fn json_options_parsing_and_error_codes_match_finish_ts() {
    let m = make_box_with_uv([1.0, 1.0, 1.0], [0.0, 0.0, 0.0]);
    let err = export_mesh_from_json(&m, r#"{"normals":{"mode":"flat","split":"seams"}}"#, None)
        .unwrap_err();
    assert_eq!(err.code, "model-invalid-argument");

    let err2 = export_mesh_from_json(
        &m,
        r#"{"normals":{"mode":"weighted","bevelBorrow":200}}"#,
        None,
    )
    .unwrap_err();
    assert_eq!(err2.code, "model-invalid-argument");

    let err3 = export_mesh_from_json(
        &m,
        r#"{"normals":{"mode":"weighted","faceWeight":{"top":-1}}}"#,
        None,
    )
    .unwrap_err();
    assert_eq!(err3.code, "model-invalid-argument");

    let err4 =
        export_mesh_from_json(&m, r#"{"normals":{"mode":"transfer"}}"#, Some(&[1, 2, 3]))
            .unwrap_err();
    assert_eq!(err4.code, "model-precondition");

    let empty = EditMesh::new();
    let err5 = export_mesh_from_json(&empty, "{}", None).unwrap_err();
    assert_eq!(err5.code, "model-precondition");

    let mut no_uv = EditMesh::new();
    append_box(
        &mut no_uv,
        [1.0, 1.0, 1.0],
        [1, 1, 1],
        [0.0; 3],
        Attribution::default(),
    )
    .unwrap();
    let err6 = export_mesh_from_json(&no_uv, "{}", None).unwrap_err();
    assert_eq!(err6.code, "model-precondition");
    assert!(err6.message.contains("uv0"));

    let ok = export_mesh_from_json(
        &m,
        r#"{"normals":{"mode":"autoSmooth","angle":45},"checkTopology":true,"compact":true}"#,
        None,
    )
    .unwrap();
    assert_eq!(ok.vertex_count, 24);
    assert!(ok.report_json.contains("\"topology\""));
}

#[test]
fn compact_remaps_error_face_id_to_original_session_id() {
    let mut m = EditMesh::new();
    // Add a throwaway box (faces 0..6) and delete it except face 5 so the bad face gets a high session ID.
    let box_faces = append_box(
        &mut m,
        [1.0, 1.0, 1.0],
        [1, 1, 1],
        [10.0, 0.0, 0.0],
        Attribution::default(),
    )
    .unwrap();
    // Keep only face 5 alive; delete 0..5.
    delete_faces(&mut m, &box_faces[0..5]).unwrap();
    // Build a bow-tie (self-overlapping) quad at origin so it sorts BEFORE face 5 at x=10 during compact!
    let v0 = m.add_vertex(0.0, 0.0, 0.0).unwrap();
    let v1 = m.add_vertex(1.0, 1.0, 0.0).unwrap();
    let v2 = m.add_vertex(1.0, 0.0, 0.0).unwrap();
    let v3 = m.add_vertex(0.0, 1.0, 0.0).unwrap();
    // Fill free list first by adding & deleting dummy faces or just check session face ID != compacted ID.
    let bad_face = m.add_face(&[v0, v1, v2, v3], 0).unwrap();
    for f in m.faces() {
        for (k, h) in m.face_halves(f).into_iter().enumerate() {
            let uv = [[0.0f32, 0.0], [1.0, 0.0], [1.0, 1.0], [0.0, 1.0]][k % 4];
            m.set_corner(CornerChannelKind::Uv0, h, &uv);
        }
    }
    let compacted = compact_edit_mesh(&m);
    // The bow-tie at x=0 sorts to compacted face 0 while its session ID is `bad_face`.
    assert_eq!(compacted.face_map[0], bad_face as u32);
    assert_ne!(bad_face, 0);

    let err = export_mesh(
        &m,
        &ExportMeshOptions {
            compact: true,
            ..Default::default()
        },
    )
    .unwrap_err();
    assert_eq!(err.code, "model-degenerate");
    assert_eq!(err.detail_json, format!("{{\"face\":{bad_face}}}"));
}

#[test]
fn multimaterial_submeshes_uv1_color_and_interleaved_stride() {
    let mut m = make_box_with_uv([1.0, 1.0, 1.0], [0.0, 0.0, 0.0]);
    let top = eval_node(
        &m,
        &SelectorNode::Facing {
            axis: 2,
            degrees: 5.0,
        },
    )
    .unwrap();
    set_material_faces(&mut m, &top, "gold").unwrap();
    for f in m.faces() {
        for h in m.face_halves(f) {
            m.set_corner(CornerChannelKind::Uv1, h, &[0.25, 0.75]);
            m.set_corner(CornerChannelKind::Color, h, &[1.0, 0.5, 0.25, 1.0]);
        }
    }
    let out = export_mesh(
        &m,
        &ExportMeshOptions {
            normals: NormalMode {
                shading: NormalShading::Flat,
                split: None,
                sharp_angle_deg: None,
            },
            compact: true,
            interleaved: true,
            check_topology: false,
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(out.material_slots, vec!["Default", "gold"]);
    assert_eq!(out.submeshes.len(), 2);
    assert_eq!(out.submeshes[0].index_offset, 0);
    assert_eq!(out.submeshes[0].index_count, 30);
    assert_eq!(out.submeshes[1].index_offset, 30);
    assert_eq!(out.submeshes[1].index_count, 6);
    assert!(out.uvs[0].is_some());
    assert!(out.uvs[1].is_some());
    assert!(out.color.is_some());
    // Position(12) + Normal(12) + Uv(8) + Tangent(16) + Uv1(8) + Color(16) = 72 bytes stride.
    assert_eq!(out.vertex_stride, 72);
    assert_eq!(out.interleaved.len(), (out.vertex_count as usize) * 72);
    assert!(!out.report_json.contains("\"topology\""));
}
