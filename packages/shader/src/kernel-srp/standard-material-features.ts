import {
  StandardMaterialLayer as Layer,
  SHARED_CLEARCOAT_MAP,
} from '../kernel/standard-material-slots.js';
import {
  type KernelShadingModel,
  resolveStandardMaterialSlotIndex,
  StandardMaterialTextureSlot as Slot,
} from './standard-material-contract.js';
import type { StandardMaterialShaderBuildInput } from './standard-material-shader-layout.js';
import type {
  KernelResourceKey,
  KernelStandardMaterialInput,
  KernelUniformFallbackDraw,
} from './types.js';

export function extendedTextureMask(
  maps: StandardMaterialShaderBuildInput['extendedMaps'],
): number {
  let mask = 0;
  if (maps !== undefined) {
    for (const name in maps) {
      if (maps[name] === undefined || !Object.hasOwn(maps, name)) continue;
      const slot = resolveStandardMaterialSlotIndex(name);
      if (slot !== undefined) mask |= 1 << slot;
    }
  }
  return mask;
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

export function resolveInputSlotTextureKey(
  input: KernelStandardMaterialInput,
  slot: number,
): KernelResourceKey | undefined {
  const prop = SLOT_TEXTURE_KEY_PROP[slot];
  if (prop !== undefined && input[prop] !== undefined) {
    return input[prop] as KernelResourceKey;
  }
  if (slot === Slot.baseColor) return input.albedoTextureKey;
  if (slot === Slot.gradientMap) {
    return input.gradientMapKey;
  }
  return undefined;
}

// The five-slot layout aliases bump to normal and independent alpha to AO.
// Keep the semantic slot in the program key. Resource IDs and animated values
// affect bindings and uniforms only.
export function standardForwardTextureMask(
  input: KernelStandardMaterialInput | KernelUniformFallbackDraw,
): number {
  const draw = 'baseColorTexId' in input;
  if (draw && input.standardLayout !== undefined) return input.standardLayout.textureMask;
  let mask = 0;
  if (
    (draw ? input.baseColorTexId : resolveInputSlotTextureKey(input, Slot.baseColor)) !== undefined
  )
    mask |= 1 << Slot.baseColor;
  if ((draw ? input.normalTexId : input.normalTextureKey) !== undefined)
    mask |= 1 << (input.hasBumpMap === true ? Slot.bump : Slot.normal);
  if ((draw ? input.metallicRoughnessTexId : input.metallicRoughnessTextureKey) !== undefined)
    mask |= 1 << Slot.metallicRoughness;
  if ((draw ? input.emissiveTexId : input.emissiveTextureKey) !== undefined)
    mask |= 1 << Slot.emissive;
  if ((draw ? input.occlusionTexId : input.occlusionTextureKey) !== undefined)
    mask |= 1 << (input.hasAlphaTexture === true ? Slot.alpha : Slot.occlusion);
  return mask;
}

// Use the same bindings and legacy aliases as the texture layout. The kernel
// also receives uncooked materials without a program key.
export function kernelLayerTextureMask(input: KernelStandardMaterialInput): number {
  let mask = extendedTextureMask(input.extendedMaps);
  if (input.displacementTextureKey !== undefined) mask |= 1 << Slot.displacement;
  for (let slot: number = Slot.clearcoat; slot <= Slot.matcap; slot++) {
    if (resolveInputSlotTextureKey(input, slot) !== undefined) mask |= 1 << slot;
  }
  return mask;
}

type LayerInput = StandardMaterialShaderBuildInput & {
  readonly anisotropyStrength?: number | undefined;
};

function computeUpperLayerBits(
  input: LayerInput,
  shadingModel: KernelShadingModel,
  mask: number,
): number {
  let bits = 0;
  if (
    shadingModel === 'clear-coat' ||
    input.clearcoatEnabled === true ||
    (input.clearcoat ?? 0) > 0 ||
    (mask &
      ((1 << Slot.clearcoat) | (1 << Slot.clearcoatRoughness) | (1 << Slot.clearcoatNormal))) !==
      0
  ) {
    bits |= Layer.clearcoat;
  }
  const sc = input.sheenColor;
  const hasSheenCol = sc !== undefined && sc[0] + sc[1] + sc[2] > 0;
  if (
    (input.sheen ?? 0) > 0 ||
    hasSheenCol ||
    (mask & ((1 << Slot.sheenColor) | (1 << Slot.sheenRoughness))) !== 0
  )
    bits |= Layer.sheen;
  if (shadingModel === 'cloth' || (input.clothWeight ?? 0) > 0) bits |= 4;
  if (
    Math.abs(input.anisotropy ?? input.anisotropyStrength ?? 0) > 0 ||
    (mask & (1 << Slot.anisotropy)) !== 0
  )
    bits |= Layer.anisotropy;
  return bits;
}

const SUBSURFACE_LAYER_MODELS = new Set<KernelShadingModel>([
  'subsurface',
  'preintegrated-skin',
  'subsurface-profile',
]);

function computeTransmissionAndSubsurfaceBits(
  input: LayerInput,
  shadingModel: KernelShadingModel,
  mask: number,
): number {
  let bits = 0;
  if (
    shadingModel === 'iridescence' ||
    (input.iridescence ?? 0) > 0 ||
    (mask & ((1 << Slot.iridescence) | (1 << Slot.iridescenceThickness))) !== 0
  ) {
    bits |= Layer.iridescence;
  }
  if (
    (input.transmission ?? 0) > 0 ||
    (mask & ((1 << Slot.transmission) | (1 << Slot.thickness))) !== 0
  )
    bits |= 32;
  if (
    shadingModel === 'two-sided-foliage' ||
    input.twoSidedFoliage === true ||
    (input.diffuseTransmission ?? 0) > 0 ||
    (mask & ((1 << Slot.diffuseTransmission) | (1 << Slot.diffuseTransmissionColor))) !== 0
  ) {
    bits |= 64;
  }
  if (
    SUBSURFACE_LAYER_MODELS.has(shadingModel) ||
    (input.subsurfaceScatterMask ?? 0) > 0.1 ||
    (mask & (1 << Slot.scatterMask)) !== 0
  ) {
    bits |= 128;
  }
  return bits;
}

// The program key and the built-in program must agree on the active lobes.
// Scalar-only kernel callers may lack a shading model or a static switch.
export function standardMaterialLayerBits(input: LayerInput, mask: number): number {
  const model = input.shadingModel ?? 'default-lit';
  return (
    computeUpperLayerBits(input, model, mask) |
    computeTransmissionAndSubsurfaceBits(input, model, mask)
  );
}

// Missing transforms inherit the material transform, so omission is only
// equivalent to omission. Distinct descriptors may be equivalent after lowering,
// but the parent must never rely on descriptor identity alone.
function sameUvPair(a: ArrayLike<number> | undefined, b: ArrayLike<number> | undefined): boolean {
  return a?.[0] === b?.[0] && a?.[1] === b?.[1];
}

function canShareCoatLookup(input: StandardMaterialShaderBuildInput): boolean {
  const a = input.extendedMaps?.clearcoatTexture;
  const b = input.extendedMaps?.clearcoatRoughnessTexture;
  if (!a || !b || (a.textureKey === undefined && a.textureId === undefined)) return false;
  if (
    input.slotSamplers?.some(
      ({ slot }) => slot === 'clearcoatTexture' || slot === 'clearcoatRoughnessTexture',
    )
  )
    return false;
  return (
    a.textureKey === b.textureKey &&
    a.textureId === b.textureId &&
    a.samplerKey === b.samplerKey &&
    a.samplerId === b.samplerId &&
    a.sampler === b.sampler &&
    a.uvChannel === b.uvChannel &&
    a.flipY === b.flipY &&
    a.rotation === b.rotation &&
    sameUvPair(a.offset, b.offset) &&
    sameUvPair(a.scale, b.scale) &&
    sameUvPair(a.uvScale, b.uvScale) &&
    sameUvPair(a.scroll, b.scroll)
  );
}

export function computeShaderFeatureBits(
  input: StandardMaterialShaderBuildInput,
  mask: number,
): number {
  const hasDispTex = (mask & (1 << Slot.displacement)) !== 0;
  let bits = 0;
  if (input.triplanar) bits |= 1;
  if (input.parallax || (input.displacementMode === 1 && hasDispTex)) bits |= 2;
  if (input.normalMapSpace === 'object') bits |= 4;
  if (input.displacementMode === 0 && hasDispTex) bits |= 8;
  if ((input.surfaceModuleWgsl?.length ?? 0) > 0) bits |= 16;
  if (input.msaaCentroid === true) bits |= 32;
  if (input.thinTranslucentStage === 'filter') bits |= 64;
  if (input.thinTranslucentStage === 'radiance') bits |= 128;
  const coat = (1 << Slot.clearcoat) | (1 << Slot.clearcoatRoughness);
  if ((mask & coat) === coat && canShareCoatLookup(input)) bits |= SHARED_CLEARCOAT_MAP;
  return bits;
}

export const DEFERRED_ELIGIBLE_MODELS: ReadonlySet<KernelShadingModel> =
  new Set<KernelShadingModel>([
    'default-lit',
    'standard',
    'lambert',
    'clear-coat',
    'subsurface',
    'preintegrated-skin',
    'subsurface-profile',
    'two-sided-foliage',
  ]);

// The base GBuffer encodes clearcoat, foliage and subsurface data, but has no slots
// for sheen, cloth, anisotropy, iridescence or transmission.
export const FORWARD_ONLY_LAYERS = 2 | 4 | 8 | 16 | 32;

const FORWARD_ONLY_TEXTURES =
  (1 << Slot.gradientMap) | (1 << Slot.matcap) | (1 << Slot.clearcoatNormal);

export function supportsStandardGBuffer(
  model: KernelShadingModel,
  layerBits: number,
  textureMask: number,
): boolean {
  // Compact and Full GBuffer customData slots are shared between clearcoat, foliage,
  // and subsurface data. Route combinations with clearcoat to Forward-in-Deferred so
  // the clearcoat layer is never silently discarded.
  const hasClearcoatConflict =
    (layerBits & Layer.clearcoat) !== 0 &&
    (model === 'subsurface' ||
      model === 'preintegrated-skin' ||
      model === 'subsurface-profile' ||
      model === 'two-sided-foliage' ||
      (layerBits & (64 | 128)) !== 0);
  return (
    DEFERRED_ELIGIBLE_MODELS.has(model) &&
    (layerBits & FORWARD_ONLY_LAYERS) === 0 &&
    (textureMask & FORWARD_ONLY_TEXTURES) === 0 &&
    !hasClearcoatConflict
  );
}

// The packed transparency bit controls aerial perspective and output alpha.
// Additive output is independent of cutout coverage and its companion passes.
export function usesTransparentOutput(
  input: Pick<KernelStandardMaterialInput, 'transparent' | 'alphaMode' | 'additive'>,
): boolean {
  return input.transparent === true || input.alphaMode === 'blend' || input.additive === true;
}

// One common output recipe per existing parent. All exceptional combinations
// share the general recipe. Ignore normal/height, flatness and unused channel
// bits here because the texture layout and normal source already own them.
export function usesDefaultOpaqueInputs(
  value: KernelStandardMaterialInput | KernelUniformFallbackDraw,
): boolean {
  return (
    value.vertexColors !== true &&
    value.flipYBaseColor !== true &&
    value.mirroredFrontFace !== true &&
    value.fog !== false &&
    value.premultipliedAlpha !== true &&
    value.toneMapped !== false &&
    value.hasAlphaTexture !== true &&
    value.unlit !== true &&
    value.additive !== true &&
    value.transparent !== true &&
    value.alphaHash !== true &&
    value.blendMode !== 'premultiplied' &&
    value.blendMode !== 'additive' &&
    !('masked' in value && value.masked === true) &&
    !('noBlending' in value && value.noBlending === true)
  );
}

// Opaque output and the active BRDF layers are independent decisions.
// Shared and custom programs have no built-in layout proof.
export function usesDefaultUniformOpaqueInputs(draw: KernelUniformFallbackDraw): boolean {
  return (
    (draw.uniformStandardOnly === true || draw.uniformLayers !== undefined) &&
    usesDefaultOpaqueInputs(draw)
  );
}

// A zero factor stays zero even with a packed metallic/roughness map.
// Generic programs and arbitrary surface code cannot make that promise.
export function usesNonMetalPbr(standardOnly: boolean, metallic: number | undefined): boolean {
  return standardOnly && metallic === 0;
}

export function canUseStandardOpaquePbr(input: KernelStandardMaterialInput): boolean {
  const model = input.shadingModel ?? 'default-lit';
  if (input.unlit === true || (model !== 'default-lit' && model !== 'standard')) return false;
  const mask = kernelLayerTextureMask(input);
  return (
    (mask & FORWARD_ONLY_TEXTURES) === 0 &&
    standardMaterialLayerBits(input, mask) === 0 &&
    computeShaderFeatureBits(input, mask) === 0
  );
}

/** Opaque routing only. A Deferred frame draws non-GBuffer writers after its lighting resolve. */
export function needsForwardInDeferred(input: KernelStandardMaterialInput): boolean {
  if (input.forwardOnlyInDeferred === true || input.unlit === true) return true;
  const mask = kernelLayerTextureMask(input);
  const layers = standardMaterialLayerBits(input, mask);
  // Explicit custom writers may supply texture handling themselves.
  if (
    !supportsStandardGBuffer(
      input.shadingModel ?? 'default-lit',
      layers,
      input.customDeferredGbufferShaderKey === undefined ? mask : 0,
    )
  )
    return true;
  if (input.customDeferredGbufferShaderKey !== undefined) return false;
  return (
    input.customShaderKey !== undefined ||
    (input.surfaceModuleWgsl !== undefined &&
      /\bfn\s+finish_surface\s*\(/.test(input.surfaceModuleWgsl))
  );
}
