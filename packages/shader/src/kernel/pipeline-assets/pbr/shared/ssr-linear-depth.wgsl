
fn kernel_ssr_linear_depth(d: f32, near: f32, far: f32, is_ortho: bool) -> f32 {
  if (is_ortho) {
    return far - d * (far - near);
  }
  let near_over_far = select(0.0, near / far, far > near && far < 1.0e20);
  return near / max(d + (1.0 - d) * near_over_far, 1e-7);
}
fn kernel_trace_inline_ssr(
  world_pos: vec3<f32>,
  n: vec3<f32>,
  refl_dir: vec3<f32>,
  roughness: f32,
  curr_vp: mat4x4<f32>,
  prev_vp: mat4x4<f32>,
  ssr_params: vec4<f32>,
  ssr_proj_meta: vec4<f32>,
) -> vec4<f32> {
  let max_dist = max(ssr_params.y, 1.0);
  let thickness = max(ssr_params.z, 0.02);
  let max_rough = max(ssr_params.w, 0.05);
  let near = max(ssr_proj_meta.x, 1e-4);
  let far = select(0.0, max(ssr_proj_meta.y, near + 0.1), ssr_proj_meta.y > 0.0 && ssr_proj_meta.y < 1.0e20);
  let is_ortho = ssr_proj_meta.z > 0.5;
  let h_dims = vec2<i32>(textureDimensions(t_hzb, 0));
  let steps = select(28u, 0u, ssr_params.y < -1.0);
  let bin_steps = select(5u, 0u, ssr_params.y < -1.0);
  let step_len = max_dist / 28.0;
  let origin = world_pos + n * 0.02;
  var prev_t = 0.05;
  var hit = false;
  var hit_wp = origin;
  for (var s: u32 = 1u; s <= steps; s = s + 1u) {
    let curr_t = 0.05 + f32(s) * step_len;
    let p = origin + refl_dir * curr_t;
    let clip = curr_vp * vec4<f32>(p, 1.0);
    if (clip.w <= 1e-4) {
      break;
    }
    let ndc = clip.xyz / clip.w;
    let uv = vec2<f32>(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
    if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0 || ndc.z <= 0.0 || ndc.z >= 1.0) {
      break;
    }
    let hp = clamp(vec2<i32>(uv * vec2<f32>(h_dims)), vec2<i32>(0), h_dims - vec2<i32>(1));
    let scene_d = textureLoad(t_hzb, hp, 0).r;
    if (scene_d > 0.0) {
      let scene_lin = kernel_ssr_linear_depth(scene_d, near, far, is_ortho);
      let ray_lin = select(clip.w, kernel_ssr_linear_depth(ndc.z, near, far, true), is_ortho);
      let diff = ray_lin - scene_lin;
      if (diff > 0.0 && diff < max(thickness, step_len * 1.5)) {
        var lo = prev_t;
        var hi = curr_t;
        var best_t = curr_t;
        for (var b: u32 = 0u; b < bin_steps; b = b + 1u) {
          let mid = 0.5 * (lo + hi);
          let mp = origin + refl_dir * mid;
          let mclip = curr_vp * vec4<f32>(mp, 1.0);
          if (mclip.w <= 1e-4) {
            break;
          }
          let mndc = mclip.xyz / mclip.w;
          let muv = vec2<f32>(mndc.x * 0.5 + 0.5, 0.5 - mndc.y * 0.5);
          let mhp = clamp(vec2<i32>(muv * vec2<f32>(h_dims)), vec2<i32>(0), h_dims - vec2<i32>(1));
          let md = textureLoad(t_hzb, mhp, 0).r;
          let m_scene_lin = kernel_ssr_linear_depth(md, near, far, is_ortho);
          let m_ray_lin = select(mclip.w, kernel_ssr_linear_depth(mndc.z, near, far, true), is_ortho);
          if (md > 0.0 && m_ray_lin > m_scene_lin) {
            hi = mid;
            best_t = mid;
          } else {
            lo = mid;
          }
        }
        hit_wp = origin + refl_dir * best_t;
        hit = true;
        break;
      }
    }
    prev_t = curr_t;
  }
  if (!hit) {
    return vec4<f32>(0.0);
  }
  let prev_clip = prev_vp * vec4<f32>(hit_wp, 1.0);
  if (prev_clip.w <= 1e-4) {
    return vec4<f32>(0.0);
  }
  let prev_ndc = prev_clip.xyz / prev_clip.w;
  let prev_uv = vec2<f32>(prev_ndc.x * 0.5 + 0.5, 0.5 - prev_ndc.y * 0.5);
  if (prev_uv.x < 0.0 || prev_uv.x > 1.0 || prev_uv.y < 0.0 || prev_uv.y > 1.0) {
    return vec4<f32>(0.0);
  }
  let edge = min(min(prev_uv.x, 1.0 - prev_uv.x), min(prev_uv.y, 1.0 - prev_uv.y));
  let edge_fade = smoothstep(0.0, 0.06, edge);
  let rough_fade = 1.0 - smoothstep(0.0, max_rough, roughness);
  let weight = saturate(edge_fade * rough_fade);
  let hist_dims = max(vec2<f32>(textureDimensions(t_ssr_history, 0)), vec2<f32>(1.0));
  let clamped_uv = clamp(prev_uv, vec2<f32>(0.5) / hist_dims, vec2<f32>(1.0) - vec2<f32>(0.5) / hist_dims);
  let refl_col = textureSampleLevel(t_ssr_history, KERNEL_SSR_HISTORY_SAMPLER, clamped_uv, 0.0).rgb;
  return vec4<f32>(refl_col, weight);
}
