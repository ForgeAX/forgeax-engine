import { getPhysicalMaterialWgsl } from '../physical-material-registry.js';
import {
  coreTextureBinding,
  StandardMaterialTextureSlot as Slot,
  standardBoundTextureMask,
  WGSL_SLOT_TEXTURE_IDENT,
} from './standard-material-slots.js';
import { CORE_WGSL_ASSETS } from './wgsl-slices/core.js';

// Material-owned programs select the basis before registration. A mixed pass
// or custom hook with no declared mode still consumes the material flag.
export function standardNormalBasis(
  flatShading: boolean | undefined,
  flags: 'mat_flags' | 'raw_mat_flags' = 'mat_flags',
  defaultOpaque = false,
  preserveBackfaceNormal = false,
): string {
  const front = preserveBackfaceNormal
    ? '  let eff_front = true;'
    : defaultOpaque
      ? '  let eff_front = is_front;'
      : `  let eff_front = is_front != ((${flags} & 4096u) != 0u);`;
  if (flatShading === false) {
    return `${front}\n${CORE_WGSL_ASSETS['core/forward-smooth-normal']}`;
  }
  const face = CORE_WGSL_ASSETS['core/forward-face-normal'];
  // Derivatives already face the rasterizer. Tangent-space perturbation and
  // transmission still need eff_front for their own side conventions.
  if (flatShading === true) return `${front}\n${face}\n  let geom_n = flat_n;`;
  const shared = CORE_WGSL_ASSETS['core/forward-surface-normal']
    .replace('__FX_FACE_NORMAL__', face)
    .replace('__FX_NORMAL_FLAGS__', flags);
  return `${front}\n${shared}`;
}

export function standardNormalSpread(
  flatShading: boolean | undefined,
  smooth: string,
  specularAa = true,
): string {
  if (!specularAa) return '0.0';
  if (flatShading === undefined) return `select(${smooth}, 0.0, use_flat)`;
  return flatShading ? '0.0' : smooth;
}

export interface StandardPbrSkipSamplesSpec {
  readonly albedo?: boolean | undefined;
  readonly normal?: boolean | undefined;
  readonly mr?: boolean | undefined;
  readonly occlusion?: boolean | undefined;
  readonly emissive?: boolean | undefined;
  readonly uvDeriv?: boolean | undefined;
}

export function standardPbrTextureBindings(mask: number | undefined, uniform: boolean): string {
  const group = uniform ? 0 : 1;
  const slots = standardBoundTextureMask(mask);
  const lines: string[] = [];
  for (let slot: number = Slot.baseColor; slot <= Slot.occlusion; slot++) {
    if (slots & (1 << slot)) {
      const binding = coreTextureBinding(slot, uniform);
      lines.push(
        `@group(${group}) @binding(${binding}) var ${WGSL_SLOT_TEXTURE_IDENT[slot]}: texture_2d<f32>;`,
      );
    }
    if (slot === Slot.baseColor) lines.push(`@group(${group}) @binding(2) var s_albedo: sampler;`);
  }
  return lines.join('\n');
}

// The shared five-slot layout can alias alpha with AO and height with
// tangent normals. A shared layout cannot prove those reads are invariant.
export function supportsDefaultOpaqueReads(mask: number | undefined): boolean {
  return (
    mask !== undefined &&
    (mask & (1 << Slot.alpha)) === 0 &&
    !(mask & (1 << Slot.normal) && mask & (1 << Slot.bump))
  );
}

function standardTextureReads(
  skipStd: StandardPbrSkipSamplesSpec | undefined,
  textureMask: number | undefined,
  standardPbrOnly: boolean,
  uniform: boolean,
  surfaceInputs: boolean,
  additionalMap: boolean,
) {
  // An unspecified mask is the general program used by shared pass overrides
  // and custom Surface hooks. Zero is a real material with no textures.
  const generic = textureMask === undefined;
  const uses = (slot: number, skip: boolean | undefined) =>
    generic ? !skip : (textureMask & (1 << slot)) !== 0;
  const albedo = uses(Slot.baseColor, skipStd?.albedo);
  const normal = uses(Slot.normal, skipStd?.normal);
  const bump = uses(Slot.bump, skipStd?.normal);
  const mr = uses(Slot.metallicRoughness, skipStd?.mr);
  const occ = uses(Slot.occlusion, skipStd?.occlusion);
  const alpha = uses(Slot.alpha, skipStd?.occlusion);
  const emissive = uses(Slot.emissive, skipStd?.emissive);
  const sample = additionalMap || albedo || normal || mr || occ || alpha || emissive;
  const gradient = normal || bump;
  // SurfaceInput always carries the UV footprint, even with only custom maps.
  const deriv =
    surfaceInputs || gradient || (!uniform && (!standardPbrOnly || (generic && !skipStd?.uvDeriv)));
  // Custom Surface hooks consume mat_uv independently of the built-in reads.
  const uv = generic || sample || bump || deriv;
  return { albedo, normal, bump, mr, occ, alpha, emissive, generic, sample, gradient, deriv, uv };
}

