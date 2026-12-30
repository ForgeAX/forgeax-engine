struct FallbackDepthUniform {
  world: mat4x4<f32>,
  view_proj: mat4x4<f32>,
  skin_meta: vec4<f32>,
  uv_xform0: vec4<f32>,
  uv_xform1: vec4<f32>,
  alpha_meta: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u_depth: FallbackDepthUniform;

@vertex
fn vs_shadow(
  @location(0) pos: vec3<f32>,
#ifdef KERNEL_FALLBACK_HAS_SKIN_IN
KERNEL_FALLBACK_SKIN_IN_STMT
#endif
) -> @invariant @builtin(position) vec4<f32> {
KERNEL_FALLBACK_SKIN_MAT_STMT
  let world_pos = model_mat * vec4<f32>(pos, 1.0);
  var clip = u_depth.view_proj * world_pos;
  if (u_depth.skin_meta.z > 0.0 && u_depth.skin_meta.w > 0.0) {
    // Reverse-Z ortho near pancaking (near = 1.0 -> clip.z <= clip.w).
    clip.z = min(clip.z, clip.w);
  }
  return clip;
}