
const PI: f32 = 3.1415927;
__FX_TPL_0__
@group(0) @binding(0) var<uniform> u_draw: DrawUniform;
@group(0) @binding(1) var t_albedo: texture_2d<f32>;
@group(0) @binding(2) var s_albedo: sampler;
@group(0) @binding(3) var<uniform> u_scene: FallbackSceneUniform;
@group(0) @binding(7) var t_occlusion: texture_2d<f32>;

struct VsOut {
  @invariant @builtin(position) pos: vec4<f32>,
  @location(0) world_pos: vec3<f32>,
  @location(1) uv: vec2<f32>,
  @location(2) v_color: vec4<f32>,
};

@vertex
fn vs_main(
  @location(0) pos: vec3<f32>,
  @location(1) _normal: vec3<f32>,
  @location(2) uv: vec2<f32>,
  @location(3) tangent: vec4<f32>,
) -> VsOut {
  let wp = u_draw.world * vec4<f32>(pos, 1.0);
  var o: VsOut;
  o.pos = u_scene.view_proj * wp;
  o.world_pos = wp.xyz;
  o.uv = uv;
  let has_vcolor = tangent.w > 1.5;
  let v_alpha = select(1.0, select(1.0, clamp(tangent.w - 3.0, 0.0, 1.0), tangent.w >= 2.5), has_vcolor);
  o.v_color = select(vec4<f32>(1.0, 1.0, 1.0, 1.0), vec4<f32>(tangent.xyz, v_alpha), has_vcolor);
  return o;
}

__FX_TPL_1__
__FX_TPL_2__
__FX_TPL_3__
__FX_TPL_4__
__FX_TPL_5__
__FX_TPL_6__
__FX_TPL_7__

fn shade_uniform_unlit_oit(in: VsOut) -> vec4<f32> {
  if (dot(u_scene.clip_plane.xyz, u_scene.clip_plane.xyz) > 0.0 &&
      dot(in.world_pos, u_scene.clip_plane.xyz) + u_scene.clip_plane.w < 0.0) {
    discard;
  }
  let mat_uv = fb_transform_uv(in.uv);
  let mat_flags = u32(max(u_draw.pbr_params.w, 0.0) + 0.5);
  let flip_y = (mat_flags & 16u) != 0u;
  let sample_uv = select(mat_uv, vec2<f32>(mat_uv.x, 1.0 - mat_uv.y), flip_y);
  let mip_bias = clamp(u_scene.shadow_pcss_params.w, -16.0, 15.99);
  let tex = sample_material_tex_biased(t_albedo, s_albedo, sample_uv, mip_bias);
  let occ_tex_raw = sample_material_tex_biased(t_occlusion, s_albedo, sample_uv, mip_bias);
  let alpha_ch = (mat_flags >> 16u) & 3u;
  let ind_alpha = select(
    select(occ_tex_raw.r, occ_tex_raw.g, alpha_ch == 1u),
    select(occ_tex_raw.b, occ_tex_raw.a, alpha_ch == 3u),
    alpha_ch >= 2u,
  );
  let eff_tex_a = select(tex.a, tex.a * ind_alpha, (mat_flags & 32768u) != 0u);
  let v_col = select(vec4<f32>(1.0, 1.0, 1.0, 1.0), in.v_color, (mat_flags & 32u) != 0u);
  let base = tex.rgb * u_draw.albedo.rgb * v_col.rgb;
  let alpha = clamp(eff_tex_a * u_draw.albedo.a * v_col.a, 0.0, 1.0);
  if ((mat_flags & 2u) != 0u && alpha <= u_draw.pbr_params.z) {
    discard;
  }
  let is_additive = (mat_flags & 8192u) != 0u;
  let skip_fog = (mat_flags & 64u) != 0u;
  let lit_raw = base * u_scene.camera_pos_exposure.w;
  let lit_air = fb_apply_transparent_aerial(lit_raw, in.world_pos, is_additive);
  let hdr = select(fb_apply_fog(lit_air, in.world_pos, is_additive), lit_air, skip_fog);
  return vec4<f32>(kernel_sanitize_signed_hdr(hdr), alpha);
}

@fragment
fn fs_oit(in: VsOut) -> OitOutput {
  let shaded = shade_uniform_unlit_oit(in);
  return oit_emit_straight(shaded.rgb, shaded.a, in.pos.z, u_scene.ssr_proj_meta);
}

@fragment
fn fs_oit_premultiplied(in: VsOut) -> OitOutput {
  let shaded = shade_uniform_unlit_oit(in);
  return oit_emit_premultiplied(shaded.rgb, shaded.a, in.pos.z, u_scene.ssr_proj_meta);
}
