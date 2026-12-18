// Wave E Stream E2: Two-Tier group(1) Material Program Key, Sparse Layout & UBO Packing.
import type { SurfaceV1PreambleSwitches } from '../embedded-wgsl.js';
import type { KernelCustomMaterialLayoutEntry, KernelSamplerDesc } from './kernel-interfaces.js';
import type { SamplerId, TextureId } from './kernel-primitives.js';
import {
  LAYOUT_FAMILY_FORWARD_SCREEN_SHADOW,
  LAYOUT_FAMILY_SCENE_4BGL,
  packRenderStateStencilRef,
  RENDER_STATE_ADDITIVE_BLEND,
  RENDER_STATE_ALPHA_BLEND,
  RENDER_STATE_ALPHA_TO_COVERAGE,
  RENDER_STATE_CULL_BACK,
  RENDER_STATE_CULL_FRONT,
  RENDER_STATE_CULL_NONE,
  RENDER_STATE_DEPTH_ALWAYS,
  RENDER_STATE_DEPTH_EQUAL,
  RENDER_STATE_DEPTH_GREATER,
  RENDER_STATE_DEPTH_GREATER_EQUAL,
  RENDER_STATE_DEPTH_LESS,
  RENDER_STATE_DEPTH_LESS_EQUAL,
  RENDER_STATE_DEPTH_WRITE,
  RENDER_STATE_FRONT_FACE_CW,
  RENDER_STATE_MULTIPLICATIVE_BLEND,
  RENDER_STATE_PREMULTIPLIED_BLEND,
  RENDER_STATE_SEEDED_EQUAL,
} from './kernel-primitives.js';
import {
  type CanonicalMaterialTextureSlotName,
  canonicalStandardMaterialSlotName,
  createDefaultMaterialSamplerDesc,
  deduplicateMaterialSlotSamplers,
  type ExtendedSlotUvRecordInput,
  type KernelShadingModel,
  type MaterialSlotSamplerEntry,
  packExtendedSlotUvRecord,
  resolveStandardMaterialSlotIndex,
  STANDARD_MATERIAL_CORE_TIER0_MASK,
  STANDARD_MATERIAL_TEXTURE_SLOTS,
  STANDARD_UV_TRANSFORM_STRIDE_FLOATS,
  type StandardMaterialProgramKey,
  StandardMaterialTextureSlot,
  type StandardMaterialTier,
} from './standard-material-contract.js';
import { MATERIAL_UBO_FLOATS, packMaterialParams } from './standard-renderer-helpers.js';
import type {
  KernelExtendedTextureSlotInput,
  KernelResourceKey,
  KernelStandardMaterialCustomBinding,
  KernelStandardMaterialInput,
} from './types.js';

export const WAVE_E_TIER1_SCALAR_FLOATS = 40; // 10 vec4<f32> = 160 B

export class MaterialResourceBudgetError extends Error {
  readonly code = 'material-resource-budget-exceeded' as const;
  readonly detail: {
    readonly fragmentTextureCount: number;
    readonly group2SceneTextureCount: number;
    readonly maxSampledTexturesPerShaderStage: number;
    readonly fragmentSamplerCount: number;
    readonly group2SceneSamplerCount: number;
    readonly maxSamplersPerShaderStage: number;
  };

  constructor(detail: MaterialResourceBudgetError['detail']) {
    super(
      `material-resource-budget-exceeded: stage textures=${detail.fragmentTextureCount + detail.group2SceneTextureCount}/${detail.maxSampledTexturesPerShaderStage}, samplers=${detail.fragmentSamplerCount + detail.group2SceneSamplerCount}/${detail.maxSamplersPerShaderStage}`,
    );
    this.name = 'MaterialResourceBudgetError';
    this.detail = detail;
  }
}

export type StandardMaterialShaderPass =
  | 'forward'
  | 'forward-screen-shadow'
  | 'deferred-gbuffer-full'
  | 'deferred-gbuffer-compact'
  | 'depth-prepass'
  | 'shadow-caster'
  | 'velocity';

export interface ExtendedCustomMaterialLayoutEntry extends KernelCustomMaterialLayoutEntry {
  readonly slotName?: CanonicalMaterialTextureSlotName | undefined;
  readonly slotIndex?: number | undefined;
}

