export {
  buildUniformPbrBindGroupLayouts,
  type CachedCustomShaderRecord,
  CachedDepthTextureSlot,
  type CachedMaterialRecord,
  type CachedMeshRecord,
  canUseStandardOpaquePbr,
  computeShadowAtlasLayout,
  computeStandardResourceMaterialRenderStateBits as computeMaterialRenderStateBits,
  createStandardResources,
  customBindingEntryEqual,
  customBindingsEqual,
  DEBUG_LINES_LAYOUT,
  DEFAULT_GROUND,
  DEFAULT_SKY,
  encodeInvertedChannelMask,
  getCachedUniformPbrBgl,
  hasMaterialAlphaDiscard,
  isCameraClipCapsActive,
  isClipCapCandidate,
  lookupOptionalTexture,
  MAX_SHADOW_SLOTS,
  MAX_SPOT_SHADOW_SLOTS,
  type MaterialPrograms,
  materialCanDiscard,
  POINT_CUBE_FACES,
  resolveCustomMaterialBindings,
  resolveDeferredTemporalTargetFormat,
  resolveEffectiveShadowTileDim,
  resolveFloat16Filterable,
  resolveMaterialShaderProgram,
  resolveMaxColorAttachmentBytesPerSample,
  resolveNewMaterialSetup,
  resolveR16FloatRenderable,
  resolveRg16FloatRenderable,
  resolveRgba16FloatRenderable,
  resolveSupportsCompute,
  resolveSupportsCubeArrayDepth,
  resolveSupportsDepth32FloatStencil8,
  resolveSupportsExtendedLighting,
  resolveSupportsForwardExtras,
  resolveSupportsRg11b10ufloatRenderable,
  resolveSupportsScene4Bgl,
  resolveSupportsStorageTexture,
  resolveTransparentMaterialQueue,
  type ShadowAtlasLayout,
  STAGE_VERTEX,
  type StandardResourceCapabilities,
  type StandardResources,
  topologyToMeshCode,
  updateCachedMaterialRecord,
} from '@forgeax/engine-shader/kernel-frame';

import {
  type CachedMaterialRecord,
  hasAnyFullDeferredContextYMaterial,
  hasBoundStandardTexture,
  isMaskedCustomMaterial,
  type KernelAssetApi,
  lacksForwardScreenShadow,
  needsForwardInDeferred,
  TEXTURE_FORMAT_RGBA8_UNORM,
  TEXTURE_FORMAT_RGBA16_FLOAT,
  type TextureFormatCode,
} from '@forgeax/engine-shader/kernel-frame';

export function createStandardDefaultFlatNormalTexture(
  assets: KernelAssetApi,
  supports4Bgl: boolean,
) {
  const defaultFlatNormalTexel = new Uint16Array([0x3800, 0x3800, 0x3c00, 0x3c00]);
  const defaultFlatNormalTexture = supports4Bgl
    ? assets.createTexture(
        {
          width: 1,
          height: 1,
          format: TEXTURE_FORMAT_RGBA16_FLOAT as TextureFormatCode,
          label: 'standard.default-flat-normal',
        },
        new Uint8Array(
          defaultFlatNormalTexel.buffer,
          defaultFlatNormalTexel.byteOffset,
          defaultFlatNormalTexel.byteLength,
        ),
      )
    : assets.createTexture(
        {
          width: 1,
          height: 1,
          format: TEXTURE_FORMAT_RGBA8_UNORM as TextureFormatCode,
          label: 'standard.default-flat-normal',
        },
        new Uint8Array([128, 128, 255, 255]),
      );
  return defaultFlatNormalTexture;
}

export function resolveTopologyCsmArrayLayers(
  csmArrayLayers: number,
  maxCsmArrayLayers: number,
): number {
  return csmArrayLayers > 0 ? maxCsmArrayLayers : 0;
}

