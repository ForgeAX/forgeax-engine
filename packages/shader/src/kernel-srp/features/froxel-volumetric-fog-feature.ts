import { HEIGHT_FOG_VOLUME_DEPTH } from '../height-fog-range.js';
import { buildVsmMarkCoarsePagesWgsl } from '../virtual-shadow-map/vsm-page-wgsl.js';
import { buildVsmVolumeSamplingWgsl } from '../virtual-shadow-map/vsm-raster-projection-wgsl.js';
// Canonical 4-Pass Froxel Volumetric Fog KernelRenderFeature on KernelRenderGraph:
//   Pass 1 (Compute): `volume-inject`    — packed 4-slices-per-layer froxel visibility (virtual or cascaded sun + Spot 2d-array shadows)
//   Pass 2 (Compute): `volume-integrate` — multi-owner Beer-Lambert ray quadrature, 11x 3D density fields,
//                                          HG phase, Atmosphere solar transmittance, Spot projector, and Light Function Atlas
//   Pass 3 (Compute): `volume-temporal`  — inverse-VP reprojection + 3x3 neighborhood clamp into TemporalHistoryPool
//   Pass 4 (Raster):  `volume-composite` — profile-selected 3/5/9-tap edge-aware joint-bilateral upsample
//                                          blended in-place with projected AABB scissor rect (PR #4087)
//
// Consumes the SINGLE authoritative WGSL shaders (`packages/shader/src/volume/volume-*.wgsl`)
// exported by `@forgeax/engine-shader` with dense `binding(0..N)` indices.
// Runs at `stage: 'after-transparent'`, ordered AFTER OIT/VFX/Water and BEFORE DoF/TAA/TSR/Post.

import {
  VOLUME_COMPOSITE_KERNEL_2_MSAA_OCCLUSION_WGSL,
  VOLUME_COMPOSITE_KERNEL_2_MSAA_WGSL,
  VOLUME_COMPOSITE_KERNEL_2_OCCLUSION_WGSL,
  VOLUME_COMPOSITE_KERNEL_2_WGSL,
  VOLUME_COMPOSITE_KERNEL_4_MSAA_OCCLUSION_WGSL,
  VOLUME_COMPOSITE_KERNEL_4_MSAA_WGSL,
  VOLUME_COMPOSITE_KERNEL_4_OCCLUSION_WGSL,
  VOLUME_COMPOSITE_KERNEL_4_WGSL,
  VOLUME_COMPOSITE_KERNEL_8_MSAA_OCCLUSION_WGSL,
  VOLUME_COMPOSITE_KERNEL_8_MSAA_WGSL,
  VOLUME_COMPOSITE_KERNEL_8_OCCLUSION_WGSL,
  VOLUME_COMPOSITE_KERNEL_8_WGSL,
  VOLUME_INJECT_KERNEL_WGSL,
  VOLUME_INTEGRATE_KERNEL_MSAA_WGSL,
  VOLUME_INTEGRATE_KERNEL_WGSL,
  VOLUME_TEMPORAL_KERNEL_WGSL,
  volumeVirtualShadowInjectWgsl,
} from '../../embedded-wgsl.js';
import { extractProjectionNearFar } from '../depth-pyramid.js';
import type {
  BindingSetBuilder,
  CompiledKernelGraphInfo,
  KernelAssetApi,
  KernelGraphTextureHandle,
  KernelPipelineTargets,
  KernelRenderFeature,
  KernelRenderFeatureStage,
} from '../kernel-interfaces.js';
import type {
  BindingSetId,
  BufferId,
  SamplerId,
  ShaderProgramId,
  TextureId,
} from '../kernel-primitives.js';
import {
  type KernelError,
  kernelErr,
  ok,
  type Result,
  TEXTURE_FORMAT_R8_UNORM,
  TEXTURE_FORMAT_R32_FLOAT,
  TEXTURE_FORMAT_RGBA16_FLOAT,
} from '../kernel-primitives.js';
import { kernelMat4Invert } from '../math.js';
import { TemporalHistoryPool, type TemporalHistorySlot } from '../temporal-history.js';
import type { KernelStandardPipelineFrame } from '../types.js';
import { LIGHT_SHAFT_OCCLUSION_EXTRA_KEY } from './light-shafts-feature.js';

const VOLUME_COMPOSITE_WGSL_BY_VARIANT = {
  plain: {
    '1x': {
      2: VOLUME_COMPOSITE_KERNEL_2_WGSL,
      4: VOLUME_COMPOSITE_KERNEL_4_WGSL,
      8: VOLUME_COMPOSITE_KERNEL_8_WGSL,
    },
    msaa: {
      2: VOLUME_COMPOSITE_KERNEL_2_MSAA_WGSL,
      4: VOLUME_COMPOSITE_KERNEL_4_MSAA_WGSL,
      8: VOLUME_COMPOSITE_KERNEL_8_MSAA_WGSL,
    },
  },
  occ: {
    '1x': {
      2: VOLUME_COMPOSITE_KERNEL_2_OCCLUSION_WGSL,
      4: VOLUME_COMPOSITE_KERNEL_4_OCCLUSION_WGSL,
      8: VOLUME_COMPOSITE_KERNEL_8_OCCLUSION_WGSL,
    },
    msaa: {
      2: VOLUME_COMPOSITE_KERNEL_2_MSAA_OCCLUSION_WGSL,
      4: VOLUME_COMPOSITE_KERNEL_4_MSAA_OCCLUSION_WGSL,
      8: VOLUME_COMPOSITE_KERNEL_8_MSAA_OCCLUSION_WGSL,
    },
  },
} as const;

/** Matches `MAX_VOLUMETRIC_FOG_OWNERS` (`16 - 5 = 11` sampled texture slots). */
export const MAX_FROXEL_VOLUMETRIC_OWNERS = 11;
export const VOLUME_FROXEL_PACKING_Z = 4;
export const VOLUME_VIEW_UBO_FLOATS = 356; // 1424 bytes (1408 + lightFunctionAtlas vec4)
export const VOLUME_MEMBER_FLOATS = 9 * 4;
export const VOLUME_SET_FLOATS = (1 + MAX_FROXEL_VOLUMETRIC_OWNERS) * VOLUME_MEMBER_FLOATS; // 432 floats = 1728 bytes
export const VOLUME_SET_BYTES = VOLUME_SET_FLOATS * Float32Array.BYTES_PER_ELEMENT;
export const DIRECT_LIGHT_SLOT_FLOATS = 28; // 112 bytes
export const DIRECT_LIGHT_SLOT_BYTES = DIRECT_LIGHT_SLOT_FLOATS * Float32Array.BYTES_PER_ELEMENT;
const MAX_VOLUME_CLUSTER_LIGHTS = 32;
const LIGHT_FUNCTION_INFO_STRIDE_BYTES = 80;
const DEPTH_2D_ARRAY_VIEW_SUBRESOURCE = { dimension: '2d-array' as const };

function bindDepth2dArrayTexture(b: BindingSetBuilder, slot: number, texId: TextureId): void {
  if (typeof b.bindTextureView === 'function') {
    b.bindTextureView(slot, texId, DEPTH_2D_ARRAY_VIEW_SUBRESOURCE);
  } else {
    b.bindTexture(slot, texId);
  }
}

function resolveLegacySpotAtlasLayer(
  atlasSlot: number,
  frame: KernelStandardPipelineFrame,
  csmCount: number,
): number {
  if (atlasSlot < 0) return -1;
  const slots = frame.spotShadowSlots;
  if (slots !== undefined) {
    for (let i = 0; i < slots.length; i++) {
      if (slots[i]?.slot === atlasSlot) {
        return i < 4 ? i : -1;
      }
    }
  }
  const localLayer = atlasSlot >= csmCount ? atlasSlot - csmCount : atlasSlot;
  return localLayer >= 0 && localLayer < 4 ? localLayer : -1;
}

function resolveEntitySpotLayer(entity: number, frame: KernelStandardPipelineFrame): number {
  const slots = frame.spotShadowSlots;
  if (!slots) return -1;
  const count = Math.min(slots.length, frame.spotArrayLayers ?? 4, 4);
  for (let layer = 0; layer < count; layer++) {
    if (slots[layer]?.volumetricShadowEntity === entity) {
      return frame.spotShadowVps?.[layer]?.length === 16 ? layer : -1;
    }
  }
  return -1;
}

function resolveSpotShadowLayer(
  sp: FroxelVolumetricPunctualLight,
  frame: KernelStandardPipelineFrame,
  csmCount: number,
  mediumCastShadow: boolean,
  hasSpotShadow: boolean,
  spotTileCursor: number,
): number {
  if (sp.shadowTile !== undefined && Number.isFinite(sp.shadowTile)) {
    const layer = Math.trunc(sp.shadowTile);
    return layer >= 0 && layer < 4 ? layer : -1;
  }
  if (sp.shadowAtlasSlot !== undefined && Number.isFinite(sp.shadowAtlasSlot)) {
    return resolveLegacySpotAtlasLayer(Math.trunc(sp.shadowAtlasSlot), frame, csmCount);
  }
  if (sp.shadowEntity !== undefined) {
    if (!mediumCastShadow || !hasSpotShadow) return -1;
    return resolveEntitySpotLayer(sp.shadowEntity, frame);
  }
  const canAutoAssign =
    mediumCastShadow &&
    hasSpotShadow &&
    spotTileCursor < 4 &&
    spotTileCursor < (frame.spotShadowVps?.length ?? 0);
  return canAutoAssign ? spotTileCursor : -1;
}

function packVolumeCascadeSplits(
  viewUboF32: Float32Array,
  frame: KernelStandardPipelineFrame,
  csmCount: number,
  maxCascadeRange: number,
): void {
  let prevSplit = 0;
  for (let c = 0; c < 4; c++) {
    const frameSplit = c < 3 ? frame.cascadeSplits?.[c] : undefined;
    const frac = csmCount <= 1 ? 1 : (c + 1) / csmCount;
    const raw =
      frameSplit !== undefined && Number.isFinite(frameSplit) && frameSplit > 0
        ? frameSplit
        : maxCascadeRange * frac;
    const split = Math.max(prevSplit, raw);
    viewUboF32[108 + c * 4] = split;
    prevSplit = split;
  }
}

const CSM_VIEW_UBO_OFFSETS = [28, 60, 76, 92] as const;

function hasDirectionalShadowMedium(activeMedia: readonly FroxelVolumetricMediumInput[]): boolean {
  for (let i = 0; i < activeMedia.length; i++) {
    const m = activeMedia[i];
    if (m !== undefined && m.lightKind === 'directional' && m.castShadow === true) {
      return true;
    }
  }
  return false;
}

function packVolumeCsmMatrices(
  viewUboF32: Float32Array,
  invVpScratch: Float32Array,
  frame: KernelStandardPipelineFrame,
  csmCount: number,
  maxCascadeRange: number,
): void {
  const csmVps = frame.csmShadowVps ?? frame.cascadeVps;
  viewUboF32.set(invVpScratch, 44);
  for (let c = 0; c < csmCount; c++) {
    const vp = csmVps[c];
    const offset = CSM_VIEW_UBO_OFFSETS[c];
    if (vp !== undefined && offset !== undefined) {
      viewUboF32.set(vp, offset);
    }
  }
  packVolumeCascadeSplits(viewUboF32, frame, csmCount, maxCascadeRange);
}

function packVolumeCsmAndShadowParams(
  viewUboF32: Float32Array,
  shadowParamsF32: Float32Array,
  invVpScratch: Float32Array,
  frame: KernelStandardPipelineFrame,
  activeMedia: readonly FroxelVolumetricMediumInput[],
  hasShadowTarget: boolean,
  hasSpotShadowTarget: boolean,
  maxCascadeRange: number,
): number {
  const csmCount = Math.min(Math.max(0, frame.dirCascadeCount ?? frame.cascadeCount), 4);
  packVolumeCsmMatrices(viewUboF32, invVpScratch, frame, csmCount, maxCascadeRange);

  const anyDirShadow = hasDirectionalShadowMedium(activeMedia);
  const hasDirShadow = hasShadowTarget && frame.hasShadowLight && anyDirShadow && csmCount > 0;
  const hasSpotShadow = hasSpotShadowTarget && frame.hasShadowLight;
  viewUboF32[124] = hasDirShadow ? csmCount : 0;
  viewUboF32[125] = 0;
  viewUboF32[126] = 0.0015;
  viewUboF32[127] = 0;
  viewUboF32[128] = 2; // PCF3

  const spotLayers = Math.min(frame.spotArrayLayers ?? frame.spotShadowVps?.length ?? 0, 4);
  shadowParamsF32[0] = hasDirShadow ? 1 : 0;
  shadowParamsF32[1] = hasDirShadow ? csmCount : 0;
  shadowParamsF32[2] = hasSpotShadow ? 1 : 0;
  shadowParamsF32[3] = hasSpotShadow ? spotLayers : 0;
  shadowParamsF32[4] = -1;
  shadowParamsF32[5] = -1;
  shadowParamsF32[6] = -1;
  shadowParamsF32[7] = -1;
  return csmCount;
}

const GPU_BUF_COPY_DST = 0x08;
const GPU_BUF_STORAGE = 0x80;
const GPU_TEX_TEXTURE_BINDING = 0x04;
const GPU_TEX_STORAGE_BINDING = 0x08;
const GPU_TEX_COPY_SRC = 0x01;
const GPU_TEX_COPY_DST = 0x02;

export type FroxelVolumetricLightKind = 'directional' | 'point' | 'spot' | 'point-spot';
export type FroxelVolumetricQuality = 'low' | 'medium' | 'high';

