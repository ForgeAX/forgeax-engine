
  let is_unlit = __FX_TPL_0__;
  let direct_flags = u32(max(u_view.direct_output_params.w, 0.0) + 0.5);
  let skip_direct_tm = (mat_flags & 262144u) != 0u && u_view.direct_output_params.x >= 0.5 && (direct_flags & 8u) != 0u;
  let direct_exposure = select(u_view.camera_pos_exposure.w, 1.0, skip_direct_tm);
  var lit_raw = base * direct_exposure;
  if (!is_unlit) {__FX_TPL_1__

__FX_TPL_2__

__FX_TPL_3__
  let base_diff = __FX_TPL_28__;
  let hemi_dir = __FX_TPL_4__;
  let hemi_len = length(hemi_dir);
  let hemi_up = select(vec3<f32>(0.0, 1.0, 0.0), hemi_dir / hemi_len, hemi_len > 1e-4);
  let hemi = mix(__FX_TPL_5__, __FX_TPL_6__.rgb, dot(n, hemi_up) * 0.5 + 0.5);
  let has_env = __FX_TPL_7__.x > 0.0;
  let sky_i = max(__FX_TPL_8__.w, 0.0);
  let _probe_eval = eval_view_light_probes(in.world_pos, n);
  let probe_blend = _probe_eval.w;
  let probe_irr = _probe_eval.rgb;
  let _raw_hemi_irr = mix(hemi * sky_i, probe_irr, probe_blend);
  let base_hemi_irr = select(_raw_hemi_irr, mix(_raw_hemi_irr, _lumen_tr_gi.rgb, _lumen_tr_gi.a), !has_env);
  let hemi_kd = eval_dielectric_diffuse_kd(f0_dielectric, dielectric_f90, roughness, metallic, ndotv);
  var ambient = base_diff * hemi_kd * base_hemi_irr * ao;__FX_TPL_29____FX_TPL_9__
  let sky_irradiance_only = __FX_TPL_10__;
  let r2 = roughness * roughness;__FX_TPL_11__
  let planar_refl = samplePlanarReflection(
    u_planar_reflection, t_planar_reflection, s_env_cube, in.world_pos, n, v, roughness,
  );__FX_TPL_30__
  if (has_env) {
    let ibl_scale = __FX_TPL_12__.x * max(u_mat.normal_extra.z, 0.0);
    let is_pmrem = __FX_TPL_13__.z > 0.5;
    let spec_max_mip = select(__FX_TPL_14__.y, max(__FX_TPL_15__.y - 1.0, 0.0), is_pmrem);
    let r_clamped = clamp(roughness, 0.0, 1.0);
    let spec_mip = clamp(r_clamped * (1.7 - 0.7 * r_clamped) * spec_max_mip, 0.0, spec_max_mip);
    let _er = u_view.env_rotation;
    let _eqi = vec3<f32>(-_er.x, -_er.y, -_er.z);
    let _rt = 2.0 * cross(_eqi, r_dir);
    let r_dir_rot = r_dir + _er.w * _rt + cross(_eqi, _rt);
    let _nt = 2.0 * cross(_eqi, n);
    let n_rot = n + _er.w * _nt + cross(_eqi, _nt);
    var env_rad = textureSampleLevel(__FX_TPL_16__, s_env_cube, r_dir_rot, spec_mip).rgb * ibl_scale;
    if (_rp_base.a > 0.0) {
      env_rad = mix(env_rad, _rp_base.rgb * max(u_mat.normal_extra.z, 0.0), _rp_base.a);
    }
    if (ssr_hit.a > 0.0) {
      env_rad = mix(env_rad, ssr_hit.rgb, ssr_hit.a);
    }
    env_rad = planar_refl.rgb + env_rad * (1.0 - planar_refl.a);
    var env_irr_raw = textureSampleLevel(__FX_TPL_17__, s_env_cube, n_rot, __FX_TPL_18__.y).rgb * ibl_scale;
    if (u_view.env_sky_sh[6].w > 0.5) {
      let _sh_lin = vec4<f32>(n_rot, 1.0);
      let _sh_quad = n_rot.xyzz * n_rot.yzzx;
      let _sh_diff = n_rot.x * n_rot.x - n_rot.y * n_rot.y;
      let _sh_a = vec3<f32>(
        dot(u_view.env_sky_sh[0], _sh_lin),
        dot(u_view.env_sky_sh[1], _sh_lin),
        dot(u_view.env_sky_sh[2], _sh_lin),
      );
      let _sh_b = vec3<f32>(
        dot(u_view.env_sky_sh[3], _sh_quad),
        dot(u_view.env_sky_sh[4], _sh_quad),
        dot(u_view.env_sky_sh[5], _sh_quad),
      );
      env_irr_raw = max(_sh_a + _sh_b + u_view.env_sky_sh[6].xyz * _sh_diff, vec3<f32>(0.0)) * ibl_scale;
    }
    let env_irr_base = mix(env_irr_raw, probe_irr, probe_blend);
    let env_irr = mix(env_irr_base, _lumen_tr_gi.rgb, _lumen_tr_gi.a);__FX_TPL_31__
__FX_TPL_19__
__FX_TPL_20__
  } else {
    let solid_scale = sky_i;
    let solid_irr = base_hemi_irr;
    var solid_rad = mix(__FX_TPL_21__.rgb * solid_scale, _rp_base.rgb * max(u_mat.normal_extra.z, 0.0), _rp_base.a);
    if (ssr_hit.a > 0.0) {
      solid_rad = mix(solid_rad, ssr_hit.rgb, ssr_hit.a);
    }
    solid_rad = planar_refl.rgb + solid_rad * (1.0 - planar_refl.a);
__FX_TPL_22__
__FX_TPL_23__
  }
__FX_TPL_25__
  }
__FX_TPL_26__
  let external_opaque_fog = __FX_TPL_27__;
  var hdr = lit_air;
  if (!skip_fog && (is_transparent || !external_opaque_fog)) {
    hdr = apply_view_fog(lit_air, in.world_pos, is_additive);
  }
  let lit_safe = select(kernel_sanitize_hdr(hdr), kernel_sanitize_signed_hdr(hdr), is_unlit);
  let direct_premul_mask = select(direct_flags, direct_flags & ~4u, is_transparent && !is_premul);
  let eff_direct_params = vec4<f32>(
    select(u_view.direct_output_params.x, 1.0, skip_direct_tm),
    u_view.direct_output_params.y,
    u_view.direct_output_params.z,
    f32(direct_premul_mask),
  );
  let direct_out = kernel_encode_direct_output_rgba(lit_safe, alpha, eff_direct_params, in.pos.xy);
  let direct_premul = u_view.direct_output_params.x >= 0.5 && (direct_premul_mask & 4u) != 0u;
  let lit_out = select(direct_out.rgb, direct_out.rgb * alpha, is_premul && !direct_premul);
__FX_TPL_32__
}
