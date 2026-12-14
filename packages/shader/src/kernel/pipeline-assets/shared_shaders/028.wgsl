
__FX_TPL_0__

fn shadow_transform_normal(m: mat4x4<f32>, n: vec3<f32>) -> vec3<f32> {
  let c0 = m[0].xyz;
  let c1 = m[1].xyz;
  let c2 = m[2].xyz;
  let cof0 = cross(c1, c2);
  let cof1 = cross(c2, c0);
  let cof2 = cross(c0, c1);
  let det = dot(c0, cof0);
  if (abs(det) < 1e-8) {
    return n;
  }
  return (cof0 * n.x + cof1 * n.y + cof2 * n.z) / det;
}

fn project_shadow_clip(
  light_vp: mat4x4<f32>,
  caster_meta: vec4<f32>,
  light_dir_pad: vec4<f32>,
  world_pos: vec4<f32>,
  world_n: vec3<f32>,
) -> vec4<f32> {
  var clip = light_vp * world_pos;
  if (caster_meta.z > 0.5) {
    // Reverse-Z ortho near pancaking (shadow-surface.wgsl:26): preserve x/y coverage
    // for blockers behind the fitted shadow near plane (near = 1.0 -> clip.z <= clip.w).
    clip.z = min(clip.z, clip.w);
    if (caster_meta.w < 0.5) {
      let n_len_sq = dot(world_n, world_n);
      let n_unit = world_n * inverseSqrt(max(n_len_sq, 1e-12));
      let l_len_sq = dot(light_dir_pad.xyz, light_dir_pad.xyz);
      let l_unit = light_dir_pad.xyz * inverseSqrt(max(l_len_sq, 1e-12));
      let cosine = abs(dot(n_unit, l_unit));
      let caster_bias = directionalShadowCasterBias(cosine, caster_meta.x, caster_meta.y);
      // Reverse-Z caster bias pushes blocker depth away from the light (toward 0.0).
      clip.z = clip.z - caster_bias * clip.w;
    }
  }
  return clip;
}