type StandardTextureReads = ReturnType<typeof standardTextureReads>;

function standardSampleCoordinates(
  textures: StandardTextureReads,
  uniform: boolean,
  defaultOpaque: boolean,
) {
  const { generic, bump, sample, gradient, deriv, uv } = textures;
  const setup = [
    uv ? `  let mat_uv = ${uniform ? 'fb_transform_uv' : 'transform_mat_uv'}(in.uv);` : '',
    deriv ? '  let duv_dx = dpdx(mat_uv);\n  let duv_dy = dpdy(mat_uv);' : '',
  ];
  const reads: string[] = defaultOpaque
    ? []
    : [
        uniform
          ? '  let mat_flags = u32(u_draw.pbr_params.w + 0.5);'
          : '  let mat_flags = u32(u_mat.pbr_params.w + 0.5);',
      ];
  if (sample || bump) {
    if (defaultOpaque) {
      reads.push('  let sample_uv = mat_uv;');
      if (gradient) reads.push('  let sample_duv_dx = duv_dx;', '  let sample_duv_dy = duv_dy;');
    } else {
      reads.push(
        '  let flip_y = (mat_flags & 16u) != 0u;',
        '  let sample_uv = select(mat_uv, vec2<f32>(mat_uv.x, 1.0 - mat_uv.y), flip_y);',
      );
      if (gradient || (generic && deriv))
        reads.push(
          '  let sample_duv_dx = select(duv_dx, vec2<f32>(duv_dx.x, -duv_dx.y), flip_y);',
          '  let sample_duv_dy = select(duv_dy, vec2<f32>(duv_dy.x, -duv_dy.y), flip_y);',
        );
    }
  }
  if (sample || (uniform && deriv))
    reads.push(
      `  let surface_mip_bias = ${uniform ? 'u_scene.shadow_pcss_params.w' : 'bitcast<f32>(u_view.view_flags.z)'};`,
    );
  return { setup, reads };
}

function appendStandardTextureSamples(
  reads: string[],
  textures: StandardTextureReads,
  defaultOpaque: boolean,
  uniform: boolean,
): void {
  const { albedo, normal, mr, emissive, occ, alpha, bump } = textures;
  reads.push(
    albedo
      ? '  let tex = sample_material_tex_biased(t_albedo, s_albedo, sample_uv, surface_mip_bias);'
      : '  let tex = vec4<f32>(1.0);',
  );
  if (normal)
    reads.push(
      '  let n_sample_raw = sample_material_tex_biased(t_normal, s_albedo, sample_uv, surface_mip_bias).xyz;',
    );
  reads.push(
    mr
      ? '  let mr_tex = sample_material_tex_biased(t_metallic_roughness, s_albedo, sample_uv, surface_mip_bias);'
      : '  let mr_tex = vec4<f32>(1.0);',
  );
  reads.push(
    emissive
      ? '  let emissive_tex = sample_material_tex_biased(t_emissive, s_albedo, sample_uv, surface_mip_bias).rgb;'
      : '  let emissive_tex = vec3<f32>(1.0);',
  );
  if (occ || alpha)
    reads.push(
      '  let occ_tex_raw = sample_material_tex_biased(t_occlusion, s_albedo, sample_uv, surface_mip_bias);',
    );
  reads.push(
    !occ
      ? '  let occ_tex = 1.0;'
      : alpha
        ? '  let occ_tex = select(occ_tex_raw.r, 1.0, (mat_flags & 32768u) != 0u);'
        : '  let occ_tex = occ_tex_raw.r;',
  );
  if (alpha) {
    reads.push(
      '  let alpha_ch = (mat_flags >> 16u) & 3u;',
      '  let ind_alpha = select(select(occ_tex_raw.r, occ_tex_raw.g, alpha_ch == 1u), select(occ_tex_raw.b, occ_tex_raw.a, alpha_ch == 3u), alpha_ch >= 2u);',
      occ
        ? '  let eff_tex_a = select(tex.a, tex.a * ind_alpha, (mat_flags & 32768u) != 0u);'
        : '  let eff_tex_a = tex.a * ind_alpha;',
    );
  } else if (!defaultOpaque || uniform) reads.push('  let eff_tex_a = tex.a;');

  // Keep gradient samples before any discard. A tangent map never needs
  // height differences and a height map never needs an RGB normal decode.
  if (bump)
    reads.push(
      '  let _bump_h0 = textureSampleGrad(t_normal, s_albedo, sample_uv, sample_duv_dx, sample_duv_dy).r;',
      '  let _bump_hx = textureSampleGrad(t_normal, s_albedo, sample_uv + sample_duv_dx, sample_duv_dx, sample_duv_dy).r;',
      '  let _bump_hy = textureSampleGrad(t_normal, s_albedo, sample_uv + sample_duv_dy, sample_duv_dx, sample_duv_dy).r;',
    );
}

