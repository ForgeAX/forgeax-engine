
// Shared UE 5.9.0 Frustum-Aligned Translucency Volume GI math, Reverse-Z depth helpers,
// HZB visibility culling, depth-pullback offset constraints, and 2-Band RGB SH codec.
// Requires module-scope binding `u_tv: TranslucencyVolumeUniforms`.

struct TranslucencyVolumeUniforms {
  unjittered_inv_vp: mat4x4<f32>,    // 0..64:   inv(unjittered ViewProj)
  prev_unjittered_vp: mat4x4<f32>,   // 64..128: prev unjittered ViewProj
  grid_size: vec4<u32>,              // 128..144: x=gridW, y=gridH, z=gridZ(32), w=octRes(3)
  z_params: vec4<f32>,               // 144..160: x=logZScale(1.0), y=logZOffset(1.0), z=zScale, w=endDist(80.0)
  frame_jitter: vec4<f32>,           // 160..176: xyz=Halton(2,3,5), w=dirJitterFrameIdx(0..7)
  proj_params: vec4<f32>,            // 176..192: x=nearM, y=farM, z=isOrtho(0/1), w=nearOverFar
  depth_bias_params: vec4<f32>,      // 192..208: x=centerOffset(0.5), y=offsetThreshold(1.0), z=historyWeight(0.9), w=historyValid(0/1)
  rc_params: vec4<u32>,              // 208..224: x=rcClipmapBias(1), y=frameIndex, z=active(0/1), w=0
};

struct TvSpatialFilterParams {
  dir_count: vec4<i32>,              // xyz=axis direction, w=sampleCount(3)
  gauss: vec4<f32>,                  // x=stdDev(5.0), y=1/(2*s*s), z=1/(s*sqrt(2*PI)), w=passIndex(0/1/2)
};

struct TvTwoBandShRgb {
  r: vec4<f32>,
  g: vec4<f32>,
  b: vec4<f32>,
};

fn tv_depth_from_z_slice(z_slice: f32) -> f32 {
  let inv_z_scale = 1.0 / max(u_tv.z_params.z, 1e-5);
  return max((exp2(max(z_slice, 0.0) * inv_z_scale) - u_tv.z_params.y) / max(u_tv.z_params.x, 1e-5), 0.0);
}

fn tv_z_slice_from_depth(scene_depth: f32) -> f32 {
  return log2(max(scene_depth * u_tv.z_params.x + u_tv.z_params.y, 1e-5)) * u_tv.z_params.z;
}

fn tv_device_z_to_depth(device_z: f32) -> f32 {
  let cz = clamp(device_z, 0.0, 1.0);
  let near_m = max(u_tv.proj_params.x, 1e-4);
  let far_m = max(u_tv.proj_params.y, near_m + 0.1);
  if (u_tv.proj_params.z >= 0.5) {
    return far_m - cz * (far_m - near_m);
  }
  return near_m / max(cz + (1.0 - cz) * u_tv.proj_params.w, 1e-7);
}

fn tv_depth_to_device_z(scene_depth: f32) -> f32 {
  let near_m = max(u_tv.proj_params.x, 1e-4);
  let far_m = max(u_tv.proj_params.y, near_m + 0.1);
  if (u_tv.proj_params.z >= 0.5) {
    return clamp((far_m - scene_depth) / max(far_m - near_m, 1e-7), 0.0, 1.0);
  }
  let inv_ratio = near_m / max(scene_depth, 1e-7);
  return clamp((inv_ratio - u_tv.proj_params.w) / max(1.0 - u_tv.proj_params.w, 1e-7), 0.0, 1.0);
}

fn tv_cell_world_pos(grid_coord: vec3<u32>, cell_offset: vec3<f32>) -> vec3<f32> {
  let vol_uv = (vec2<f32>(grid_coord.xy) + cell_offset.xy) / max(vec2<f32>(u_tv.grid_size.xy), vec2<f32>(1.0));
  let ndc_xy = vec2<f32>(vol_uv.x * 2.0 - 1.0, 1.0 - vol_uv.y * 2.0);
  let scene_depth = max(tv_depth_from_z_slice(max(f32(grid_coord.z) + cell_offset.z, 0.0)), u_tv.proj_params.x);
  let dev_z = tv_depth_to_device_z(scene_depth);
  let wp_h = u_tv.unjittered_inv_vp * vec4<f32>(ndc_xy, dev_z, 1.0);
  return wp_h.xyz / max(abs(wp_h.w), 1e-5) * select(-1.0, 1.0, wp_h.w >= 0.0);
}

