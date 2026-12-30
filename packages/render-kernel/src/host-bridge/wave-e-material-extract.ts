import type {
  KernelResourceKey,
  KernelStandardMaterialInput,
} from '@forgeax/engine-shader/kernel-frame';
import {
  buildTier1CustomMaterialLayout,
  type CanonicalMaterialTextureSlotName,
  DEFAULT_MATERIAL_SAMPLER_MAX_ANISOTROPY,
  packTier1UvTransformSlot,
  resolveSceneGroup2FragmentSampledTextureCount,
  resolveStandardMaterialTextureTier,
} from '@forgeax/engine-shader/kernel-frame';
import type { AssetHandle, MaterialAsset, MaterialValue } from '@forgeax/engine-types';
import type { KernelSamplerDesc } from '../contract.js';
import { extractMaterialSubsurface } from './scene-helpers.js';

const WEBGPU_MIN_SAMPLED_TEXTURES_PER_SHADER_STAGE = 16;

export const TEXTURE_SLOT_TRANSMISSION = 21;
export type WaveETransmissionTextureKeyField = {
  readonly transmissionTextureKey?: KernelResourceKey;
};

export const CANONICAL_EXTENDED_TEXTURE_SLOTS = [
  'baseColorTexture',
  'normalTexture',
  'metallicRoughnessTexture',
  'emissiveTexture',
  'occlusionTexture',
  'metallicTexture',
  'roughnessTexture',
  'alphaTexture',
  'bumpTexture',
  'displacementTexture',
  'lightMapTexture',
  'clearcoatTexture',
  'clearcoatRoughnessTexture',
  'clearcoatNormalTexture',
  'sheenColorTexture',
  'sheenRoughnessTexture',
  'iridescenceTexture',
  'iridescenceThicknessTexture',
  'anisotropyTexture',
  'specularTexture',
  'specularColorTexture',
  'transmissionTexture',
  'thicknessTexture',
  'diffuseTransmissionTexture',
  'diffuseTransmissionColorTexture',
  'scatterMaskTexture',
  'gradientMap',
  'matcapTexture',
] as const;

export interface ExtendedTextureSlotBinding {
  readonly textureKey: KernelResourceKey;
  readonly samplerKey?: KernelResourceKey | undefined;
  readonly sampler?: KernelSamplerDesc | undefined;
  readonly uvChannel: number;
  readonly offset: readonly [number, number];
  readonly scale: readonly [number, number];
  readonly rotation: number;
  readonly scroll: readonly [number, number];
  readonly flipY: boolean;
  readonly rawHandle?: number | undefined;
  readonly rawSamplerHandle?: number | undefined;
}

export interface MaterialResourceBudgetExceededError extends Error {
  readonly code: 'material-resource-budget-exceeded';
  readonly requiredTextures: number;
  readonly maxSampledTexturesPerShaderStage: number;
}

export function createMaterialBudgetExceededError(
  requiredTextures: number,
  limit: number,
): MaterialResourceBudgetExceededError {
  const err = new Error(
    `material-resource-budget-exceeded: material requires ${requiredTextures} sampled textures per stage (limit ${limit})`,
  ) as MaterialResourceBudgetExceededError;
  Object.assign(err, {
    code: 'material-resource-budget-exceeded' as const,
    requiredTextures,
    maxSampledTexturesPerShaderStage: limit,
  });
  return err;
}

export function checkMaterialSampledTextureStageBudget(
  activeMaterialTextureCount: number,
  group2SceneTextureCount = 4,
  deviceLimit = 64,
): void {
  const total = activeMaterialTextureCount + group2SceneTextureCount;
  if (total > deviceLimit) {
    throw createMaterialBudgetExceededError(total, deviceLimit);
  }
}

