
const PI: f32 = 3.141592654;

__FX_TPL_0__

struct SceneLightGpu {
  position_range: vec4<f32>,
  direction_intensity: vec4<f32>,
  color_outer_cos: vec4<f32>,
  flags_meta: vec4<u32>,
  extra: vec4<f32>,
  source_ext: vec4<f32>,
};

struct ForwardShadowProjectUniform {
  inv_view_proj: mat4x4<f32>,
  view_mat: mat4x4<f32>,
  inv_proj: mat4x4<f32>,
  spot_volume: array<mat4x4<f32>, 4>,
  effects: vec4<f32>,
  ao_params: vec4<f32>,
  cs_light_dir_len: vec4<f32>,
  cs_proj_meta: vec4<f32>,
  spot_fade: vec4<f32>,
  point_fade: vec4<f32>,
  viewport: vec4<f32>,
};

@group(0) @binding(0) var<uniform> u_view: ViewUniform;
@group(0) @binding(1) var<storage, read> s_lights: array<SceneLightGpu>;
@group(0) @binding(2) var s_shadow: sampler_comparison;
@group(0) @binding(3) var t_shadow: texture_depth_2d;
@group(0) @binding(4) var<uniform> u_proj: ForwardShadowProjectUniform;
@group(0) @binding(5) var s_depth_nonfilter: sampler;

@group(1) @binding(0) var t_scene_depth: texture_depth_2d;

__FX_TPL_1__
__FX_TPL_2__
__FX_TPL_3__
__FX_TPL_4__

fn proj_world_pos(px: vec2<i32>, dims: vec2<f32>, depth: f32) -> vec3<f32> {
  let uv = (vec2<f32>(px) + vec2<f32>(0.5)) / dims;
  let ndc = vec4<f32>(uv.x * 2.0 - 1.0, (1.0 - uv.y) * 2.0 - 1.0, depth, 1.0);
  let wp = u_proj.inv_view_proj * ndc;
  return wp.xyz / max(abs(wp.w), 1e-6) * select(-1.0, 1.0, wp.w >= 0.0);
}

fn proj_reconstruct_normal(px: vec2<i32>, idims: vec2<i32>, dims: vec2<f32>, d_c: f32, p_c: vec3<f32>) -> vec3<f32> {
  let p_l = clamp(px + vec2<i32>(-1, 0), vec2<i32>(0), idims - vec2<i32>(1));
  let p_r = clamp(px + vec2<i32>(1, 0), vec2<i32>(0), idims - vec2<i32>(1));
  let p_u = clamp(px + vec2<i32>(0, -1), vec2<i32>(0), idims - vec2<i32>(1));
  let p_d = clamp(px + vec2<i32>(0, 1), vec2<i32>(0), idims - vec2<i32>(1));
  let dl = textureLoad(t_scene_depth, p_l, 0);
  let dr = textureLoad(t_scene_depth, p_r, 0);
  let du = textureLoad(t_scene_depth, p_u, 0);
  let dd = textureLoad(t_scene_depth, p_d, 0);
  let valid_l = dl > 0.0 && px.x > 0;
  let valid_r = dr > 0.0 && px.x + 1 < idims.x;
  let valid_u = du > 0.0 && px.y > 0;
  let valid_d = dd > 0.0 && px.y + 1 < idims.y;
  let use_r = valid_r && (!valid_l || abs(dr - d_c) < abs(dl - d_c));
  let use_d = valid_d && (!valid_u || abs(dd - d_c) < abs(du - d_c));
  let dx = select(p_c - proj_world_pos(p_l, dims, dl), proj_world_pos(p_r, dims, dr) - p_c, use_r);
  let dy = select(p_c - proj_world_pos(p_u, dims, du), proj_world_pos(p_d, dims, dd) - p_c, use_d);
  let dx2 = dot(dx, dx);
  let dy2 = dot(dy, dy);
  if (dx2 <= 1e-24 || dy2 <= 1e-24) {
    let to_cam = u_view.camera_pos_exposure.xyz - p_c;
    return select(vec3<f32>(0.0, 0.0, 1.0), normalize(to_cam), dot(to_cam, to_cam) > 1e-12);
  }
  let n_raw = cross(dy * inverseSqrt(dy2), dx * inverseSqrt(dx2));
  let to_cam = u_view.camera_pos_exposure.xyz - p_c;
  if (dot(n_raw, n_raw) <= 1e-12) {
    return select(vec3<f32>(0.0, 0.0, 1.0), normalize(to_cam), dot(to_cam, to_cam) > 1e-12);
  }
  let n = normalize(n_raw);
  return select(n, -n, dot(n, to_cam) < 0.0);
}

