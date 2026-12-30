import { computeAtmosphereSkyMeanRadiance } from '../atmosphere-height-fog.js';
import { HEIGHT_FOG_VOLUME_DEPTH } from '../height-fog-range.js';
import { buildVsmMarkCoarsePagesWgsl } from '../virtual-shadow-map/vsm-page-wgsl.js';
import { buildVsmVolumeSamplingWgsl } from '../virtual-shadow-map/vsm-raster-projection-wgsl.js';
// Canonical 4-Pass 3D Froxel Volumetric Fog KernelRenderFeature on KernelRenderGraph:
//   Pass 1 (Compute): `volume-inject`    — MaterialSetupCS (11x 3D density fields, height falloff, bounded AABBs -> 3D VBufferA/B)
//   Pass 2 (Compute): `volume-temporal`  — LightScatteringCS + 3D temporal reprojection (CSM/VSM + Cloud Shadow Beer map +
//                                          Shadowed Local Spot/Point + Atmosphere + LF Atlas + Projector + DynamicGi GI -> 3D history)
//   Pass 3 (Compute): `volume-integrate` — FinalIntegrationCS (analytical Beer-Lambert Z march -> 3D IntegratedLightScattering,
//                                          exported via `volumetric-fog-integrated-3d` for SLW, Forward Transparent & OIT)
//   Pass 4 (Raster):  `volume-composite` — per-pixel 3D trilinear lookup at exact opaque linear depth (zero depth-edge halos)

import {
  buildVolumeComposite3dWgsl,
  buildVolumeScatterTemporal3dWgsl,
  VOLUME_INJECT_3D_WGSL,
  VOLUME_INTEGRATE_3D_WGSL,
} from '../../embedded-wgsl.js';
import { extractProjectionNearFar } from '../depth-pyramid.js';
import { LIGHT_SHAFT_OCCLUSION_EXTRA_KEY } from '../feature-keys.js';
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
  TEXTURE_FORMAT_DEPTH32_FLOAT,
  TEXTURE_FORMAT_R8_UNORM,
  TEXTURE_FORMAT_RGBA16_FLOAT,
} from '../kernel-primitives.js';
import { kernelMat4Invert } from '../math.js';
import { TemporalHistoryPool, type TemporalHistorySlot } from '../temporal-history.js';
import type { KernelStandardCloudShadowSource, KernelStandardPipelineFrame } from '../types.js';

const DEPTH_CUBE_ARRAY_VIEW_SUBRESOURCE = { dimension: 'cube-array' as const };

/** Matches `MAX_VOLUMETRIC_FOG_OWNERS` (`16 - 5 = 11` sampled texture slots). */
import { MAX_FROXEL_VOLUMETRIC_OWNERS } from '../feature-keys.js';

export { MAX_FROXEL_VOLUMETRIC_OWNERS } from '../feature-keys.js';
export const VOLUME_FROXEL_PACKING_Z = 4;

/**
 * Resolves isotropic SkyLight ambient in-scattering radiance
 * for `volume_view.lightColor`:
 * - Non-Atmosphere legacy hemisphere `Skylight` (`frame.skylight.intensity > 0`): hemisphere average
 *   scaled by `intensity / (4 * PI)`.
 * - Physical `Atmosphere` or specified-equirect `Skylight` (`frame.envCubeIntensity > 0`):
 *   active `SkyShPolynomial` L0 DC term (`sh[c*4+3] + sh[(3+c)*4+2] / 3`, matching
 *   `GetSkySHDiffuseSimple(0)`) scaled by `envCubeIntensity`, falling back to analytic physical
 *   atmosphere mean sky radiance tinted by `envCubeTint * envCubeIntensity` before async GPU SH
 *   readback completes.
 * - Absent or zero-intensity `Skylight`: `[0, 0, 0]`.
 */
function resolveSkyShDcRadiance(
  sh: ArrayLike<number> | undefined,
  cubeIntensity: number,
): readonly [number, number, number] | undefined {
  if (sh === undefined || sh.length < 12) return undefined;
  const hasL2 = sh.length >= 23;
  const z2r = hasL2 ? (sh[14] ?? 0) / 3 : 0;
  const z2g = hasL2 ? (sh[18] ?? 0) / 3 : 0;
  const z2b = hasL2 ? (sh[22] ?? 0) / 3 : 0;
  const dcR = Math.max(0, (sh[3] ?? 0) + z2r);
  const dcG = Math.max(0, (sh[7] ?? 0) + z2g);
  const dcB = Math.max(0, (sh[11] ?? 0) + z2b);
  if (dcR > 0 || dcG > 0 || dcB > 0) {
    return [dcR * cubeIntensity, dcG * cubeIntensity, dcB * cubeIntensity];
  }
  return undefined;
}

export function resolveFroxelAmbientSkyInscatter(
  frame: Pick<
    KernelStandardPipelineFrame,
    | 'skylight'
    | 'envCubeSource'
    | 'envCubeIntensity'
    | 'envCubeTint'
    | 'envSkySh'
    | 'atmosphereAerial'
  >,
): readonly [number, number, number] {
  const sl = frame.skylight;
  if (sl !== undefined && (sl.intensity ?? 1) > 0) {
    const skyScale = (sl.intensity ?? 1) / (4 * Math.PI);
    const gc = sl.groundColor ?? sl.skyColor;
    return [
      (sl.skyColor[0] + gc[0]) * 0.5 * skyScale,
      (sl.skyColor[1] + gc[1]) * 0.5 * skyScale,
      (sl.skyColor[2] + gc[2]) * 0.5 * skyScale,
    ];
  }
  const cubeIntensity = frame.envCubeIntensity ?? 0;
  if (!(cubeIntensity > 0)) {
    return [0, 0, 0];
  }
  const shRadiance = resolveSkyShDcRadiance(frame.envSkySh, cubeIntensity);
  if (shRadiance !== undefined) {
    return shRadiance;
  }
  if (frame.envCubeSource === 'physical-atmosphere' && frame.atmosphereAerial !== undefined) {
    const skyMean = computeAtmosphereSkyMeanRadiance(frame.atmosphereAerial);
    const tint = frame.envCubeTint ?? [1, 1, 1];
    return [
      skyMean[0] * tint[0] * cubeIntensity,
      skyMean[1] * tint[1] * cubeIntensity,
      skyMean[2] * tint[2] * cubeIntensity,
    ];
  }
  return [0, 0, 0];
}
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