export function writeUnjitteredViewUniformSlice(
  unjitteredViewProj: ArrayLike<number> | undefined,
  features: readonly {
    readonly enabled?: boolean | undefined;
    readonly needsOutputDepth?: boolean | undefined;
  }[],
  viewUniformF32: Float32Array,
  viewUniformBytes: Uint8Array,
  savedViewProjScratch: Float32Array,
  writer: {
    writeUniform(bytes: Uint8Array): { readonly offset: number; readonly length: number };
  },
  out: {
    unjitteredViewUniformOffset?: number | undefined;
    unjitteredViewUniformLength?: number | undefined;
  },
): void {
  if (unjitteredViewProj === undefined) {
    out.unjitteredViewUniformOffset = undefined;
    out.unjitteredViewUniformLength = undefined;
    return;
  }
  let needsOutputDepth = false;
  for (let i = 0; i < features.length; i++) {
    const f = features[i];
    if (f !== undefined && f.enabled !== false && f.needsOutputDepth === true) {
      needsOutputDepth = true;
      break;
    }
  }
  if (!needsOutputDepth) {
    out.unjitteredViewUniformOffset = undefined;
    out.unjitteredViewUniformLength = undefined;
    return;
  }
  for (let i = 0; i < 16; i++) savedViewProjScratch[i] = viewUniformF32[i] as number;
  for (let i = 0; i < 16; i++) viewUniformF32[i] = unjitteredViewProj[i] as number;
  const uSlice = writer.writeUniform(viewUniformBytes);
  for (let i = 0; i < 16; i++) viewUniformF32[i] = savedViewProjScratch[i] as number;
  out.unjitteredViewUniformOffset = uSlice.offset;
  out.unjitteredViewUniformLength = uSlice.length;
}

export interface StandardMaterialFlagsSnapshot {
  readonly hasTextured: boolean;
  readonly hasMasked: boolean;
  readonly hasCustomMasked: boolean;
  readonly hasForwardOnlyDeferred: boolean;
  readonly hasDeferredGbuffer: boolean;
  readonly hasUncoveredForwardScreenShadow: boolean;
  readonly supportsSceneSunReceiver: boolean;
  readonly hasFullDeferredContextY: boolean;
}

export function scanStandardMaterialFlags(
  materials: ReadonlyMap<string | number, CachedMaterialRecord>,
): StandardMaterialFlagsSnapshot {
  let hasTextured = false;
  let hasMasked = false;
  let hasCustomMasked = false;
  let hasForwardOnlyDeferred = false;
  let hasDeferredGbuffer = false;
  let hasUncoveredForwardScreenShadow = false;
  let supportsSceneSunReceiver = true;
  for (const mat of materials.values()) {
    const inp = mat.input;
    if (!hasTextured && hasBoundStandardTexture(mat)) hasTextured = true;
    if (!mat.transparent) {
      if (!hasMasked && (mat.masked || inp.alphaMode === 'mask' || inp.alphaHash === true)) {
        hasMasked = true;
      }
      if (inp.customShaderKey !== undefined && !hasCustomMasked && isMaskedCustomMaterial(mat)) {
        hasCustomMasked = true;
      }
      if (inp.customShaderKey !== undefined && inp.sceneSunReceiver !== true)
        supportsSceneSunReceiver = false;
      if (!hasUncoveredForwardScreenShadow && lacksForwardScreenShadow(inp)) {
        hasUncoveredForwardScreenShadow = true;
      }
      if (!hasForwardOnlyDeferred || !hasDeferredGbuffer) {
        if (needsForwardInDeferred(inp)) hasForwardOnlyDeferred = true;
        else hasDeferredGbuffer = true;
      }
    }
  }
  return {
    hasTextured,
    hasMasked,
    hasCustomMasked,
    hasForwardOnlyDeferred,
    hasDeferredGbuffer,
    hasUncoveredForwardScreenShadow,
    supportsSceneSunReceiver,
    hasFullDeferredContextY: hasAnyFullDeferredContextYMaterial(materials),
  };
}

export function copyPrevShadowStateForPlanar(
  destVps: readonly Float32Array[],
  destSplits: Float32Array,
  srcVps: readonly Float32Array[],
  srcSplits: readonly number[] | Float32Array,
  maxSlots: number,
): void {
  const slotCount = Math.min(maxSlots, srcVps.length);
  for (let c = 0; c < slotCount; c++) {
    (destVps[c] as Float32Array).set(srcVps[c] as Float32Array, 0);
  }
  for (let c = 0; c < 4; c++) {
    destSplits[c] = srcSplits[c] ?? 0;
  }
}