fn proj_linear_depth(d: f32, near: f32, far: f32, is_ortho: bool) -> f32 {
  if (is_ortho) { return far - d * (far - near); }
  return near / max(d + (1.0 - d) * (near / far), 1e-7);
}

fn proj_contact_shadow(origin_px: vec2<i32>, idims: vec2<i32>, dims: vec2<f32>, d_c: f32, pos_c: vec3<f32>, n: vec3<f32>) -> f32 {
  let near = max(u_proj.cs_proj_meta.x, 1e-4);
  let far = max(u_proj.cs_proj_meta.y, near + 0.1);
  let is_ortho = u_proj.cs_proj_meta.z > 0.5;
  let to_light = normalize(u_proj.cs_light_dir_len.xyz);
  let ray_len = u_proj.cs_light_dir_len.w;
  if (dot(n, to_light) <= 0.001 || ray_len <= 0.0) { return 1.0; }
  let start_clip_raw = u_view.view_proj * vec4<f32>(pos_c, 1.0);
  let start_dist_raw = select(abs(start_clip_raw.w), proj_linear_depth(d_c, near, far, true), is_ortho);
  let origin = pos_c + n * (0.002 * start_dist_raw);
  let clip_start = u_view.view_proj * vec4<f32>(origin, 1.0);
  var clip_end = u_view.view_proj * vec4<f32>(origin + to_light * ray_len, 1.0);
  let min_w = near * 0.5;
  if (!is_ortho && clip_end.w < min_w) {
    clip_end = mix(clip_start, clip_end, (clip_start.w - min_w) / max(clip_start.w - clip_end.w, 1e-6));
  }
  let screen_start = clip_start.xy / max(clip_start.w, 1e-6);
  let screen_end = clip_end.xy / max(clip_end.w, 1e-6);
  let pixel_span = length((screen_end - screen_start) * dims * 0.5);
  if (pixel_span < 1.5) { return 1.0; }
  let steps = clamp(ceil(pixel_span / 3.0), 4.0, 10.0);
  let jitter = fract(52.9829189 * fract(dot(vec2<f32>(origin_px), vec2<f32>(0.06711056, 0.00583715))));
  let start_dist = select(clip_start.w, proj_linear_depth(clip_start.z / clip_start.w, near, far, true), is_ortho);
  let end_dist = select(clip_end.w, proj_linear_depth(clip_end.z / clip_end.w, near, far, true), is_ortho);
  let thickness = max(abs(end_dist - start_dist) / steps * 2.0, ray_len * 0.25) + start_dist * 0.002;
  let min_delta = start_dist * 0.0008;
  for (var i = 0.0; i < steps; i = i + 1.0) {
    let t = (i + 0.25 + 0.5 * jitter) / steps;
    let clip = mix(clip_start, clip_end, t);
    let ndc = clip.xyz / max(clip.w, 1e-6);
    let uv = ndc.xy * vec2<f32>(0.5, -0.5) + vec2<f32>(0.5);
    if (uv.x < 0.0 || uv.x >= 1.0 || uv.y < 0.0 || uv.y >= 1.0) { break; }
    let px = clamp(vec2<i32>(uv * dims), vec2<i32>(0), idims - vec2<i32>(1));
    if (all(px == origin_px)) { continue; }
    let scene_d = textureLoad(t_scene_depth, px, 0);
    if (scene_d <= 0.0) { continue; }
    let ray_dist = select(clip.w, proj_linear_depth(ndc.z, near, far, true), is_ortho);
    let diff = ray_dist - proj_linear_depth(scene_d, near, far, is_ortho);
    if (diff > min_delta && diff < thickness) { return 0.0; }
  }
  return 1.0;
}

