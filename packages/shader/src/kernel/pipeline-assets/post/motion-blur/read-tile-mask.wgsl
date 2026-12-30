
fn read_tile_mask(uv: vec2<f32>) -> u32 {
  let tile_xy = clamp(
    vec2<u32>(uv * f32(MOTION_BLUR_TILE_GRID_DIM)),
    vec2<u32>(0u),
    vec2<u32>(MOTION_BLUR_TILE_GRID_DIM - 1u),
  );
  let tile_idx = tile_xy.y * MOTION_BLUR_TILE_GRID_DIM + tile_xy.x;
  let packed = u_mb.tile_masks[tile_idx >> 2u];
  let lane = tile_idx & 3u;
  return select(select(packed.x, packed.y, lane == 1u), select(packed.z, packed.w, lane == 3u), lane >= 2u);
}

// Portable u32 trailing-zero count: WGSL countTrailingZeros lowers to GLSL ES 3.10 findLSB,
// which is unavailable on WebGL2 (GLSL ES 3.00).
fn ctz_u32(v: u32) -> u32 {
  var x = v;
  var n = 0u;
  if ((x & 0x0000ffffu) == 0u) { n = n + 16u; x = x >> 16u; }
  if ((x & 0x000000ffu) == 0u) { n = n + 8u; x = x >> 8u; }
  if ((x & 0x0000000fu) == 0u) { n = n + 4u; x = x >> 4u; }
  if ((x & 0x00000003u) == 0u) { n = n + 2u; x = x >> 2u; }
  if ((x & 0x00000001u) == 0u) { n = n + 1u; }
  return n;
}

// Universal Reverse-Z depth linearization supporting finite Reverse-Z, infinite Reverse-Z
// (p10 == 0, p14 == near -> linear = near / device_z), and orthographic Reverse-Z.
fn linearize_reverse_z(device_z: f32) -> f32 {
  if (device_z <= 0.0) {
    return 1e6;
  }
  if (u_mb.depth_params.z > 0.5) {
    return mix(u_mb.depth_params.y, u_mb.depth_params.x, saturate(device_z));
  }
  return u_mb.depth_params.x / max(device_z + u_mb.depth_params.y, 1e-6);
}

fn load_depth(uv: vec2<f32>, d_dims: vec2<i32>) -> f32 {
  let dp = clamp(vec2<i32>(uv * vec2<f32>(d_dims)), vec2<i32>(0), d_dims - vec2<i32>(1));
  return textureLoad(t_depth, dp, 0);
}

fn compute_pixel_velocity(
  uv: vec2<f32>,
  center_depth: f32,
  center_lin: f32,
  camera_moving: bool,
  initial_mask: u32,
) -> vec2<f32> {
  var vel_uv = vec2<f32>(0.0);
  if (camera_moving && center_depth > 0.0) {
    let ndc_curr = vec4<f32>(uv.x * 2.0 - 1.0, (1.0 - uv.y) * 2.0 - 1.0, center_depth, 1.0);
    let wp_h = u_mb.inv_curr_vp * ndc_curr;
    let wp = wp_h.xyz / max(abs(wp_h.w), 1e-5);
    let prev_clip = u_mb.prev_vp * vec4<f32>(wp, 1.0);
    let prev_ndc = prev_clip.xy / max(abs(prev_clip.w), 1e-5);
    let prev_uv = vec2<f32>(prev_ndc.x * 0.5 + 0.5, 0.5 - prev_ndc.y * 0.5);
    vel_uv = uv - prev_uv;
  }
  var best_speed = length(vel_uv * u_mb.screen.xy);
  var tile_mask = initial_mask;
  while (tile_mask != 0u) {
    let i = ctz_u32(tile_mask);
    tile_mask = tile_mask & (tile_mask - 1u);
    let b = u_mb.obj_bounds[i];
    if (uv.x >= b.x && uv.x <= b.z && uv.y >= b.y && uv.y <= b.w) {
      let vd = u_mb.obj_vel_depth[i];
      // Accept pixels on the moving surface or farther background in its swept wake;
      // reject strictly closer foreground occluders using linearized Reverse-Z depth.
      let obj_near_lin = linearize_reverse_z(vd.w);
      let occ_tol = max(0.05, obj_near_lin * 0.05);
      if (center_lin >= obj_near_lin - occ_tol) {
        let obj_vel = vd.xy;
        let spd = length(obj_vel * u_mb.screen.xy);
        if (spd > best_speed) {
          best_speed = spd;
          vel_uv = obj_vel;
        }
      }
    }
  }
  return vel_uv;
}