fn tv_world_to_volume_uvw(world_pos: vec3<f32>, world_to_clip: mat4x4<f32>) -> vec4<f32> {
  let clip = world_to_clip * vec4<f32>(world_pos, 1.0);
  if (u_tv.proj_params.z < 0.5 && clip.w <= 1e-4) {
    return vec4<f32>(-1.0, -1.0, -1.0, 0.0);
  }
  let inv_w = 1.0 / max(abs(clip.w), 1e-5);
  let screen_uv = vec2<f32>(clip.x * inv_w * 0.5 + 0.5, 0.5 - clip.y * inv_w * 0.5);
  let ndc_z = clip.z * inv_w;
  let view_z = select(
    max(clip.w, 0.0),
    u_tv.proj_params.y - ndc_z * (u_tv.proj_params.y - u_tv.proj_params.x),
    u_tv.proj_params.z >= 0.5,
  );
  let z_slice = tv_z_slice_from_depth(view_z);
  let norm_z = z_slice / max(f32(u_tv.grid_size.z), 1.0);
  let in_bounds =
    screen_uv.x >= 0.0 && screen_uv.x < 1.0 &&
    screen_uv.y >= 0.0 && screen_uv.y < 1.0 &&
    norm_z >= 0.0 && norm_z < 1.0;
  return vec4<f32>(screen_uv, norm_z, select(0.0, 1.0, in_bounds));
}

// Conservative Furthest-HZB check across 3x3 coarsest mip<=5 footprint (UE FloorLog2(GridPixelSize)-1).
// Matches UE 5.9.0 LumenTranslucencyVolumeLightingShared.ush:85-103 (IsFroxelVisible).
fn tv_max_visible_depth(grid_xy: vec2<u32>, t_hzb: texture_2d<f32>) -> f32 {
  let hzb_mip = clamp(i32(textureNumLevels(t_hzb)) - 1, 0, 5);
  let m_dims = max(vec2<i32>(textureDimensions(t_hzb, hzb_mip)), vec2<i32>(1));
  let uv = (vec2<f32>(grid_xy) + vec2<f32>(0.5)) / max(vec2<f32>(u_tv.grid_size.xy), vec2<f32>(1.0));
  let center = vec2<i32>(floor(uv * vec2<f32>(m_dims)));
  var min_dev_z = 1.0;
  for (var dy = -1; dy <= 1; dy = dy + 1) {
    for (var dx = -1; dx <= 1; dx = dx + 1) {
      let px = clamp(center + vec2<i32>(dx, dy), vec2<i32>(0), m_dims - vec2<i32>(1));
      min_dev_z = min(min_dev_z, textureLoad(t_hzb, px, hzb_mip).r);
    }
  }
  if (min_dev_z <= 1e-6) {
    return 1e6;
  }
  return tv_device_z_to_depth(min_dev_z);
}

fn tv_is_froxel_visible(grid_coord: vec3<u32>, t_hzb: texture_2d<f32>) -> bool {
  let max_vis_depth = tv_max_visible_depth(grid_coord.xy, t_hzb);
  // TrilinearFootprintBias = -1.0 keeps the froxel layer immediately behind a surface valid.
  let froxel_min_depth = tv_depth_from_z_slice(max(f32(grid_coord.z) - 1.0, 0.0));
  return froxel_min_depth < max_vis_depth;
}

