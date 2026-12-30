
const PI: f32 = 3.1415927;

@group(2) @binding(5) var t_env_cube: texture_cube<f32>;
@group(2) @binding(6) var s_env_cube: sampler;
@group(2) @binding(7) var t_scene_backdrop: texture_2d<f32>;
@group(2) @binding(16) var<storage, read> s_cluster_data: array<u32>;
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

fn shade_4bgl_pbr_oit(in: VsOut, is_front: bool) -> vec4<f32> {
  let mat_uv = transform_mat_uv(in.uv);
  let dpos_dx = dpdx(in.world_pos);
  let dpos_dy = dpdy(in.world_pos);
  let duv_dx = dpdx(mat_uv);
  let duv_dy = dpdy(mat_uv);
  let mat_flags = u32(u_mat.pbr_params.w + 0.5);
  let flip_y = (mat_flags & 16u) != 0u;
  let sample_uv = select(mat_uv, vec2<f32>(mat_uv.x, 1.0 - mat_uv.y), flip_y);
  let sample_duv_dx = select(duv_dx, vec2<f32>(duv_dx.x, -duv_dx.y), flip_y);
  let sample_duv_dy = select(duv_dy, vec2<f32>(duv_dy.x, -duv_dy.y), flip_y);
  let mip_bias = bitcast<f32>(u_view.view_flags.z);
  let tex = sample_material_tex_biased(t_albedo, s_albedo, sample_uv, mip_bias);
  let n_sample_raw = sample_material_tex_biased(t_normal, s_albedo, sample_uv, mip_bias).xyz;
  let mr_tex = sample_material_tex_biased(t_metallic_roughness, s_albedo, sample_uv, mip_bias);
  let occ_tex_raw = sample_material_tex_biased(t_occlusion, s_albedo, sample_uv, mip_bias);
  let occ_tex = select(occ_tex_raw.r, 1.0, (mat_flags & 32768u) != 0u);
  let alpha_ch = (mat_flags >> 16u) & 3u;
  let ind_alpha = select(
    select(occ_tex_raw.r, occ_tex_raw.g, alpha_ch == 1u),
    select(occ_tex_raw.b, occ_tex_raw.a, alpha_ch == 3u),
    alpha_ch >= 2u,
  );
  let eff_tex_a = select(tex.a, tex.a * ind_alpha, (mat_flags & 32768u) != 0u);
  let emissive_tex = sample_material_tex_biased(t_emissive, s_albedo, sample_uv, mip_bias).rgb;
  let v_col = select(vec3<f32>(1.0, 1.0, 1.0), in.v_color, (mat_flags & 32u) != 0u);
  let v_a = select(1.0, in.v_alpha, (mat_flags & 32u) != 0u);
  var base = tex.rgb * u_mat.albedo.rgb * in.tint.rgb * v_col;
  var alpha = saturate(eff_tex_a * u_mat.albedo.a * in.tint.a * v_a);
  let use_flat = (mat_flags & 128u) != 0u || dot(in.world_n, in.world_n) < 1e-6;
  let flat_cross = cross(dpos_dy, dpos_dx);
  let flat_len = length(flat_cross);
  let flat_n = select(vec3<f32>(0.0, 1.0, 0.0), flat_cross / flat_len, flat_len > 1e-8);
  let in_n_len2 = dot(in.world_n, in.world_n);
  let safe_in_n = in.world_n * inverseSqrt(max(in_n_len2, 1e-12));
  let raw_n = select(safe_in_n, flat_n, use_flat);
  let eff_front = is_front != ((mat_flags & 4096u) != 0u);
  let geom_n = select(select(-raw_n, raw_n, eff_front), raw_n, use_flat);
  var n = geom_n;
  let _bump_h0 = textureSampleGrad(t_normal, s_albedo, sample_uv, sample_duv_dx, sample_duv_dy).r;
  let _bump_hx = textureSampleGrad(t_normal, s_albedo, sample_uv + sample_duv_dx, sample_duv_dx, sample_duv_dy).r;
  let _bump_hy = textureSampleGrad(t_normal, s_albedo, sample_uv + sample_duv_dy, sample_duv_dx, sample_duv_dy).r;
  let _bump_n = perturbBumpNormal(in.world_pos, geom_n, u_mat.physical2.w * vec2<f32>(_bump_hx - _bump_h0, _bump_hy - _bump_h0), select(-1.0, 1.0, eff_front));
  if ((mat_flags & 4u) != 0u) {
    n = decode_tangent_normal(n_sample_raw, u_mat.normal_extra.xy, geom_n, in.world_t, in.world_b, dpos_dx, dpos_dy, sample_duv_dx, sample_duv_dy, eff_front);
  } else if ((mat_flags & 16384u) != 0u) {
    n = _bump_n;
  }
  let normal_spread = select(geometricNormalSpread(geom_n), 0.0, use_flat);
  let roughness = clamp(specularAntiAliasedRoughness(max(u_mat.pbr_params.x * mr_tex.g, 0.045), normal_spread), 0.045, 1.0);
  let metallic = saturate(u_mat.pbr_params.y * mr_tex.b);
  let specular_intensity = u_mat.physical2.z;
  let ao = mix(1.0, occ_tex, u_mat.emissive_occ.w);
  let emissive = u_mat.emissive_occ.rgb * emissive_tex;

  let _ah_temporal = select(0.0, 1.0, (u_view.view_flags.x & 512u) != 0u);
  let _ah_rot = fract(f32(u_view.view_flags.x >> 16u) * 0.618034);
  alphaHashTemporalSample = vec4<f32>(in.pos.xy, _ah_rot, _ah_temporal);
  let _ah_deriv = max(length(dpdx(in.local_pos)), length(dpdy(in.local_pos)));
  let alpha_hash_t = alphaHashThreshold(in.local_pos, _ah_deriv);
  applyLodCoverage(in.pos.xy, bitcast<f32>(in.obj_meta.z));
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
  }
  if ((mat_flags & 2u) != 0u && alpha <= u_mat.pbr_params.z) {
    discard;
  }
  if ((mat_flags & 256u) != 0u && alpha < alpha_hash_t) {
    discard;
  }

  let is_transparent = true;
  let is_additive = (mat_flags & 8192u) != 0u;
  let skip_fog = (mat_flags & 64u) != 0u;
  let is_unlit = (mat_flags & 8u) != 0u;
  var lit_raw = base * u_view.camera_pos_exposure.w;
  if (!is_unlit) {
OIT_DIRECT_LIGHTING_BODY
    let base_diff = base * (1.0 - transmission);
    let hemi_up = u_view.fog_params2.yzw;
    let hemi = mix(u_view.ground_color_bias.rgb, u_view.sky_color_intensity.rgb, dot(n, hemi_up) * 0.5 + 0.5);
    let has_env = u_view.env_meta.x > 0.0;
    let sky_i = u_view.sky_color_intensity.w;
    let _probe_eval = eval_view_light_probes(in.world_pos, n);
    let probe_blend = _probe_eval.w;
    let probe_irr = _probe_eval.rgb;
#ifdef OIT_FORWARD_EXTRAS
OIT_DYNAMIC_GI_EVAL_BODY
#else
    let _dynamic_gi_tr_gi = vec4<f32>(0.0);
    let ssr_hit = vec4<f32>(0.0);
#endif
    let surface_dfg = env_approximate_dfg(roughness, ndotv);
    let _raw_hemi_irr = sky_diffuse_input(hemi * sky_i, probe_irr, probe_blend, has_env);
    let base_hemi_irr = select(_raw_hemi_irr, mix(_raw_hemi_irr, _dynamic_gi_tr_gi.rgb, _dynamic_gi_tr_gi.a), !has_env);
    var ambient: vec3<f32>;
    var env_irr_out = base_hemi_irr;
    let sky_irradiance_only = (u_view.view_flags.x & 256u) != 0u;
    let r2 = roughness * roughness;
    let off_s = saturate(1.0 - r2);
    let r_dir = normalize(mix(n, reflect(-v, n), off_s * (sqrt(off_s) + r2)));
    let _rp_base = eval_scene_reflection_probes(in.world_pos, r_dir, roughness);
    let planar_refl = samplePlanarReflection(
      u_planar_reflection, t_planar_reflection, s_env_cube, in.world_pos, n, v, roughness,
    );
    if (has_env) {
      let ibl_scale = u_view.env_meta.x * u_mat.normal_extra.z;
      let _env_tint = max(vec3<f32>(1.0) + u_view.surface_mip_bias.yzw, vec3<f32>(0.0));
      let is_pmrem = u_view.env_meta.z > 0.5;
      let spec_max_mip = select(u_view.env_meta.y, max(u_view.env_meta.y - 1.0, 0.0), is_pmrem);
      let r_clamped = saturate(roughness);
      let spec_mip = clamp(r_clamped * (1.7 - 0.7 * r_clamped) * spec_max_mip, 0.0, spec_max_mip);
      let _er = u_view.env_rotation;
      let _eqi = vec3<f32>(-_er.x, -_er.y, -_er.z);
      let _rt = 2.0 * cross(_eqi, r_dir);
      let r_dir_rot = r_dir + _er.w * _rt + cross(_eqi, _rt);
      let _nt = 2.0 * cross(_eqi, n);
      let n_rot = n + _er.w * _nt + cross(_eqi, _nt);
      var env_irr_raw: vec3<f32>;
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
        env_irr_raw = max(_sh_a + _sh_b + u_view.env_sky_sh[6].xyz * _sh_diff, vec3<f32>(0.0)) * ibl_scale * _env_tint;
      } else {
        env_irr_raw = textureSampleLevel(t_env_cube, s_env_cube, n_rot, u_view.env_meta.y).rgb * ibl_scale * _env_tint;
      }
      let env_irr_base = mix(env_irr_raw, probe_irr, probe_blend);
      let env_irr = mix(env_irr_base, _dynamic_gi_tr_gi.rgb, _dynamic_gi_tr_gi.a);
      env_irr_out = env_irr;
      var env_rad = textureSampleLevel(t_env_cube, s_env_cube, r_dir_rot, spec_mip).rgb * ibl_scale * _env_tint;
      if (_dynamic_gi_tr_gi.a > 0.0) {
        // Scale specular IBL by indoor GI sky-visibility and blend to diffuse irradiance only by
        // roughness^2 so smooth OIT glass retains crisp highlights while dark rooms stay un-leaked.
        let _sky_irr_lum = max(dot(env_irr_base, vec3<f32>(0.2126, 0.7152, 0.0722)), 1e-4);
        let _gi_irr_lum = max(dot(_dynamic_gi_tr_gi.rgb, vec3<f32>(0.2126, 0.7152, 0.0722)), 0.0);
        let _sky_vis = mix(1.0, saturate(_gi_irr_lum / _sky_irr_lum), _dynamic_gi_tr_gi.a);
        env_rad = mix(env_rad * _sky_vis, env_irr, _dynamic_gi_tr_gi.a * roughness * roughness);
      }
      if (_rp_base.a > 0.0) {
        env_rad = mix(env_rad, _rp_base.rgb * u_mat.normal_extra.z, _rp_base.a);
      }
      if (ssr_hit.a > 0.0) {
        env_rad = mix(env_rad, ssr_hit.rgb, ssr_hit.a);
      }
      env_rad = planar_refl.rgb + env_rad * (1.0 - planar_refl.a);
      var _spec_irr = env_irr;
      let _rp_no_gi = (1.0 - probe_blend) * (1.0 - _dynamic_gi_tr_gi.a);
      if (_rp_base.a > 0.0 && metallic > 0.0 && _rp_no_gi > 1e-4) {
        let _rp_diff = eval_scene_reflection_probes(in.world_pos, n, 1.0);
        _spec_irr = mix(_spec_irr, _rp_diff.rgb * u_mat.normal_extra.z, _rp_base.a * _rp_no_gi * metallic);
      }
      ambient = sum_ibl(eval_ibl_multiscatter_dfg(base_diff, base, f0_dielectric, dielectric_f90, roughness, metallic, ndotv, ao, env_rad, _spec_irr, env_irr + base_hemi_irr, surface_dfg));
    } else if ((sky_i > 0.0 || probe_blend > 0.0 || _dynamic_gi_tr_gi.a > 0.0 || _rp_base.a > 0.0 || ssr_hit.a > 0.0 || planar_refl.a > 0.0) && !sky_irradiance_only) {
      var solid_rad = u_view.sky_color_intensity.rgb * sky_i;
      if (_dynamic_gi_tr_gi.a > 0.0) {
        solid_rad = mix(solid_rad, base_hemi_irr, _dynamic_gi_tr_gi.a);
      }
      if (_rp_base.a > 0.0) {
        solid_rad = mix(solid_rad, _rp_base.rgb * u_mat.normal_extra.z, _rp_base.a);
      }
      if (ssr_hit.a > 0.0) {
        solid_rad = mix(solid_rad, ssr_hit.rgb, ssr_hit.a);
      }
      solid_rad = planar_refl.rgb + solid_rad * (1.0 - planar_refl.a);
      var _solid_spec_irr = base_hemi_irr;
      let _rp_no_gi = (1.0 - probe_blend) * (1.0 - _dynamic_gi_tr_gi.a);
      if (_rp_base.a > 0.0 && metallic > 0.0 && _rp_no_gi > 1e-4) {
        let _rp_diff = eval_scene_reflection_probes(in.world_pos, n, 1.0);
        _solid_spec_irr = mix(_solid_spec_irr, _rp_diff.rgb * u_mat.normal_extra.z, _rp_base.a * _rp_no_gi * metallic);
      }
      ambient = sum_ibl(eval_ibl_multiscatter_dfg(base_diff, base, f0_dielectric, dielectric_f90, roughness, metallic, ndotv, ao, solid_rad, _solid_spec_irr, base_hemi_irr, surface_dfg));
    } else {
      ambient = base_diff * eval_dielectric_diffuse_kd_dfg(f0_dielectric, dielectric_f90, metallic, surface_dfg) * base_hemi_irr * ao;
    }
    var sheen_indirect = vec3<f32>(0.0);
    if (sheen > 0.0) {
      let sheen_albedo = ibl_sheen_brdf(ndotv, sheen_rough);
      let sheen_max = max(sheen_color.r, max(sheen_color.g, sheen_color.b));
      ambient = ambient * saturate(1.0 - sheen * sheen_max * sheen_albedo);
      let sheen_irr = select(base_hemi_irr, env_irr_out, has_env);
      sheen_indirect = sheen_irr * sheen_color * sheen * sheen_albedo * ao;
    }
    lit_raw = (ambient + sheen_indirect + direct + emissive) * u_view.camera_pos_exposure.w;
  }
  let lit_air = apply_transparent_aerial(lit_raw, in.world_pos, is_additive);
  let hdr_fog = select(apply_view_fog(lit_air, in.world_pos, is_additive), lit_air, skip_fog);
  let hdr = select(apply_volumetric_fog_3d(hdr_fog, in.pos.xy, in.world_pos, is_additive), hdr_fog, skip_fog);
  let lit_safe = select(kernel_sanitize_hdr(hdr), kernel_sanitize_signed_hdr(hdr), is_unlit);
  return vec4<f32>(lit_safe, alpha);
}

@fragment
fn fs_oit(in: VsOut, @builtin(front_facing) is_front: bool) -> OitOutput {
  let shaded = shade_4bgl_pbr_oit(in, is_front);
  return oit_emit_straight(shaded.rgb, shaded.a, in.pos.z, u_view.ssr_proj_meta);
}

@fragment
fn fs_oit_premultiplied(in: VsOut, @builtin(front_facing) is_front: bool) -> OitOutput {
  let shaded = shade_4bgl_pbr_oit(in, is_front);
  return oit_emit_premultiplied(shaded.rgb, shaded.a, in.pos.z, u_view.ssr_proj_meta);
}
