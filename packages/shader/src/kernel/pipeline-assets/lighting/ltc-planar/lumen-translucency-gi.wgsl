
fn kernel_sample_lumen_translucency_gi(world_pos: vec3<f32>, cam_pos: vec3<f32>) -> vec4<f32> {
  let origin = floor((cam_pos - vec3<f32>(24.0)) / 1.5) * 1.5;
  let uvw = (world_pos - origin) * (1.0 / 48.0);
  let edge = min(min(uvw.x, 1.0 - uvw.x), min(min(uvw.y, 1.0 - uvw.y), min(uvw.z, 1.0 - uvw.z)));
  if (edge <= 0.0) {
    return vec4<f32>(0.0);
  }
  let local_xy = clamp(uvw.xy, vec2<f32>(0.5 / 32.0), vec2<f32>(31.5 / 32.0));
  let zf = clamp(uvw.z * 32.0 - 0.5, 0.0, 31.0);
  let z0 = u32(floor(zf));
  let z1 = min(z0 + 1u, 31u);
  let tz = fract(zf);
  let uv0 = vec2<f32>((f32(z0 & 7u) + local_xy.x) * 0.125, (f32(z0 >> 3u) + local_xy.y) * 0.25);
  let uv1 = vec2<f32>((f32(z1 & 7u) + local_xy.x) * 0.125, (f32(z1 >> 3u) + local_xy.y) * 0.25);
  let s0 = textureSampleLevel(t_ssao_mask, s_env_cube, uv0, 0.0);
  let s1 = textureSampleLevel(t_ssao_mask, s_env_cube, uv1, 0.0);
  let blended = mix(s0, s1, tz);
  let fade = smoothstep(0.0, 0.08, edge);
  return vec4<f32>(max(blended.rgb, vec3<f32>(0.0)), clamp(blended.a * fade, 0.0, 1.0));
}