use super::*;
use crate::types::{NativeMeshVertexStreamDesc, NativeVertexAttribute};

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn triangle_capacity_fits_when_only_rounding_exceeds_device_limits() {
    let limits = wgpu::Limits {
        max_buffer_size: i32::MAX as u64,
        max_storage_buffer_binding_size: i32::MAX as u64,
        ..Default::default()
    };
    assert_eq!(triangle_capacity(39_963_755, &limits).unwrap(), 39_963_755);
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn triangle_capacity_checks_each_whole_buffer_limit_at_row_boundaries() {
    let dx12 = i32::MAX as u64;
    for (buffer, storage) in [(dx12, dx12 * 2), (dx12 * 2, dx12)] {
        let limits = wgpu::Limits {
            max_buffer_size: buffer,
            max_storage_buffer_binding_size: storage,
            ..Default::default()
        };
        for (rows, capacity) in [
            (0, 64),
            (65, 128),
            (33_554_432, 33_554_432),
            (33_554_433, 33_554_433),
            (44_739_242, 44_739_242),
        ] {
            assert_eq!(triangle_capacity(rows, &limits).unwrap(), capacity);
        }
        let err = triangle_capacity(44_739_243, &limits).unwrap_err().to_string();
        assert!(err.contains("2147483664 bytes"));
        assert!(err.contains(&format!("max_buffer_size={buffer}")));
        assert!(err.contains(&format!("max_storage_buffer_binding_size={storage}")));
        assert!(triangle_capacity(u64::MAX, &limits).is_err());
    }
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn triangle_growth_rejects_dynamic_overflow_and_retries_with_prior_capacity() {
    let mut state = SceneAccelerationState::new();
    state.triangle_buffer_capacity = 64;
    let limits = || wgpu::Limits {
        max_storage_buffer_binding_size: 100 * 48,
        ..Default::default()
    };
    assert!(state.plan_triangle_growth(63, 38, limits).is_err());
    assert_eq!(
        state.plan_triangle_growth(63, 1, || panic!("reuse")).unwrap(),
        (64, None)
    );
    assert_eq!(state.plan_triangle_growth(63, 37, limits).unwrap(), (100, Some(100)));
    assert_eq!(state.triangle_buffer_capacity, 64);
    state.clear(None);
    assert_eq!(state.plan_triangle_growth(0, 0, limits).unwrap(), (0, Some(64)));
}

fn encode_tf32_for_test(n: [f32; 3], t: [f32; 3], h: f32) -> u32 {
    let nl = (n[0] * n[0] + n[1] * n[1] + n[2] * n[2]).sqrt();
    let (mut nx, mut ny, mut nz) = (n[0] / nl, n[1] / nl, n[2] / nl);
    let proj = nx * t[0] + ny * t[1] + nz * t[2];
    let (tx, ty, tz) = (t[0] - nx * proj, t[1] - ny * proj, t[2] - nz * proj);
    let l1 = nx.abs() + ny.abs() + nz.abs();
    let (mut u, mut v) = (nx / l1, ny / l1);
    if nz < 0.0 {
        let prev = u;
        u = (1.0 - v.abs()) * if prev >= 0.0 { 1.0 } else { -1.0 };
        v = (1.0 - prev.abs()) * if v >= 0.0 { 1.0 } else { -1.0 };
    }
    let qu = ((u * 0.5 + 0.5) * 2047.0).round().clamp(0.0, 2047.0) as u32;
    let qv = ((v * 0.5 + 0.5) * 2047.0).round().clamp(0.0, 2047.0) as u32;
    nx = (qu as f32 / 2047.0) * 2.0 - 1.0;
    ny = (qv as f32 / 2047.0) * 2.0 - 1.0;
    nz = 1.0 - nx.abs() - ny.abs();
    let fold = (-nz).max(0.0);
    nx += if nx >= 0.0 { -fold } else { fold };
    ny += if ny >= 0.0 { -fold } else { fold };
    let inv = 1.0 / (nx * nx + ny * ny + nz * nz).sqrt();
    nx *= inv;
    ny *= inv;
    nz *= inv;
    let sign = if nz >= 0.0 { 1.0 } else { -1.0 };
    let a = -1.0 / (sign + nz);
    let b = nx * ny * a;
    let x = tx * (1.0 + sign * nx * nx * a) + ty * sign * b - tz * sign * nx;
    let y = tx * b + ty * (sign + ny * ny * a) - tz * ny;
    let len = x.abs() + y.abs();
    let diamond = if y >= 0.0 {
        (1.0 - x / len) * 0.25
    } else {
        (3.0 + x / len) * 0.25
    };
    let qt = ((diamond * 512.0).round() as u32) & 511;
    qu | (qv << 11) | (qt << 22) | if h < 0.0 { 0x8000_0000 } else { 0 }
}

#[test]
fn five_stream_24b_tangent_frame32_matches_48b_face_normals_and_surface_frame() {
    let positions = [[0.0f32, 0.0, 0.0], [2.0, 0.0, 0.0], [0.0, 2.0, 0.0]];
    let uvs = [[0.0f32, 0.0], [1.0, 0.0], [0.0, 1.0]];
    let normal = [0.0f32, 0.0, 1.0];
    let tangent = [1.0f32, 0.0, 0.0];
    let tf_word = encode_tf32_for_test(normal, tangent, -1.0);

    let mut split_24b = Vec::with_capacity(3 * 24);
    for p in &positions {
        for c in p {
            split_24b.extend_from_slice(&c.to_le_bytes());
        }
    }
    for uv in &uvs {
        for c in uv {
            split_24b.extend_from_slice(&c.to_le_bytes());
        }
    }
    for _ in 0..3 {
        split_24b.extend_from_slice(&tf_word.to_le_bytes());
    }
    assert_eq!(split_24b.len(), 72);

    let streams = vec![
        NativeMeshVertexStreamDesc {
            offset: 0,
            size: 36,
            array_stride: 12,
            attributes: vec![NativeVertexAttribute {
                format: "float32x3".to_owned(),
                offset: 0,
                shader_location: 0,
            }],
        },
        NativeMeshVertexStreamDesc {
            offset: 36,
            size: 24,
            array_stride: 8,
            attributes: vec![NativeVertexAttribute {
                format: "float32x2".to_owned(),
                offset: 0,
                shader_location: 2,
            }],
        },
        NativeMeshVertexStreamDesc {
            offset: 60,
            size: 12,
            array_stride: 4,
            attributes: vec![NativeVertexAttribute {
                format: "uint32".to_owned(),
                offset: 0,
                shader_location: 14,
            }],
        },
    ];

    let rows = reinterleave_split_streams_to_standard_48b(&split_24b, 3, &streams)
        .expect("reinterleave 24B 5-stream");
    assert_eq!(rows.len(), 3);
    for vi in 0..3 {
        assert_eq!(&rows[vi][0..3], &positions[vi]);
        assert_eq!(&rows[vi][6..8], &uvs[vi]);
        let n_dot = rows[vi][3] * normal[0] + rows[vi][4] * normal[1] + rows[vi][5] * normal[2];
        let t_dot =
            rows[vi][8] * tangent[0] + rows[vi][9] * tangent[1] + rows[vi][10] * tangent[2];
        assert!(n_dot > 0.999, "decoded normal dot={n_dot}");
        assert!(t_dot > 0.999, "decoded tangent dot={t_dot}");
        assert_eq!(rows[vi][11], -1.0);
    }

    #[cfg(not(target_arch = "wasm32"))]
    {
        let mut interleaved_48b = Vec::with_capacity(3 * 48);
        for row in &rows {
            for f in row {
                interleaved_48b.extend_from_slice(&f.to_le_bytes());
            }
        }
        let idx = [0u32, 1, 2];
        let fn_split =
            compute_mesh_face_normals_at(&split_24b, 3, 0, 12, Some(&idx), 0).expect("split fn");
        let fn_48b =
            compute_mesh_face_normals(&interleaved_48b, 3, 48, Some(&idx), 0).expect("48b fn");
        assert_eq!(fn_split.len(), 1);
        for k in 0..4 {
            assert!((fn_split[0][k] - fn_48b[0][k]).abs() < 1e-6);
        }
        assert!((fn_split[0][2] - 1.0).abs() < 1e-6);
        assert!((fn_split[0][3] - 2.0).abs() < 1e-6);
    }
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn rt_bindless_overflow_prioritizes_alpha_and_base_color_by_distance() {
    let cands = vec![
        (100, 4, 1.0),
        (101, 3, 2.0),
        (102, 1, 50.0),
        (103, 1, 4.0),
        (104, 0, 100.0),
        (105, 0, 9.0),
    ];
    let mut map = HashMap::new();
    let mut ids = Vec::new();
    populate_prioritized_rt_tex_table(&cands, 4, &mut map, &mut ids);
    assert_eq!(ids, vec![105, 104, 103, 102]);
    assert!(map.contains_key(&105) && map.contains_key(&104));
    assert!(!map.contains_key(&100) && !map.contains_key(&101));
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn signed_f16_normal_scale_y_round_trips() {
    assert_eq!(f32_to_signed_f16_bits(1.0), 0x3C00);
    assert_eq!(f32_to_signed_f16_bits(-1.0), 0xBC00);
    assert_eq!(f32_to_signed_f16_bits(-0.5), 0xB800);
    assert_eq!(f32_to_signed_f16_bits(0.0), 0x0000);
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn far_field_flag_bypasses_near_tlas_cull_and_preserves_near_field_cull() {
    use forgeax_render_kernel_core::scene::{
        RetainedRenderScene, OBJ_FLAG_CAST_SHADOW, OBJ_FLAG_RAY_TRACING_FAR_FIELD,
        OBJ_FLAG_VISIBLE,
    };
    let mut scene = RetainedRenderScene::new();
    let base_flags = OBJ_FLAG_VISIBLE | OBJ_FLAG_CAST_SHADOW;
    scene.world_aabb_min.push([8.0, -2.0, -2.0]);
    scene.world_aabb_max.push([12.0, 2.0, 2.0]);
    scene.obj_flags.push(base_flags);
    scene.world_aabb_min.push([498.0, -2.0, -2.0]);
    scene.world_aabb_max.push([502.0, 2.0, 2.0]);
    scene.obj_flags.push(base_flags);
    scene.world_aabb_min.push([498.0, -2.0, -2.0]);
    scene.world_aabb_max.push([502.0, 2.0, 2.0]);
    scene.obj_flags.push(base_flags | OBJ_FLAG_RAY_TRACING_FAR_FIELD);

    let cull = SceneRtCullConfig {
        camera_pos: [0.0, 0.0, 0.0],
        max_distance: 300.0,
        min_solid_angle_rad: 0.0,
    };
    assert!(passes_tlas_cull(&scene, 0, &cull), "near row passes near cull");
    assert!(!passes_tlas_cull(&scene, 1, &cull), "far non-FF row culled from near TLAS");
    assert!(!passes_tlas_cull(&scene, 2, &cull), "far FF row culled from near TLAS");
    assert_eq!(scene.obj_flags[0] & OBJ_FLAG_RAY_TRACING_FAR_FIELD, 0);
    assert_eq!(scene.obj_flags[1] & OBJ_FLAG_RAY_TRACING_FAR_FIELD, 0);
    assert_ne!(scene.obj_flags[2] & OBJ_FLAG_RAY_TRACING_FAR_FIELD, 0);
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn material_param_dirty_flag_stays_distinct_from_texture_table_invalidation() {
    let mut state = SceneAccelerationState::new();
    assert!(!state.rt_tex_dirty);
    assert!(!state.rt_material_params_dirty);

    // Updating scalar/UBO material parameters (e.g. animated water time) marks only
    // `rt_material_params_dirty`, never `rt_tex_dirty`, so callers re-upload RT instance
    // scalars in place without invalidating the frame bind-group cache.
    state.mark_material_params_dirty();
    assert!(state.rt_material_params_dirty);
    assert!(!state.rt_tex_dirty);

    state.clear(None);
    assert!(!state.rt_material_params_dirty);
    assert!(!state.rt_tex_dirty);

    // Actual texture creation/destruction/rebind sets `rt_tex_dirty`.
    state.mark_textures_dirty();
    assert!(state.rt_tex_dirty);
    assert!(!state.rt_material_params_dirty);
}
