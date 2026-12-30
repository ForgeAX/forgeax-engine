
// Pass 4A: Uniform Screen Probe Placement (8x8 / 16x16 / 32x32) + 16-pt Footprint Disocclusion + Probe Speed.
// Writes uniform probes into sp_probe_hdr0 / sp_probe_hdr1 / sp_probe_speed and records
// current uniform probe positions into out_sp_hdr0_hist for next-frame reprojection.

@group(0) @binding(0) var<uniform> u_dynamic_gi: DynamicGiUniforms;
@group(0) @binding(1) var t_depth: texture_depth_2d;
@group(0) @binding(2) var t_normal: texture_2d<f32>;
@group(0) @binding(3) var t_gi_geom_hist: texture_2d<f32>;
@group(0) @binding(4) var t_scene_velocity: texture_2d<u32>;
@group(0) @binding(5) var<storage, read_write> sp_probe_hdr0: array<vec4<f32>>;
@group(0) @binding(6) var<storage, read_write> sp_probe_hdr1: array<vec4<f32>>;
@group(0) @binding(7) var<storage, read_write> sp_probe_speed: array<f32>;
@group(0) @binding(8) var<storage, read_write> sp_adaptive_header: array<u32>;
@group(0) @binding(9) var out_sp_hdr0_hist: texture_storage_2d<rgba16float, write>;

fn sp_tile_jitter(frame_u: u32, tile_size: i32) -> vec2<i32> {
  let s = dynamic_gi_sobol8(frame_u);
  return clamp(vec2<i32>(floor(s * f32(tile_size))), vec2<i32>(0), vec2<i32>(tile_size - 1));
}

//exact previous-frame camera distance
// from 3D velocity (previous DeviceZ in t_scene_velocity.y + prev_inv_view_proj), avoiding the
// 3x depth-threshold hack for moving objects.
fn sp_expected_prev_dist(
  uv: vec2<f32>,
  prev_uv: vec2<f32>,
  curr_wp: vec3<f32>,
  has_obj_vel: bool,
) -> f32 {
  var prev_wp = curr_wp;
  if (has_obj_vel) {
    let v_dims = vec2<i32>(textureDimensions(t_scene_velocity, 0));
    let vp = clamp(vec2<i32>(uv * vec2<f32>(v_dims)), vec2<i32>(0), v_dims - vec2<i32>(1));
    let vel_y = textureLoad(t_scene_velocity, vp, 0).y;
    if (vel_y != 0u && vel_y != SCENE_VELOCITY_INVALID_DEPTH) {
      let prev_z = dynamic_gi_decode_scene_velocity_prev_depth(vel_y);
      if (prev_z > 0.0 && prev_z <= 1.0) {
        prev_wp = dynamic_gi_reconstruct_world(prev_uv, prev_z, u_dynamic_gi.prev_inv_view_proj);
      }
    }
  }
  return max(length(prev_wp - u_dynamic_gi.prev_cam_pos.xyz), 0.1);
}

