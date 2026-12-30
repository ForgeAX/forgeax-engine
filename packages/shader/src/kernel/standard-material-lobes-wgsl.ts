// Wave E Stream E2: Single-Authority WGSL Lobes, Shading Models, UV/Sampling & Surface_v1 Composer.
import { composeWgslModules, preprocessWgsl } from '../wgsl-slice-helpers.js';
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

  const defaultHelper = preprocessWgsl(
    STANDARD_MATERIAL_LOBES_WGSL_ASSETS['material/standard/lobes/default-helper'],
    {
      defines: {
        SURFACE_V1_EYE: Boolean(switches.eye),
        SURFACE_V1_HAIR: Boolean(switches.hair),
        SURFACE_V1_THIN_TRANSLUCENT: Boolean(switches.thinTranslucent),
        SURFACE_V1_SUBSURFACE: Boolean(switches.subsurface),
      },
    },
  );
  const preambleWgsl = composeWgslModules([
    buildSurfaceV1PreambleWgsl(switches, view),
    defaultHelper,
  ]);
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
  const lines: string[] = [
    preprocessWgsl(STANDARD_MATERIAL_LOBES_WGSL_ASSETS['material/standard/lobes/uniform'], {
      defines: { STD_MATERIAL_HAS_EXTRA_UBO: extraVec4Count > 0 },
      ...(extraVec4Count > 0 ? { macros: { STD_MATERIAL_EXTRA_VEC4_COUNT: extraVec4Count } } : {}),
    }),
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
        preprocessWgsl(STANDARD_MATERIAL_LOBES_WGSL_ASSETS['material/standard/lobes/ident'], {
          macros: { STD_TEX_BINDING: binding, STD_TEX_IDENT: ident },
        }),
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
        preprocessWgsl(
          STANDARD_MATERIAL_LOBES_WGSL_ASSETS[
            'material/standard/lobes/smp-ident-build-group1-declarations'
          ],
          { macros: { STD_SMP_BINDING: smpBinding, STD_SMP_IDENT: smpIdent } },
        ),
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
  return composeWgslModules([
    STANDARD_MATERIAL_LOBES_WGSL_ASSETS['material/standard/lobes/triplanar-eval-tier1-slot-uv'],
    hasTriplanar &&
      STANDARD_MATERIAL_LOBES_WGSL_ASSETS[
        'material/standard/lobes/triplanar-sample-triplanar-biased'
      ],
  ]);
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
      preprocessWgsl(
        STANDARD_MATERIAL_LOBES_WGSL_ASSETS[
          'material/standard/lobes/smp-ident-build-vertex-displacement-block'
        ],
        {
          macros: {
            STD_DISP_UV_REC_IDX: `${recIdx}u`,
            STD_DISP_SAMPLER: smpIdent,
          },
        },
      ),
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
  return preprocessWgsl(
    STANDARD_MATERIAL_LOBES_WGSL_ASSETS['material/standard/lobes/base-parallax'],
    {
      defines: { STD_COMPUTE_MODE: computeMode },
      macros: {
        STD_PARALLAX_REC_IDX: `${parallaxRec}u`,
        STD_PARALLAX_TEX: parallaxTex,
        STD_PARALLAX_SAMPLER: parallaxSmp,
      },
    },
  );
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
    return preprocessWgsl(
      STANDARD_MATERIAL_LOBES_WGSL_ASSETS['material/standard/lobes/base-build-fragment-uv-setup'],
      { defines: { STD_COMPUTE_MODE: computeMode } },
    );
  }
  const S = StandardMaterialTextureSlot;
  const fbits = key.featureBits ?? 0;
  const hasTriplanar = (fbits & 1) !== 0;
  const hasParallax =
    (fbits & 2) !== 0 &&
    (plan.textureBindingBySlot.has(S.displacement) || plan.textureBindingBySlot.has(S.bump));
  return composeWgslModules([
    STANDARD_MATERIAL_LOBES_WGSL_ASSETS['material/standard/lobes/tri-block-parallax'],
    hasTriplanar &&
      preprocessWgsl(
        STANDARD_MATERIAL_LOBES_WGSL_ASSETS['material/standard/lobes/tri-block-world-pos'],
        { defines: { STD_COMPUTE_MODE: computeMode } },
      ),
    buildParallaxMappingBlockWgsl(plan, hasParallax, computeMode),
  ]);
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
  return preprocessWgsl(STANDARD_MATERIAL_LOBES_WGSL_ASSETS['material/standard/lobes/built'], {
    defines: { STD_HAS_ALPHA_SLOT: hasAlphaSlot },
    macros: {
      STD_MAT_UV_SETUP_STMT: uvSetup,
      STD_MAT_ALBEDO_SAMPLE: albedoExpr,
      STD_MAT_NORMAL_SAMPLE: normalExpr,
      STD_MAT_MR_SAMPLE: mrExpr,
      STD_MAT_EMISSIVE_SAMPLE: emissiveExpr,
      STD_MAT_OCCLUSION_EXPR: occExpr,
      STD_MAT_SPLIT_METALLIC_EXPR: metSplitExpr,
      STD_MAT_SPLIT_ROUGHNESS_EXPR: roughSplitExpr,
      ...(hasAlphaSlot ? { STD_MAT_ALPHA_SAMPLE: alphaRawExpr } : {}),
      STD_MAT_NORMAL_PERTURB_STMT: normalPerturb,
      STD_MAT_NORMAL_SPREAD_EXPR: standardNormalSpread(
        computeMode ? undefined : key.flatShading,
        spread,
        key.specularAa,
      ),
      STD_MAT_EXT_SAMPLES_STMT: extSamples,
      STD_MAT_SURFACE_EVAL_STMT: surfaceEval,
    },
  });
}