// UE 5.9.0 FroxelGrid.ush:45-62 ApplyFroxelGridDepthConstraintsToOffset:
// Pulls froxel center forward in front of nearby opaque surfaces to eliminate self-intersection & leaking.
fn tv_apply_depth_constraints(
  grid_coord: vec3<u32>,
  t_depth: texture_depth_2d,
  cell_offset: ptr<function, vec3<f32>>,
) {
  let offset_bias = u_tv.depth_bias_params.x;
  let threshold = u_tv.depth_bias_params.y;
  if (offset_bias < 0.0) {
    return;
  }
  let d_dims = max(vec2<i32>(textureDimensions(t_depth, 0)), vec2<i32>(1));
  let uv = clamp(
    (vec2<f32>(grid_coord.xy) + (*cell_offset).xy) / max(vec2<f32>(u_tv.grid_size.xy), vec2<f32>(1.0)),
    vec2<f32>(0.0),
    vec2<f32>(1.0),
  );
  let px = clamp(vec2<i32>(uv * vec2<f32>(d_dims)), vec2<i32>(0), d_dims - vec2<i32>(1));
  let raw_dev_z = textureLoad(t_depth, px, 0);
  if (raw_dev_z <= 1e-6) {
    return;
  }
  let scene_depth = tv_device_z_to_depth(raw_dev_z);
  let depth_slice = tv_z_slice_from_depth(scene_depth) - offset_bias;
  let sample_slice = f32(grid_coord.z) + (*cell_offset).z;
  let delta = depth_slice - sample_slice;
  if (delta < 0.0 && -delta < threshold) {
    (*cell_offset).z = max((*cell_offset).z + delta, -f32(grid_coord.z));
  }
}

// UE 5.9.0 SHCommon.ush:225-234 SHBasisFunction (2-band real SH).
fn tv_sh_basis(d: vec3<f32>) -> vec4<f32> {
  return vec4<f32>(
    0.28209479,
    -0.48860251 * d.y,
    0.48860251 * d.z,
    -0.48860251 * d.x,
  );
}

fn tv_sh_zero() -> TvTwoBandShRgb {
  return TvTwoBandShRgb(vec4<f32>(0.0), vec4<f32>(0.0), vec4<f32>(0.0));
}

fn tv_sh_accum(acc: TvTwoBandShRgb, basis: vec4<f32>, color: vec3<f32>) -> TvTwoBandShRgb {
  return TvTwoBandShRgb(
    acc.r + basis * color.r,
    acc.g + basis * color.g,
    acc.b + basis * color.b,
  );
}

fn tv_sh_scale(sh: TvTwoBandShRgb, s: f32) -> TvTwoBandShRgb {
  return TvTwoBandShRgb(sh.r * s, sh.g * s, sh.b * s);
}

fn tv_sh_mix(a: TvTwoBandShRgb, b: TvTwoBandShRgb, t: f32) -> TvTwoBandShRgb {
  return TvTwoBandShRgb(mix(a.r, b.r, t), mix(a.g, b.g, t), mix(a.b, b.b, t));
}

// UE 5.9.0 TranslucencyVolumeEncoding.ush:13-38 EncodeTranslucencyVolumeSH / DecodeTranslucencyVolumeSH.
fn tv_encode_sh_ambient(sh: TvTwoBandShRgb) -> vec3<f32> {
  return max(vec3<f32>(sh.r.x, sh.g.x, sh.b.x), vec3<f32>(0.0));
}

fn tv_encode_sh_directional(sh: TvTwoBandShRgb) -> vec3<f32> {
  let lw = vec3<f32>(0.2126, 0.7152, 0.0722);
  let c0 = vec3<f32>(sh.r.y, sh.g.y, sh.b.y);
  let c1 = vec3<f32>(sh.r.z, sh.g.z, sh.b.z);
  let c2 = vec3<f32>(sh.r.w, sh.g.w, sh.b.w);
  return vec3<f32>(dot(c0, lw), dot(c1, lw), dot(c2, lw));
}

fn tv_decode_sh(ambient_in: vec3<f32>, directional: vec3<f32>) -> TvTwoBandShRgb {
  let amb = max(ambient_in, vec3<f32>(0.0));
  let lum = dot(amb, vec3<f32>(0.2126, 0.7152, 0.0722));
  let norm_amb = amb / (lum + 1e-5);
  return TvTwoBandShRgb(
    vec4<f32>(amb.r, directional * norm_amb.r),
    vec4<f32>(amb.g, directional * norm_amb.g),
    vec4<f32>(amb.b, directional * norm_amb.b),
  );
}
