struct ShadowViewUniform {
  view_proj: mat4x4<f32>,
  light_vp: mat4x4<f32>,
  caster_meta: vec4<f32>,
  light_dir_pad: vec4<f32>,
  clip_plane: vec4<f32>,
  clip_plane1: vec4<f32>,
  clip_meta: vec4<f32>,
  translated_world_origin: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u_view: ShadowViewUniform;
@group(1) @binding(0) var<uniform> u_mat: MaterialUniform;
@group(1) @binding(1) var t_albedo: texture_2d<f32>;
@group(1) @binding(2) var s_albedo: sampler;
@group(1) @binding(6) var t_occlusion: texture_2d<f32>;
@group(2) @binding(0) var<storage, read> s_objects: array<SceneObjectGpu>;
@group(2) @binding(29) var<storage, read> s_instance_payload: array<u32>;
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

struct ShadowCustomVsOut {
  @invariant @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
  @location(1) @interpolate(flat) alpha_mul: f32,
  @location(2) world_pos: vec3<f32>,
  @location(3) local_pos: vec3<f32>,
  @location(4) v_alpha: f32,__FX_DEPTH_VARYINGS__
};

@vertex
fn vs_shadow(
  @location(0) pos: vec3<f32>,
  @location(1) normal: vec3<f32>,
  @location(2) uv: vec2<f32>,
  @location(3) tangent: vec4<f32>,
#ifdef KERNEL_SKINNED
  @location(4) joints: vec4<f32>,
  @location(5) weights: vec4<f32>,
#endif
  @builtin(instance_index) inst: u32,
) -> ShadowCustomVsOut {
  let obj = s_objects[s_instance_rows[inst]];
#ifdef KERNEL_SKINNED
KERNEL_SKIN_MATRIX_STMT
  let model_mat = skin_mat;
#else
  let model_mat = obj.world;
#endif
#ifdef KERNEL_HAS_VS_DEFORM
  var local_pos = pos;
  var local_n = normal;
KERNEL_VS_DEFORM_STMT
#else
  let local_pos = pos;
#endif
  let world_pos = model_mat * vec4<f32>(local_pos, 1.0);
  // WPO shadow slope bias uses the source vertex normal before material displacement.
  let world_n = shadow_transform_normal(model_mat, normal);
  let has_vcolor = tangent.w > 1.5;
  var out: ShadowCustomVsOut;
  out.pos = project_shadow_clip(u_view.light_vp, u_view.caster_meta, u_view.light_dir_pad, world_pos, world_n);
  out.uv = uv;
  out.alpha_mul = select(1.0, obj.params0.a, obj.params0.w > 0.0);
  out.world_pos = world_pos.xyz;
  out.local_pos = local_pos;
  out.v_alpha = select(1.0, select(1.0, saturate(tangent.w - 3.0), tangent.w >= 2.5), has_vcolor);__FX_DEPTH_OUTPUTS__
  return out;
}

@fragment
fn fs_shadow(in: ShadowCustomVsOut__FX_DEPTH_FACING__) {
  let mat_uv = transform_mat_uv(in.uv);
  let mat_flags = u32(u_mat.pbr_params.w + 0.5);
__FX_DEPTH_ALPHA__
  let ah_deriv = max(length(dpdx(in.local_pos)), length(dpdy(in.local_pos)));
  let ah_t = alphaHashThreshold(in.local_pos, ah_deriv);
  if (u_view.clip_meta.x > 0.5) {
    let has_cp0 = dot(u_view.clip_plane.xyz, u_view.clip_plane.xyz) > 0.0;
    let has_cp1 = dot(u_view.clip_plane1.xyz, u_view.clip_plane1.xyz) > 0.0;
    if (has_cp0 || has_cp1) {
      let c0 = dot(in.world_pos, u_view.clip_plane.xyz) + u_view.clip_plane.w < 0.0;
      let c1 = dot(in.world_pos, u_view.clip_plane1.xyz) + u_view.clip_plane1.w < 0.0;
      let clipped = select(
        select(c0 || c1, c0 && c1, u_view.clip_meta.y > 0.5),
        select(c1, c0, has_cp0),
        !(has_cp0 && has_cp1),
      );
      if (clipped) {
        discard;
      }
    }
  }
  if (clippedByMaterialPlanes(in.world_pos, true)) {
    discard;
  }
  if ((mat_flags & 2u) != 0u && alpha <= alpha_cutoff) {
    discard;
  }
  if ((mat_flags & 256u) != 0u && alpha < ah_t) {
    discard;
  }
}