function buildBumpPerturbSnippetWgsl(
  plan: ResolvedMaterialGroup1Plan,
  computeMode: boolean,
): string {
  if (!plan.textureBindingBySlot.has(StandardMaterialTextureSlot.bump)) return '';
  const smp = plan.samplerIdentBySlot.get(StandardMaterialTextureSlot.bump) ?? 's_mat_0';
  const rec = plan.uvRecordIndexBySlot.get(StandardMaterialTextureSlot.bump) ?? 0;
  return preprocessWgsl(
    STANDARD_MATERIAL_LOBES_WGSL_ASSETS['material/standard/lobes/base-world-pos'],
    {
      defines: { STD_COMPUTE_MODE: computeMode },
      macros: {
        STD_BUMP_UV_REC_IDX: `${rec}u`,
        STD_BUMP_SAMPLER: smp,
      },
    },
  );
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
    return composeWgslModules([
      STANDARD_MATERIAL_LOBES_WGSL_ASSETS['material/standard/lobes/bump-block'],
      bumpBlock,
    ]);
  }
  if (hasTriplanarNormal) {
    const nSmp = plan.samplerIdentBySlot.get(StandardMaterialTextureSlot.normal) ?? 's_mat_0';
    return `\n  if ((mat_flags & 4u) != 0u) {\n    n = sample_triplanar_normal_biased(t_normal, ${nSmp}, tri_pos, tri_norm, geom_n, max(u_mat.extra[8].w, 1e-4), u_mat.extra[9].x, surface_mip_bias, u_mat.normal_extra.xy);\n  }${bumpBlock}`;
  }
  const tangentBlock = preprocessWgsl(
    STANDARD_MATERIAL_LOBES_WGSL_ASSETS['material/standard/lobes/base-tangent'],
    { defines: { STD_COMPUTE_MODE: computeMode } },
  );
  return composeWgslModules([tangentBlock, bumpBlock]);
}

