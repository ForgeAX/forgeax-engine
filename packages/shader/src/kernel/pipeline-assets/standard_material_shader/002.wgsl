
fn shadow_transform_normal(model: mat4x4<f32>, n: vec3<f32>) -> vec3<f32> {
  let c0 = model[0].xyz;
  let c1 = model[1].xyz;
  let c2 = model[2].xyz;
  let det_sign = select(1.0, -1.0, dot(c0, cross(c1, c2)) < 0.0);
  let wn = (cross(c1, c2) * n.x + cross(c2, c0) * n.y + cross(c0, c1) * n.z) * det_sign;
  let len2 = dot(wn, wn);
  return select(vec3<f32>(0.0, 1.0, 0.0), wn * inverseSqrt(len2), len2 > 1e-12);
}

fn project_shadow_clip(
  light_vp: mat4x4<f32>,
  caster_meta: vec4<f32>,
  light_dir_pad: vec4<f32>,
  world_pos: vec4<f32>,
  world_n: vec3<f32>,
) -> vec4<f32> {
  let l_raw = light_dir_pad.xyz;
  let l_len = length(l_raw);
  let to_l = select(vec3<f32>(0.0, 1.0, 0.0), -l_raw / l_len, l_len > 1e-6);
  let cos_nl = clamp(abs(dot(world_n, to_l)), 0.0, 1.0);
  let sin_nl = sqrt(max(1.0 - cos_nl * cos_nl, 0.0));
  let normal_offset = world_n * (caster_meta.y * sin_nl);
  let biased_wp = vec4<f32>(world_pos.xyz + normal_offset, 1.0);
  var clip = light_vp * biased_wp;
  clip.z = clip.z - caster_meta.x * clip.w;
  if (caster_meta.z > 0.5 && clip.z > clip.w) {
    clip.z = clip.w;
  }
  return clip;
}
