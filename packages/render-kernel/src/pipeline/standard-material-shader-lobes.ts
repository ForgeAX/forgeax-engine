// Wave E Stream E2: Single-Authority WGSL Lobes, Shading Models, UV/Sampling & Surface_v1 Composer.
import {
  BRDF_SUN_DISC_WGSL,
  buildSurfaceV1PreambleWgsl,
  CLIPPING_WGSL,
  EYE_SHADING_WGSL,
  HAIR_SHADING_WGSL,
  PHYSICAL_ANISOTROPY_WGSL,
  PHYSICAL_CLEARCOAT_WGSL,
  PHYSICAL_CLOTH_WGSL,
  PHYSICAL_IRIDESCENCE_WGSL,
  PHYSICAL_SHEEN_WGSL,
  PIPELINE_WGSL_ASSETS,
  PREINTEGRATED_SKIN_WGSL,
  STANDARD_ENV_BRDF_LUT_WGSL,
  STANDARD_GBUFFER_OUTPUT_WGSL,
  SUBSURFACE_SHADING_WGSL,
  type SurfaceV1PreambleSwitches,
  TANGENT_FRAME32_WGSL,
  TBN_FULL_WGSL,
  TEXTURE_COORDINATES_WGSL,
  THIN_TRANSLUCENT_WGSL,
} from '@forgeax/engine-shader';
import {
  type KernelShadingModel,
  type StandardMaterialProgramKey,
  StandardMaterialTextureSlot,
} from './standard-material-contract.js';
import {
  type ResolvedMaterialGroup1Plan,
  type StandardMaterialShaderBuildInput,
  WGSL_SLOT_TEXTURE_IDENT,
} from './standard-material-shader-layout.js';

export interface AnalyzedSurfaceV1Module {
  readonly cleanedWgsl: string;
  readonly preambleWgsl: string;
  readonly hasModule: boolean;
  readonly hasEvaluateSurface: boolean;
  readonly hasDeformVertex: boolean;
  readonly hasFinishSurface: boolean;
  readonly finishReturnsVec4: boolean;
  readonly switches: SurfaceV1PreambleSwitches;
}