function buildExtendedVolumeAndModelSamplesWgsl(
  key: StandardMaterialProgramKey,
  plan: ResolvedMaterialGroup1Plan,
  computeMode = false,
): string {
  const S = StandardMaterialTextureSlot;
  const s = (slot: StandardMaterialTextureSlot, fb: string) =>
    slotSampleExpr(plan, key, slot, fb, computeMode);
  return preprocessWgsl(
    STANDARD_MATERIAL_LOBES_WGSL_ASSETS['material/standard/lobes/subsurface-transmission'],
    {
      defines: { STD_TIER1: plan.tierIndex === 1 },
      macros: {
        STD_TRANSMISSION_SAMPLE: s(S.transmission, 'vec4<f32>(1.0)'),
        STD_THICKNESS_SAMPLE: s(S.thickness, 'vec4<f32>(1.0)'),
        STD_DIFF_TRANS_SAMPLE: s(S.diffuseTransmission, 'vec4<f32>(1.0)'),
        STD_DIFF_TRANS_COLOR_SAMPLE: s(S.diffuseTransmissionColor, 'vec4<f32>(1.0)'),
        STD_SCATTER_MASK_SAMPLE: s(S.scatterMask, 'vec4<f32>(1.0)'),
      },
    },
  );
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
  if (hasTriplanarClearcoatNormal) {
    const ccSmp = plan.samplerIdentBySlot.get(S.clearcoatNormal) ?? 's_mat_0';
    const ccRec = plan.uvRecordIndexBySlot.get(S.clearcoatNormal) ?? 0;
    const ccScaleExpr = tier1 ? 'u_mat.extra[6].zw' : 'vec2<f32>(1.0)';
    const ccSlotUvScaleExpr = tier1
      ? `max(length(u_mat.extra[${10 + ccRec * 3}u].xy), 1e-4)`
      : '1.0';
    return `
  {
    let _cc_tri_scale = max(u_mat.extra[8].w, 1e-4) * ${ccSlotUvScaleExpr};
    clearcoat_n = sample_triplanar_normal_biased(t_clearcoat_normal, ${ccSmp}, tri_pos, tri_norm, geom_n, _cc_tri_scale, u_mat.extra[9].x, surface_mip_bias, ${ccScaleExpr});
  }`;
  }
  return preprocessWgsl(
    STANDARD_MATERIAL_LOBES_WGSL_ASSETS['material/standard/lobes/cc-normal-block-clearcoat'],
    {
      defines: { STD_TIER1: tier1, STD_COMPUTE_MODE: computeMode },
      macros: {
        STD_CC_NORMAL_SAMPLE: slotSampleExpr(
          plan,
          key,
          S.clearcoatNormal,
          'vec4<f32>(0.5, 0.5, 1.0, 1.0)',
          computeMode,
        ),
      },
    },
  );
}