@compute @workgroup_size(8, 8, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let grid_w = i32(u_dynamic_gi.probe_grid.x + 0.5);
  let grid_h = i32(u_dynamic_gi.probe_grid.y + 0.5);
  let pc = vec2<i32>(gid.xy);
  if (pc.x >= grid_w || pc.y >= grid_h) {
    return;
  }

  let tile_idx = u32(pc.y * grid_w + pc.x);
  sp_adaptive_header[tile_idx] = 0u;

  let mode_code = u32(u_dynamic_gi.gi_params.z + 0.5);
  if (mode_code != 2u) {
    sp_probe_hdr0[tile_idx] = vec4<f32>(0.0);
    sp_probe_hdr1[tile_idx] = vec4<f32>(0.0);
    sp_probe_speed[tile_idx] = 0.0;
    textureStore(out_sp_hdr0_hist, pc, vec4<f32>(0.0));
    return;
  }

  let tile_size = i32(select(u32(u_dynamic_gi.sp_scalability.x + 0.5), 16u, u_dynamic_gi.sp_scalability.x < 1.0));
  let d_dims = vec2<i32>(textureDimensions(t_depth, 0));
  let n_dims = vec2<i32>(textureDimensions(t_normal, 0));
  let n_mode = u32(u_dynamic_gi.screen_frame.w + 0.5);
  let frame_u = u32(u_dynamic_gi.screen_frame.z);
  let tile_jit = sp_tile_jitter(frame_u, tile_size);
  let tile_origin = pc * tile_size;

  var chosen = clamp(tile_origin + tile_jit, vec2<i32>(0), d_dims - vec2<i32>(1));
  var depth = textureLoad(t_depth, chosen, 0);
  if (depth <= 0.0) {
    let half_tile = tile_size / 2;
    chosen = clamp(tile_origin + vec2<i32>(half_tile, half_tile), vec2<i32>(0), d_dims - vec2<i32>(1));
    depth = textureLoad(t_depth, chosen, 0);
  }

  var wp = vec3<f32>(0.0);
  var wn = vec3<f32>(0.0, 1.0, 0.0);
  var cam_d = 0.0;
  var valid = 0.0;
  var probe_speed = 0.0;
  var is_spherical = false;

  if (depth > 0.0) {
    let uv = (vec2<f32>(chosen) + vec2<f32>(0.5)) / max(vec2<f32>(d_dims), vec2<f32>(1.0));
    let np = clamp(vec2<i32>(uv * vec2<f32>(n_dims)), vec2<i32>(0), n_dims - vec2<i32>(1));
    let raw_n4 = textureLoad(t_normal, np, 0);
    let raw_n = raw_n4.xyz;
    if (dot(raw_n, raw_n) > 1e-4) {
      let shading_model = u32(max(raw_n4.w, 0.0) + 0.5);
      is_spherical = dynamic_gi_has_spherical_visibility(shading_model);
      wn = dynamic_gi_decode_normal(raw_n, n_mode, u_dynamic_gi.inv_view);
      wp = dynamic_gi_reconstruct_world(uv, depth, u_dynamic_gi.inv_view_proj);
      cam_d = length(wp - u_dynamic_gi.cam_pos_maxdist.xyz);
      valid = 1.0;

      // footprint disocclusion (>= 40% disoccluded samples across tile) + probe world speed.
      if (u_dynamic_gi.refl_params.w > 0.5) {
        let g_dims = vec2<i32>(textureDimensions(t_gi_geom_hist, 0));
        let sub_step = max(tile_size / 4, 1);
        let sub_half = max(sub_step / 2, 0);
        var valid_pts = 0u;
        var disocc_pts = 0u;
        for (var sy = 0; sy < 4; sy = sy + 1) {
          for (var sx = 0; sx < 4; sx = sx + 1) {
            let sp = clamp(
              tile_origin + vec2<i32>(sx * sub_step + sub_half, sy * sub_step + sub_half),
              vec2<i32>(0),
              d_dims - vec2<i32>(1),
            );
            let sd = textureLoad(t_depth, sp, 0);
            if (sd <= 0.0) {
              continue;
            }
            valid_pts += 1u;
            let suv = (vec2<f32>(sp) + vec2<f32>(0.5)) / max(vec2<f32>(d_dims), vec2<f32>(1.0));
            let swp = dynamic_gi_reconstruct_world(suv, sd, u_dynamic_gi.inv_view_proj);
            let snp = clamp(vec2<i32>(suv * vec2<f32>(n_dims)), vec2<i32>(0), n_dims - vec2<i32>(1));
            let sraw_n = textureLoad(t_normal, snp, 0).xyz;
            let swn = dynamic_gi_decode_normal(sraw_n, n_mode, u_dynamic_gi.inv_view);
            let reproj = dynamic_gi_reproject_pixel(suv, sd, t_scene_velocity, u_dynamic_gi);
            var pt_disocc = true;
            if (reproj.valid) {
              let hp = clamp(vec2<i32>(reproj.prev_uv * vec2<f32>(g_dims)), vec2<i32>(0), g_dims - vec2<i32>(1));
              let pg = textureLoad(t_gi_geom_hist, hp, 0);
              let exp_prev_d = sp_expected_prev_dist(suv, reproj.prev_uv, swp, reproj.has_obj_vel);
              let vdir = dynamic_gi_safe_normalize(u_dynamic_gi.cam_pos_maxdist.xyz - swp, swn);
              let ndv = saturate(dot(swn, vdir));
              let d_tol = exp_prev_d * 0.012 / max(mix(0.1, 1.0, ndv), 0.1);
              let prev_nf = dynamic_gi_unpack_gi_frames(pg.w);
              if (pg.z > 1e-3 && abs(pg.z - exp_prev_d) < d_tol && prev_nf >= 4.0) {
                pt_disocc = false;
              }
            }
            if (pt_disocc) {
              disocc_pts += 1u;
            }
          }
        }
        if (valid_pts > 0u && f32(disocc_pts) >= f32(valid_pts) * 0.4) {
          valid = 2.0;
        }
        // Estimate probe object world speed via 3D velocity reprojection (prev_inv_view_proj + prev Z).
        let p_reproj = dynamic_gi_reproject_pixel(uv, depth, t_scene_velocity, u_dynamic_gi);
        if (p_reproj.has_obj_vel && p_reproj.valid) {
          let prev_wp = dynamic_gi_reconstruct_prev_world_3d(
            uv,
            p_reproj.prev_uv,
            wp,
            t_scene_velocity,
            t_gi_geom_hist,
            u_dynamic_gi,
          );
          probe_speed = length(wp - prev_wp);
        }
      }
    }
  }

  let hdr0 = vec4<f32>(wp, cam_d);
  sp_probe_hdr0[tile_idx] = hdr0;
  sp_probe_hdr1[tile_idx] = vec4<f32>(wn, valid);
  // Encode HasSphericalVisibility (TwoSidedFoliage / Subsurface) in the sign bit of sp_probe_speed.
  sp_probe_speed[tile_idx] = select(max(probe_speed, 0.0), -(max(probe_speed, 0.0) + 1e-5), is_spherical);
  textureStore(out_sp_hdr0_hist, pc, hdr0);
}