fn proj_reconstruct_view_pos(uv: vec2<f32>, depth: f32) -> vec3<f32> {
  let ndc = vec4<f32>(uv.x * 2.0 - 1.0, (1.0 - uv.y) * 2.0 - 1.0, depth, 1.0);
  let vp = u_proj.inv_proj * ndc;
  return vp.xyz / max(abs(vp.w), 1e-6) * select(-1.0, 1.0, vp.w >= 0.0);
}

fn proj_inline_ao(px: vec2<i32>, dims: vec2<i32>, d0: f32) -> f32 {
  let dims_f = max(vec2<f32>(dims), vec2<f32>(1.0));
  let inv_dims = vec2<f32>(1.0) / dims_f;
  let uv0 = (vec2<f32>(px) + vec2<f32>(0.5)) * inv_dims;
  let is_persp = u_proj.cs_proj_meta.z < 0.5;
  let p0 = proj_reconstruct_view_pos(uv0, d0);
  let radius = max(0.05, u_proj.ao_params.x);
  let view_z = max(abs(p0.z), 0.2);
  let world_height = max(2.0 * abs(u_proj.inv_proj[1][1]) * select(1.0, view_z, is_persp), 1e-4);
  let raw_screen_rad_px = (radius * dims_f.y) / world_height;
  if (raw_screen_rad_px < 1.0) { return 1.0; }
  let screen_rad_px = min(raw_screen_rad_px, max(dims_f.y * 0.08, 1.0));
  let du = inv_dims.x;
  let dv = inv_dims.y;
  let c_r = clamp(px + vec2<i32>(1, 0), vec2<i32>(0), dims - vec2<i32>(1));
  let c_l = clamp(px - vec2<i32>(1, 0), vec2<i32>(0), dims - vec2<i32>(1));
  let c_d = clamp(px + vec2<i32>(0, 1), vec2<i32>(0), dims - vec2<i32>(1));
  let c_u = clamp(px - vec2<i32>(0, 1), vec2<i32>(0), dims - vec2<i32>(1));
  let p_r = proj_reconstruct_view_pos(uv0 + vec2<f32>(du, 0.0), textureLoad(t_scene_depth, c_r, 0));
  let p_l = proj_reconstruct_view_pos(uv0 - vec2<f32>(du, 0.0), textureLoad(t_scene_depth, c_l, 0));
  let p_d = proj_reconstruct_view_pos(uv0 + vec2<f32>(0.0, dv), textureLoad(t_scene_depth, c_d, 0));
  let p_u = proj_reconstruct_view_pos(uv0 - vec2<f32>(0.0, dv), textureLoad(t_scene_depth, c_u, 0));
  let dx = select(p0 - p_l, p_r - p0, abs(p_r.z - p0.z) < abs(p_l.z - p0.z));
  let dy = select(p0 - p_u, p_d - p0, abs(p_d.z - p0.z) < abs(p_u.z - p0.z));
  let raw_n = cross(dy, dx);
  let n_len = length(raw_n);
  if (n_len < 1e-6) { return 1.0; }
  let n = raw_n / n_len;
  let thickness = max(0.05, select(1.5, u_proj.ao_params.y, u_proj.ao_params.y > 0.0));
  let intensity = clamp(u_proj.ao_params.z, 0.0, 2.0);
  let bias = max(0.005, u_proj.ao_params.w);
  let sample_count = clamp(i32(u_proj.effects.z + 0.5), 4, 16);
  let noise = fract(52.9829189 * fract(dot(vec2<f32>(px) + 0.5, vec2<f32>(0.06711056, 0.00583715))));
  var occ = 0.0;
  for (var i: i32 = 0; i < sample_count; i = i + 1) {
    let fi = (f32(i) + 0.5) / f32(sample_count);
    let r_px = 1.0 + (screen_rad_px - 1.0) * sqrt(fi);
    let suv = uv0 + ssao_cos_sin_turns(noise + f32(i) * 0.38196601) * r_px * inv_dims;
    if (any(suv < vec2<f32>(0.0)) || any(suv >= vec2<f32>(1.0))) { continue; }
    let spx = clamp(vec2<i32>(suv * dims_f), vec2<i32>(0), dims - vec2<i32>(1));
    if (all(spx == px)) { continue; }
    let sd = textureLoad(t_scene_depth, spx, 0);
    if (sd <= 0.0) { continue; }
    let sp = proj_reconstruct_view_pos((vec2<f32>(spx) + 0.5) * inv_dims, sd);
    let diff = sp - p0;
    let dist = length(diff);
    if (dist > 1e-4 && dist < radius && abs(diff.z) < thickness) {
      let falloff = 1.0 - (dist / radius);
      occ = occ + max(dot(n, diff / dist) - bias, 0.0) * falloff * falloff;
    }
  }
  return clamp(1.0 - (occ / f32(sample_count)) * intensity * 2.4, 0.15, 1.0);
}

