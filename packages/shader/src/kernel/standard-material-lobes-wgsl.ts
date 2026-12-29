// Wave E Stream E2: Single-Authority WGSL Lobes, Shading Models, UV/Sampling & Surface_v1 Composer.
import {
  BRDF_SUN_DISC_WGSL,
  buildSurfaceV1PreambleWgsl,
  CLIPPING_WGSL,
  getPhysicalMaterialWgsl,
  STANDARD_ENV_BRDF_LUT_WGSL,
  STANDARD_GBUFFER_OUTPUT_WGSL,
  type SurfaceV1PreambleSwitches,
  TANGENT_FRAME32_WGSL,
  TBN_FULL_WGSL,
  TEXTURE_COORDINATES_WGSL,
} from './shader-deps.js';
import { standardNormalSpread } from './standard-pbr-helpers.js';
import { CORE_WGSL_ASSETS } from './wgsl-slices/core.js';
import { STANDARD_MATERIAL_LOBES_WGSL_ASSETS } from './wgsl-slices/standard-material-lobes.js';
export type KernelShadingModel =
  | 'default-lit'
  | 'clear-coat'
  | 'unlit'
  | 'lambert'
  | 'phong'
  | 'toon'
  | 'matcap'
  | 'standard'
  | 'physical'
  | 'thin-translucent'
  | 'subsurface'
  | 'preintegrated-skin'
  | 'subsurface-profile'
  | 'two-sided-foliage'
  | 'cloth'
  | 'iridescence'
  | 'hair'
  | 'eye'
  | 'depth'
  | 'distance'
  | 'shadow-catcher';

export type StandardMaterialTier = 'tier0' | 'tier1';

export type StandardMaterialShaderPass =
  | 'forward'
  | 'forward-screen-shadow'
  | 'deferred-gbuffer-full'
  | 'deferred-gbuffer-compact'
  | 'depth-prepass'
  | 'shadow-caster'
  | 'velocity';

export interface StandardMaterialProgramKey {
  readonly specularAa?: boolean | undefined;
  readonly mobileBrdf?: boolean | undefined;
  readonly flatShading?: boolean | undefined;
  readonly twoSidedNormalFlip?: boolean | undefined;
  readonly pass?: string | undefined;
  readonly shadingModel: KernelShadingModel;
  readonly tier: StandardMaterialTier;
  readonly tierIndex?: 0 | 1 | undefined;
  readonly textureMask: number;
  readonly lobeFlags: number;
  readonly layerBits: number;
  readonly featureBits?: number | undefined;
  readonly alphaMode: 'opaque' | 'mask' | 'hash' | 'blend';
  readonly opaqueForwardOutput?: true;
  readonly skinned: boolean;
  readonly hasVertexColor: boolean;
  readonly tangentFrame32: boolean;
  readonly uvPairCount: 1 | 2 | 3 | 4;
  readonly maxUvChannel?: number | undefined;
  readonly uvChannelMask?: number | undefined;
  readonly localClipPlaneCount: 0 | 1 | 2 | 3 | 4 | 5 | 6;
}

import {
  SHARED_CLEARCOAT_MAP,
  StandardMaterialTextureSlot,
  WGSL_SLOT_TEXTURE_IDENT,
} from './standard-material-slots.js';

export { StandardMaterialTextureSlot, WGSL_SLOT_TEXTURE_IDENT };

export interface MaterialGroup1ShaderPlanLike {
  readonly tierIndex: 0 | 1;
  readonly activeSlots: readonly number[];
  readonly samplerBindingBySlot: ReadonlyMap<number, number>;
  readonly samplerIdentBySlot: ReadonlyMap<number, string>;
  readonly textureBindingBySlot: ReadonlyMap<number, number>;
  readonly uvRecordIndexBySlot: ReadonlyMap<number, number>;
  readonly uniqueSamplers: readonly unknown[];
  readonly totalUboFloats: number;
}