function bindDepthCubeArrayTexture(b: BindingSetBuilder, slot: number, texId: TextureId): void {
  if (typeof b.bindTextureView === 'function') {
    b.bindTextureView(slot, texId, DEPTH_CUBE_ARRAY_VIEW_SUBRESOURCE);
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
  /** Optional scene-wide local PointLight/SpotLight list scattered with per-light HG phase (parity). */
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
  /** Optional `after-opaque` companion feature that computes 3D `volumetric-fog-integrated-3d` before SLW & transparents. */
  readonly computeFeature: KernelRenderFeature<KernelStandardPipelineFrame>;
  /** Optional `before-medium` companion feature that composites opaque volumetric fog before SLW & transparents. */
  readonly opaqueCompositeFeature: KernelRenderFeature<KernelStandardPipelineFrame>;
  readonly featureName: string;
  /** Sets the active list of bounded and/or global volumetric media (up to 11 owners). Returns true if active state or topology changed. */
  setMedia(media: readonly FroxelVolumetricMediumInput[] | undefined): boolean;
  /** Convenience helper for global unbounded froxel volumetric fog parameters. */
  setGlobalFog(options: FroxelVolumetricGlobalOptions | undefined): boolean;
  /** Updates Light Function Atlas metadata & SSBO bytes sampled by `volume-temporal`. */
  setLightFunctionAtlas(bindings: FroxelVolumetricLightFunctionBindings | undefined): void;
  /** Binds the Volumetric Cloud Beer shadow map source sampled by directional volumetric fog. */
  setCloudShadowSource?(source: KernelStandardCloudShadowSource | undefined): void;
  /** Returns the active maximum froxel distance (> 0 when volumetric fog is enabled). */
  getActiveMaxDistance?(): number;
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

function deriveFroxel3dGridExtent(
  surface: { readonly width: number; readonly height: number },
  logicalDepth: number,
  tileSize: number,
): FroxelVolumetricExtent {
  const maxDim3d = 256;
  const w = Math.max(1, Math.trunc(surface.width));
  const h = Math.max(1, Math.trunc(surface.height));
  const effTile = Math.max(tileSize, Math.ceil(Math.max(w, h) / maxDim3d));
  return {
    width: Math.min(maxDim3d, Math.max(1, Math.ceil(w / effTile))),
    height: Math.min(maxDim3d, Math.max(1, Math.ceil(h / effTile))),
    depth: Math.min(128, Math.max(4, Math.trunc(logicalDepth))),
  };
}

/** Inspects REAL compiled `KernelRenderGraph` allocations for the volume resources. */
const VOLUME_HISTORY_RESOURCE_NAMES = new Set([
  'volume-history',
  'volume-temporal',
  'volume-scatter-history-read',
  'volume-scatter-history-write',
]);

function estimateResourceBytes(
  resource: CompiledKernelGraphInfo['resources'][number],
  bytesPerSample: number,
  useLayers = true,
): number {
  if (resource.estimatedBytes > 0) return resource.estimatedBytes;
  const z = useLayers ? Math.max(1, resource.arrayLayerCount) : 1;
  return resource.width * resource.height * z * bytesPerSample;
}

interface VolumeGraphResourceAccumulator {
  currentBytes: number;
  historyBytes: number;
  scratchBytes: number;
  sampleCount: number;
  resolvedPixelCount: number;
  textureCount: number;
  readonly seenNames: Set<string>;
}

function accumulateVolumeGraphResource(
  acc: VolumeGraphResourceAccumulator,
  resource: CompiledKernelGraphInfo['resources'][number],
): void {
  const { name } = resource;
  if (name === 'volume-vbuffer-a' || name === 'volume-vbuffer-b') {
    acc.scratchBytes += estimateResourceBytes(resource, 8);
    if (name === 'volume-vbuffer-a') {
      acc.sampleCount = resource.width * resource.height * Math.max(1, resource.arrayLayerCount);
    }
  } else if (name === 'volume-integrated-3d') {
    acc.currentBytes += estimateResourceBytes(resource, 8);
    acc.resolvedPixelCount = resource.width * resource.height;
  } else if (name === 'volume-froxel') {
    acc.scratchBytes += estimateResourceBytes(resource, 4);
    acc.sampleCount =
      resource.width *
      resource.height *
      Math.max(1, resource.arrayLayerCount) *
      VOLUME_FROXEL_PACKING_Z;
  } else if (name === 'volume-resolved-current') {
    acc.currentBytes += estimateResourceBytes(resource, 8, false);
    acc.resolvedPixelCount = resource.width * resource.height;
  } else if (VOLUME_HISTORY_RESOURCE_NAMES.has(name)) {
    acc.historyBytes += estimateResourceBytes(resource, 8);
  } else {
    return;
  }
  acc.textureCount += 1;
  acc.seenNames.add(name);
}

export function inspectKernelVolumeGraphResources(
  graph: CompiledKernelGraphInfo | undefined,
  options: {
    readonly froxelExtent: FroxelVolumetricExtent;
    readonly resolvedExtent: FroxelVolumetricExtent;
    readonly generation?: number | undefined;
    readonly ownerCount?: number | undefined;
    readonly parameterBufferCount?: number | undefined;
  },
): FroxelVolumetricResourceFacts {
  const acc: VolumeGraphResourceAccumulator = {
    currentBytes: 0,
    historyBytes: 0,
    scratchBytes: 0,
    sampleCount: 0,
    resolvedPixelCount: 0,
    textureCount: 0,
    seenNames: new Set<string>(),
  };
  if (graph !== undefined) {
    for (const resource of graph.resources) {
      accumulateVolumeGraphResource(acc, resource);
    }
  }

  if (acc.textureCount === 0 && graph !== undefined) {
    const z = Math.min(128, Math.max(4, options.froxelExtent.depth));
    acc.sampleCount = options.resolvedExtent.width * options.resolvedExtent.height * z;
    acc.resolvedPixelCount = options.resolvedExtent.width * options.resolvedExtent.height;
    const volBytes = acc.sampleCount * 8;
    acc.scratchBytes = volBytes * 2;
    acc.currentBytes = volBytes;
    acc.historyBytes = volBytes * 2;
    acc.textureCount = 5;
  }

  const paramCount = Math.max(0, Math.floor(options.parameterBufferCount ?? 1));
  const bufferBytes = paramCount * VOLUME_SET_BYTES;
  return Object.freeze({
    generation: options.generation ?? 0,
    liveResourceCount: acc.textureCount + paramCount,
    currentBytes: acc.currentBytes,
    historyBytes: acc.historyBytes,
    scratchBytes: acc.scratchBytes,
    bufferBytes,
    totalBytes: acc.currentBytes + acc.historyBytes + acc.scratchBytes + bufferBytes,
    physicalResourceCount:
      (acc.seenNames.size > 0 ? acc.seenNames.size : acc.textureCount) + paramCount,
    sampleCount: acc.sampleCount,
    resolvedPixelCount: acc.resolvedPixelCount,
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
  //animated Light Function updates inside the same atlas
  // converge naturally via HistoryWeight = 0.9; only reset history when the bound atlas texture
  // or directional slot binding changes, not on routine per-frame metadata revisions.
  const parts: string[] = [
    String(media.length),
    String(aerial),
    String(lfBindings?.atlasTextureId ?? 0),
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

function collectVisibleFroxelMedia(
  visible: FroxelVolumetricMediumInput[],
  activeMedia: readonly FroxelVolumetricMediumInput[],
  frame: KernelStandardPipelineFrame,
  scene: Pick<KernelStandardPipelineFrame, 'width' | 'height'>,
): void {
  visible.length = 0;
  for (let i = 0; i < activeMedia.length; i++) {
    const m = activeMedia[i];
    if (m === undefined) continue;
    if (
      !hasValidBoundedBox(m.boundsMin, m.boundsMax) ||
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
      visible.push(m);
    }
  }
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

const inject3dBindGroupLayout = [
  { binding: 0, buffer: { type: 'uniform' as const } },
  { binding: 1, buffer: { type: 'uniform' as const } },
  { binding: 2, sampler: { type: 'filtering' as const } },
  ...Array.from({ length: MAX_FROXEL_VOLUMETRIC_OWNERS }, (_, i) => ({
    binding: 3 + i,
    texture: { sampleType: 'float' as const, viewDimension: '3d' as const },
  })),
  {
    binding: 14,
    storageTexture: {
      access: 'write-only' as const,
      format: 'rgba16float' as const,
      viewDimension: '3d' as const,
    },
  },
  {
    binding: 15,
    storageTexture: {
      access: 'write-only' as const,
      format: 'rgba16float' as const,
      viewDimension: '3d' as const,
    },
  },
];

function buildScatterTemporal3dBindGroupLayout(pointShadow: boolean, virtualShadow: boolean) {
  return [
    { binding: 0, buffer: { type: 'uniform' as const } },
    { binding: 1, buffer: { type: 'uniform' as const } },
    { binding: 2, texture: { sampleType: 'float' as const, viewDimension: '3d' as const } },
    { binding: 3, texture: { sampleType: 'float' as const, viewDimension: '3d' as const } },
    { binding: 4, texture: { sampleType: 'depth' as const, viewDimension: '2d-array' as const } },
    { binding: 5, texture: { sampleType: 'depth' as const, viewDimension: '2d-array' as const } },
    { binding: 6, sampler: { type: 'comparison' as const } },
    { binding: 7, texture: { sampleType: 'float' as const, viewDimension: '2d' as const } },
    { binding: 8, texture: { sampleType: 'float' as const, viewDimension: '2d' as const } },
    { binding: 9, texture: { sampleType: 'float' as const, viewDimension: '2d' as const } },
    { binding: 10, texture: { sampleType: 'float' as const, viewDimension: '2d' as const } },
    { binding: 11, sampler: { type: 'filtering' as const } },
    { binding: 12, texture: { sampleType: 'float' as const, viewDimension: '3d' as const } },
    {
      binding: 13,
      storageTexture: {
        access: 'write-only' as const,
        format: 'rgba16float' as const,
        viewDimension: '3d' as const,
      },
    },
    { binding: 14, buffer: { type: 'read-only-storage' as const } },
    { binding: 15, buffer: { type: 'uniform' as const } },
    { binding: 16, buffer: { type: 'uniform' as const } },
    { binding: 17, buffer: { type: 'read-only-storage' as const } },
    { binding: 18, texture: { sampleType: 'float' as const, viewDimension: '3d' as const } },
    { binding: 24, texture: { sampleType: 'float' as const, viewDimension: '3d' as const } },
    { binding: 25, texture: { sampleType: 'depth' as const, viewDimension: '2d' as const } },
    ...(pointShadow
      ? [
          {
            binding: 19,
            texture: { sampleType: 'depth' as const, viewDimension: 'cube-array' as const },
          },
        ]
      : []),
    ...(virtualShadow
      ? [
          { binding: 20, buffer: { type: 'uniform' as const } },
          { binding: 21, buffer: { type: 'read-only-storage' as const } },
          { binding: 22, buffer: { type: 'read-only-storage' as const } },
          { binding: 23, buffer: { type: 'read-only-storage' as const } },
        ]
      : []),
  ];
}

const integrate3dBindGroupLayout = [
  { binding: 0, texture: { sampleType: 'float' as const, viewDimension: '3d' as const } },
  {
    binding: 1,
    storageTexture: {
      access: 'write-only' as const,
      format: 'rgba16float' as const,
      viewDimension: '3d' as const,
    },
  },
  { binding: 2, buffer: { type: 'uniform' as const } },
  { binding: 3, buffer: { type: 'uniform' as const } },
];

interface FroxelComputeResources {
  readonly lightDataBufferId: BufferId;
  readonly lfInfoBufferId: BufferId;
  readonly dummyDynamicGiGiTexId: TextureId;
  readonly dummyDepthTexId: TextureId;
  readonly injectShaderId: ShaderProgramId;
  readonly temporalShaderId: ShaderProgramId;
  readonly integrateShaderId: ShaderProgramId;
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

  const dummyDynamicGiGiTexRes = assets.createTexture(
    {
      width: 1,
      height: 1,
      arrayLayerCount: 1,
      dimension: '3d',
      format: TEXTURE_FORMAT_RGBA16_FLOAT,
      usage: GPU_TEX_TEXTURE_BINDING | GPU_TEX_COPY_DST,
      label: `${featureName}.dummy-dynamic-gi-gi-3d`,
    },
    new Uint8Array(8),
  );
  if (!dummyDynamicGiGiTexRes.ok) {
    assets.destroyBuffer(lfInfoBufferId);
    assets.destroyBuffer(lightDataBufferId);
    return dummyDynamicGiGiTexRes;
  }
  const dummyDynamicGiGiTexId = dummyDynamicGiGiTexRes.value;

  // 1x1 zero-initialized depth32float dummy (Reverse-Z 0.0 = unoccluded far plane) for MSAA/depth-less fallback.
  const dummyDepthTexRes = assets.createTexture({
    width: 1,
    height: 1,
    format: TEXTURE_FORMAT_DEPTH32_FLOAT,
    usage: GPU_TEX_TEXTURE_BINDING | 0x10,
    label: `${featureName}.dummy-scene-depth`,
  });
  if (!dummyDepthTexRes.ok) {
    assets.destroyTexture(dummyDynamicGiGiTexId);
    assets.destroyBuffer(lfInfoBufferId);
    assets.destroyBuffer(lightDataBufferId);
    return dummyDepthTexRes;
  }
  const dummyDepthTexId = dummyDepthTexRes.value;

  const cleanupBuffers = (): void => {
    assets.destroyTexture(dummyDepthTexId);
    assets.destroyTexture(dummyDynamicGiGiTexId);
    assets.destroyBuffer(lfInfoBufferId);
    assets.destroyBuffer(lightDataBufferId);
  };

  const injRes = regShader({
    code: VOLUME_INJECT_3D_WGSL,
    computeEntryPoint: 'volume_inject',
    layoutFamilyId: 0,
    bindGroupLayouts: [inject3dBindGroupLayout],
    label: `${featureName}.inject3d`,
  });
  if (!injRes.ok) {
    cleanupBuffers();
    return injRes;
  }

  const tmpRes = regShader({
    code: buildVolumeScatterTemporal3dWgsl({ pointShadow: false }),
    computeEntryPoint: 'volume_temporal',
    layoutFamilyId: 0,
    bindGroupLayouts: [buildScatterTemporal3dBindGroupLayout(false, false)],
    label: `${featureName}.temporal3d`,
  });
  if (!tmpRes.ok) {
    cleanupBuffers();
    return tmpRes;
  }

  const integRes = regShader({
    code: VOLUME_INTEGRATE_3D_WGSL,
    computeEntryPoint: 'volume_integrate',
    layoutFamilyId: 0,
    bindGroupLayouts: [integrate3dBindGroupLayout],
    label: `${featureName}.integrate3d`,
  });
  if (!integRes.ok) {
    cleanupBuffers();
    return integRes;
  }

  return ok({
    lightDataBufferId,
    lfInfoBufferId,
    dummyDynamicGiGiTexId,
    dummyDepthTexId,
    injectShaderId: injRes.value,
    temporalShaderId: tmpRes.value,
    integrateShaderId: integRes.value,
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
  let grid3dExtent = deriveFroxel3dGridExtent(
    { width: configuredWidth, height: configuredHeight },
    logicalDepth,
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
  let dummyDynamicGiGiTexId: TextureId | undefined;
  let dummyDepthTexId: TextureId | undefined;
  let lastUploadedLfRevision = -1;

  // Register authoritative WGSL shaders from `@forgeax/engine-shader` (`volume/volume-*.wgsl`).
  const ownedShaders: ShaderProgramId[] = [];
  const regShader = (desc: Parameters<KernelAssetApi['registerShaderProgram']>[0]) => {
    const r = assets.registerShaderProgram(desc);
    if (r.ok) ownedShaders.push(r.value);
    return r;
  };

  const scatterTemporalShaderCache = new Map<string, ShaderProgramId>();
  let markCoarseId: ShaderProgramId | undefined;

  function getScatterTemporalShader(
    pointShadow: boolean,
    virtualShadow: boolean,
  ): ShaderProgramId | undefined {
    const key = `${pointShadow ? 1 : 0}:${virtualShadow ? 1 : 0}`;
    const existing = scatterTemporalShaderCache.get(key);
    if (existing !== undefined) return existing;
    const res = regShader({
      code: buildVolumeScatterTemporal3dWgsl({
        pointShadow,
        ...(virtualShadow ? { virtualSampling: buildVsmVolumeSamplingWgsl(20) } : {}),
      }),
      computeEntryPoint: 'volume_temporal',
      layoutFamilyId: 0,
      bindGroupLayouts: [buildScatterTemporal3dBindGroupLayout(pointShadow, virtualShadow)],
      label: `${featureName}.temporal3d${pointShadow ? '.pt' : ''}${virtualShadow ? '.vsm' : ''}`,
    });
    if (!res.ok) return undefined;
    scatterTemporalShaderCache.set(key, res.value);
    return res.value;
  }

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
    if (getScatterTemporalShader(false, true) === undefined) {
      return kernelErr(
        'kernel-shader-compile-failed',
        featureName,
        'valid VSM volumetric scatter shader',
        'failed to compile 3D volumetric VSM scatter shader',
      );
    }
    targets.setExtraMeta?.('vsm-mark-coarse', () =>
      hasDirectionalShadowMedium(activeMedia) ? markCoarseId : undefined,
    );
    return ok([table, flags, pool]);
  }

  let injectShaderId: ShaderProgramId | undefined;
  let integrateShaderId: ShaderProgramId | undefined;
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
    dummyDynamicGiGiTexId = computeRes.value.dummyDynamicGiGiTexId;
    dummyDepthTexId = computeRes.value.dummyDepthTexId;
    injectShaderId = computeRes.value.injectShaderId;
    temporalShaderId = computeRes.value.temporalShaderId;
    integrateShaderId = computeRes.value.integrateShaderId;
    scatterTemporalShaderCache.set('0:0', temporalShaderId);
  }

  // Lazy per-(colorFormat, msaa, occ) 3D composite pipeline cache with premultiplied blending.
  const compositeShaderCache = new Map<string, ShaderProgramId>();
  const getCompositeShader = (
    colorFormat: GPUTextureFormat,
    _neighbors: 2 | 4 | 8,
    msaa: boolean,
    occ = false,
  ): ShaderProgramId | undefined => {
    const key = `${occ}:${colorFormat}:${msaa ? 1 : 0}`;
    const existing = compositeShaderCache.get(key);
    if (existing !== undefined) return existing;
    const res = regShader({
      code: buildVolumeComposite3dWgsl(msaa, occ),
      vertexEntryPoint: 'volume_vs',
      fragmentEntryPoint: 'volume_fs',
      layoutFamilyId: 0,
      colorFormats: [colorFormat],
      blendMode: 'premultiplied',
      label: `${featureName}.composite3d${msaa ? '.msaa' : ''}${occ ? '.occ' : ''}`,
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
  const historyKey = `${featureName}.scatter3d-history`;

  // Per-frame staging scratch (zero heap allocations on steady-state frames).
  const viewUboF32 = new Float32Array(VOLUME_VIEW_UBO_FLOATS);
  const viewUboU32 = new Uint32Array(viewUboF32.buffer);
  const viewUboBytes = new Uint8Array(viewUboF32.buffer);
  const volumeSetF32 = new Float32Array(VOLUME_SET_FLOATS);
  const volumeSetBytes = new Uint8Array(volumeSetF32.buffer);
  const clusterUboU32 = new Uint32Array(8);
  const clusterUboBytes = new Uint8Array(clusterUboU32.buffer);
  // 28 floats (112B): counts[4], spotLayers[4], pointMeta[4], pointNearFarBias[4*4]
  const shadowParamsF32 = new Float32Array(28);
  const shadowParamsBytes = new Uint8Array(shadowParamsF32.buffer);
  const invVpScratch = new Float32Array(16);
  const prevViewProj = new Float32Array(16);
  const prevCamPos: [number, number, number] = [0, 0, 0];
  let hasPrevCamera = false;
  let lastViewHistoryKey: string | undefined;
  let lastOpticalSignature = '';
  let historyValidThisFrame = false;
  let lastHistoryVersion = 0;
  let priorColorWrite: TextureId | undefined;
  const previousTranslation = [0, 0, 0] as [number, number, number];
  let lastActiveSlot: TemporalHistorySlot | undefined;

  let activeMedia: readonly FroxelVolumetricMediumInput[] = resolveInitialFroxelMedia(options);
  const visibleMedia: FroxelVolumetricMediumInput[] = [];
  let lfBindings: FroxelVolumetricLightFunctionBindings | undefined;
  let cloudShadowSource: KernelStandardCloudShadowSource | undefined;
  let activeCloudShadowTexId: TextureId | undefined;
  let activeUnionMaxDist = 0;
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
    if (dummyDepthTexId !== undefined) {
      assets.destroyTexture(dummyDepthTexId);
      dummyDepthTexId = undefined;
    }
    if (dummyDynamicGiGiTexId !== undefined) {
      assets.destroyTexture(dummyDynamicGiGiTexId);
      dummyDynamicGiGiTexId = undefined;
    }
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

  function encodePunctualShadowMeta(
    kindCode: 0 | 1,
    spotTile: number,
    hasProjector: boolean,
  ): number {
    if (kindCode === 1 && (spotTile >= 0 || hasProjector)) {
      const clampedTile = Math.max(0, Math.min(3, spotTile >= 0 ? spotTile : 0));
      const projBit = hasProjector ? 0x40000000 : 0;
      return (clampedTile | projBit) >>> 0;
    }
    if (kindCode === 0 && spotTile >= 0 && spotTile < 4) {
      return spotTile >>> 0;
    }
    return 0xffffffff;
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
    const hasFiniteRange = Number.isFinite(light.range) && light.range > 0 && light.range < 1e8;
    lightDataF32[base + 3] = hasFiniteRange ? 1 / (light.range * light.range) : 0;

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
    lightDataU32[base + 17] = encodePunctualShadowMeta(
      kindCode,
      spotTile,
      light.hasProjector === true,
    );
    lightDataU32[base + 18] = 0;
    lightDataU32[base + 19] = 0;

    lightDataU32[base + 20] = 0xffffffff;
    lightDataU32[base + 21] = kindCode === 1 ? f32ToU32Bits(light.decay) : 0;
    lightDataU32[base + 22] = 0;
    lightDataU32[base + 23] = 0;
    lightDataF32.fill(0, base + 24, base + 28);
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

  function resolvePointShadowCubeLayer(
    pt: FroxelVolumetricPunctualLight,
    frame: KernelStandardPipelineFrame,
    hasPointShadow: boolean,
  ): number {
    if (!hasPointShadow) return -1;
    const pShadows = frame.pointShadows;
    if (pShadows === undefined || pShadows.length === 0) return -1;
    if (pt.shadowEntity !== undefined) {
      for (let i = 0; i < Math.min(4, pShadows.length); i++) {
        if (pShadows[i]?.volumetricShadowEntity === pt.shadowEntity) return i;
      }
      return -1;
    }
    if (
      pt.shadowTile !== undefined &&
      pt.shadowTile >= 0 &&
      pt.shadowTile < Math.min(4, pShadows.length)
    ) {
      return Math.trunc(pt.shadowTile);
    }
    // Position-match fallback when a local PointLight matches an active point shadow caster.
    const [px, py, pz] = pt.position;
    for (let i = 0; i < Math.min(4, pShadows.length); i++) {
      const ps = pShadows[i];
      if (ps === undefined) continue;
      const dx = ps.position[0] - px;
      const dy = ps.position[1] - py;
      const dz = ps.position[2] - pz;
      if (dx * dx + dy * dy + dz * dz < 0.01) return i;
    }
    return -1;
  }

  function packFroxelPointShadowParams(
    frame: KernelStandardPipelineFrame,
    hasPointShadowTarget: boolean,
  ): number {
    const pointCount = hasPointShadowTarget ? Math.min(4, frame.pointShadows?.length ?? 0) : 0;
    shadowParamsF32[8] = pointCount > 0 ? 1 : 0;
    shadowParamsF32[9] = pointCount;
    shadowParamsF32[10] = frameCounter;
    shadowParamsF32[11] = 0;
    for (let pi = 0; pi < pointCount; pi++) {
      const ps = frame.pointShadows?.[pi];
      if (ps === undefined) continue;
      const base = 12 + pi * 4;
      shadowParamsF32[base] = ps.near;
      shadowParamsF32[base + 1] = ps.far;
      shadowParamsF32[base + 2] = 0.002;
      shadowParamsF32[base + 3] = 1.0;
    }
    return pointCount;
  }

  function packFroxelCloudShadow(frame: KernelStandardPipelineFrame): void {
    const { position, preViewTranslation: t } = frame.camera;
    const cloudShadow = cloudShadowSource?.(
      t ? [position[0] - t[0], position[1] - t[1], position[2] - t[2]] : position,
    );
    activeCloudShadowTexId = cloudShadow?.texture;
    if (cloudShadow === undefined || cloudShadow.extentMeters <= 0 || cloudShadow.strength <= 0) {
      return;
    }
    viewUboF32[240] = cloudShadow.origin[0] + (t?.[0] ?? 0);
    viewUboF32[241] = cloudShadow.origin[1] + (t?.[1] ?? 0);
    viewUboF32[242] = cloudShadow.origin[2] + (t?.[2] ?? 0);
    viewUboF32[243] = cloudShadow.depthMeters;
    viewUboF32[244] = cloudShadow.right[0];
    viewUboF32[245] = cloudShadow.right[1];
    viewUboF32[246] = cloudShadow.right[2];
    viewUboF32[248] = cloudShadow.up[0];
    viewUboF32[249] = cloudShadow.up[1];
    viewUboF32[250] = cloudShadow.up[2];
    viewUboF32[252] = cloudShadow.extentMeters;
    viewUboF32[253] = cloudShadow.strength;
    viewUboF32[255] = 2; // Beer shadow map mode 2
  }

  function packFroxelSkylightAndAtmosphereTail(
    frame: KernelStandardPipelineFrame,
    hasAtmosphereLut: boolean,
  ): void {
    // Pack isotropic SkyLight ambient in-scattering radiance
    // into view.lightColor (otherwise unused by volume-inject/volume-integrate) so shadowed
    // air retains realistic sky/ground ambient bounce instead of extinguishing to dead black.
    const ambientSky = resolveFroxelAmbientSkyInscatter(frame);
    viewUboF32[20] = ambientSky[0];
    viewUboF32[21] = ambientSky[1];
    viewUboF32[22] = ambientSky[2];
    packFroxelCloudShadow(frame);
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
  }

  function packFroxelViewUbo(
    frame: KernelStandardPipelineFrame,
    scene: Pick<KernelStandardPipelineFrame, 'width' | 'height'>,
    hasShadowTarget: boolean,
    hasSpotShadowTarget: boolean,
    hasPointShadowTarget: boolean,
    hasAtmosphereLut: boolean,
  ): {
    readonly csmCount: number;
    readonly hasSpotShadow: boolean;
    readonly hasPointShadow: boolean;
  } {
    viewUboF32.fill(0);
    // BUG-06 parity: Froxel world reconstruction & 3D temporal reprojection MUST use
    // unjittered ViewProj so TAA/TemporalUpscaler subpixel jitter never smears or jitters the 3D froxel grid.
    const unjitVp = frame.camera.unjitteredViewProj ?? frame.camera.viewProj;
    viewUboF32.set(unjitVp, 0);
    kernelMat4Invert(unjitVp, invVpScratch);
    const primaryDir = activeMedia[0]?.lightDirection ?? frame.fallbackLightDir;
    viewUboF32[16] = primaryDir[0];
    viewUboF32[17] = primaryDir[1];
    viewUboF32[18] = primaryDir[2];
    viewUboU32[19] = 0xffffffff;
    viewUboF32[23] = scene.width;
    viewUboF32[24] = frame.camera.position[0];
    viewUboF32[25] = frame.camera.position[1];
    viewUboF32[26] = frame.camera.position[2];
    viewUboF32[27] = scene.height;

    const projRange = extractProjectionNearFar(frame.camera);
    shadowParamsF32.fill(0);
    const csmCount = packVolumeCsmAndShadowParams(
      viewUboF32,
      shadowParamsF32,
      invVpScratch,
      frame,
      visibleMedia,
      hasShadowTarget,
      hasSpotShadowTarget,
      Math.max(projRange.far, 100),
    );
    const pointCount = packFroxelPointShadowParams(frame, hasPointShadowTarget);

    const prevPos = hasPrevCamera ? prevCamPos : frame.camera.position;
    viewUboF32.set(unjitVp, 196);
    viewUboF32.set(hasPrevCamera ? prevViewProj : unjitVp, 212);
    viewUboF32[228] = projRange.near;
    viewUboF32[229] = projRange.far;
    viewUboF32[230] = projRange.isOrtho;
    viewUboF32[232] = prevPos[0];
    viewUboF32[233] = prevPos[1];
    viewUboF32[234] = prevPos[2];
    rebasePreviousFogView(frame);
    viewUboF32[235] = historyValidThisFrame ? 1.0 : 0.0;
    packFroxelSkylightAndAtmosphereTail(frame, hasAtmosphereLut);
    return {
      csmCount,
      hasSpotShadow: hasSpotShadowTarget && frame.hasShadowLight,
      hasPointShadow: pointCount > 0,
    };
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
    hasPointShadow: boolean,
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
      const pt = resolveMemberPointLight(m);
      const ptLayer = resolvePointShadowCubeLayer(pt, frame, hasPointShadow);
      packPunctualSlot(pointSlot, 0, pt, ptLayer, primaryLightUnitScale(m, false));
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
        if (local.kind === 'spot') {
          const tileResult = assignSpotShadowTile(
            local,
            frame,
            csmCount,
            local.shadowEntity !== undefined || local.shadowTile !== undefined,
            hasSpotShadow,
            cursors.spotTile,
          );
          cursors.spotTile = tileResult.nextCursor;
          packPunctualSlot(slot, 1, local, tileResult.assignedTile);
        } else {
          const ptLayer = resolvePointShadowCubeLayer(local, frame, hasPointShadow);
          packPunctualSlot(slot, 0, local, ptLayer);
        }
        localCount++;
      }
    }
    const lightMode = (pointSlot >= 0 ? 1 : 0) | (spotSlot >= 0 ? 2 : 0);
    return { pointSlot, spotSlot, lightMode, localStart, localCount };
  }

  function packSingleFroxelMemberRow(
    m: FroxelVolumetricMediumInput,
    offset: number,
    _count: number,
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
    // Member bounds_min.w carries directional shadow opt-in (used by both CSM and VSM).
    volumeSetF32[offset + 3] = Number(m.lightKind === 'directional' && m.castShadow === true);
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
    hasPointShadow: boolean,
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
      const m = visibleMedia[i] as FroxelVolumetricMediumInput;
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
      const slots = packFroxelMemberPunctualLights(
        m,
        frame,
        csmCount,
        hasSpotShadow,
        hasPointShadow,
        cursors,
      );
      packSingleFroxelMemberRow(m, (i + 1) * VOLUME_MEMBER_FLOATS, count, bounds, slots, frame);
    }

    activeUnionMaxDist = unionMaxDist;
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

  function admitHistoryPair(version: number): boolean {
    const valid =
      lastActiveSlot?.historyValid === true &&
      priorColorWrite === lastActiveSlot.read &&
      lastHistoryVersion === version;
    priorColorWrite = lastActiveSlot?.write;
    lastHistoryVersion = version;
    return valid;
  }

  function prepareFrameState(
    frame: KernelStandardPipelineFrame,
    scene: Pick<KernelStandardPipelineFrame, 'width' | 'height'>,
    hasShadowTarget: boolean,
    hasSpotShadowTarget: boolean,
    hasPointShadowTarget: boolean,
    hasAtmosphereLut: boolean,
  ): void {
    const thisPrepareToken = frameCounter;
    if (lastFramePreparedId === thisPrepareToken) return;
    lastFramePreparedId = thisPrepareToken;

    //skip air froxel VolumetricFog on planar-reflection capture
    // views and submerged underwater views (where underwater Beer-Lambert is the sole medium).
    if (
      activeMedia.length === 0 ||
      frame.camera.fogStartsAtMirror === true ||
      frame.waterUnderwater === true
    ) {
      frameVisible = false;
      lastFrustumCulled = false;
      lastScissorRect = undefined;
      return;
    }

    collectVisibleFroxelMedia(visibleMedia, activeMedia, frame, scene);
    const count = visibleMedia.length;
    frameVisible = count > 0;
    lastFrustumCulled = !frameVisible;
    if (!frameVisible) {
      lastScissorRect = undefined;
      historyValidThisFrame = false;
      hasPrevCamera = false;
      return;
    }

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

    const { csmCount, hasSpotShadow, hasPointShadow } = packFroxelViewUbo(
      frame,
      scene,
      hasShadowTarget,
      hasSpotShadowTarget,
      hasPointShadowTarget,
      hasAtmosphereLut,
    );
    const lightSlotCursor = packFroxelVolumeSetAndLights(
      frame,
      count,
      csmCount,
      hasSpotShadow,
      hasPointShadow,
    );

    if (lightSlotCursor > 0 && lightDataBufferId !== undefined) {
      assets.writeBuffer(lightDataBufferId, 0, lightDataU8);
    }
    ensureLfBufferUploaded();

    lastScissorRect = computeProjectedScissor(
      visibleMedia,
      count,
      frame.camera.viewProj,
      frame.camera.position,
      scene.width,
      scene.height,
      resolvedExtent.width,
      resolvedExtent.height,
    );

    previousTranslation[0] = frame.camera.preViewTranslation?.[0] ?? 0;
    previousTranslation[1] = frame.camera.preViewTranslation?.[1] ?? 0;
    previousTranslation[2] = frame.camera.preViewTranslation?.[2] ?? 0;
    prevViewProj.set(frame.camera.unjitteredViewProj ?? frame.camera.viewProj);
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

  function allocateFroxel3dGraphTargets(
    builder: Parameters<KernelRenderFeature<KernelStandardPipelineFrame>['install']>[0],
    ensureHistorySlot: () => TemporalHistorySlot | undefined,
  ): Result<
    {
      readonly vbufferAHandle: KernelGraphTextureHandle;
      readonly vbufferBHandle: KernelGraphTextureHandle;
      readonly historyReadHandle: KernelGraphTextureHandle;
      readonly historyWriteHandle: KernelGraphTextureHandle;
      readonly integrated3dHandle: KernelGraphTextureHandle;
    },
    KernelError
  > {
    const desc3d = {
      format: 'rgba16float' as const,
      dimension: '3d' as const,
      width: grid3dExtent.width,
      height: grid3dExtent.height,
      arrayLayerCount: grid3dExtent.depth,
    };
    const vbufferARes = builder.createTexture('volume-vbuffer-a', desc3d);
    if (!vbufferARes.ok) return vbufferARes;

    const vbufferBRes = builder.createTexture('volume-vbuffer-b', desc3d);
    if (!vbufferBRes.ok) return vbufferBRes;

    const historyReadRes = builder.importTexture(
      'volume-scatter-history',
      desc3d,
      () => ensureHistorySlot()?.read ?? (0 as never),
    );
    if (!historyReadRes.ok) return historyReadRes;

    const historyWriteRes = builder.importTexture(
      'volume-temporal',
      desc3d,
      () => ensureHistorySlot()?.write ?? (0 as never),
    );
    if (!historyWriteRes.ok) return historyWriteRes;

    const integratedRes = builder.createTexture('volume-integrated-3d', desc3d);
    if (!integratedRes.ok) return integratedRes;

    return ok({
      vbufferAHandle: vbufferARes.value,
      vbufferBHandle: vbufferBRes.value,
      historyReadHandle: historyReadRes.value,
      historyWriteHandle: historyWriteRes.value,
      integrated3dHandle: integratedRes.value,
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

  const historyUsage =
    GPU_TEX_TEXTURE_BINDING | GPU_TEX_STORAGE_BINDING | GPU_TEX_COPY_SRC | GPU_TEX_COPY_DST;

  function ensureHistorySlot3d(): TemporalHistorySlot | undefined {
    const res = historyPool.acquire(historyKey, {
      width: grid3dExtent.width,
      height: grid3dExtent.height,
      depth: grid3dExtent.depth,
      dimension: '3d',
      format: TEXTURE_FORMAT_RGBA16_FLOAT,
      usage: historyUsage,
    });
    const slot = res.ok ? res.value : undefined;
    lastActiveSlot = slot;
    return slot;
  }

  function resolveTemporalSceneDepthView(
    builder: Parameters<KernelRenderFeature<KernelStandardPipelineFrame>['install']>[0],
    targets: KernelPipelineTargets,
  ): import('../kernel-interfaces.js').KernelGraphTextureViewHandle | undefined {
    const singleSampleDepth =
      targets.resolvedDepth ?? (targets.msaaColor === undefined ? targets.sceneDepth : undefined);
    return singleSampleDepth !== undefined
      ? builder.view(singleSampleDepth, { aspect: 'depth-only' })
      : undefined;
  }

  function collectTemporalReadHandles(
    baseReads: readonly KernelGraphTextureHandle[],
    optionalReads: readonly (
      | KernelGraphTextureHandle
      | import('../kernel-interfaces.js').KernelGraphTextureViewHandle
      | undefined
    )[],
  ): (KernelGraphTextureHandle | import('../kernel-interfaces.js').KernelGraphTextureViewHandle)[] {
    const out: (
      | KernelGraphTextureHandle
      | import('../kernel-interfaces.js').KernelGraphTextureViewHandle
    )[] = [...baseReads];
    for (const handle of optionalReads) {
      if (handle !== undefined) out.push(handle);
    }
    return out;
  }

  function install3dComputePasses(
    builder: Parameters<KernelRenderFeature<KernelStandardPipelineFrame>['install']>[0],
    targets: KernelPipelineTargets,
  ): Result<KernelGraphTextureHandle | undefined, KernelError> {
    if (!isComputePipelineReady() || lightDataBufferId === undefined) {
      return ok(undefined);
    }
    const lightBufId = lightDataBufferId;
    const sceneExtent = targets.sceneExtent;
    const shadowTarget = targets.extras?.['csm-shadow-map'] ?? targets.shadowMap;
    const spotShadowTarget =
      targets.extras?.['spot-shadow-map'] ?? targets.extras?.['standard-shadow-spot'];
    const pointShadowTarget = targets.extras?.['point-shadow-map'];
    const atmoTransLut = resolveAtmosphereTransmittanceExtra(targets.extras);
    const lfAtlasTex = targets.extras?.['light-function-atlas'];
    const dynamicGiVolMeta = targets.extraMeta?.dynamicGiTranslucencyVolumeMeta as
      | {
          readonly giIntensity?: number | undefined;
          readonly gi0Handle?: KernelGraphTextureHandle | undefined;
          readonly gi1Handle?: KernelGraphTextureHandle | undefined;
          readonly zScale?: number | (() => number) | undefined;
          hasVolumetricFogConsumer?: (() => boolean) | undefined;
        }
      | undefined;
    if (dynamicGiVolMeta !== undefined) {
      dynamicGiVolMeta.hasVolumetricFogConsumer = () => activeMedia.length > 0;
    }
    const sceneDepthView = resolveTemporalSceneDepthView(builder, targets);

    const graphTargetsRes = allocateFroxel3dGraphTargets(builder, ensureHistorySlot3d);
    if (!graphTargetsRes.ok) return graphTargetsRes;
    const {
      vbufferAHandle,
      vbufferBHandle,
      historyReadHandle,
      historyWriteHandle,
      integrated3dHandle,
    } = graphTargetsRes.value;

    const dispatch3dX = Math.ceil(grid3dExtent.width / 4);
    const dispatch3dY = Math.ceil(grid3dExtent.height / 4);
    const dispatch3dZ = Math.ceil(grid3dExtent.depth / 4);
    const integrateDispatchX = Math.ceil(grid3dExtent.width / 8);
    const integrateDispatchY = Math.ceil(grid3dExtent.height / 8);

    // Pass 1: `volume-inject` (MaterialSetupCS — 11 density 3D textures -> 3D VBufferA/B)
    let injectBg = 0;
    const injectPass = builder.addComputePass('volume-inject', {
      when: (frame) => {
        if (
          activeMedia.length === 0 ||
          frame.camera.fogStartsAtMirror === true ||
          frame.waterUnderwater === true
        ) {
          frameVisible = false;
          lastFrustumCulled = false;
          lastScissorRect = undefined;
          return false;
        }
        frameCounter += 1;
        ensureHistorySlot3d();
        prepareFrameState(
          frame,
          sceneExtent ?? frame,
          shadowTarget !== undefined || frame.csmShadowTextureId !== undefined,
          spotShadowTarget !== undefined || frame.spotShadowTextureId !== undefined,
          (pointShadowTarget !== undefined || frame.pointShadowTextureId !== undefined) &&
            frame.supportsCubeArrayDepth !== false,
          atmoTransLut !== undefined,
        );
        return frameVisible;
      },
      textureWrites: [vbufferAHandle, vbufferBHandle],
      prepare: (_frame, r) => {
        const viewSlice = r.writeUniform(viewUboBytes);
        const setSlice = r.writeUniform(volumeSetBytes);
        const b = r.beginBindingSet();
        b.bindUniformSlice(0, viewSlice.offset, viewSlice.length);
        b.bindUniformSlice(1, setSlice.offset, setSlice.length);
        b.bindSampler(2, densitySamplerId);
        for (let oi = 0; oi < MAX_FROXEL_VOLUMETRIC_OWNERS; oi++) {
          b.bindTexture(
            3 + oi,
            activeDensityTexIds[oi] ?? activeDensityTexIds[0] ?? defaultDensityTexId,
          );
        }
        r.bindTexture(b, 14, vbufferAHandle);
        r.bindTexture(b, 15, vbufferBHandle);
        injectBg = b.finish();
      },
      encode: (pass) => {
        if (injectBg === 0 || injectShaderId === undefined) return;
        pass.dispatch(
          injectShaderId,
          injectBg as BindingSetId,
          0,
          0,
          dispatch3dX,
          dispatch3dY,
          dispatch3dZ,
        );
      },
    });
    if (!injectPass.ok) return injectPass;

    // Pass 2: `volume-temporal` (LightScatteringCS — direct + shadowed local lights +
    // cloud Beer shadow + atmosphere + LF atlas + SkyLight/DynamicGi GI + 3D temporal reprojection)
    const virtual = installVirtualShadowSampling(targets);
    if (!virtual.ok) return virtual;
    let temporalProgram = temporalShaderId;
    let temporalBg = 0;
    const hasDynamicGiGiHandles =
      dynamicGiVolMeta?.gi0Handle !== undefined && dynamicGiVolMeta.gi1Handle !== undefined;
    const temporalReads = collectTemporalReadHandles(
      [vbufferAHandle, vbufferBHandle, historyReadHandle],
      [
        shadowTarget,
        spotShadowTarget,
        pointShadowTarget,
        atmoTransLut,
        lfAtlasTex,
        hasDynamicGiGiHandles ? dynamicGiVolMeta.gi0Handle : undefined,
        hasDynamicGiGiHandles ? dynamicGiVolMeta.gi1Handle : undefined,
        sceneDepthView,
      ],
    );
    const temporalBufReads = [...(virtual.value ?? [])];
    const bindTemporalPointAndVsm = (
      frame: KernelStandardPipelineFrame,
      r: Parameters<NonNullable<Parameters<typeof builder.addComputePass>[1]['prepare']>>[1],
      b: ReturnType<
        Parameters<
          NonNullable<Parameters<typeof builder.addComputePass>[1]['prepare']>
        >[1]['beginBindingSet']
      >,
    ): { readonly usePointShadow: boolean; readonly useVirtual: boolean } => {
      const usePointShadow =
        (shadowParamsF32[8] ?? 0) > 0.5 &&
        frame.supportsCubeArrayDepth !== false &&
        (pointShadowTarget !== undefined || frame.pointShadowTextureId !== undefined);
      if (usePointShadow) {
        if (pointShadowTarget !== undefined) {
          if (typeof b.bindTextureView === 'function' && typeof r.texture === 'function') {
            b.bindTextureView(19, r.texture(pointShadowTarget), DEPTH_CUBE_ARRAY_VIEW_SUBRESOURCE);
          } else {
            r.bindTexture(b, 19, pointShadowTarget);
          }
        } else if (frame.pointShadowTextureId !== undefined) {
          bindDepthCubeArrayTexture(b, 19, frame.pointShadowTextureId);
        }
      }
      const plan = frame.virtualShadowMapPlan;
      const useVirtual = Boolean(virtual.value && plan?.active);
      if (useVirtual && plan !== undefined) {
        b.bindBuffer(20, plan.frameUniformBuffer);
        b.bindBuffer(21, plan.pageTableBuffer);
        b.bindBuffer(22, plan.pageFlagsBuffer);
        b.bindBuffer(23, plan.depthPoolBuffer);
      }
      return { usePointShadow, useVirtual };
    };

    const bindTemporalShadowAndAux = (
      frame: KernelStandardPipelineFrame,
      r: Parameters<NonNullable<Parameters<typeof builder.addComputePass>[1]['prepare']>>[1],
      b: ReturnType<
        Parameters<
          NonNullable<Parameters<typeof builder.addComputePass>[1]['prepare']>
        >[1]['beginBindingSet']
      >,
    ): { readonly usePointShadow: boolean; readonly useVirtual: boolean } => {
      if (shadowTarget !== undefined) r.bindTexture(b, 4, shadowTarget);
      else bindDepth2dArrayTexture(b, 4, frame.csmShadowTextureId ?? frame.defaultShadowTexture);
      if (spotShadowTarget !== undefined) r.bindTexture(b, 5, spotShadowTarget);
      else {
        bindDepth2dArrayTexture(
          b,
          5,
          frame.spotShadowTextureId ??
            frame.defaultSpotShadowTextureId ??
            frame.defaultShadowTexture,
        );
      }
      b.bindSampler(6, frame.defaultShadowSampler);
      b.bindTexture(7, activeCloudShadowTexId ?? frame.defaultWhiteTexture);
      if (atmoTransLut !== undefined) r.bindTexture(b, 8, atmoTransLut);
      else b.bindTexture(8, frame.defaultWhiteTexture);
      if (lfBindings?.atlasTextureId !== undefined) b.bindTexture(9, lfBindings.atlasTextureId);
      else if (lfAtlasTex !== undefined) r.bindTexture(b, 9, lfAtlasTex);
      else b.bindTexture(9, frame.defaultWhiteTexture);
      b.bindTexture(10, activeProjectorTexId ?? frame.defaultWhiteTexture);
      b.bindSampler(11, linearSamplerId);
      return bindTemporalPointAndVsm(frame, r, b);
    };

    const temporalPass = builder.addComputePass('volume-temporal', {
      when: () => frameVisible,
      textureReads: temporalReads,
      ...(temporalBufReads.length > 0 ? { bufferReads: temporalBufReads } : {}),
      textureWrites: [historyWriteHandle],
      prepare: (frame, r) => {
        const rawZScale =
          typeof dynamicGiVolMeta?.zScale === 'function'
            ? dynamicGiVolMeta.zScale()
            : dynamicGiVolMeta?.zScale;
        shadowParamsF32[11] =
          rawZScale !== undefined && Number.isFinite(rawZScale) && rawZScale > 0 ? rawZScale : 0;
        const viewSlice = r.writeUniform(viewUboBytes);
        const setSlice = r.writeUniform(volumeSetBytes);
        const clusterSlice = r.writeUniform(clusterUboBytes);
        const shadowSlice = r.writeUniform(shadowParamsBytes);
        const b = r.beginBindingSet();
        b.bindUniformSlice(0, viewSlice.offset, viewSlice.length);
        b.bindUniformSlice(1, setSlice.offset, setSlice.length);
        r.bindTexture(b, 2, vbufferAHandle);
        r.bindTexture(b, 3, vbufferBHandle);
        const { usePointShadow, useVirtual } = bindTemporalShadowAndAux(frame, r, b);
        r.bindTexture(b, 12, historyReadHandle);
        r.bindTexture(b, 13, historyWriteHandle);
        b.bindBuffer(14, lightBufId);
        b.bindUniformSlice(15, clusterSlice.offset, clusterSlice.length);
        b.bindUniformSlice(16, shadowSlice.offset, shadowSlice.length);
        if (lfInfoBufferId !== undefined) b.bindBuffer(17, lfInfoBufferId);
        if (
          dynamicGiVolMeta?.gi0Handle !== undefined &&
          dynamicGiVolMeta.gi1Handle !== undefined &&
          (dynamicGiVolMeta.giIntensity ?? 0) > 0
        ) {
          r.bindTexture(b, 18, dynamicGiVolMeta.gi0Handle);
          r.bindTexture(b, 24, dynamicGiVolMeta.gi1Handle);
        } else if (dummyDynamicGiGiTexId !== undefined) {
          b.bindTexture(18, dummyDynamicGiGiTexId);
          b.bindTexture(24, dummyDynamicGiGiTexId);
        }
        if (sceneDepthView !== undefined) {
          r.bindTexture(b, 25, sceneDepthView);
        } else if (dummyDepthTexId !== undefined) {
          b.bindTexture(25, dummyDepthTexId);
        }
        temporalProgram = getScatterTemporalShader(usePointShadow, useVirtual) ?? temporalShaderId;
        temporalBg = b.finish();
      },
      encode: (pass) => {
        if (temporalBg === 0 || temporalProgram === undefined) return;
        pass.dispatch(
          temporalProgram,
          temporalBg as BindingSetId,
          0,
          0,
          dispatch3dX,
          dispatch3dY,
          dispatch3dZ,
        );
        if (ownsHistoryPool) {
          historyPool.advanceFrame();
        }
      },
    });
    if (!temporalPass.ok) return temporalPass;

    // Pass 3: `volume-integrate` (FinalIntegrationCS — analytical Z march -> 3D integrated)
    let integrateBg = 0;
    const integratePass = builder.addComputePass('volume-integrate', {
      when: () => frameVisible,
      textureReads: [historyWriteHandle],
      textureWrites: [integrated3dHandle],
      prepare: (_frame, r) => {
        const viewSlice = r.writeUniform(viewUboBytes);
        const setSlice = r.writeUniform(volumeSetBytes);
        const b = r.beginBindingSet();
        r.bindTexture(b, 0, historyWriteHandle);
        r.bindTexture(b, 1, integrated3dHandle);
        b.bindUniformSlice(2, viewSlice.offset, viewSlice.length);
        b.bindUniformSlice(3, setSlice.offset, setSlice.length);
        integrateBg = b.finish();
      },
      encode: (pass) => {
        if (integrateBg === 0 || integrateShaderId === undefined) return;
        pass.dispatch(
          integrateShaderId,
          integrateBg as BindingSetId,
          0,
          0,
          integrateDispatchX,
          integrateDispatchY,
          1,
        );
      },
    });
    if (!integratePass.ok) return integratePass;

    targets.setExtra?.('volumetric-fog-integrated-3d', integrated3dHandle);
    targets.setExtraMeta?.('volumetric-fog-range', () => activeUnionMaxDist);
    targets.setExtraMeta?.(HEIGHT_FOG_VOLUME_DEPTH, (entity: number) => {
      for (let i = 0; i < Math.min(activeMedia.length, MAX_FROXEL_VOLUMETRIC_OWNERS); i++) {
        const m = activeMedia[i];
        if (m?.globalFogEntity === entity) return m.maxDistance;
      }
      return 0;
    });
    return ok(integrated3dHandle);
  }

  function installCompositePass(
    builder: Parameters<KernelRenderFeature<KernelStandardPipelineFrame>['install']>[0],
    targets: KernelPipelineTargets,
    integrated3dHandle: KernelGraphTextureHandle,
  ): Result<void, KernelError> {
    const sceneExtent = targets.sceneExtent;
    const colorTarget = targets.currentColor ?? targets.sceneColor;
    const sceneDepth = targets.sceneDepth;
    if (colorTarget === undefined || sceneDepth === undefined) return ok(undefined);

    const depthView = builder.view(sceneDepth, { aspect: 'depth-only' });
    // Matches `VolumeDepthView` in `volume-composite-3d.wgsl` (232 floats = 928 bytes).
    const compositeViewF32 = new Float32Array(232);
    const compositeViewBytes = new Uint8Array(compositeViewF32.buffer);
    let compositeBg = 0;
    const targetFormat = colorTarget.format;
    const occ = targets.extras?.[LIGHT_SHAFT_OCCLUSION_EXTRA_KEY];
    const compositePass = builder.addRasterPass('volume-composite', {
      when: () => frameVisible,
      reads: occ ? [integrated3dHandle, depthView, occ] : [integrated3dHandle, depthView],
      colorAttachments: [
        {
          target: colorTarget,
          loadOp: 'load',
          storeOp: 'store',
        },
      ],
      prepare: (frame, r) => {
        compositeViewF32.set(viewUboF32.subarray(0, 232), 0);
        compositeViewF32[19] =
          frame.preExposure !== undefined &&
          Number.isFinite(frame.preExposure) &&
          frame.preExposure > 0
            ? frame.preExposure
            : 1.0;
        compositeViewF32[231] =
          activeUnionMaxDist > 0
            ? activeUnionMaxDist
            : Math.max((viewUboF32[228] ?? 0.1) + 0.1, 64);
        const viewSlice = r.writeUniform(compositeViewBytes);
        const b = r.beginBindingSet();
        r.bindTexture(b, 0, integrated3dHandle);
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
    targets.setExtraMeta?.('volumetric-fog-composited', true);
    return ok(undefined);
  }

  const topologyKey = (): string => {
    const { width, height, depth } = grid3dExtent;
    return `${width}x${height}x${depth}:${resolvedExtent.width}x${resolvedExtent.height}:${activeMedia.length}`;
  };

  const computeFeature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: `${featureName}.compute`,
    stage: 'after-opaque',
    after: [
      'kernel.dynamic-gi',
      'kernel.projected-decals',
      'kernel.capsule-shadow',
      'kernel.pcss-contact',
    ],
    before: ['kernel.volumetric-cloud'],
    enabled: options.enabled ?? activeMedia.length > 0,
    topologyKey,
    install(builder, targets) {
      if (!isComputePipelineReady()) return ok(undefined);
      const res = install3dComputePasses(builder, targets);
      return res.ok ? ok(undefined) : res;
    },
  };

  const opaqueCompositeFeature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: `${featureName}.opaque-composite`,
    stage: 'before-medium',
    after: ['kernel.volumetric-cloud', 'kernel.light-shaft-occlusion'],
    before: ['kernel.water-advanced'],
    enabled: options.enabled ?? activeMedia.length > 0,
    topologyKey,
    install(builder, targets) {
      if (!isComputePipelineReady()) return ok(undefined);
      const integrated = targets.extras?.['volumetric-fog-integrated-3d'];
      if (integrated === undefined) return ok(undefined);
      return installCompositePass(builder, targets, integrated);
    },
  };

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: featureName,
    stage: options.stage ?? 'after-transparent',
    after: ['kernel.oit', 'kernel.vfx', 'kernel.water-advanced', 'kernel.volumetric-cloud'],
    before: [
      'kernel.depth-of-field',
      'kernel.taa',
      'kernel.temporalUpscaler',
      'kernel.auto-exposure',
    ],
    enabled: options.enabled ?? activeMedia.length > 0,
    topologyKey,
    install(builder, targets) {
      const colorTarget = targets.currentColor ?? targets.sceneColor;
      const sceneDepth = targets.sceneDepth;
      if (colorTarget === undefined || sceneDepth === undefined) return ok(undefined);
      if (!isComputePipelineReady()) return ok(undefined);
      if (
        targets.extras?.['volumetric-fog-integrated-3d'] !== undefined &&
        targets.extraMeta?.['volumetric-fog-composited'] === true
      ) {
        return ok(undefined);
      }
      let integrated = targets.extras?.['volumetric-fog-integrated-3d'];
      if (integrated === undefined) {
        const compRes = install3dComputePasses(builder, targets);
        if (!compRes.ok) return compRes;
        integrated = compRes.value;
      }
      if (integrated === undefined) return ok(undefined);
      return installCompositePass(builder, targets, integrated);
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
    const nextGrid3d = deriveFroxel3dGridExtent(
      { width: configuredWidth, height: configuredHeight },
      logicalDepth,
      froxelTileSize,
    );
    const changed =
      nextFroxel.width !== froxelExtent.width ||
      nextFroxel.height !== froxelExtent.height ||
      nextFroxel.depth !== froxelExtent.depth ||
      nextResolved.width !== resolvedExtent.width ||
      nextResolved.height !== resolvedExtent.height ||
      nextGrid3d.width !== grid3dExtent.width ||
      nextGrid3d.height !== grid3dExtent.height ||
      nextGrid3d.depth !== grid3dExtent.depth;
    if (
      nextGrid3d.width !== grid3dExtent.width ||
      nextGrid3d.height !== grid3dExtent.height ||
      nextGrid3d.depth !== grid3dExtent.depth
    ) {
      historyValidThisFrame = false;
      hasPrevCamera = false;
    }
    froxelExtent = nextFroxel;
    resolvedExtent = nextResolved;
    grid3dExtent = nextGrid3d;
    return changed;
  }

  return ok({
    feature,
    computeFeature,
    opaqueCompositeFeature,
    featureName,
    setMedia(media) {
      const next =
        media !== undefined && media.length > 0 ? media.slice(0, MAX_FROXEL_VOLUMETRIC_OWNERS) : [];
      const previousCount = activeMedia.length;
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
        visibleMedia.length = 0;
        activeUnionMaxDist = 0;
        historyValidThisFrame = false;
        hasPrevCamera = false;
        lastOpticalSignature = '';
      }
      return previousCount !== next.length || extentChanged;
    },
    setGlobalFog(globalOpts) {
      const previousCount = activeMedia.length;
      if (globalOpts === undefined) {
        activeMedia = [];
        visibleMedia.length = 0;
        activeUnionMaxDist = 0;
        historyValidThisFrame = false;
        hasPrevCamera = false;
        lastOpticalSignature = '';
        return previousCount > 0;
      }
      activeMedia = [buildGlobalMedium(globalOpts)];
      return previousCount !== 1;
    },
    setLightFunctionAtlas(bindings) {
      lfBindings = bindings;
    },
    setCloudShadowSource(source) {
      cloudShadowSource = source;
    },
    getActiveMaxDistance() {
      if (activeMedia.length === 0) return 0;
      if (activeUnionMaxDist > 0) return activeUnionMaxDist;
      let maxDist = 0;
      for (const m of activeMedia) {
        if (m.maxDistance > maxDist) maxDist = m.maxDistance;
      }
      return maxDist;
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
    },
    trimHistory() {
      hasPrevCamera = false;
      lastOpticalSignature = '';
      historyPool.release(historyKey);
    },
    inspect(graph, bufferSlots = 1) {
      const enabled = activeMedia.length > 0;
      return {
        enabled,
        ownerCount: activeMedia.length,
        passCount: enabled ? 4 : 0,
        froxelExtent: grid3dExtent,
        resolvedExtent,
        quality,
        compositeNeighbors,
        frustumCulled: lastFrustumCulled,
        scissorRect: lastScissorRect,
        historyValid: historyValidThisFrame,
        resourceFacts: inspectKernelVolumeGraphResources(graph, {
          froxelExtent: grid3dExtent,
          resolvedExtent,
          ownerCount: activeMedia.length,
          parameterBufferCount: enabled ? bufferSlots : 0,
        }),
      };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      activeMedia = [];
      visibleMedia.length = 0;
      activeUnionMaxDist = 0;
      if (ownsHistoryPool) {
        historyPool.dispose();
      } else {
        historyPool.release(historyKey);
      }
      cleanupResources();
    },
  });
}