fn evaluate_directional_effects(in: VsOut) -> vec4<f32> {
  let idims = vec2<i32>(textureDimensions(t_scene_depth, 0));
  let dims = max(vec2<f32>(idims), vec2<f32>(1.0));
  let px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), idims - vec2<i32>(1));
  let depth = textureLoad(t_scene_depth, px, 0);
  if (depth <= 0.0) {
    return vec4<f32>(1.0, 1.0, 1.0, 1.0);
  }
  let world_pos = proj_world_pos(px, dims, depth);
  let geom_n = proj_reconstruct_normal(px, idims, dims, depth, world_pos);
  var shadow = 1.0;
  if (u_proj.effects.x > 0.5 && u_view.light_meta.y != 0u) {
    let cam_dist = length(u_view.camera_pos_exposure.xyz - world_pos);
    let raw_vis = eval_shadow(world_pos, geom_n, cam_dist, in.pos.xy);
    shadow = mix(1.0, raw_vis, clamp(u_proj.cs_proj_meta.w, 0.0, 1.0));
  }
  if (u_proj.effects.y > 0.5 && shadow > 0.0) {
    shadow = shadow * proj_contact_shadow(px, idims, dims, depth, world_pos, geom_n);
  }
  var ao = 1.0;
  if (u_proj.effects.w > 0.5) {
    ao = proj_inline_ao(px, idims, depth);
  }
  return vec4<f32>(shadow, 1.0, 1.0, ao);
}

@fragment
fn fs_main(in: VsOut) -> @location(0) f32 {
  return evaluate_directional_effects(in).r;
}

@fragment
fn fs_directional_rgba(in: VsOut) -> @location(0) vec4<f32> {
  return evaluate_directional_effects(in);
}

struct PunctualProjectionVertex {
  @builtin(position) position: vec4<f32>,
  @location(0) @interpolate(flat) lightSlot: u32,
};

@vertex
fn vs_punctual(
  @builtin(vertex_index) index: u32,
  @builtin(instance_index) slot: u32,
) -> PunctualProjectionVertex {
  var positions = array<vec2<f32>, 3>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>(3.0, -1.0),
    vec2<f32>(-1.0, 3.0),
  );
  let p = positions[index];
  return PunctualProjectionVertex(vec4<f32>(p.x, p.y, 1.0, 1.0), slot);
}