export interface StandardMaterialShaderBuildInput {
  readonly pass?: StandardMaterialShaderPass | undefined;
  readonly shadingModel?: KernelShadingModel | undefined;
  readonly extendedMapSlots?: readonly (string | number)[] | undefined;
  readonly extendedMaps?:
    | Partial<Record<string, KernelExtendedTextureSlotInput | undefined>>
    | undefined;
  readonly textureMask?: number | undefined;
  readonly explicitTextureMaskOnly?: boolean | undefined;
  readonly slotSamplers?: readonly MaterialSlotSamplerEntry[] | undefined;
  readonly standardReusesOcclusionFromMR?: boolean | undefined;
  readonly displacementMode?: 0 | 1 | undefined;
  readonly directMultiscattering?: 'approx' | 'lut' | 'none' | undefined;
  readonly directMultiscatteringLut?: boolean | undefined;
  readonly environmentBrdfApprox?: boolean | undefined;
  readonly maxSampledTexturesPerShaderStage?: number | undefined;
  readonly group2SceneTextureCount?: number | undefined;
  readonly maxSamplersPerShaderStage?: number | undefined;
  readonly group2SceneSamplerCount?: number | undefined;
  readonly hasLocalClippingPlanes?: boolean | undefined;
  readonly localClipPlaneCount?: number | undefined;
  readonly alphaMode?: 'opaque' | 'mask' | 'blend' | undefined;
  readonly alphaHash?: boolean | undefined;
  readonly alphaToCoverage?: boolean | undefined;
  readonly transparent?: boolean | undefined;
  readonly premultipliedAlpha?: boolean | undefined;
  readonly multiplicativeBlend?: boolean | undefined;
  readonly thinTranslucentStage?: 'filter' | 'radiance' | undefined;
  readonly clearcoat?: number | undefined;
  readonly clearcoatEnabled?: boolean | undefined;
  readonly sheen?: number | undefined;
  readonly sheenColor?: readonly [number, number, number] | undefined;
  readonly clothWeight?: number | undefined;
  readonly anisotropy?: number | undefined;
  readonly iridescence?: number | undefined;
  readonly transmission?: number | undefined;
  readonly diffuseTransmission?: number | undefined;
  readonly twoSidedFoliage?: boolean | undefined;
  readonly subsurfaceScatterMask?: number | undefined;
  readonly skinned?: boolean | undefined;
  readonly tangentFrame32?: boolean | undefined;
  readonly vertexColors?: boolean | undefined;
  readonly maxUvChannel?: number | undefined;
  readonly vertexStreamMask?: number | undefined;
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

export const WGSL_SLOT_TEXTURE_IDENT: readonly string[] = [
  't_albedo',
  't_normal',
  't_metallic_roughness',
  't_emissive',
  't_occlusion',
  't_metallic',
  't_roughness',
  't_alpha',
  't_bump',
  't_displacement',
  't_light_map',
  't_clearcoat',
  't_clearcoat_roughness',
  't_clearcoat_normal',
  't_sheen_color',
  't_sheen_roughness',
  't_iridescence',
  't_iridescence_thickness',
  't_anisotropy',
  't_specular',
  't_specular_color',
  't_transmission',
  't_thickness',
  't_diffuse_transmission',
  't_diffuse_transmission_color',
  't_scatter_mask',
  't_gradient_map',
  't_matcap',
  't_brdf_lut',
  't_direct_dfg_lut',
];

const TIER0_ELIGIBLE_MODELS: ReadonlySet<KernelShadingModel> = new Set([
  'default-lit',
  'standard',
  'unlit',
  'lambert',
]);

function collectRequestedTextureMask(input: StandardMaterialShaderBuildInput): number {
  let mask =
    input.explicitTextureMaskOnly === true
      ? (input.textureMask ?? 0) >>> 0
      : ((input.textureMask ?? 0) | STANDARD_MATERIAL_CORE_TIER0_MASK) >>> 0;
  if (input.extendedMapSlots !== undefined) {
    for (const raw of input.extendedMapSlots) {
      const idx = resolveStandardMaterialSlotIndex(raw);
      if (idx !== undefined) mask = (mask | (1 << idx)) >>> 0;
    }
  }
  if (input.extendedMaps !== undefined) {
    for (const [k, v] of Object.entries(input.extendedMaps)) {
      if (v === undefined) continue;
      const idx = resolveStandardMaterialSlotIndex(k);
      if (idx !== undefined) mask = (mask | (1 << idx)) >>> 0;
    }
  }
  if (input.environmentBrdfApprox === false) {
    mask = (mask | (1 << StandardMaterialTextureSlot.brdfLut)) >>> 0;
  }
  if (input.directMultiscattering === 'lut' || input.directMultiscatteringLut === true) {
    mask = (mask | (1 << StandardMaterialTextureSlot.directDfgLut)) >>> 0;
  }
  if (
    input.standardReusesOcclusionFromMR === true &&
    (mask & (1 << StandardMaterialTextureSlot.metallicRoughness)) !== 0
  ) {
    mask = (mask & ~(1 << StandardMaterialTextureSlot.occlusion)) >>> 0;
  }
  return mask >>> 0;
}

function computeUpperLayerBits(
  input: StandardMaterialShaderBuildInput,
  shadingModel: KernelShadingModel,
  mask: number,
): number {
  let bits = 0;
  if (
    shadingModel === 'clear-coat' ||
    input.clearcoatEnabled === true ||
    (input.clearcoat ?? 0) > 0 ||
    (mask & ((1 << 11) | (1 << 12) | (1 << 13))) !== 0
  ) {
    bits |= 1;
  }
  const sc = input.sheenColor;
  const hasSheenCol = sc !== undefined && sc[0] + sc[1] + sc[2] > 0;
  if ((input.sheen ?? 0) > 0 || hasSheenCol || (mask & ((1 << 14) | (1 << 15))) !== 0) bits |= 2;
  if (shadingModel === 'cloth' || (input.clothWeight ?? 0) > 0) bits |= 4;
  if (Math.abs(input.anisotropy ?? 0) > 0 || (mask & (1 << 18)) !== 0) bits |= 8;
  return bits;
}

const SUBSURFACE_LAYER_MODELS = new Set<KernelShadingModel>([
  'subsurface',
  'preintegrated-skin',
  'subsurface-profile',
]);

function computeTransmissionAndSubsurfaceBits(
  input: StandardMaterialShaderBuildInput,
  shadingModel: KernelShadingModel,
  mask: number,
): number {
  let bits = 0;
  if (
    shadingModel === 'iridescence' ||
    (input.iridescence ?? 0) > 0 ||
    (mask & ((1 << 16) | (1 << 17))) !== 0
  ) {
    bits |= 16;
  }
  if ((input.transmission ?? 0) > 0 || (mask & ((1 << 21) | (1 << 22))) !== 0) bits |= 32;
  if (
    shadingModel === 'two-sided-foliage' ||
    input.twoSidedFoliage === true ||
    (input.diffuseTransmission ?? 0) > 0 ||
    (mask & ((1 << 23) | (1 << 24))) !== 0
  ) {
    bits |= 64;
  }
  if (
    SUBSURFACE_LAYER_MODELS.has(shadingModel) ||
    (input.subsurfaceScatterMask ?? 0) > 0.1 ||
    (mask & (1 << 25)) !== 0
  ) {
    bits |= 128;
  }
  return bits;
}

function computeShaderFeatureBits(input: StandardMaterialShaderBuildInput, mask: number): number {
  const hasDispTex = (mask & (1 << 9)) !== 0;
  let bits = 0;
  if (input.triplanar) bits |= 1;
  if (input.parallax || (input.displacementMode === 1 && hasDispTex)) bits |= 2;
  if (input.normalMapSpace === 'object') bits |= 4;
  if (input.displacementMode === 0 && hasDispTex) bits |= 8;
  if ((input.surfaceModuleWgsl?.length ?? 0) > 0) bits |= 16;
  if (input.msaaCentroid === true) bits |= 32;
  if (input.thinTranslucentStage === 'filter') bits |= 64;
  if (input.thinTranslucentStage === 'radiance') bits |= 128;
  return bits;
}

function computeLayerAndLobeBits(
  input: StandardMaterialShaderBuildInput,
  shadingModel: KernelShadingModel,
  mask: number,
): { readonly layerBits: number; readonly featureBits: number } {
  const layerBits =
    computeUpperLayerBits(input, shadingModel, mask) |
    computeTransmissionAndSubsurfaceBits(input, shadingModel, mask);
  const featureBits = computeShaderFeatureBits(input, mask);
  return { layerBits, featureBits };
}

function resolveActiveUvChannelMask(input: StandardMaterialShaderBuildInput): number {
  const rawMax = Math.max(0, Math.min(7, Math.trunc(input.maxUvChannel ?? 0)));
  let mask = rawMax > 0 ? (1 << (rawMax + 1)) - 2 : 0;
  if (input.extendedMaps !== undefined) {
    for (const slot of Object.values(input.extendedMaps)) {
      const ch = Math.trunc(slot?.uvChannel ?? 0);
      if (ch >= 1 && ch <= 7) mask |= 1 << ch;
    }
  }
  return mask;
}

function resolveMaxUvChannel(input: StandardMaterialShaderBuildInput): number {
  const mask = resolveActiveUvChannelMask(input);
  return mask > 0 ? 31 - Math.clz32(mask) : 0;
}

function hasNonZeroVec2(v: readonly [number, number] | undefined, def: number): boolean {
  if (v === undefined) return false;
  return v[0] !== def || v[1] !== def;
}

function hasCustomSlotSampler(
  v: NonNullable<NonNullable<StandardMaterialShaderBuildInput['extendedMaps']>[string]>,
): boolean {
  if (v.sampler !== undefined || v.samplerId !== undefined) return true;
  return v.samplerKey !== undefined && v.samplerKey !== 'sampler:default-aniso4';
}

export function isNonIdentityExtendedMapSlot(
  v: NonNullable<StandardMaterialShaderBuildInput['extendedMaps']>[string] | undefined,
): boolean {
  if (v === undefined) return false;
  if ((v.uvChannel ?? 0) > 0 || v.flipY === true || v.rotation) return true;
  if (hasNonZeroVec2(v.scroll, 0) || hasNonZeroVec2(v.offset, 0) || hasNonZeroVec2(v.scale, 1)) {
    return true;
  }
  return hasCustomSlotSampler(v);
}

function hasNonTrivialExtendedUvOrSamplers(input: StandardMaterialShaderBuildInput): boolean {
  if ((input.slotSamplers?.length ?? 0) > 1) return true;
  if (resolveMaxUvChannel(input) > 0) return true;
  if (input.extendedMaps === undefined) return false;
  for (const v of Object.values(input.extendedMaps)) {
    if (isNonIdentityExtendedMapSlot(v)) return true;
  }
  return false;
}

export function deriveStandardMaterialProgramKey(
  input: StandardMaterialShaderBuildInput,
): StandardMaterialProgramKey {
  const pass = input.pass ?? 'forward';
  const shadingModel: KernelShadingModel = input.shadingModel ?? 'default-lit';
  const textureMask = collectRequestedTextureMask(input);
  const { layerBits, featureBits } = computeLayerAndLobeBits(input, shadingModel, textureMask);
  const uvMask = resolveActiveUvChannelMask(input);
  const maxUv = uvMask > 0 ? 31 - Math.clz32(uvMask) : 0;
  const uvPairCount = Math.max(1, Math.min(4, Math.floor(maxUv / 2) + 1)) as 1 | 2 | 3 | 4;
  const clipCount = Math.max(
    0,
    Math.min(6, input.localClipPlaneCount ?? (input.hasLocalClippingPlanes === true ? 1 : 0)),
  ) as 0 | 1 | 2 | 3 | 4 | 5 | 6;

  const isTier0 =
    TIER0_ELIGIBLE_MODELS.has(shadingModel) &&
    textureMask === STANDARD_MATERIAL_CORE_TIER0_MASK &&
    layerBits === 0 &&
    featureBits === 0 &&
    !hasNonTrivialExtendedUvOrSamplers(input) &&
    input.tangentFrame32 !== true &&
    input.vertexColors !== true;

  const tier: StandardMaterialTier = isTier0 ? 'tier0' : 'tier1';
  const alphaMode: StandardMaterialProgramKey['alphaMode'] =
    input.transparent === true || input.alphaMode === 'blend'
      ? 'blend'
      : input.alphaHash === true
        ? 'hash'
        : input.alphaMode === 'mask'
          ? 'mask'
          : 'opaque';

  return {
    pass,
    shadingModel,
    tier,
    tierIndex: isTier0 ? 0 : 1,
    textureMask,
    lobeFlags: layerBits,
    layerBits,
    featureBits,
    alphaMode,
    skinned: input.skinned === true,
    hasVertexColor: input.vertexColors === true,
    tangentFrame32: input.tangentFrame32 === true,
    uvPairCount,
    maxUvChannel: maxUv,
    ...(uvMask > 0 ? { uvChannelMask: uvMask } : {}),
    localClipPlaneCount: clipCount,
  };
}

export interface ResolvedMaterialGroup1Plan {
  readonly tierIndex: 0 | 1;
  readonly activeSlots: readonly number[];
  readonly customMaterialLayout: readonly ExtendedCustomMaterialLayoutEntry[];
  readonly kernelCustomMaterialLayout: readonly ExtendedCustomMaterialLayoutEntry[];
  readonly samplerBindingBySlot: ReadonlyMap<number, number>;
  readonly samplerIdentBySlot: ReadonlyMap<number, string>;
  readonly textureBindingBySlot: ReadonlyMap<number, number>;
  readonly uvRecordIndexBySlot: ReadonlyMap<number, number>;
  readonly uniqueSamplers: readonly KernelSamplerDesc[];
  readonly fragmentTextureCount: number;
  readonly fragmentSamplerCount: number;
  readonly vertexTextureCount: number;
  readonly totalUboFloats: number;
}

function buildTier0Group1Plan(
  activeSlots: readonly number[],
  group2Tex: number,
  maxTexBudget: number,
  group2Smp: number,
  maxSmpBudget: number,
): ResolvedMaterialGroup1Plan {
  const fragTex = activeSlots.length;
  if (fragTex + group2Tex > maxTexBudget || 1 + group2Smp > maxSmpBudget) {
    throw new MaterialResourceBudgetError({
      fragmentTextureCount: fragTex,
      group2SceneTextureCount: group2Tex,
      maxSampledTexturesPerShaderStage: maxTexBudget,
      fragmentSamplerCount: 1,
      group2SceneSamplerCount: group2Smp,
      maxSamplersPerShaderStage: maxSmpBudget,
    });
  }
  const layout: ExtendedCustomMaterialLayoutEntry[] = [
    { binding: 0, visibility: 'vertex-fragment', kind: 'uniform-buffer' },
    {
      binding: 1,
      visibility: 'fragment',
      kind: 'texture-2d',
      slotName: 'baseColorTexture',
      slotIndex: 0,
    },
    { binding: 2, visibility: 'fragment', kind: 'sampler-filtering' },
    {
      binding: 3,
      visibility: 'fragment',
      kind: 'texture-2d',
      slotName: 'normalTexture',
      slotIndex: 1,
    },
    {
      binding: 4,
      visibility: 'fragment',
      kind: 'texture-2d',
      slotName: 'metallicRoughnessTexture',
      slotIndex: 2,
    },
    {
      binding: 5,
      visibility: 'fragment',
      kind: 'texture-2d',
      slotName: 'emissiveTexture',
      slotIndex: 3,
    },
    {
      binding: 6,
      visibility: 'fragment',
      kind: 'texture-2d',
      slotName: 'occlusionTexture',
      slotIndex: 4,
    },
  ];
  return {
    tierIndex: 0,
    activeSlots,
    customMaterialLayout: layout,
    kernelCustomMaterialLayout: layout.filter((e) => e.binding >= 1),
    samplerBindingBySlot: new Map([
      [0, 2],
      [1, 2],
      [2, 2],
      [3, 2],
      [4, 2],
    ]),
    samplerIdentBySlot: new Map([
      [0, 's_albedo'],
      [1, 's_albedo'],
      [2, 's_albedo'],
      [3, 's_albedo'],
      [4, 's_albedo'],
    ]),
    textureBindingBySlot: new Map([
      [0, 1],
      [1, 3],
      [2, 4],
      [3, 5],
      [4, 6],
    ]),
    uvRecordIndexBySlot: new Map(),
    uniqueSamplers: [createDefaultMaterialSamplerDesc(1)],
    fragmentTextureCount: fragTex,
    fragmentSamplerCount: 1,
    vertexTextureCount: 0,
    totalUboFloats: MATERIAL_UBO_FLOATS,
  };
}

function resolveTier1SlotSamplerEntries(
  input: StandardMaterialShaderBuildInput,
  activeSlots: readonly number[],
): MaterialSlotSamplerEntry[] {
  const defaultSampler = createDefaultMaterialSamplerDesc(1);
  const nearestClampSampler: KernelSamplerDesc = {
    magFilter: 'nearest',
    minFilter: 'nearest',
    mipmapFilter: 'nearest',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
    addressModeW: 'clamp-to-edge',
    maxAnisotropy: 1,
  };
  const linearClampLutSampler: KernelSamplerDesc = {
    magFilter: 'linear',
    minFilter: 'linear',
    mipmapFilter: 'nearest',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
    addressModeW: 'clamp-to-edge',
    maxAnisotropy: 1,
  };
  const explicitBySlot = new Map<string, KernelSamplerDesc>();
  for (const s of input.slotSamplers ?? []) explicitBySlot.set(s.slot, s.sampler);
  const lutSlots = new Set<number>([
    StandardMaterialTextureSlot.brdfLut,
    StandardMaterialTextureSlot.directDfgLut,
    StandardMaterialTextureSlot.matcap,
  ]);
  return activeSlots.map((slot) => {
    const slotName = canonicalStandardMaterialSlotName(slot);
    const fallback =
      slot === StandardMaterialTextureSlot.gradientMap
        ? nearestClampSampler
        : lutSlots.has(slot)
          ? linearClampLutSampler
          : defaultSampler;
    return {
      slot: slotName,
      sampler: explicitBySlot.get(slotName) ?? input.extendedMaps?.[slotName]?.sampler ?? fallback,
    };
  });
}

function appendTier1SamplerLayoutEntries(
  layout: ExtendedCustomMaterialLayoutEntry[],
  samplerCount: number,
  smpVisBits: Uint8Array,
  firstBinding: number,
): number {
  let fragSmpCount = 0;
  for (let i = 0; i < samplerCount; i++) {
    const bits = smpVisBits[i] || 2;
    const vis: 'vertex' | 'fragment' | 'vertex-fragment' =
      bits === 1 ? 'vertex' : bits === 3 ? 'vertex-fragment' : 'fragment';
    if ((bits & 2) !== 0) fragSmpCount += 1;
    layout.push({
      binding: firstBinding + i,
      visibility: vis,
      kind: 'sampler-filtering',
    });
  }
  return fragSmpCount;
}

export function resolveMaterialGroup1Plan(
  input: StandardMaterialShaderBuildInput,
  key: StandardMaterialProgramKey,
): ResolvedMaterialGroup1Plan {
  const activeSlots: number[] = [];
  for (let bit = 0; bit < 30; bit++) {
    if ((key.textureMask & (1 << bit)) !== 0) activeSlots.push(bit);
  }
  const maxTexBudget = input.maxSampledTexturesPerShaderStage ?? 32;
  const group2Tex = input.group2SceneTextureCount ?? 8;
  const maxSmpBudget = input.maxSamplersPerShaderStage ?? 32;
  const group2Smp = input.group2SceneSamplerCount ?? 3;

  if (key.tier === 'tier0') {
    return buildTier0Group1Plan(activeSlots, group2Tex, maxTexBudget, group2Smp, maxSmpBudget);
  }

  const slotSamplerEntries = resolveTier1SlotSamplerEntries(input, activeSlots);
  const dedup = deduplicateMaterialSlotSamplers(slotSamplerEntries);

  const layout: ExtendedCustomMaterialLayoutEntry[] = [
    { binding: 0, visibility: 'vertex-fragment', kind: 'uniform-buffer' },
  ];
  const texBindingBySlot = new Map<number, number>();
  const uvRecordIndexBySlot = new Map<number, number>();
  const smpVisBits = new Uint8Array(dedup.uniqueSamplers.length);

  let nextBinding = 1;
  let fragTexCount = 0;
  let vertTexCount = 0;
  for (let i = 0; i < activeSlots.length; i++) {
    const slot = activeSlots[i] as number;
    const slotName = canonicalStandardMaterialSlotName(slot);
    const isVertexDisp =
      slot === StandardMaterialTextureSlot.displacement && (input.displacementMode ?? 0) === 0;
    const visibility = isVertexDisp ? 'vertex' : 'fragment';
    if (isVertexDisp) vertTexCount += 1;
    else fragTexCount += 1;
    texBindingBySlot.set(slot, nextBinding);
    uvRecordIndexBySlot.set(slot, i);
    layout.push({
      binding: nextBinding++,
      visibility,
      kind: 'texture-2d',
      slotName,
      slotIndex: slot,
    });
    const smpIdx = dedup.samplerIndexBySlot.get(slotName) ?? 0;
    smpVisBits[smpIdx] = (smpVisBits[smpIdx] ?? 0) | (isVertexDisp ? 1 : 2);
  }

  const smpFirstBinding = nextBinding;
  const uniqueSamplers = dedup.uniqueSamplers;
  const fragSmpCount = appendTier1SamplerLayoutEntries(
    layout,
    uniqueSamplers.length,
    smpVisBits,
    smpFirstBinding,
  );

  if (fragTexCount + group2Tex > maxTexBudget || fragSmpCount + group2Smp > maxSmpBudget) {
    throw new MaterialResourceBudgetError({
      fragmentTextureCount: fragTexCount,
      group2SceneTextureCount: group2Tex,
      maxSampledTexturesPerShaderStage: maxTexBudget,
      fragmentSamplerCount: fragSmpCount,
      group2SceneSamplerCount: group2Smp,
      maxSamplersPerShaderStage: maxSmpBudget,
    });
  }

  const samplerBindingBySlot = new Map<number, number>();
  const samplerIdentBySlot = new Map<number, string>();
  for (const slot of activeSlots) {
    const slotName = canonicalStandardMaterialSlotName(slot);
    const smpIdx = dedup.samplerIndexBySlot.get(slotName) ?? 0;
    samplerBindingBySlot.set(slot, smpFirstBinding + smpIdx);
    samplerIdentBySlot.set(slot, `s_mat_${smpIdx}`);
  }

  const totalUboFloats =
    MATERIAL_UBO_FLOATS +
    WAVE_E_TIER1_SCALAR_FLOATS +
    activeSlots.length * STANDARD_UV_TRANSFORM_STRIDE_FLOATS;

  return {
    tierIndex: 1,
    activeSlots,
    customMaterialLayout: layout,
    kernelCustomMaterialLayout: layout.filter((e) => e.binding >= 1),
    samplerBindingBySlot,
    samplerIdentBySlot,
    textureBindingBySlot: texBindingBySlot,
    uvRecordIndexBySlot,
    uniqueSamplers,
    fragmentTextureCount: fragTexCount,
    fragmentSamplerCount: fragSmpCount,
    vertexTextureCount: vertTexCount,
    totalUboFloats,
  };
}

const FSS_COMPANION_STAGE = 'forward-screen-shadow' as const;

export function resolvePassLayoutFamilyId(stage: StandardMaterialShaderPass): number {
  return stage === FSS_COMPANION_STAGE
    ? LAYOUT_FAMILY_FORWARD_SCREEN_SHADOW
    : LAYOUT_FAMILY_SCENE_4BGL;
}

const DEFERRED_ELIGIBLE_MODELS = new Set<KernelShadingModel>([
  'default-lit',
  'standard',
  'lambert',
  'subsurface',
  'preintegrated-skin',
  'subsurface-profile',
  'two-sided-foliage',
]);

function needsMaskedEarlyCompanion(
  input: StandardMaterialShaderBuildInput,
  key: StandardMaterialProgramKey,
): boolean {
  if (key.alphaMode === 'blend') return false;
  if (key.alphaMode === 'mask' || key.alphaMode === 'hash') return true;
  return (
    key.localClipPlaneCount > 0 ||
    input.hasLocalClippingPlanes === true ||
    input.hasLodTransition === true
  );
}

export function resolveCompanionPassList(
  input: StandardMaterialShaderBuildInput,
  key: StandardMaterialProgramKey,
  hasDeformVertex: boolean,
  hasFinishSurface: boolean,
): {
  readonly requiresMaskedPrepass: boolean;
  readonly companionPasses: readonly StandardMaterialShaderPass[];
} {
  const isBlend = key.alphaMode === 'blend';
  const requiresMaskedPrepass = needsMaskedEarlyCompanion(input, key);
  const customVsGeometry =
    ((key.featureBits ?? 0) & 8) !== 0 ||
    hasDeformVertex ||
    (input.vertexStreamMask ?? 0) !== 0 ||
    key.tangentFrame32;
  const companions: StandardMaterialShaderPass[] = ['forward-screen-shadow'];
  const forwardOnlyLayers = key.layerBits & (1 | 2 | 4 | 8 | 16 | 32);
  if (
    !isBlend &&
    !hasFinishSurface &&
    DEFERRED_ELIGIBLE_MODELS.has(key.shadingModel) &&
    forwardOnlyLayers === 0
  ) {
    companions.push('deferred-gbuffer-full', 'deferred-gbuffer-compact');
  }
  if (requiresMaskedPrepass || customVsGeometry || key.hasVertexColor) {
    companions.push('depth-prepass', 'shadow-caster');
  } else if (input.shadowAlphaMode === 'texture' || input.shadowAlphaMode === 'opaque') {
    companions.push('shadow-caster');
  }
  if (customVsGeometry) companions.push('velocity');
  return { requiresMaskedPrepass, companionPasses: companions };
}

function computeDepthCompareStateBits(input: KernelStandardMaterialInput): number {
  if (input.depthTest === false) return RENDER_STATE_DEPTH_ALWAYS;
  switch (input.depthCompare) {
    case 'less':
      return RENDER_STATE_DEPTH_LESS;
    case 'less-equal':
      return RENDER_STATE_DEPTH_LESS_EQUAL;
    case 'greater':
      return RENDER_STATE_DEPTH_GREATER;
    case 'greater-equal':
      return RENDER_STATE_DEPTH_GREATER_EQUAL;
    case 'equal':
      return RENDER_STATE_DEPTH_EQUAL;
    case 'always':
      return RENDER_STATE_DEPTH_ALWAYS;
    default:
      return RENDER_STATE_DEPTH_GREATER_EQUAL;
  }
}

function computeBlendStateBits(
  input: KernelStandardMaterialInput,
  transparent: boolean,
  additive: boolean,
): number {
  if (input.noBlending === true) return 0;
  if (
    input.multiplicativeBlend === true ||
    input.blendMode === 'multiply' ||
    (input.shadingModel === 'thin-translucent' && input.thinTranslucentStage === 'filter')
  ) {
    return RENDER_STATE_MULTIPLICATIVE_BLEND;
  }
  if (
    additive ||
    input.additive === true ||
    input.blendMode === 'additive' ||
    (input.shadingModel === 'thin-translucent' && input.thinTranslucentStage === 'radiance')
  ) {
    return RENDER_STATE_ADDITIVE_BLEND;
  }
  const effTrans = transparent || input.transparent === true || input.alphaMode === 'blend';
  if (input.blendMode === 'premultiplied' || (effTrans && input.premultipliedAlpha === true)) {
    return RENDER_STATE_PREMULTIPLIED_BLEND;
  }
  if (effTrans || input.blendMode === 'alpha') return RENDER_STATE_ALPHA_BLEND;
  return 0;
}

function isEffectivelyTransparentMaterial(
  input: KernelStandardMaterialInput,
  transparent: boolean,
): boolean {
  if (transparent || input.transparent === true || input.alphaMode === 'blend') return true;
  if (input.multiplicativeBlend === true) return true;
  return input.shadingModel === 'thin-translucent' || input.shadingModel === 'shadow-catcher';
}

function isEffectivelyMaskedMaterial(input: KernelStandardMaterialInput, masked: boolean): boolean {
  if (masked || input.alphaMode === 'mask') return true;
  if (input.alphaToCoverage === true || input.alphaHash === true) return true;
  return (input.clippingPlanes?.length ?? 0) > 0;
}

function resolveCullStateBits(input: KernelStandardMaterialInput): number {
  if (input.cullMode === 'none' || input.doubleSided === true || input.shadingModel === 'hair') {
    return RENDER_STATE_CULL_NONE;
  }
  return input.cullMode === 'front' ? RENDER_STATE_CULL_FRONT : RENDER_STATE_CULL_BACK;
}

export function computeMaterialRenderStateBits(
  input: KernelStandardMaterialInput,
  transparent: boolean,
  additive: boolean,
  masked: boolean,
): number {
  const effTrans = isEffectivelyTransparentMaterial(input, transparent);
  const blendBits = computeBlendStateBits(input, effTrans, additive);
  const depthWrite = input.depthWrite ?? !effTrans;
  const cullBits = resolveCullStateBits(input);
  const depthCompareBits = computeDepthCompareStateBits(input);
  const a2cBits = input.alphaToCoverage === true ? RENDER_STATE_ALPHA_TO_COVERAGE : 0;
  const frontFaceBits = input.frontFace === 'cw' ? RENDER_STATE_FRONT_FACE_CW : 0;
  const stencilRefBits =
    input.stencilRef !== undefined ? packRenderStateStencilRef(input.stencilRef) : 0;
  const seededEqualBits =
    !effTrans && depthWrite && isEffectivelyMaskedMaterial(input, masked)
      ? RENDER_STATE_SEEDED_EQUAL
      : 0;
  return (
    (depthCompareBits |
      blendBits |
      (depthWrite ? RENDER_STATE_DEPTH_WRITE : 0) |
      cullBits |
      a2cBits |
      frontFaceBits |
      stencilRefBits |
      seededEqualBits) >>>
    0
  );
}

const SLOT_TEXTURE_KEY_PROP: Readonly<Record<number, keyof KernelStandardMaterialInput>> = {
  0: 'baseColorTextureKey',
  1: 'normalTextureKey',
  2: 'metallicRoughnessTextureKey',
  3: 'emissiveTextureKey',
  4: 'occlusionTextureKey',
  5: 'metallicTextureKey',
  6: 'roughnessTextureKey',
  7: 'alphaTextureKey',
  8: 'bumpTextureKey',
  9: 'displacementTextureKey',
  10: 'lightMapTextureKey',
  11: 'clearcoatTextureKey',
  12: 'clearcoatRoughnessTextureKey',
  13: 'clearcoatNormalTextureKey',
  14: 'sheenColorTextureKey',
  15: 'sheenRoughnessTextureKey',
  16: 'iridescenceTextureKey',
  17: 'iridescenceThicknessTextureKey',
  18: 'anisotropyTextureKey',
  19: 'specularTextureKey',
  20: 'specularColorTextureKey',
  21: 'transmissionTextureKey',
  22: 'thicknessTextureKey',
  23: 'diffuseTransmissionTextureKey',
  24: 'diffuseTransmissionColorTextureKey',
  25: 'scatterMaskTextureKey',
  26: 'gradientMapTextureKey',
  27: 'matcapTextureKey',
  28: 'brdfLutTextureKey',
  29: 'directDfgLutTextureKey',
};

function resolveInputSlotTextureKey(
  input: KernelStandardMaterialInput,
  slot: number,
): KernelResourceKey | undefined {
  const prop = SLOT_TEXTURE_KEY_PROP[slot];
  if (prop !== undefined && input[prop] !== undefined) {
    return input[prop] as KernelResourceKey;
  }
  if (slot === StandardMaterialTextureSlot.baseColor)
    return (input as { readonly albedoTextureKey?: KernelResourceKey }).albedoTextureKey;
  if (slot === StandardMaterialTextureSlot.gradientMap) {
    return (input as { readonly gradientMapKey?: KernelResourceKey }).gradientMapKey;
  }
  return undefined;
}

export function collectExtendedMapSlotsFromMaterialInput(
  input: KernelStandardMaterialInput,
): readonly CanonicalMaterialTextureSlotName[] {
  const found = new Set<CanonicalMaterialTextureSlotName>();
  for (let slot = 5; slot < STANDARD_MATERIAL_TEXTURE_SLOTS.length; slot++) {
    if (resolveInputSlotTextureKey(input, slot) !== undefined) {
      found.add(canonicalStandardMaterialSlotName(slot));
    }
  }
  if (input.extendedMaps !== undefined) {
    for (const [k, v] of Object.entries(input.extendedMaps)) {
      if (v !== undefined && (v.textureKey !== undefined || v.textureId !== undefined)) {
        const idx = resolveStandardMaterialSlotIndex(k);
        if (idx !== undefined && idx >= 5) found.add(canonicalStandardMaterialSlotName(idx));
      }
    }
  }
  return Array.from(found);
}

function writeRgb3(
  buf: Float32Array,
  offset: number,
  col: readonly number[] | undefined,
  r: number,
  g: number,
  bl: number,
): void {
  const c = col ?? [r, g, bl];
  buf[offset] = c[0] ?? r;
  buf[offset + 1] = c[1] ?? g;
  buf[offset + 2] = c[2] ?? bl;
}

function packWaveETier1ShadingLobeScalars(
  input: KernelStandardMaterialInput,
  buf: Float32Array,
  b: number,
): void {
  const isFoliage = input.shadingModel === 'two-sided-foliage' || input.twoSidedFoliage === true;
  buf[b] = input.iridescence ?? (input.shadingModel === 'iridescence' ? 1 : 0);
  buf[b + 1] = input.iridescenceIor ?? 1.3;
  buf[b + 2] = input.iridescenceThicknessMin ?? 100;
  buf[b + 3] = input.iridescenceThicknessMax ?? 400;
  writeRgb3(buf, b + 4, input.diffuseTransmissionColor, 1, 1, 1);
  buf[b + 7] = input.diffuseTransmission ?? (isFoliage ? 0.5 : 0);
  writeRgb3(buf, b + 8, input.subsurfaceColor, 0.9, 0.25, 0.15);
  buf[b + 11] = input.subsurfaceOpacity ?? 0.5;
  writeRgb3(buf, b + 12, input.thinTransmittanceColor, 0.9, 0.9, 0.9);
  buf[b + 15] = input.thinSurfaceCoverage ?? 1.0;
  writeRgb3(buf, b + 16, input.eyeIrisRegion, 0.5, 0.5, 0.22);
  buf[b + 19] = input.eyeIrisDepth ?? 0.35;
}

function packWaveETier1TriplanarParallaxScalars(
  input: KernelStandardMaterialInput,
  buf: Float32Array,
  b: number,
  dispBias: number,
): void {
  const dref = input.distanceReferencePosition;
  buf[b + 28] = dref?.[0] ?? 0;
  buf[b + 29] = dref?.[1] ?? 0;
  buf[b + 30] = dref?.[2] ?? 0;
  buf[b + 31] =
    input.shadingModel === 'distance'
      ? dref !== undefined
        ? 1.0
        : 0.0
      : (input.thinCoatingOpacity ?? 0.0);
  buf[b + 32] = input.distanceNear ?? 0.1;
  buf[b + 33] = input.distanceFar ?? 100.0;
  buf[b + 34] = input.depthPacking === 'rgba' ? 1.0 : 0.0;
  const trip = typeof input.triplanar === 'object' ? input.triplanar : undefined;
  const par = typeof input.parallax === 'object' ? input.parallax : undefined;
  buf[b + 35] = trip?.scale ?? 1.0;
  buf[b + 36] = trip?.sharpness ?? 4.0;
  buf[b + 37] = par?.scale ?? input.displacementScale ?? 0.05;
  buf[b + 38] = par?.bias ?? dispBias;
  buf[b + 39] = trip?.space === 'object' ? 1.0 : 0.0;
}

function packWaveETier1MappingAndDistanceScalars(
  input: KernelStandardMaterialInput,
  buf: Float32Array,
  b: number,
): void {
  buf[b + 20] = input.hairBacklit ?? 1.0;
  buf[b + 21] = input.clothWeight ?? (input.shadingModel === 'cloth' ? 1.0 : 0.0);
  buf[b + 22] = input.phongShininess ?? 30.0;
  buf[b + 23] = input.lightMapIntensity ?? 1.0;
  const dispScale = input.displacementScale ?? 0.0;
  const dispBias = input.displacementBias ?? 0.0;
  buf[b + 24] = dispScale;
  buf[b + 25] = dispBias;
  const ccNs = input.clearcoatNormalScale;
  const ccPair = typeof ccNs === 'number' ? [ccNs, ccNs] : (ccNs ?? [1.0, 1.0]);
  buf[b + 26] = ccPair[0];
  buf[b + 27] = ccPair[1];
  packWaveETier1TriplanarParallaxScalars(input, buf, b, dispBias);
}

function resolveTier1SlotUvRecordInput(
  input: KernelStandardMaterialInput,
  slot: number,
): ExtendedSlotUvRecordInput | undefined {
  const slotName = canonicalStandardMaterialSlotName(slot);
  const ext = input.extendedMaps?.[slotName];
  const baseUv = input.uvTransform;
  const baseOffset: readonly [number, number] | undefined =
    baseUv !== undefined ? [baseUv[4], baseUv[5]] : undefined;
  const baseScale: readonly [number, number] | undefined =
    baseUv !== undefined ? [baseUv[0], baseUv[3]] : undefined;
  const slot0Flip = slot === 0 && input.flipYBaseColor === true;
  if (ext !== undefined) {
    return {
      texCoord: ext.uvChannel ?? 0,
      flipY: ext.flipY ?? slot0Flip,
      offset: ext.offset ?? baseOffset,
      scale: ext.scale ?? baseScale,
      uvScale: ext.uvScale,
      rotation: ext.rotation,
      scroll: ext.scroll,
    };
  }
  if (baseUv === undefined && !slot0Flip) return undefined;
  return {
    texCoord: 0,
    flipY: slot0Flip,
    offset: baseOffset ?? [0, 0],
    scale: baseScale ?? [1, 1],
  };
}

export function packWaveETier1MaterialParams(
  input: KernelStandardMaterialInput,
  plan: ResolvedMaterialGroup1Plan,
  out?: Float32Array,
): Float32Array {
  const buf =
    out !== undefined && out.length >= plan.totalUboFloats
      ? out
      : new Float32Array(plan.totalUboFloats);
  buf.fill(0);
  packMaterialParams({ ...input, extraParams: undefined }, buf);
  if (plan.tierIndex === 0 || buf.length <= MATERIAL_UBO_FLOATS) {
    return buf;
  }
  const b = MATERIAL_UBO_FLOATS;
  packWaveETier1ShadingLobeScalars(input, buf, b);
  packWaveETier1MappingAndDistanceScalars(input, buf, b);
  const uvBase = b + WAVE_E_TIER1_SCALAR_FLOATS;
  for (let i = 0; i < plan.activeSlots.length; i++) {
    const slot = plan.activeSlots[i] as number;
    const rec = resolveTier1SlotUvRecordInput(input, slot);
    packExtendedSlotUvRecord(buf, uvBase + i * STANDARD_UV_TRANSFORM_STRIDE_FLOATS, rec);
  }
  return buf;
}

export function resolveWaveETier1CustomBindings(
  input: KernelStandardMaterialInput,
  plan: ResolvedMaterialGroup1Plan,
  fallbackTextures: {
    readonly defaultWhiteTexture: TextureId;
    readonly defaultFlatNormalTexture: TextureId;
    readonly defaultLutTexture: TextureId;
    readonly directDfgLutTexture?: TextureId | undefined;
  },
  defaultSamplerId: SamplerId,
  uniqueSamplerIds?: readonly SamplerId[],
): readonly KernelStandardMaterialCustomBinding[] {
  const bindings: KernelStandardMaterialCustomBinding[] = [];
  for (const slot of plan.activeSlots) {
    const binding = plan.textureBindingBySlot.get(slot);
    if (binding === undefined) continue;
    const slotName = canonicalStandardMaterialSlotName(slot);
    const ext = input.extendedMaps?.[slotName];
    const texKey = ext?.textureKey ?? resolveInputSlotTextureKey(input, slot);
    const fallbackTexId =
      slot === StandardMaterialTextureSlot.normal ||
      slot === StandardMaterialTextureSlot.clearcoatNormal
        ? fallbackTextures.defaultFlatNormalTexture
        : slot === StandardMaterialTextureSlot.directDfgLut
          ? (fallbackTextures.directDfgLutTexture ?? fallbackTextures.defaultLutTexture)
          : slot === StandardMaterialTextureSlot.brdfLut
            ? fallbackTextures.defaultLutTexture
            : fallbackTextures.defaultWhiteTexture;
    bindings.push({
      binding,
      kind: 'texture',
      ...(ext?.textureId !== undefined
        ? { textureId: ext.textureId }
        : texKey !== undefined
          ? { textureKey: texKey }
          : { textureId: fallbackTexId }),
    });
  }
  const seenSamplers = new Set<number>();
  for (const slot of plan.activeSlots) {
    const smpBinding = plan.samplerBindingBySlot.get(slot);
    if (smpBinding === undefined || seenSamplers.has(smpBinding)) continue;
    seenSamplers.add(smpBinding);
    const slotName = canonicalStandardMaterialSlotName(slot);
    const ext = input.extendedMaps?.[slotName];
    const firstSmpBinding =
      plan.customMaterialLayout.find((e) => e.kind.startsWith('sampler-'))?.binding ?? 1;
    const smpIdx = smpBinding - firstSmpBinding;
    const smpId = ext?.samplerId ?? uniqueSamplerIds?.[smpIdx] ?? defaultSamplerId;
    const useUniqueId = ext?.sampler !== undefined && uniqueSamplerIds?.[smpIdx] !== undefined;
    bindings.push({
      binding: smpBinding,
      kind: 'sampler',
      ...(!useUniqueId && ext?.samplerKey !== undefined
        ? { samplerKey: ext.samplerKey }
        : { samplerId: smpId }),
    });
  }
  return bindings;
}
