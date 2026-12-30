
// Pass RC-1: Mark used 8-corner trilinear probe cells in rc_indir around visible GBuffer surfaces
// (MarkRadianceProbesUsedByGBuffer / MarkRadianceProbesUsedByScreenProbesCS).

@group(0) @binding(0) var<uniform> u_dynamic_gi: DynamicGiUniforms;
@group(0) @binding(1) var<uniform> u_rc: RcUniforms;
@group(0) @binding(2) var t_depth: texture_depth_2d;
@group(0) @binding(3) var t_normal: texture_2d<f32>;
@group(0) @binding(4) var<storage, read_write> rc_indir_curr: array<u32>;
@group(0) @binding(5) var<storage, read> sp_probe_hdr0: array<vec4<f32>>;
@group(0) @binding(6) var<storage, read> sp_probe_hdr1: array<vec4<f32>>;
@group(0) @binding(7) var<storage, read> sp_ctrl: array<u32>;

fn mark_trilinear_corners(pos: vec3<f32>, clipmap: u32) -> f32 {
  let res = i32(u_rc.params0.x);
  let origin_f = u_rc.clipmap_origin[clipmap];
  let origin_cell = vec3<i32>(round(origin_f.xyz));
  let spacing = origin_f.w;
  let f = pos / spacing - vec3<f32>(origin_cell) - vec3<f32>(0.5);
  let max_c = f32(res - 1);
  if (f.x < 0.0 || f.x > max_c || f.y < 0.0 || f.y > max_c || f.z < 0.0 || f.z > max_c) {
    return -1.0;
  }
  let base = vec3<i32>(floor(f));
  for (var dz = 0; dz <= 1; dz = dz + 1) {
    for (var dy = 0; dy <= 1; dy = dy + 1) {
      for (var dx = 0; dx <= 1; dx = dx + 1) {
        let lc = clamp(base + vec3<i32>(dx, dy, dz), vec3<i32>(0), vec3<i32>(res - 1));
        rc_indir_curr[rc_indir_index(lc, clipmap, u_rc.params0.x)] = RC_USED_PROBE_INDEX;
      }
    }
  }
  let edge_x = min(f.x, max_c - f.x);
  let edge_y = min(f.y, max_c - f.y);
  let edge_z = min(f.z, max_c - f.z);
  return min(edge_x, min(edge_y, edge_z));
}

fn mark_world_surface(wp: vec3<f32>, wn: vec3<f32>) {
  let to_cam = u_dynamic_gi.cam_pos_maxdist.xyz - wp;
  let cam_d = length(to_cam);
  let view_dir = select(wn, to_cam / max(cam_d, 1e-4), cam_d > 1e-4);
  let max_safe_bias = min(cam_d * 0.45, 0.85);
  let num_clipmaps = u_rc.params0.y;
  for (var c: u32 = 0u; c < num_clipmaps; c = c + 1u) {
    let spacing = u_rc.clipmap_origin[c].w;
    let raw_bias = (wn * 0.2 + view_dir * 0.8) * (0.75 * spacing);
    let bias_len = length(raw_bias);
    let bias_vec = select(raw_bias, raw_bias * (max_safe_bias / max(bias_len, 1e-4)), bias_len > max_safe_bias);
    let edge = mark_trilinear_corners(wp + bias_vec, c);
    if (edge >= 0.0) {
      // Near the outer 2-cell border of clipmap c, also mark clipmap c+1 for seamless cascade blend.
      if (edge < 2.0 && c + 1u < num_clipmaps) {
        let s_next = u_rc.clipmap_origin[c + 1u].w;
        let rb2 = (wn * 0.2 + view_dir * 0.8) * (0.75 * s_next);
        let bl2 = length(rb2);
        let bv2 = select(rb2, rb2 * (max_safe_bias / max(bl2, 1e-4)), bl2 > max_safe_bias);
        let _m = mark_trilinear_corners(wp + bv2, c + 1u);
      }
      return;
    }
  }
}

fn mark_camera_l0_neighborhood() {
  let res = i32(u_rc.params0.x);
  let o0 = vec3<i32>(round(u_rc.clipmap_origin[0].xyz));
  let s0 = u_rc.clipmap_origin[0].w;
  let cam_lc = vec3<i32>(floor(u_dynamic_gi.cam_pos_maxdist.xyz / s0)) - o0;
  for (var dz = -1; dz <= 1; dz = dz + 1) {
    for (var dy = -1; dy <= 1; dy = dy + 1) {
      for (var dx = -1; dx <= 1; dx = dx + 1) {
        let lc = cam_lc + vec3<i32>(dx, dy, dz);
        if (all(lc >= vec3<i32>(0)) && all(lc < vec3<i32>(res))) {
          rc_indir_curr[rc_indir_index(lc, 0u, u_rc.params0.x)] = RC_USED_PROBE_INDEX;
        }
      }
    }
  }
}