// Outward CCW winding under Standard-Z perspective (det(proj) < 0 flips NDC handedness).
const SHADOW_FRUSTUM_TRIANGLES = array<u32, 36>(
  0u, 1u, 2u, 1u, 3u, 2u, 4u, 6u, 5u, 5u, 6u, 7u,
  0u, 4u, 1u, 1u, 4u, 5u, 2u, 3u, 6u, 3u, 7u, 6u,
  0u, 2u, 4u, 2u, 6u, 4u, 1u, 5u, 3u, 3u, 5u, 7u,
);

@vertex
fn vs_spot_volume(
  @builtin(vertex_index) index: u32,
  @builtin(instance_index) slot: u32,
) -> PunctualProjectionVertex {
  let corner = SHADOW_FRUSTUM_TRIANGLES[index];
  let light = s_lights[slot];
  let s_slot = spot_shadow_for(slot);
  let tile = select(min(max(light.flags_meta.z, 1u) - 1u, 3u), u32(s_slot) & 3u, s_slot >= 0);
  let shadow_clip = vec4<f32>(
    f32(corner & 1u) * 2.0 - 1.0,
    f32((corner >> 1u) & 1u) * 2.0 - 1.0,
    f32(corner >> 2u),
    1.0,
  );
  let clip = u_proj.spot_volume[tile] * shadow_clip;
  return PunctualProjectionVertex(clip, slot);
}

__FX_TPL_5__

@vertex
fn vs_point_volume(
  @builtin(vertex_index) index: u32,
  @builtin(instance_index) slot: u32,
) -> PunctualProjectionVertex {
  let light = s_lights[slot];
  let n = SPHERE_PROXY[SPHERE_PROXY_TRIANGLES[index]];
  let radius = max(light.position_range.w, 0.01);
  let world = light.position_range.xyz + (0.662 * radius) * n;
  let clip = u_view.view_proj * vec4<f32>(world, 1.0);
  return PunctualProjectionVertex(clip, slot);
}

