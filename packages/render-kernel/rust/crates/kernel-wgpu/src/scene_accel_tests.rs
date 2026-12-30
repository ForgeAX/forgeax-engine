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
        far_field_max_distance: 10_000.0,
        ..SceneRtCullConfig::default()
    };
    assert!(passes_tlas_cull(&scene, 0, &cull), "near row passes near cull");
    assert!(!passes_tlas_cull(&scene, 1, &cull), "far non-FF row culled from near TLAS");
    assert!(!passes_tlas_cull(&scene, 2, &cull), "far FF row culled from near TLAS");
    assert!(passes_far_field_tlas_cull(&scene, 2, &cull), "far FF row passes FarField radius");
    assert_eq!(scene.obj_flags[0] & OBJ_FLAG_RAY_TRACING_FAR_FIELD, 0);
    assert_eq!(scene.obj_flags[1] & OBJ_FLAG_RAY_TRACING_FAR_FIELD, 0);
    assert_ne!(scene.obj_flags[2] & OBJ_FLAG_RAY_TRACING_FAR_FIELD, 0);
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn tlas_cull_distance_to_box_solid_angle_modes_and_far_field() {
    let cfg = SceneRtCullConfig::default_for_camera([0.0, 0.0, 0.0]);
    assert_eq!(cfg.culling_mode, RT_CULL_MODE_DISTANCE_OR_SOLID_ANGLE);
    assert_eq!(cfg.max_distance, 300.0);
    assert!((cfg.min_solid_angle_rad - 1.0_f32.to_radians()).abs() < 1e-6);
    assert_eq!(cfg.far_field_max_distance, 10_000.0);
    assert!(cfg.use_distance_to_box);
    assert!(cfg.per_instance_culling);

    // Distance-to-box vs bounding sphere on an elongated thin wall spanning X in [295, 450]:
    // Distance to AABB is 295 <= 300 (kept), while center is at 372.5 with sphere radius ~77.5 (295 <= 300).
    // Now test an object whose box is at [305, 315] on X, [305, 315] on Y, [-1, 1] on Z:
    // distance to AABB = sqrt(305^2 + 305^2) ≈ 431.3 > 300 (culled),
    // while a thin slab spanning [-200, 200] x [290, 292] x [-200, 200]:
    // distance to box = 290 <= 300 (kept), whereas center=(0,291,0) & sphere radius=282.8 -> dist-r=8.2.
    // Contrasting case where sphere is closer than box: corner box at [250, 350] x [250, 350] x [0, 100]:
    // dist to box = sqrt(250^2 + 250^2) ≈ 353.55 > 300 (culled with UseDistanceToBox=true),
    // whereas sphere center=(300,300,50) dist≈427.2, sphere radius=sqrt(50^2+50^2+50^2)≈86.6 -> dist-r≈340.6 > 300.
    // Tighter corner case: [215, 295] x [215, 295] x [-40, 40]:
    // dist to box = sqrt(215^2 + 215^2) ≈ 304.06 > 300 (culled by distance-to-box),
    // sphere center=(255,255,0) dist=360.62, sphere radius=sqrt(40^2+40^2+40^2)=69.28 -> dist-r=291.34 <= 300 (kept by sphere)!
    let corner_min = [215.0, 215.0, -40.0];
    let corner_max = [295.0, 295.0, 40.0];
    let box_cfg = SceneRtCullConfig {
        camera_pos: [0.0, 0.0, 0.0],
        max_distance: 300.0,
        min_solid_angle_rad: 0.0,
        use_distance_to_box: true,
        ..SceneRtCullConfig::default()
    };
    let sphere_cfg = SceneRtCullConfig {
        use_distance_to_box: false,
        ..box_cfg
    };
    assert!(
        !passes_aabb_tlas_cull(corner_min, corner_max, &box_cfg),
        "distance-to-box culling rejects corner AABB at box distance ~304m > 300m"
    );
    assert!(
        passes_aabb_tlas_cull(corner_min, corner_max, &sphere_cfg),
        "bounding-sphere distance ~291m <= 300m keeps same corner AABB"
    );

    // Solid-angle culling at 1 deg (~0.01745 rad):
    // Tiny 0.5m cube at 100m has radius = 0.25 * sqrt(3) ≈ 0.433m -> r/d = 0.00433 < tan(1 deg) ≈ 0.017455 -> culled!
    assert!(!passes_aabb_tlas_cull([99.75, -0.25, -0.25], [100.25, 0.25, 0.25], &cfg));
    // Larger 4m cube at 100m has radius = 2 * sqrt(3) ≈ 3.464m -> r/d = 0.03464 > tan(1 deg) -> kept!
    assert!(passes_aabb_tlas_cull([98.0, -2.0, -2.0], [102.0, 2.0, 2.0], &cfg));
    // Camera inside bounding sphere is never culled.
    assert!(passes_aabb_tlas_cull([-1.0, -1.0, -1.0], [1.0, 1.0, 1.0], &cfg));

    // Mode 2 (Distance AND SolidAngle): tiny cube at 100m (inside 300m radius) is KEPT in mode 2, CULLED in mode 3.
    let mode2 = SceneRtCullConfig {
        culling_mode: RT_CULL_MODE_DISTANCE_AND_SOLID_ANGLE,
        ..cfg
    };
    assert!(passes_aabb_tlas_cull([99.75, -0.25, -0.25], [100.25, 0.25, 0.25], &mode2));
    // Tiny cube at 400m fails both distance and solid angle -> culled even in mode 2.
    assert!(!passes_aabb_tlas_cull([399.75, -0.25, -0.25], [400.25, 0.25, 0.25], &mode2));

    // Mode 1 (BehindCamera): tiny far object in front of camera (+Z) is KEPT; behind camera (-Z) is CULLED.
    let mode1 = SceneRtCullConfig {
        culling_mode: RT_CULL_MODE_BEHIND_CAMERA,
        view_dir: [0.0, 0.0, 1.0],
        ..cfg
    };
    assert!(passes_aabb_tlas_cull([-0.25, -0.25, 399.75], [0.25, 0.25, 400.25], &mode1));
    assert!(!passes_aabb_tlas_cull([-0.25, -0.25, -400.25], [0.25, 0.25, -399.75], &mode1));

    // Mode 0 (Disabled): everything passes.
    let mode0 = SceneRtCullConfig {
        culling_mode: RT_CULL_MODE_DISABLED,
        ..cfg
    };
    assert!(passes_aabb_tlas_cull([99999.0, 0.0, 0.0], [99999.1, 0.1, 0.1], &mode0));
    assert!(passes_far_field_aabb_cull([99999.0, 0.0, 0.0], [99999.1, 0.1, 0.1], &mode0));

    // FarField culling radius (10,000m default): 5,000m kept, 12,000m culled.
    assert!(passes_far_field_aabb_cull([4990.0, -10.0, -10.0], [5010.0, 10.0, 10.0], &cfg));
    assert!(!passes_far_field_aabb_cull([11990.0, -10.0, -10.0], [12010.0, 10.0, 10.0], &cfg));
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn per_instance_batch_culling_filters_members_individually() {
    use forgeax_render_kernel_core::scene::{InstanceBatch, RetainedRenderScene};

    let make_translate = |x: f32, y: f32, z: f32| -> [f32; 16] {
        [
            1.0, 0.0, 0.0, 0.0, //
            0.0, 1.0, 0.0, 0.0, //
            0.0, 0.0, 1.0, 0.0, //
            x, y, z, 1.0,
        ]
    };
    let make_scaled_translate = |s: f32, x: f32, y: f32, z: f32| -> [f32; 16] {
        [
            s, 0.0, 0.0, 0.0, //
            0.0, s, 0.0, 0.0, //
            0.0, 0.0, s, 0.0, //
            x, y, z, 1.0,
        ]
    };

    let mut scene = RetainedRenderScene::new();
    scene.local_aabb_min.push([-1.0, -1.0, -1.0]);
    scene.local_aabb_max.push([1.0, 1.0, 1.0]);
    // Aggregate batch bounds span from near camera out to 15000m -> coarse row passes near cull!
    scene.world_aabb_min.push([-1.0, -1.0, -1.0]);
    scene.world_aabb_max.push([15001.0, 1.0, 1.0]);

    let batch = InstanceBatch {
        member_bounds: Some([-1.0, -1.0, -1.0, 1.0, 1.0, 1.0]),
        count: 4,
        batch_row_offset: 0,
        batch_row_capacity: 4,
        dirty: false,
        matrices_local: false,
        write_instance_index: false,
        param_y: 0.0,
        param_z: 0.0,
        matrices: vec![
            make_translate(20.0, 0.0, 0.0),          // 0: near, large -> passes near + far
            make_scaled_translate(0.1, 80.0, 0.0, 0.0), // 1: near (<300m) but tiny solid angle -> culled from near
            make_translate(500.0, 0.0, 0.0),         // 2: >300m -> culled from near, passes far (<10km)
            make_translate(15000.0, 0.0, 0.0),       // 3: >10km -> culled from both near and far
        ],
        colors: Vec::new(),
        num_custom_data_floats: 0,
        custom_data: Vec::new(),
        randoms: Vec::new(),
    };

    let root = IDENTITY_MAT4;
    let cfg = SceneRtCullConfig::default_for_camera([0.0, 0.0, 0.0]);
    assert_eq!(
        count_passing_batch_members(&scene, 0, &root, &batch, &cfg, false),
        1,
        "only member 0 passes NearField per-instance cull"
    );
    assert_eq!(
        count_passing_batch_members(&scene, 0, &root, &batch, &cfg, true),
        3,
        "members 0, 1, 2 pass FarField 10km radius while member 3 at 15km is culled"
    );

    // Disabling per_instance_culling keeps all 4 members when coarse row passes.
    let no_per_inst = SceneRtCullConfig {
        per_instance_culling: false,
        ..cfg
    };
    assert_eq!(
        count_passing_batch_members(&scene, 0, &root, &batch, &no_per_inst, false),
        4
    );
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn set_cull_config_avoids_dirty_churn_when_disabled_or_unchanged() {
    let mut state = SceneAccelerationState::new();
    assert!(!state.cull_dirty);

    // Disabled -> disabled camera movement does not dirty TLAS.
    state.set_cull_config(SceneRtCullConfig {
        camera_pos: [10.0, 2.0, -5.0],
        ..SceneRtCullConfig::default()
    });
    assert!(!state.cull_dirty);

    // Enabling active culling sets cull_dirty.
    let active = SceneRtCullConfig::default_for_camera([10.0, 2.0, -5.0]);
    state.set_cull_config(active);
    assert!(state.cull_dirty);
    state.cull_dirty = false;

    // Identical active config does not re-dirty.
    state.set_cull_config(active);
    assert!(!state.cull_dirty);

    // Moving camera while active DOES re-dirty.
    state.set_cull_config(SceneRtCullConfig::default_for_camera([15.0, 2.0, -5.0]));
    assert!(state.cull_dirty);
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

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn multi_view_tlas_culling_retains_instances_visible_to_any_active_view() {
    use forgeax_render_kernel_core::scene::{InstanceBatch, RetainedRenderScene};

    // View 0 at (0, 0, 0), View 1 at (500, 0, 0) with max_distance = 300m:
    // Instance at (510, 0, 0) is culled by View 0 alone, yet MUST be RETAINED when View 1 is active.
    let single_view = SceneRtCullConfig::default_for_camera([0.0, 0.0, 0.0]);
    let mut multi_view = single_view;
    multi_view.set_extra_camera_positions(&[[500.0, 0.0, 0.0]]);
    assert_eq!(multi_view.extra_camera_count, 1);
    assert_eq!(multi_view.active_extra_camera_positions(), &[[500.0, 0.0, 0.0]]);

    let inst_min = [509.0, -1.0, -1.0];
    let inst_max = [511.0, 1.0, 1.0];
    assert!(
        !passes_aabb_tlas_cull(inst_min, inst_max, &single_view),
        "single-view at origin must cull instance at (510,0,0) beyond 300m"
    );
    assert!(
        passes_aabb_tlas_cull(inst_min, inst_max, &multi_view),
        "multi-view with View 1 at (500,0,0) must RETAIN instance at (510,0,0)"
    );

    // Instance far from BOTH views (e.g. at (1000, 0, 0)) must still be culled.
    assert!(!passes_aabb_tlas_cull(
        [999.0, -1.0, -1.0],
        [1001.0, 1.0, 1.0],
        &multi_view
    ));

    // Up to 3 extra views (4 total = 1 primary + RT_MAX_EXTRA_VIEWS): View 3 at (1000, 0, 0) retains (1010, 0, 0),
    // while a 4th extra view beyond RT_MAX_EXTRA_VIEWS is ignored.
    let mut four_views = single_view;
    four_views.set_extra_camera_positions(&[
        [500.0, 0.0, 0.0],
        [-500.0, 0.0, 0.0],
        [1000.0, 0.0, 0.0],
        [2000.0, 0.0, 0.0],
    ]);
    assert_eq!(four_views.extra_camera_count, RT_MAX_EXTRA_VIEWS as u8);
    assert!(passes_aabb_tlas_cull(
        [1009.0, -1.0, -1.0],
        [1011.0, 1.0, 1.0],
        &four_views
    ));
    assert!(!passes_aabb_tlas_cull(
        [2009.0, -1.0, -1.0],
        [2011.0, 1.0, 1.0],
        &four_views
    ));

    // Mode 1 (BehindCamera): tiny object at (0, 0, -400) behind View 0 (+Z) is culled in
    // single-view, yet RETAINED when View 1 is at (0, 0, -410).
    let mut mode1 = SceneRtCullConfig {
        culling_mode: RT_CULL_MODE_BEHIND_CAMERA,
        view_dir: [0.0, 0.0, 1.0],
        ..single_view
    };
    let behind_min = [-0.25, -0.25, -400.25];
    let behind_max = [0.25, 0.25, -399.75];
    assert!(!passes_aabb_tlas_cull(behind_min, behind_max, &mode1));
    mode1.set_extra_camera_positions(&[[0.0, 0.0, -410.0]]);
    assert!(
        passes_aabb_tlas_cull(behind_min, behind_max, &mode1),
        "BehindCamera mode 1 must retain instances visible from extra views"
    );

    // FarField multi-view: instance at (15000, 0, 0) > 10km from View 0 is retained by View 1 at (14500, 0, 0).
    let ff_min = [14990.0, -10.0, -10.0];
    let ff_max = [15010.0, 10.0, 10.0];
    assert!(!passes_far_field_aabb_cull(ff_min, ff_max, &single_view));
    let mut ff_multi = single_view;
    ff_multi.set_extra_camera_positions(&[[14500.0, 0.0, 0.0]]);
    assert!(passes_far_field_aabb_cull(ff_min, ff_max, &ff_multi));

    // Per-instance batch culling retains members near View 0 OR near View 1.
    let make_translate = |x: f32| -> [f32; 16] {
        [
            1.0, 0.0, 0.0, 0.0, //
            0.0, 1.0, 0.0, 0.0, //
            0.0, 0.0, 1.0, 0.0, //
            x, 0.0, 0.0, 1.0,
        ]
    };
    let mut scene = RetainedRenderScene::new();
    scene.local_aabb_min.push([-1.0, -1.0, -1.0]);
    scene.local_aabb_max.push([1.0, 1.0, 1.0]);
    scene.world_aabb_min.push([-1.0, -1.0, -1.0]);
    scene.world_aabb_max.push([1001.0, 1.0, 1.0]);
    let batch = InstanceBatch {
        member_bounds: Some([-1.0, -1.0, -1.0, 1.0, 1.0, 1.0]),
        count: 3,
        batch_row_offset: 0,
        batch_row_capacity: 3,
        dirty: false,
        matrices_local: false,
        write_instance_index: false,
        param_y: 0.0,
        param_z: 0.0,
        matrices: vec![
            make_translate(10.0),   // near View 0
            make_translate(510.0),  // near View 1
            make_translate(1000.0), // far from both
        ],
        colors: Vec::new(),
        num_custom_data_floats: 0,
        custom_data: Vec::new(),
        randoms: Vec::new(),
    };
    assert_eq!(
        count_passing_batch_members(&scene, 0, &IDENTITY_MAT4, &batch, &single_view, false),
        1
    );
    assert_eq!(
        count_passing_batch_members(&scene, 0, &IDENTITY_MAT4, &batch, &multi_view, false),
        2
    );

    // Moving View 2 (extra_camera_positions[1]) marks cull_dirty so TLAS membership updates.
    let mut state = SceneAccelerationState::new();
    let mut cfg_v2 = single_view;
    cfg_v2.set_extra_camera_positions(&[[100.0, 0.0, 0.0], [500.0, 0.0, 0.0]]);
    state.set_cull_config(cfg_v2);
    assert!(state.cull_dirty);
    state.cull_dirty = false;
    state.set_cull_config(cfg_v2);
    assert!(!state.cull_dirty);
    cfg_v2.set_extra_camera_positions(&[[100.0, 0.0, 0.0], [550.0, 0.0, 0.0]]);
    state.set_cull_config(cfg_v2);
    assert!(
        state.cull_dirty,
        "moving extra view camera must set cull_dirty to re-evaluate TLAS membership"
    );
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn multi_view_tlas_gpu_executor_updates_membership_when_view1_moves() {
    use crate::executor::WgpuKernelExecutor;
    use crate::types::NativeMeshDesc;
    use forgeax_render_kernel_core::planner::PHYS_DEF_BINDING_SET;
    use forgeax_render_kernel_core::scene::{RetainedRenderScene, OBJ_FLAG_VISIBLE};
    const BINDING_KIND_SCENE_TLAS: u32 = 6;

    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    if !exec.ray_query_supported() {
        return;
    }
    let tri_vb: [f32; 9] = [-1.0, -1.0, 0.0, 1.0, -1.0, 0.0, 0.0, 1.0, 0.0];
    let mut vb_bytes = Vec::with_capacity(tri_vb.len() * 4);
    for v in tri_vb {
        vb_bytes.extend_from_slice(&v.to_le_bytes());
    }
    exec.create_mesh(
        94_001,
        &NativeMeshDesc {
            vertex_layout_id: 0,
            vertex_count: 3,
            index_count: 0,
            is_uint32_index: false,
            topology: 0,
            submeshes: Vec::new(),
            vertex_streams: Vec::new(),
            label: Some("test.mv.tri".to_owned()),
            ..Default::default()
        },
        &vb_bytes,
        None,
    );
    let mut scene = RetainedRenderScene::new();
    for (oid, x) in [(1u32, 10.0f32), (2u32, 510.0f32)] {
        scene.object_ids.push(oid);
        scene.mesh_ids.push(94_001);
        scene.material_ids.push(1);
        scene.layer_masks.push(1);
        scene.obj_flags.push(OBJ_FLAG_VISIBLE);
        scene.skin_slots.push(0);
        scene.submesh_start.push(0);
        scene.submesh_count.push(0);
        scene.draw_params.push([0.0; 8]);
        scene.local_aabb_min.push([-1.0, -1.0, -1.0]);
        scene.local_aabb_max.push([1.0, 1.0, 1.0]);
        scene.world_aabb_min.push([x - 1.0, -1.0, -1.0]);
        scene.world_aabb_max.push([x + 1.0, 1.0, 1.0]);
        scene.transforms.push([
            1.0, 0.0, 0.0, 0.0, //
            0.0, 1.0, 0.0, 0.0, //
            0.0, 0.0, 1.0, 0.0, //
            x, 0.0, 0.0, 1.0,
        ]);
    }
    let rt_cmd = [
        (6u32 << 16) | u32::from(PHYS_DEF_BINDING_SET),
        1u32,
        1u32,
        BINDING_KIND_SCENE_TLAS << 16,
        0u32,
        0u32,
    ];

    // Frame 1: View 0 at (0,0,0) only -> instance at (510,0,0) is culled (TLAS has 1 instance).
    let mut cfg = SceneRtCullConfig::default_for_camera([0.0, 0.0, 0.0]);
    exec.set_rt_cull_config(cfg);
    exec.prepare_scene_acceleration(&scene, &rt_cmd, 1).unwrap();
    assert_eq!(exec.scene_accel_stats().tlas_instance_count, 1);

    // Frame 2: Add View 1 at (500,0,0) -> instance at (510,0,0) is RETAINED (TLAS has 2 instances).
    cfg.set_extra_camera_positions(&[[500.0, 0.0, 0.0]]);
    exec.set_rt_cull_config(cfg);
    exec.prepare_scene_acceleration(&scene, &rt_cmd, 1).unwrap();
    assert_eq!(
        exec.scene_accel_stats().tlas_instance_count,
        2,
        "View 1 at (500,0,0) must retain instance at (510,0,0) in TLAS"
    );

    // Frame 3: Move View 1 away to (-100,0,0) -> instance at (510,0,0) is culled again (TLAS back to 1).
    cfg.set_extra_camera_positions(&[[-100.0, 0.0, 0.0]]);
    exec.set_rt_cull_config(cfg);
    exec.prepare_scene_acceleration(&scene, &rt_cmd, 1).unwrap();
    assert_eq!(exec.scene_accel_stats().tlas_instance_count, 1);
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn compute_mesh_rt_triangles_applies_per_submesh_base_vertex() {
    use forgeax_render_kernel_core::scene::SubmeshRange;

    // 6 interleaved 12B position-only vertices:
    //   0..3 -> XY triangle facing +Z (0,0,0), (1,0,0), (0,1,0)
    //   3..6 -> XZ triangle facing +Y (0,0,0), (0,0,1), (1,0,0)
    let verts: [[f32; 3]; 6] = [
        [0.0, 0.0, 0.0],
        [1.0, 0.0, 0.0],
        [0.0, 1.0, 0.0],
        [0.0, 0.0, 0.0],
        [0.0, 0.0, 1.0],
        [1.0, 0.0, 0.0],
    ];
    let mut vb = Vec::with_capacity(verts.len() * 12);
    for p in verts {
        for c in p {
            vb.extend_from_slice(&c.to_le_bytes());
        }
    }
    // Both submeshes reuse local indices [0, 1, 2]; submesh 1 uses base_vertex = 3.
    let indices = [0u32, 1, 2, 0, 1, 2];
    let submeshes = [
        SubmeshRange {
            first_index: 0,
            index_count: 3,
            base_vertex: 0,
            first_vertex: 0,
            vertex_count: 3,
        },
        SubmeshRange {
            first_index: 3,
            index_count: 3,
            base_vertex: 3,
            first_vertex: 0,
            vertex_count: 3,
        },
    ];
    let tris = compute_mesh_rt_triangles(
        &vb,
        6,
        0,
        12,
        None,
        Some(&indices),
        Some(&submeshes),
        0,
    )
    .expect("packed triangles with base_vertex");
    assert_eq!(tris.len(), 2);
    assert_eq!(
        tris[0][9],
        pack_oct_snorm2x16([0.0, 0.0, 1.0]),
        "submesh 0 face normal must be +Z"
    );
    assert_eq!(
        tris[1][9],
        pack_oct_snorm2x16([0.0, 1.0, 0.0]),
        "submesh 1 face normal must be +Y via base_vertex=3"
    );
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn far_field_wpo_row_routes_to_far_field_tlas_without_vanishing() {
    use crate::executor::WgpuKernelExecutor;
    use crate::types::{NativeMaterialDesc, NativeMeshDesc};
    use forgeax_render_kernel_core::planner::PHYS_DEF_BINDING_SET;
    use forgeax_render_kernel_core::scene::{
        RetainedRenderScene, OBJ_FLAG_RAY_TRACING_FAR_FIELD, OBJ_FLAG_VISIBLE,
    };
    const BINDING_KIND_SCENE_TLAS: u32 = 6;

    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        return;
    };
    if !exec.ray_query_supported() {
        return;
    }

    let tri_vb: [f32; 9] = [-1.0, -1.0, 0.0, 1.0, -1.0, 0.0, 0.0, 1.0, 0.0];
    let mut vb_bytes = Vec::with_capacity(tri_vb.len() * 4);
    for v in tri_vb {
        vb_bytes.extend_from_slice(&v.to_le_bytes());
    }
    exec.create_mesh(
        95_001,
        &NativeMeshDesc {
            vertex_layout_id: 0,
            vertex_count: 3,
            index_count: 0,
            is_uint32_index: false,
            topology: 0,
            submeshes: Vec::new(),
            vertex_streams: Vec::new(),
            label: Some("test.ff.wpo".to_owned()),
            ..Default::default()
        },
        &vb_bytes,
        None,
    );
    exec.create_material(
        95_010,
        &NativeMaterialDesc {
            shader_program_id: 1,
            layout_family_id: 1,
            render_state_bits: 1,
            variant_flags: 0,
            queue: 1001,
            base_color_texture_id: None,
            normal_texture_id: None,
            metallic_roughness_texture_id: None,
            emissive_texture_id: None,
            occlusion_texture_id: None,
            sampler_id: None,
            dynamic_texture_ids: Vec::new(),
            custom_bindings: Vec::new(),
            label: Some("test.ff.wpo.mat".to_owned()),
        },
        &[0u8; 64],
    );
    // Attach a WPO compute shader to the material used by a FarField proxy.
    exec.set_material_rt_wpo_shader(95_010, Some(95_099));

    let mut scene = RetainedRenderScene::new();
    scene.object_ids.push(1);
    scene.mesh_ids.push(95_001);
    scene.material_ids.push(95_010);
    scene.layer_masks.push(1);
    scene
        .obj_flags
        .push(OBJ_FLAG_VISIBLE | OBJ_FLAG_RAY_TRACING_FAR_FIELD);
    scene.skin_slots.push(0);
    scene.submesh_start.push(0);
    scene.submesh_count.push(0);
    scene.draw_params.push([0.0; 8]);
    scene.local_aabb_min.push([-1.0, -1.0, -1.0]);
    scene.local_aabb_max.push([1.0, 1.0, 1.0]);
    scene.world_aabb_min.push([-1.0, -1.0, 500.0]);
    scene.world_aabb_max.push([1.0, 1.0, 502.0]);
    scene.transforms.push([
        1.0, 0.0, 0.0, 0.0, //
        0.0, 1.0, 0.0, 0.0, //
        0.0, 0.0, 1.0, 0.0, //
        0.0, 0.0, 501.0, 1.0,
    ]);

    let rt_cmd = [
        (6u32 << 16) | u32::from(PHYS_DEF_BINDING_SET),
        1u32,
        1u32,
        BINDING_KIND_SCENE_TLAS << 16,
        0u32,
        0u32,
    ];
    exec.prepare_scene_acceleration(&scene, &rt_cmd, 1).unwrap();
    let stats = exec.scene_accel_stats();
    assert_eq!(
        stats.tlas_instance_count, 0,
        "FarField WPO proxy must not appear in near-field TLAS"
    );
    assert_eq!(
        stats.far_field_instance_count, 1,
        "FarField WPO proxy must route to blas_by_key and remain present in far_field_tlas"
    );
}
