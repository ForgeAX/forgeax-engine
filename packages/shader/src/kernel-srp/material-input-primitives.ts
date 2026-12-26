import type { SamplerId, TextureId } from './kernel-primitives.js';
import {
  canUseStandardOpaquePbr,
  needsForwardInDeferred,
  standardForwardTextureMask,
  usesDefaultOpaqueInputs,
  usesNonMetalPbr,
} from './standard-material-features.js';
import { collectExtendedMapSlotsFromMaterialInput } from './standard-material-shader.js';
import {
  type CachedMaterialRecord,
  customBindingsEqual,
  isPureOpaqueStandardMaterial,
  lookupOptionalTexture,
} from './standard-renderer-resources.js';
import type {
  KernelResourceKey,
  KernelStandardCustomShaderOptions,
  KernelStandardMaterialInput,
} from './types.js';
import { uniformMaterialLayersChanged } from './uniform-material-layers.js';

export function supportsSplitUpload(
  supportsScene4Bgl: boolean,
  supportsSplitStreams?: boolean,
): boolean {
  return supportsScene4Bgl && supportsSplitStreams === true;
}

export function clampExtendedMapsForSplitSupport(
  extMaps: KernelStandardMaterialInput['extendedMaps'],
  splitStreams: boolean,
): KernelStandardMaterialInput['extendedMaps'] {
  if (splitStreams || extMaps === undefined) return extMaps;
  const entries = Object.entries(extMaps).map(([key, slot]) => [
    key,
    slot !== undefined && (slot.uvChannel ?? 0) > 0 ? { ...slot, uvChannel: 0 } : slot,
  ]);
  return Object.fromEntries(entries) as KernelStandardMaterialInput['extendedMaps'];
}

export function usesWaveESplitVertexColors(
  raw: KernelStandardMaterialInput,
  splitStreams: boolean,
): boolean {
  return (
    splitStreams &&
    raw.vertexColors === true &&
    raw.interleavedVertexColors !== true &&
    (raw.skinned !== true || raw.tangentFrame32 === true)
  );
}

function needsWaveEVertexShader(
  input: KernelStandardMaterialInput,
  splitStreams: boolean,
): boolean {
  // The five-slot vertex entry only decodes inline colors and unpacked tangents.
  // Both layout changes need a matching vertex entry, independently of lighting.
  return (
    (splitStreams && input.tangentFrame32 === true) ||
    usesWaveESplitVertexColors(input, splitStreams)
  );
}

function hasIdentityExtendedSlotTransform(
  slot: NonNullable<KernelStandardMaterialInput['extendedMaps']>['alphaTexture'],
): boolean {
  if (slot === undefined) return true;
  if (slot.offset !== undefined && (slot.offset[0] !== 0 || slot.offset[1] !== 0)) return false;
  if (slot.scale !== undefined && (slot.scale[0] !== 1 || slot.scale[1] !== 1)) return false;
  if ((slot.rotation ?? 0) !== 0) return false;
  return slot.scroll === undefined || (slot.scroll[0] === 0 && slot.scroll[1] === 0);
}

function isDefaultFiveSlotCompatibleBinding(
  slot: NonNullable<KernelStandardMaterialInput['extendedMaps']>['alphaTexture'],
): boolean {
  if (slot === undefined) return true;
  if ((slot.uvChannel ?? 0) !== 0 || slot.flipY === true) return false;
  if (slot.sampler !== undefined || slot.samplerId !== undefined) return false;
  if (slot.samplerKey !== undefined && slot.samplerKey !== 'sampler:default-aniso4') return false;
  return hasIdentityExtendedSlotTransform(slot);
}

function canAliasSingleAlphaSlotToLegacyFiveSlot(input: KernelStandardMaterialInput): boolean {
  if (input.occlusionTextureKey !== undefined) return false;
  const slot = input.extendedMaps?.alphaTexture;
  if (input.unlit === true && slot === undefined) return true;
  return canUseStandardOpaquePbr(input) && isDefaultFiveSlotCompatibleBinding(slot);
}