fn eval_point_shadow_single(
  base_slot: u32,
  light_pos: vec3<f32>,
  near_z: f32,
  far_z: f32,
  world_pos: vec3<f32>,
  n: vec3<f32>,
  depth_bias: f32,
  normal_bias: f32,
) -> f32 {
  let ecs_bias_mode = u_view.point_shadow_bias.z > 0.5;
  var d = (world_pos + n * normal_bias) - light_pos;
  if (ecs_bias_mode) {
    let raw_to_light = light_pos - world_pos;
    let raw_dist = max(length(raw_to_light), 1e-4);
    let l_dir = raw_to_light / raw_dist;
    let cols_f = max(f32(max(u32(u_view.shadow_atlas_meta.z + 0.5), 1u)), 1.0);
    let face_res = max((1.0 / cols_f) / max(u_view.shadow_atlas_meta.x, 1e-6), 1.0);
    let normal_scale = select(2.0 * raw_dist / face_res, 1.0, u_view.point_shadow_bias.w > 0.5);
    let normal_off = n * (normal_bias * normal_scale);
    let depth_off = l_dir * min(max(depth_bias, 0.0), max(raw_dist - near_z * 0.5, 0.0));
    d = (world_pos + normal_off + depth_off) - light_pos;
  }
  let ad = abs(d);
  var face: u32 = 0u;
  var z_eye: f32 = 1.0;
  var ndc_xy = vec2<f32>(0.0);
  if (ad.x >= ad.y && ad.x >= ad.z) {
    face = select(1u, 0u, d.x >= 0.0);
    z_eye = abs(d.x);
    ndc_xy = vec2<f32>(select(-d.z, d.z, d.x >= 0.0), d.y) / z_eye;
  } else if (ad.y >= ad.x && ad.y >= ad.z) {
    face = select(3u, 2u, d.y >= 0.0);
    z_eye = abs(d.y);
    ndc_xy = vec2<f32>(d.x, select(-d.z, d.z, d.y >= 0.0)) / z_eye;
  } else {
    face = select(5u, 4u, d.z >= 0.0);
    z_eye = abs(d.z);
    ndc_xy = vec2<f32>(select(d.x, -d.x, d.z >= 0.0), d.y) / z_eye;
  }
  let in_range = z_eye > near_z && z_eye < far_z;
  let tile_uv = clamp(vec2<f32>(ndc_xy.x * 0.5 + 0.5, 0.5 - ndc_xy.y * 0.5), vec2<f32>(0.0), vec2<f32>(1.0));
  let slot = base_slot + face;
  let cols_u = max(u32(u_view.shadow_atlas_meta.z + 0.5), 1u);
  let cols = f32(cols_u);
  let rows = max(u_view.shadow_atlas_meta.w, 1.0);
  let col = f32(slot % cols_u);
  let row = f32(slot / cols_u);
  let rect_xy = vec2<f32>(col / cols, row / rows);
  let rect_zw = vec2<f32>(1.0 / cols, 1.0 / rows);
  let texel = u_view.shadow_atlas_meta.xy;
  let min_uv = rect_xy + texel;
  let max_uv = rect_xy + rect_zw - texel;
  let atlas_uv = clamp(rect_xy + tile_uv * rect_zw, min_uv, max_uv);
  let safe_z = max(z_eye, near_z);
  let ndc_z = (far_z * (safe_z - near_z)) / max(safe_z * (far_z - near_z), 1e-5);
  let cmp_depth = select(ndc_z - depth_bias, clamp(ndc_z - 0.0005, 0.0, 1.0), ecs_bias_mode);
  return select(1.0, textureSampleCompareLevel(t_shadow, s_shadow, atlas_uv, cmp_depth), in_range);
}

struct PunctualReceiver {
  px: vec2<i32>,
  idims: vec2<i32>,
  dims: vec2<f32>,
  depth: f32,
  position: vec3<f32>,
  covered: bool,
};

fn proj_punctual_receiver(in: PunctualProjectionVertex, light: SceneLightGpu) -> PunctualReceiver {
  let idims = vec2<i32>(textureDimensions(t_scene_depth, 0));
  let dims = max(vec2<f32>(idims), vec2<f32>(1.0));
  let px = clamp(vec2<i32>(in.position.xy), vec2<i32>(0), idims - vec2<i32>(1));
  let depth = textureLoad(t_scene_depth, px, 0);
  if (depth <= 0.0) {
    return PunctualReceiver(px, idims, dims, 0.0, vec3<f32>(0.0), false);
  }
  let world_pos = proj_world_pos(px, dims, depth);
  let to_l = light.position_range.xyz - world_pos;
  let rng = light.position_range.w;
  let in_range = !(rng > 0.0 && dot(to_l, to_l) >= rng * rng);
  return PunctualReceiver(px, idims, dims, depth, world_pos, in_range);
}

fn proj_spot_receiver(in: PunctualProjectionVertex, light: SceneLightGpu) -> PunctualReceiver {
  var receiver = proj_punctual_receiver(in, light);
  if (!receiver.covered) {
    return receiver;
  }
  let to_l = light.position_range.xyz - receiver.position;
  let d_len = max(length(to_l), 1e-6);
  let l_dir = to_l / d_len;
  let light_dir_raw = light.direction_intensity.xyz;
  let ld_len = max(length(light_dir_raw), 1e-6);
  let light_dir = light_dir_raw / ld_len;
  receiver.covered = dot(l_dir, -light_dir) > light.color_outer_cos.w;
  return receiver;
}

fn point_shadow_layer_for(light_idx: u32) -> i32 {
  for (var s: u32 = 0u; s < 4u; s = s + 1u) {
    if (u_view.point_shadows[s].x == f32(light_idx)) {
      return i32(s);
    }
  }
  return -1;
}

