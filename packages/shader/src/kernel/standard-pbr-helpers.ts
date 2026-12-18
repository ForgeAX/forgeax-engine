export interface StandardPbrSkipSamplesSpec {
  readonly albedo?: boolean | undefined;
  readonly normal?: boolean | undefined;
  readonly mr?: boolean | undefined;
  readonly occlusion?: boolean | undefined;
  readonly emissive?: boolean | undefined;
  readonly uvDeriv?: boolean | undefined;
}

export function buildStandardPbrSampleBlocks(
  skipStd: StandardPbrSkipSamplesSpec | undefined,
  standardPbrOnly: boolean,
): {
  readonly stdSampleBlock: string;
  readonly stdNormalBlock: string;
  readonly skipNormal: boolean;
} {
  const skipAlbedo = Boolean(skipStd?.albedo);
  const skipNormal = Boolean(skipStd?.normal);
  const skipMr = Boolean(skipStd?.mr);
  const skipOcc = Boolean(skipStd?.occlusion);
  const skipEmissive = Boolean(skipStd?.emissive);
  const skipUvDeriv = Boolean(skipStd?.uvDeriv) && skipNormal && standardPbrOnly;
  const needUv = !skipAlbedo || !skipNormal || !skipMr || !skipOcc || !skipEmissive;
  const deriv = skipUvDeriv ? '' : '  let duv_dx = dpdx(mat_uv);\n  let duv_dy = dpdy(mat_uv);\n';
  const derivSample = skipUvDeriv
    ? ''
    : '\n  let sample_duv_dx = select(duv_dx, vec2<f32>(duv_dx.x, -duv_dx.y), flip_y);\n  let sample_duv_dy = select(duv_dy, vec2<f32>(duv_dy.x, -duv_dy.y), flip_y);';
  const setup = needUv
    ? `\n  let flip_y = (mat_flags & 16u) != 0u;\n  let sample_uv = select(mat_uv, vec2<f32>(mat_uv.x, 1.0 - mat_uv.y), flip_y);${derivSample}\n  let surface_mip_bias = clamp(bitcast<f32>(u_view.view_flags.z), -16.0, 15.99);`
    : '';
  const alb = skipAlbedo
    ? '  let tex = vec4<f32>(1.0);'
    : '  let tex = sample_material_tex_biased(t_albedo, s_albedo, sample_uv, surface_mip_bias);';
  const nrm = skipNormal
    ? ''
    : '\n  let n_sample_raw = sample_material_tex_biased(t_normal, s_albedo, sample_uv, surface_mip_bias).xyz;';
  const mr = skipMr
    ? '  let mr_tex = vec4<f32>(1.0);'
    : '  let mr_tex = sample_material_tex_biased(t_metallic_roughness, s_albedo, sample_uv, surface_mip_bias);';
  const occ = skipOcc
    ? '  let occ_tex = 1.0;\n  let eff_tex_a = tex.a;'
    : '  let occ_tex_raw = sample_material_tex_biased(t_occlusion, s_albedo, sample_uv, surface_mip_bias);\n  let occ_tex = select(occ_tex_raw.r, 1.0, (mat_flags & 32768u) != 0u);\n  let alpha_ch = (mat_flags >> 16u) & 3u;\n  let ind_alpha = select(select(occ_tex_raw.r, occ_tex_raw.g, alpha_ch == 1u), select(occ_tex_raw.b, occ_tex_raw.a, alpha_ch == 3u), alpha_ch >= 2u);\n  let eff_tex_a = select(tex.a, tex.a * ind_alpha, (mat_flags & 32768u) != 0u);';
  const emi = skipEmissive
    ? '  let emissive_tex = vec3<f32>(1.0);'
    : '  let emissive_tex = sample_material_tex_biased(t_emissive, s_albedo, sample_uv, surface_mip_bias).rgb;';
  const stdSampleBlock = `${deriv}  let mat_flags = u32(u_mat.pbr_params.w + 0.5);${setup}\n${alb}${nrm}\n${mr}\n${occ}\n${emi}`;
  const stdNormalBlock = skipNormal
    ? ''
    : '  let _bump_h0 = textureSampleGrad(t_normal, s_albedo, sample_uv, sample_duv_dx, sample_duv_dy).r;\n  let _bump_hx = textureSampleGrad(t_normal, s_albedo, sample_uv + sample_duv_dx, sample_duv_dx, sample_duv_dy).r;\n  let _bump_hy = textureSampleGrad(t_normal, s_albedo, sample_uv + sample_duv_dy, sample_duv_dx, sample_duv_dy).r;\n  let _bump_n = perturbBumpNormal(in.world_pos, geom_n, u_mat.physical2.w * vec2<f32>(_bump_hx - _bump_h0, _bump_hy - _bump_h0), select(-1.0, 1.0, eff_front));\n  if ((mat_flags & 4u) != 0u) {\n    n = decode_tangent_normal(n_sample_raw, u_mat.normal_extra.xy, geom_n, in.world_t, in.world_b, dpos_dx, dpos_dy, sample_duv_dx, sample_duv_dy, eff_front);\n  } else if ((mat_flags & 16384u) != 0u) {\n    n = _bump_n;\n  }';
  return { stdSampleBlock, stdNormalBlock, skipNormal };
}