export interface FroxelVolumetricPunctualLight {
  readonly position: readonly [number, number, number];
  readonly direction?: readonly [number, number, number] | undefined;
  readonly color: readonly [number, number, number];
  readonly intensity: number;
  readonly range: number;
  readonly decay: number;
  readonly innerCos?: number | undefined;
  readonly outerCos?: number | undefined;
  /** Match a selected ECS spot against this view's admitted shadow layers. */
  readonly shadowEntity?: number | undefined;
  readonly shadowTile?: number | undefined;
  readonly shadowAtlasSlot?: number | undefined;
  readonly shadowBias?: number | undefined;
  readonly shadowIntensity?: number | undefined;
  readonly pcfWidth?: number | undefined;
  readonly lightViewProj?: Float32Array | readonly number[] | undefined;
  readonly hasProjector?: boolean | undefined;
  readonly projectorTextureId?: TextureId | undefined;
  readonly kind?: 'point' | 'spot' | undefined;
  readonly lightFunctionIndex?: number | undefined;
}

export interface FroxelVolumetricMediumInput {
  /** Entity of an unbounded uniform height medium. Its maxDistance is view depth in meters. */
  readonly globalFogEntity?: number | undefined;
  /** World-space AABB minimum. Omit or set `boundsMax <= boundsMin` for unbounded global camera-centered fog. */
  readonly boundsMin?: readonly [number, number, number] | undefined;
  readonly boundsMax?: readonly [number, number, number] | undefined;
  readonly extinction: readonly [number, number, number];
  readonly albedo: readonly [number, number, number];
  readonly emission?: readonly [number, number, number] | undefined;
  readonly anisotropy: number;
  readonly maxDistance: number;
  /** `0 = noise`, `1 = density`, `2 = densityAlbedo`, `3 = uniform`. */
  readonly samplingMode?: 0 | 1 | 2 | 3 | undefined;
  readonly densityTextureId?: TextureId | undefined;
  readonly densityLogicalDepth?: number | undefined;
  readonly lightKind: FroxelVolumetricLightKind;
  readonly lightPosition?: readonly [number, number, number] | undefined;
  readonly lightDirection?: readonly [number, number, number] | undefined;
  readonly lightColor?: readonly [number, number, number] | undefined;
  /** ECS lights supply irradiance or candela. Omitted values retain the direct API's legacy phase convention. */
  readonly primaryLightUnits?: 'photometric' | 'legacy' | undefined;
  readonly lightIntensity?: number | undefined;
  readonly lightRange?: number | undefined;
  readonly lightDecay?: number | undefined;
  readonly lightOuterCos?: number | undefined;
  readonly lightInnerCos?: number | undefined;
  readonly castShadow?: boolean | undefined;
  /** Optional explicit PointLight payload (used for `'point'` or `'point-spot'` pair mode). */
  readonly pointLight?: FroxelVolumetricPunctualLight | undefined;
  /** Optional explicit SpotLight payload (used for `'spot'` or `'point-spot'` pair mode). */
  readonly spotLight?: FroxelVolumetricPunctualLight | undefined;
  /** Optional scene-wide local PointLight/SpotLight list scattered with per-light HG phase (UE 5.9 parity). */
  readonly localLights?: readonly FroxelVolumetricPunctualLight[] | undefined;
  /** 1-based Light Function Atlas index for this volume's primary light (0 = disabled). */
  readonly lightFunctionIndex?: number | undefined;
  /** Natural exponential density falloff per meter relative to baseHeight. */
  readonly heightFalloff?: number | undefined;
  /** World-space reference height on the Y axis, in meters. */
  readonly baseHeight?: number | undefined;
  readonly worldTimeSeconds?: number | undefined;
  /** Entity or revision token used to force temporal history invalidation on edits. */
  readonly revision?: number | undefined;
}

export interface FroxelVolumetricLightFunctionBindings {
  readonly atlasTextureId?: TextureId | undefined;
  readonly uvSpan: number;
  readonly formatFlags: number;
  readonly primaryDirLfIndex: number;
  readonly infoBytes?: Uint8Array | undefined;
  readonly revision: number;
}

export interface FroxelVolumetricGlobalOptions {
  readonly density?: number | undefined;
  readonly near?: number | undefined;
  readonly far?: number | undefined;
  /** Natural exponential density falloff per meter relative to baseHeight. */
  readonly heightFalloff?: number | undefined;
  /** World-space reference height on the Y axis, in meters. */
  readonly baseHeight?: number | undefined;
  readonly albedo?: readonly [number, number, number] | undefined;
  readonly emission?: readonly [number, number, number] | undefined;
  readonly anisotropy?: number | undefined;
  readonly sunDirection?: readonly [number, number, number] | undefined;
  readonly sunColor?: readonly [number, number, number] | undefined;
  readonly sunIntensity?: number | undefined;
  readonly castShadow?: boolean | undefined;
  readonly lightFunctionIndex?: number | undefined;
}

export interface FroxelVolumetricFogFeatureOptions extends FroxelVolumetricGlobalOptions {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  readonly hdrFormat?: GPUTextureFormat | undefined;
  readonly quality?: FroxelVolumetricQuality | undefined;
  readonly logicalDepth?: number | undefined;
  readonly froxelTileSize?: number | undefined;
  readonly compositeNeighbors?: 2 | 4 | 8 | undefined;
  readonly supportsCompute?: boolean | undefined;
  readonly historyPool?: TemporalHistoryPool | undefined;
  readonly enabled?: boolean | undefined;
  readonly initialMedia?: readonly FroxelVolumetricMediumInput[] | undefined;
}

export interface FroxelVolumetricExtent {
  readonly width: number;
  readonly height: number;
  readonly depth: number;
}

export interface FroxelVolumetricResourceFacts {
  readonly generation: number;
  readonly liveResourceCount: number;
  readonly currentBytes: number;
  readonly historyBytes: number;
  readonly scratchBytes: number;
  readonly bufferBytes: number;
  readonly totalBytes: number;
  readonly physicalResourceCount: number;
  readonly sampleCount: number;
  readonly resolvedPixelCount: number;
}

export interface FroxelVolumetricFogInspection {
  readonly enabled: boolean;
  readonly ownerCount: number;
  readonly passCount: number;
  readonly froxelExtent: FroxelVolumetricExtent;
  readonly resolvedExtent: FroxelVolumetricExtent;
  readonly quality: FroxelVolumetricQuality;
  readonly compositeNeighbors: 2 | 4 | 8;
  readonly frustumCulled: boolean;
  readonly scissorRect: readonly [number, number, number, number] | undefined;
  readonly historyValid: boolean;
  readonly resourceFacts: FroxelVolumetricResourceFacts;
}

export interface FroxelVolumetricFogFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  readonly featureName: string;
  /** Sets the active list of bounded and/or global volumetric media (up to 11 owners). Returns true if active state or topology changed. */
  setMedia(media: readonly FroxelVolumetricMediumInput[] | undefined): boolean;
  /** Convenience helper for global unbounded froxel volumetric fog parameters. */
  setGlobalFog(options: FroxelVolumetricGlobalOptions | undefined): boolean;
  /** Updates Light Function Atlas metadata & SSBO bytes sampled by `volume-integrate`. */
  setLightFunctionAtlas(bindings: FroxelVolumetricLightFunctionBindings | undefined): void;
  /** Updates quality preset (`low` = 2-tap, `medium` = 4-tap, `high` = 8-tap composite). */
  setQuality(quality: FroxelVolumetricQuality): boolean;
  /** Updates target surface / logical depth extent; returns true if graph recompilation is needed. */
  configureExtent(surfaceWidth: number, surfaceHeight: number, logicalDepth?: number): boolean;
  /** Invalidates persistent temporal froxel history immediately. */
  resetHistory(): void;
  /** Releases persistent temporal froxel history textures (e.g. mobile memory pressure). */
  trimHistory(): void;
  /** Reports real GPU resource facts derived from the compiled `KernelRenderGraph`. */
  inspect(
    graph?: CompiledKernelGraphInfo | undefined,
    bufferSlots?: number,
  ): FroxelVolumetricFogInspection;
  dispose(): void;
}

/** Matches historical `deriveVolumetricFogExtent` in `packages/render/src/volume/resources.ts`. */
export function deriveFroxelExtent(
  surface: { readonly width: number; readonly height: number },
  depth = 64,
  tileSize = 4,
): FroxelVolumetricExtent {
  const physicalTileSize = Math.max(2, Math.floor(tileSize / 2));
  return {
    width: Math.max(1, Math.ceil(Math.max(1, surface.width) / physicalTileSize)),
    height: Math.max(1, Math.ceil(Math.max(1, surface.height) / physicalTileSize)),
    depth: Math.max(1, Math.trunc(depth)),
  };
}

/** Matches historical `deriveVolumetricFogResolvedExtent` in `packages/render/src/volume/resources.ts`. */
export function deriveFroxelResolvedExtent(
  surface: { readonly width: number; readonly height: number },
  froxelTileSize = 4,
): FroxelVolumetricExtent {
  const resolveTileSize = froxelTileSize === 4 ? 8 : Math.max(1, froxelTileSize);
  return deriveFroxelExtent(surface, 1, resolveTileSize);
}

/** Inspects REAL compiled `KernelRenderGraph` allocations for the volume resources. */
export function inspectKernelVolumeGraphResources(
  graph: CompiledKernelGraphInfo | undefined,
  options: {
    readonly froxelExtent: FroxelVolumetricExtent;
    readonly resolvedExtent: FroxelVolumetricExtent;
    readonly generation?: number | undefined;
    readonly parameterBufferCount?: number | undefined;
  },
): FroxelVolumetricResourceFacts {
  let currentBytes = 0;
  let historyBytes = 0;
  let scratchBytes = 0;
  let sampleCount = 0;
  let resolvedPixelCount = 0;
  let textureCount = 0;
  const seenNames = new Set<string>();

  if (graph !== undefined) {
    for (const resource of graph.resources) {
      if (resource.name === 'volume-froxel') {
        const layers = Math.max(1, resource.arrayLayerCount);
        const bytes =
          resource.estimatedBytes > 0
            ? resource.estimatedBytes
            : resource.width * resource.height * layers * 4;
        scratchBytes += bytes;
        sampleCount = resource.width * resource.height * layers * VOLUME_FROXEL_PACKING_Z;
        textureCount += 1;
        seenNames.add(resource.name);
      } else if (resource.name === 'volume-resolved-current') {
        const bytes =
          resource.estimatedBytes > 0
            ? resource.estimatedBytes
            : resource.width * resource.height * 8;
        currentBytes += bytes;
        resolvedPixelCount = resource.width * resource.height;
        textureCount += 1;
        seenNames.add(resource.name);
      } else if (
        resource.name === 'volume-endpoint-current' ||
        resource.name === 'volume-endpoint-history'
      ) {
        historyBytes += resource.width * resource.height * Float32Array.BYTES_PER_ELEMENT;
        textureCount += 1;
        seenNames.add(resource.name);
      } else if (resource.name === 'volume-history' || resource.name === 'volume-temporal') {
        // Imported history textures from TemporalHistoryPool report estimatedBytes=0 on transient-only graph info,
        // so read their real declared rgba16float dimensions directly from the compiled graph resource descriptor.
        const bytes =
          resource.estimatedBytes > 0
            ? resource.estimatedBytes
            : resource.width * resource.height * 8;
        historyBytes += bytes;
        textureCount += 1;
        seenNames.add(resource.name);
      }
    }
  }

  // Fallback only if graph hasn't compiled yet for these handles (e.g. cold inspect before first frame).
  if (textureCount === 0 && graph !== undefined) {
    const packedLayers = Math.max(
      1,
      Math.ceil(options.froxelExtent.depth / VOLUME_FROXEL_PACKING_Z),
    );
    sampleCount =
      options.froxelExtent.width *
      options.froxelExtent.height *
      packedLayers *
      VOLUME_FROXEL_PACKING_Z;
    resolvedPixelCount = options.resolvedExtent.width * options.resolvedExtent.height;
    scratchBytes = options.froxelExtent.width * options.froxelExtent.height * packedLayers * 4;
    currentBytes = resolvedPixelCount * 8;
    historyBytes = (currentBytes + resolvedPixelCount * Float32Array.BYTES_PER_ELEMENT) * 2;
    textureCount = 6;
  }

  const paramCount = Math.max(0, Math.floor(options.parameterBufferCount ?? 1));
  const bufferBytes = paramCount * VOLUME_SET_BYTES;
  return Object.freeze({
    generation: options.generation ?? 0,
    liveResourceCount: textureCount + paramCount,
    currentBytes,
    historyBytes,
    scratchBytes,
    bufferBytes,
    totalBytes: currentBytes + historyBytes + scratchBytes + bufferBytes,
    physicalResourceCount: (seenNames.size > 0 ? seenNames.size : textureCount) + paramCount,
    sampleCount,
    resolvedPixelCount,
  });
}

function hasValidBoundedBox(
  min: readonly [number, number, number] | undefined,
  max: readonly [number, number, number] | undefined,
): min is readonly [number, number, number] {
  if (min === undefined || max === undefined) return false;
  for (let i = 0; i < 3; i++) {
    const lo = min[i] ?? Number.NaN;
    const hi = max[i] ?? Number.NaN;
    if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi <= lo) return false;
  }
  return true;
}