fn eval_point_projection(
  in: PunctualProjectionVertex,
  light: SceneLightGpu,
  receiver: PunctualReceiver,
  basic: bool,
) -> vec4<f32> {
  let layer = point_shadow_layer_for(in.lightSlot);
  if (layer < 0) { return vec4<f32>(1.0); }
  let p_cast = u_view.point_shadows[u32(layer)];
  let p_slot = u32(p_cast.y);
  let p_fade = clamp(u_proj.point_fade[u32(layer) & 3u], 0.0, 1.0);
  let p_sh_int = clamp(light.extra.z, 0.0, 1.0) * p_fade;
  let p_near = max(p_cast.z, 0.02);
  let p_far = max(p_cast.w, p_near + 0.5);
  let p_has_bias = light.direction_intensity.z > 0.5;
  let p_bias = select(u_view.ground_color_bias.w, light.direction_intensity.x, p_has_bias);
  let p_nbias = select(0.04, max(light.direction_intensity.y, 0.0), p_has_bias);
  let geom_n = proj_reconstruct_normal(receiver.px, receiver.idims, receiver.dims, receiver.depth, receiver.position);
  var raw_vis = 1.0;
  if (basic) {
    raw_vis = eval_point_shadow_single(p_slot, light.position_range.xyz, p_near, p_far, receiver.position, geom_n, p_bias, p_nbias);
  } else {
    raw_vis = sample_point_shadow_pcf(p_slot, light.position_range.xyz, p_near, p_far, receiver.position, geom_n, p_bias, p_nbias);
  }
  let vis = mix(1.0, raw_vis, p_sh_int);
  return vec4<f32>(vis);
}

@fragment
fn fs_point(in: PunctualProjectionVertex) -> @location(0) vec4<f32> {
  let light = s_lights[in.lightSlot];
  let receiver = proj_punctual_receiver(in, light);
  if (!receiver.covered) { discard; }
  return eval_point_projection(in, light, receiver, false);
}

@fragment
fn fs_point_basic(in: PunctualProjectionVertex) -> @location(0) vec4<f32> {
  let light = s_lights[in.lightSlot];
  let receiver = proj_punctual_receiver(in, light);
  if (!receiver.covered) { discard; }
  return eval_point_projection(in, light, receiver, true);
}

fn proj_gather_row(left: vec4<f32>, right: vec4<f32>, phase: f32) -> vec2<f32> {
  return left.wx * (1.0 - phase) + left.zy + right.wx + right.zy * phase;
}