function readNum(v: MaterialValue | null | undefined, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function readRgb(
  v: MaterialValue | null | undefined,
  fallback: readonly [number, number, number],
): readonly [number, number, number] {
  if (v !== null && v !== undefined && typeof v === 'object' && 'length' in v) {
    const a = v as ArrayLike<number>;
    if (a.length >= 3) return [Number(a[0] ?? 0), Number(a[1] ?? 0), Number(a[2] ?? 0)];
  }
  return fallback;
}

export function resolveAlphaModeSemantic(
  alphaModeNum: number,
): 'preserve' | 'opaque' | 'premultiplied' {
  if (alphaModeNum === 1) return 'opaque';
  if (alphaModeNum === 2) return 'premultiplied';
  return 'preserve';
}

export function isMultiplicativeBlendState(
  blend:
    | { readonly color?: { readonly srcFactor?: unknown; readonly dstFactor?: unknown } }
    | null
    | undefined,
): boolean {
  if (blend === null || blend === undefined || typeof blend !== 'object') return false;
  const c = blend.color;
  return (
    (c?.srcFactor === 'zero' && c?.dstFactor === 'src') ||
    (c?.srcFactor === 'dst' && c?.dstFactor === 'zero')
  );
}

const SWITCH_MODEL_ORDER: readonly (readonly [string, string])[] = [
  ['hair', 'hair'],
  ['eye', 'eye'],
  ['thinTranslucent', 'thin-translucent'],
  ['preintegratedSkin', 'preintegrated-skin'],
  ['subsurface', 'subsurface'],
  ['subsurfaceDiffusion', 'subsurface-profile'],
  ['twoSidedFoliage', 'two-sided-foliage'],
  ['cloth', 'cloth'],
  ['clearcoat', 'clear-coat'],
];

export function resolveShadingModelFromAsset(asset: MaterialAsset, unlit: boolean): string {
  if (unlit) {
    return readNum(asset.values?.shading, 0) === 2 ? 'matcap' : 'unlit';
  }
  const explicit = (asset as { readonly shadingModel?: unknown }).shadingModel;
  if (typeof explicit === 'string' && explicit.length > 0) return explicit;
  const sw = (asset as { readonly staticSwitches?: Record<string, unknown> }).staticSwitches;
  for (let i = 0; i < SWITCH_MODEL_ORDER.length; i++) {
    const pair = SWITCH_MODEL_ORDER[i];
    if (pair !== undefined && sw?.[pair[0]] === true) return pair[1];
  }
  const passes = 'passes' in asset ? asset.passes : undefined;
  const pass0Tags = passes?.[0]?.renderState?.tags as Readonly<Record<string, unknown>> | undefined;
  if (pass0Tags?.ThinTranslucent !== undefined || asset.values?.transmittanceColor !== undefined) {
    return 'thin-translucent';
  }
  return 'default-lit';
}

interface ParsedCoordMeta {
  readonly uvChannel: number;
  readonly offset: readonly [number, number];
  readonly scale: readonly [number, number];
  readonly rotation: number;
  readonly scroll: readonly [number, number];
  readonly flipY: boolean;
  readonly rawHandle: number | undefined;
  readonly rawSamplerHandle: number | undefined;
}

function readTextureCoordsObject(obj: Record<string, unknown>): ParsedCoordMeta {
  const coords = obj.coordinates as
    | {
        readonly set?: number;
        readonly flipY?: boolean;
        readonly transform?: {
          readonly offset?: readonly [number, number];
          readonly scale?: readonly [number, number];
          readonly rotation?: number;
          readonly scroll?: readonly [number, number];
        };
      }
    | undefined;
  const xf = coords?.transform;
  const rawSet = typeof coords?.set === 'number' ? Math.trunc(coords.set) : 0;
  return {
    uvChannel: Math.max(0, Math.min(7, rawSet)),
    offset: [xf?.offset?.[0] ?? 0, xf?.offset?.[1] ?? 0],
    scale: [xf?.scale?.[0] ?? 1, xf?.scale?.[1] ?? 1],
    rotation: xf?.rotation ?? 0,
    scroll: [xf?.scroll?.[0] ?? 0, xf?.scroll?.[1] ?? 0],
    flipY: coords?.flipY === true,
    rawHandle: typeof obj.texture === 'number' && obj.texture > 0 ? obj.texture : undefined,
    rawSamplerHandle: typeof obj.sampler === 'number' && obj.sampler > 0 ? obj.sampler : undefined,
  };
}

function readTextureCoords(val: MaterialValue | null | undefined): ParsedCoordMeta {
  if (typeof val === 'number' && val > 0) {
    return {
      uvChannel: 0,
      offset: [0, 0],
      scale: [1, 1],
      rotation: 0,
      scroll: [0, 0],
      flipY: false,
      rawHandle: val,
      rawSamplerHandle: undefined,
    };
  }
  if (val !== null && val !== undefined && typeof val === 'object') {
    return readTextureCoordsObject(val as unknown as Record<string, unknown>);
  }
  return {
    uvChannel: 0,
    offset: [0, 0],
    scale: [1, 1],
    rotation: 0,
    scroll: [0, 0],
    flipY: false,
    rawHandle: undefined,
    rawSamplerHandle: undefined,
  };
}

function hasNonIdentityTransformOrScroll(meta: ParsedCoordMeta): boolean {
  return (
    meta.offset[0] !== 0 ||
    meta.offset[1] !== 0 ||
    meta.scale[0] !== 1 ||
    meta.scale[1] !== 1 ||
    meta.rotation !== 0 ||
    meta.scroll[0] !== 0 ||
    meta.scroll[1] !== 0
  );
}

function canShareOrmOcclusion(
  mr: ExtendedTextureSlotBinding | undefined,
  occ: ExtendedTextureSlotBinding | undefined,
): boolean {
  if (mr === undefined || occ === undefined) return false;
  const sameTransform =
    mr.offset[0] === occ.offset[0] &&
    mr.offset[1] === occ.offset[1] &&
    mr.scale[0] === occ.scale[0] &&
    mr.scale[1] === occ.scale[1] &&
    mr.rotation === occ.rotation;
  return (
    sameTransform &&
    mr.textureKey === occ.textureKey &&
    mr.samplerKey === occ.samplerKey &&
    mr.uvChannel === occ.uvChannel &&
    mr.flipY === occ.flipY
  );
}

function packActiveSlotUvTail(
  activeSlots: readonly number[],
  extendedMaps: Readonly<Record<string, ExtendedTextureSlotBinding>>,
): Float32Array {
  const uvTail = new Float32Array(Math.max(1, activeSlots.length) * 12);
  for (let i = 0; i < activeSlots.length; i++) {
    const slotIdx = activeSlots[i];
    const name = slotIdx === undefined ? undefined : CANONICAL_EXTENDED_TEXTURE_SLOTS[slotIdx];
    const b = name === undefined ? undefined : extendedMaps[name];
    if (b === undefined) continue;
    const c = Math.cos(b.rotation);
    const s = Math.sin(b.rotation);
    packTier1UvTransformSlot(
      uvTail,
      i * 12,
      [b.scale[0] * c, b.scale[0] * s, -b.scale[1] * s, b.scale[1] * c],
      b.offset,
      b.scroll,
      b.uvChannel,
      b.flipY,
    );
  }
  return uvTail;
}

function collectSingleSlotBinding(
  idx: number,
  slotName: CanonicalMaterialTextureSlotName,
  values: Readonly<Record<string, MaterialValue | null | undefined>>,
  resolveTex: (val: MaterialValue | null | undefined) => KernelResourceKey | undefined,
  resolveSampler: (
    handle: AssetHandle | undefined,
    texKey: KernelResourceKey,
  ) =>
    | {
        readonly key?: KernelResourceKey | undefined;
        readonly desc?: KernelSamplerDesc | undefined;
      }
    | undefined,
  defaultAnisoSamplerKey: KernelResourceKey | undefined,
):
  | {
      readonly binding: ExtendedTextureSlotBinding;
      readonly keyProp: string;
      readonly hasTransform: boolean;
      readonly maskBit: number;
      readonly flipBit: number;
    }
  | undefined {
  const rawVal =
    slotName === 'displacementTexture'
      ? (values.displacementTexture ?? values.heightTexture)
      : values[slotName];
  const texKey = resolveTex(rawVal);
  if (texKey === undefined) return undefined;
  const meta = readTextureCoords(rawVal);
  const resolvedSmp = resolveSampler(
    meta.rawSamplerHandle as unknown as AssetHandle | undefined,
    texKey,
  );
  const smpKey = resolvedSmp?.key ?? defaultAnisoSamplerKey;
  const bit = idx < 30 ? 1 << idx : 0;
  return {
    binding: {
      textureKey: texKey,
      ...(smpKey === undefined ? {} : { samplerKey: smpKey }),
      ...(resolvedSmp?.desc === undefined ? {} : { sampler: resolvedSmp.desc }),
      uvChannel: meta.uvChannel,
      offset: meta.offset,
      scale: meta.scale,
      rotation: meta.rotation,
      scroll: meta.scroll,
      flipY: meta.flipY,
      rawHandle: meta.rawHandle,
      rawSamplerHandle: meta.rawSamplerHandle,
    },
    keyProp: slotName.endsWith('Texture') ? `${slotName}Key` : `${slotName}TextureKey`,
    hasTransform: hasNonIdentityTransformOrScroll(meta),
    maskBit: bit,
    flipBit: meta.flipY ? bit : 0,
  };
}

export function extractWaveETextureSlots(
  values: Readonly<Record<string, MaterialValue | null | undefined>>,
  resolveTex: (val: MaterialValue | null | undefined) => KernelResourceKey | undefined,
  resolveSampler: (
    handle: AssetHandle | undefined,
    texKey: KernelResourceKey,
  ) =>
    | KernelResourceKey
    | {
        readonly key?: KernelResourceKey | undefined;
        readonly desc?: KernelSamplerDesc | undefined;
      }
    | undefined,
  defaultAnisoSamplerKey: KernelResourceKey | undefined,
  maxSampledTexturesLimit?: number,
): Record<string, unknown> {
  const extendedMaps: Record<string, ExtendedTextureSlotBinding> = {};
  const slotKeyFields: Record<string, KernelResourceKey> = {};
  let rawMask = 0;
  let flipYSlotMask = 0;
  let usesExtendedUv = false;
  let usesTransform = false;
  const distinctSamplers = new Set<string>();

  for (let idx = 0; idx < CANONICAL_EXTENDED_TEXTURE_SLOTS.length; idx++) {
    const slotName = CANONICAL_EXTENDED_TEXTURE_SLOTS[idx];
    if (slotName === undefined) continue;
    const item = collectSingleSlotBinding(
      idx,
      slotName,
      values,
      resolveTex,
      (h, tk) => {
        const r = resolveSampler(h, tk);
        return typeof r === 'object' && r !== null ? r : r !== undefined ? { key: r } : undefined;
      },
      defaultAnisoSamplerKey,
    );
    if (item === undefined) continue;
    if (item.binding.samplerKey !== undefined)
      distinctSamplers.add(String(item.binding.samplerKey));
    if (item.binding.uvChannel > 0) usesExtendedUv = true;
    if (item.hasTransform) usesTransform = true;
    rawMask |= item.maskBit;
    flipYSlotMask |= item.flipBit;
    extendedMaps[slotName] = item.binding;
    slotKeyFields[item.keyProp] = item.binding.textureKey;
  }

  const standardReusesOcclusionFromMR = canShareOrmOcclusion(
    extendedMaps.metallicRoughnessTexture,
    extendedMaps.occlusionTexture,
  );
  const tierRes = resolveStandardMaterialTextureTier(rawMask >>> 0, standardReusesOcclusionFromMR);
  const effectiveLimit =
    maxSampledTexturesLimit ?? Math.max(64, WEBGPU_MIN_SAMPLED_TEXTURES_PER_SHADER_STAGE);
  const group2SceneTextureCount = resolveSceneGroup2FragmentSampledTextureCount({
    maxSampledTexturesPerShaderStage: effectiveLimit,
  });
  checkMaterialSampledTextureStageBudget(
    tierRes.activeMaterialSlots.length,
    group2SceneTextureCount,
    effectiveLimit,
  );
  const effectiveTier =
    tierRes.tier === 'tier1' || distinctSamplers.size > 1 || usesTransform || usesExtendedUv
      ? 'tier1'
      : 'tier0';

  return {
    ...slotKeyFields,
    extendedMaps,
    flipYSlotMask: flipYSlotMask >>> 0,
    standardReusesOcclusionFromMR,
    materialTextureTier: effectiveTier,
    ...(effectiveTier === 'tier1'
      ? {
          tier1CustomMaterialLayout: buildTier1CustomMaterialLayout(
            tierRes.activeMaterialSlots,
            effectiveLimit,
            group2SceneTextureCount,
          ),
        }
      : {}),
    tier1UvTransformFloats: packActiveSlotUvTail(tierRes.activeMaterialSlots, extendedMaps),
  };
}

export function buildDefaultAnisotropicSamplerDesc(): KernelSamplerDesc {
  return {
    magFilter: 'linear',
    minFilter: 'linear',
    mipmapFilter: 'linear',
    addressModeU: 'repeat',
    addressModeV: 'repeat',
    addressModeW: 'repeat',
    maxAnisotropy: DEFAULT_MATERIAL_SAMPLER_MAX_ANISOTROPY,
  };
}

function resolveThinTranslucentStage(
  asset: MaterialAsset,
  shadingModel: string,
  passIndex: number,
): { readonly stage: 'filter' | 'radiance' | undefined; readonly multBlend: boolean } {
  const passes = 'passes' in asset ? asset.passes : undefined;
  const pass = passes?.[passIndex] ?? passes?.[0];
  const tags = pass?.renderState?.tags as Readonly<Record<string, unknown>> | undefined;
  const tagVal = tags?.ThinTranslucent;
  let stage: 'filter' | 'radiance' | undefined;
  if (tagVal === 'filter' || tagVal === 'radiance') {
    stage = tagVal;
  } else if (shadingModel === 'thin-translucent') {
    stage = passIndex === 0 ? 'filter' : 'radiance';
  }
  return {
    stage,
    multBlend: isMultiplicativeBlendState(pass?.renderState?.blend as never),
  };
}

function extractSubsurfaceAndFoliageFields(
  asset: MaterialAsset,
  values: Readonly<Record<string, MaterialValue | null | undefined>>,
  sw: Readonly<Record<string, unknown>> | undefined,
  shadingModel: string,
  resolveCompactSubsurfaceProfileId?: (key: number) => number,
): Record<string, unknown> {
  const out: Record<string, unknown> = { shadingModel };
  if (sw?.clearcoat === true) out.clearcoatEnabled = true;
  if (sw?.twoSidedFoliage === true || shadingModel === 'two-sided-foliage') {
    out.twoSidedFoliage = true;
  }
  if (sw?.specularAa === false) out.specularAa = false;
  if (sw?.mobileBrdf === true) out.mobileBrdf = true;
  if (sw?.environmentBrdfApprox === false) out.environmentBrdfApprox = false;
  if (sw?.directMultiscattering !== false && readNum(values.directMultiscatteringLut, 0) > 0.5) {
    out.directMultiscatteringLut = true;
  }
  if (values.clothWeight !== undefined) {
    out.clothWeight = readNum(values.clothWeight, 0);
  }
  if (values.subsurfaceColor !== undefined) {
    out.subsurfaceColor = readRgb(values.subsurfaceColor, [1, 1, 1]);
  }
  if (values.subsurfaceOpacity !== undefined && values.subsurfaceOpacity !== null) {
    out.subsurfaceOpacity = readNum(values.subsurfaceOpacity, 0.35);
  }
  const sssParsed = extractMaterialSubsurface(asset);
  if (sssParsed !== undefined) {
    out.compactSubsurfaceProfileId = resolveCompactSubsurfaceProfileId?.(sssParsed.key) ?? 1;
  }
  const dt = readNum(values.diffuseTransmission, 0);
  if (dt > 0) {
    out.diffuseTransmission = dt;
    out.diffuseTransmissionColor = readRgb(values.diffuseTransmissionColor, [1, 1, 1]);
  }
  return out;
}

function extractHairEyeAndThinFields(
  asset: MaterialAsset,
  values: Readonly<Record<string, MaterialValue | null | undefined>>,
  shadingModel: string,
  passIndex: number,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (values.backlit !== undefined) out.hairBacklit = readNum(values.backlit, 0);
  const iris = values.irisRegion as ArrayLike<number> | undefined;
  if (iris !== undefined && iris.length >= 3) {
    out.eyeIrisRegion = [
      Number(iris[0] ?? 0.5),
      Number(iris[1] ?? 0.5),
      Number(iris[2] ?? 0.2),
    ] as const;
  }
  if (values.irisDepth !== undefined) out.eyeIrisDepth = readNum(values.irisDepth, 0);
  const thin = resolveThinTranslucentStage(asset, shadingModel, passIndex);
  if (thin.stage !== undefined) {
    out.thinTranslucentStage = thin.stage;
    out.thinTransmittanceColor = readRgb(values.transmittanceColor, [0.5, 0.5, 0.5]);
    out.thinSurfaceCoverage = readNum(values.surfaceCoverage, 1);
    out.thinCoatingOpacity = readNum(values.coatingOpacity, 0);
  }
  if (thin.multBlend) {
    out.multiplicativeBlend = true;
    out.blendMode = 'multiply';
  }
  return out;
}

function extractCoatSheenIridescenceFields(
  values: Readonly<Record<string, MaterialValue | null | undefined>>,
  sw: Readonly<Record<string, unknown>> | undefined,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const clearcoat = readNum(values.clearcoat, 0);
  if (clearcoat > 0 || sw?.clearcoat === true) {
    out.clearcoat = clearcoat;
    out.clearcoatRoughness = readNum(values.clearcoatRoughness, 0);
    out.clearcoatNormalScale = readNum(values.clearcoatNormalScale, 1);
  }
  const sheenColor = readRgb(values.sheenColor, [0, 0, 0]);
  if (sw?.sheen === true || sheenColor[0] > 0 || sheenColor[1] > 0 || sheenColor[2] > 0) {
    out.sheen = 1;
    out.sheenColor = sheenColor;
    out.sheenRoughness = readNum(values.sheenRoughness, 1);
  }
  const iridescence = readNum(values.iridescence, 0);
  if (iridescence > 0) {
    out.iridescence = iridescence;
    out.iridescenceIor = readNum(values.iridescenceIor, 1.3);
    out.iridescenceThicknessMin = readNum(
      values.iridescenceThicknessMinimum ?? values.iridescenceThicknessMin,
      100,
    );
    out.iridescenceThicknessMax = readNum(
      values.iridescenceThicknessMaximum ?? values.iridescenceThicknessMax,
      400,
    );
  }
  return out;
}

function extractTransAnisoSpecularFields(
  values: Readonly<Record<string, MaterialValue | null | undefined>>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const ior = readNum(values.ior, 1.5);
  if (ior !== 1.5) out.ior = ior;
  const transmission = readNum(values.transmission, 0);
  if (transmission > 0) out.transmission = transmission;
  const thickness = readNum(values.thickness, 0);
  if (thickness > 0) out.thickness = thickness;
  const attenCol = readRgb(values.attenuationColor, [1, 1, 1]);
  if (attenCol[0] !== 1 || attenCol[1] !== 1 || attenCol[2] !== 1) {
    out.attenuationColor = attenCol;
  }
  const attenDist = readNum(values.attenuationDistance, Number.POSITIVE_INFINITY);
  if (Number.isFinite(attenDist) && attenDist > 0) out.attenuationDistance = attenDist;
  const dispersion = readNum(values.dispersion, 0);
  if (dispersion > 0) out.dispersion = dispersion;
  const anisoSigned = readNum(values.anisotropyStrength ?? values.anisotropy, 0);
  if (anisoSigned !== 0) {
    out.anisotropy = Math.abs(anisoSigned);
    out.anisotropyStrength = anisoSigned;
    out.anisotropyRotation = readNum(values.anisotropyRotation, 0);
  }
  const specInt = readNum(values.specular ?? values.specularIntensity, 1);
  if (specInt !== 1) out.specularIntensity = specInt;
  const specCol = readRgb(values.specularColor, [1, 1, 1]);
  if (specCol[0] !== 1 || specCol[1] !== 1 || specCol[2] !== 1) out.specularColor = specCol;
  const envInt = readNum(values.envMapIntensity, 1);
  if (envInt !== 1) out.envMapIntensity = envInt;
  return out;
}

function extractDetailAndCoverageFields(
  values: Readonly<Record<string, MaterialValue | null | undefined>>,
  sw: Readonly<Record<string, unknown>> | undefined,
): Record<string, unknown> {
  const out: Record<string, unknown> = {
    alphaModeSemantic: resolveAlphaModeSemantic(readNum(values.alphaMode, 0)),
    shadowAlphaMode: readNum(values.shadowAlphaMode, 0) > 0.5 ? 'texture' : 'default',
  };
  const shape = values.profileShapeMm as ArrayLike<number> | undefined;
  const scatterMask = readNum(values.scatterMask, 0);
  if (
    shape !== undefined &&
    shape.length >= 3 &&
    (scatterMask > 0 || values.scatterMaskTexture !== undefined)
  ) {
    out.subsurfaceProfileMm = [
      Number(shape[0]) || 0,
      Number(shape[1]) || 0,
      Number(shape[2]) || 0,
    ] as const;
    out.subsurfaceScatterMask = scatterMask;
  }
  if (values.bumpTexture !== undefined) {
    out.hasBumpMap = true;
    out.bumpScale = readNum(values.bumpScale, 1);
  }
  if (values.alphaTexture !== undefined) {
    out.hasAlphaTexture = true;
    out.alphaTextureChannel = Math.max(0, Math.min(3, Math.round(readNum(values.alphaChannel, 1))));
  }
  if (values.displacementTexture !== undefined) {
    const dispMode = readNum(values.displacementMode, 0) === 1 ? 1 : 0;
    const dispScale = readNum(values.displacementScale, 1);
    const dispBias = readNum(values.displacementBias, 0);
    out.displacementMode = dispMode;
    out.displacementScale = dispScale;
    out.displacementBias = dispBias;
    if (dispMode === 1 && (Math.abs(dispScale) > 1e-8 || Math.abs(dispBias) > 1e-8)) {
      out.parallax = { scale: dispScale, bias: dispBias };
    }
  }
  applyCoverageAndSpaceSwitchFlags(out, values, sw);
  return out;
}

function readBoolSwitchOrValue(
  values: Readonly<Record<string, MaterialValue | null | undefined>>,
  sw: Readonly<Record<string, unknown>> | undefined,
  key: string,
): boolean {
  return sw?.[key] === true || (values[key] as unknown) === true || readNum(values[key], 0) > 0.5;
}

function applyCoverageAndSpaceSwitchFlags(
  out: Record<string, unknown>,
  values: Readonly<Record<string, MaterialValue | null | undefined>>,
  sw: Readonly<Record<string, unknown>> | undefined,
): void {
  if (readNum(values.normalMapSpace, 0) >= 0.5) out.normalMapSpace = 'object';
  if (readBoolSwitchOrValue(values, sw, 'alphaHash')) out.alphaHash = true;
  if (readBoolSwitchOrValue(values, sw, 'alphaToCoverage')) out.alphaToCoverage = true;
  if (readBoolSwitchOrValue(values, undefined, 'vertexColors')) out.vertexColors = true;
  if (values.twoSidedNormalFlip !== undefined && readNum(values.twoSidedNormalFlip, 1) < 0.5) {
    out.twoSidedNormalFlip = false;
  }
}

export function extractWaveEPhysicalAndSwitchFields(
  asset: MaterialAsset,
  values: Readonly<Record<string, MaterialValue | null | undefined>>,
  unlit: boolean,
  passIndex: number,
  resolveCompactSubsurfaceProfileId?: (key: number) => number,
): Partial<KernelStandardMaterialInput> {
  const sw = (asset as { readonly staticSwitches?: Record<string, unknown> }).staticSwitches;
  const shadingModel = resolveShadingModelFromAsset(asset, unlit);
  return {
    ...extractSubsurfaceAndFoliageFields(
      asset,
      values,
      sw,
      shadingModel,
      resolveCompactSubsurfaceProfileId,
    ),
    ...extractHairEyeAndThinFields(asset, values, shadingModel, passIndex),
    ...extractCoatSheenIridescenceFields(values, sw),
    ...extractTransAnisoSpecularFields(values),
    ...extractDetailAndCoverageFields(values, sw),
  } as Partial<KernelStandardMaterialInput>;
}

export function resolveVariantFallbackOcclusionKey(
  customShaderKey: KernelResourceKey | undefined,
  values: Readonly<Record<string, MaterialValue | null | undefined>>,
  resolveTex: (val: MaterialValue | null | undefined) => KernelResourceKey | undefined,
): KernelResourceKey | undefined {
  const explicitOcc = resolveTex(values.occlusionTexture);
  if (explicitOcc !== undefined) return explicitOcc;
  if (customShaderKey === undefined || !String(customShaderKey).startsWith('ecs.variant:')) {
    return undefined;
  }
  const usesVertexDisp =
    readNum(values.displacementMode, 0) === 0 && values.displacementTexture !== undefined;
  return resolveTex(
    (usesVertexDisp ? undefined : values.displacementTexture) ??
      values.heightTexture ??
      values.diffuseTransmissionTexture,
  );
}

export function isLegacyFiveSlotMaterialInput(
  rawMatKey: number,
  baseInput: KernelStandardMaterialInput | undefined,
): boolean {
  // A standard unlit mesh uses the same split color stream as a lit mesh.
  // Only a fallback or an authored five-slot program needs a packed companion.
  if (rawMatKey <= 0 || baseInput === undefined) return true;
  return (
    baseInput.customShaderKey !== undefined &&
    !String(baseInput.customShaderKey).startsWith('__wave_e_')
  );
}

export function isMaskedOrHashedMaterial(
  sw: Readonly<Record<string, unknown>> | undefined,
  vals: Record<string, unknown>,
  alphaMode: unknown,
): boolean {
  const hashed =
    sw?.alphaHash === true ||
    vals.alphaHash === true ||
    (typeof vals.alphaHash === 'number' && vals.alphaHash > 0.5);
  const clipped =
    sw?.alphaClipping === true ||
    alphaMode === 'mask' ||
    (typeof vals.alphaCutoff === 'number' && vals.alphaCutoff > 0);
  return hashed || clipped;
}