// PR #4077: conservative frustum-plane AABB culling for bounded local volumes.
function boundsOutsidePlane(
  bmin: readonly [number, number, number],
  bmax: readonly [number, number, number],
  nx: number,
  ny: number,
  nz: number,
  d: number,
): boolean {
  const px = nx >= 0 ? bmax[0] : bmin[0];
  const py = ny >= 0 ? bmax[1] : bmin[1];
  const pz = nz >= 0 ? bmax[2] : bmin[2];
  const support = nx * px + ny * py + nz * pz + d;
  const margin =
    1e-5 * (Math.abs(nx * px) + Math.abs(ny * py) + Math.abs(nz * pz) + Math.abs(d) + 1);
  return support < -margin;
}

function isBoundsVisibleInFrustum(
  bmin: readonly [number, number, number],
  bmax: readonly [number, number, number],
  cameraPos: readonly [number, number, number],
  viewProj: ArrayLike<number>,
  view: ArrayLike<number> | undefined,
  width: number,
  height: number,
): boolean {
  if (
    bmin[0] <= cameraPos[0] &&
    bmin[1] <= cameraPos[1] &&
    bmin[2] <= cameraPos[2] &&
    bmax[0] >= cameraPos[0] &&
    bmax[1] >= cameraPos[1] &&
    bmax[2] >= cameraPos[2]
  ) {
    return true;
  }
  const padX = 1 + 4 / Math.max(1, width);
  const padY = 1 + 4 / Math.max(1, height);
  const m = (arr: ArrayLike<number>, i: number) => arr[i] ?? 0;
  for (let row = 0; row < 2; row++) {
    const pad = row === 0 ? padX : padY;
    for (const sign of [-1, 1]) {
      if (
        boundsOutsidePlane(
          bmin,
          bmax,
          m(viewProj, 3) * pad + sign * m(viewProj, row),
          m(viewProj, 7) * pad + sign * m(viewProj, row + 4),
          m(viewProj, 11) * pad + sign * m(viewProj, row + 8),
          m(viewProj, 15) * pad + sign * m(viewProj, row + 12),
        )
      ) {
        return false;
      }
    }
  }
  if (view !== undefined && view.length === 16) {
    if (boundsOutsidePlane(bmin, bmax, -m(view, 2), -m(view, 6), -m(view, 10), -m(view, 14))) {
      return false;
    }
  }
  return true;
}

// PR #4087: conservative projected screen-space scissor rect for local bounded volumes.
const CLIP_SCRATCH = [0, 0, 0, 0];
const ERR_SCRATCH = [0, 0, 0, 0];

function isCameraInsideBox(
  bmin: readonly [number, number, number],
  bmax: readonly [number, number, number],
  cam: readonly [number, number, number],
): boolean {
  return (
    bmin[0] <= cam[0] &&
    bmin[1] <= cam[1] &&
    bmin[2] <= cam[2] &&
    bmax[0] >= cam[0] &&
    bmax[1] >= cam[1] &&
    bmax[2] >= cam[2]
  );
}

function projectScissorCorner(
  px: number,
  py: number,
  pz: number,
  viewProj: ArrayLike<number>,
  bounds: Float64Array,
): boolean {
  for (let row = 0; row < 4; row++) {
    const t0 = (viewProj[row] as number) * px;
    const t1 = (viewProj[4 + row] as number) * py;
    const t2 = (viewProj[8 + row] as number) * pz;
    const t3 = viewProj[12 + row] as number;
    const val = t0 + t1 + t2 + t3;
    const mag = Math.abs(t0) + Math.abs(t1) + Math.abs(t2) + Math.abs(t3);
    if (!Number.isFinite(val) || mag > 3.402823e38) return false;
    CLIP_SCRATCH[row] = val;
    ERR_SCRATCH[row] = 8 * 2 ** -23 * (mag + 1);
  }
  const w = CLIP_SCRATCH[3] as number;
  const wErr = ERR_SCRATCH[3] as number;
  const z = CLIP_SCRATCH[2] as number;
  const zErr = ERR_SCRATCH[2] as number;
  if (!(w > wErr) || w - z <= wErr + zErr) return false;
  const x = (CLIP_SCRATCH[0] as number) / w;
  const y = (CLIP_SCRATCH[1] as number) / w;
  const ex = ((ERR_SCRATCH[0] as number) + Math.abs(x) * wErr) / (w - wErr);
  const ey = ((ERR_SCRATCH[1] as number) + Math.abs(y) * wErr) / (w - wErr);
  bounds[0] = Math.min(bounds[0] as number, (x - ex) * 0.5 + 0.5);
  bounds[1] = Math.min(bounds[1] as number, 0.5 - (y + ey) * 0.5);
  bounds[2] = Math.max(bounds[2] as number, (x + ex) * 0.5 + 0.5);
  bounds[3] = Math.max(bounds[3] as number, 0.5 - (y - ey) * 0.5);
  return true;
}

function expandScissorForMedium(
  item: FroxelVolumetricMediumInput | undefined,
  cameraPos: readonly [number, number, number],
  viewProj: ArrayLike<number>,
  bounds: Float64Array,
): boolean {
  if (item === undefined || !hasValidBoundedBox(item.boundsMin, item.boundsMax)) return false;
  const bmin = item.boundsMin;
  const bmax = item.boundsMax as readonly [number, number, number];
  if (isCameraInsideBox(bmin, bmax, cameraPos)) return false;
  for (let corner = 0; corner < 8; corner++) {
    const px = corner & 1 ? bmax[0] : bmin[0];
    const py = corner & 2 ? bmax[1] : bmin[1];
    const pz = corner & 4 ? bmax[2] : bmin[2];
    if (!projectScissorCorner(px, py, pz, viewProj, bounds)) return false;
  }
  return true;
}

const SCISSOR_BOUNDS_SCRATCH = new Float64Array(4);

function computeProjectedScissor(
  media: readonly FroxelVolumetricMediumInput[],
  count: number,
  viewProj: ArrayLike<number>,
  cameraPos: readonly [number, number, number],
  width: number,
  height: number,
  resolvedWidth: number,
  resolvedHeight: number,
): readonly [number, number, number, number] | undefined {
  if (count <= 0 || media.length === 0 || viewProj.length !== 16) return undefined;
  SCISSOR_BOUNDS_SCRATCH[0] = Infinity;
  SCISSOR_BOUNDS_SCRATCH[1] = Infinity;
  SCISSOR_BOUNDS_SCRATCH[2] = -Infinity;
  SCISSOR_BOUNDS_SCRATCH[3] = -Infinity;
  for (let i = 0; i < count; i++) {
    if (!expandScissorForMedium(media[i], cameraPos, viewProj, SCISSOR_BOUNDS_SCRATCH)) {
      return undefined;
    }
  }
  const [left, top, right, bottom] = SCISSOR_BOUNDS_SCRATCH as unknown as [
    number,
    number,
    number,
    number,
  ];
  if (!Number.isFinite(left + right + top + bottom)) return undefined;
  const padX = (3 * width) / Math.max(1, resolvedWidth) + 2;
  const padY = (3 * height) / Math.max(1, resolvedHeight) + 2;
  const x = Math.max(0, Math.floor(left * width - padX));
  const y = Math.max(0, Math.floor(top * height - padY));
  const endX = Math.min(width, Math.ceil(right * width + padX));
  const endY = Math.min(height, Math.ceil(bottom * height + padY));
  if (endX <= x || endY <= y || (x === 0 && y === 0 && endX === width && endY === height)) {
    return undefined;
  }
  return [x, y, endX - x, endY - y];
}

const F32_CONVERT = new Float32Array(1);
const U32_CONVERT = new Uint32Array(F32_CONVERT.buffer);
function f32ToU32Bits(v: number): number {
  F32_CONVERT[0] = v;
  return U32_CONVERT[0] ?? 0;
}
function u32BitsToF32(bits: number): number {
  U32_CONVERT[0] = bits >>> 0;
  return F32_CONVERT[0] ?? 0;
}

function buildGlobalMedium(opts: FroxelVolumetricGlobalOptions): FroxelVolumetricMediumInput {
  const density = Number.isFinite(opts.density) ? Math.max(0, opts.density as number) : 0.04;
  const far = Number.isFinite(opts.far) ? Math.max(1, opts.far as number) : 64;
  const sdir = opts.sunDirection ?? [0.4, 0.8, 0.4];
  const len = Math.hypot(sdir[0], sdir[1], sdir[2]) || 1;
  // Global options pass sunDirection pointing TOWARD the light; volume_integrate expects outgoing direction.
  const outDir: readonly [number, number, number] = [
    -sdir[0] / len,
    -sdir[1] / len,
    -sdir[2] / len,
  ];
  return {
    extinction: [density, density, density],
    albedo: opts.albedo ?? [0.45, 0.55, 0.7],
    emission: opts.emission ?? [0, 0, 0],
    anisotropy: opts.anisotropy ?? 0.55,
    maxDistance: far,
    samplingMode: 3,
    lightKind: 'directional',
    lightDirection: outDir,
    lightColor: opts.sunColor ?? [1.0, 0.92, 0.8],
    lightIntensity: opts.sunIntensity ?? 2.0,
    castShadow: opts.castShadow === true,
    heightFalloff: opts.heightFalloff ?? 0,
    baseHeight: opts.baseHeight ?? 0,
    ...(opts.lightFunctionIndex === undefined
      ? {}
      : { lightFunctionIndex: opts.lightFunctionIndex }),
  };
}

function qualityToNeighbors(quality: FroxelVolumetricQuality): 2 | 4 | 8 {
  if (quality === 'low') return 2;
  if (quality === 'medium') return 4;
  return 8;
}

function qualityToTileSize(quality: FroxelVolumetricQuality): number {
  return quality === 'low' ? 8 : 4;
}

function fmtVec3Sig(v: readonly [number, number, number] | undefined, fallback: string): string {
  return v ? `${v[0].toFixed(4)},${v[1].toFixed(4)},${v[2].toFixed(4)}` : fallback;
}

function fmtPunctualSig(l: FroxelVolumetricPunctualLight | undefined): string {
  if (!l) return '';
  return `${l.intensity.toFixed(4)},${l.position[0].toFixed(3)},${l.position[1].toFixed(3)},${l.position[2].toFixed(3)},${l.lightFunctionIndex ?? 0}`;
}

function fmtLocalLightsSig(lights: readonly FroxelVolumetricPunctualLight[] | undefined): string {
  if (!lights || lights.length === 0) return '0';
  const parts = [String(lights.length)];
  for (let i = 0; i < lights.length; i++) {
    parts.push(fmtPunctualSig(lights[i]));
  }
  return parts.join(';');
}

// Only legacy primary lights use an unnormalized phase. Global and atmospheric
// sunlight already used normalized HG before the ECS light-unit distinction.
function primaryLightUnitScale(m: FroxelVolumetricMediumInput, aerial: boolean): number {
  if (m.primaryLightUnits === 'photometric') return 1;
  if (
    m.lightKind === 'directional' &&
    (aerial || (m.densityTextureId === undefined && !hasValidBoundedBox(m.boundsMin, m.boundsMax)))
  )
    return 1;
  return 4 * Math.PI;
}

function formatMediumOpticalSig(m: FroxelVolumetricMediumInput): string {
  return [
    fmtVec3Sig(m.boundsMin, 'u'),
    fmtVec3Sig(m.boundsMax, 'u'),
    m.extinction[0].toFixed(5),
    m.extinction[1].toFixed(5),
    m.extinction[2].toFixed(5),
    fmtVec3Sig(m.albedo, '0,0,0'),
    fmtVec3Sig(m.emission, '0.0000,0.0000,0.0000'),
    m.anisotropy.toFixed(4),
    m.maxDistance.toFixed(4),
    m.globalFogEntity ?? -1,
    m.heightFalloff ?? 0,
    m.baseHeight ?? 0,
    m.samplingMode ?? 3,
    m.densityTextureId ?? 0,
    m.lightKind,
    m.primaryLightUnits ?? 'legacy',
    (m.lightIntensity ?? 1).toFixed(4),
    fmtVec3Sig(m.lightColor, '1.0000,1.0000,1.0000'),
    fmtVec3Sig(m.lightDirection, '0.0000,-1.0000,0.0000'),
    fmtVec3Sig(m.lightPosition, '0.0000,0.0000,0.0000'),
    m.lightFunctionIndex ?? 0,
    fmtPunctualSig(m.pointLight),
    fmtPunctualSig(m.spotLight),
    fmtLocalLightsSig(m.localLights),
    m.revision ?? 0,
  ].join(':');
}

function computeOpticalSignature(
  media: readonly FroxelVolumetricMediumInput[],
  lfBindings: FroxelVolumetricLightFunctionBindings | undefined,
  aerial: boolean,
  frame: KernelStandardPipelineFrame,
  hasSpotShadow: boolean,
): string {
  const parts: string[] = [
    String(media.length),
    String(aerial),
    String(lfBindings?.revision ?? 0),
    String(lfBindings?.primaryDirLfIndex ?? 0),
  ];
  for (let i = 0; i < media.length; i++) {
    const m = media[i];
    if (m !== undefined) {
      parts.push(formatMediumOpticalSig(m));
      const sp = m.spotLight;
      if (sp?.shadowEntity !== undefined) {
        const layer = resolveSpotShadowLayer(sp, frame, 0, m.castShadow === true, hasSpotShadow, 0);
        parts.push(
          `spot:${sp.shadowEntity}:${layer}:${sp.shadowBias}:${sp.shadowIntensity}:${sp.pcfWidth}`,
        );
      }
    }
  }
  return parts.join('|');
}

function resolveInitialFroxelMedia(
  options: FroxelVolumetricFogFeatureOptions,
): readonly FroxelVolumetricMediumInput[] {
  if (options.initialMedia !== undefined && options.initialMedia.length > 0) {
    return options.initialMedia.slice(0, MAX_FROXEL_VOLUMETRIC_OWNERS);
  }
  if (
    options.density !== undefined ||
    options.far !== undefined ||
    options.albedo !== undefined ||
    options.sunIntensity !== undefined
  ) {
    return [buildGlobalMedium(options)];
  }
  return [];
}