export interface StandardMaterialWgslOptionsLike {
  readonly pass?: StandardMaterialShaderPass | undefined;
  readonly standardReusesOcclusionFromMR?: boolean | undefined;
  readonly displacementMode?: 0 | 1 | undefined;
  readonly thinTranslucentStage?: 'filter' | 'radiance' | undefined;
  readonly msaaCentroid?: boolean | undefined;
  readonly triplanar?:
    | boolean
    | { readonly space?: 'world' | 'object'; readonly scale?: number; readonly sharpness?: number }
    | undefined;
  readonly parallax?: boolean | { readonly scale?: number; readonly bias?: number } | undefined;
  readonly normalMapSpace?: 'tangent' | 'object' | undefined;
  readonly shadowAlphaMode?: 'default' | 'texture' | 'opaque' | undefined;
  readonly hasLodTransition?: boolean | undefined;
  readonly surfaceModuleWgsl?: string | undefined;
  readonly surfaceSwitches?: SurfaceV1PreambleSwitches | undefined;
  readonly forwardExtras?: boolean | undefined;
  readonly pointShadow?: boolean | undefined;
  readonly ltcManualBilinear?: boolean | undefined;
  readonly unfoggedOpaque?: boolean | undefined;
  readonly compactChannels?: boolean | undefined;
  readonly withTemporal?: boolean | undefined;
}
type ResolvedMaterialGroup1Plan = MaterialGroup1ShaderPlanLike;
type StandardMaterialShaderBuildInput = StandardMaterialWgslOptionsLike;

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
  view: 'scene' | 'shadow' = 'scene',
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
    instancePayload: explicitSwitches?.instancePayload ?? true,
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
  const defaultHelper = STANDARD_MATERIAL_LOBES_WGSL_ASSETS[
    'material/standard/lobes/default-helper'
  ].replaceAll('__FX_TPL_0__', String(extraFieldsStr));
  const preambleWgsl = `${buildSurfaceV1PreambleWgsl(switches, view)}\n${defaultHelper}`;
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
    STANDARD_MATERIAL_LOBES_WGSL_ASSETS['material/standard/lobes/uniform'].replaceAll(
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
        STANDARD_MATERIAL_LOBES_WGSL_ASSETS['material/standard/lobes/ident']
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
        STANDARD_MATERIAL_LOBES_WGSL_ASSETS[
          'material/standard/lobes/smp-ident-build-group1-declarations'
        ]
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

function appendLayerLobeChunks(
  chunks: string[],
  key: StandardMaterialProgramKey,
  includeIridescence: boolean,
  phys: ReturnType<typeof getPhysicalMaterialWgsl>,
): void {
  const layers = key.layerBits;
  if ((layers & 1) !== 0 && phys.clearcoat) chunks.push(phys.clearcoat);
  if ((layers & 4) !== 0 || key.shadingModel === 'cloth') {
    if (phys.cloth) chunks.push(phys.cloth);
  } else if ((layers & 2) !== 0 && phys.sheen) {
    chunks.push(phys.sheen);
  }
  if ((layers & 8) !== 0 && phys.anisotropy) chunks.push(phys.anisotropy);
  if (includeIridescence && (layers & 16) !== 0 && phys.iridescence) {
    chunks.push(phys.iridescence);
  }
}

function appendShadingModelChunks(
  chunks: string[],
  model: KernelShadingModel,
  phys: ReturnType<typeof getPhysicalMaterialWgsl>,
): void {
  if (model === 'thin-translucent' && phys.thinTranslucent) chunks.push(phys.thinTranslucent);
  if (model === 'hair' && phys.hair) chunks.push(phys.hair);
  if (model === 'eye' && phys.eye) chunks.push(phys.eye);
  if (model === 'preintegrated-skin') {
    if (phys.preintegratedSkin) chunks.push(phys.preintegratedSkin);
  } else if (model === 'subsurface' && phys.subsurface) {
    chunks.push(phys.subsurface);
  }
}

function appendShadingLobeChunks(
  chunks: string[],
  key: StandardMaterialProgramKey,
  includeIridescence: boolean,
): void {
  const phys = getPhysicalMaterialWgsl();
  appendLayerLobeChunks(chunks, key, includeIridescence, phys);
  appendShadingModelChunks(chunks, key.shadingModel, phys);
}

export function buildTier1UvAndSamplingHelpersWgsl(
  key: StandardMaterialProgramKey,
  plan: ResolvedMaterialGroup1Plan,
): string {
  if (plan.tierIndex === 0) {
    return STANDARD_MATERIAL_LOBES_WGSL_ASSETS['material/standard/lobes/plan'];
  }
  const hasTriplanar = ((key.featureBits ?? 0) & 1) !== 0;
  const triplanarWgsl = hasTriplanar
    ? STANDARD_MATERIAL_LOBES_WGSL_ASSETS[
        'material/standard/lobes/triplanar-sample-triplanar-biased'
      ]
    : '';
  return STANDARD_MATERIAL_LOBES_WGSL_ASSETS[
    'material/standard/lobes/triplanar-eval-tier1-slot-uv'
  ].replaceAll('__FX_TPL_0__', String(triplanarWgsl));
}

export function buildVertexDisplacementBlockWgsl(
  key: StandardMaterialProgramKey,
  plan: ResolvedMaterialGroup1Plan,
  surface: AnalyzedSurfaceV1Module,
): string {
  const lines: string[] = [];
  if (surface.hasDeformVertex) {
    lines.push(
      STANDARD_MATERIAL_LOBES_WGSL_ASSETS[
        'material/standard/lobes/build-vertex-displacement-block'
      ],
    );
  }
  const hasVertDisp =
    ((key.featureBits ?? 0) & 8) !== 0 &&
    plan.textureBindingBySlot.has(StandardMaterialTextureSlot.displacement);
  if (hasVertDisp) {
    const recIdx = plan.uvRecordIndexBySlot.get(StandardMaterialTextureSlot.displacement) ?? 0;
    const smpIdent =
      plan.samplerIdentBySlot.get(StandardMaterialTextureSlot.displacement) ?? 's_mat_0';
    lines.push(
      STANDARD_MATERIAL_LOBES_WGSL_ASSETS[
        'material/standard/lobes/smp-ident-build-vertex-displacement-block'
      ]
        .replaceAll('__FX_TPL_0__', String(recIdx))
        .replaceAll('__FX_TPL_1__', String(smpIdent)),
    );
  }
  return lines.join('\n');
}

function isLutTextureSlot(slot: StandardMaterialTextureSlot): boolean {
  return (
    slot === StandardMaterialTextureSlot.gradientMap ||
    slot === StandardMaterialTextureSlot.matcap ||
    slot === StandardMaterialTextureSlot.brdfLut ||
    slot === StandardMaterialTextureSlot.directDfgLut
  );
}

function slotComputeSampleExpr(
  plan: ResolvedMaterialGroup1Plan,
  key: StandardMaterialProgramKey,
  slot: StandardMaterialTextureSlot,
  texIdent: string,
): string {
  if (plan.tierIndex === 0) {
    const isBase = slot === StandardMaterialTextureSlot.baseColor;
    const uvExpr = isBase ? 'uv_base_flipped' : 'uv_base';
    const dxExpr = isBase ? 'duv_base_flipped_dx' : 'duv_base_dx';
    const dyExpr = isBase ? 'duv_base_flipped_dy' : 'duv_base_dy';
    return `sample_material_tex_grad_biased(${texIdent}, s_albedo, ${uvExpr}, ${dxExpr}, ${dyExpr}, surface_mip_bias)`;
  }
  const smpIdent = plan.samplerIdentBySlot.get(slot) ?? 's_mat_0';
  const recIdx = plan.uvRecordIndexBySlot.get(slot) ?? 0;
  if (((key.featureBits ?? 0) & 1) !== 0 && !isLutTextureSlot(slot)) {
    return `sample_triplanar_grad_biased(${texIdent}, ${smpIdent}, tri_pos, tri_dpos_dx, tri_dpos_dy, tri_norm, u_mat.extra[8].w, u_mat.extra[9].x, surface_mip_bias)`;
  }
  return `sample_material_tex_grad_biased(${texIdent}, ${smpIdent}, eval_tier1_slot_uv(${recIdx}u, uv_arr, frame_time_fs, parallax_delta, parallax_ch), eval_tier1_slot_uv_grad(${recIdx}u, duv_arr_dx), eval_tier1_slot_uv_grad(${recIdx}u, duv_arr_dy), surface_mip_bias)`;
}

function slotSampleExpr(
  plan: ResolvedMaterialGroup1Plan,
  key: StandardMaterialProgramKey,
  slot: StandardMaterialTextureSlot,
  fallbackWgsl: string,
  computeMode = false,
): string {
  if (!plan.textureBindingBySlot.has(slot)) return fallbackWgsl;
  const texIdent = WGSL_SLOT_TEXTURE_IDENT[slot] ?? 't_albedo';
  if (computeMode) return slotComputeSampleExpr(plan, key, slot, texIdent);
  if (plan.tierIndex === 0) {
    const uvExpr = slot === StandardMaterialTextureSlot.baseColor ? 'uv_base_flipped' : 'uv_base';
    return `sample_material_tex_biased(${texIdent}, s_albedo, ${uvExpr}, surface_mip_bias)`;
  }
  const smpIdent = plan.samplerIdentBySlot.get(slot) ?? 's_mat_0';
  const recIdx = plan.uvRecordIndexBySlot.get(slot) ?? 0;
  if (((key.featureBits ?? 0) & 1) !== 0 && !isLutTextureSlot(slot)) {
    return `sample_triplanar_biased(${texIdent}, ${smpIdent}, tri_pos, tri_norm, u_mat.extra[8].w, u_mat.extra[9].x, surface_mip_bias)`;
  }
  return `sample_material_tex_biased(${texIdent}, ${smpIdent}, eval_tier1_slot_uv(${recIdx}u, uv_arr, frame_time_fs, parallax_delta, parallax_ch), surface_mip_bias)`;
}

function buildParallaxMappingBlockWgsl(
  plan: ResolvedMaterialGroup1Plan,
  hasParallax: boolean,
  computeMode = false,
): string {
  if (!hasParallax) return '';
  const S = StandardMaterialTextureSlot;
  const parallaxSlot = plan.textureBindingBySlot.has(S.displacement) ? S.displacement : S.bump;
  const parallaxTex = WGSL_SLOT_TEXTURE_IDENT[parallaxSlot] ?? 't_displacement';
  const parallaxSmp = plan.samplerIdentBySlot.get(parallaxSlot) ?? 's_mat_0';
  const parallaxRec = plan.uvRecordIndexBySlot.get(parallaxSlot) ?? 0;
  const base = STANDARD_MATERIAL_LOBES_WGSL_ASSETS['material/standard/lobes/base-parallax']
    .replaceAll('__FX_TPL_0__', String(parallaxRec))
    .replaceAll('__FX_TPL_1__', String(parallaxRec))
    .replaceAll('__FX_TPL_2__', String(parallaxTex))
    .replaceAll('__FX_TPL_3__', String(parallaxSmp))
    .replaceAll('__FX_TPL_4__', String(parallaxTex))
    .replaceAll('__FX_TPL_5__', String(parallaxSmp));
  if (!computeMode) return base;
  return base
    .replace('dpdx(_p_uv0)', `eval_tier1_slot_uv_grad(${parallaxRec}u, duv_arr_dx)`)
    .replace('dpdy(_p_uv0)', `eval_tier1_slot_uv_grad(${parallaxRec}u, duv_arr_dy)`);
}

function usesTriplanarNormal(
  key: StandardMaterialProgramKey,
  plan: ResolvedMaterialGroup1Plan,
  computeMode: boolean,
): boolean {
  const bits = key.featureBits ?? 0;
  return (
    !computeMode &&
    (bits & 1) !== 0 &&
    (bits & 4) === 0 &&
    plan.textureBindingBySlot.has(StandardMaterialTextureSlot.normal)
  );
}

function buildFragmentUvSetupWgsl(
  key: StandardMaterialProgramKey,
  plan: ResolvedMaterialGroup1Plan,
  computeMode = false,
): string {
  if (plan.tierIndex === 0) {
    const base =
      STANDARD_MATERIAL_LOBES_WGSL_ASSETS['material/standard/lobes/base-build-fragment-uv-setup'];
    if (!computeMode) return base;
    return `${base}
  let duv_base_dx = eval_tier0_uv_grad(duv_arr_dx[0], false);
  let duv_base_dy = eval_tier0_uv_grad(duv_arr_dy[0], false);
  let duv_base_flipped_dx = eval_tier0_uv_grad(duv_arr_dx[0], flip_y);
  let duv_base_flipped_dy = eval_tier0_uv_grad(duv_arr_dy[0], flip_y);`;
  }
  const S = StandardMaterialTextureSlot;
  const fbits = key.featureBits ?? 0;
  const hasTriplanar = (fbits & 1) !== 0;
  const hasParallax =
    (fbits & 2) !== 0 &&
    (plan.textureBindingBySlot.has(S.displacement) || plan.textureBindingBySlot.has(S.bump));
  const triGradWgsl =
    hasTriplanar && computeMode
      ? `
  let tri_dpos_dx = select(dpos_dx, dlocal_pos_dx, tri_obj);
  let tri_dpos_dy = select(dpos_dy, dlocal_pos_dy, tri_obj);`
      : '';
  const triBlock = hasTriplanar
    ? `${STANDARD_MATERIAL_LOBES_WGSL_ASSETS['material/standard/lobes/tri-block-world-pos']}${triGradWgsl}`
    : '';
  return STANDARD_MATERIAL_LOBES_WGSL_ASSETS['material/standard/lobes/tri-block-parallax']
    .replaceAll('__FX_TPL_0__', String(triBlock))
    .replaceAll(
      '__FX_TPL_1__',
      String(buildParallaxMappingBlockWgsl(plan, hasParallax, computeMode)),
    );
}

export function buildFragmentMaterialSamplingWgsl(
  input: StandardMaterialShaderBuildInput,
  key: StandardMaterialProgramKey,
  plan: ResolvedMaterialGroup1Plan,
  surface: AnalyzedSurfaceV1Module,
  computeMode = false,
): string {
  const S = StandardMaterialTextureSlot;
  const uvSetup = buildFragmentUvSetupWgsl(key, plan, computeMode);
  const s = (slot: StandardMaterialTextureSlot, fb: string) =>
    slotSampleExpr(plan, key, slot, fb, computeMode);
  const hasTriplanarNormal = usesTriplanarNormal(key, plan, computeMode);
  const albedoExpr = s(S.baseColor, 'vec4<f32>(1.0)');
  const normalExpr = hasTriplanarNormal
    ? 'vec4<f32>(0.5, 0.5, 1.0, 1.0)'
    : s(S.normal, 'vec4<f32>(0.5, 0.5, 1.0, 1.0)');
  const mrExpr = s(S.metallicRoughness, 'vec4<f32>(1.0)');
  const emissiveExpr = s(S.emissive, 'vec4<f32>(1.0)');
  const reuseMrOcc =
    input.standardReusesOcclusionFromMR === true &&
    plan.textureBindingBySlot.has(S.metallicRoughness);
  const occExpr = plan.textureBindingBySlot.has(S.occlusion)
    ? `${s(S.occlusion, 'vec4<f32>(1.0)')}.r`
    : reuseMrOcc
      ? 'mr_tex.r'
      : '1.0';
  const metSplitExpr = plan.textureBindingBySlot.has(S.metallic)
    ? `${s(S.metallic, 'vec4<f32>(1.0)')}.b`
    : '1.0';
  const roughSplitExpr = plan.textureBindingBySlot.has(S.roughness)
    ? `${s(S.roughness, 'vec4<f32>(1.0)')}.g`
    : '1.0';
  const hasAlphaSlot = plan.textureBindingBySlot.has(S.alpha);
  const alphaRawExpr = hasAlphaSlot ? s(S.alpha, 'vec4<f32>(1.0)') : 'vec4<f32>(1.0)';
  const alphaSplitExpr = hasAlphaSlot
    ? 'select(select(_alpha_tex_raw.r, _alpha_tex_raw.g, _alpha_ch == 1u), select(_alpha_tex_raw.b, _alpha_tex_raw.a, _alpha_ch == 3u), _alpha_ch >= 2u)'
    : '1.0';
  const extSamples = buildExtendedSlotSamplesWgsl(key, plan, computeMode);
  const normalPerturb = buildNormalAndBumpPerturbWgsl(key, plan, computeMode, hasTriplanarNormal);
  const surfaceEval =
    surface.hasEvaluateSurface || surface.hasFinishSurface
      ? buildSurfaceV1EvalCallWgsl(surface, computeMode)
      : '';
  // Compute shading shares this recipe across the visible material table.
  const spread = computeMode
    ? 'analytic_geom_spread'
    : normalPerturb === '' && surfaceEval === ''
      ? 'unitNormalSpread(geom_n)'
      : 'max(unitNormalSpread(geom_n), select(0.0, shadingNormalSpread(n), (mat_flags & 16388u) != 0u))';
  return STANDARD_MATERIAL_LOBES_WGSL_ASSETS['material/standard/lobes/built']
    .replaceAll('__FX_TPL_0__', String(uvSetup))
    .replaceAll('__FX_TPL_1__', String(albedoExpr))
    .replaceAll('__FX_TPL_2__', String(normalExpr))
    .replaceAll('__FX_TPL_3__', String(mrExpr))
    .replaceAll('__FX_TPL_4__', String(emissiveExpr))
    .replaceAll('__FX_TPL_5__', String(occExpr))
    .replaceAll('__FX_TPL_6__', String(metSplitExpr))
    .replaceAll('__FX_TPL_7__', String(roughSplitExpr))
    .replaceAll(
      '__FX_TPL_8__',
      String(
        hasAlphaSlot
          ? `\n  let _alpha_tex_raw = ${alphaRawExpr};\n  let _alpha_ch = (mat_flags >> 16u) & 3u;`
          : '',
      ),
    )
    .replaceAll('__FX_TPL_9__', String(alphaSplitExpr))
    .replaceAll('__FX_TPL_10__', String(normalPerturb))
    .replaceAll('__FX_TPL_11__', String(extSamples))
    .replaceAll('__FX_TPL_12__', String(surfaceEval))
    .replaceAll(
      '__FX_TPL_13__',
      standardNormalSpread(computeMode ? undefined : key.flatShading, spread, key.specularAa),
    );
}

function buildBumpPerturbSnippetWgsl(
  plan: ResolvedMaterialGroup1Plan,
  computeMode: boolean,
): string {
  if (!plan.textureBindingBySlot.has(StandardMaterialTextureSlot.bump)) return '';
  const smp = plan.samplerIdentBySlot.get(StandardMaterialTextureSlot.bump) ?? 's_mat_0';
  const rec = plan.uvRecordIndexBySlot.get(StandardMaterialTextureSlot.bump) ?? 0;
  const base = STANDARD_MATERIAL_LOBES_WGSL_ASSETS['material/standard/lobes/base-world-pos']
    .replaceAll('__FX_TPL_0__', String(rec))
    .replaceAll('__FX_TPL_1__', String(smp))
    .replaceAll('__FX_TPL_2__', String(smp))
    .replaceAll('__FX_TPL_3__', String(smp));
  if (!computeMode) return base;
  return base
    .replace('dpdx(_buv)', `eval_tier1_slot_uv_grad(${rec}u, duv_arr_dx)`)
    .replace('dpdy(_buv)', `eval_tier1_slot_uv_grad(${rec}u, duv_arr_dy)`)
    .replace('perturbBumpNormal(in.world_pos,', 'perturbBumpNormalAnalytic(dpos_dx, dpos_dy,');
}

function buildNormalAndBumpPerturbWgsl(
  key: StandardMaterialProgramKey,
  plan: ResolvedMaterialGroup1Plan,
  computeMode: boolean,
  hasTriplanarNormal: boolean,
): string {
  const isObjectNormal = ((key.featureBits ?? 0) & 4) !== 0;
  const bumpBlock = buildBumpPerturbSnippetWgsl(plan, computeMode);
  if (!plan.textureBindingBySlot.has(StandardMaterialTextureSlot.normal)) return bumpBlock;
  if (isObjectNormal) {
    return STANDARD_MATERIAL_LOBES_WGSL_ASSETS['material/standard/lobes/bump-block'].replaceAll(
      '__FX_TPL_0__',
      String(bumpBlock),
    );
  }
  if (hasTriplanarNormal) {
    const nSmp = plan.samplerIdentBySlot.get(StandardMaterialTextureSlot.normal) ?? 's_mat_0';
    return `\n  if ((mat_flags & 4u) != 0u) {\n    n = sample_triplanar_normal_biased(t_normal, ${nSmp}, tri_pos, tri_norm, geom_n, max(u_mat.extra[8].w, 1e-4), u_mat.extra[9].x, surface_mip_bias, u_mat.normal_extra.xy);\n  }${bumpBlock}`;
  }
  const base = STANDARD_MATERIAL_LOBES_WGSL_ASSETS[
    'material/standard/lobes/base-tangent'
  ].replaceAll('__FX_TPL_0__', String(bumpBlock));
  if (!computeMode) return base;
  return base
    .replace('dpdx(uv_arr[0])', 'duv_arr_dx[0]')
    .replace('dpdy(uv_arr[0])', 'duv_arr_dy[0]');
}

function buildExtendedVolumeAndModelSamplesWgsl(
  key: StandardMaterialProgramKey,
  plan: ResolvedMaterialGroup1Plan,
  computeMode = false,
): string {
  const S = StandardMaterialTextureSlot;
  const tier1 = plan.tierIndex === 1;
  const s = (slot: StandardMaterialTextureSlot, fb: string) =>
    slotSampleExpr(plan, key, slot, fb, computeMode);
  return STANDARD_MATERIAL_LOBES_WGSL_ASSETS['material/standard/lobes/subsurface-transmission']
    .replaceAll('__FX_TPL_0__', String(s(S.transmission, 'vec4<f32>(1.0)')))
    .replaceAll('__FX_TPL_1__', String(s(S.thickness, 'vec4<f32>(1.0)')))
    .replaceAll('__FX_TPL_2__', String(s(S.diffuseTransmission, 'vec4<f32>(1.0)')))
    .replaceAll('__FX_TPL_3__', String(s(S.diffuseTransmissionColor, 'vec4<f32>(1.0)')))
    .replaceAll('__FX_TPL_4__', String(tier1 ? 'u_mat.extra[1].w' : 'u_mat.clip_control.w'))
    .replaceAll('__FX_TPL_5__', String(tier1 ? 'u_mat.extra[1].rgb' : 'vec3<f32>(1.0)'))
    .replaceAll('__FX_TPL_6__', String(s(S.scatterMask, 'vec4<f32>(1.0)')))
    .replaceAll(
      '__FX_TPL_7__',
      String(tier1 ? 'u_mat.extra[2].rgb' : 'saturate(u_mat.subsurface.rgb)'),
    )
    .replaceAll('__FX_TPL_8__', String(tier1 ? 'u_mat.extra[2].w' : 'u_mat.subsurface.a'))
    .replaceAll('__FX_TPL_9__', String(tier1 ? 'u_mat.extra[3].rgb' : 'saturate(base)'))
    .replaceAll('__FX_TPL_10__', String(tier1 ? 'u_mat.extra[3].w' : '1.0'))
    .replaceAll('__FX_TPL_11__', String(tier1 ? 'u_mat.extra[7].w' : '0.0'))
    .replaceAll('__FX_TPL_12__', String(tier1 ? 'u_mat.extra[4].z' : '0.25'))
    .replaceAll('__FX_TPL_13__', String(tier1 ? 'u_mat.extra[4].w' : '0.35'))
    .replaceAll('__FX_TPL_14__', String(tier1 ? 'u_mat.extra[5].x' : '1.0'))
    .replaceAll('__FX_TPL_15__', String(tier1 ? 'u_mat.extra[5].y' : '1.0'))
    .replaceAll('__FX_TPL_16__', String(tier1 ? 'u_mat.extra[5].z' : '30.0'))
    .replaceAll('__FX_TPL_17__', String(tier1 ? 'u_mat.extra[5].w' : '1.0'));
}

function buildClearcoatNormalWgsl(
  key: StandardMaterialProgramKey,
  plan: ResolvedMaterialGroup1Plan,
  computeMode: boolean,
): string {
  const S = StandardMaterialTextureSlot;
  const tier1 = plan.tierIndex === 1;
  if (!plan.textureBindingBySlot.has(S.clearcoatNormal)) return '';
  const hasTriplanarClearcoatNormal = !computeMode && ((key.featureBits ?? 0) & 1) !== 0;
  let ccNormalBlock: string;
  if (hasTriplanarClearcoatNormal) {
    const ccSmp = plan.samplerIdentBySlot.get(S.clearcoatNormal) ?? 's_mat_0';
    const ccRec = plan.uvRecordIndexBySlot.get(S.clearcoatNormal) ?? 0;
    const ccScaleExpr = tier1 ? 'u_mat.extra[6].zw' : 'vec2<f32>(1.0)';
    const ccSlotUvScaleExpr = tier1
      ? `max(length(u_mat.extra[${10 + ccRec * 3}u].xy), 1e-4)`
      : '1.0';
    ccNormalBlock = `
  {
    let _cc_tri_scale = max(u_mat.extra[8].w, 1e-4) * ${ccSlotUvScaleExpr};
    clearcoat_n = sample_triplanar_normal_biased(t_clearcoat_normal, ${ccSmp}, tri_pos, tri_norm, geom_n, _cc_tri_scale, u_mat.extra[9].x, surface_mip_bias, ${ccScaleExpr});
  }`;
  } else {
    ccNormalBlock = STANDARD_MATERIAL_LOBES_WGSL_ASSETS[
      'material/standard/lobes/cc-normal-block-clearcoat'
    ]
      .replaceAll(
        '__FX_TPL_0__',
        String(
          slotSampleExpr(
            plan,
            key,
            S.clearcoatNormal,
            'vec4<f32>(0.5, 0.5, 1.0, 1.0)',
            computeMode,
          ),
        ),
      )
      .replaceAll('__FX_TPL_1__', String(tier1 ? 'u_mat.extra[6].zw' : 'vec2<f32>(1.0)'));
  }
  if (computeMode) {
    ccNormalBlock = ccNormalBlock.replace(
      'dpdx(uv_arr[0]), dpdy(uv_arr[0])',
      'duv_arr_dx[0], duv_arr_dy[0]',
    );
  }
  return ccNormalBlock;
}

function buildExtendedSlotSamplesWgsl(
  key: StandardMaterialProgramKey,
  plan: ResolvedMaterialGroup1Plan,
  computeMode = false,
): string {
  const S = StandardMaterialTextureSlot;
  const tier1 = plan.tierIndex === 1;
  const s = (slot: StandardMaterialTextureSlot, fb: string) =>
    slotSampleExpr(plan, key, slot, fb, computeMode);
  const ccNormalBlock = buildClearcoatNormalWgsl(key, plan, computeMode);
  const shareCoat = ((key.featureBits ?? 0) & SHARED_CLEARCOAT_MAP) !== 0;
  const coat = s(S.clearcoat, 'vec4<f32>(1.0)');
  return STANDARD_MATERIAL_LOBES_WGSL_ASSETS['material/standard/lobes/cc-normal-block-sheen']
    .replaceAll('__FX_COAT_LOOKUP__', shareCoat ? `let coat_rg = ${coat};` : '')
    .replaceAll(
      '__FX_TPL_0__',
      String(
        plan.textureBindingBySlot.has(S.lightMap)
          ? `${s(S.lightMap, 'vec4<f32>(0.0)')}.rgb`
          : 'vec3<f32>(0.0)',
      ),
    )
    .replaceAll('__FX_TPL_1__', shareCoat ? 'coat_rg' : coat)
    .replaceAll('__FX_TPL_2__', shareCoat ? 'coat_rg' : s(S.clearcoatRoughness, 'vec4<f32>(1.0)'))
    .replaceAll('__FX_TPL_3__', String(ccNormalBlock))
    .replaceAll('__FX_TPL_4__', String(s(S.sheenColor, 'vec4<f32>(1.0)')))
    .replaceAll('__FX_TPL_5__', String(s(S.sheenRoughness, 'vec4<f32>(1.0)')))
    .replaceAll('__FX_TPL_6__', String(s(S.iridescence, 'vec4<f32>(1.0)')))
    .replaceAll('__FX_TPL_7__', String(s(S.iridescenceThickness, 'vec4<f32>(0.0, 1.0, 0.0, 1.0)')))
    .replaceAll('__FX_TPL_8__', String(tier1 ? 'u_mat.extra[0].x' : 'u_mat.physical3.w'))
    .replaceAll(
      '__FX_TPL_9__',
      String(
        tier1
          ? 'u_mat.extra[0].y'
          : 'select(1.3, 1.0 + f32(u32(max(u_mat.transmission1.w, 0.0) + 0.5) & 255u) * (2.0 / 255.0), u_mat.transmission1.w > 0.5)',
      ),
    )
    .replaceAll(
      '__FX_TPL_10__',
      String(
        tier1
          ? 'u_mat.extra[0].z'
          : 'select(100.0, f32((u32(max(u_mat.transmission1.w, 0.0) + 0.5) >> 16u) & 255u) * 8.0, u_mat.transmission1.w > 0.5)',
      ),
    )
    .replaceAll(
      '__FX_TPL_11__',
      String(
        tier1
          ? 'u_mat.extra[0].w'
          : 'select(400.0, f32((u32(max(u_mat.transmission1.w, 0.0) + 0.5) >> 8u) & 255u) * 8.0, u_mat.transmission1.w > 0.5)',
      ),
    )
    .replaceAll('__FX_TPL_12__', String(s(S.anisotropy, 'vec4<f32>(1.0, 0.5, 1.0, 1.0)')))
    .replaceAll(
      '__FX_TPL_13__',
      String(
        plan.textureBindingBySlot.has(S.anisotropy)
          ? 'aniso_sample.rg * 2.0 - vec2<f32>(1.0)'
          : 'vec2<f32>(1.0, 0.0)',
      ),
    )
    .replaceAll('__FX_TPL_14__', String(s(S.specular, 'vec4<f32>(1.0)')))
    .replaceAll('__FX_TPL_15__', String(s(S.specularColor, 'vec4<f32>(1.0)')))
    .replaceAll(
      '__FX_TPL_16__',
      String(buildExtendedVolumeAndModelSamplesWgsl(key, plan, computeMode)),
    );
}

function buildSurfaceV1EvalCallWgsl(surface: AnalyzedSurfaceV1Module, computeMode = false): string {
  const sw = surface.switches;
  let surfInWgsl = STANDARD_MATERIAL_LOBES_WGSL_ASSETS['material/standard/lobes/surf-in']
    .replaceAll('__FX_TPL_0__', String(surface.hasEvaluateSurface ? 'in.v_color_rgba' : 'v_rgba'))
    .replaceAll(
      '__FX_TPL_1__',
      computeMode ? 'vec3<u32>(0u, 0u, 0u)' : '_fx_instance_meta(in.obj_meta.w)',
    );
  if (computeMode) {
    const fp0 =
      'vec4<f32>(max(length(duv_arr_dx[0]), length(duv_arr_dy[0])), max(length(duv_arr_dx[1]), length(duv_arr_dy[1])), max(length(duv_arr_dx[2]), length(duv_arr_dy[2])), max(length(duv_arr_dx[3]), length(duv_arr_dy[3])))';
    const fp1 =
      'vec4<f32>(max(length(duv_arr_dx[4]), length(duv_arr_dy[4])), max(length(duv_arr_dx[5]), length(duv_arr_dy[5])), max(length(duv_arr_dx[6]), length(duv_arr_dy[6])), max(length(duv_arr_dx[7]), length(duv_arr_dy[7])))';
    surfInWgsl = surfInWgsl.replace(
      '    vec4<f32>(0.0),\n    vec4<f32>(0.0),',
      `    ${fp0},\n    ${fp1},`,
    );
  }
  if (!surface.hasEvaluateSurface) {
    return /* wgsl */ `${surfInWgsl}
  let _surf_data = default_surface_data(_surf_in);`;
  }
  const baseEval = STANDARD_MATERIAL_LOBES_WGSL_ASSETS['material/standard/lobes/base-eval']
    .replaceAll('__FX_TPL_0__', String(surfInWgsl))
    .replaceAll('__FX_TPL_1__', String(sw.eye ? '\n  eye_iris = _surf_data.iris;' : ''))
    .replaceAll(
      '__FX_TPL_2__',
      String(sw.hair ? '\n  hair_tangent_ws = _surf_data.hairTangentWS;' : ''),
    )
    .replaceAll(
      '__FX_TPL_3__',
      String(
        sw.thinTranslucent
          ? '\n  thin_tint = saturate(thin_tint * _surf_data.thinSheet.rgb);\n  thin_coverage = saturate(thin_coverage * _surf_data.thinSheet.a);'
          : '',
      ),
    )
    .replaceAll(
      '__FX_TPL_4__',
      String(
        sw.subsurface
          ? '\n  sss_color = saturate(sss_color * _surf_data.subsurface.rgb);\n  sss_opacity = saturate(sss_opacity * _surf_data.subsurface.a);\n  sss_scatter_weight = saturate(sss_scatter_weight * _surf_data.subsurface.a);'
          : '',
      ),
    );
  return computeMode ? baseEval.replace('shadingNormalSpread(n)', 'normal_spread') : baseEval;
}

export function buildClippingAndAlphaDiscardWgsl(
  key: StandardMaterialProgramKey,
  forShadow: boolean,
): string {
  const shadowLit = forShadow ? 'true' : 'false';
  return STANDARD_MATERIAL_LOBES_WGSL_ASSETS['material/standard/lobes/shadow-lit-alpha-clip']
    .replaceAll(
      '__FX_TPL_0__',
      String(key.localClipPlaneCount > 0 ? 'applyViewClipping' : 'applySceneClipping'),
    )
    .replaceAll('__FX_TPL_1__', String(shadowLit))
    .replaceAll(
      '__FX_LOCAL_CLIP__',
      key.localClipPlaneCount > 0
        ? `applyLocalClipping(in.world_pos, ${shadowLit}, u_mat.clip_planes, u_mat.clip_control);`
        : '',
    )
    .replaceAll(
      '__FX_TPL_3__',
      String(
        forShadow
          ? ''
          : STANDARD_MATERIAL_LOBES_WGSL_ASSETS['material/standard/lobes/shadow-lit-world-pos'],
      ),
    )
    .replaceAll(
      '__FX_TPL_4__',
      String(
        key.alphaMode === 'opaque'
          ? 'false'
          : key.alphaMode === 'mask'
            ? 'true'
            : '(mat_flags & 2u) != 0u',
      ),
    )
    .replaceAll('__FX_TPL_5__', String(shadowLit))
    .replaceAll(
      '__FX_TPL_6__',
      String(
        key.alphaMode === 'opaque' || key.alphaMode === 'mask'
          ? 'false'
          : key.alphaMode === 'hash'
            ? 'true'
            : '(mat_flags & 256u) != 0u',
      ),
    );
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
    return STANDARD_MATERIAL_LOBES_WGSL_ASSETS['material/standard/lobes/rgba-mode'].replaceAll(
      '__FX_TPL_0__',
      String(rgbaMode),
    );
  }
  if (m === 'distance') {
    const hasRefExpr = plan.tierIndex === 1 ? 'u_mat.extra[7].w > 0.5' : 'false';
    const refExpr = plan.tierIndex === 1 ? 'u_mat.extra[7].xyz' : 'u_view.camera_pos_exposure.xyz';
    const nearExpr = plan.tierIndex === 1 ? 'u_mat.extra[8].x' : '0.1';
    const farExpr = plan.tierIndex === 1 ? 'u_mat.extra[8].y' : '100.0';
    return STANDARD_MATERIAL_LOBES_WGSL_ASSETS['material/standard/lobes/far-expr']
      .replaceAll('__FX_TPL_0__', String(refExpr))
      .replaceAll('__FX_TPL_1__', String(nearExpr))
      .replaceAll('__FX_TPL_2__', String(farExpr))
      .replaceAll('__FX_TPL_3__', String(hasRefExpr));
  }
  if (m === 'matcap') {
    const hasMatcapTex = plan.textureBindingBySlot.has(StandardMaterialTextureSlot.matcap);
    const smp = plan.samplerIdentBySlot.get(StandardMaterialTextureSlot.matcap) ?? 's_mat_0';
    const recIdx = plan.uvRecordIndexBySlot.get(StandardMaterialTextureSlot.matcap);
    const uvExpr =
      hasMatcapTex && plan.tierIndex === 1 && recIdx !== undefined
        ? `select(_mc_uv, vec2<f32>(_mc_uv.x, 1.0 - _mc_uv.y), u_mat.extra[${10 + recIdx * 3 + 1}u].y > 0.5)`
        : '_mc_uv';
    const sampleExpr = hasMatcapTex
      ? `textureSampleLevel(t_matcap, ${smp}, saturate(${uvExpr}), 0.0).rgb`
      : 'vec3<f32>(mix(0.2, 0.8, _mc_uv.y))';
    return STANDARD_MATERIAL_LOBES_WGSL_ASSETS['material/standard/lobes/sample-expr'].replaceAll(
      '__FX_TPL_0__',
      String(sampleExpr),
    );
  }
  return '';
}

