// SI-metric ForgeaX Y-up GPU buffer & @group(1) SLW material binding manager:
// - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterViewExtension.cpp (UpdateGPUBuffers, lines 107-367)
// - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterQuadTree.cpp (FStagingInstanceData 2x float4, lines 70-95, 806-810)

import {
  type BufferId,
  GPU_BUF_COPY_DST,
  GPU_BUF_STORAGE,
  GPU_BUF_UNIFORM,
  type KernelAssetApi,
  type KernelCustomMaterialLayoutEntry,
  type KernelResourceKey,
  type KernelStandardMaterialCustomBinding,
  type SamplerId,
  TEXTURE_FORMAT_DEPTH32_FLOAT,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import type { Vec2, Vec3 } from '../contracts.js';
import {
  packWaterFarMeshTileInstance,
  packWaterQuadTreeTileInstance,
  WATER_MESH_INSTANCE_STRIDE_BYTES,
  WATER_TILE_INSTANCE_FLAGS,
  type WaterMeshInstanceDrawUpload,
  type WaterQuadTreeTileInstanceInput,
} from '../water-mesh.js';
import {
  buildWaterWaveUploadPlan,
  isWaterBodyWaveSupported,
  WATER_BODY_DATA_STRIDE_BYTES,
  WATER_GERSTNER_WAVE_STRIDE_BYTES,
  type WaterWaveUploadBody,
  type WaterWaveUploadPlan,
  waterBodyMaxWaveHeightM,
} from '../waves.js';

export const WATER_SLW_SHADER_AUTHORITY = 'forgeax_material::water_waves' as const;

/**
 * ABI-3 (packages/shader-compiler/src/material/cook.ts:875 SINGLE_LAYER_WATER_USER_BINDING_OFFSET = 23):
 * User / extra SLW texture & sampler bindings start at @group(1) @binding(24), reserving 19..22 for VelocityRT / BakedSim.
 */
export const WATER_MATERIAL_USER_BINDING_START = 24;

/**
 * Compact @group(1) system binding slots (4 SSBOs total: bodyData [vertex-fragment],
 * waves [vertex], waterMeshInstances [vertex], exclusionVolumes [fragment];
 * 2 Fragment-stage SSBOs so 4-BGL total 7 + 2 = 9 <= 10 WebGPU per-stage limit).
 * Strictly preserves ABI-2 (@binding(3) 2D WaterInfoTexture) and resource-contract.ts:28-64.
 */
export const WATER_MATERIAL_GROUP1_SLOTS = Object.freeze({
  bodyData: 1,
  waves: 2,
  waterInfoTexture: 3,
  waterInfoSampler: 4,
  waterInfoDescriptor: 5,
  drawData: 6,
  waterMeshInstances: 7,
  exclusionVolumes: 8,
  opaqueRawDepth: 10,
  foamTexture: 11,
  normalTexture: 12,
  fluidTexture: 13,
  oceanTexture: 14,
  oceanFoamTexture: 15,
  normalSampler: 16,
  foamSampler: 17,
  simDescriptor: 18,
  fluidVelocityTexture: 19,
  fluidVelocitySampler: 20,
} as const);

export {
  packWaterFarMeshTileInstance,
  packWaterQuadTreeTileInstance,
  WATER_MESH_INSTANCE_STRIDE_BYTES,
  WATER_TILE_INSTANCE_FLAGS,
  type WaterMeshInstanceDrawUpload,
  type WaterQuadTreeTileInstanceInput,
};

/** 48 bytes (3 x vec4<f32>) for WaterZoneUniform (@group(1) @binding(5)). */
export const WATER_ZONE_UNIFORM_BYTES = 48;

/** 64 bytes (4 x vec4) for WaterMaterialDrawData (@group(1) @binding(6)). */
export const WATER_MATERIAL_DRAW_DATA_BYTES = 64;

/** 32 bytes (2 x vec4<f32>) for WaterSimDescriptor (@group(1) @binding(18)). */
export const WATER_SIM_DESCRIPTOR_BYTES = 32;

/** 64 bytes (4 x vec4<f32>) per WaterExclusionVolumeGpu row (@group(1) @binding(8)). */
export const WATER_EXCLUSION_VOLUME_STRIDE_BYTES = 64;

/** WebGPU minUniformBufferOffsetAlignment = 256 bytes for per-Zone and per-draw uniform slices. */
export const WATER_UNIFORM_SLICE_ALIGNMENT_BYTES = 256;

/** GPUTextureUsage.TEXTURE_BINDING (0x04) | GPUTextureUsage.RENDER_ATTACHMENT (0x10). */
const DEPTH_FALLBACK_TEXTURE_USAGE = 0x14;

export const WATER_DRAW_FLAGS = Object.freeze({
  IS_QUADTREE: 1 << 0,
  LOD_MORPHING_ENABLED: 1 << 1,
} as const);

export const WATER_MATERIAL_FRAME_LAYOUT: readonly KernelCustomMaterialLayoutEntry[] =
  Object.freeze([
    {
      binding: WATER_MATERIAL_GROUP1_SLOTS.bodyData,
      visibility: 'vertex-fragment',
      kind: 'read-only-storage-buffer',
    },
    {
      binding: WATER_MATERIAL_GROUP1_SLOTS.waves,
      visibility: 'vertex',
      kind: 'read-only-storage-buffer',
    },
    {
      binding: WATER_MATERIAL_GROUP1_SLOTS.waterInfoTexture,
      visibility: 'vertex-fragment',
      kind: 'texture-2d',
    },
    {
      binding: WATER_MATERIAL_GROUP1_SLOTS.waterInfoSampler,
      visibility: 'vertex-fragment',
      kind: 'sampler-filtering',
    },
    {
      binding: WATER_MATERIAL_GROUP1_SLOTS.waterInfoDescriptor,
      visibility: 'vertex-fragment',
      kind: 'uniform-buffer',
    },
    {
      binding: WATER_MATERIAL_GROUP1_SLOTS.drawData,
      visibility: 'vertex-fragment',
      kind: 'uniform-buffer',
    },
    {
      binding: WATER_MATERIAL_GROUP1_SLOTS.waterMeshInstances,
      visibility: 'vertex',
      kind: 'read-only-storage-buffer',
    },
    {
      binding: WATER_MATERIAL_GROUP1_SLOTS.exclusionVolumes,
      visibility: 'fragment',
      kind: 'read-only-storage-buffer',
    },
    {
      binding: WATER_MATERIAL_GROUP1_SLOTS.opaqueRawDepth,
      visibility: 'fragment',
      kind: 'texture-depth-2d',
    },
    {
      binding: WATER_MATERIAL_GROUP1_SLOTS.foamTexture,
      visibility: 'fragment',
      kind: 'texture-2d',
    },
    {
      binding: WATER_MATERIAL_GROUP1_SLOTS.normalTexture,
      visibility: 'fragment',
      kind: 'texture-2d',
    },
    {
      binding: WATER_MATERIAL_GROUP1_SLOTS.fluidTexture,
      visibility: 'vertex-fragment',
      kind: 'texture-2d',
    },
    {
      binding: WATER_MATERIAL_GROUP1_SLOTS.oceanTexture,
      visibility: 'vertex-fragment',
      kind: 'texture-2d',
    },
    {
      binding: WATER_MATERIAL_GROUP1_SLOTS.oceanFoamTexture,
      visibility: 'fragment',
      kind: 'texture-2d',
    },
    {
      binding: WATER_MATERIAL_GROUP1_SLOTS.normalSampler,
      visibility: 'fragment',
      kind: 'sampler-filtering',
    },
    {
      binding: WATER_MATERIAL_GROUP1_SLOTS.foamSampler,
      visibility: 'fragment',
      kind: 'sampler-filtering',
    },
    {
      binding: WATER_MATERIAL_GROUP1_SLOTS.simDescriptor,
      visibility: 'vertex-fragment',
      kind: 'uniform-buffer',
    },
  ]);

export interface WaterSlwOptionalTextureOptions {
  readonly includeFluidTexture?: boolean | undefined;
  readonly includeOceanTexture?: boolean | undefined;
  readonly includeOceanFoamTexture?: boolean | undefined;
}

/**
 * Single-source-of-truth host capability predicate for GPU Single-Layer Water rendering.
 * SLW requires 4-BGL and at least 4 storage buffers per shader stage (WebGPU / native wgpu).
 */
export function hasSlwStorageSupport(host: {
  readonly supportsScene4Bgl: boolean;
  readonly maxStorageBuffersPerShaderStage?: number | undefined;
}): boolean {
  return (
    host.supportsScene4Bgl !== false &&
    (host.maxStorageBuffersPerShaderStage === undefined ||
      host.maxStorageBuffersPerShaderStage >= 4)
  );
}

export function buildWaterSlwMaterialLayout(
  extraEntries: readonly KernelCustomMaterialLayoutEntry[] = [],
  options?: WaterSlwOptionalTextureOptions,
): readonly KernelCustomMaterialLayoutEntry[] {
  const omitFluid = options?.includeFluidTexture === false;
  const omitOcean = options?.includeOceanTexture === false;
  const omitOceanFoam = options?.includeOceanFoamTexture === false;
  const baseLayout =
    omitFluid || omitOcean || omitOceanFoam
      ? WATER_MATERIAL_FRAME_LAYOUT.filter(
          (entry) =>
            !(omitFluid && entry.binding === WATER_MATERIAL_GROUP1_SLOTS.fluidTexture) &&
            !(omitOcean && entry.binding === WATER_MATERIAL_GROUP1_SLOTS.oceanTexture) &&
            !(omitOceanFoam && entry.binding === WATER_MATERIAL_GROUP1_SLOTS.oceanFoamTexture),
        )
      : WATER_MATERIAL_FRAME_LAYOUT;
  if (extraEntries.length === 0) return baseLayout;
  return [...baseLayout, ...extraEntries];
}

export interface WaterInfoDescriptorInput {
  /** Zone view center in world XZ meters (WaterDataFunctions:167 ZoneViewLocation). */
  readonly locationXZ: Vec2;
  /** Dynamic WaterInfo capture extent in world XZ meters (WaterViewExtension.cpp:190). */
  readonly extentXZ: Vec2;
  /** (WaterZMin, WaterZMax) in world Y meters (WaterViewExtension.cpp:191). */
  readonly heightExtentM: Vec2;
  /** GroundZMin in world Y meters (WaterViewExtension.cpp:192). */
  readonly groundMinYM: number;
  /** True when a valid 2D WaterInfoTexture is bound for this Zone. */
  readonly hasWaterInfo: boolean;
  /** True when this Zone uses a camera-sliding local tessellation window rather than static full-Zone bounds. */
  readonly isLocalOnlyTessellation?: boolean;
  /** Optional unit right/forward XZ axes for rotated WaterZones (defaults to [1, 0] / [0, 1]). */
  readonly rightAxisXZ?: Vec2;
  readonly forwardAxisXZ?: Vec2;
}

export interface WaterSimDescriptorInput {
  /** (centerX, centerZ, extentX, extentZ) in meters; <= 0 extent disables fluid sampling. */
  readonly fluidGridM?: readonly [number, number, number, number];
  /** (domainLengthM, modeFlag, reserved, normalStrength) for OceanFFT patch sampling. */
  readonly oceanMeta?: readonly [number, number, number, number];
}

export interface WaterMaterialDrawSliceInput {
  readonly bodyIndex: number;
  readonly firstInstance?: number;
  readonly numQuadsPerTileSide?: number;
  readonly isQuadTree?: boolean;
  readonly lodMorphingEnabled?: boolean;
  readonly viewOriginM: Vec3;
  readonly lodScale?: number;
  readonly leafSizeM?: number;
  readonly numDensities?: number;
  readonly numQuadsLod0?: number;
  readonly zoneIndex?: number;
  readonly quadTreeOriginXZ?: Vec2;
}

export interface WaterTextureBindingSource {
  readonly textureId?: TextureId;
  readonly textureKey?: KernelResourceKey;
}

export interface WaterSamplerBindingSource {
  readonly samplerId?: SamplerId;
  readonly samplerKey?: KernelResourceKey;
}

export interface WaterDrawSurfaceTextures {
  readonly waterInfoTexture: WaterTextureBindingSource;
  readonly waterInfoSampler?: WaterSamplerBindingSource;
  readonly opaqueRawDepth?: WaterTextureBindingSource;
  readonly foamTexture: WaterTextureBindingSource;
  readonly normalTexture: WaterTextureBindingSource;
  readonly fluidTexture?: WaterTextureBindingSource;
  readonly fluidVelocityTexture?: WaterTextureBindingSource;
  readonly fluidVelocitySampler?: WaterSamplerBindingSource;
  readonly oceanTexture?: WaterTextureBindingSource;
  readonly oceanFoamTexture?: WaterTextureBindingSource;
  readonly normalSampler?: WaterSamplerBindingSource;
  readonly foamSampler?: WaterSamplerBindingSource;
}

/**
 * Computes wave table upload signature across active bodies, including waveSet revision, maxWaveHeightM,
 * and body maxWaveHeightOffsetM so runtime hot-reloads never stall (fixes V8-204).
 */
export function computeWaveUploadSignature(bodies: readonly WaterWaveUploadBody[]): string {
  const parts: string[] = [];
  for (let i = 0; i < bodies.length; i++) {
    const body = bodies[i];
    if (!body) continue;
    const supportsWaves = isWaterBodyWaveSupported(body.bodyType);
    const waveSet = supportsWaves ? body.waveSet : undefined;
    const offsetM = body.maxWaveHeightOffsetM ?? 0;
    if (waveSet === undefined) {
      parts.push(`${body.bodyKey}:none:${offsetM}`);
    } else {
      parts.push(
        `${body.bodyKey}:${waveSet.inputDigest}@${waveSet.revision ?? 0}:${waveSet.waves.length}:${waveSet.maxWaveHeightM}:${offsetM}`,
      );
    }
  }
  return parts.join('|');
}

/**
 * Computes static WaterBodyData row layout signature, explicitly incorporating maxWaveHeightOffsetM,
 * waveSet revision, and body constants (fixes V8-204).
 */
export function computeStaticWavePlanSignature(bodies: readonly WaterWaveUploadBody[]): string {
  const parts: string[] = [];
  for (let i = 0; i < bodies.length; i++) {
    const body = bodies[i];
    if (!body) continue;
    const rowIndex = body.bodyRenderIndex ?? i + 1;
    const waveSig =
      body.waveSet === undefined
        ? '0'
        : `${body.waveSet.inputDigest}@${body.waveSet.revision ?? 0}:${body.waveSet.waves.length}:${body.waveSet.maxWaveHeightM}`;
    parts.push(
      [
        rowIndex,
        body.bodyKey,
        body.bodyType,
        body.waterZoneIndex,
        body.bodyFlags,
        body.targetWaveMaskDepthM,
        body.fixedZHeightM,
        body.fixedWaterDepthM,
        body.maxFlowVelocityMPerSec ?? 10.24,
        body.fixedVelocityMPerSec[0],
        body.fixedVelocityMPerSec[1],
        body.fixedVelocityMPerSec[2],
        body.zOffsetM ?? 0,
        body.maxWaveHeightOffsetM ?? 0,
        waveSig,
      ].join(':'),
    );
  }
  return parts.join('|');
}

/**
 * Updates per-frame timeSeconds, prevTimeSeconds, and effectiveMaxWaveHeightM (including maxWaveHeightOffsetM)
 * in place on an existing bodyDataBytes buffer without rebuilding static wave tables (fixes V8-204).
 */
export function patchDynamicBodyRowsInPlace(
  bodyDataBytes: Uint8Array,
  bodies: readonly WaterWaveUploadBody[],
): void {
  const floatView = new Float32Array(
    bodyDataBytes.buffer,
    bodyDataBytes.byteOffset,
    Math.floor(bodyDataBytes.byteLength / 4),
  );
  for (let i = 0; i < bodies.length; i++) {
    const body = bodies[i];
    if (!body) continue;
    const rowIndex = Math.max(1, Math.trunc(body.bodyRenderIndex ?? i + 1));
    const baseWord = rowIndex * 16;
    if (baseWord + 15 >= floatView.length) continue;
    const effectiveMaxWaveHeightM = waterBodyMaxWaveHeightM(
      body.bodyType,
      body.waveSet,
      body.maxWaveHeightOffsetM ?? 0,
    );
    floatView[baseWord + 12] = body.timeSeconds;
    floatView[baseWord + 13] = body.prevTimeSeconds;
    floatView[baseWord + 14] = effectiveMaxWaveHeightM;
  }
}

function packZoneUniformSlice(
  targetBytes: Uint8Array,
  byteOffset: number,
  zone: WaterInfoDescriptorInput,
): void {
  const floatView = new Float32Array(targetBytes.buffer, targetBytes.byteOffset + byteOffset, 12);
  const rightAxis = zone.rightAxisXZ ?? [1, 0];
  const forwardAxis = zone.forwardAxisXZ ?? [0, 1];
  floatView[0] = zone.locationXZ[0];
  floatView[1] = zone.locationXZ[1];
  floatView[2] = zone.extentXZ[0];
  floatView[3] = zone.extentXZ[1];

  floatView[4] = zone.heightExtentM[0];
  floatView[5] = zone.heightExtentM[1];
  floatView[6] = zone.groundMinYM;
  floatView[7] = zone.hasWaterInfo ? (zone.isLocalOnlyTessellation ? 2.0 : 1.0) : 0.0;

  floatView[8] = rightAxis[0];
  floatView[9] = rightAxis[1];
  floatView[10] = forwardAxis[0];
  floatView[11] = forwardAxis[1];
}

function packDrawDataUniformSlice(
  targetBytes: Uint8Array,
  byteOffset: number,
  slice: WaterMaterialDrawSliceInput,
): void {
  const u32View = new Uint32Array(targetBytes.buffer, targetBytes.byteOffset + byteOffset, 16);
  const f32View = new Float32Array(targetBytes.buffer, targetBytes.byteOffset + byteOffset, 16);
  const drawFlags =
    (slice.isQuadTree === true ? WATER_DRAW_FLAGS.IS_QUADTREE : 0) |
    (slice.lodMorphingEnabled !== false ? WATER_DRAW_FLAGS.LOD_MORPHING_ENABLED : 0);

  u32View[0] = Math.max(0, Math.trunc(slice.bodyIndex)) >>> 0;
  u32View[1] = Math.max(0, Math.trunc(slice.firstInstance ?? 0)) >>> 0;
  u32View[2] = Math.max(0, Math.trunc(slice.numQuadsPerTileSide ?? 0)) >>> 0;
  u32View[3] = drawFlags >>> 0;

  f32View[4] = slice.viewOriginM[0];
  f32View[5] = slice.viewOriginM[1];
  f32View[6] = slice.viewOriginM[2];
  f32View[7] = slice.lodScale ?? 1.0;

  f32View[8] = slice.leafSizeM ?? 1.0;
  u32View[9] = Math.max(1, Math.trunc(slice.numDensities ?? 1)) >>> 0;
  u32View[10] = Math.max(1, Math.trunc(slice.numQuadsLod0 ?? slice.numQuadsPerTileSide ?? 1)) >>> 0;
  u32View[11] = 0;

  const qtOrigin = slice.quadTreeOriginXZ;
  f32View[12] = qtOrigin !== undefined ? qtOrigin[0] : 0.0;
  f32View[13] = qtOrigin !== undefined ? qtOrigin[1] : 0.0;
  f32View[14] = qtOrigin !== undefined ? 1.0 : 0.0;
  f32View[15] = 0.0;
}

function packSimDescriptorSlice(
  targetBytes: Uint8Array,
  byteOffset: number,
  sim: WaterSimDescriptorInput | undefined,
): void {
  const floatView = new Float32Array(
    targetBytes.buffer,
    targetBytes.byteOffset + byteOffset,
    WATER_SIM_DESCRIPTOR_BYTES / 4,
  );
  const fluidGrid = sim?.fluidGridM ?? [0, 0, 0, 0];
  const oceanMeta = sim?.oceanMeta ?? [0, 0, 0, 1];
  floatView[0] = fluidGrid[0];
  floatView[1] = fluidGrid[1];
  floatView[2] = fluidGrid[2];
  floatView[3] = fluidGrid[3];
  floatView[4] = oceanMeta[0];
  floatView[5] = oceanMeta[1];
  floatView[6] = oceanMeta[2];
  floatView[7] = oceanMeta[3];
}

interface ManagedGpuBuffer {
  id: BufferId | undefined;
  capacityBytes: number;
}

export interface WaterMaterialFrameUploadInput {
  readonly bodies: readonly WaterWaveUploadBody[];
  readonly zones: readonly WaterInfoDescriptorInput[];
  readonly drawSlices: readonly WaterMaterialDrawSliceInput[];
  readonly meshInstances?: WaterMeshInstanceDrawUpload;
  readonly exclusionVolumeBytes?: Uint8Array | undefined;
  readonly simDescriptor?: WaterSimDescriptorInput;
  /** Per-draw 256B-aligned WaterSimDescriptor slices isolating fluidGrid per water body ([P1-04]). */
  readonly simSlices?: readonly WaterSimDescriptorInput[];
}

function pushTextureBinding(
  bindings: KernelStandardMaterialCustomBinding[],
  slot: number,
  source: WaterTextureBindingSource,
): void {
  if (source.textureId !== undefined) {
    bindings.push({ binding: slot, kind: 'texture', textureId: source.textureId });
  } else if (source.textureKey !== undefined) {
    bindings.push({ binding: slot, kind: 'texture', textureKey: source.textureKey });
  }
}

function pushSamplerBinding(
  bindings: KernelStandardMaterialCustomBinding[],
  slot: number,
  source: WaterSamplerBindingSource | undefined,
  fallbackId: SamplerId | undefined,
): void {
  if (source?.samplerId !== undefined) {
    bindings.push({ binding: slot, kind: 'sampler', samplerId: source.samplerId });
  } else if (source?.samplerKey !== undefined) {
    bindings.push({ binding: slot, kind: 'sampler', samplerKey: source.samplerKey });
  } else if (fallbackId !== undefined) {
    bindings.push({ binding: slot, kind: 'sampler', samplerId: fallbackId });
  }
}

const DEFAULT_ZONE_DESCRIPTOR: WaterInfoDescriptorInput = Object.freeze({
  locationXZ: Object.freeze([0, 0] as const),
  extentXZ: Object.freeze([0, 0] as const),
  heightExtentM: Object.freeze([0, 0] as const),
  groundMinYM: 0,
  hasWaterInfo: false,
});

const DEFAULT_DRAW_SLICE: WaterMaterialDrawSliceInput = Object.freeze({
  bodyIndex: 0,
  viewOriginM: Object.freeze([0, 0, 0] as const),
});

/**
 * Pooled GPU resource manager for @group(1) Water SLW bindings.
 * - Eliminates bloated bakedSamples / coverageRings SSBOs (strictly 3 SSBOs in @group(1));
 * - Guarantees a 1x1 depth32float fallback texture on @binding(10) when opaqueRawDepth is absent (fixes V8-403);
 * - Automatically invalidates stale handles across GPU Device Lost / KernelAssetApi replacement;
 * - Provides idempotent clear() / dispose() releasing all owned GPU buffers, sampler, and depth fallback texture.
 */
export class WaterKernelMaterialFramePool {
  private boundAssets: KernelAssetApi | undefined;
  private boundNativeDevice: unknown;

  private readonly bodyBuffer: ManagedGpuBuffer = { id: undefined, capacityBytes: 0 };
  private readonly waveBuffer: ManagedGpuBuffer = { id: undefined, capacityBytes: 0 };
  private readonly instanceBuffer: ManagedGpuBuffer = { id: undefined, capacityBytes: 0 };
  private readonly exclusionBuffer: ManagedGpuBuffer = { id: undefined, capacityBytes: 0 };
  private readonly zoneUniformBuffer: ManagedGpuBuffer = { id: undefined, capacityBytes: 0 };
  private readonly drawUniformBuffer: ManagedGpuBuffer = { id: undefined, capacityBytes: 0 };
  private readonly simUniformBuffer: ManagedGpuBuffer = { id: undefined, capacityBytes: 0 };

  private waterInfoSamplerId: SamplerId | undefined;
  private linearRepeatSamplerId: SamplerId | undefined;
  private opaqueDepthFallbackTexId: TextureId | undefined;

  private cachedStaticSignature: string | undefined;
  private cachedWaveSignature: string | undefined;
  private cachedPlan: WaterWaveUploadPlan | undefined;
  private zoneSliceCount = 1;
  private drawSliceCount = 1;
  private simSliceCount = 1;
  private instanceBufferBytes = WATER_MESH_INSTANCE_STRIDE_BYTES;
  private exclusionBufferBytes = WATER_EXCLUSION_VOLUME_STRIDE_BYTES;

  private syncDeviceIdentity(assets: KernelAssetApi): void {
    const nativeDevice = assets.nativeGpuDevice?.();
    if (this.boundAssets === assets && this.boundNativeDevice === nativeDevice) {
      return;
    }
    if (this.boundAssets !== undefined && this.boundAssets === assets) {
      // Same KernelAssetApi wrapper after native GPUDevice lost/recreated: drop stale handles without double-freeing old device
      this.resetHandlesOnly();
    } else if (this.boundAssets !== undefined) {
      this.clear();
    }
    this.boundAssets = assets;
    this.boundNativeDevice = nativeDevice;
  }

  private resetHandlesOnly(): void {
    this.bodyBuffer.id = undefined;
    this.bodyBuffer.capacityBytes = 0;
    this.waveBuffer.id = undefined;
    this.waveBuffer.capacityBytes = 0;
    this.instanceBuffer.id = undefined;
    this.instanceBuffer.capacityBytes = 0;
    this.exclusionBuffer.id = undefined;
    this.exclusionBuffer.capacityBytes = 0;
    this.zoneUniformBuffer.id = undefined;
    this.zoneUniformBuffer.capacityBytes = 0;
    this.drawUniformBuffer.id = undefined;
    this.drawUniformBuffer.capacityBytes = 0;
    this.simUniformBuffer.id = undefined;
    this.simUniformBuffer.capacityBytes = 0;
    this.waterInfoSamplerId = undefined;
    this.linearRepeatSamplerId = undefined;
    this.opaqueDepthFallbackTexId = undefined;
    this.cachedStaticSignature = undefined;
    this.cachedWaveSignature = undefined;
    this.cachedPlan = undefined;
  }

  private writePooledBuffer(
    assets: KernelAssetApi,
    slot: ManagedGpuBuffer,
    usage: number,
    bytes: Uint8Array,
    label: string,
  ): BufferId | undefined {
    const requiredBytes = Math.max(16, Math.ceil(bytes.byteLength / 16) * 16);
    if (slot.id === undefined || slot.capacityBytes < requiredBytes) {
      if (slot.id !== undefined) {
        assets.destroyBuffer(slot.id);
        slot.id = undefined;
        slot.capacityBytes = 0;
      }
      // Grow pooled GPU buffers by power-of-2 so dynamic per-frame quadtree tile count
      // fluctuations do not repeatedly destroy/recreate buffers and invalidate material bindings.
      let nextCapacity = Math.max(256, slot.capacityBytes * 2);
      while (nextCapacity < requiredBytes) nextCapacity *= 2;
      const created = assets.createBuffer({
        size: nextCapacity,
        usage: usage | GPU_BUF_COPY_DST,
        label,
      });
      if (!created.ok) return undefined;
      slot.id = created.value;
      slot.capacityBytes = nextCapacity;
    }
    const written = assets.writeBuffer(slot.id, 0, bytes);
    if (!written.ok) return undefined;
    return slot.id;
  }

  private ensureSamplersAndFallbacks(assets: KernelAssetApi): boolean {
    if (this.waterInfoSamplerId === undefined) {
      const samplerRes = assets.createSampler({
        magFilter: 'linear',
        minFilter: 'linear',
        mipmapFilter: 'nearest',
        addressModeU: 'clamp-to-edge',
        addressModeV: 'clamp-to-edge',
        label: 'water-info-linear-clamp-sampler',
      });
      if (!samplerRes.ok) return false;
      this.waterInfoSamplerId = samplerRes.value;
    }
    if (this.linearRepeatSamplerId === undefined) {
      const repeatRes = assets.createSampler({
        magFilter: 'linear',
        minFilter: 'linear',
        mipmapFilter: 'linear',
        addressModeU: 'repeat',
        addressModeV: 'repeat',
        label: 'water-surface-linear-repeat-sampler',
      });
      if (!repeatRes.ok) return false;
      this.linearRepeatSamplerId = repeatRes.value;
    }
    // V8-403 fix: 1x1 depth32float dummy texture so @group(1) @binding(10) is never omitted
    if (this.opaqueDepthFallbackTexId === undefined) {
      const depthRes = assets.createTexture({
        width: 1,
        height: 1,
        mipLevelCount: 1,
        format: TEXTURE_FORMAT_DEPTH32_FLOAT,
        usage: DEPTH_FALLBACK_TEXTURE_USAGE,
        label: 'water-opaque-raw-depth-fallback-1x1',
      });
      if (!depthRes.ok) return false;
      this.opaqueDepthFallbackTexId = depthRes.value;
    }
    return true;
  }

  private uploadWaveAndBodyBuffers(
    assets: KernelAssetApi,
    bodies: readonly WaterWaveUploadBody[],
  ): WaterWaveUploadPlan | undefined {
    const nextWaveSig = computeWaveUploadSignature(bodies);
    const nextStaticSig = computeStaticWavePlanSignature(bodies);

    let plan = this.cachedPlan;
    const waveChanged = nextWaveSig !== this.cachedWaveSignature || plan === undefined;
    const staticChanged = nextStaticSig !== this.cachedStaticSignature || plan === undefined;

    if (waveChanged || staticChanged || plan === undefined) {
      const built = buildWaterWaveUploadPlan(bodies);
      if (!built.ok) return undefined;
      plan = built.value;
      this.cachedPlan = plan;
      this.cachedStaticSignature = nextStaticSig;
      if (waveChanged || this.waveBuffer.id === undefined) {
        const waveId = this.writePooledBuffer(
          assets,
          this.waveBuffer,
          GPU_BUF_STORAGE,
          plan.waveDataBytes,
          'water-gerstner-waves-ssbo',
        );
        if (waveId === undefined) return undefined;
        this.cachedWaveSignature = nextWaveSig;
      }
    } else {
      patchDynamicBodyRowsInPlace(plan.bodyDataBytes, bodies);
    }

    const bodyId = this.writePooledBuffer(
      assets,
      this.bodyBuffer,
      GPU_BUF_STORAGE,
      plan.bodyDataBytes,
      'water-body-data-ssbo',
    );
    return bodyId !== undefined ? plan : undefined;
  }

  private uploadZoneAndDrawUniforms(
    assets: KernelAssetApi,
    input: WaterMaterialFrameUploadInput,
  ): boolean {
    const zones = input.zones.length > 0 ? input.zones : [DEFAULT_ZONE_DESCRIPTOR];
    this.zoneSliceCount = zones.length;
    const zoneBytes = new Uint8Array(zones.length * WATER_UNIFORM_SLICE_ALIGNMENT_BYTES);
    for (let i = 0; i < zones.length; i++) {
      const zone = zones[i];
      if (zone) packZoneUniformSlice(zoneBytes, i * WATER_UNIFORM_SLICE_ALIGNMENT_BYTES, zone);
    }
    const zoneBufId = this.writePooledBuffer(
      assets,
      this.zoneUniformBuffer,
      GPU_BUF_UNIFORM,
      zoneBytes,
      'water-zone-uniform-ubo',
    );
    if (zoneBufId === undefined) return false;

    const drawSlices = input.drawSlices.length > 0 ? input.drawSlices : [DEFAULT_DRAW_SLICE];
    this.drawSliceCount = drawSlices.length;
    const drawBytes = new Uint8Array(drawSlices.length * WATER_UNIFORM_SLICE_ALIGNMENT_BYTES);
    for (let i = 0; i < drawSlices.length; i++) {
      const slice = drawSlices[i];
      if (slice) {
        packDrawDataUniformSlice(drawBytes, i * WATER_UNIFORM_SLICE_ALIGNMENT_BYTES, slice);
      }
    }
    const drawBufId = this.writePooledBuffer(
      assets,
      this.drawUniformBuffer,
      GPU_BUF_UNIFORM,
      drawBytes,
      'water-material-draw-data-ubo',
    );
    return drawBufId !== undefined;
  }

  private uploadInstanceExclusionAndSimBuffers(
    assets: KernelAssetApi,
    input: WaterMaterialFrameUploadInput,
  ): boolean {
    const rawInstances = input.meshInstances?.instanceBytes;
    const instanceUploadBytes =
      rawInstances !== undefined && rawInstances.byteLength >= WATER_MESH_INSTANCE_STRIDE_BYTES
        ? rawInstances
        : new Uint8Array(WATER_MESH_INSTANCE_STRIDE_BYTES);
    this.instanceBufferBytes = instanceUploadBytes.byteLength;
    const instBufId = this.writePooledBuffer(
      assets,
      this.instanceBuffer,
      GPU_BUF_STORAGE,
      instanceUploadBytes,
      'water-mesh-instances-ssbo',
    );
    if (instBufId === undefined) return false;

    const rawExclusions = input.exclusionVolumeBytes;
    const exclusionUploadBytes =
      rawExclusions !== undefined && rawExclusions.byteLength >= WATER_EXCLUSION_VOLUME_STRIDE_BYTES
        ? rawExclusions
        : new Uint8Array(WATER_EXCLUSION_VOLUME_STRIDE_BYTES);
    this.exclusionBufferBytes = exclusionUploadBytes.byteLength;
    const exclBufId = this.writePooledBuffer(
      assets,
      this.exclusionBuffer,
      GPU_BUF_STORAGE,
      exclusionUploadBytes,
      'water-exclusion-volumes-ssbo',
    );
    if (exclBufId === undefined) return false;

    const simSlices =
      input.simSlices !== undefined && input.simSlices.length > 0
        ? input.simSlices
        : [input.simDescriptor ?? {}];
    this.simSliceCount = simSlices.length;
    const simBytes = new Uint8Array(simSlices.length * WATER_UNIFORM_SLICE_ALIGNMENT_BYTES);
    for (let i = 0; i < simSlices.length; i++) {
      packSimDescriptorSlice(simBytes, i * WATER_UNIFORM_SLICE_ALIGNMENT_BYTES, simSlices[i]);
    }
    const simBufId = this.writePooledBuffer(
      assets,
      this.simUniformBuffer,
      GPU_BUF_UNIFORM,
      simBytes,
      'water-sim-descriptor-ubo',
    );
    return simBufId !== undefined;
  }

  uploadFrame(
    assets: KernelAssetApi,
    input: WaterMaterialFrameUploadInput,
  ): WaterWaveUploadPlan | undefined {
    this.syncDeviceIdentity(assets);
    if (!this.ensureSamplersAndFallbacks(assets)) return undefined;

    const plan = this.uploadWaveAndBodyBuffers(assets, input.bodies);
    if (plan === undefined) return undefined;
    if (!this.uploadZoneAndDrawUniforms(assets, input)) return undefined;
    if (!this.uploadInstanceExclusionAndSimBuffers(assets, input)) return undefined;

    return plan;
  }

  getBodyDataBufferId(): BufferId | undefined {
    return this.bodyBuffer.id;
  }

  getWaveDataBufferId(): BufferId | undefined {
    return this.waveBuffer.id;
  }

  getMeshInstanceBufferId(): BufferId | undefined {
    return this.instanceBuffer.id;
  }

  getOpaqueDepthFallbackTextureId(): TextureId | undefined {
    return this.opaqueDepthFallbackTexId;
  }

  /**
   * Builds complete @group(1) custom bindings for one SLW draw group.
   * Always binds @binding(10) opaqueRawDepth using the owned 1x1 depth32float dummy when absent (fixes V8-403).
   */
  buildMaterialBindings(
    drawSliceIndex: number,
    zoneSliceIndex: number,
    textures: WaterDrawSurfaceTextures,
    extraBindings: readonly KernelStandardMaterialCustomBinding[] = [],
    layoutOptions?: WaterSlwOptionalTextureOptions,
  ): readonly KernelStandardMaterialCustomBinding[] {
    if (
      this.bodyBuffer.id === undefined ||
      this.waveBuffer.id === undefined ||
      this.zoneUniformBuffer.id === undefined ||
      this.drawUniformBuffer.id === undefined ||
      this.instanceBuffer.id === undefined ||
      this.exclusionBuffer.id === undefined ||
      this.simUniformBuffer.id === undefined
    ) {
      return [];
    }

    const clampedZoneIdx = Math.max(
      0,
      Math.min(this.zoneSliceCount - 1, Math.trunc(zoneSliceIndex)),
    );
    const clampedDrawIdx = Math.max(
      0,
      Math.min(this.drawSliceCount - 1, Math.trunc(drawSliceIndex)),
    );
    const clampedSimIdx = Math.max(0, Math.min(this.simSliceCount - 1, Math.trunc(drawSliceIndex)));
    const bodyBytes = this.cachedPlan?.bodyDataBytes.byteLength ?? WATER_BODY_DATA_STRIDE_BYTES;
    const waveBytes = this.cachedPlan?.waveDataBytes.byteLength ?? WATER_GERSTNER_WAVE_STRIDE_BYTES;

    const bindings: KernelStandardMaterialCustomBinding[] = [
      {
        binding: WATER_MATERIAL_GROUP1_SLOTS.bodyData,
        kind: 'buffer',
        bufferId: this.bodyBuffer.id,
        offset: 0,
        size: bodyBytes,
      },
      {
        binding: WATER_MATERIAL_GROUP1_SLOTS.waves,
        kind: 'buffer',
        bufferId: this.waveBuffer.id,
        offset: 0,
        size: waveBytes,
      },
      {
        binding: WATER_MATERIAL_GROUP1_SLOTS.waterInfoDescriptor,
        kind: 'buffer',
        bufferId: this.zoneUniformBuffer.id,
        offset: clampedZoneIdx * WATER_UNIFORM_SLICE_ALIGNMENT_BYTES,
        size: WATER_ZONE_UNIFORM_BYTES,
      },
      {
        binding: WATER_MATERIAL_GROUP1_SLOTS.drawData,
        kind: 'buffer',
        bufferId: this.drawUniformBuffer.id,
        offset: clampedDrawIdx * WATER_UNIFORM_SLICE_ALIGNMENT_BYTES,
        size: WATER_MATERIAL_DRAW_DATA_BYTES,
      },
      {
        binding: WATER_MATERIAL_GROUP1_SLOTS.waterMeshInstances,
        kind: 'buffer',
        bufferId: this.instanceBuffer.id,
        offset: 0,
        // Bind the stable allocated buffer capacity rather than the fluctuating per-frame tile
        // byte count so camera-driven quadtree instance count changes do not destroy/recreate
        // SLW material bind groups (`firstInstance + instanceIndex` stays bounded by draw count).
        size: Math.max(this.instanceBuffer.capacityBytes, this.instanceBufferBytes),
      },
      {
        binding: WATER_MATERIAL_GROUP1_SLOTS.exclusionVolumes,
        kind: 'buffer',
        bufferId: this.exclusionBuffer.id,
        offset: 0,
        size: this.exclusionBufferBytes,
      },
      {
        binding: WATER_MATERIAL_GROUP1_SLOTS.simDescriptor,
        kind: 'buffer',
        bufferId: this.simUniformBuffer.id,
        offset: clampedSimIdx * WATER_UNIFORM_SLICE_ALIGNMENT_BYTES,
        size: WATER_SIM_DESCRIPTOR_BYTES,
      },
    ];

    pushTextureBinding(
      bindings,
      WATER_MATERIAL_GROUP1_SLOTS.waterInfoTexture,
      textures.waterInfoTexture,
    );
    pushSamplerBinding(
      bindings,
      WATER_MATERIAL_GROUP1_SLOTS.waterInfoSampler,
      textures.waterInfoSampler,
      this.waterInfoSamplerId,
    );

    // V8-403 fix: guaranteed depth texture binding on @group(1) @binding(10)
    if (
      textures.opaqueRawDepth?.textureId !== undefined ||
      textures.opaqueRawDepth?.textureKey !== undefined
    ) {
      pushTextureBinding(
        bindings,
        WATER_MATERIAL_GROUP1_SLOTS.opaqueRawDepth,
        textures.opaqueRawDepth,
      );
    } else if (this.opaqueDepthFallbackTexId !== undefined) {
      bindings.push({
        binding: WATER_MATERIAL_GROUP1_SLOTS.opaqueRawDepth,
        kind: 'texture',
        textureId: this.opaqueDepthFallbackTexId,
      });
    }

    pushTextureBinding(bindings, WATER_MATERIAL_GROUP1_SLOTS.foamTexture, textures.foamTexture);
    pushTextureBinding(bindings, WATER_MATERIAL_GROUP1_SLOTS.normalTexture, textures.normalTexture);
    this.pushOptionalSurfaceTextureBindings(bindings, textures, layoutOptions);
    pushSamplerBinding(
      bindings,
      WATER_MATERIAL_GROUP1_SLOTS.normalSampler,
      textures.normalSampler,
      this.linearRepeatSamplerId,
    );
    pushSamplerBinding(
      bindings,
      WATER_MATERIAL_GROUP1_SLOTS.foamSampler,
      textures.foamSampler,
      this.linearRepeatSamplerId,
    );

    for (const extra of extraBindings) {
      bindings.push(extra);
    }
    return bindings;
  }

  private pushOptionalSurfaceTextureBindings(
    bindings: KernelStandardMaterialCustomBinding[],
    textures: WaterDrawSurfaceTextures,
    layoutOptions?: WaterSlwOptionalTextureOptions,
  ): void {
    if (layoutOptions?.includeFluidTexture !== false) {
      pushTextureBinding(
        bindings,
        WATER_MATERIAL_GROUP1_SLOTS.fluidTexture,
        textures.fluidTexture ?? textures.waterInfoTexture,
      );
    }
    if (
      textures.fluidVelocityTexture?.textureId !== undefined ||
      textures.fluidVelocityTexture?.textureKey !== undefined
    ) {
      pushTextureBinding(
        bindings,
        WATER_MATERIAL_GROUP1_SLOTS.fluidVelocityTexture,
        textures.fluidVelocityTexture,
      );
      pushSamplerBinding(
        bindings,
        WATER_MATERIAL_GROUP1_SLOTS.fluidVelocitySampler,
        textures.fluidVelocitySampler,
        this.waterInfoSamplerId,
      );
    }
    if (layoutOptions?.includeOceanTexture !== false) {
      pushTextureBinding(
        bindings,
        WATER_MATERIAL_GROUP1_SLOTS.oceanTexture,
        textures.oceanTexture ?? textures.normalTexture,
      );
    }
    if (layoutOptions?.includeOceanFoamTexture !== false) {
      pushTextureBinding(
        bindings,
        WATER_MATERIAL_GROUP1_SLOTS.oceanFoamTexture,
        textures.oceanFoamTexture ?? textures.foamTexture,
      );
    }
  }

  clear(): void {
    const assets = this.boundAssets;
    if (assets !== undefined) {
      for (const slot of [
        this.bodyBuffer,
        this.waveBuffer,
        this.instanceBuffer,
        this.exclusionBuffer,
        this.zoneUniformBuffer,
        this.drawUniformBuffer,
        this.simUniformBuffer,
      ]) {
        if (slot.id !== undefined) {
          assets.destroyBuffer(slot.id);
          slot.id = undefined;
          slot.capacityBytes = 0;
        }
      }
      if (this.waterInfoSamplerId !== undefined) {
        assets.destroySampler(this.waterInfoSamplerId);
      }
      if (this.linearRepeatSamplerId !== undefined) {
        assets.destroySampler(this.linearRepeatSamplerId);
      }
      if (this.opaqueDepthFallbackTexId !== undefined) {
        assets.destroyTexture(this.opaqueDepthFallbackTexId);
      }
    }
    this.resetHandlesOnly();
    this.boundAssets = undefined;
    this.boundNativeDevice = undefined;
  }

  dispose(): void {
    this.clear();
  }
}