export function buildStandardPbrReflectionSetupWgsl(
  standardPbrOnly: boolean,
  useMatEnv: boolean,
): string {
  if (standardPbrOnly) {
    const rpExpr = useMatEnv
      ? 'vec4<f32>(0.0)'
      : 'eval_scene_reflection_probes(in.world_pos, r_dir, roughness)';
    return `
  let off_s_base = clamp(1.0 - r2, 0.0, 1.0);
  let r_dir = normalize(mix(n, reflect(-v, n), off_s_base * (sqrt(off_s_base) + r2)));
  let _rp_base = ${rpExpr};`;
  }
  const probeLoop = useMatEnv
    ? ''
    : `
  for (var rp_pass: u32 = 0u; rp_pass < 2u; rp_pass = rp_pass + 1u) {
    if (rp_pass == 1u && !want_cc_ibl) {
      break;
    }
    let rp_dir_in = select(cc_r_dir, r_dir, rp_pass == 0u);
    let rp_r_in = select(cc_r, roughness, rp_pass == 0u);
    let rp_val = eval_scene_reflection_probes(in.world_pos, rp_dir_in, rp_r_in);
    if (rp_pass == 0u) {
      _rp_base = rp_val;
    } else {
      _rp_cc = rp_val;
    }
  }`;
  return `
  var ibl_n = n;
  if (has_env && anisotropy > 0.001) {
    let aniso_tangent = cross(aniso_geom_b, v);
    let bent_n_raw = cross(aniso_tangent, aniso_geom_b);
    let bent_n_len2 = dot(bent_n_raw, bent_n_raw);
    let bent_n = select(n, bent_n_raw * inverseSqrt(bent_n_len2), bent_n_len2 > 1e-8);
    let aniso_keep = clamp(1.0 - anisotropy * (1.0 - roughness), 0.0, 1.0);
    let aniso_keep2 = aniso_keep * aniso_keep;
    let ibl_n_raw = mix(bent_n, n, aniso_keep2 * aniso_keep2);
    let ibl_n_len2 = dot(ibl_n_raw, ibl_n_raw);
    ibl_n = select(n, ibl_n_raw * inverseSqrt(ibl_n_len2), ibl_n_len2 > 1e-8);
  }
  let off_s_base = clamp(1.0 - r2, 0.0, 1.0);
  let off_lerp = select(
    off_s_base * (sqrt(off_s_base) + r2),
    clamp(1.0 - r2 * r2, 0.0, 1.0),
    has_env && anisotropy > 0.001,
  );
  let r_dir = normalize(mix(ibl_n, reflect(-v, ibl_n), off_lerp));
  let cc_r = max(cc_rough, 0.045);
  let cc_r2 = cc_r * cc_r;
  let cc_off_s = clamp(1.0 - cc_r2, 0.0, 1.0);
  let cc_r_dir = normalize(mix(n, reflect(-v, n), cc_off_s * (sqrt(cc_off_s) + cc_r2)));
  let want_cc_ibl = clearcoat > 0.0 && (has_env || !sky_irradiance_only);
  var _rp_base = vec4<f32>(0.0);
  var _rp_cc = vec4<f32>(0.0);${probeLoop}`;
}

