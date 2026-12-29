
struct ContactShadowUniform {
  view_proj: mat4x4<f32>,
  inv_view_proj: mat4x4<f32>,
  // xyz = normalized toward-light direction, w = contactShadowLength (world meters)
  light_dir_len: vec4<f32>,
  // x = near, y = far, z = isOrtho (0|1), w = enabled (0|1)
  proj_meta: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u_cs: ContactShadowUniform;
@group(0) @binding(1) var t_depth: texture_depth_2d;

__FX_TPL_0__

fn cs_linear_depth(d: f32, near: f32, far: f32, is_ortho: bool) -> f32 {
  if (is_ortho) {
    return far - d * (far - near);
  }
  let near_over_far = select(0.0, near / far, far > near && far < 1.0e20);
  return near / max(d + (1.0 - d) * near_over_far, 1e-7);
}

fn cs_world_pos(pixel: vec2<i32>, dims: vec2<f32>, d: f32) -> vec3<f32> {
  let uv = (vec2<f32>(pixel) + vec2<f32>(0.5)) / dims;
  let ndc = vec4<f32>(uv.x * 2.0 - 1.0, (1.0 - uv.y) * 2.0 - 1.0, d, 1.0);
  let wp = u_cs.inv_view_proj * ndc;
  return wp.xyz / max(abs(wp.w), 1e-6) * select(-1.0, 1.0, wp.w >= 0.0);
}

fn cs_reconstruct_normal(pixel: vec2<i32>, idims: vec2<i32>, dims: vec2<f32>, d_c: f32, p_c: vec3<f32>) -> vec3<f32> {
  let p_l = clamp(pixel + vec2<i32>(-1, 0), vec2<i32>(0), idims - vec2<i32>(1));
  let p_r = clamp(pixel + vec2<i32>(1, 0), vec2<i32>(0), idims - vec2<i32>(1));
  let p_u = clamp(pixel + vec2<i32>(0, -1), vec2<i32>(0), idims - vec2<i32>(1));
  let p_d = clamp(pixel + vec2<i32>(0, 1), vec2<i32>(0), idims - vec2<i32>(1));
  let dl = textureLoad(t_depth, p_l, 0);
  let dr = textureLoad(t_depth, p_r, 0);
  let du = textureLoad(t_depth, p_u, 0);
  let dd = textureLoad(t_depth, p_d, 0);
  let use_r = abs(dr - d_c) < abs(dl - d_c);
  let use_d = abs(dd - d_c) < abs(du - d_c);
  let dx = select(p_c - cs_world_pos(p_l, dims, dl), cs_world_pos(p_r, dims, dr) - p_c, use_r);
  let dy = select(p_c - cs_world_pos(p_u, dims, du), cs_world_pos(p_d, dims, dd) - p_c, use_d);
  let n_raw = cross(dy, dx);
  let n_len = length(n_raw);
  if (n_len <= 1e-8) {
    return vec3<f32>(0.0, 1.0, 0.0);
  }
  return n_raw / n_len;
}

fn directionalContactShadow(origin_px: vec2<i32>, idims: vec2<i32>, dims: vec2<f32>, d_c: f32) -> f32 {
  let near = max(u_cs.proj_meta.x, 1e-4);
  let far = max(u_cs.proj_meta.y, near + 0.1);
  let is_ortho = u_cs.proj_meta.z > 0.5;
  let pos_c = cs_world_pos(origin_px, dims, d_c);
  let n = cs_reconstruct_normal(origin_px, idims, dims, d_c, pos_c);
  let to_light = normalize(u_cs.light_dir_len.xyz);
  if (dot(n, to_light) <= 0.001) {
    return 1.0;
  }
  let ray_len = u_cs.light_dir_len.w;
  let start_clip_raw = u_cs.view_proj * vec4<f32>(pos_c, 1.0);
  let start_dist_raw = select(abs(start_clip_raw.w), cs_linear_depth(d_c, near, far, true), is_ortho);
  let origin = pos_c + n * (0.002 * start_dist_raw);
  let clip_start = u_cs.view_proj * vec4<f32>(origin, 1.0);
  var clip_end = u_cs.view_proj * vec4<f32>(origin + to_light * ray_len, 1.0);
  let min_w = near * 0.5;
  if (!is_ortho && clip_end.w < min_w) {
    clip_end = mix(clip_start, clip_end, (clip_start.w - min_w) / max(clip_start.w - clip_end.w, 1e-6));
  }
  let screen_start = clip_start.xy / max(clip_start.w, 1e-6);
  let screen_end = clip_end.xy / max(clip_end.w, 1e-6);
  let pixel_span = length((screen_end - screen_start) * dims * 0.5);
  if (pixel_span < 1.5) {
    return 1.0;
  }
  // UE 5.9.0 ShadowProjectionPixelShader.usf: dense 8-12 step contact march with spatial IGN
  // (no raw per-frame temporal phase baked into pre-TSR SceneColor sampled by Lumen Reflections/GI),
  // solid-occluder thickness with continuous depth falloff, and tail-only ray fadeout.
  let steps = clamp(ceil(pixel_span / 1.5), 8.0, 12.0);
  let jitter = fract(52.9829189 * fract(dot(vec2<f32>(origin_px), vec2<f32>(0.06711056, 0.00583715))));
  let start_dist = select(clip_start.w, cs_linear_depth(clip_start.z / clip_start.w, near, far, true), is_ortho);
  let end_dist = select(clip_end.w, cs_linear_depth(clip_end.z / clip_end.w, near, far, true), is_ortho);
  let thickness = max(abs(end_dist - start_dist) / steps * 2.5, ray_len * 0.75) + start_dist * 0.004;
  let min_delta = start_dist * 0.0008;
  var visibility = 1.0;
  for (var i = 0.0; i < steps; i = i + 1.0) {
    let t = (i + 0.25 + 0.5 * jitter) / steps;
    let clip = mix(clip_start, clip_end, t);
    let ndc = clip.xyz / max(clip.w, 1e-6);
    let uv = ndc.xy * vec2<f32>(0.5, -0.5) + vec2<f32>(0.5);
    if (uv.x < 0.0 || uv.x >= 1.0 || uv.y < 0.0 || uv.y >= 1.0) {
      break;
    }
    let px = clamp(vec2<i32>(uv * dims), vec2<i32>(0), idims - vec2<i32>(1));
    if (all(px == origin_px)) {
      continue;
    }
    let scene_d = textureLoad(t_depth, px, 0);
    if (scene_d <= 0.0) {
      continue;
    }
    let scene_dist = cs_linear_depth(scene_d, near, far, is_ortho);
    let ray_dist = select(clip.w, cs_linear_depth(ndc.z, near, far, true), is_ortho);
    let delta = ray_dist - scene_dist;
    if (delta > min_delta && delta < thickness) {
      let depth_occ = smoothstep(min_delta, min_delta * 2.5, delta) *
        (1.0 - smoothstep(thickness * 0.65, thickness, delta));
      let ray_fade = 1.0 - smoothstep(0.65, 1.0, t);
      visibility = min(visibility, 1.0 - depth_occ * ray_fade);
      if (visibility <= 0.005) {
        return 0.0;
      }
    }
  }
  return visibility;
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  if (u_cs.proj_meta.w < 0.5 || u_cs.light_dir_len.w <= 1e-4) {
    return vec4<f32>(1.0);
  }
  let idims = vec2<i32>(textureDimensions(t_depth, 0));
  let dims = vec2<f32>(idims);
  let origin_px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), idims - vec2<i32>(1));
  let d_c = textureLoad(t_depth, origin_px, 0);
  if (d_c <= 0.0) {
    return vec4<f32>(1.0);
  }
  return vec4<f32>(directionalContactShadow(origin_px, idims, dims, d_c), 1.0, 1.0, 1.0);
}
