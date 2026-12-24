const PI: f32 = 3.141592654;

__FX_TPL_0__
__FX_TPL_1__
@group(2) @binding(5) var t_env_cube: texture_cube<f32>;
@group(2) @binding(6) var s_env_cube: sampler;
@group(2) @binding(7) var t_scene_backdrop: texture_2d<f32>;
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

__FX_TPL_2____FX_TPL_3__
__FX_TPL_4__
__FX_TPL_5____FX_TPL_6__
__FX_TPL_7__
__FX_TPL_8__
__FX_TPL_9__
struct CardCaptureOut {
  @location(0) albedo_out: vec4<f32>,
  @location(1) normal_out: vec4<f32>,
  @location(2) emissive_out: vec4<f32>,__FX_TPL_10__
};

@fragment
fn fs_main(in: VsOut, @builtin(front_facing) is_front: bool) -> CardCaptureOut {
  let mat_uv = transform_mat_uv(in.uv);
  let dpos_dx = dpdx(in.world_pos);
  let dpos_dy = dpdy(in.world_pos);
  let duv_dx = dpdx(mat_uv);
  let duv_dy = dpdy(mat_uv);
  let mat_flags = u32(u_mat.pbr_params.w + 0.5);
__FX_TPL_11__
__FX_TPL_12__
__FX_TPL_13__
__FX_TPL_19__
  let v_col = select(vec3<f32>(1.0, 1.0, 1.0), in.v_color, (mat_flags & 32u) != 0u);
  let v_a = select(1.0, in.v_alpha, (mat_flags & 32u) != 0u);
  var base = tex.rgb * u_mat.albedo.rgb * in.tint.rgb * v_col;
  var alpha = saturate(eff_tex_a * u_mat.albedo.a * in.tint.a * v_a);
  var alpha_cutoff = u_mat.pbr_params.z;
  let use_flat = (mat_flags & 128u) != 0u || dot(in.world_n, in.world_n) < 1e-6;
  let flat_cross = cross(dpos_dy, dpos_dx);
  let flat_len = length(flat_cross);
  let flat_n = select(vec3<f32>(0.0, 1.0, 0.0), flat_cross / flat_len, flat_len > 1e-8);
  let in_n_len2 = dot(in.world_n, in.world_n);
  let safe_in_n = in.world_n * inverseSqrt(max(in_n_len2, 1e-12));
  let raw_n = select(safe_in_n, flat_n, use_flat);
  let eff_front = is_front != ((mat_flags & 4096u) != 0u);
  let geom_n = select(select(-raw_n, raw_n, eff_front), raw_n, use_flat);
  var n = geom_n;__FX_TPL_14__
  let _ah_temporal = select(0.0, 1.0, (u_view.view_flags.x & 512u) != 0u);
  let _ah_rot = fract(f32(u_view.view_flags.x >> 16u) * 0.618033989);
  alphaHashTemporalSample = vec4<f32>(in.pos.xy, _ah_rot, _ah_temporal);
  let _ah_deriv = max(length(dpdx(in.local_pos)), length(dpdy(in.local_pos)));
  let alpha_hash_t = alphaHashThreshold(in.local_pos, _ah_deriv);
  let normal_spread = select(geometricNormalSpread(geom_n), 0.0, use_flat);
  var roughness = clamp(specularAntiAliasedRoughness(u_mat.pbr_params.x * mr_tex.g, normal_spread), 0.045, 1.0);
  var metallic = saturate(u_mat.pbr_params.y * mr_tex.b);
  var specular_intensity = u_mat.physical2.z;
  var ao = mix(1.0, occ_tex, u_mat.emissive_occ.w);
  var emissive = u_mat.emissive_occ.rgb * em_tex;__FX_TPL_15__
__FX_TPL_16__
  let has_cp0 = dot(u_view.clip_plane.xyz, u_view.clip_plane.xyz) > 0.0;
  let has_cp1 = dot(u_view.clip_plane1.xyz, u_view.clip_plane1.xyz) > 0.0;
  if (has_cp0 || has_cp1) {
    let c0 = dot(in.world_pos, u_view.clip_plane.xyz) + u_view.clip_plane.w < 0.0;
    let c1 = dot(in.world_pos, u_view.clip_plane1.xyz) + u_view.clip_plane1.w < 0.0;
    let clipped = select(
      select(c0 || c1, c0 && c1, u_view.clip_meta.x > 0.5),
      select(c1, c0, has_cp0),
      !(has_cp0 && has_cp1),
    );
    if (clipped) {
      discard;
    }
  }
  if (clippedByMaterialPlanes(in.world_pos, false)) {
    discard;
  }__FX_TPL_17__
  if ((mat_flags & 2u) != 0u && alpha <= alpha_cutoff) {
    discard;
  }
  if ((mat_flags & 256u) != 0u && alpha < alpha_hash_t) {
    discard;
  }
  // UE 5.9.0 LumenCardMaterial.ush:125-143:
  // - EnvBRDFApproxFullyRough energy-conserving diffuse albedo: DiffuseColor + 0.45 * SpecularColor
  // - Unlit: zero DiffuseColor and route unlit color to Emissive
  // - Subsurface / PreintegratedSkin / TwoSidedFoliage / Cloth: add SubsurfaceColor to DiffuseColor
  let _unused_spec_ao = (roughness + specular_intensity + ao) * 0.0;
  let _mat_meta = u32(max(u_mat.uv_xform1.w, 0.0) + 0.5);
  let _model_code = _mat_meta & 255u;
  let is_unlit = (mat_flags & 8u) != 0u || _model_code == 1u;
  let clamped_base = saturate(base);
  let spec_color = mix(vec3<f32>(0.04, 0.04, 0.04), clamped_base, metallic);
  var diffuse_color = clamped_base * (1.0 - metallic) + 0.45 * spec_color;
  var card_emissive = max(emissive, vec3<f32>(0.0));
  if (is_unlit) {
    diffuse_color = vec3<f32>(0.0);
    card_emissive = max(base, vec3<f32>(0.0)) + card_emissive;
  } else {
    var sss_color = vec3<f32>(0.0);
    if (_model_code == 2u || _model_code == 3u) {
      sss_color = max(u_mat.subsurface.rgb, vec3<f32>(0.0));
    } else if (_model_code == 6u || u_mat.clip_control.w > 0.0) {
      let foliage_w = select(saturate(u_mat.clip_control.w), 1.0, _model_code == 6u);
      sss_color = max(u_mat.subsurface.rgb, vec3<f32>(0.0)) * foliage_w;
    } else if (_model_code == 12u) {
      sss_color = max(u_mat.physical1.rgb, max(u_mat.subsurface.rgb, vec3<f32>(0.0)));
    }
    diffuse_color = saturate(diffuse_color + sss_color);
  }
  let encoded_albedo = sqrt(diffuse_color);
  // Card-local normal: u_view.view_mat rows 0..2 are (world_axis_x, world_axis_y, world_axis_z).
  let cn_raw = (u_view.view_mat * vec4<f32>(n, 0.0)).xyz;
  let cn_len = length(cn_raw);
  let cn = select(vec3<f32>(0.0, 0.0, 1.0), cn_raw / cn_len, cn_len > 1e-6);
  let pre_exp = max(u_view.env_meta.w, 1e-4);
  var out: CardCaptureOut;
  out.albedo_out = vec4<f32>(encoded_albedo, 1.0 + _unused_spec_ao);
  out.normal_out = vec4<f32>(saturate(cn.xy * 0.5 + vec2<f32>(0.5)), 0.0, 1.0);
  out.emissive_out = vec4<f32>(card_emissive * pre_exp, 1.0);__FX_TPL_18__
  return out;
}