export function buildStandardPbrPhysicalFinishWgsl(
  standardPbrOnly: boolean,
  skyIrrOnlyExpr: string,
  fsFinishLightingWgsl: string | undefined,
): string {
  if (standardPbrOnly) {
    return '  lit_raw = (ambient + direct + emissive) * direct_exposure;';
  }
  const litCombine =
    fsFinishLightingWgsl !== undefined && fsFinishLightingWgsl.length > 0
      ? `  var outgoing_lit = ambient + direct;\n${fsFinishLightingWgsl}\n  lit_raw = (outgoing_lit + sheen_direct + sheen_indirect + emissive_out) * direct_exposure;`
      : '  lit_raw = (ambient + sheen_indirect + direct + emissive_out) * direct_exposure;';
  return `  if (want_cc_ibl) {
    let cc_dfg = env_approximate_dfg(cc_r, ndotv);
    let f_cc_v = 0.04 * cc_dfg.x + cc_dfg.y;
    if (_rp_cc.a > 0.0) {
      env_cc = mix(env_cc, _rp_cc.rgb * max(u_mat.normal_extra.z, 0.0), _rp_cc.a);
    }
    if (ssr_hit.a > 0.0) {
      env_cc = mix(env_cc, ssr_hit.rgb, ssr_hit.a);
    }
    let planar_refl_cc = samplePlanarReflection(
      u_planar_reflection, t_planar_reflection, s_env_cube, in.world_pos, n, v, cc_r,
    );
    env_cc = planar_refl_cc.rgb + env_cc * (1.0 - planar_refl_cc.a);
    let cc_spec_ao = clamp(pow(max(ndotv + ao, 0.0), cc_r2) - 1.0 + ao, 0.0, 1.0);
    ambient = ambient * (1.0 - clearcoat * f_cc_v) + env_cc * (clearcoat * f_cc_v) * cc_spec_ao;
  }
  var sheen_indirect = vec3<f32>(0.0);
  if (sheen > 0.0) {
    let sheen_albedo = ibl_sheen_brdf(ndotv, sheen_rough);
    let sheen_max = max(sheen_color.r, max(sheen_color.g, sheen_color.b));
    let sheen_energy_comp = clamp(1.0 - sheen * sheen_max * sheen_albedo, 0.0, 1.0);
    ambient = ambient * sheen_energy_comp;
    let sheen_irr = select(base_hemi_irr, env_irr_out + select(vec3<f32>(0.0), hemi * sky_i * (1.0 - probe_blend), ${skyIrrOnlyExpr}), has_env);
    sheen_indirect = sheen_irr * sheen_color * sheen * sheen_albedo * ao;
  }
  var emissive_out = emissive;
  if (clearcoat > 0.0) {
    let cc_dfg_e = env_approximate_dfg(max(cc_rough, 0.045), ndotv);
    let f_cc_e = 0.04 * cc_dfg_e.x + cc_dfg_e.y;
    emissive_out = emissive_out * (1.0 - clearcoat * f_cc_e);
  }
${litCombine}
  if (transmission > 0.0) {
    let trans_eff = clamp(transmission * u_mat.transmission0.z, 0.0, 1.0);
    if (trans_eff > 0.0) {
      let bg_dim = max(vec2<f32>(textureDimensions(t_scene_backdrop, 0)), vec2<f32>(1.0, 1.0));
      let screen_uv = clamp(in.pos.xy / bg_dim, vec2<f32>(0.0, 0.0), vec2<f32>(1.0, 1.0));
      let trans_unflipped_n = select(-n, n, eff_front);
      let view_dot = dot(trans_unflipped_n, v);
      let dielec_f0_s = clamp(ior_r * ior_r, 0.0, 1.0);
      let ray = standardRefraction(
        trans_unflipped_n, v, view_dot, ior, dielec_f0_s, roughness, trans_eff, metallic,
      );
      let obj_w = s_objects[in.obj_meta.w].world;
      let obj_to_world = mat3x3<f32>(obj_w[0].xyz, obj_w[1].xyz, obj_w[2].xyz);
      let world_thickness = standardTransmissionThickness(
        obj_to_world, ray.direction, max(u_mat.transmission0.x, 0.0), max(u_mat.transmission0.w, 0.0),
      );
      let backdrop_mips = textureNumLevels(t_scene_backdrop);
      let backdrop_max_lod = max(f32(backdrop_mips) - 1.0, 0.0);
      let transmitted_backdrop = sampleStandardTransmissionBackdrop(
        t_scene_backdrop, s_env_cube, screen_uv, in.world_pos, u_view.view_proj,
        ray, world_thickness, roughness, backdrop_max_lod,
      );
      let beer = standardBeerAttenuation(
        clamp(u_mat.transmission1.rgb, vec3<f32>(0.0), vec3<f32>(1.0)),
        max(u_mat.transmission0.y, 0.0),
        world_thickness,
      );
      let trans_energy = select(
        ray.energy,
        trans_eff * (1.0 - metallic),
        dielec_f0_s <= 1e-6 && ray.lengthSquared > 1e-6,
      );
      let transmitted = max(transmitted_backdrop, vec3<f32>(0.0)) * trans_energy * base * beer;
      lit_raw = lit_raw + transmitted;
      let bg_alpha = textureSampleLevel(t_scene_backdrop, s_env_cube, screen_uv, 0.0).a;
      let trans_factor = (base.r + base.g + base.b) / 3.0;
      let backdrop_a = 1.0 - (1.0 - bg_alpha) * trans_factor;
      alpha = clamp(alpha * mix(1.0, backdrop_a, trans_eff), 0.0, 1.0);
    }
  }`;
}