function standardNormalApplication(normal: boolean, bump: boolean, uniform: boolean): string {
  const mat = uniform ? 'u_draw' : 'u_mat';
  const decode = `n = decode_tangent_normal(n_sample_raw, ${mat}.normal_extra.xy, geom_n, in.world_t, in.world_b, dpos_dx, dpos_dy, sample_duv_dx, sample_duv_dy, eff_front);`;
  const perturb = `n = perturbBumpNormal(in.world_pos, geom_n, ${mat}.physical2.w * vec2<f32>(_bump_hx - _bump_h0, _bump_hy - _bump_h0), select(-1.0, 1.0, eff_front));`;
  return normal && bump
    ? `  if ((mat_flags & 4u) != 0u) {
    ${decode}
  } else if ((mat_flags & 16384u) != 0u) {
    ${perturb}
  }`
    : normal
      ? `  ${decode}`
      : bump
        ? `  ${perturb}`
        : '';
}

export function buildStandardPbrSampleBlocks(
  skipStd: StandardPbrSkipSamplesSpec | undefined,
  standardPbrOnly: boolean,
  textureMask?: number,
  uniform = false,
  defaultOpaque = false,
  surfaceInputs = false,
  additionalMap = false,
) {
  const textures = standardTextureReads(
    skipStd,
    textureMask,
    standardPbrOnly,
    uniform,
    surfaceInputs,
    additionalMap,
  );
  const { setup, reads } = standardSampleCoordinates(textures, uniform, defaultOpaque);
  appendStandardTextureSamples(reads, textures, defaultOpaque, uniform);
  const { normal, bump, sample, uv, gradient } = textures;
  const stdNormalBlock = standardNormalApplication(normal, bump, uniform);
  return {
    uvSetup: setup.filter(Boolean).join('\n'),
    stdSampleBlock: reads.join('\n'),
    stdNormalBlock,
    skipNormal: !normal,
    samplesOcclusion: textures.occ,
    sample,
    uv,
    gradient,
  };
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
  let off_s_base = saturate(1.0 - r2);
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
    let aniso_keep = saturate(1.0 - anisotropy * (1.0 - roughness));
    let aniso_keep2 = aniso_keep * aniso_keep;
    let ibl_n_raw = mix(bent_n, n, aniso_keep2 * aniso_keep2);
    let ibl_n_len2 = dot(ibl_n_raw, ibl_n_raw);
    ibl_n = select(n, ibl_n_raw * inverseSqrt(ibl_n_len2), ibl_n_len2 > 1e-8);
  }
  let off_s_base = saturate(1.0 - r2);
  let off_lerp = select(
    off_s_base * (sqrt(off_s_base) + r2),
    saturate(1.0 - r2 * r2),
    has_env && anisotropy > 0.001,
  );
  let r_dir = normalize(mix(ibl_n, reflect(-v, ibl_n), off_lerp));
  let cc_r = max(cc_rough, 0.045);
  let cc_r2 = cc_r * cc_r;
  let cc_off_s = saturate(1.0 - cc_r2);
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
    if (fsFinishLightingWgsl !== undefined && fsFinishLightingWgsl.length > 0) {
      return `  var outgoing_lit = ambient + direct;\n${fsFinishLightingWgsl}\n  lit_raw = (outgoing_lit + emissive) * direct_exposure;`;
    }
    return '  lit_raw = (ambient + direct + emissive) * direct_exposure;';
  }
  const litCombine =
    fsFinishLightingWgsl !== undefined && fsFinishLightingWgsl.length > 0
      ? `  var outgoing_lit = ambient + direct;\n${fsFinishLightingWgsl}\n  lit_raw = (outgoing_lit + sheen_direct + sheen_indirect + emissive_out) * direct_exposure;`
      : '  lit_raw = (ambient + sheen_indirect + direct + emissive_out) * direct_exposure;';
  const body = `  if (want_cc_ibl) {
    let cc_dfg = env_approximate_dfg(cc_r, ndotv);
    let f_cc_v = 0.04 * cc_dfg.x + cc_dfg.y;
    if (_rp_cc.a > 0.0) {
      env_cc = mix(env_cc, _rp_cc.rgb * u_mat.normal_extra.z, _rp_cc.a);
    }
    if (ssr_hit.a > 0.0) {
      env_cc = mix(env_cc, ssr_hit.rgb, ssr_hit.a);
    }
    let planar_refl_cc = samplePlanarReflection(
      u_planar_reflection, t_planar_reflection, s_env_cube, in.world_pos, n, v, cc_r,
    );
    env_cc = planar_refl_cc.rgb + env_cc * (1.0 - planar_refl_cc.a);
    let cc_spec_ao = saturate(pow(max(ndotv + ao, 0.0), cc_r2) - 1.0 + ao)
      * standardHorizonSpecularOcclusion(cc_r_dir, geom_n);
    ambient = ambient * (1.0 - clearcoat * f_cc_v) + env_cc * (clearcoat * f_cc_v) * cc_spec_ao;
  }
  var sheen_indirect = vec3<f32>(0.0);
  if (sheen > 0.0) {
    let sheen_albedo = ibl_sheen_brdf(ndotv, sheen_rough);
    let sheen_max = max(sheen_color.r, max(sheen_color.g, sheen_color.b));
    let sheen_energy_comp = saturate(1.0 - sheen * sheen_max * sheen_albedo);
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
${litCombine}`;
  const transmissionBlock = getPhysicalMaterialWgsl().transmission
    ? `
  if (transmission > 0.0) {
    let trans_eff = saturate(transmission * u_mat.transmission0.z);
    if (trans_eff > 0.0) {
      let ray = standardRefraction(
        n, v, ior, f0_irid_d, dielectric_f90, roughness, trans_eff, metallic,
      );
      let obj_w = s_objects[in.obj_meta.w].world;
      let obj_to_world = mat3x3<f32>(obj_w[0].xyz, obj_w[1].xyz, obj_w[2].xyz);
      let trans_thick = max(u_mat.transmission0.x, 0.0);
      let world_thickness = standardTransmissionThickness(
        obj_to_world, ray.direction, trans_thick, 1.0,
      );
      let trans_disp = max(u_mat.transmission0.w, 0.0);
      var transmitted_backdrop = vec3<f32>(0.0);
      var bg_alpha = 0.0;
      if ((u_view.subsurface_profile_meta.w & 128u) != 0u) {
        let bg_dim = max(vec2<f32>(textureDimensions(t_scene_backdrop, 0)), vec2<f32>(1.0, 1.0));
        let screen_uv = saturate(in.pos.xy / bg_dim);
        let backdrop_mips = textureNumLevels(t_scene_backdrop);
        let backdrop_max_lod = max(f32(backdrop_mips) - 1.0, 0.0);
        transmitted_backdrop = sampleStandardTransmissionDispersive(
          t_scene_backdrop, s_env_cube, screen_uv, in.world_pos, u_view.view_proj,
          obj_to_world, n, v, ray, trans_thick, 1.0, world_thickness,
          saturate(u_mat.pbr_params.x * mr_tex.g), ior, trans_disp, backdrop_max_lod,
        );
        bg_alpha = textureSampleLevel(t_scene_backdrop, s_env_cube, screen_uv, 0.0).a;
      }
      let beer = standardBeerAttenuation(
        saturate(u_mat.transmission1.rgb),
        max(u_mat.transmission0.y, 0.0),
        world_thickness,
      );
      // t_scene_backdrop is already exposed by u_view.camera_pos_exposure.w; normalize to unexposed
      // linear and re-apply direct_exposure so 1x exposure parity holds for both normal and un-tonemapped draws.
      let bg_unexposed = max(transmitted_backdrop, vec3<f32>(0.0)) / max(u_view.camera_pos_exposure.w, 1e-4);
      let transmitted = bg_unexposed * ray.energy * base * beer * direct_exposure;
      lit_raw = lit_raw + transmitted;
      let trans_factor = (base.r + base.g + base.b) / 3.0;
      let backdrop_a = 1.0 - (1.0 - bg_alpha) * trans_factor;
      alpha = saturate(alpha * mix(1.0, backdrop_a, trans_eff));
    }
  }`
    : '';
  return `${body}${transmissionBlock}`;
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
      : `    if (want_cc_ibl) {\n      let cc_r_c = saturate(cc_r);\n      let cc_mip = clamp(cc_r_c * (1.7 - 0.7 * cc_r_c) * spec_max_mip, 0.0, spec_max_mip);\n      let _cct = 2.0 * cross(_eqi, cc_r_dir);\n      let cc_r_rot = cc_r_dir + _er.w * _cct + cross(_eqi, _cct);\n      env_cc = textureSampleLevel(${envTexIdent}, s_env_cube, cc_r_rot, cc_mip).rgb * ibl_scale * _env_tint;\n    }`,
    solidCcAssign: standardPbrOnly ? '' : `    env_cc = ${skyColorIntExpr}.rgb * solid_scale;`,
  };
}