function isAnyFroxelMediumVisible(
  activeMedia: readonly FroxelVolumetricMediumInput[],
  count: number,
  frame: KernelStandardPipelineFrame,
  scene: Pick<KernelStandardPipelineFrame, 'width' | 'height'>,
): boolean {
  for (let i = 0; i < count; i++) {
    const m = activeMedia[i];
    if (m === undefined) continue;
    if (!hasValidBoundedBox(m.boundsMin, m.boundsMax)) return true;
    if (
      isBoundsVisibleInFrustum(
        m.boundsMin,
        m.boundsMax as readonly [number, number, number],
        frame.camera.position,
        frame.camera.viewProj,
        frame.camera.view,
        scene.width,
        scene.height,
      )
    ) {
      return true;
    }
  }
  return false;
}

function resolveFroxelMemberBounds(
  m: FroxelVolumetricMediumInput,
  camX: number,
  camY: number,
  camZ: number,
): {
  readonly maxDist: number;
  readonly bminX: number;
  readonly bminY: number;
  readonly bminZ: number;
  readonly bmaxX: number;
  readonly bmaxY: number;
  readonly bmaxZ: number;
} {
  const maxDist = Math.max(0.5, m.maxDistance);
  if (hasValidBoundedBox(m.boundsMin, m.boundsMax)) {
    const bmin = m.boundsMin as readonly [number, number, number];
    const bmax = m.boundsMax as readonly [number, number, number];
    return {
      maxDist,
      bminX: bmin[0],
      bminY: bmin[1],
      bminZ: bmin[2],
      bmaxX: bmax[0],
      bmaxY: bmax[1],
      bmaxZ: bmax[2],
    };
  }
  return {
    maxDist,
    bminX: camX - maxDist,
    bminY: camY - maxDist,
    bminZ: camZ - maxDist,
    bmaxX: camX + maxDist,
    bmaxY: camY + maxDist,
    bmaxZ: camZ + maxDist,
  };
}

const injectBindGroupLayout = [
  { binding: 0, buffer: { type: 'uniform' as const } },
  { binding: 1, texture: { sampleType: 'depth' as const, viewDimension: '2d-array' as const } },
  { binding: 2, sampler: { type: 'comparison' as const } },
  { binding: 3, buffer: { type: 'uniform' as const } },
  {
    binding: 4,
    storageTexture: {
      access: 'write-only' as const,
      format: 'rgba8unorm' as const,
      viewDimension: '2d-array' as const,
    },
  },
  { binding: 5, buffer: { type: 'read-only-storage' as const } },
  { binding: 6, buffer: { type: 'uniform' as const } },
  { binding: 7, buffer: { type: 'uniform' as const } },
  { binding: 8, texture: { sampleType: 'depth' as const, viewDimension: '2d-array' as const } },
];

interface FroxelComputeResources {
  readonly lightDataBufferId: BufferId;
  readonly lfInfoBufferId: BufferId;
  readonly injectShaderId: ShaderProgramId;
  readonly integrateShaderId: ShaderProgramId;
  readonly integrateMsaaShaderId: ShaderProgramId;
  readonly temporalShaderId: ShaderProgramId;
}

function createFroxelComputeResources(
  assets: KernelAssetApi,
  featureName: string,
  lightDataBytes: number,
  lightDataU8: Uint8Array,
  lfInfoCapacityBytes: number,
  regShader: (
    desc: Parameters<KernelAssetApi['registerShaderProgram']>[0],
  ) => Result<ShaderProgramId, KernelError>,
): Result<FroxelComputeResources, KernelError> {
  const lightDataBufRes = assets.createBuffer(
    {
      size: lightDataBytes,
      usage: GPU_BUF_STORAGE | GPU_BUF_COPY_DST,
      label: `${featureName}.light-data`,
    },
    lightDataU8,
  );
  if (!lightDataBufRes.ok) return lightDataBufRes;
  const lightDataBufferId = lightDataBufRes.value;

  const initialLfBytes = new Uint8Array(lfInfoCapacityBytes);
  const lfInfoBufRes = assets.createBuffer(
    {
      size: lfInfoCapacityBytes,
      usage: GPU_BUF_STORAGE | GPU_BUF_COPY_DST,
      label: `${featureName}.light-function-info`,
    },
    initialLfBytes,
  );
  if (!lfInfoBufRes.ok) {
    assets.destroyBuffer(lightDataBufferId);
    return lfInfoBufRes;
  }
  const lfInfoBufferId = lfInfoBufRes.value;

  const cleanupBuffers = (): void => {
    assets.destroyBuffer(lfInfoBufferId);
    assets.destroyBuffer(lightDataBufferId);
  };

  const buildIntegrateBindGroupLayout = (msaaDepth: boolean) => [
    { binding: 0, texture: { sampleType: 'float' as const, viewDimension: '2d-array' as const } },
    {
      binding: 1,
      texture: {
        sampleType: 'depth' as const,
        viewDimension: '2d' as const,
        ...(msaaDepth ? { multisampled: true } : {}),
      },
    },
    {
      binding: 2,
      storageTexture: {
        access: 'write-only' as const,
        format: 'rgba16float' as const,
        viewDimension: '2d' as const,
      },
    },
    { binding: 3, buffer: { type: 'uniform' as const } },
    { binding: 4, buffer: { type: 'uniform' as const } },
    { binding: 5, sampler: { type: 'filtering' as const } },
    { binding: 6, texture: { sampleType: 'float' as const, viewDimension: '3d' as const } },
    { binding: 7, sampler: { type: 'filtering' as const } },
    { binding: 8, buffer: { type: 'read-only-storage' as const } },
    { binding: 9, buffer: { type: 'uniform' as const } },
    { binding: 10, texture: { sampleType: 'float' as const, viewDimension: '2d' as const } },
    { binding: 11, sampler: { type: 'filtering' as const } },
    { binding: 12, texture: { sampleType: 'float' as const, viewDimension: '2d' as const } },
    { binding: 13, sampler: { type: 'filtering' as const } },
    { binding: 14, texture: { sampleType: 'float' as const, viewDimension: '2d' as const } },
    { binding: 15, buffer: { type: 'read-only-storage' as const } },
    ...Array.from({ length: MAX_FROXEL_VOLUMETRIC_OWNERS - 1 }, (_, i) => ({
      binding: 16 + i,
      texture: { sampleType: 'float' as const, viewDimension: '3d' as const },
    })),
    {
      binding: 26,
      storageTexture: {
        access: 'write-only' as const,
        format: 'r32float' as const,
        viewDimension: '2d' as const,
      },
    },
  ];
  const temporalBindGroupLayout = [
    { binding: 0, texture: { sampleType: 'float' as const, viewDimension: '2d' as const } },
    { binding: 1, texture: { sampleType: 'float' as const, viewDimension: '2d' as const } },
    {
      binding: 2,
      storageTexture: {
        access: 'write-only' as const,
        format: 'rgba16float' as const,
        viewDimension: '2d' as const,
      },
    },
    { binding: 3, buffer: { type: 'uniform' as const } },
    { binding: 4, buffer: { type: 'uniform' as const } },
    {
      binding: 5,
      texture: { sampleType: 'unfilterable-float' as const, viewDimension: '2d' as const },
    },
    {
      binding: 6,
      texture: { sampleType: 'unfilterable-float' as const, viewDimension: '2d' as const },
    },
  ];

  const injRes = regShader({
    code: VOLUME_INJECT_KERNEL_WGSL,
    computeEntryPoint: 'volume_inject',
    layoutFamilyId: 0,
    bindGroupLayouts: [injectBindGroupLayout],
    label: `${featureName}.inject`,
  });
  if (!injRes.ok) {
    cleanupBuffers();
    return injRes;
  }

  const integRes = regShader({
    code: VOLUME_INTEGRATE_KERNEL_WGSL,
    computeEntryPoint: 'volume_integrate',
    layoutFamilyId: 0,
    bindGroupLayouts: [buildIntegrateBindGroupLayout(false)],
    label: `${featureName}.integrate`,
  });
  if (!integRes.ok) {
    cleanupBuffers();
    return integRes;
  }

  const integMsaaRes = regShader({
    code: VOLUME_INTEGRATE_KERNEL_MSAA_WGSL,
    computeEntryPoint: 'volume_integrate',
    layoutFamilyId: 0,
    bindGroupLayouts: [buildIntegrateBindGroupLayout(true)],
    label: `${featureName}.integrate.msaa`,
  });

  const tmpRes = regShader({
    code: VOLUME_TEMPORAL_KERNEL_WGSL,
    computeEntryPoint: 'volume_temporal',
    layoutFamilyId: 0,
    bindGroupLayouts: [temporalBindGroupLayout],
    label: `${featureName}.temporal`,
  });
  if (!tmpRes.ok) {
    cleanupBuffers();
    return tmpRes;
  }

  return ok({
    lightDataBufferId,
    lfInfoBufferId,
    injectShaderId: injRes.value,
    integrateShaderId: integRes.value,
    integrateMsaaShaderId: integMsaaRes.ok ? integMsaaRes.value : integRes.value,
    temporalShaderId: tmpRes.value,
  });
}

/**
 * Creates the single canonical 4-pass Froxel Volumetric Fog `KernelRenderFeature`.
 *
 * Replaces both legacy duplicate inline-WGSL features (`volumetric-fog-feature` and
 * `volumetric-media-feature`) using the authoritative `@forgeax/engine-shader` `volume/volume-*.wgsl`
 * pipeline with dense `binding(0..N)` indices, `TransientTexturePool` transient froxels,
 * `TemporalHistoryPool` persistent ping-pong history (hooked into `trimPoolTextures()`),
 * Light Function Atlas integration, frustum culling (PR #4077), projected AABB scissor (PR #4087),
 * and profile-selected 3/5/9-tap composite reconstruction (PR #4053/#4058/#4071).
 */
