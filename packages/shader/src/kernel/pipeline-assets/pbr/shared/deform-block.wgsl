
struct ShadowViewUniform {
  view_proj: mat4x4<f32>,
  light_vp: mat4x4<f32>,
  caster_meta: vec4<f32>,
  light_dir_pad: vec4<f32>,
  clip_plane: vec4<f32>,
  clip_plane1: vec4<f32>,
  clip_meta: vec4<f32>,
};
__FX_TPL_0__
__FX_TPL_1__
@group(0) @binding(0) var<uniform> u_view: ShadowViewUniform;
@group(1) @binding(0) var<uniform> u_mat: MaterialUniform;
@group(1) @binding(1) var t_albedo: texture_2d<f32>;
@group(1) @binding(2) var s_albedo: sampler;
@group(1) @binding(6) var t_occlusion: texture_2d<f32>;__FX_TPL_2__
@group(2) @binding(0) var<storage, read> s_objects: array<SceneObjectGpu>;__FX_TPL_3__
@group(2) @binding(29) var<storage, read> s_instance_payload: array<u32>;
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

__FX_TPL_4____FX_TPL_5__
__FX_TPL_6__
__FX_TPL_7__
__FX_TPL_8__

struct ShadowCustomVsOut {
  @invariant @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
  @location(1) @interpolate(flat) alpha_mul: f32,
  @location(2) world_pos: vec3<f32>,
  @location(3) local_pos: vec3<f32>,
  @location(4) v_alpha: f32,
};

@vertex
fn vs_shadow(
  @location(0) pos: vec3<f32>,
  @location(1) normal: vec3<f32>,
  @location(2) uv: vec2<f32>,
  @location(3) tangent: vec4<f32>,__FX_TPL_9__
  @builtin(instance_index) inst: u32,
) -> ShadowCustomVsOut {
  let obj = s_objects[s_instance_rows[inst]];__FX_TPL_10__
  let model_mat = __FX_TPL_11__;
__FX_TPL_12__  let world_pos = model_mat * vec4<f32>(local_pos, 1.0);
  // UE WPO shadow slope bias uses the source vertex normal before material displacement.
  let world_n = shadow_transform_normal(model_mat, normal);
  let has_vcolor = tangent.w > 1.5;
  var out: ShadowCustomVsOut;
  out.pos = project_shadow_clip(u_view.light_vp, u_view.caster_meta, u_view.light_dir_pad, world_pos, world_n);
  out.uv = uv;
  out.alpha_mul = select(1.0, obj.params0.a, obj.params0.w > 0.0);
  out.world_pos = world_pos.xyz;
  out.local_pos = local_pos;
  out.v_alpha = select(1.0, select(1.0, saturate(tangent.w - 3.0), tangent.w >= 2.5), has_vcolor);
  return out;
}

@fragment
fn fs_shadow(in: ShadowCustomVsOut) {
  let mat_uv = transform_mat_uv(in.uv);
  let mat_flags = u32(u_mat.pbr_params.w + 0.5);
  let sample_uv = select(mat_uv, vec2<f32>(mat_uv.x, 1.0 - mat_uv.y), (mat_flags & 16u) != 0u);
  let tex_a = textureSample(t_albedo, s_albedo, sample_uv).a;
  let alpha_tex_raw = textureSample(t_occlusion, s_albedo, sample_uv);
  let alpha_ch = (mat_flags >> 16u) & 3u;
  let ind_alpha = select(
    select(alpha_tex_raw.r, alpha_tex_raw.g, alpha_ch == 1u),
    select(alpha_tex_raw.b, alpha_tex_raw.a, alpha_ch == 3u),
    alpha_ch >= 2u,
  );
  let eff_tex_a = select(tex_a, tex_a * ind_alpha, (mat_flags & 32768u) != 0u);
  let v_a = select(1.0, in.v_alpha, (mat_flags & 32u) != 0u);
  let alpha = saturate(eff_tex_a * u_mat.albedo.a * in.alpha_mul * v_a);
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
  if ((mat_flags & 2u) != 0u && alpha <= u_mat.pbr_params.z) {
    discard;
  }
  if ((mat_flags & 256u) != 0u && alpha < ah_t) {
    discard;
  }
}