export function analyzeSurfaceV1Module(
  rawWgsl: string | undefined,
  shadingModel: KernelShadingModel,
  explicitSwitches?: SurfaceV1PreambleSwitches,
): AnalyzedSurfaceV1Module {
  const switches: SurfaceV1PreambleSwitches = {
    eye: explicitSwitches?.eye ?? shadingModel === 'eye',
    hair: explicitSwitches?.hair ?? shadingModel === 'hair',
    thinTranslucent: explicitSwitches?.thinTranslucent ?? shadingModel === 'thin-translucent',
    subsurface:
      explicitSwitches?.subsurface ??
      (shadingModel === 'subsurface' ||
        shadingModel === 'preintegrated-skin' ||
        shadingModel === 'subsurface-profile'),
  };
  if (rawWgsl === undefined || rawWgsl.trim().length === 0) {
    return {
      cleanedWgsl: '',
      preambleWgsl: '',
      hasModule: false,
      hasEvaluateSurface: false,
      hasDeformVertex: false,
      hasFinishSurface: false,
      finishReturnsVec4: false,
      switches,
    };
  }
  const cleanedWgsl = rawWgsl
    .replace(/^\s*#define_import_path\s+[^\n]*\n?/gm, '')
    .replace(/^\s*#import\s+[^\n]*\n?/gm, '');
  const noComments = cleanedWgsl.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ');
  const hasEvaluateSurface = /\bfn\s+evaluate_surface\s*\(/.test(noComments);
  const hasDeformVertex = /\bfn\s+deform_vertex\s*\(/.test(noComments);
  const hasFinishSurface = /\bfn\s+finish_surface\s*\(/.test(noComments);
  const finishReturnsVec4 =
    hasFinishSurface &&
    /\bfn\s+finish_surface\s*\([\s\S]*?\)\s*->\s*vec4(?:<\s*f32\s*>|f\b)/.test(noComments);

  const extraInit: string[] = [];
  if (switches.eye) extraInit.push('vec4<f32>(0.0, 0.0, 1.0, 0.0)');
  if (switches.hair) extraInit.push('input.tangentWS.xyz');
  if (switches.thinTranslucent) extraInit.push('vec4<f32>(1.0)');
  if (switches.subsurface) extraInit.push('vec4<f32>(1.0)');
  const extraFieldsStr = extraInit.length > 0 ? `, ${extraInit.join(', ')}` : '';
  const defaultHelper = PIPELINE_WGSL_ASSETS['standard_material_shader_lobes/001'].replaceAll(
    '__FX_TPL_0__',
    String(extraFieldsStr),
  );
  const preambleWgsl = `${buildSurfaceV1PreambleWgsl(switches)}\n${defaultHelper}`;
  return {
    cleanedWgsl,
    preambleWgsl,
    hasModule: true,
    hasEvaluateSurface,
    hasDeformVertex,
    hasFinishSurface,
    finishReturnsVec4,
    switches,
  };
}

export function buildGroup1DeclarationsWgsl(plan: ResolvedMaterialGroup1Plan): string {
  const extraVec4Count = Math.max(0, Math.ceil((plan.totalUboFloats - 80) / 4));
  const extraField = extraVec4Count > 0 ? `\n  extra: array<vec4<f32>, ${extraVec4Count}>,` : '';
  const lines: string[] = [
    PIPELINE_WGSL_ASSETS['standard_material_shader_lobes/002'].replaceAll(
      '__FX_TPL_0__',
      String(extraField),
    ),
    '@group(1) @binding(0) var<uniform> u_mat: MaterialUniform;',
  ];
  if (plan.tierIndex === 0) {
    lines.push(
      '@group(1) @binding(1) var t_albedo: texture_2d<f32>;',
      '@group(1) @binding(2) var s_albedo: sampler;',
      '@group(1) @binding(3) var t_normal: texture_2d<f32>;',
      '@group(1) @binding(4) var t_metallic_roughness: texture_2d<f32>;',
      '@group(1) @binding(5) var t_emissive: texture_2d<f32>;',
      '@group(1) @binding(6) var t_occlusion: texture_2d<f32>;',
    );
    return lines.join('\n');
  }
  for (const slot of plan.activeSlots) {
    const binding = plan.textureBindingBySlot.get(slot);
    const ident = WGSL_SLOT_TEXTURE_IDENT[slot];
    if (binding !== undefined && ident !== undefined) {
      lines.push(
        PIPELINE_WGSL_ASSETS['standard_material_shader_lobes/003']
          .replaceAll('__FX_TPL_0__', String(binding))
          .replaceAll('__FX_TPL_1__', String(ident)),
      );
    }
  }
  const seenSamplers = new Set<number>();
  for (const slot of plan.activeSlots) {
    const smpBinding = plan.samplerBindingBySlot.get(slot);
    const smpIdent = plan.samplerIdentBySlot.get(slot);
    if (smpBinding !== undefined && smpIdent !== undefined && !seenSamplers.has(smpBinding)) {
      seenSamplers.add(smpBinding);
      lines.push(
        PIPELINE_WGSL_ASSETS['standard_material_shader_lobes/004']
          .replaceAll('__FX_TPL_0__', String(smpBinding))
          .replaceAll('__FX_TPL_1__', String(smpIdent)),
      );
    }
  }
  return lines.join('\n');
}

const CLEAN_STANDARD_ENV_BRDF_LUT_WGSL = STANDARD_ENV_BRDF_LUT_WGSL.replace(
  'fn environmentDfg(',
  'fn environmentDfgLut(',
);
const CLIPPING_SCENE_WGSL = CLIPPING_WGSL.replace(/applyViewClipping/g, 'applySceneClipping');

export function composeAuthoritativeChunkLibraryWgsl(
  key: StandardMaterialProgramKey,
  surface: AnalyzedSurfaceV1Module,
  passMode: 'forward' | 'fss' | 'gbuffer' | 'depth',
): string {
  const clipChunk = key.localClipPlaneCount > 0 ? CLIPPING_WGSL : CLIPPING_SCENE_WGSL;
  const chunks: string[] = [TEXTURE_COORDINATES_WGSL, clipChunk, TBN_FULL_WGSL];
  if (key.tangentFrame32) chunks.push(TANGENT_FRAME32_WGSL);
  if (passMode === 'gbuffer') {
    chunks.push(STANDARD_GBUFFER_OUTPUT_WGSL);
  } else if (passMode === 'forward') {
    chunks.push(CLEAN_STANDARD_ENV_BRDF_LUT_WGSL);
    appendShadingLobeChunks(chunks, key, false);
  } else if (passMode === 'fss') {
    chunks.push(BRDF_SUN_DISC_WGSL, CLEAN_STANDARD_ENV_BRDF_LUT_WGSL);
    appendShadingLobeChunks(chunks, key, true);
  }
  if (surface.hasModule) {
    chunks.push(surface.preambleWgsl, surface.cleanedWgsl);
  }
  return chunks.join('\n');
}

function appendShadingLobeChunks(
  chunks: string[],
  key: StandardMaterialProgramKey,
  includeIridescence: boolean,
): void {
  const layers = key.layerBits;
  if ((layers & 1) !== 0) chunks.push(PHYSICAL_CLEARCOAT_WGSL);
  if ((layers & 4) !== 0 || key.shadingModel === 'cloth') {
    chunks.push(PHYSICAL_CLOTH_WGSL);
  } else if ((layers & 2) !== 0) {
    chunks.push(PHYSICAL_SHEEN_WGSL);
  }
  if ((layers & 8) !== 0) chunks.push(PHYSICAL_ANISOTROPY_WGSL);
  if (includeIridescence && (layers & 16) !== 0) chunks.push(PHYSICAL_IRIDESCENCE_WGSL);
  const model = key.shadingModel;
  if (model === 'thin-translucent') chunks.push(THIN_TRANSLUCENT_WGSL);
  if (model === 'hair') chunks.push(HAIR_SHADING_WGSL);
  if (model === 'eye') chunks.push(EYE_SHADING_WGSL);
  if (model === 'preintegrated-skin') {
    chunks.push(PREINTEGRATED_SKIN_WGSL);
  } else if (model === 'subsurface') {
    chunks.push(SUBSURFACE_SHADING_WGSL);
  }
}

export function buildTier1UvAndSamplingHelpersWgsl(
  key: StandardMaterialProgramKey,
  plan: ResolvedMaterialGroup1Plan,
): string {
  if (plan.tierIndex === 0) {
    return PIPELINE_WGSL_ASSETS['standard_material_shader_lobes/005'];
  }
  const hasTriplanar = ((key.featureBits ?? 0) & 1) !== 0;
  const triplanarWgsl = hasTriplanar
    ? PIPELINE_WGSL_ASSETS['standard_material_shader_lobes/006']
    : '';
  return PIPELINE_WGSL_ASSETS['standard_material_shader_lobes/007'].replaceAll(
    '__FX_TPL_0__',
    String(triplanarWgsl),
  );
}

export function buildVertexDisplacementBlockWgsl(
  key: StandardMaterialProgramKey,
  plan: ResolvedMaterialGroup1Plan,
  surface: AnalyzedSurfaceV1Module,
): string {
  const lines: string[] = [];
  if (surface.hasDeformVertex) {
    lines.push(/* wgsl */ `
  let _sv_in = SurfaceVertexInput(
    local_pos,
    local_n,
    uv_arr[0], uv_arr[1], uv_arr[2], uv_arr[3],
    uv_arr[4], uv_arr[5], uv_arr[6], uv_arr[7],
    frame_time_vs,
  );
  let _sv_out = deform_vertex(_sv_in);
  local_pos = _sv_out.positionOS;
  local_n = _sv_out.normalOS;
  uv_arr[0] = _sv_out.uv0;
  uv_arr[1] = _sv_out.uv1;
  uv_arr[2] = _sv_out.uv2;
  uv_arr[3] = _sv_out.uv3;
  uv_arr[4] = _sv_out.uv4;
  uv_arr[5] = _sv_out.uv5;
  uv_arr[6] = _sv_out.uv6;
  uv_arr[7] = _sv_out.uv7;`);
  }
  const hasVertDisp =
    ((key.featureBits ?? 0) & 8) !== 0 &&
    plan.textureBindingBySlot.has(StandardMaterialTextureSlot.displacement);
  if (hasVertDisp) {
    const recIdx = plan.uvRecordIndexBySlot.get(StandardMaterialTextureSlot.displacement) ?? 0;
    const smpIdent =
      plan.samplerIdentBySlot.get(StandardMaterialTextureSlot.displacement) ?? 's_mat_0';
    lines.push(/* wgsl */ `
  let _disp_uv = eval_tier1_slot_uv(${recIdx}u, uv_arr, frame_time_vs, vec2<f32>(0.0), 99u);
  let _disp_h = clamp(textureSampleLevel(t_displacement, ${smpIdent}, _disp_uv, 0.0).r, 0.0, 1.0);
  let _disp_n_len2 = dot(local_n, local_n);
  let _disp_dir = select(vec3<f32>(0.0, 1.0, 0.0), local_n * inverseSqrt(_disp_n_len2), _disp_n_len2 > 1e-12);
  local_pos = local_pos + _disp_dir * (_disp_h * u_mat.extra[6].x + u_mat.extra[6].y);`);
  }
  return lines.join('\n');
}

function slotSampleExpr(
  plan: ResolvedMaterialGroup1Plan,
  key: StandardMaterialProgramKey,
  slot: StandardMaterialTextureSlot,
  fallbackWgsl: string,
): string {
  if (!plan.textureBindingBySlot.has(slot)) return fallbackWgsl;
  const texIdent = WGSL_SLOT_TEXTURE_IDENT[slot] ?? 't_albedo';
  if (plan.tierIndex === 0) {
    const uvExpr = slot === StandardMaterialTextureSlot.baseColor ? 'uv_base_flipped' : 'uv_base';
    return `sample_material_tex_biased(${texIdent}, s_albedo, ${uvExpr}, surface_mip_bias)`;
  }
  const smpIdent = plan.samplerIdentBySlot.get(slot) ?? 's_mat_0';
  const recIdx = plan.uvRecordIndexBySlot.get(slot) ?? 0;
  const isLut =
    slot === StandardMaterialTextureSlot.gradientMap ||
    slot === StandardMaterialTextureSlot.matcap ||
    slot === StandardMaterialTextureSlot.brdfLut ||
    slot === StandardMaterialTextureSlot.directDfgLut;
  if (((key.featureBits ?? 0) & 1) !== 0 && !isLut) {
    return `sample_triplanar_biased(${texIdent}, ${smpIdent}, tri_pos, tri_norm, max(u_mat.extra[8].w, 1e-4), u_mat.extra[9].x, surface_mip_bias)`;
  }
  return `sample_material_tex_biased(${texIdent}, ${smpIdent}, eval_tier1_slot_uv(${recIdx}u, uv_arr, frame_time_fs, parallax_delta, parallax_ch), surface_mip_bias)`;
}

function buildParallaxMappingBlockWgsl(
  plan: ResolvedMaterialGroup1Plan,
  hasParallax: boolean,
): string {
  if (!hasParallax) return '';
  const S = StandardMaterialTextureSlot;
  const parallaxSlot = plan.textureBindingBySlot.has(S.displacement) ? S.displacement : S.bump;
  const parallaxTex = WGSL_SLOT_TEXTURE_IDENT[parallaxSlot] ?? 't_displacement';
  const parallaxSmp = plan.samplerIdentBySlot.get(parallaxSlot) ?? 's_mat_0';
  const parallaxRec = plan.uvRecordIndexBySlot.get(parallaxSlot) ?? 0;
  return /* wgsl */ `
  parallax_ch = min(u32(max(u_mat.extra[10u + ${parallaxRec}u * 3u + 1u].x, 0.0) + 0.5), 7u);
  let _p_uv0 = eval_tier1_slot_uv(${parallaxRec}u, uv_arr, frame_time_fs, vec2<f32>(0.0), 99u);
  let _p_dx = dpdx(_p_uv0);
  let _p_dy = dpdy(_p_uv0);
  if (abs(in.world_t.w) > 1e-4 && abs(u_mat.extra[9].y) > 1e-6) {
    let _pt = normalize(in.world_t.xyz - geom_n * dot(in.world_t.xyz, geom_n));
    let _pb = cross(geom_n, _pt) * select(-1.0, 1.0, in.world_t.w >= 0.0);
    let _p_v = vec3<f32>(dot(v_dir_early, _pt), dot(v_dir_early, _pb), max(abs(dot(v_dir_early, geom_n)), 0.15));
    let _p_full = -(_p_v.xy / _p_v.z) * u_mat.extra[9].y;
    let _p_steps = 8u;
    let _p_step_d = 1.0 / f32(_p_steps);
    let _p_step_uv = _p_full * _p_step_d;
    var _p_cur_uv = _p_uv0 - (_p_v.xy / _p_v.z) * u_mat.extra[9].z;
    var _p_cur_layer = 0.0;
    var _p_cur_depth = 1.0 - textureSampleGrad(${parallaxTex}, ${parallaxSmp}, _p_cur_uv, _p_dx, _p_dy).r;
    var _p_prev_uv = _p_cur_uv;
    var _p_prev_diff = _p_cur_depth;
    for (var _pi: u32 = 0u; _pi < _p_steps; _pi = _pi + 1u) {
      if (_p_cur_layer >= _p_cur_depth) { break; }
      _p_prev_uv = _p_cur_uv;
      _p_prev_diff = _p_cur_depth - _p_cur_layer;
      _p_cur_uv = _p_cur_uv + _p_step_uv;
      _p_cur_layer = _p_cur_layer + _p_step_d;
      _p_cur_depth = 1.0 - textureSampleGrad(${parallaxTex}, ${parallaxSmp}, _p_cur_uv, _p_dx, _p_dy).r;
    }
    let _p_after = _p_cur_depth - _p_cur_layer;
    let _p_w = clamp(_p_after / select(_p_after - _p_prev_diff, 1e-5, abs(_p_after - _p_prev_diff) < 1e-5), 0.0, 1.0);
    parallax_delta = mix(_p_cur_uv, _p_prev_uv, _p_w) - _p_uv0;
  }`;
}

function buildFragmentUvSetupWgsl(
  key: StandardMaterialProgramKey,
  plan: ResolvedMaterialGroup1Plan,
): string {
  if (plan.tierIndex === 0) {
    return /* wgsl */ `
  let mat_flags = u32(u_mat.pbr_params.w + 0.5);
  let flip_y = (mat_flags & 16u) != 0u;
  let uv_base = eval_tier0_uv(uv_arr[0], false);
  let uv_base_flipped = eval_tier0_uv(uv_arr[0], flip_y);`;
  }
  const S = StandardMaterialTextureSlot;
  const fbits = key.featureBits ?? 0;
  const hasTriplanar = (fbits & 1) !== 0;
  const hasParallax =
    (fbits & 2) !== 0 &&
    (plan.textureBindingBySlot.has(S.displacement) || plan.textureBindingBySlot.has(S.bump));
  const triBlock = hasTriplanar
    ? `
  let tri_obj = u_mat.extra[9].w > 0.5;
  let tri_pos = select(in.world_pos, in.local_pos, tri_obj);
  let tri_norm = select(geom_n, normalize(select(in.local_pos, in.world_n, dot(in.world_n, in.world_n) > 1e-6)), tri_obj);`
    : '';
  return /* wgsl */ `
  let mat_flags = u32(u_mat.pbr_params.w + 0.5);
  var parallax_delta = vec2<f32>(0.0);
  var parallax_ch: u32 = 99u;${triBlock}${buildParallaxMappingBlockWgsl(plan, hasParallax)}`;
}

export function buildFragmentMaterialSamplingWgsl(
  input: StandardMaterialShaderBuildInput,
  key: StandardMaterialProgramKey,
  plan: ResolvedMaterialGroup1Plan,
  surface: AnalyzedSurfaceV1Module,
): string {
  const S = StandardMaterialTextureSlot;
  const uvSetup = buildFragmentUvSetupWgsl(key, plan);
  const albedoExpr = slotSampleExpr(plan, key, S.baseColor, 'vec4<f32>(1.0)');
  const normalExpr = slotSampleExpr(plan, key, S.normal, 'vec4<f32>(0.5, 0.5, 1.0, 1.0)');
  const mrExpr = slotSampleExpr(plan, key, S.metallicRoughness, 'vec4<f32>(1.0)');
  const emissiveExpr = slotSampleExpr(plan, key, S.emissive, 'vec4<f32>(1.0)');
  const reuseMrOcc =
    input.standardReusesOcclusionFromMR === true &&
    plan.textureBindingBySlot.has(S.metallicRoughness);
  const occExpr = plan.textureBindingBySlot.has(S.occlusion)
    ? `${slotSampleExpr(plan, key, S.occlusion, 'vec4<f32>(1.0)')}.r`
    : reuseMrOcc
      ? 'mr_tex.r'
      : '1.0';
  const metSplitExpr = plan.textureBindingBySlot.has(S.metallic)
    ? `${slotSampleExpr(plan, key, S.metallic, 'vec4<f32>(1.0)')}.b`
    : '1.0';
  const roughSplitExpr = plan.textureBindingBySlot.has(S.roughness)
    ? `${slotSampleExpr(plan, key, S.roughness, 'vec4<f32>(1.0)')}.g`
    : '1.0';
  const hasAlphaSlot = plan.textureBindingBySlot.has(S.alpha);
  const alphaRawExpr = hasAlphaSlot
    ? slotSampleExpr(plan, key, S.alpha, 'vec4<f32>(1.0)')
    : 'vec4<f32>(1.0)';
  const alphaSplitExpr = hasAlphaSlot
    ? 'select(select(_alpha_tex_raw.r, _alpha_tex_raw.g, _alpha_ch == 1u), select(_alpha_tex_raw.b, _alpha_tex_raw.a, _alpha_ch == 3u), _alpha_ch >= 2u)'
    : '1.0';
  const extSamples = buildExtendedSlotSamplesWgsl(key, plan);
  const normalPerturb = buildNormalAndBumpPerturbWgsl(key, plan);
  const surfaceEval =
    surface.hasEvaluateSurface || surface.hasFinishSurface
      ? buildSurfaceV1EvalCallWgsl(surface)
      : '';
  return /* wgsl */ `${uvSetup}
  let tex_albedo = ${albedoExpr};
  let n_sample_raw = ${normalExpr}.xyz;
  let mr_tex = ${mrExpr};
  let emissive_tex = ${emissiveExpr}.rgb;
  let occ_sample = ${occExpr};
  let split_metallic = ${metSplitExpr};
  let split_roughness = ${roughSplitExpr};${
    hasAlphaSlot
      ? `\n  let _alpha_tex_raw = ${alphaRawExpr};\n  let _alpha_ch = (mat_flags >> 16u) & 3u;`
      : ''
  }
  let split_alpha = ${alphaSplitExpr};
  let v_rgba = select(vec4<f32>(1.0), in.v_color_rgba, (mat_flags & 32u) != 0u);
  var base = tex_albedo.rgb * u_mat.albedo.rgb * in.tint.rgb * v_rgba.rgb;
  var alpha = clamp(tex_albedo.a * split_alpha * u_mat.albedo.a * in.tint.a * v_rgba.a, 0.0, 1.0);
  var alpha_cutoff = u_mat.pbr_params.z;
  var n = geom_n;
${normalPerturb}
  let geom_spread = select(geometricNormalSpread(geom_n), 0.0, use_flat);
  let shade_spread = select(0.0, shadingNormalSpread(n), !use_flat && (mat_flags & 16388u) != 0u);
  let normal_spread = max(geom_spread, shade_spread);
  var roughness = clamp(specularAntiAliasedRoughness(max(u_mat.pbr_params.x * mr_tex.g * split_roughness, 0.045), normal_spread), 0.045, 1.0);
  var metallic = clamp(u_mat.pbr_params.y * mr_tex.b * split_metallic, 0.0, 1.0);
  var ao = mix(1.0, occ_sample, clamp(u_mat.emissive_occ.w, 0.0, 1.0));
  var emissive = u_mat.emissive_occ.rgb * emissive_tex;
  var surface_reactive = 0.0;
${extSamples}${surfaceEval}`;
}

function buildNormalAndBumpPerturbWgsl(
  key: StandardMaterialProgramKey,
  plan: ResolvedMaterialGroup1Plan,
): string {
  const S = StandardMaterialTextureSlot;
  const isObjectNormal = ((key.featureBits ?? 0) & 4) !== 0;
  const hasBumpSlot = plan.textureBindingBySlot.has(S.bump);
  const bumpBlock = hasBumpSlot
    ? (() => {
        const smp = plan.samplerIdentBySlot.get(S.bump) ?? 's_mat_0';
        const rec = plan.uvRecordIndexBySlot.get(S.bump) ?? 0;
        return /* wgsl */ `
  if ((mat_flags & 4u) == 0u && (mat_flags & 16384u) != 0u) {
    let _buv = eval_tier1_slot_uv(${rec}u, uv_arr, frame_time_fs, parallax_delta, parallax_ch);
    let _bdux = dpdx(_buv);
    let _bduy = dpdy(_buv);
    let _bh0 = textureSampleGrad(t_bump, ${smp}, _buv, _bdux, _bduy).r;
    let _bhx = textureSampleGrad(t_bump, ${smp}, _buv + _bdux, _bdux, _bduy).r;
    let _bhy = textureSampleGrad(t_bump, ${smp}, _buv + _bduy, _bdux, _bduy).r;
    n = perturbBumpNormal(in.world_pos, n, u_mat.physical2.w * vec2<f32>(_bhx - _bh0, _bhy - _bh0), select(-1.0, 1.0, eff_front));
  }`;
      })()
    : '';
  if (isObjectNormal && plan.textureBindingBySlot.has(S.normal)) {
    return /* wgsl */ `
  if ((mat_flags & 4u) != 0u) {
    let _obj_n = n_sample_raw * 2.0 - vec3<f32>(1.0);
    let _wn = (obj_to_world * _obj_n);
    n = safeNormalizeNormal(select(-_wn, _wn, eff_front));
  }${bumpBlock}`;
  }
  return /* wgsl */ `
  let _n_duv_dx = dpdx(uv_arr[0]);
  let _n_duv_dy = dpdy(uv_arr[0]);
  if ((mat_flags & 4u) != 0u) {
    let _tn = scaleTangentSpaceNormal(decodeTangentSpaceNormalRg(n_sample_raw.xy), u_mat.normal_extra.xy);
    let _t_flipped = vec4<f32>(select(-in.world_t.xyz, in.world_t.xyz, eff_front), in.world_t.w);
    n = applyTBNOrDerivatives(geom_n, _t_flipped, dpos_dx, dpos_dy, _n_duv_dx, _n_duv_dy, _tn);
  }${bumpBlock}`;
}

function buildExtendedVolumeAndModelSamplesWgsl(
  key: StandardMaterialProgramKey,
  plan: ResolvedMaterialGroup1Plan,
): string {
  const S = StandardMaterialTextureSlot;
  const tier1 = plan.tierIndex === 1;
  const s = (slot: StandardMaterialTextureSlot, fb: string) => slotSampleExpr(plan, key, slot, fb);
  return /* wgsl */ `
  let trans_tex_r = ${s(S.transmission, 'vec4<f32>(1.0)')}.r;
  let thick_tex_g = ${s(S.thickness, 'vec4<f32>(1.0)')}.g;
  var transmission_factor = clamp(u_mat.physical1.w * trans_tex_r, 0.0, 1.0);
  let thickness_val = max(u_mat.transmission0.x * thick_tex_g, 0.0);
  let diff_trans_a = ${s(S.diffuseTransmission, 'vec4<f32>(1.0)')}.a;
  let diff_trans_col_tex = ${s(S.diffuseTransmissionColor, 'vec4<f32>(1.0)')}.rgb;
  let diff_trans_factor = clamp(${tier1 ? 'u_mat.extra[1].w' : 'u_mat.clip_control.w'} * diff_trans_a, 0.0, 1.0);
  let diff_trans_color = clamp(${tier1 ? 'u_mat.extra[1].rgb' : 'vec3<f32>(1.0)'} * diff_trans_col_tex, vec3<f32>(0.0), vec3<f32>(1.0));
  let scatter_mask_tex = ${s(S.scatterMask, 'vec4<f32>(1.0)')}.r;
  var sss_scatter_weight = clamp(u_mat.subsurface.a * scatter_mask_tex, 0.0, 1.0);
  var sss_color = clamp(${tier1 ? 'u_mat.extra[2].rgb' : 'u_mat.subsurface.rgb'}, vec3<f32>(0.0), vec3<f32>(1.0));
  var sss_opacity = clamp(${tier1 ? 'u_mat.extra[2].w' : 'u_mat.subsurface.a'} * scatter_mask_tex, 0.0, 1.0);
  var thin_tint = clamp(${tier1 ? 'u_mat.extra[3].rgb' : 'base'}, vec3<f32>(0.0), vec3<f32>(1.0));
  var thin_coverage = clamp(${tier1 ? 'u_mat.extra[3].w' : '1.0'}, 0.0, 1.0);
  let thin_coating = clamp(${tier1 ? 'u_mat.extra[7].w' : '0.0'}, 0.0, 1.0);
  var eye_iris = vec4<f32>(geom_n, ${tier1 ? 'clamp(u_mat.extra[4].z, 0.0, 1.0)' : '0.25'});
  let eye_caustic_depth = ${tier1 ? 'u_mat.extra[4].w' : '0.35'};
  var hair_tangent_ws = in.world_t.xyz;
  let hair_backlit = ${tier1 ? 'clamp(u_mat.extra[5].x, 0.0, 1.0)' : '1.0'};
  let cloth_weight = ${tier1 ? 'clamp(u_mat.extra[5].y, 0.0, 1.0)' : '1.0'};
  let phong_shininess = ${tier1 ? 'max(u_mat.extra[5].z, 1.0)' : '30.0'};
  let light_map_intensity = ${tier1 ? 'max(u_mat.extra[5].w, 0.0)' : '1.0'};
`;
}

function buildExtendedSlotSamplesWgsl(
  key: StandardMaterialProgramKey,
  plan: ResolvedMaterialGroup1Plan,
): string {
  const S = StandardMaterialTextureSlot;
  const tier1 = plan.tierIndex === 1;
  const s = (slot: StandardMaterialTextureSlot, fb: string) => slotSampleExpr(plan, key, slot, fb);
  const ccNormalBlock = plan.textureBindingBySlot.has(S.clearcoatNormal)
    ? `
  {
    let _cc_raw = ${s(S.clearcoatNormal, 'vec4<f32>(0.5, 0.5, 1.0, 1.0)')}.xy;
    let _cc_scale = ${tier1 ? 'u_mat.extra[6].zw' : 'vec2<f32>(1.0)'};
    let _cc_tn = scaleTangentSpaceNormal(decodeTangentSpaceNormalRg(_cc_raw), _cc_scale);
    clearcoat_n = applyTBNOrDerivatives(geom_n, in.world_t, dpos_dx, dpos_dy, dpdx(uv_arr[0]), dpdy(uv_arr[0]), _cc_tn);
  }`
    : '';
  return /* wgsl */ `
  let light_map_rgb = ${plan.textureBindingBySlot.has(S.lightMap) ? `${s(S.lightMap, 'vec4<f32>(0.0)')}.rgb` : 'vec3<f32>(0.0)'};
  var clearcoat_factor = clamp(u_mat.physical0.x * ${s(S.clearcoat, 'vec4<f32>(1.0)')}.r, 0.0, 1.0);
  var clearcoat_rough = clamp(specularAntiAliasedRoughness(max(u_mat.physical0.y * ${s(S.clearcoatRoughness, 'vec4<f32>(1.0)')}.g, 0.045), normal_spread), 0.045, 1.0);
  var clearcoat_n = geom_n;${ccNormalBlock}
  let sheen_tex = ${s(S.sheenColor, 'vec4<f32>(1.0)')}.rgb;
  let sheen_rough_tex = ${s(S.sheenRoughness, 'vec4<f32>(1.0)')}.a;
  var sheen_weight = clamp(u_mat.normal_extra.w, 0.0, 1.0);
  var sheen_tint = u_mat.physical1.rgb * sheen_tex;
  var sheen_rough = clamp(u_mat.physical0.z * sheen_rough_tex, 0.07, 1.0);
  let irid_tex = ${s(S.iridescence, 'vec4<f32>(1.0)')}.r;
  let irid_thick_t = ${s(S.iridescenceThickness, 'vec4<f32>(0.0, 1.0, 0.0, 1.0)')}.g;
  let irid_strength = clamp(${tier1 ? 'u_mat.extra[0].x' : 'u_mat.physical3.w'} * irid_tex, 0.0, 1.0);
  let irid_ior = max(${tier1 ? 'u_mat.extra[0].y' : '1.3'}, 1.0);
  let irid_thickness_nm = mix(${tier1 ? 'u_mat.extra[0].z' : '100.0'}, ${tier1 ? 'u_mat.extra[0].w' : '400.0'}, irid_thick_t);
  let aniso_sample = ${s(S.anisotropy, 'vec4<f32>(1.0, 0.5, 1.0, 1.0)')};
  let aniso_dir = ${plan.textureBindingBySlot.has(S.anisotropy) ? 'aniso_sample.rg * 2.0 - vec2<f32>(1.0)' : 'vec2<f32>(1.0, 0.0)'};
  let aniso_strength = clamp(u_mat.physical2.x * aniso_sample.b, -1.0, 1.0);
  let spec_tex_a = ${s(S.specular, 'vec4<f32>(1.0)')}.a;
  let spec_col_tex = ${s(S.specularColor, 'vec4<f32>(1.0)')}.rgb;
  var specular_intensity = max(u_mat.physical2.z * spec_tex_a, 0.0);
  var specular_color = max(u_mat.physical3.rgb * spec_col_tex, vec3<f32>(0.0));${buildExtendedVolumeAndModelSamplesWgsl(key, plan)}`;
}

function buildSurfaceV1EvalCallWgsl(surface: AnalyzedSurfaceV1Module): string {
  const sw = surface.switches;
  const surfInWgsl = /* wgsl */ `
  let _surf_in = SurfaceInput(
    in.local_pos,
    in.world_pos,
    geom_n,
    safe_in_n,
    in.world_t,
    v_dir_early,
    uv_arr[0], uv_arr[1], uv_arr[2], uv_arr[3],
    uv_arr[4], uv_arr[5], uv_arr[6], uv_arr[7],
    ${surface.hasEvaluateSurface ? 'in.v_color_rgba' : 'v_rgba'},
    eff_front,
    vec4<f32>(0.0),
    vec4<f32>(0.0),
    obj_to_world,
    frame_time_fs,
    surface_mip_bias,
  );`;
  if (!surface.hasEvaluateSurface) {
    return /* wgsl */ `${surfInWgsl}
  let _surf_data = default_surface_data(_surf_in);`;
  }
  return /* wgsl */ `${surfInWgsl}
  let _surf_data = evaluate_surface(_surf_in);
  base = _surf_data.baseColor;
  n = safeNormalizeNormal(_surf_data.normalWS);
  metallic = clamp(_surf_data.metallic, 0.0, 1.0);
  roughness = clamp(specularAntiAliasedRoughness(max(_surf_data.roughness, 0.045), shadingNormalSpread(n)), 0.045, 1.0);
  emissive = _surf_data.emissive;
  ao = clamp(_surf_data.occlusion, 0.0, 1.0);
  alpha = clamp(_surf_data.opacity, 0.0, 1.0);
  alpha_cutoff = _surf_data.alphaClipThreshold;
  surface_reactive = clamp(_surf_data.reactive, 0.0, 1.0);${
    sw.eye ? '\n  eye_iris = _surf_data.iris;' : ''
  }${sw.hair ? '\n  hair_tangent_ws = _surf_data.hairTangentWS;' : ''}${
    sw.thinTranslucent
      ? '\n  thin_tint = clamp(thin_tint * _surf_data.thinSheet.rgb, vec3<f32>(0.0), vec3<f32>(1.0));\n  thin_coverage = clamp(thin_coverage * _surf_data.thinSheet.a, 0.0, 1.0);'
      : ''
  }${
    sw.subsurface
      ? '\n  sss_color = clamp(sss_color * _surf_data.subsurface.rgb, vec3<f32>(0.0), vec3<f32>(1.0));\n  sss_opacity = clamp(sss_opacity * _surf_data.subsurface.a, 0.0, 1.0);\n  sss_scatter_weight = clamp(sss_scatter_weight * _surf_data.subsurface.a, 0.0, 1.0);'
      : ''
  }`;
}

export function buildClippingAndAlphaDiscardWgsl(
  key: StandardMaterialProgramKey,
  forShadow: boolean,
): string {
  const shadowLit = forShadow ? 'true' : 'false';
  return /* wgsl */ `
  let _view_planes = array<vec4<f32>, 6>(
    u_view.clip_plane,
    u_view.clip_plane1,
    u_view.clip_planes_ext[0],
    u_view.clip_planes_ext[1],
    u_view.clip_planes_ext[2],
    u_view.clip_planes_ext[3],
  );
  var _view_plane_cnt = 0.0;
  if (dot(u_view.clip_plane.xyz, u_view.clip_plane.xyz) > 1e-12) { _view_plane_cnt = 1.0; }
  if (dot(u_view.clip_plane1.xyz, u_view.clip_plane1.xyz) > 1e-12) { _view_plane_cnt = 2.0; }
  if (dot(u_view.clip_planes_ext[0].xyz, u_view.clip_planes_ext[0].xyz) > 1e-12) { _view_plane_cnt = 3.0; }
  if (dot(u_view.clip_planes_ext[1].xyz, u_view.clip_planes_ext[1].xyz) > 1e-12) { _view_plane_cnt = 4.0; }
  if (dot(u_view.clip_planes_ext[2].xyz, u_view.clip_planes_ext[2].xyz) > 1e-12) { _view_plane_cnt = 5.0; }
  if (dot(u_view.clip_planes_ext[3].xyz, u_view.clip_planes_ext[3].xyz) > 1e-12) { _view_plane_cnt = 6.0; }
  let _ah_temporal = select(0.0, 1.0, (u_view.view_flags.x & 512u) != 0u);
  let _ah_rot = fract(f32(u_view.view_flags.x >> 16u) * 0.618034);
  alphaHashTemporalSample = vec4<f32>(in.pos.xy, _ah_rot, _ah_temporal);
  let _ah_deriv = max(length(dpdx(in.local_pos)), length(dpdy(in.local_pos)));
  let _alpha_hash_t = alphaHashThreshold(in.local_pos, _ah_deriv);
  let _alpha_fw = fwidth(alpha);
  let _view_clip_ctrl = vec4<f32>(_view_plane_cnt, u_view.clip_meta.x, 1.0, u_view.clip_meta.z);
  ${key.localClipPlaneCount > 0 ? 'applyViewClipping' : 'applySceneClipping'}(in.world_pos, ${shadowLit}, _view_planes, _view_clip_ctrl);
  applyLocalClipping(in.world_pos, ${shadowLit}, u_mat.clip_planes, u_mat.clip_control);${
    forShadow
      ? ''
      : `
  if (!is_front && _view_plane_cnt > 0.5 && u_view.clip_meta.z > 0.5) {
    let _cap = viewClippingCap(in.world_pos, is_front, v_dir_early, _view_planes, _view_clip_ctrl);
    if (_cap.capped) {
      n = safeNormalizeNormal(_cap.normalWS);
    }
  }`
  }
  applyLodCoverage(in.pos.xy, bitcast<f32>(in.obj_meta.z));
  let _is_a2c = (mat_flags & 512u) != 0u && (u_view.view_flags.x & 128u) != 0u;
  if (${key.alphaMode === 'mask' ? 'true' : '(mat_flags & 2u) != 0u'}) {
    if (_is_a2c && !${shadowLit}) {
      alpha = smoothstep(alpha_cutoff, alpha_cutoff + max(_alpha_fw, 1e-4), alpha);
      if (alpha <= 0.0) { discard; }
    } else if (alpha <= alpha_cutoff) {
      discard;
    }
  }
  if (${key.alphaMode === 'hash' ? 'true' : '(mat_flags & 256u) != 0u'} && alpha < _alpha_hash_t) {
    discard;
  }`;
}

export function buildNonPbrEarlyReturnWgsl(
  key: StandardMaterialProgramKey,
  plan: ResolvedMaterialGroup1Plan,
): string {
  const m = key.shadingModel;
  if (m === 'unlit') {
    return /* wgsl */ `
  let _unlit_hdr = (base + emissive) * u_view.camera_pos_exposure.w;
  return finalize_forward_output(_unlit_hdr, alpha, in.world_pos, in.pos.xy, mat_flags, true);`;
  }
  if (m === 'depth') {
    const rgbaMode = plan.tierIndex === 1 ? 'u_mat.extra[8].z > 0.5' : 'false';
    return /* wgsl */ `
  let _d = clamp(in.pos.z, 0.0, 1.0);
  if (${rgbaMode}) {
    let _enc = fract(vec4<f32>(1.0, 255.0, 65025.0, 16581375.0) * _d);
    return _enc - _enc.yzww * vec4<f32>(1.0 / 255.0, 1.0 / 255.0, 1.0 / 255.0, 0.0);
  }
  return vec4<f32>(vec3<f32>(_d), alpha);`;
  }
  if (m === 'distance') {
    const refExpr = plan.tierIndex === 1 ? 'u_mat.extra[7].xyz' : 'u_view.camera_pos_exposure.xyz';
    const nearExpr = plan.tierIndex === 1 ? 'u_mat.extra[8].x' : '0.1';
    const farExpr = plan.tierIndex === 1 ? 'u_mat.extra[8].y' : '100.0';
    return /* wgsl */ `
  let _dist_t = clamp((length(in.world_pos - ${refExpr}) - ${nearExpr}) / max(${farExpr} - ${nearExpr}, 1e-5), 0.0, 1.0);
  return vec4<f32>(vec3<f32>(_dist_t), alpha);`;
  }
  if (m === 'matcap') {
    const hasMatcapTex = plan.textureBindingBySlot.has(StandardMaterialTextureSlot.matcap);
    const smp = plan.samplerIdentBySlot.get(StandardMaterialTextureSlot.matcap) ?? 's_mat_0';
    const sampleExpr = hasMatcapTex
      ? `textureSampleLevel(t_matcap, ${smp}, clamp(_mc_uv, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0).rgb`
      : 'vec3<f32>(clamp(0.5 + 0.5 * _vn.z, 0.0, 1.0))';
    return /* wgsl */ `
  let _vn = normalize((u_view.view_mat * vec4<f32>(n, 0.0)).xyz);
  let _mc_uv = vec2<f32>(_vn.x * 0.5 + 0.5, 0.5 - _vn.y * 0.5);
  let _mc_hdr = (base * ${sampleExpr} + emissive) * u_view.camera_pos_exposure.w;
  return finalize_forward_output(_mc_hdr, alpha, in.world_pos, in.pos.xy, mat_flags, true);`;
  }
  return '';
}

export function buildPerLightDirectEvaluationWgsl(
  key: StandardMaterialProgramKey,
  plan: ResolvedMaterialGroup1Plan,
): string {
  const m = key.shadingModel;
  if (m === 'shadow-catcher') {
    return /* wgsl */ `
        min_shadow_vis = min(min_shadow_vis, atten);`;
  }
  if (m === 'lambert') {
    return /* wgsl */ `
        let _nl = max(dot(n, l), 0.0);
        direct_diffuse = direct_diffuse + base * (1.0 / PI) * _nl * radiance;`;
  }
  if (m === 'phong') {
    return /* wgsl */ `
        let _nl = max(dot(n, l), 0.0);
        if (_nl > 0.0) {
          let _h = normalize(l + v);
          let _nh = max(dot(n, _h), 0.0);
          let _p_spec = ((phong_shininess + 8.0) / (8.0 * PI)) * pow(_nh, phong_shininess) * specular_color;
          direct_diffuse = direct_diffuse + base * (1.0 / PI) * _nl * radiance;
          direct_specular = direct_specular + _p_spec * _nl * radiance;
        }`;
  }
  if (m === 'toon') {
    const hasGrad = plan.textureBindingBySlot.has(StandardMaterialTextureSlot.gradientMap);
    const smp = plan.samplerIdentBySlot.get(StandardMaterialTextureSlot.gradientMap) ?? 's_mat_0';
    const rampExpr = hasGrad
      ? `textureSampleLevel(t_gradient_map, ${smp}, vec2<f32>(clamp(dot(n, l) * 0.5 + 0.5, 0.0, 1.0), 0.5), 0.0).rgb`
      : 'vec3<f32>(select(select(0.15, 0.55, dot(n, l) > 0.05), 1.0, dot(n, l) > 0.55))';
    return /* wgsl */ `
        let _toon_ramp = ${rampExpr};
        direct_diffuse = direct_diffuse + base * (1.0 / PI) * _toon_ramp * radiance;`;
  }
  if (m === 'hair') {
    return /* wgsl */ `
        let _hlobes = hairDirectLobes(v, l, radiance);
        direct_specular = direct_specular + _hlobes.radiance;`;
  }
  if (m === 'eye') {
    return /* wgsl */ `
        let _signed_nl = dot(n, l);
        let _cornea_nl = max(_signed_nl, 0.0);
        let _terms = halfVectorTerms(_signed_nl, dot(n, v), dot(v, l));
        let _alpha_r = roughness * roughness;
        let _spec_brdf = vec3<f32>(d_ggx(_terms.x, _alpha_r) * v_ggx_smith_correlated(ndotv, max(_cornea_nl, 1e-4), _alpha_r)) * kernel_f_schlick(_terms.y, f0, spec_f90) * ms_comp;
        let _elobes = eyeDirectLobes(l, _cornea_nl, base * (1.0 / PI), _spec_brdf, radiance, f0, _terms.y);
        direct_diffuse = direct_diffuse + _elobes.diffuse;
        direct_specular = direct_specular + _elobes.specular;`;
  }

  const layers = key.layerBits;
  const hasAniso = (layers & 8) !== 0;
  const hasCloth = (layers & 4) !== 0 || m === 'cloth';
  const hasSheen = !hasCloth && (layers & 2) !== 0;
  const hasClearcoat = (layers & 1) !== 0;
  const hasFoliage = (layers & 64) !== 0 || m === 'two-sided-foliage';
  const hasSubsurface = m === 'subsurface' || m === 'preintegrated-skin';

  return /* wgsl */ `
        let _signed_nl = dot(n, l);
        let _nl = max(_signed_nl, 0.0);
        let _signed_nls = dot(n, spec_l);
        let _nls = max(_signed_nls, 0.0);
        let _vl = dot(v, spec_l);
        let _sun_sin = select(0.0, clamp(sin(u_view.translated_world_origin.w), 0.0, 0.2), kind == 0u);
        let _disc = sunDiscSpecularTerms(_signed_nls, dot(n, v), _vl, _sun_sin, roughness * roughness);
        let _nh = _disc.x;
        let _vh = _disc.y;
        let _d_energy = spec_energy * _disc.z;
        var _dv = d_ggx(_nh, roughness * roughness) * _d_energy * v_ggx_smith_correlated(ndotv, max(_nls, 1e-4), roughness * roughness);${
          hasAniso
            ? `
        if (aniso_lobe.strength > 0.0) {
          _dv = anisotropicDVisibility(aniso_lobe, spec_l, _vl, ndotv, _nls, _nh) * _d_energy;
        }`
            : ''
        }
        var _raw_spec = _dv * kernel_f_schlick(_vh, f0, spec_f90) * ms_comp;
        let _kd = max(vec3<f32>(1.0) - kernel_f_schlick(_vh, f0_dielectric, spec_f90), vec3<f32>(0.0)) * (1.0 - metallic);
        var _raw_diff = _kd * base_diff * (1.0 / PI);${
          hasCloth
            ? `
        if (cloth_weight > 0.0 && _nl > 0.0) {
          let _sl = evaluateDirectSheen(_raw_diff, _raw_spec, SheenLayer(sheen_tint, sheen_rough, cloth_weight), ndotv, _nl, _nh, _vh);
          _raw_diff = _sl.diffuse;
          _raw_spec = _sl.specular;
        }`
            : hasSheen
              ? `
        if (sheen_weight > 0.0 && _nl > 0.0) {
          let _sl = evaluateDirectSheen(_raw_diff, _raw_spec, SheenLayer(sheen_tint * sheen_weight, sheen_rough), ndotv, _nl, _nh, _vh);
          _raw_diff = _sl.diffuse;
          _raw_spec = _sl.specular;
        }`
              : ''
        }
        var _diff_lobe = _raw_diff * _nl;
        var _spec_lobe = _raw_spec * _nls;${
          hasClearcoat
            ? `
        if (clearcoat_factor > 0.0) {
          let _cc_res = evaluateClearcoatDirect(ClearcoatLayer(clearcoat_factor, clearcoat_rough, clearcoat_rough * clearcoat_rough, clearcoat_n), v, spec_l, _d_energy);
          _diff_lobe = _diff_lobe * _cc_res.baseScale;
          _spec_lobe = _spec_lobe * _cc_res.baseScale + vec3<f32>(_cc_res.coatSpecular);
        }`
            : ''
        }${
          hasFoliage
            ? `
        if (diff_trans_factor > 0.0) {
          let _wrap = clamp((0.5 - _signed_nl) / 2.25, 0.0, 1.0);
          let _fol_t = _wrap * d_ggx(clamp(-dot(v, l), 0.0, 1.0), 0.36);
          _diff_lobe = _diff_lobe + (diff_trans_color * diff_trans_factor * (1.0 - metallic)) * _fol_t;
        }`
            : ''
        }${
          hasSubsurface
            ? `
        _diff_lobe = _diff_lobe + subsurfaceTransmission(_signed_nl, dot(v, l), 1.0);`
            : ''
        }
        direct_diffuse = direct_diffuse + _diff_lobe * radiance;
        direct_specular = direct_specular + _spec_lobe * radiance;`;
}

// The scene-temporal lanes are motion UV, log2(1 + view depth) and reactive
// (`unpackSceneTemporalV1`). This layout has no previous-frame transform, so motion is zero, as
// in the built-in G-buffer shaders on the same layout.
const GBUFFER_TEMPORAL_ASSIGN_WGSL = /* wgsl */ `
  let _temporal_view_pos = u_view.view_mat * vec4<f32>(in.world_pos, 1.0);
  out.temporal = vec4<f32>(0.0, 0.0, log2(1.0 + max(-_temporal_view_pos.z, 0.0)), surface_reactive);`;

export function buildGbufferPackOutputsWgsl(
  key: StandardMaterialProgramKey,
  plan: ResolvedMaterialGroup1Plan,
  compact: boolean,
  compactChannels: boolean,
  withTemporal: boolean,
): { readonly structWgsl: string; readonly packWgsl: string } {
  const hasDirectDfg = plan.textureBindingBySlot.has(StandardMaterialTextureSlot.directDfgLut);
  if (compact) {
    const chField = compactChannels ? '\n  @location(5) receiver_channels: u32,' : '';
    const tempField = withTemporal
      ? PIPELINE_WGSL_ASSETS['standard_material_shader_lobes/008'].replaceAll(
          '__FX_TPL_0__',
          String(compactChannels ? 6 : 5),
        )
      : '';
    return {
      structWgsl: PIPELINE_WGSL_ASSETS['standard_material_shader_lobes/009']
        .replaceAll('__FX_TPL_0__', String(chField))
        .replaceAll('__FX_TPL_1__', String(tempField)),
      packWgsl: buildCompactGbufferPackBodyWgsl(key, compactChannels, withTemporal),
    };
  }
  const tempField = withTemporal ? '\n  @location(6) temporal: vec4<f32>,' : '';
  return {
    structWgsl: PIPELINE_WGSL_ASSETS['standard_material_shader_lobes/010'].replaceAll(
      '__FX_TPL_0__',
      String(tempField),
    ),
    packWgsl: buildFullGbufferPackBodyWgsl(key, hasDirectDfg, withTemporal),
  };
}

function buildCompactGbufferPackBodyWgsl(
  key: StandardMaterialProgramKey,
  compactChannels: boolean,
  withTemporal: boolean,
): string {
  const chAssign = compactChannels ? '\n  out.receiver_channels = in.obj_meta.y;' : '';
  const tempAssign = withTemporal ? GBUFFER_TEMPORAL_ASSIGN_WGSL : '';
  const m = key.shadingModel;
  if (m === 'single-layer-water') {
    return /* wgsl */ `
  let _w = encodeCompactWaterGBuffer(n, alpha, 0.02, roughness, 3u);
  out.gbuffer_a = _w.x;
  out.gbuffer_b = _w.y;
  out.gbuffer_c = encodeCompactBaseColor(base, ao);
  out.gbuffer_d = 0u;${chAssign}${tempAssign}`;
  }
  let modelExpr = 'COMPACT_DEFAULT_LIT';
  let customDExpr = '0u';
  if (m === 'subsurface') {
    modelExpr = 'COMPACT_SUBSURFACE';
    customDExpr = 'encodeSubsurfaceMaterial(sss_color, sss_opacity)';
  } else if (m === 'preintegrated-skin') {
    modelExpr = 'COMPACT_PREINTEGRATED_SKIN';
    customDExpr = 'encodeSubsurfaceMaterial(sss_color, sss_opacity)';
  } else if (m === 'two-sided-foliage' || (key.layerBits & 64) !== 0) {
    modelExpr = 'select(COMPACT_DEFAULT_LIT, COMPACT_TWO_SIDED_FOLIAGE, diff_trans_factor > 0.0)';
    customDExpr =
      'encodeStandardDiffuseTransmission(vec4<f32>(diff_trans_color, diff_trans_factor), true)';
  } else {
    modelExpr = 'select(COMPACT_DEFAULT_LIT, COMPACT_SUBSURFACE_PROFILE, sss_scatter_weight > 0.1)';
    customDExpr = /* wgsl */ `select(
    0u,
    (u32(round(clamp(sss_scatter_weight, 0.0, 1.0) * 255.0)) << 24u) |
      max((u32(max(u_mat.uv_xform1.w, 0.0) + 0.5) >> 8u) & 255u, 1u),
    sss_scatter_weight > 0.1,
  )`;
  }
  return /* wgsl */ `
  let _obj_flags = select(0u, 1u, in.obj_meta.x != 0u) | select(0u, 2u, skip_fog);
  let _d_f0_s = dot(f0_dielectric, vec3<f32>(0.2126, 0.7152, 0.0722));
  let _c_model = ${modelExpr};
  let _c_out = encodeCompactStandardGBuffer(
    n, roughness, base, metallic, _d_f0_s, ao, emissive, alpha,
    vec4<u32>(in.obj_meta.y, 0u, 0u, 0u), ${customDExpr}, _obj_flags, _c_model,
    vec4<f32>(diff_trans_color, diff_trans_factor),
  );
  out.gbuffer_a = _c_out.a;
  out.gbuffer_b = _c_out.b;
  out.gbuffer_c = _c_out.c;
  out.gbuffer_d = _c_out.d;${chAssign}${tempAssign}`;
}

function buildFullGbufferPackBodyWgsl(
  key: StandardMaterialProgramKey,
  hasDirectDfg: boolean,
  withTemporal: boolean,
): string {
  const tempAssign = withTemporal ? GBUFFER_TEMPORAL_ASSIGN_WGSL : '';
  const m = key.shadingModel;
  if (m === 'single-layer-water') {
    return /* wgsl */ `
  out.normal_packed = encodeFullWaterGBufferNormal(n, roughness, alpha, 3u);
  out.specular_packed = encodeFullWaterGBufferSpecular(0.02, alpha);
  out.albedo_packed = encodeStandardReflectance(base, 0.0);
  out.context_packed = vec2<u32>(select(STANDARD_GBUFFER_NO_RECEIVE_BIT, 0u, in.obj_meta.x != 0u), 0u);
  out.receiver_packed = vec2<u32>(encodeStandardReceiverNormal(geom_n), in.obj_meta.y);${tempAssign}`;
  }
  const isColoredSss = m === 'subsurface' || m === 'preintegrated-skin';
  const extraBits =
    m === 'preintegrated-skin'
      ? 'STANDARD_GBUFFER_SUBSURFACE_BIT | STANDARD_GBUFFER_PREINTEGRATED_SKIN_BIT'
      : m === 'subsurface'
        ? 'STANDARD_GBUFFER_SUBSURFACE_BIT'
        : '0u';
  return /* wgsl */ `
  let _subsurf_mm = vec4<f32>(u_mat.subsurface.rgb * 12.0, select(sss_scatter_weight, 0.0, ${isColoredSss ? 'true' : 'false'}));
  let _g_out = encodeStandardGBuffer(
    n, geom_n, roughness, base, metallic, vec4<f32>(f0_dielectric, spec_f90), ao,
    emissive, alpha, 0u, in.obj_meta.x != 0u, in.obj_meta.y, _subsurf_mm,
    ${hasDirectDfg ? 'true' : 'false'}, vec4<f32>(diff_trans_color, diff_trans_factor),
  );
  let _skip_fog_bit = select(0u, 0x100000u, skip_fog);
  out.normal_packed = vec2<u32>(_g_out.normal_roughness.x, _g_out.normal_roughness.y | (${extraBits}));
  out.specular_packed = _g_out.dielectric_specular;
  out.albedo_packed = _g_out.albedo_metallic;
  let _fol_ctx_y = pack_rgba8_unorm_u32(vec4<f32>(sqrt(clamp(diff_trans_color, vec3<f32>(0.0), vec3<f32>(1.0))), 0.0));
  out.context_packed = vec2<u32>(
    _g_out.lighting_context.x | _skip_fog_bit,
    ${
      isColoredSss
        ? 'pack_rgba8_unorm_u32(vec4<f32>(sqrt(clamp(sss_color, vec3<f32>(0.0), vec3<f32>(1.0))), clamp(sss_opacity, 0.0, 1.0)))'
        : 'select(_g_out.lighting_context.y, _fol_ctx_y, diff_trans_factor > 0.0 && sss_scatter_weight <= 0.1)'
    },
  );
  out.receiver_packed = _g_out.receiver_geometry;${tempAssign}`;
}