function buildExtendedSlotSamplesWgsl(
  key: StandardMaterialProgramKey,
  plan: ResolvedMaterialGroup1Plan,
  computeMode = false,
): string {
  const S = StandardMaterialTextureSlot;
  const s = (slot: StandardMaterialTextureSlot, fb: string) =>
    slotSampleExpr(plan, key, slot, fb, computeMode);
  const ccNormalBlock = buildClearcoatNormalWgsl(key, plan, computeMode);
  const shareCoat = ((key.featureBits ?? 0) & SHARED_CLEARCOAT_MAP) !== 0;
  const coat = s(S.clearcoat, 'vec4<f32>(1.0)');
  const sheenAndSpec = preprocessWgsl(
    STANDARD_MATERIAL_LOBES_WGSL_ASSETS['material/standard/lobes/cc-normal-block-sheen'],
    {
      defines: {
        STD_SHARE_COAT_MAP: shareCoat,
        STD_TIER1: plan.tierIndex === 1,
        STD_HAS_ANISO_TEX: plan.textureBindingBySlot.has(S.anisotropy),
      },
      macros: {
        STD_LIGHT_MAP_RGB_EXPR: plan.textureBindingBySlot.has(S.lightMap)
          ? `${s(S.lightMap, 'vec4<f32>(0.0)')}.rgb`
          : 'vec3<f32>(0.0)',
        STD_CLEARCOAT_SAMPLE: coat,
        ...(shareCoat
          ? {}
          : { STD_CLEARCOAT_ROUGH_SAMPLE: s(S.clearcoatRoughness, 'vec4<f32>(1.0)') }),
        STD_CC_NORMAL_STMT: ccNormalBlock,
        STD_SHEEN_COLOR_SAMPLE: s(S.sheenColor, 'vec4<f32>(1.0)'),
        STD_SHEEN_ROUGH_SAMPLE: s(S.sheenRoughness, 'vec4<f32>(1.0)'),
        STD_IRIDESCENCE_SAMPLE: s(S.iridescence, 'vec4<f32>(1.0)'),
        STD_IRIDESCENCE_THICK_SAMPLE: s(S.iridescenceThickness, 'vec4<f32>(0.0, 1.0, 0.0, 1.0)'),
        STD_ANISO_SAMPLE: s(S.anisotropy, 'vec4<f32>(1.0, 0.5, 1.0, 1.0)'),
        STD_SPECULAR_SAMPLE: s(S.specular, 'vec4<f32>(1.0)'),
        STD_SPECULAR_COLOR_SAMPLE: s(S.specularColor, 'vec4<f32>(1.0)'),
      },
    },
  );
  return composeWgslModules([
    sheenAndSpec,
    buildExtendedVolumeAndModelSamplesWgsl(key, plan, computeMode),
  ]);
}

function buildSurfaceV1EvalCallWgsl(surface: AnalyzedSurfaceV1Module, computeMode = false): string {
  const sw = surface.switches;
  const surfInWgsl = preprocessWgsl(
    STANDARD_MATERIAL_LOBES_WGSL_ASSETS['material/standard/lobes/surf-in'],
    {
      defines: {
        STD_COMPUTE_MODE: computeMode,
        STD_HAS_EVALUATE_SURFACE: surface.hasEvaluateSurface,
      },
    },
  );
  if (!surface.hasEvaluateSurface) {
    return /* wgsl */ `${surfInWgsl}
  let _surf_data = default_surface_data(_surf_in);`;
  }
  const baseEval = preprocessWgsl(
    STANDARD_MATERIAL_LOBES_WGSL_ASSETS['material/standard/lobes/base-eval'],
    {
      defines: {
        STD_COMPUTE_MODE: computeMode,
        SURFACE_V1_EYE: Boolean(sw.eye),
        SURFACE_V1_HAIR: Boolean(sw.hair),
        SURFACE_V1_THIN_TRANSLUCENT: Boolean(sw.thinTranslucent),
        SURFACE_V1_SUBSURFACE: Boolean(sw.subsurface),
      },
    },
  );
  return composeWgslModules([surfInWgsl, baseEval]);
}