export function createFroxelVolumetricFogFeature(
  assets: KernelAssetApi,
  options: FroxelVolumetricFogFeatureOptions = {},
): Result<FroxelVolumetricFogFeatureHandle, KernelError> {
  const featureName = options.name ?? 'kernel.volumetric-fog';
  const hdrFormat = options.hdrFormat ?? 'rgba16float';
  const supportsCompute = options.supportsCompute !== false;

  let quality: FroxelVolumetricQuality = options.quality ?? 'high';
  let compositeNeighbors: 2 | 4 | 8 = options.compositeNeighbors ?? qualityToNeighbors(quality);
  let froxelTileSize = options.froxelTileSize ?? qualityToTileSize(quality);
  let logicalDepth = Math.max(4, Math.trunc(options.logicalDepth ?? 64));
  let configuredWidth = 64;
  let configuredHeight = 64;
  let froxelExtent = deriveFroxelExtent(
    { width: configuredWidth, height: configuredHeight },
    logicalDepth,
    froxelTileSize,
  );
  let resolvedExtent = deriveFroxelResolvedExtent(
    { width: configuredWidth, height: configuredHeight },
    froxelTileSize,
  );

  // Owned 1x1x1 unit 3D texture for uniform / unused 3D density slots.
  const default3dRes = assets.createTexture(
    {
      width: 1,
      height: 1,
      arrayLayerCount: 1,
      dimension: '3d',
      format: TEXTURE_FORMAT_R8_UNORM,
      label: `${featureName}.default3d`,
    },
    new Uint8Array([255]),
  );
  if (!default3dRes.ok) return default3dRes;
  const defaultDensityTexId: TextureId = default3dRes.value;

  const linearSamplerRes = assets.createSampler({
    magFilter: 'linear',
    minFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
    addressModeW: 'clamp-to-edge',
    label: `${featureName}.linear-sampler`,
  });
  if (!linearSamplerRes.ok) {
    assets.destroyTexture(defaultDensityTexId);
    return linearSamplerRes;
  }
  const linearSamplerId: SamplerId = linearSamplerRes.value;

  const densitySamplerRes = assets.createSampler({
    magFilter: 'linear',
    minFilter: 'linear',
    addressModeU: 'repeat',
    addressModeV: 'repeat',
    addressModeW: 'repeat',
    label: `${featureName}.density-sampler`,
  });
  if (!densitySamplerRes.ok) {
    assets.destroySampler(linearSamplerId);
    assets.destroyTexture(defaultDensityTexId);
    return densitySamplerRes;
  }
  const densitySamplerId: SamplerId = densitySamplerRes.value;

  // Persistent GPU storage buffers for punctual DirectLightSlot[] and LightFunctionAtlasLightInfo[].
  // Only allocate GPU_BUF_STORAGE buffers when `supportsCompute` is true so WebGL2 installs cleanly.
  const lightDataBytes = MAX_VOLUME_CLUSTER_LIGHTS * DIRECT_LIGHT_SLOT_BYTES;
  const lightDataF32 = new Float32Array(MAX_VOLUME_CLUSTER_LIGHTS * DIRECT_LIGHT_SLOT_FLOATS);
  const lightDataU32 = new Uint32Array(lightDataF32.buffer);
  const lightDataU8 = new Uint8Array(lightDataF32.buffer);
  let lightDataBufferId: BufferId | undefined;

  let lfInfoCapacityBytes = 32 * LIGHT_FUNCTION_INFO_STRIDE_BYTES;
  let lfInfoBufferId: BufferId | undefined;
  let lastUploadedLfRevision = -1;

  // Register authoritative WGSL shaders from `@forgeax/engine-shader` (`volume/volume-*.wgsl`).
  const ownedShaders: ShaderProgramId[] = [];
  const regShader = (desc: Parameters<KernelAssetApi['registerShaderProgram']>[0]) => {
    const r = assets.registerShaderProgram(desc);
    if (r.ok) ownedShaders.push(r.value);
    return r;
  };

  let virtualInjectId: ShaderProgramId | undefined;
  let markCoarseId: ShaderProgramId | undefined;

  function installVirtualShadowSampling(targets: KernelPipelineTargets) {
    const table = targets.extraBuffers?.['vsm-page-table'];
    const flags = targets.extraBuffers?.['vsm-page-flags'];
    const pool = targets.extraBuffers?.['vsm-depth-pool'];
    if (table === undefined || flags === undefined || pool === undefined) return ok(undefined);
    if (markCoarseId === undefined) {
      const res = regShader({
        code: buildVsmMarkCoarsePagesWgsl(),
        computeEntryPoint: 'cs_vsm_mark_coarse',
        layoutFamilyId: 0,
        bindGroupLayouts: [
          [
            { binding: 0, buffer: { type: 'uniform' } },
            { binding: 1, buffer: { type: 'storage' } },
          ],
        ],
        label: 'vsm.mark-coarse-pages',
      });
      if (!res.ok) return res;
      markCoarseId = res.value;
    }
    if (virtualInjectId === undefined) {
      const res = regShader({
        code: volumeVirtualShadowInjectWgsl(buildVsmVolumeSamplingWgsl()),
        computeEntryPoint: 'volume_inject',
        layoutFamilyId: 0,
        bindGroupLayouts: [
          [
            ...injectBindGroupLayout,
            { binding: 9, buffer: { type: 'uniform' } },
            { binding: 10, buffer: { type: 'read-only-storage' } },
            { binding: 11, buffer: { type: 'read-only-storage' } },
            { binding: 12, buffer: { type: 'read-only-storage' } },
          ],
        ],
        label: `${featureName}.inject-virtual`,
      });
      if (!res.ok) return res;
      virtualInjectId = res.value;
    }
    targets.setExtraMeta?.('vsm-mark-coarse', () =>
      hasDirectionalShadowMedium(activeMedia) ? markCoarseId : undefined,
    );
    return ok([table, flags, pool]);
  }

  let injectShaderId: ShaderProgramId | undefined;
  let integrateShaderId: ShaderProgramId | undefined;
  let integrateMsaaShaderId: ShaderProgramId | undefined;
  let temporalShaderId: ShaderProgramId | undefined;

  if (supportsCompute) {
    const computeRes = createFroxelComputeResources(
      assets,
      featureName,
      lightDataBytes,
      lightDataU8,
      lfInfoCapacityBytes,
      regShader,
    );
    if (!computeRes.ok) {
      cleanupResources();
      return computeRes;
    }
    lightDataBufferId = computeRes.value.lightDataBufferId;
    lfInfoBufferId = computeRes.value.lfInfoBufferId;
    injectShaderId = computeRes.value.injectShaderId;
    integrateShaderId = computeRes.value.integrateShaderId;
    integrateMsaaShaderId = computeRes.value.integrateMsaaShaderId;
    temporalShaderId = computeRes.value.temporalShaderId;
  }

  // Lazy per-(colorFormat, neighbors, msaa) composite pipeline cache so direct-target rgba8unorm
  // and linear-HDR rgba16float both render cleanly with premultiplied blending (`one, 1-src_alpha`).
  const compositeShaderCache = new Map<string, ShaderProgramId>();
  const getCompositeShader = (
    colorFormat: GPUTextureFormat,
    neighbors: 2 | 4 | 8,
    msaa: boolean,
    occ = false,
  ): ShaderProgramId | undefined => {
    const key = `${occ}:${colorFormat}:${neighbors}:${msaa ? 1 : 0}`;
    const existing = compositeShaderCache.get(key);
    if (existing !== undefined) return existing;
    const code =
      VOLUME_COMPOSITE_WGSL_BY_VARIANT[occ ? 'occ' : 'plain'][msaa ? 'msaa' : '1x'][neighbors];
    const res = regShader({
      code,
      vertexEntryPoint: 'volume_vs',
      fragmentEntryPoint: 'volume_fs',
      layoutFamilyId: 0,
      colorFormats: [colorFormat],
      blendMode: 'premultiplied',
      label: `${featureName}.composite.${neighbors}${msaa ? '.msaa' : ''}`,
    });
    if (!res.ok) return undefined;
    compositeShaderCache.set(key, res.value);
    return res.value;
  };
  // Prewarm primary HDR composite variant so cold compile validates WGSL upfront.
  if (supportsCompute && getCompositeShader(hdrFormat, compositeNeighbors, false) === undefined) {
    cleanupResources();
    return kernelErr(
      'kernel-shader-compile-failed',
      featureName,
      'valid composite shader',
      'failed to register composite shader',
    );
  }

  // Shared or locally-owned TemporalHistoryPool (renderer's pool is trimmed automatically by `trimPoolTextures()`).
  const ownsHistoryPool = options.historyPool === undefined;
  const historyPool = options.historyPool ?? new TemporalHistoryPool(assets);
  const endpointKey = `${featureName}.endpoint-history`;
  const historyKey = `${featureName}.resolved-history`;

  // Per-frame staging scratch (zero heap allocations on steady-state frames).
  const viewUboF32 = new Float32Array(VOLUME_VIEW_UBO_FLOATS);
  const viewUboU32 = new Uint32Array(viewUboF32.buffer);
  const viewUboBytes = new Uint8Array(viewUboF32.buffer);
  const volumeSetF32 = new Float32Array(VOLUME_SET_FLOATS);
  const volumeSetBytes = new Uint8Array(volumeSetF32.buffer);
  const sceneParamsBytes = new Uint8Array(volumeSetF32.buffer, 0, VOLUME_MEMBER_FLOATS * 4);
  const clusterUboU32 = new Uint32Array(8);
  const clusterUboBytes = new Uint8Array(clusterUboU32.buffer);
  const shadowParamsF32 = new Float32Array(8);
  const shadowParamsBytes = new Uint8Array(shadowParamsF32.buffer);
  const invVpScratch = new Float32Array(16);
  const prevViewProj = new Float32Array(16);
  const prevCamPos: [number, number, number] = [0, 0, 0];
  let hasPrevCamera = false;
  let lastViewHistoryKey: string | undefined;
  let lastOpticalSignature = '';
  let historyValidThisFrame = false;
  let lastEndpointSlot: TemporalHistorySlot | undefined;
  let lastHistoryVersion = 0;
  let priorColorWrite: TextureId | undefined;
  let priorEndpointWrite: TextureId | undefined;
  const previousTranslation = [0, 0, 0] as [number, number, number];
  let lastActiveSlot: TemporalHistorySlot | undefined;

  let activeMedia: readonly FroxelVolumetricMediumInput[] = resolveInitialFroxelMedia(options);
  let lfBindings: FroxelVolumetricLightFunctionBindings | undefined;
  let frameVisible = false;
  let lastFrustumCulled = false;
  let lastScissorRect: readonly [number, number, number, number] | undefined;
  let lastFramePreparedId = -1;
  let frameCounter = 0;
  let activeProjectorTexId: TextureId | undefined;
  const activeDensityTexIds: (TextureId | undefined)[] = new Array(MAX_FROXEL_VOLUMETRIC_OWNERS);
  let disposed = false;

  function cleanupResources(): void {
    for (const s of ownedShaders) {
      assets.destroyShaderProgram(s);
    }
    ownedShaders.length = 0;
    if (lfInfoBufferId !== undefined) {
      assets.destroyBuffer(lfInfoBufferId);
      lfInfoBufferId = undefined;
    }
    if (lightDataBufferId !== undefined) {
      assets.destroyBuffer(lightDataBufferId);
      lightDataBufferId = undefined;
    }
    assets.destroySampler(densitySamplerId);
    assets.destroySampler(linearSamplerId);
    assets.destroyTexture(defaultDensityTexId);
  }

  function ensureLfBufferUploaded(): void {
    if (!supportsCompute || lfInfoBufferId === undefined) return;
    if (lfBindings === undefined) return;
    if (lfBindings.revision === lastUploadedLfRevision) return;
    const bytes = lfBindings.infoBytes;
    if (bytes === undefined || bytes.byteLength === 0) {
      lastUploadedLfRevision = lfBindings.revision;
      return;
    }
    if (bytes.byteLength > lfInfoCapacityBytes) {
      const nextCap = Math.max(bytes.byteLength, lfInfoCapacityBytes * 2);
      const nextBuf = assets.createBuffer({
        size: nextCap,
        usage: GPU_BUF_STORAGE | GPU_BUF_COPY_DST,
        label: `${featureName}.light-function-info`,
      });
      if (nextBuf.ok) {
        assets.destroyBuffer(lfInfoBufferId);
        lfInfoBufferId = nextBuf.value;
        lfInfoCapacityBytes = nextCap;
      } else {
        return;
      }
    }
    assets.writeBuffer(lfInfoBufferId, 0, bytes);
    lastUploadedLfRevision = lfBindings.revision;
  }

  function packPunctualSlot(
    slotIndex: number,
    kindCode: 0 | 1, // 0=point, 1=spot
    light: FroxelVolumetricPunctualLight,
    spotTile: number,
    unitScale = 1,
  ): void {
    const intensity = light.intensity * unitScale;
    const base = slotIndex * DIRECT_LIGHT_SLOT_FLOATS;
    lightDataF32[base] = light.position[0];
    lightDataF32[base + 1] = light.position[1];
    lightDataF32[base + 2] = light.position[2];
    const invRangeSq =
      Number.isFinite(light.range) && light.range > 0 && light.range < 1e8
        ? 1 / (light.range * light.range)
        : 0;
    lightDataF32[base + 3] = invRangeSq;

    lightDataF32[base + 4] = light.color[0] * intensity;
    lightDataF32[base + 5] = light.color[1] * intensity;
    lightDataF32[base + 6] = light.color[2] * intensity;
    lightDataF32[base + 7] = kindCode === 0 ? light.decay : (light.innerCos ?? 0.9);

    const dir = light.direction ?? [0, -1, 0];
    lightDataF32[base + 8] = dir[0];
    lightDataF32[base + 9] = dir[1];
    lightDataF32[base + 10] = dir[2];
    lightDataF32[base + 11] = kindCode === 1 ? (light.outerCos ?? 0.7) : 0;

    lightDataF32[base + 12] = light.shadowBias ?? 0.0015;
    lightDataF32[base + 13] = 0;
    lightDataF32[base + 14] = light.shadowIntensity ?? 1.0;
    lightDataF32[base + 15] = 0;

    const pcfWidth = Math.max(1, Math.min(255, Math.trunc(light.pcfWidth ?? 3)));
    const lfIdx = Math.max(0, Math.min(0xffff, Math.trunc(light.lightFunctionIndex ?? 0)));
    lightDataU32[base + 16] = (kindCode & 0xff) | (pcfWidth << 8) | (lfIdx << 16);

    if (kindCode === 1 && (spotTile >= 0 || light.hasProjector === true)) {
      const clampedTile = Math.max(0, Math.min(3, spotTile >= 0 ? spotTile : 0));
      const projBit = light.hasProjector === true ? 0x40000000 : 0;
      lightDataU32[base + 17] = (clampedTile | projBit) >>> 0;
    } else {
      lightDataU32[base + 17] = 0xffffffff;
    }
    lightDataU32[base + 18] = 0;
    lightDataU32[base + 19] = 0;

    lightDataU32[base + 20] = 0xffffffff;
    lightDataU32[base + 21] = kindCode === 1 ? f32ToU32Bits(light.decay) : 0;
    lightDataU32[base + 22] = 0;
    lightDataU32[base + 23] = 0;

    lightDataF32[base + 24] = 0;
    lightDataF32[base + 25] = 0;
    lightDataF32[base + 26] = 0;
    lightDataF32[base + 27] = 0;
  }

  function assignSpotShadowTile(
    sp: FroxelVolumetricPunctualLight,
    frame: KernelStandardPipelineFrame,
    csmCount: number,
    mediumCastShadow: boolean,
    hasSpotShadow: boolean,
    spotTileCursor: number,
  ): { readonly assignedTile: number; readonly nextCursor: number } {
    const spotLayer = resolveSpotShadowLayer(
      sp,
      frame,
      csmCount,
      mediumCastShadow,
      hasSpotShadow,
      spotTileCursor,
    );
    // Several media may select the same light. Share its projection, not
    // the medium ordinal, so repeated links cannot exhaust the four tiles.
    if (sp.shadowEntity !== undefined && spotLayer >= 0 && !sp.hasProjector && !sp.lightViewProj) {
      for (let tile = 0; tile < spotTileCursor; tile++) {
        if (shadowParamsF32[4 + tile] === spotLayer) {
          return { assignedTile: tile, nextCursor: spotTileCursor };
        }
      }
    }
    if (
      spotTileCursor >= 4 ||
      (spotLayer < 0 && sp.hasProjector !== true && sp.lightViewProj === undefined)
    ) {
      return { assignedTile: -1, nextCursor: spotTileCursor };
    }
    const assignedTile = spotTileCursor;
    const spotVp =
      sp.lightViewProj ?? (spotLayer >= 0 ? frame.spotShadowVps?.[spotLayer] : undefined);
    if (spotVp !== undefined && spotVp.length === 16) {
      viewUboF32.set(spotVp, 132 + assignedTile * 16);
    }
    if (spotLayer >= 0) {
      shadowParamsF32[4 + assignedTile] = spotLayer;
    }
    if (sp.projectorTextureId !== undefined && activeProjectorTexId === undefined) {
      activeProjectorTexId = sp.projectorTextureId;
    }
    return { assignedTile, nextCursor: spotTileCursor + 1 };
  }

  function rebasePreviousFogView(frame: KernelStandardPipelineFrame): void {
    if (!historyValidThisFrame) return;
    // Previous VP expects coordinates relative to the previous view origin.
    const t = frame.camera.preViewTranslation;
    const dx = previousTranslation[0] - (t?.[0] ?? 0);
    const dy = previousTranslation[1] - (t?.[1] ?? 0);
    const dz = previousTranslation[2] - (t?.[2] ?? 0);
    for (let row = 0; row < 4; row++) {
      viewUboF32[224 + row] =
        (prevViewProj[12 + row] ?? 0) +
        dx * (prevViewProj[row] ?? 0) +
        dy * (prevViewProj[4 + row] ?? 0) +
        dz * (prevViewProj[8 + row] ?? 0);
    }
    viewUboF32[232] = prevCamPos[0] - dx;
    viewUboF32[233] = prevCamPos[1] - dy;
    viewUboF32[234] = prevCamPos[2] - dz;
  }

  function packFroxelViewUbo(
    frame: KernelStandardPipelineFrame,
    scene: Pick<KernelStandardPipelineFrame, 'width' | 'height'>,
    hasShadowTarget: boolean,
    hasSpotShadowTarget: boolean,
    hasAtmosphereLut: boolean,
  ): { readonly csmCount: number; readonly hasSpotShadow: boolean } {
    viewUboF32.fill(0);
    viewUboF32.set(frame.camera.viewProj, 0);
    kernelMat4Invert(frame.camera.viewProj, invVpScratch);
    const primaryDir = activeMedia[0]?.lightDirection ?? frame.fallbackLightDir;
    viewUboF32[16] = primaryDir[0];
    viewUboF32[17] = primaryDir[1];
    viewUboF32[18] = primaryDir[2];
    viewUboU32[19] = 0xffffffff;
    // Pack UE 5.9 VolumetricFog.usf isotropic SkyLight ambient in-scattering radiance
    // into view.lightColor (otherwise unused by volume-inject/volume-integrate) so shadowed
    // air retains realistic sky/ground ambient bounce instead of extinguishing to dead black.
    const sl = frame.skylight;
    if (sl !== undefined && (sl.intensity ?? 1) > 0) {
      const skyScale = (sl.intensity ?? 1) / (4 * Math.PI);
      const gc = sl.groundColor ?? sl.skyColor;
      viewUboF32[20] = (sl.skyColor[0] + gc[0]) * 0.5 * skyScale;
      viewUboF32[21] = (sl.skyColor[1] + gc[1]) * 0.5 * skyScale;
      viewUboF32[22] = (sl.skyColor[2] + gc[2]) * 0.5 * skyScale;
    } else {
      viewUboF32[20] = 0;
      viewUboF32[21] = 0;
      viewUboF32[22] = 0;
    }
    viewUboF32[23] = scene.width;
    viewUboF32[24] = frame.camera.position[0];
    viewUboF32[25] = frame.camera.position[1];
    viewUboF32[26] = frame.camera.position[2];
    viewUboF32[27] = scene.height;

    const projRange = extractProjectionNearFar(frame.camera);
    const csmCount = packVolumeCsmAndShadowParams(
      viewUboF32,
      shadowParamsF32,
      invVpScratch,
      frame,
      activeMedia,
      hasShadowTarget,
      hasSpotShadowTarget,
      Math.max(projRange.far, 100),
    );
    const prevPos = hasPrevCamera ? prevCamPos : frame.camera.position;
    viewUboF32.set(frame.camera.viewProj, 196);
    viewUboF32.set(hasPrevCamera ? prevViewProj : frame.camera.viewProj, 212);
    viewUboF32[228] = projRange.near;
    viewUboF32[229] = projRange.far;
    viewUboF32[230] = projRange.isOrtho;
    viewUboF32[232] = prevPos[0];
    viewUboF32[233] = prevPos[1];
    viewUboF32[234] = prevPos[2];
    rebasePreviousFogView(frame);
    viewUboF32[235] = historyValidThisFrame ? 1.0 : 0.0;

    const atmo = frame.atmosphereAerial;
    if (hasAtmosphereLut && atmo !== undefined) {
      const translation = frame.camera.preViewTranslation;
      viewUboF32[292] = (translation?.[0] ?? 0) * 0.001;
      viewUboF32[293] = (translation?.[1] ?? 0) * 0.001;
      viewUboF32[294] = (translation?.[2] ?? 0) * 0.001;
      viewUboF32[295] = atmo.planetRadius * 0.001;
      viewUboF32[312] = atmo.atmosphereHeight * 0.001;
      viewUboF32[319] = 1.0;
    }
    const primaryLfIdx = activeMedia[0]?.lightFunctionIndex ?? lfBindings?.primaryDirLfIndex ?? 0;
    viewUboF32[352] = u32BitsToF32(primaryLfIdx);
    viewUboF32[353] = lfBindings?.uvSpan ?? 0;
    viewUboF32[354] = u32BitsToF32(lfBindings?.formatFlags ?? 0);
    return { csmCount, hasSpotShadow: hasSpotShadowTarget && frame.hasShadowLight };
  }

  function resolveMemberPointLight(m: FroxelVolumetricMediumInput): FroxelVolumetricPunctualLight {
    return (
      m.pointLight ?? {
        position: m.lightPosition ?? [0, 2, 0],
        color: m.lightColor ?? [1, 1, 1],
        intensity: m.lightIntensity ?? 1,
        range: m.lightRange ?? 50,
        decay: m.lightDecay ?? 2,
        lightFunctionIndex: m.lightFunctionIndex,
      }
    );
  }

  function resolveMemberSpotLight(m: FroxelVolumetricMediumInput): FroxelVolumetricPunctualLight {
    return (
      m.spotLight ?? {
        position: m.lightPosition ?? [0, 4, 0],
        direction: m.lightDirection ?? [0, -1, 0],
        color: m.lightColor ?? [1, 1, 1],
        intensity: m.lightIntensity ?? 1,
        range: m.lightRange ?? 50,
        decay: m.lightDecay ?? 2,
        innerCos: m.lightInnerCos ?? 0.9,
        outerCos: m.lightOuterCos ?? 0.7,
        lightFunctionIndex: m.lightFunctionIndex,
      }
    );
  }

  function packFroxelMemberPunctualLights(
    m: FroxelVolumetricMediumInput,
    frame: KernelStandardPipelineFrame,
    csmCount: number,
    hasSpotShadow: boolean,
    cursors: { lightSlot: number; spotTile: number },
  ): {
    readonly pointSlot: number;
    readonly spotSlot: number;
    readonly lightMode: number;
    readonly localStart: number;
    readonly localCount: number;
  } {
    let pointSlot = -1;
    let spotSlot = -1;
    const hasPoint = m.lightKind === 'point' || m.lightKind === 'point-spot';
    const hasSpot = m.lightKind === 'spot' || m.lightKind === 'point-spot';
    if (hasPoint && cursors.lightSlot < MAX_VOLUME_CLUSTER_LIGHTS) {
      pointSlot = cursors.lightSlot++;
      packPunctualSlot(
        pointSlot,
        0,
        resolveMemberPointLight(m),
        -1,
        primaryLightUnitScale(m, false),
      );
    }
    if (hasSpot && cursors.lightSlot < MAX_VOLUME_CLUSTER_LIGHTS) {
      spotSlot = cursors.lightSlot++;
      const sp = resolveMemberSpotLight(m);
      const tileResult = assignSpotShadowTile(
        sp,
        frame,
        csmCount,
        m.castShadow === true,
        hasSpotShadow,
        cursors.spotTile,
      );
      cursors.spotTile = tileResult.nextCursor;
      packPunctualSlot(spotSlot, 1, sp, tileResult.assignedTile, primaryLightUnitScale(m, false));
    }
    const localStart = cursors.lightSlot;
    let localCount = 0;
    const locals = m.localLights;
    if (locals !== undefined) {
      for (let i = 0; i < locals.length && cursors.lightSlot < MAX_VOLUME_CLUSTER_LIGHTS; i++) {
        const local = locals[i];
        if (local === undefined) continue;
        const slot = cursors.lightSlot++;
        packPunctualSlot(slot, local.kind === 'spot' ? 1 : 0, local, -1);
        localCount++;
      }
    }
    const lightMode = (pointSlot >= 0 ? 1 : 0) | (spotSlot >= 0 ? 2 : 0);
    return { pointSlot, spotSlot, lightMode, localStart, localCount };
  }

  function packSingleFroxelMemberRow(
    m: FroxelVolumetricMediumInput,
    offset: number,
    count: number,
    bounds: ReturnType<typeof resolveFroxelMemberBounds>,
    slots: {
      readonly pointSlot: number;
      readonly spotSlot: number;
      readonly lightMode: number;
      readonly localStart: number;
      readonly localCount: number;
    },
    frame: KernelStandardPipelineFrame,
  ): void {
    const samplingLane = m.densityTextureId !== undefined ? (m.samplingMode ?? 0) : 3;
    volumeSetF32[offset] = bounds.bminX;
    volumeSetF32[offset + 1] = bounds.bminY;
    volumeSetF32[offset + 2] = bounds.bminZ;
    // The scene header stores count separately. Only a directional owner
    // with shadow casting enabled may sample this view's virtual sun.
    volumeSetF32[offset + 3] = frame.virtualShadowMapPlan?.active
      ? Number(m.lightKind === 'directional' && m.castShadow === true)
      : count;
    volumeSetF32[offset + 4] = bounds.bmaxX;
    volumeSetF32[offset + 5] = bounds.bmaxY;
    volumeSetF32[offset + 6] = bounds.bmaxZ;
    volumeSetF32[offset + 7] = samplingLane;
    volumeSetF32[offset + 8] = m.extinction[0];
    volumeSetF32[offset + 9] = m.extinction[1];
    volumeSetF32[offset + 10] = m.extinction[2];
    volumeSetF32[offset + 11] = slots.localStart;
    volumeSetF32[offset + 12] = m.albedo[0];
    volumeSetF32[offset + 13] = m.albedo[1];
    volumeSetF32[offset + 14] = m.albedo[2];
    volumeSetF32[offset + 15] = slots.localCount;
    const em = m.emission;
    volumeSetF32[offset + 16] = em ? em[0] : 0;
    volumeSetF32[offset + 17] = em ? em[1] : 0;
    volumeSetF32[offset + 18] = em ? em[2] : 0;
    const ldir = m.lightDirection ?? [0, -1, 0];
    const lcol = m.lightColor ?? [1, 1, 1];
    const lint =
      (m.lightIntensity ?? 1) *
      (m.lightKind === 'directional' ? primaryLightUnitScale(m, viewUboF32[319] === 1) : 1);
    volumeSetF32[offset + 19] = slots.pointSlot;
    volumeSetF32[offset + 20] = ldir[0];
    volumeSetF32[offset + 21] = ldir[1];
    volumeSetF32[offset + 22] = ldir[2];
    volumeSetF32[offset + 23] = m.globalFogEntity === undefined ? 0 : bounds.maxDist;
    volumeSetF32[offset + 24] = lcol[0] * lint;
    volumeSetF32[offset + 25] = lcol[1] * lint;
    volumeSetF32[offset + 26] = lcol[2] * lint;
    volumeSetF32[offset + 27] = slots.spotSlot;
    volumeSetF32[offset + 28] = bounds.maxDist;
    volumeSetF32[offset + 29] = m.anisotropy;
    volumeSetF32[offset + 30] = slots.lightMode;
    volumeSetF32[offset + 31] = historyValidThisFrame ? 1.0 : 0.0;
    volumeSetF32[offset + 32] = m.worldTimeSeconds ?? frame.elapsedSeconds ?? 0;
    volumeSetF32[offset + 33] = frame.deltaSeconds ?? 1 / 60;
    volumeSetF32[offset + 34] = m.heightFalloff ?? 0;
    volumeSetF32[offset + 35] = (m.baseHeight ?? 0) + (frame.camera.preViewTranslation?.[1] ?? 0);
  }

  function packFroxelVolumeSetAndLights(
    frame: KernelStandardPipelineFrame,
    count: number,
    csmCount: number,
    hasSpotShadow: boolean,
  ): number {
    volumeSetF32.fill(0);
    lightDataF32.fill(0);
    const cursors = { lightSlot: 0, spotTile: 0 };
    activeProjectorTexId = undefined;
    for (let i = 0; i < MAX_FROXEL_VOLUMETRIC_OWNERS; i++) activeDensityTexIds[i] = undefined;

    let unionMinX = Infinity;
    let unionMinY = Infinity;
    let unionMinZ = Infinity;
    let unionMaxX = -Infinity;
    let unionMaxY = -Infinity;
    let unionMaxZ = -Infinity;
    let unionMaxDist = 0;
    let globalDepth = 0;
    const [camX, camY, camZ] = frame.camera.position;

    for (let i = 0; i < count; i++) {
      const m = activeMedia[i] as FroxelVolumetricMediumInput;
      const bounds = resolveFroxelMemberBounds(m, camX, camY, camZ);
      unionMinX = Math.min(unionMinX, bounds.bminX);
      unionMinY = Math.min(unionMinY, bounds.bminY);
      unionMinZ = Math.min(unionMinZ, bounds.bminZ);
      unionMaxX = Math.max(unionMaxX, bounds.bmaxX);
      unionMaxY = Math.max(unionMaxY, bounds.bmaxY);
      unionMaxZ = Math.max(unionMaxZ, bounds.bmaxZ);
      if (m.globalFogEntity !== undefined) globalDepth = Math.max(globalDepth, bounds.maxDist);
      unionMaxDist = Math.max(unionMaxDist, bounds.maxDist);
      activeDensityTexIds[i] = m.densityTextureId;
      const slots = packFroxelMemberPunctualLights(m, frame, csmCount, hasSpotShadow, cursors);
      packSingleFroxelMemberRow(m, (i + 1) * VOLUME_MEMBER_FLOATS, count, bounds, slots, frame);
    }

    volumeSetF32.copyWithin(0, VOLUME_MEMBER_FLOATS, 2 * VOLUME_MEMBER_FLOATS);
    volumeSetF32[0] = unionMinX;
    volumeSetF32[1] = unionMinY;
    volumeSetF32[2] = unionMinZ;
    volumeSetF32[3] = count;
    volumeSetF32[4] = unionMaxX;
    volumeSetF32[5] = unionMaxY;
    volumeSetF32[6] = unionMaxZ;
    volumeSetF32[23] = globalDepth;
    volumeSetF32[28] = unionMaxDist;
    volumeSetF32[31] = historyValidThisFrame ? 1.0 : 0.0;
    volumeSetF32[33] = frame.deltaSeconds ?? 1 / 60;

    clusterUboU32.fill(0);
    clusterUboU32[0] = 1;
    clusterUboU32[1] = 1;
    clusterUboU32[2] = 1;
    clusterUboU32[3] = cursors.lightSlot;
    return cursors.lightSlot;
  }

  // A discarded frame may have prepared camera constants without rotating the
  // pool. Only use those constants if both of its writes became the read pair.
  function admitHistoryPair(version: number): boolean {
    const valid =
      lastActiveSlot?.historyValid === true &&
      lastEndpointSlot?.historyValid === true &&
      priorColorWrite === lastActiveSlot.read &&
      priorEndpointWrite === lastEndpointSlot.read &&
      lastHistoryVersion === version;
    priorColorWrite = lastActiveSlot?.write;
    priorEndpointWrite = lastEndpointSlot?.write;
    lastHistoryVersion = version;
    return valid;
  }

  function prepareFrameState(
    frame: KernelStandardPipelineFrame,
    scene: Pick<KernelStandardPipelineFrame, 'width' | 'height'>,
    hasShadowTarget: boolean,
    hasSpotShadowTarget: boolean,
    hasAtmosphereLut: boolean,
  ): void {
    const thisPrepareToken = frameCounter;
    if (lastFramePreparedId === thisPrepareToken) return;
    lastFramePreparedId = thisPrepareToken;

    const count = Math.min(activeMedia.length, MAX_FROXEL_VOLUMETRIC_OWNERS);
    // UE 5.9 FogRendering.cpp: skip froxel VolumetricFog on oblique-clipped planar
    // reflection capture views (where oblique near-plane projection invalidates froxel
    // ray reconstruction and would poison the main view's temporal history).
    if (count === 0 || frame.camera.fogStartsAtMirror === true) {
      frameVisible = false;
      lastFrustumCulled = false;
      lastScissorRect = undefined;
      return;
    }

    // PR #4077: Frustum-cull validated bounded fog sets outside the current view.
    const anyVisible = isAnyFroxelMediumVisible(activeMedia, count, frame, scene);
    frameVisible = anyVisible;
    lastFrustumCulled = !anyVisible;
    if (!anyVisible) {
      lastScissorRect = undefined;
      hasPrevCamera = false;
      return;
    }

    // Check temporal signature & camera continuity (isolate multi-view history keys).
    const opticalSig = computeOpticalSignature(
      activeMedia,
      lfBindings,
      hasAtmosphereLut && frame.atmosphereAerial !== undefined,
      frame,
      hasSpotShadowTarget && frame.hasShadowLight,
    );
    const sigMatches = opticalSig === lastOpticalSignature;
    lastOpticalSignature = opticalSig;
    const viewKey = frame.camera.viewHistoryKey ?? '__default__';
    const sameViewKey = lastViewHistoryKey === viewKey;
    lastViewHistoryKey = viewKey;
    const pairMatches = admitHistoryPair(frame.camera.historyVersion ?? 0);
    historyValidThisFrame = hasPrevCamera && sameViewKey && sigMatches && pairMatches;

    const { csmCount, hasSpotShadow } = packFroxelViewUbo(
      frame,
      scene,
      hasShadowTarget,
      hasSpotShadowTarget,
      hasAtmosphereLut,
    );
    const lightSlotCursor = packFroxelVolumeSetAndLights(frame, count, csmCount, hasSpotShadow);

    if (lightSlotCursor > 0 && lightDataBufferId !== undefined) {
      assets.writeBuffer(lightDataBufferId, 0, lightDataU8);
    }
    ensureLfBufferUploaded();

    // PR #4087: Compute projected screen-space scissor rect for local bounded volumes.
    lastScissorRect = computeProjectedScissor(
      activeMedia,
      count,
      frame.camera.viewProj,
      frame.camera.position,
      scene.width,
      scene.height,
      resolvedExtent.width,
      resolvedExtent.height,
    );

    // Save camera state for next frame's temporal reprojection.
    previousTranslation[0] = frame.camera.preViewTranslation?.[0] ?? 0;
    previousTranslation[1] = frame.camera.preViewTranslation?.[1] ?? 0;
    previousTranslation[2] = frame.camera.preViewTranslation?.[2] ?? 0;
    prevViewProj.set(frame.camera.viewProj);
    prevCamPos[0] = frame.camera.position[0];
    prevCamPos[1] = frame.camera.position[1];
    prevCamPos[2] = frame.camera.position[2];
    hasPrevCamera = true;
  }

  function isComputePipelineReady(): boolean {
    return (
      supportsCompute &&
      lightDataBufferId !== undefined &&
      lfInfoBufferId !== undefined &&
      injectShaderId !== undefined &&
      integrateShaderId !== undefined &&
      temporalShaderId !== undefined
    );
  }

  function allocateFroxelGraphTargets(
    builder: Parameters<KernelRenderFeature<KernelStandardPipelineFrame>['install']>[0],
    packedLayers: number,
    ensureHistorySlot: (endpoint?: boolean) => TemporalHistorySlot | undefined,
  ): Result<
    {
      readonly froxelHandle: KernelGraphTextureHandle;
      readonly resolvedHandle: KernelGraphTextureHandle;
      readonly historyReadHandle: KernelGraphTextureHandle;
      readonly historyWriteHandle: KernelGraphTextureHandle;
      readonly endpointRead: KernelGraphTextureHandle;
      readonly endpointWrite: KernelGraphTextureHandle;
    },
    KernelError
  > {
    const froxelRes = builder.createTexture('volume-froxel', {
      format: 'rgba8unorm',
      dimension: '2d',
      width: froxelExtent.width,
      height: froxelExtent.height,
      arrayLayerCount: packedLayers,
    });
    if (!froxelRes.ok) return froxelRes;

    const resolvedRes = builder.createTexture('volume-resolved-current', {
      format: 'rgba16float',
      dimension: '2d',
      width: resolvedExtent.width,
      height: resolvedExtent.height,
    });
    if (!resolvedRes.ok) return resolvedRes;

    const historyReadRes = builder.importTexture(
      'volume-history',
      {
        format: 'rgba16float',
        dimension: '2d',
        width: resolvedExtent.width,
        height: resolvedExtent.height,
      },
      () => ensureHistorySlot()?.read ?? (0 as never),
    );
    if (!historyReadRes.ok) return historyReadRes;

    const historyWriteRes = builder.importTexture(
      'volume-temporal',
      {
        format: 'rgba16float',
        dimension: '2d',
        width: resolvedExtent.width,
        height: resolvedExtent.height,
      },
      () => ensureHistorySlot()?.write ?? (0 as never),
    );
    if (!historyWriteRes.ok) return historyWriteRes;
    const endpointDesc = {
      format: 'r32float',
      dimension: '2d',
      width: resolvedExtent.width,
      height: resolvedExtent.height,
    } as const;
    const endpointRead = builder.importTexture(
      'volume-endpoint-history',
      endpointDesc,
      () => ensureHistorySlot(true)?.read ?? (0 as never),
    );
    if (!endpointRead.ok) return endpointRead;
    const endpointWrite = builder.importTexture(
      'volume-endpoint-current',
      endpointDesc,
      () => ensureHistorySlot(true)?.write ?? (0 as never),
    );
    if (!endpointWrite.ok) return endpointWrite;

    return ok({
      froxelHandle: froxelRes.value,
      resolvedHandle: resolvedRes.value,
      historyReadHandle: historyReadRes.value,
      historyWriteHandle: historyWriteRes.value,
      endpointRead: endpointRead.value,
      endpointWrite: endpointWrite.value,
    });
  }

  function resolveAtmosphereTransmittanceExtra(
    extras: Readonly<Record<string, KernelGraphTextureHandle>> | undefined,
  ): KernelGraphTextureHandle | undefined {
    if (extras === undefined) return undefined;
    const direct = extras['atmo-lut-transmittance'];
    if (direct !== undefined) return direct;
    const bundle = extras.atmosphere as
      | { readonly transmittance?: KernelGraphTextureHandle | undefined }
      | undefined;
    return bundle?.transmittance;
  }

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: featureName,
    stage: options.stage ?? 'after-transparent',
    after: ['kernel.oit', 'kernel.vfx', 'kernel.water-advanced', 'kernel.volumetric-cloud'],
    before: ['kernel.depth-of-field', 'kernel.taa', 'kernel.tsr', 'kernel.auto-exposure'],
    enabled: options.enabled ?? activeMedia.length > 0,
    install(builder, targets) {
      // Fog composites into scene HDR before upscaling. The froxel grid has its own extent.
      const sceneExtent = targets.sceneExtent;
      const colorTarget = targets.currentColor ?? targets.sceneColor;
      const sceneDepth = targets.sceneDepth;
      if (colorTarget === undefined || sceneDepth === undefined) return ok(undefined);
      if (!isComputePipelineReady() || lightDataBufferId === undefined) {
        return ok(undefined);
      }
      const lightBufId = lightDataBufferId;

      const depthView = builder.view(sceneDepth, { aspect: 'depth-only' });
      // Bind typed `2d-array` shadow handles directly (without `aspect: 'depth-only'`
      // subresource views, which collapse multi-layer textures to a single `2d` layer).
      const shadowTarget = targets.shadowMap;
      const spotShadowTarget = targets.extras?.['standard-shadow-spot'];
      const atmoTransLut = resolveAtmosphereTransmittanceExtra(targets.extras);
      const lfAtlasTex = targets.extras?.['light-function-atlas'];

      // Packed 2D-array froxel visibility target managed by KernelRenderGraph's TransientTexturePool.
      // At least 2 array layers guarantees a default `2d-array` TextureView on both WebGPU and Native wgpu.
      const packedLayers = Math.max(2, Math.ceil(froxelExtent.depth / VOLUME_FROXEL_PACKING_Z));
      // Persistent 2D ping-pong history pair owned by TemporalHistoryPool (reclaimed by trimPoolTextures()).
      const historyUsage =
        GPU_TEX_TEXTURE_BINDING | GPU_TEX_STORAGE_BINDING | GPU_TEX_COPY_SRC | GPU_TEX_COPY_DST;
      const ensureHistorySlot = (endpoint = false): TemporalHistorySlot | undefined => {
        const res = historyPool.acquire(endpoint ? endpointKey : historyKey, {
          width: resolvedExtent.width,
          height: resolvedExtent.height,
          dimension: '2d',
          format: endpoint ? TEXTURE_FORMAT_R32_FLOAT : TEXTURE_FORMAT_RGBA16_FLOAT,
          usage: historyUsage,
        });
        const slot = res.ok ? res.value : undefined;
        if (endpoint) lastEndpointSlot = slot;
        else lastActiveSlot = slot;
        return slot;
      };

      const graphTargetsRes = allocateFroxelGraphTargets(builder, packedLayers, ensureHistorySlot);
      if (!graphTargetsRes.ok) return graphTargetsRes;
      const {
        froxelHandle,
        resolvedHandle,
        historyReadHandle,
        historyWriteHandle,
        endpointRead,
        endpointWrite,
      } = graphTargetsRes.value;

      const froxelDispatchX = Math.ceil(froxelExtent.width / 8);
      const froxelDispatchY = Math.ceil(froxelExtent.height / 8);
      const resolvedDispatchX = Math.ceil(resolvedExtent.width / 8);
      const resolvedDispatchY = Math.ceil(resolvedExtent.height / 8);

      // Pass 1: `volume-inject`
      const virtual = installVirtualShadowSampling(targets);
      if (!virtual.ok) return virtual;
      let injectProgram = injectShaderId;
      let injectBg = 0;
      const injectReads: KernelGraphTextureHandle[] = [];
      if (shadowTarget !== undefined) injectReads.push(shadowTarget);
      if (spotShadowTarget !== undefined) injectReads.push(spotShadowTarget);
      const injectPass = builder.addComputePass('volume-inject', {
        when: (frame) => {
          if (activeMedia.length === 0 || frame.camera.fogStartsAtMirror === true) {
            frameVisible = false;
            lastFrustumCulled = false;
            lastScissorRect = undefined;
            return false;
          }
          frameCounter += 1;
          ensureHistorySlot();
          ensureHistorySlot(true);
          prepareFrameState(
            frame,
            sceneExtent ?? frame,
            shadowTarget !== undefined || frame.csmShadowTextureId !== undefined,
            spotShadowTarget !== undefined || frame.spotShadowTextureId !== undefined,
            atmoTransLut !== undefined,
          );
          return frameVisible;
        },
        ...(virtual.value ? { bufferReads: virtual.value } : {}),
        textureReads: injectReads,
        textureWrites: [froxelHandle],
        prepare: (frame, r) => {
          const viewSlice = r.writeUniform(viewUboBytes);
          const setSlice = r.writeUniform(volumeSetBytes);
          const clusterSlice = r.writeUniform(clusterUboBytes);
          const shadowSlice = r.writeUniform(shadowParamsBytes);
          const b = r.beginBindingSet();
          b.bindUniformSlice(0, viewSlice.offset, viewSlice.length);
          if (shadowTarget !== undefined) {
            r.bindTexture(b, 1, shadowTarget);
          } else {
            bindDepth2dArrayTexture(b, 1, frame.csmShadowTextureId ?? frame.defaultShadowTexture);
          }
          b.bindSampler(2, frame.defaultShadowSampler);
          b.bindUniformSlice(3, setSlice.offset, setSlice.length);
          r.bindTexture(b, 4, froxelHandle);
          b.bindBuffer(5, lightBufId);
          b.bindUniformSlice(6, clusterSlice.offset, clusterSlice.length);
          b.bindUniformSlice(7, shadowSlice.offset, shadowSlice.length);
          if (spotShadowTarget !== undefined) {
            r.bindTexture(b, 8, spotShadowTarget);
          } else {
            bindDepth2dArrayTexture(
              b,
              8,
              frame.spotShadowTextureId ??
                frame.defaultSpotShadowTextureId ??
                frame.defaultShadowTexture,
            );
          }
          const plan = frame.virtualShadowMapPlan;
          injectProgram = injectShaderId;
          if (virtual.value && plan?.active && virtualInjectId !== undefined) {
            b.bindBuffer(9, plan.frameUniformBuffer);
            b.bindBuffer(10, plan.pageTableBuffer);
            b.bindBuffer(11, plan.pageFlagsBuffer);
            b.bindBuffer(12, plan.depthPoolBuffer);
            injectProgram = virtualInjectId;
          }
          injectBg = b.finish();
        },
        encode: (pass) => {
          if (injectBg === 0 || injectProgram === undefined) return;
          pass.dispatch(
            injectProgram,
            injectBg as BindingSetId,
            0,
            0,
            froxelDispatchX,
            froxelDispatchY,
            packedLayers,
          );
        },
      });
      if (!injectPass.ok) return injectPass;

      // Pass 2: `volume-integrate`
      let integrateBg = 0;
      const integrateReads = [
        froxelHandle,
        depthView,
        ...(atmoTransLut === undefined ? [] : [atmoTransLut]),
        ...(lfAtlasTex === undefined ? [] : [lfAtlasTex]),
      ];
      const integratePass = builder.addComputePass('volume-integrate', {
        when: () => frameVisible,
        textureReads: integrateReads,
        textureWrites: [resolvedHandle, endpointWrite],
        prepare: (frame, r) => {
          const setSlice = r.writeUniform(volumeSetBytes);
          const viewSlice = r.writeUniform(viewUboBytes);
          const clusterSlice = r.writeUniform(clusterUboBytes);
          const b = r.beginBindingSet();
          r.bindTexture(b, 0, froxelHandle);
          r.bindTexture(b, 1, depthView);
          r.bindTexture(b, 2, resolvedHandle);
          b.bindUniformSlice(3, setSlice.offset, setSlice.length);
          b.bindUniformSlice(4, viewSlice.offset, viewSlice.length);
          b.bindSampler(5, linearSamplerId);
          b.bindTexture(6, activeDensityTexIds[0] ?? defaultDensityTexId);
          b.bindSampler(7, densitySamplerId);
          b.bindBuffer(8, lightBufId);
          b.bindUniformSlice(9, clusterSlice.offset, clusterSlice.length);
          b.bindTexture(10, activeProjectorTexId ?? frame.defaultWhiteTexture);
          b.bindSampler(11, linearSamplerId);
          if (atmoTransLut !== undefined) r.bindTexture(b, 12, atmoTransLut);
          else b.bindTexture(12, frame.defaultWhiteTexture);
          b.bindSampler(13, linearSamplerId);
          if (lfBindings?.atlasTextureId !== undefined) {
            b.bindTexture(14, lfBindings.atlasTextureId);
          } else if (lfAtlasTex !== undefined) {
            r.bindTexture(b, 14, lfAtlasTex);
          } else {
            b.bindTexture(14, frame.defaultWhiteTexture);
          }
          if (lfInfoBufferId !== undefined) b.bindBuffer(15, lfInfoBufferId);
          for (let oi = 1; oi < MAX_FROXEL_VOLUMETRIC_OWNERS; oi++) {
            b.bindTexture(
              15 + oi,
              activeDensityTexIds[oi] ?? activeDensityTexIds[0] ?? defaultDensityTexId,
            );
          }
          r.bindTexture(b, 26, endpointWrite);
          integrateBg = b.finish();
        },
        encode: (pass, frame) => {
          if (integrateBg === 0 || integrateShaderId === undefined) return;
          const isMsaa = frame.sampleCount === 4;
          pass.dispatch(
            isMsaa && integrateMsaaShaderId !== undefined
              ? integrateMsaaShaderId
              : integrateShaderId,
            integrateBg as BindingSetId,
            0,
            0,
            resolvedDispatchX,
            resolvedDispatchY,
            1,
          );
        },
      });
      if (!integratePass.ok) return integratePass;

      // Pass 3: `volume-temporal`
      let temporalBg = 0;
      const temporalPass = builder.addComputePass('volume-temporal', {
        when: () => frameVisible,
        textureReads: [resolvedHandle, historyReadHandle, endpointWrite, endpointRead],
        textureWrites: [historyWriteHandle],
        prepare: (_frame, r) => {
          // volume-temporal.wgsl reads only the 144-byte scene VolumeParams block (first 36 floats of volumeSet).
          const paramsSlice = r.writeUniform(sceneParamsBytes);
          const viewSlice = r.writeUniform(viewUboBytes);
          const b = r.beginBindingSet();
          r.bindTexture(b, 0, resolvedHandle);
          r.bindTexture(b, 1, historyReadHandle);
          r.bindTexture(b, 2, historyWriteHandle);
          b.bindUniformSlice(3, paramsSlice.offset, paramsSlice.length);
          b.bindUniformSlice(4, viewSlice.offset, viewSlice.length);
          r.bindTexture(b, 5, endpointWrite);
          r.bindTexture(b, 6, endpointRead);
          temporalBg = b.finish();
        },
        encode: (pass) => {
          if (temporalBg === 0 || temporalShaderId === undefined) return;
          pass.dispatch(
            temporalShaderId,
            temporalBg as BindingSetId,
            0,
            0,
            resolvedDispatchX,
            resolvedDispatchY,
            1,
          );
          if (ownsHistoryPool) {
            historyPool.advanceFrame();
          }
        },
      });
      if (!temporalPass.ok) return temporalPass;

      // Pass 4: `volume-composite` (in-place premultiplied alpha blend with PR #4087 projected scissor rect)
      const compositeViewF32 = new Float32Array(60);
      const compositeViewBytes = new Uint8Array(compositeViewF32.buffer);
      let compositeBg = 0;
      const targetFormat = colorTarget.format;
      const occ = targets.extras?.[LIGHT_SHAFT_OCCLUSION_EXTRA_KEY];
      const compositePass = builder.addRasterPass('volume-composite', {
        when: () => frameVisible,
        reads: occ ? [historyWriteHandle, depthView, occ] : [historyWriteHandle, depthView],
        colorAttachments: [
          {
            target: colorTarget,
            loadOp: 'load',
            storeOp: 'store',
          },
        ],
        prepare: (frame, r) => {
          compositeViewF32.set(viewUboF32.subarray(0, 60), 0);
          compositeViewF32[19] =
            frame.preExposure !== undefined &&
            Number.isFinite(frame.preExposure) &&
            frame.preExposure > 0
              ? frame.preExposure
              : 1.0;
          const viewSlice = r.writeUniform(compositeViewBytes);
          const b = r.beginBindingSet();
          r.bindTexture(b, 0, historyWriteHandle);
          b.bindSampler(1, linearSamplerId);
          r.bindTexture(b, 2, depthView);
          b.bindUniformSlice(3, viewSlice.offset, viewSlice.length);
          if (occ) r.bindTexture(b, 4, occ);
          compositeBg = b.finish();
        },
        encode: (pass, frame) => {
          if (compositeBg === 0) return;
          const isMsaa = frame.sampleCount === 4;
          const shader = getCompositeShader(targetFormat, compositeNeighbors, isMsaa, !!occ);
          if (shader === undefined) return;
          const scissor = lastScissorRect;
          if (scissor !== undefined) {
            pass.setScissor(scissor[0], scissor[1], scissor[2], scissor[3]);
          }
          pass.drawFullscreen(shader, compositeBg as BindingSetId);
          if (scissor !== undefined) {
            const scene = sceneExtent ?? frame;
            pass.setScissor(0, 0, scene.width, scene.height);
          }
        },
      });
      if (!compositePass.ok) return compositePass;
      // Resolve at pass preparation so graph reuse observes edits and removals.
      targets.setExtraMeta?.(HEIGHT_FOG_VOLUME_DEPTH, (entity: number) => {
        for (let i = 0; i < Math.min(activeMedia.length, MAX_FROXEL_VOLUMETRIC_OWNERS); i++) {
          const m = activeMedia[i];
          if (m?.globalFogEntity === entity) return m.maxDistance;
        }
        return 0;
      });

      return ok(undefined);
    },
  };

  function recomputeExtents(): boolean {
    const nextFroxel = deriveFroxelExtent(
      { width: configuredWidth, height: configuredHeight },
      logicalDepth,
      froxelTileSize,
    );
    const nextResolved = deriveFroxelResolvedExtent(
      { width: configuredWidth, height: configuredHeight },
      froxelTileSize,
    );
    const changed =
      nextFroxel.width !== froxelExtent.width ||
      nextFroxel.height !== froxelExtent.height ||
      nextFroxel.depth !== froxelExtent.depth ||
      nextResolved.width !== resolvedExtent.width ||
      nextResolved.height !== resolvedExtent.height;
    froxelExtent = nextFroxel;
    resolvedExtent = nextResolved;
    return changed;
  }

  return ok({
    feature,
    featureName,
    setMedia(media) {
      const next =
        media !== undefined && media.length > 0 ? media.slice(0, MAX_FROXEL_VOLUMETRIC_OWNERS) : [];
      const had = activeMedia.length > 0;
      const has = next.length > 0;
      activeMedia = next;
      const firstDepth = next[0]?.densityLogicalDepth;
      let extentChanged = false;
      if (
        typeof firstDepth === 'number' &&
        Number.isFinite(firstDepth) &&
        firstDepth >= 4 &&
        Math.trunc(firstDepth) !== logicalDepth
      ) {
        logicalDepth = Math.trunc(firstDepth);
        extentChanged = recomputeExtents();
      }
      if (!has) {
        hasPrevCamera = false;
        lastOpticalSignature = '';
      }
      return had !== has || extentChanged;
    },
    setGlobalFog(globalOpts) {
      const had = activeMedia.length > 0;
      if (globalOpts === undefined) {
        activeMedia = [];
        hasPrevCamera = false;
        lastOpticalSignature = '';
        return had;
      }
      activeMedia = [buildGlobalMedium(globalOpts)];
      return !had;
    },
    setLightFunctionAtlas(bindings) {
      lfBindings = bindings;
    },
    setQuality(nextQuality) {
      if (nextQuality === quality) return false;
      quality = nextQuality;
      compositeNeighbors = qualityToNeighbors(nextQuality);
      froxelTileSize = qualityToTileSize(nextQuality);
      return recomputeExtents();
    },
    configureExtent(surfaceWidth, surfaceHeight, nextLogicalDepth) {
      const w = Math.max(1, Math.trunc(surfaceWidth));
      const h = Math.max(1, Math.trunc(surfaceHeight));
      const d =
        nextLogicalDepth !== undefined && Number.isFinite(nextLogicalDepth) && nextLogicalDepth >= 4
          ? Math.trunc(nextLogicalDepth)
          : logicalDepth;
      if (w === configuredWidth && h === configuredHeight && d === logicalDepth) {
        return false;
      }
      configuredWidth = w;
      configuredHeight = h;
      logicalDepth = d;
      return recomputeExtents();
    },
    resetHistory() {
      hasPrevCamera = false;
      lastOpticalSignature = '';
      historyPool.invalidate(historyKey);
      historyPool.invalidate(endpointKey);
    },
    trimHistory() {
      hasPrevCamera = false;
      lastOpticalSignature = '';
      historyPool.release(historyKey);
      historyPool.release(endpointKey);
    },
    inspect(graph, bufferSlots = 1) {
      const enabled = activeMedia.length > 0;
      return {
        enabled,
        ownerCount: activeMedia.length,
        passCount: enabled ? 4 : 0,
        froxelExtent,
        resolvedExtent,
        quality,
        compositeNeighbors,
        frustumCulled: lastFrustumCulled,
        scissorRect: lastScissorRect,
        historyValid: historyValidThisFrame,
        resourceFacts: inspectKernelVolumeGraphResources(graph, {
          froxelExtent,
          resolvedExtent,
          parameterBufferCount: enabled ? bufferSlots : 0,
        }),
      };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      activeMedia = [];
      if (ownsHistoryPool) {
        historyPool.dispose();
      } else {
        historyPool.release(historyKey);
        historyPool.release(endpointKey);
      }
      cleanupResources();
    },
  });
}