fn mark_placed_screen_probe(probe_idx: u32, grid_w: u32, grid_h: u32) {
  let uniform_count = grid_w * grid_h;
  let max_adaptive = u32(u_dynamic_gi.rc_origin0.y + 0.5);
  let total_probes = uniform_count + min(sp_ctrl[1], max_adaptive);
  if (probe_idx < total_probes && probe_idx < arrayLength(&sp_probe_hdr0)) {
    let h1 = sp_probe_hdr1[probe_idx];
    if (h1.w >= 0.5) {
      let wp = sp_probe_hdr0[probe_idx].xyz;
      let wn = dynamic_gi_safe_normalize(h1.xyz, vec3<f32>(0.0, 1.0, 0.0));
      mark_world_surface(wp, wn);
    }
  }
}

@compute @workgroup_size(8, 8, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (u_rc.params2.y == 0u) {
    return;
  }
  let grid_w = u32(max(u_dynamic_gi.probe_grid.x, 1.0));
  let grid_h = u32(max(u_dynamic_gi.probe_grid.y, 1.0));
  let atlas_h = max(u32(u_dynamic_gi.rc_origin0.x + 0.5), grid_h);
  let sp_mode = u32(u_dynamic_gi.gi_params.z + 0.5) == 2u;
  if (gid.x >= grid_w || gid.y >= select(grid_h, atlas_h, sp_mode)) {
    return;
  }

  // Thread (0, 0) also marks a 3x3x3 neighborhood around camera in L0 so open-sky / close-up
  // views always retain valid near-camera probes.
  if (gid.x == 0u && gid.y == 0u) {
    mark_camera_l0_neighborhood();
  }

  // MarkRadianceProbesUsedByScreenProbesCS: when Screen Probe placement has run
  // (Uniform + Adaptive), mark Radiance Cache cells directly from placed probe positions.
  if (sp_mode) {
    mark_placed_screen_probe(gid.y * grid_w + gid.x, grid_w, grid_h);
    return;
  }

  let d_dims = vec2<i32>(textureDimensions(t_depth, 0));
  let n_dims = vec2<i32>(textureDimensions(t_normal, 0));
  let n_mode = u32(u_dynamic_gi.screen_frame.w + 0.5);
  let tile_size = max(1, i32(u_dynamic_gi.sp_scalability.x + 0.5));
  let tile_origin = vec2<i32>(gid.xy) * tile_size;
  let q1 = max(1, tile_size >> 2);
  let q3 = max(q1, (tile_size * 3) >> 2);

  // Irradiance-field fallback: sample 2x2 sub-points inside each tile.
  let sub_offs = array<vec2<i32>, 4>(
    vec2<i32>(q1, q1),
    vec2<i32>(q3, q1),
    vec2<i32>(q1, q3),
    vec2<i32>(q3, q3),
  );
  for (var k = 0; k < 4; k = k + 1) {
    let px = clamp(tile_origin + sub_offs[k], vec2<i32>(0), d_dims - vec2<i32>(1));
    let depth = textureLoad(t_depth, px, 0);
    if (depth <= 0.0) {
      continue;
    }
    let uv = (vec2<f32>(px) + vec2<f32>(0.5)) / max(vec2<f32>(d_dims), vec2<f32>(1.0));
    let npx = clamp(vec2<i32>(uv * vec2<f32>(n_dims)), vec2<i32>(0), n_dims - vec2<i32>(1));
    let raw_n = textureLoad(t_normal, npx, 0).xyz;
    if (dot(raw_n, raw_n) < 1e-4) {
      continue;
    }
    let wn = dynamic_gi_decode_normal(raw_n, n_mode, u_dynamic_gi.inv_view);
    let wp = dynamic_gi_reconstruct_world(uv, depth, u_dynamic_gi.inv_view_proj);
    mark_world_surface(wp, wn);
  }
}

// Tight 1D indirect entry point for Screen Probe mode: dispatched with (ceil(totalProbes/64), 1, 1).
@compute @workgroup_size(64, 1, 1)
fn cs_main_sp_indirect(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (u_rc.params2.y == 0u) {
    return;
  }
  let grid_w = u32(max(u_dynamic_gi.probe_grid.x, 1.0));
  let grid_h = u32(max(u_dynamic_gi.probe_grid.y, 1.0));
  if (gid.x == 0u) {
    mark_camera_l0_neighborhood();
  }
  mark_placed_screen_probe(gid.x, grid_w, grid_h);
}
