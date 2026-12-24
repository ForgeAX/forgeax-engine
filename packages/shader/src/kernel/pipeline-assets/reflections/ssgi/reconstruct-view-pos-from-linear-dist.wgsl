
@group(0) @binding(5) var t_hzb: texture_2d<f32>;

struct SsgiDepthSample {
  valid: bool,
  view_pos: vec3<f32>,
  raw_depth: f32,
  from_hzb: bool,
};

fn reconstruct_view_pos_from_linear_dist(uv_in: vec2<f32>, linear_dist: f32) -> vec3<f32> {
  let zp = u_ssgi.inv_device_z_to_view_z;
  let is_persp = (abs(zp.z) + abs(zp.w)) > 0.0;
  let z_v = -linear_dist;
  let xy_scale = select(1.0, z_v, is_persp);
  let xy = (uv_in * u_ssgi.screen_to_view.xy + u_ssgi.screen_to_view.zw) * xy_scale;
  return vec3<f32>(xy, z_v);
}

fn sample_step_view_pos(
  sample_uv: vec2<f32>,
  stride_px: f32,
  dims: vec2<i32>,
) -> SsgiDepthSample {
  let hzb_mode = u32(max(u_ssgi.hzb_params.x, 0.0) + 0.5);
  // Nyquist-safe furthest-depth HZB threshold: keep near-field / thin geometry (< 4 px stride) on
  // full-res depth, and switch to HZB mip floor(log2(stride_px)) - 2 (cell <= stride / 2) at >= 4 px.
  if (hzb_mode > 0u && stride_px >= 4.0) {
    let max_mip = u32(max(u_ssgi.normal_depth_flags.w, 0.0));
    let desired = max(floor(log2(max(stride_px, 4.0))) - 2.0 + u_ssgi.hzb_params.y, 0.0);
    let mip = min(u32(desired), max_mip);
    let hzb_base = textureDimensions(t_hzb, 0);
    let mip_size = max(hzb_base >> vec2<u32>(mip), vec2<u32>(1u));
    let depth_u = vec2<u32>(max(dims, vec2<i32>(1)));
    let padded = any(hzb_base > max(depth_u / 2u, vec2<u32>(1u)));
    let active_cells = select(vec2<f32>(mip_size), vec2<f32>(depth_u) / exp2(f32(mip + 1u)), padded);
    let max_cell = mip_size - vec2<u32>(1u);
    let cell = min(vec2<u32>(max(sample_uv * active_cells, vec2<f32>(0.0))), max_cell);
    let hzb_val = textureLoad(t_hzb, vec2<i32>(cell), i32(mip)).r;
    if (hzb_mode == 1u) {
      if (!(hzb_val > 0.0 && hzb_val < 1e30)) {
        return SsgiDepthSample(false, vec3<f32>(0.0), 0.0, true);
      }
      return SsgiDepthSample(true, reconstruct_view_pos_from_linear_dist(sample_uv, hzb_val), 0.0, true);
    }
    if (is_sky_depth(hzb_val)) {
      return SsgiDepthSample(false, vec3<f32>(0.0), hzb_val, true);
    }
    return SsgiDepthSample(true, reconstruct_view_pos(sample_uv, hzb_val), hzb_val, true);
  }
  let d = sample_depth_uv(sample_uv, dims);
  if (is_sky_depth(d)) {
    return SsgiDepthSample(false, vec3<f32>(0.0), d, false);
  }
  return SsgiDepthSample(true, reconstruct_view_pos(sample_uv, d), d, false);
}