function resolveActiveDirectLobes(
  key: StandardMaterialProgramKey,
  phys: ReturnType<typeof getPhysicalMaterialWgsl>,
) {
  const m = key.shadingModel;
  const layers = key.layerBits;
  const wantsCloth = (layers & 4) !== 0 || m === 'cloth';
  return {
    hasAniso: (layers & 8) !== 0 && Boolean(phys.anisotropy),
    hasCloth: wantsCloth && Boolean(phys.cloth),
    hasSheen: !wantsCloth && (layers & 2) !== 0 && Boolean(phys.sheen),
    hasClearcoat: (layers & 1) !== 0 && Boolean(phys.clearcoat),
    hasFoliage: (layers & 64) !== 0 || m === 'two-sided-foliage',
    hasSubsurface:
      (m === 'subsurface' && Boolean(phys.subsurface)) ||
      (m === 'preintegrated-skin' && Boolean(phys.preintegratedSkin)),
  };
}

function resolveDirectShadingModelWgsl(
  m: KernelShadingModel,
  plan: ResolvedMaterialGroup1Plan,
  phys: ReturnType<typeof getPhysicalMaterialWgsl>,
): string | undefined {
  if (m === 'shadow-catcher') return '';
  if (m === 'lambert') {
    return /* wgsl */ `
        let _nl = max(dot(n, l), 0.0);
        direct_diffuse = direct_diffuse + base * (1.0 / PI) * _nl * radiance;`;
  }
  if (m === 'phong') {
    return STANDARD_MATERIAL_LOBES_WGSL_ASSETS[
      'material/standard/lobes/build-per-light-direct-evaluation'
    ];
  }
  if (m === 'toon') {
    const hasGrad = plan.textureBindingBySlot.has(StandardMaterialTextureSlot.gradientMap);
    const smp = plan.samplerIdentBySlot.get(StandardMaterialTextureSlot.gradientMap) ?? 's_mat_0';
    const rampExpr = hasGrad
      ? `vec3<f32>(textureSampleLevel(t_gradient_map, ${smp}, vec2<f32>(saturate(dot(n, l) * 0.5 + 0.5), 0.5), 0.0).r)`
      : 'vec3<f32>(select(select(0.15, 0.55, dot(n, l) > 0.05), 1.0, dot(n, l) > 0.55))';
    return /* wgsl */ `
        let _toon_ramp = ${rampExpr};
        direct_diffuse = direct_diffuse + base * (1.0 / PI) * _toon_ramp * radiance;`;
  }
  if (m === 'hair') {
    return phys.hair
      ? /* wgsl */ `
        let _hlobes = hairDirectLobes(v, l, radiance);
        direct_specular = direct_specular + _hlobes.radiance;`
      : '';
  }
  if (m === 'eye') {
    return phys.eye ? STANDARD_MATERIAL_LOBES_WGSL_ASSETS['material/standard/lobes/hlobes'] : '';
  }
  return undefined;
}