export function buildClippingAndAlphaDiscardWgsl(
  key: StandardMaterialProgramKey,
  forShadow: boolean,
): string {
  return preprocessWgsl(
    STANDARD_MATERIAL_LOBES_WGSL_ASSETS['material/standard/lobes/shadow-lit-alpha-clip'],
    {
      defines: {
        STD_HAS_LOCAL_CLIP: key.localClipPlaneCount > 0,
        STD_FOR_SHADOW: forShadow,
        STD_ALPHA_MASK_ALWAYS: key.alphaMode === 'mask',
        STD_ALPHA_MASK_DYNAMIC: key.alphaMode !== 'opaque' && key.alphaMode !== 'mask',
        STD_ALPHA_HASH_ALWAYS: key.alphaMode === 'hash',
        STD_ALPHA_HASH_DYNAMIC:
          key.alphaMode !== 'opaque' && key.alphaMode !== 'mask' && key.alphaMode !== 'hash',
      },
      macros: {
        STD_CLIP_CAP_STMT: forShadow
          ? ''
          : STANDARD_MATERIAL_LOBES_WGSL_ASSETS['material/standard/lobes/shadow-lit-world-pos'],
      },
    },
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
    return preprocessWgsl(
      STANDARD_MATERIAL_LOBES_WGSL_ASSETS['material/standard/lobes/rgba-mode'],
      { defines: { STD_TIER1: plan.tierIndex === 1 } },
    );
  }
  if (m === 'distance') {
    return preprocessWgsl(STANDARD_MATERIAL_LOBES_WGSL_ASSETS['material/standard/lobes/far-expr'], {
      defines: { STD_TIER1: plan.tierIndex === 1 },
    });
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
    return preprocessWgsl(
      STANDARD_MATERIAL_LOBES_WGSL_ASSETS['material/standard/lobes/sample-expr'],
      { macros: { STD_MATCAP_SAMPLE_EXPR: sampleExpr } },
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
  const foliageStmt = hasFoliage
    ? m === 'two-sided-foliage'
      ? STANDARD_MATERIAL_LOBES_WGSL_ASSETS['material/standard/lobes/foliage-diffuse-transmission']
      : /* wgsl */ `
        if (diff_trans_factor > 0.0) {
          let _fol_t = max(-_signed_nl, 0.0) * (1.0 / PI);
          _diff_lobe = _diff_lobe + (diff_trans_color * diff_trans_factor * (1.0 - metallic)) * _fol_t;
        }`
    : '';

  return preprocessWgsl(
    STANDARD_MATERIAL_LOBES_WGSL_ASSETS[
      'material/standard/lobes/has-subsurface-build-per-light-direct-evaluation'
    ],
    {
      defines: {
        STD_HAS_IRIDESCENCE: hasIridescence,
        STD_HAS_SUBSURFACE: hasSubsurface,
      },
      macros: {
        STD_DIRECT_ANISO_STMT: hasAniso
          ? STANDARD_MATERIAL_LOBES_WGSL_ASSETS['material/standard/lobes/has-subsurface-anisotropy']
          : '',
        STD_DIRECT_SHEEN_STMT: hasCloth
          ? STANDARD_MATERIAL_LOBES_WGSL_ASSETS['material/standard/lobes/has-subsurface-sheen']
          : hasSheen
            ? STANDARD_MATERIAL_LOBES_WGSL_ASSETS['material/standard/lobes/sheen']
            : '',
        STD_DIRECT_CLEARCOAT_STMT: hasClearcoat
          ? STANDARD_MATERIAL_LOBES_WGSL_ASSETS['material/standard/lobes/clearcoat']
          : '',
        STD_DIRECT_FOLIAGE_STMT: foliageStmt,
      },
    },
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
  const structWgsl = preprocessWgsl(
    STANDARD_MATERIAL_LOBES_WGSL_ASSETS['material/standard/lobes/pack-rgba8-unorm-u32'],
    {
      defines: {
        STD_GBUFFER_COMPACT: compact,
        STD_GBUFFER_COMPACT_CHANNELS: compactChannels,
        STD_GBUFFER_WITH_TEMPORAL: withTemporal,
      },
    },
  );
  return {
    structWgsl,
    packWgsl: compact
      ? buildCompactGbufferPackBodyWgsl(key, compactChannels, withTemporal)
      : buildFullGbufferPackBodyWgsl(key, hasDirectDfg, withTemporal),
  };
}

export interface CompactGbufferTargetSink {
  readonly assignA: (expr: string) => string;
  readonly assignB: (expr: string) => string;
  readonly assignC: (expr: string) => string;
  readonly assignD: (expr: string) => string;
}

function resolveCompactGbufferModelAndCustomD(key: StandardMaterialProgramKey): {
  readonly modelExpr: string;
  readonly customDExpr: string;
} {
  const m = key.shadingModel;
  if (m === 'subsurface') {
    return {
      modelExpr: 'COMPACT_SUBSURFACE',
      customDExpr: 'encodeSubsurfaceMaterial(sss_color, sss_opacity)',
    };
  }
  if (m === 'preintegrated-skin') {
    return {
      modelExpr: 'COMPACT_PREINTEGRATED_SKIN',
      customDExpr: 'encodeSubsurfaceMaterial(sss_color, sss_opacity)',
    };
  }
  if (m === 'two-sided-foliage') {
    return {
      modelExpr:
        'select(COMPACT_DEFAULT_LIT, COMPACT_TWO_SIDED_FOLIAGE | COMPACT_TWO_SIDED_FOLIAGE_WRAP_BIT, diff_trans_factor > 0.0)',
      customDExpr:
        'encodeStandardDiffuseTransmission(vec4<f32>(diff_trans_color, diff_trans_factor), true)',
    };
  }
  if ((key.layerBits & 64) !== 0) {
    return {
      modelExpr: 'select(COMPACT_DEFAULT_LIT, COMPACT_TWO_SIDED_FOLIAGE, diff_trans_factor > 0.0)',
      customDExpr:
        'encodeStandardDiffuseTransmission(vec4<f32>(diff_trans_color, diff_trans_factor), true)',
    };
  }
  if ((key.layerBits & 1) !== 0) {
    return {
      modelExpr: 'select(COMPACT_DEFAULT_LIT, COMPACT_CLEAR_COAT, clearcoat_factor > 0.0)',
      customDExpr: 'pack4x8unorm(vec4<f32>(clearcoat_factor, clearcoat_rough, 0.0, 0.0))',
    };
  }
  return {
    modelExpr: 'select(COMPACT_DEFAULT_LIT, COMPACT_SUBSURFACE_PROFILE, sss_scatter_weight > 0.1)',
    customDExpr:
      STANDARD_MATERIAL_LOBES_WGSL_ASSETS[
        'material/standard/lobes/subsurface-build-shared-compact-gbuffer-assign'
      ],
  };
}

export function buildSharedCompactGbufferAssignWgsl(
  key: StandardMaterialProgramKey,
  sink: CompactGbufferTargetSink,
): string {
  const { modelExpr, customDExpr } = resolveCompactGbufferModelAndCustomD(key);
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
  const { modelExpr, customDExpr } = resolveCompactGbufferModelAndCustomD(key);
  const body = preprocessWgsl(
    STANDARD_MATERIAL_LOBES_WGSL_ASSETS['material/standard/lobes/compact-standard-material-lobes'],
    {
      defines: { STD_GBUFFER_COMPACT_CHANNELS: compactChannels },
      macros: {
        STD_COMPACT_MODEL_EXPR: modelExpr,
        STD_COMPACT_CUSTOM_D_EXPR: customDExpr,
      },
    },
  );
  return composeWgslModules([body, withTemporal && GBUFFER_TEMPORAL_ASSIGN_WGSL]);
}

function buildFullGbufferPackBodyWgsl(
  key: StandardMaterialProgramKey,
  hasDirectDfg: boolean,
  withTemporal: boolean,
): string {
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
  const body = preprocessWgsl(
    STANDARD_MATERIAL_LOBES_WGSL_ASSETS['material/standard/lobes/extra-bits'],
    {
      defines: {
        STD_GBUFFER_COLORED_SSS: isColoredSss,
        STD_GBUFFER_HAS_DIRECT_DFG: hasDirectDfg,
        STD_GBUFFER_CLEARCOAT: hasClearcoat,
      },
      macros: { STD_GBUFFER_EXTRA_BITS_EXPR: extraBits },
    },
  );
  return composeWgslModules([body, withTemporal && GBUFFER_TEMPORAL_ASSIGN_WGSL]);
}
