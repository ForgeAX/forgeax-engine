// Signed view-space Z depth (-viewZ) for CSM cascade selection (DTL-P0-6),
// falling back to radial distance only when view_mat is zeroed.
fn shadow_view_depth(world_pos: vec3<f32>, fallback_dist: f32) -> f32 {
  let vz_row = vec3<f32>(u_view.view_mat[0].z, u_view.view_mat[1].z, u_view.view_mat[2].z);
  if (dot(vz_row, vz_row) < 1e-6) {
    return fallback_dist;
  }
  let view_z = (u_view.view_mat * vec4<f32>(world_pos, 1.0)).z;
  return max(-view_z, 0.0);
}

__FX_CASCADE_LAYER__
fn eval_dir_shadow_unified(
  world_pos: vec3<f32>,
  n: vec3<f32>,
  cam_dist: f32,
  pixel_xy: vec2<f32>,
  is_primary: bool,
  fixed_slot: u32,
  depth_bias: f32,
  normal_bias: f32,
) -> f32 {
  if (__FX_NO_CSM__ || u_view.light_meta.y == 0u) { return 1.0; }
  let cascaded = is_primary && !__FX_SINGLE_CSM__;
  var chosen = select(fixed_slot, 0u, is_primary);
  var count = 1u;
  var view_depth = 0.0;
  if (cascaded) {
    count = clamp(u_view.light_meta.w, 1u, 4u);
    view_depth = shadow_view_depth(world_pos, cam_dist);
    chosen = pick_cascade_layer(view_depth, count);
  }
  // Share one PCF call site. Inlining two full filters also duplicates
  // the PCSS path in generic pipelines, even when a frame needs only one.
  let has_next = cascaded && chosen + 1u < count;
  var visibility = 1.0;
  var weight = 1.0;
  for (var offset = 0u; offset < 2u; offset++) {
    let tap = sample_cascade_pcf(chosen + offset, world_pos, n, pixel_xy, true, depth_bias, normal_bias);
    if (tap.y <= 0.5) {
      if (!has_next) { break; }
      continue;
    }
    if (offset == 1u) { return mix(visibility, tap.x, weight); }
    visibility = tap.x;
    if (!has_next) { break; }

    let splits = u_view.cascade_splits;
    let bounds = select(select(splits.xy, splits.yz, chosen == 2u), vec2<f32>(0.0, splits.x), chosen == 0u);
    let start = bounds.y - max(bounds.y - bounds.x, 1e-4) * splits.w;
    if (splits.w <= 0.001 || view_depth <= start || view_depth > bounds.y) { break; }
    weight = smoothstep(start, bounds.y, view_depth);
  }
  return visibility;
}