export function buildPerLightDirectEvaluationWgsl(
  key: StandardMaterialProgramKey,
  plan: ResolvedMaterialGroup1Plan,
): string {
  const m = key.shadingModel;
  const phys = getPhysicalMaterialWgsl();
  const specialModel = resolveDirectShadingModelWgsl(m, plan, phys);
  if (specialModel !== undefined) return specialModel;

  const { hasAniso, hasCloth, hasSheen, hasClearcoat, hasFoliage, hasSubsurface } =
    resolveActiveDirectLobes(key, phys);
  const hasIridescence = (key.layerBits & 16) !== 0 && Boolean(phys.iridescence);
  const iridDirectWgsl = hasIridescence
    ? `
        let _f_d_vh = kernel_f_schlick(_vh, f0_dielectric, spec_f90);
        let _f_m_vh = kernel_f_schlick(_vh, base, 1.0);
        let _f_d_direct = evaluateIridescenceDirectFresnel(f0_dielectric, _f_d_vh, irid_strength, irid_ior, irid_thickness_nm, _vh);
        let _f_m_direct = evaluateIridescenceDirectFresnel(base, _f_m_vh, irid_strength, irid_ior, irid_thickness_nm, _vh);
        var _raw_spec = _dv * mix(_f_d_direct, _f_m_direct, metallic) * ms_comp;
        let _kd = max(vec3<f32>(1.0) - _f_d_direct, vec3<f32>(0.0)) * (1.0 - metallic);`
    : `
        var _raw_spec = _dv * kernel_f_schlick(_vh, f0, spec_f90) * ms_comp;
        let _kd = max(vec3<f32>(1.0) - kernel_f_schlick(_vh, f0_dielectric, spec_f90), vec3<f32>(0.0)) * (1.0 - metallic);`;

  return STANDARD_MATERIAL_LOBES_WGSL_ASSETS[
    'material/standard/lobes/has-subsurface-build-per-light-direct-evaluation'
  ]
    .replaceAll(
      '__FX_TPL_0__',
      String(
        hasAniso
          ? STANDARD_MATERIAL_LOBES_WGSL_ASSETS['material/standard/lobes/has-subsurface-anisotropy']
          : '',
      ),
    )
    .replaceAll('__FX_IRID_DIRECT__', iridDirectWgsl)
    .replaceAll(
      '__FX_TPL_1__',
      String(
        hasCloth
          ? STANDARD_MATERIAL_LOBES_WGSL_ASSETS['material/standard/lobes/has-subsurface-sheen']
          : hasSheen
            ? STANDARD_MATERIAL_LOBES_WGSL_ASSETS['material/standard/lobes/sheen']
            : '',
      ),
    )
    .replaceAll(
      '__FX_TPL_2__',
      String(
        hasClearcoat
          ? STANDARD_MATERIAL_LOBES_WGSL_ASSETS['material/standard/lobes/clearcoat']
          : '',
      ),
    )
    .replaceAll(
      '__FX_TPL_3__',
      String(
        hasFoliage
          ? m === 'two-sided-foliage'
            ? STANDARD_MATERIAL_LOBES_WGSL_ASSETS[
                'material/standard/lobes/foliage-diffuse-transmission'
              ]
            : /* wgsl */ `
        if (diff_trans_factor > 0.0) {
          let _fol_t = max(-_signed_nl, 0.0) * (1.0 / PI);
          _diff_lobe = _diff_lobe + (diff_trans_color * diff_trans_factor * (1.0 - metallic)) * _fol_t;
        }`
          : '',
      ),
    )
    .replaceAll(
      '__FX_TPL_4__',
      String(
        hasSubsurface
          ? `
        _diff_lobe = _diff_lobe + subsurfaceTransmission(_signed_nl, dot(v, l), 1.0);`
          : '',
      ),
    );
}