fn eval_spot_gather(slot: u32, world_pos: vec3<f32>) -> vec2<f32> {
  let shadow_clip = u_view.spot_shadow_vp[slot] * vec4<f32>(world_pos, 1.0);
  let shadow_ndc = shadow_clip.xyz / max(shadow_clip.w, 1e-5);
  let tile_uv = vec2<f32>(shadow_ndc.x * 0.5 + 0.5, 0.5 - shadow_ndc.y * 0.5);
  let in_bounds = shadow_clip.w > 1e-5 &&
    tile_uv.x >= 0.002 && tile_uv.x <= 0.998 &&
    tile_uv.y >= 0.002 && tile_uv.y <= 0.998 &&
    shadow_ndc.z >= 0.0 && shadow_ndc.z <= 1.0;
  if (!in_bounds) { return vec2<f32>(1.0, 0.0); }
  let rect = u_view.spot_shadow_atlas_rect[slot];
  let texel = u_view.shadow_atlas_meta.xy;
  let min_uv = rect.xy + texel * 1.5;
  let max_uv = rect.xy + rect.zw - texel * 1.5;
  let atlas_uv = clamp(rect.xy + tile_uv * rect.zw, min_uv, max_uv);
  let atlas_dims = vec2<f32>(1.0) / max(texel, vec2<f32>(1e-6));
  let footprint = atlas_uv * atlas_dims - 0.5;
  let phase = fract(footprint);
  let center = (floor(footprint) + 1.0) * texel;
  let ref_d = clamp(shadow_ndc.z - u_view.ground_color_bias.w, 0.0, 1.0);
  let g_tl = select(vec4<f32>(0.0), vec4<f32>(1.0), vec4<f32>(ref_d) <= textureGather(t_shadow, s_depth_nonfilter, clamp(center - texel, min_uv, max_uv)));
  let g_tr = select(vec4<f32>(0.0), vec4<f32>(1.0), vec4<f32>(ref_d) <= textureGather(t_shadow, s_depth_nonfilter, clamp(center + vec2<f32>(texel.x, -texel.y), min_uv, max_uv)));
  let g_bl = select(vec4<f32>(0.0), vec4<f32>(1.0), vec4<f32>(ref_d) <= textureGather(t_shadow, s_depth_nonfilter, clamp(center + vec2<f32>(-texel.x, texel.y), min_uv, max_uv)));
  let g_br = select(vec4<f32>(0.0), vec4<f32>(1.0), vec4<f32>(ref_d) <= textureGather(t_shadow, s_depth_nonfilter, clamp(center + texel, min_uv, max_uv)));
  let top = proj_gather_row(g_tl, g_tr, phase.x);
  let bottom = proj_gather_row(g_bl, g_br, phase.x);
  let visibility = (top.x * (1.0 - phase.y) + top.y + bottom.x + bottom.y * phase.y) * (1.0 / 9.0);
  return vec2<f32>(visibility, 1.0);
}

fn eval_spot_projection(
  in: PunctualProjectionVertex,
  light: SceneLightGpu,
  receiver: PunctualReceiver,
  use_gather: bool,
) -> vec4<f32> {
  let spot_slot_i = spot_shadow_for(in.lightSlot);
  if (spot_slot_i < 0) { return vec4<f32>(1.0); }
  let slot = u32(spot_slot_i);
  let fade_weight = u_proj.spot_fade[slot & 3u];
  if (fade_weight <= 0.0) { return vec4<f32>(1.0); }
  let extra = light.extra;
  let geom_n = proj_reconstruct_normal(receiver.px, receiver.idims, receiver.dims, receiver.depth, receiver.position);
  var sp = vec2<f32>(1.0, 0.0);
  let sp_sh = decode_light_shadow_params(extra);
  if (use_gather) {
    sp = eval_spot_gather(slot, receiver.position);
  } else {
    let l_dir = normalize(light.position_range.xyz - receiver.position);
    sp = sample_spot_shadow_pcf(slot, receiver.position, geom_n, l_dir, sp_sh.y, sp_sh.z);
  }
  if (sp.y <= 0.5) { return vec4<f32>(1.0); }
  return vec4<f32>(mix(1.0, sp.x, sp_sh.x * clamp(fade_weight, 0.0, 1.0)));
}

@fragment
fn fs_spot(in: PunctualProjectionVertex) -> @location(0) vec4<f32> {
  let light = s_lights[in.lightSlot];
  let receiver = proj_spot_receiver(in, light);
  if (!receiver.covered) { discard; }
  return eval_spot_projection(in, light, receiver, false);
}

@fragment
fn fs_spot_compact(in: PunctualProjectionVertex) -> @location(0) vec4<f32> {
  let light = s_lights[in.lightSlot];
  let receiver = proj_spot_receiver(in, light);
  if (!receiver.covered) { discard; }
  return eval_spot_projection(in, light, receiver, false);
}

@fragment
fn fs_spot_gather(in: PunctualProjectionVertex) -> @location(0) vec4<f32> {
  let light = s_lights[in.lightSlot];
  let receiver = proj_spot_receiver(in, light);
  if (!receiver.covered) { discard; }
  return eval_spot_projection(in, light, receiver, true);
}