function hasWaveETier1SamplingFlags(input: KernelStandardMaterialInput): boolean {
  return (
    Boolean(input.triplanar) ||
    Boolean(input.parallax) ||
    input.normalMapSpace === 'object' ||
    input.directMultiscattering === 'lut' ||
    input.directMultiscatteringLut === true ||
    input.environmentBrdfApprox === false ||
    (input.clippingPlanes?.length ?? 0) > 0 ||
    (input.iridescence ?? 0) > 0 ||
    (input.diffuseTransmission ?? 0) > 0 ||
    input.twoSidedNormalFlip === false
  );
}

function hasWaveEAlphaOrClipDiscard(raw: KernelStandardMaterialInput): boolean {
  return (
    (raw.alphaCutoff ?? 0) > 0 ||
    raw.alphaMode === 'mask' ||
    raw.alphaHash === true ||
    raw.alphaToCoverage === true ||
    (raw.clippingPlanes?.length ?? 0) > 0
  );
}

export function needsWaveECustomDepthOrShadow(
  raw: KernelStandardMaterialInput,
  splitStreams: boolean,
): boolean {
  if (splitStreams && raw.tangentFrame32 === true) return true;
  if (hasWaveEAlphaOrClipDiscard(raw)) return true;
  const hasVertexDisp =
    (raw.displacementMode ?? 0) === 0 &&
    (raw.displacementTextureKey !== undefined ||
      raw.extendedMaps?.displacementTexture !== undefined);
  if (hasVertexDisp) return true;
  const wgsl = raw.surfaceModuleWgsl;
  return (
    wgsl !== undefined &&
    wgsl.length > 0 &&
    (/\bfn\s+deform_vertex\s*\(/.test(wgsl) || /alphaClipThreshold|\bdiscard\b/.test(wgsl))
  );
}

export function isZeroScaleParallaxInput(input: KernelStandardMaterialInput): boolean {
  if (input.displacementMode !== 1) return false;
  if (input.parallax === true) return false;
  const parallax = typeof input.parallax === 'object' ? input.parallax : undefined;
  const scale = parallax?.scale ?? input.displacementScale ?? 0;
  const bias = parallax?.bias ?? input.displacementBias ?? 0;
  return Math.abs(scale) <= 1e-8 && Math.abs(bias) <= 1e-8;
}

export function collectActiveWaveEExtendedSlots(input: KernelStandardMaterialInput) {
  const rawSlots = collectExtendedMapSlotsFromMaterialInput(input);
  const suppressDisp = isZeroScaleParallaxInput(input);
  const suppressBump = input.normalTextureKey !== undefined;
  if (!suppressDisp && !suppressBump) return rawSlots;
  return rawSlots.filter(
    (slot) =>
      (!suppressDisp || slot !== 'displacementTexture') &&
      (!suppressBump || slot !== 'bumpTexture'),
  );
}

export function shouldSynthesizeWaveETier1(
  supportsScene4Bgl: boolean,
  splitStreams: boolean,
  input: KernelStandardMaterialInput,
): boolean {
  if (!supportsScene4Bgl || input.customShaderKey !== undefined) {
    return false;
  }
  if ((input.surfaceModuleWgsl?.length ?? 0) > 0) return true;
  const shadingModel = input.shadingModel;
  if (
    input.unlit !== true &&
    shadingModel !== undefined &&
    shadingModel !== 'default-lit' &&
    shadingModel !== 'standard' &&
    shadingModel !== 'unlit'
  ) {
    return true;
  }
  if (needsWaveEVertexShader(input, splitStreams)) return true;
  if (input.unlit !== true && hasWaveETier1SamplingFlags(input)) return true;
  const extSlots = collectActiveWaveEExtendedSlots(input);
  if (extSlots.length === 0) return false;
  if (extSlots.length === 1) {
    if (extSlots[0] === 'bumpTexture' && input.normalTextureKey === undefined) return false;
    if (extSlots[0] === 'alphaTexture' && canAliasSingleAlphaSlotToLegacyFiveSlot(input)) {
      return false;
    }
  }
  return true;
}

export function aliasLegacyFiveSlotMaterialInput(
  raw: KernelStandardMaterialInput,
): KernelStandardMaterialInput {
  const aliasAlbedo = raw.baseColorTextureKey === undefined && raw.albedoTextureKey !== undefined;
  const bumpKey = raw.bumpTextureKey ?? raw.extendedMaps?.bumpTexture?.textureKey;
  const useBumpOnNormal = raw.normalTextureKey === undefined && bumpKey !== undefined;
  const alphaKey = raw.alphaTextureKey ?? raw.extendedMaps?.alphaTexture?.textureKey;
  const useAlphaOnOcc = raw.occlusionTextureKey === undefined && alphaKey !== undefined;
  const clearStaleAlphaFlag =
    raw.occlusionTextureKey !== undefined &&
    raw.hasAlphaTexture === true &&
    raw.occlusionTextureKey !== alphaKey;
  if (!aliasAlbedo && !useBumpOnNormal && !useAlphaOnOcc && !clearStaleAlphaFlag) return raw;
  return {
    ...raw,
    ...(aliasAlbedo ? { baseColorTextureKey: raw.albedoTextureKey } : {}),
    ...(useBumpOnNormal
      ? { bumpTextureKey: bumpKey, normalTextureKey: bumpKey, hasBumpMap: true }
      : {}),
    ...(useAlphaOnOcc
      ? {
          alphaTextureKey: alphaKey,
          occlusionTextureKey: alphaKey,
          hasAlphaTexture: true,
          alphaTextureChannel: raw.alphaTextureChannel ?? 3,
        }
      : clearStaleAlphaFlag
        ? { hasAlphaTexture: false }
        : {}),
  };
}

export function sanitizeWaveEExtendedMaps(
  raw: KernelStandardMaterialInput,
  splitStreams: boolean,
): KernelStandardMaterialInput['extendedMaps'] {
  let rawExtMaps = raw.extendedMaps;
  if (isZeroScaleParallaxInput(raw) && rawExtMaps?.displacementTexture !== undefined) {
    const { displacementTexture: _disp, ...rest } = rawExtMaps;
    rawExtMaps = rest;
  }
  if (raw.normalTextureKey !== undefined && rawExtMaps?.bumpTexture !== undefined) {
    const { bumpTexture: _bump, ...rest } = rawExtMaps;
    rawExtMaps = rest;
  }
  return clampExtendedMapsForSplitSupport(rawExtMaps, splitStreams);
}

// Raster and visibility shading must derive the same texture and sampler
// positions for a synthesized material. Fixed-layout consumers keep their ABI.
export function waveEMaterialTextureInputs(
  raw: KernelStandardMaterialInput,
  splitStreams: boolean,
) {
  return {
    explicitTextureMaskOnly: true,
    textureMask: standardForwardTextureMask(raw),
    extendedMapSlots: collectActiveWaveEExtendedSlots(raw),
    extendedMaps: sanitizeWaveEExtendedMaps(raw, splitStreams),
    standardReusesOcclusionFromMR: raw.standardReusesOcclusionFromMR,
  } as const;
}

export function resolveWaveEFwdExtraOpts(
  raw: KernelStandardMaterialInput,
): Partial<KernelStandardCustomShaderOptions> | undefined {
  const hasFwdPipelineOverrides =
    raw.blendState !== undefined ||
    raw.colorWrite === false ||
    raw.depthStencil !== undefined ||
    raw.alphaToCoverage === true;
  if (!hasFwdPipelineOverrides) return undefined;
  return {
    ...(raw.blendState === undefined ? {} : { blendState: raw.blendState }),
    ...(raw.colorWrite === false ? { colorWrite: false } : {}),
    ...(raw.depthStencil === undefined ? {} : { depthStencil: raw.depthStencil }),
    ...(raw.alphaToCoverage === true ? { alphaToCoverage: true } : {}),
    ...(raw.cullMode === undefined ? {} : { cullMode: raw.cullMode }),
  };
}

export function resolveCustomBindingTexIds(
  textures: ReadonlyMap<KernelResourceKey, TextureId>,
  bindings: KernelStandardMaterialInput['customBindings'],
): readonly (TextureId | undefined)[] | undefined {
  if (bindings === undefined || bindings.length === 0) return undefined;
  return bindings.map((binding) =>
    binding.kind === 'texture' && binding.textureKey !== undefined
      ? textures.get(binding.textureKey)
      : undefined,
  );
}

function materialBindingsChanged(
  textures: ReadonlyMap<KernelResourceKey, TextureId>,
  samplers: ReadonlyMap<KernelResourceKey, SamplerId>,
  existing: CachedMaterialRecord,
  input: KernelStandardMaterialInput,
): boolean {
  if (
    lookupOptionalTexture(textures, input.baseColorTextureKey) !== existing.baseColorTexId ||
    lookupOptionalTexture(textures, input.normalTextureKey) !== existing.normalTexId ||
    lookupOptionalTexture(textures, input.metallicRoughnessTextureKey) !==
      existing.metallicRoughnessTexId ||
    lookupOptionalTexture(textures, input.emissiveTextureKey) !== existing.emissiveTexId ||
    lookupOptionalTexture(textures, input.occlusionTextureKey) !== existing.occlusionTexId
  ) {
    return true;
  }
  const nextSampler = input.samplerKey === undefined ? undefined : samplers.get(input.samplerKey);
  if (nextSampler !== existing.samplerId) return true;
  const prevCustom = existing.customBindingTexIds;
  const bindings = input.customBindings;
  if ((bindings?.length ?? 0) !== (prevCustom?.length ?? 0)) return true;
  if (bindings !== undefined && prevCustom !== undefined) {
    for (let i = 0; i < bindings.length; i++) {
      const binding = bindings[i];
      if (binding === undefined) continue;
      const nextId =
        binding.kind === 'texture' && binding.textureKey !== undefined
          ? textures.get(binding.textureKey)
          : undefined;
      if (nextId !== prevCustom[i]) return true;
    }
  }
  return false;
}

function materialCustomShaderKeysChanged(
  prev: KernelStandardMaterialInput,
  next: KernelStandardMaterialInput,
): boolean {
  return (
    prev.customShaderKey !== next.customShaderKey ||
    (prev.preserveFragmentDiscard === true) !== (next.preserveFragmentDiscard === true) ||
    prev.customShadowShaderKey !== next.customShadowShaderKey ||
    prev.shadowAlphaMode !== next.shadowAlphaMode ||
    prev.shadowCullMode !== next.shadowCullMode ||
    prev.customGBufferShaderKey !== next.customGBufferShaderKey ||
    prev.customDeferredGbufferShaderKey !== next.customDeferredGbufferShaderKey ||
    prev.customCardCaptureShaderKey !== next.customCardCaptureShaderKey ||
    prev.customRtHitEvalShaderKey !== next.customRtHitEvalShaderKey ||
    prev.customRtWpoDeformShaderKey !== next.customRtWpoDeformShaderKey
  );
}

function materialBlendOrAlphaPipelineChanged(
  prev: KernelStandardMaterialInput,
  next: KernelStandardMaterialInput,
): boolean {
  return (
    prev.alphaMode !== next.alphaMode ||
    prev.alphaHash !== next.alphaHash ||
    (prev.alphaCutoff ?? 0) > 0 !== (next.alphaCutoff ?? 0) > 0 ||
    prev.alphaToCoverage !== next.alphaToCoverage ||
    prev.transparent !== next.transparent ||
    prev.additive !== next.additive ||
    prev.blendMode !== next.blendMode ||
    prev.blendState !== next.blendState ||
    (prev.colorWrite !== false) !== (next.colorWrite !== false) ||
    prev.depthStencil !== next.depthStencil ||
    prev.premultipliedAlpha !== next.premultipliedAlpha ||
    prev.noBlending !== next.noBlending
  );
}

function materialShaderOrAlphaChanged(
  prev: KernelStandardMaterialInput,
  next: KernelStandardMaterialInput,
  specializeOpaquePbr: boolean,
): boolean {
  return (
    materialCustomShaderKeysChanged(prev, next) ||
    materialBlendOrAlphaPipelineChanged(prev, next) ||
    (prev.clippingPlanes?.length ?? 0) > 0 !== (next.clippingPlanes?.length ?? 0) > 0 ||
    (prev.skinned === true) !== (next.skinned === true) ||
    (prev.preserveFragmentDiscard === true) !== (next.preserveFragmentDiscard === true) ||
    needsForwardInDeferred(prev) !== needsForwardInDeferred(next) ||
    (prev.customShaderKey === undefined &&
      ((prev.specularAa === false) !== (next.specularAa === false) ||
        (prev.mobileBrdf === true) !== (next.mobileBrdf === true) ||
        (prev.flatShading === true) !== (next.flatShading === true) ||
        (prev.twoSidedNormalFlip === false) !== (next.twoSidedNormalFlip === false) ||
        standardForwardTextureMask(prev) !== standardForwardTextureMask(next))) ||
    (specializeOpaquePbr &&
      prev.customShaderKey === undefined &&
      (canUseStandardOpaquePbr(prev) !== canUseStandardOpaquePbr(next) ||
        usesDefaultOpaqueInputs(prev) !== usesDefaultOpaqueInputs(next)))
  );
}

function materialQueueOrFogChanged(
  prev: KernelStandardMaterialInput,
  next: KernelStandardMaterialInput,
): boolean {
  return (
    (prev.fog === false) !== (next.fog === false) ||
    prev.queue !== next.queue ||
    (prev.primitiveTopology ?? 'triangle-list') !== (next.primitiveTopology ?? 'triangle-list')
  );
}

function materialDepthOrRasterChanged(
  prev: KernelStandardMaterialInput,
  next: KernelStandardMaterialInput,
): boolean {
  return (
    prev.depthWrite !== next.depthWrite ||
    prev.depthTest !== next.depthTest ||
    prev.depthCompare !== next.depthCompare ||
    prev.depthBias !== next.depthBias ||
    prev.depthBiasSlopeScale !== next.depthBiasSlopeScale ||
    prev.depthBiasClamp !== next.depthBiasClamp ||
    prev.cullMode !== next.cullMode ||
    prev.frontFace !== next.frontFace ||
    prev.mirroredFrontFace !== next.mirroredFrontFace ||
    prev.shadowCullMode !== next.shadowCullMode ||
    prev.shadowAlphaMode !== next.shadowAlphaMode ||
    prev.doubleSided !== next.doubleSided
  );
}

// Uniform programs are selected from the current draw. Scene programs are
// retained by the material, so a transition across zero must reselect one.
function sceneMetalVariantChanged(
  existing: CachedMaterialRecord,
  input: KernelStandardMaterialInput,
): boolean {
  if (input.customShaderKey !== undefined) return false;
  return (
    usesNonMetalPbr(true, existing.metallic) !== usesNonMetalPbr(true, input.metallic ?? 0) &&
    isPureOpaqueStandardMaterial(input) &&
    canUseStandardOpaquePbr(input)
  );
}

export function materialRequiresRebuild(
  textures: ReadonlyMap<KernelResourceKey, TextureId>,
  samplers: ReadonlyMap<KernelResourceKey, SamplerId>,
  existing: CachedMaterialRecord,
  input: KernelStandardMaterialInput,
  params: Float32Array,
  specializeOpaquePbr = true,
  uniformForward = false,
): boolean {
  return (
    materialShaderOrAlphaChanged(existing.input, input, specializeOpaquePbr) ||
    (specializeOpaquePbr && !uniformForward && sceneMetalVariantChanged(existing, input)) ||
    materialQueueOrFogChanged(existing.input, input) ||
    materialDepthOrRasterChanged(existing.input, input) ||
    existing.params.length !== params.length ||
    !customBindingsEqual(existing.input.customBindings, input.customBindings) ||
    (uniformForward && uniformMaterialLayersChanged(existing.uniformLayers, input, textures)) ||
    materialBindingsChanged(textures, samplers, existing, input)
  );
}