export function buildStandardPbrIblSnippets(
  standardPbrOnly: boolean,
  hasIndirectHook: boolean,
  envTexIdent: string,
  skyColorIntExpr: string,
) {
  const trackEnvIrr = !standardPbrOnly || hasIndirectHook;
  return {
    baseDiffExpr: standardPbrOnly ? 'base' : 'base * (1.0 - transmission)',
    envIrrDecl: trackEnvIrr ? '\n  var env_irr_out = base_hemi_irr;' : '',
    envIrrAssign: trackEnvIrr ? '\n    env_irr_out = env_irr;' : '',
    envCcDecl: standardPbrOnly ? '' : '\n  var env_cc = vec3<f32>(0.0);',
    envCcSample: standardPbrOnly
      ? ''
      : `    if (want_cc_ibl) {\n      let cc_r_c = clamp(cc_r, 0.0, 1.0);\n      let cc_mip = clamp(cc_r_c * (1.7 - 0.7 * cc_r_c) * spec_max_mip, 0.0, spec_max_mip);\n      let _cct = 2.0 * cross(_eqi, cc_r_dir);\n      let cc_r_rot = cc_r_dir + _er.w * _cct + cross(_eqi, _cct);\n      env_cc = textureSampleLevel(${envTexIdent}, s_env_cube, cc_r_rot, cc_mip).rgb * ibl_scale;\n    }`,
    solidCcAssign: standardPbrOnly ? '' : `    env_cc = ${skyColorIntExpr}.rgb * solid_scale;`,
  };
}