// The scene-temporal lanes are motion UV, log2(1 + view depth) and reactive
// (`unpackSceneTemporalV1`). This layout has no previous-frame transform, so motion is zero, as
// in the built-in G-buffer shaders on the same layout.
const GBUFFER_TEMPORAL_ASSIGN_WGSL =
  STANDARD_MATERIAL_LOBES_WGSL_ASSETS['material/standard/lobes/gbuffer-temporal-assign'];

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
      ? CORE_WGSL_ASSETS['core/passes/temp-field'].replaceAll(
          '__FX_TPL_0__',
          String(compactChannels ? 6 : 5),
        )
      : '';
    return {
      structWgsl: CORE_WGSL_ASSETS['core/passes/out-struct-deferred-g-buffer-out']
        .replaceAll('__FX_TPL_0__', String(chField))
        .replaceAll('__FX_TPL_1__', String(tempField)),
      packWgsl: buildCompactGbufferPackBodyWgsl(key, compactChannels, withTemporal),
    };
  }
  const tempField = withTemporal ? '\n  @location(6) temporal: vec4<f32>,' : '';
  return {
    structWgsl: STANDARD_MATERIAL_LOBES_WGSL_ASSETS[
      'material/standard/lobes/pack-rgba8-unorm-u32'
    ].replaceAll('__FX_TPL_0__', String(tempField)),
    packWgsl: buildFullGbufferPackBodyWgsl(key, hasDirectDfg, withTemporal),
  };
}

export interface CompactGbufferTargetSink {
  readonly assignA: (expr: string) => string;
  readonly assignB: (expr: string) => string;
  readonly assignC: (expr: string) => string;
  readonly assignD: (expr: string) => string;
}

export function buildSharedCompactGbufferAssignWgsl(
  key: StandardMaterialProgramKey,
  sink: CompactGbufferTargetSink,
): string {
  const m = key.shadingModel;
  let modelExpr = 'COMPACT_DEFAULT_LIT';
  let customDExpr = '0u';
  if (m === 'subsurface') {
    modelExpr = 'COMPACT_SUBSURFACE';
    customDExpr = 'encodeSubsurfaceMaterial(sss_color, sss_opacity)';
  } else if (m === 'preintegrated-skin') {
    modelExpr = 'COMPACT_PREINTEGRATED_SKIN';
    customDExpr = 'encodeSubsurfaceMaterial(sss_color, sss_opacity)';
  } else if (m === 'two-sided-foliage') {
    modelExpr =
      'select(COMPACT_DEFAULT_LIT, COMPACT_TWO_SIDED_FOLIAGE | COMPACT_TWO_SIDED_FOLIAGE_UE5_BIT, diff_trans_factor > 0.0)';
    customDExpr =
      'encodeStandardDiffuseTransmission(vec4<f32>(diff_trans_color, diff_trans_factor), true)';
  } else if ((key.layerBits & 64) !== 0) {
    modelExpr = 'select(COMPACT_DEFAULT_LIT, COMPACT_TWO_SIDED_FOLIAGE, diff_trans_factor > 0.0)';
    customDExpr =
      'encodeStandardDiffuseTransmission(vec4<f32>(diff_trans_color, diff_trans_factor), true)';
  } else if ((key.layerBits & 1) !== 0) {
    modelExpr = 'select(COMPACT_DEFAULT_LIT, COMPACT_CLEAR_COAT, clearcoat_factor > 0.0)';
    customDExpr = 'pack4x8unorm(vec4<f32>(clearcoat_factor, clearcoat_rough, 0.0, 0.0))';
  } else {
    modelExpr = 'select(COMPACT_DEFAULT_LIT, COMPACT_SUBSURFACE_PROFILE, sss_scatter_weight > 0.1)';
    customDExpr =
      STANDARD_MATERIAL_LOBES_WGSL_ASSETS[
        'material/standard/lobes/subsurface-build-shared-compact-gbuffer-assign'
      ];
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
  ${sink.assignA('_c_out.a')}
  ${sink.assignB('_c_out.b')}
  ${sink.assignC('_c_out.c')}
  ${sink.assignD('_c_out.d')}`;
}

function buildCompactGbufferPackBodyWgsl(
  key: StandardMaterialProgramKey,
  compactChannels: boolean,
  withTemporal: boolean,
): string {
  const chAssign = compactChannels ? '\n  out.receiver_channels = in.obj_meta.y;' : '';
  const tempAssign = withTemporal ? GBUFFER_TEMPORAL_ASSIGN_WGSL : '';
  const m = key.shadingModel;
  let modelExpr = 'COMPACT_DEFAULT_LIT';
  let customDExpr = '0u';
  if (m === 'subsurface') {
    modelExpr = 'COMPACT_SUBSURFACE';
    customDExpr = 'encodeSubsurfaceMaterial(sss_color, sss_opacity)';
  } else if (m === 'preintegrated-skin') {
    modelExpr = 'COMPACT_PREINTEGRATED_SKIN';
    customDExpr = 'encodeSubsurfaceMaterial(sss_color, sss_opacity)';
  } else if (m === 'two-sided-foliage') {
    modelExpr =
      'select(COMPACT_DEFAULT_LIT, COMPACT_TWO_SIDED_FOLIAGE | COMPACT_TWO_SIDED_FOLIAGE_UE5_BIT, diff_trans_factor > 0.0)';
    customDExpr =
      'encodeStandardDiffuseTransmission(vec4<f32>(diff_trans_color, diff_trans_factor), true)';
  } else if ((key.layerBits & 64) !== 0) {
    modelExpr = 'select(COMPACT_DEFAULT_LIT, COMPACT_TWO_SIDED_FOLIAGE, diff_trans_factor > 0.0)';
    customDExpr =
      'encodeStandardDiffuseTransmission(vec4<f32>(diff_trans_color, diff_trans_factor), true)';
  } else if ((key.layerBits & 1) !== 0) {
    modelExpr = 'select(COMPACT_DEFAULT_LIT, COMPACT_CLEAR_COAT, clearcoat_factor > 0.0)';
    customDExpr = 'pack4x8unorm(vec4<f32>(clearcoat_factor, clearcoat_rough, 0.0, 0.0))';
  } else {
    modelExpr = 'select(COMPACT_DEFAULT_LIT, COMPACT_SUBSURFACE_PROFILE, sss_scatter_weight > 0.1)';
    customDExpr =
      STANDARD_MATERIAL_LOBES_WGSL_ASSETS[
        'material/standard/lobes/subsurface-build-shared-compact-gbuffer-assign'
      ];
  }
  return STANDARD_MATERIAL_LOBES_WGSL_ASSETS[
    'material/standard/lobes/compact-standard-material-lobes'
  ]
    .replaceAll('__FX_TPL_0__', String(modelExpr))
    .replaceAll('__FX_TPL_1__', String(customDExpr))
    .replaceAll('__FX_TPL_2__', String(chAssign))
    .replaceAll('__FX_TPL_3__', String(tempAssign));
}

function buildFullGbufferPackBodyWgsl(
  key: StandardMaterialProgramKey,
  hasDirectDfg: boolean,
  withTemporal: boolean,
): string {
  const tempAssign = withTemporal ? GBUFFER_TEMPORAL_ASSIGN_WGSL : '';
  const m = key.shadingModel;
  const isColoredSss = m === 'subsurface' || m === 'preintegrated-skin';
  const hasClearcoat = !isColoredSss && m !== 'two-sided-foliage' && (key.layerBits & 1) !== 0;
  const extraBits =
    m === 'preintegrated-skin'
      ? 'STANDARD_GBUFFER_SUBSURFACE_BIT | STANDARD_GBUFFER_PREINTEGRATED_SKIN_BIT'
      : m === 'subsurface'
        ? 'STANDARD_GBUFFER_SUBSURFACE_BIT'
        : m === 'two-sided-foliage'
          ? 'select(0u, STANDARD_GBUFFER_TWO_SIDED_FOLIAGE_BIT, diff_trans_factor > 0.0 && sss_scatter_weight <= 0.1)'
          : hasClearcoat
            ? 'select(0u, STANDARD_GBUFFER_CLEAR_COAT_BIT, clearcoat_factor > 0.0 && sss_scatter_weight <= 0.1)'
            : '0u';
  return STANDARD_MATERIAL_LOBES_WGSL_ASSETS['material/standard/lobes/extra-bits']
    .replaceAll('__FX_TPL_0__', String(isColoredSss ? 'true' : 'false'))
    .replaceAll('__FX_TPL_1__', String(hasDirectDfg ? 'true' : 'false'))
    .replaceAll('__FX_TPL_2__', String(extraBits))
    .replaceAll(
      '__FX_TPL_3__',
      String(
        isColoredSss
          ? 'pack_rgba8_unorm_u32(vec4<f32>(sqrt(saturate(sss_color)), saturate(sss_opacity)))'
          : hasClearcoat
            ? 'select(_g_out.lighting_context.y, pack_rgba8_unorm_u32(vec4<f32>(clearcoat_factor, clearcoat_rough, 0.0, 0.0)), clearcoat_factor > 0.0 && sss_scatter_weight <= 0.1)'
            : 'select(_g_out.lighting_context.y, _fol_ctx_y, diff_trans_factor > 0.0 && sss_scatter_weight <= 0.1)',
      ),
    )
    .replaceAll('__FX_TPL_4__', String(tempAssign));
}
