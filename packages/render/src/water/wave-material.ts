// Structured Single-Layer Water frame binding layout (schema v3, slots 0..8) and GPU buffer pool
// on `KernelAssetApi`, restored from `wave-material.ts` (`WATER_MATERIAL_FRAME_BINDINGS`) with
// `WaterMeshLayoutReceipt` continuity validation and WebGL2 compact UBO/texture fallback.

import type {
  BufferId,
  KernelAssetApi,
  KernelCustomMaterialLayoutEntry,
  KernelStandardMaterialCustomBinding,
  SamplerId,
  TextureId,
} from '@forgeax/engine-render-kernel';
import {
  buildWaterWaveUploadPlan,
  WATER_BAKED_DESCRIPTOR_STRIDE_BYTES,
  WATER_BODY_DATA_STRIDE_BYTES,
  type WaterMeshLayoutReceipt,
  type WaterWaveUploadBody,
  type WaterWaveUploadPlan,
  waterBodyOwnerKey,
} from '@forgeax/engine-water';
import {
  createWaterMeshLayoutReceipt,
  isWaterMeshContinuityPayloadValid,
  isWaterMeshLayoutReceiptValid,
  WATER_MESH_INSTANCE_LAYOUT,
} from '@forgeax/engine-water/internal';

export const WATER_MATERIAL_FRAME_BINDINGS = Object.freeze({
  bodyData: 0,
  waves: 1,
  waterInfo: 2,
  waterInfoSampler: 3,
  waterInfoDescriptor: 4,
  drawData: 5,
  waterMeshInstances: 6,
  bakedDescriptors: 7,
  bakedSamples: 8,
});

/** `@group(1) @binding(0)` is reserved for `u_mat`; `WATER_MATERIAL_FRAME_BINDINGS` `0..8` map to `1..9`. */
export const WATER_MATERIAL_GROUP1_OFFSET = 1;

export const WATER_MATERIAL_GROUP1_SLOTS = Object.freeze({
  bodyData: WATER_MATERIAL_GROUP1_OFFSET + WATER_MATERIAL_FRAME_BINDINGS.bodyData,
  waves: WATER_MATERIAL_GROUP1_OFFSET + WATER_MATERIAL_FRAME_BINDINGS.waves,
  waterInfo: WATER_MATERIAL_GROUP1_OFFSET + WATER_MATERIAL_FRAME_BINDINGS.waterInfo,
  waterInfoSampler: WATER_MATERIAL_GROUP1_OFFSET + WATER_MATERIAL_FRAME_BINDINGS.waterInfoSampler,
  waterInfoDescriptor:
    WATER_MATERIAL_GROUP1_OFFSET + WATER_MATERIAL_FRAME_BINDINGS.waterInfoDescriptor,
  drawData: WATER_MATERIAL_GROUP1_OFFSET + WATER_MATERIAL_FRAME_BINDINGS.drawData,
  waterMeshInstances:
    WATER_MATERIAL_GROUP1_OFFSET + WATER_MATERIAL_FRAME_BINDINGS.waterMeshInstances,
  bakedDescriptors: WATER_MATERIAL_GROUP1_OFFSET + WATER_MATERIAL_FRAME_BINDINGS.bakedDescriptors,
  bakedSamples: WATER_MATERIAL_GROUP1_OFFSET + WATER_MATERIAL_FRAME_BINDINGS.bakedSamples,
  opaqueRawDepth: 10,
  foamTexture: 11,
  normalTexture: 12,
  fluidTexture: 13,
  oceanTexture: 14,
  oceanFoamTexture: 15,
  normalDetailTexture: 16,
});

export const WATER_INFO_DESCRIPTOR_BYTES = 48;
export const WATER_MATERIAL_DRAW_DATA_STRIDE_BYTES = 256;
export const WATER_MATERIAL_DRAW_DATA_BYTES = 16;
export const WATER_MESH_INSTANCE_STRIDE_BYTES = WATER_MESH_INSTANCE_LAYOUT.strideBytes;
export const WATER_MESH_INSTANCE_SCHEMA_VERSION = WATER_MESH_INSTANCE_LAYOUT.schemaVersion;
export const WATER_MATERIAL_FRAME_LAYOUT_SCHEMA_VERSION = 3;
const WATER_BODY_ONLY_BINDING_SLOT = 'water-body-frame';

export { WATER_BODY_ONLY_BINDING_SLOT as WATER_BODY_ONLY_BINDING_KEY };

/**
 * Structured `@group(1)` layout for Single-Layer Water (`WATER_MATERIAL_FRAME_BINDINGS` `0..8` at
 * `@binding(1..9)` + hardware opaque raw depth & surface/simulation textures at `@binding(10..16)`).
 * Fragment stage uses exactly 8 sampled textures (`8 + 8 Tier-0 Group 2 <= 16` WebGPU floor).
 */
export const WATER_MATERIAL_FRAME_LAYOUT: readonly KernelCustomMaterialLayoutEntry[] =
  Object.freeze([
    {
      binding: WATER_MATERIAL_GROUP1_SLOTS.bodyData,
      visibility: 'vertex-fragment',
      kind: 'read-only-storage-buffer',
    },
    {
      binding: WATER_MATERIAL_GROUP1_SLOTS.waves,
      visibility: 'vertex-fragment',
      kind: 'read-only-storage-buffer',
    },
    {
      binding: WATER_MATERIAL_GROUP1_SLOTS.waterInfo,
      visibility: 'vertex-fragment',
      kind: 'texture-2d',
    },
    {
      binding: WATER_MATERIAL_GROUP1_SLOTS.waterInfoSampler,
      visibility: 'fragment',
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
      visibility: 'vertex-fragment',
      kind: 'read-only-storage-buffer',
    },
    {
      binding: WATER_MATERIAL_GROUP1_SLOTS.bakedDescriptors,
      visibility: 'vertex',
      kind: 'read-only-storage-buffer',
    },
    {
      binding: WATER_MATERIAL_GROUP1_SLOTS.bakedSamples,
      visibility: 'vertex',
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
      binding: WATER_MATERIAL_GROUP1_SLOTS.normalDetailTexture,
      visibility: 'fragment',
      kind: 'texture-2d',
    },
  ]);

/**
 * Compact UBO/texture fallback layout for no-storage / strict-limit adapters where fragment SSBO
 * slots are fully consumed by Group 2/3 (`maxStorageBuffersPerShaderStage < 12`).
 */
export const WATER_MATERIAL_COMPACT_FALLBACK_LAYOUT: readonly KernelCustomMaterialLayoutEntry[] =
  Object.freeze([
    {
      binding: WATER_MATERIAL_GROUP1_SLOTS.waterInfo,
      visibility: 'vertex-fragment',
      kind: 'texture-2d',
    },
    {
      binding: WATER_MATERIAL_GROUP1_SLOTS.waterInfoSampler,
      visibility: 'fragment',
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
      binding: WATER_MATERIAL_GROUP1_SLOTS.normalDetailTexture,
      visibility: 'fragment',
      kind: 'texture-2d',
    },
  ]);

export interface WaterMeshTransitionTarget {
  readonly instanceIndex: number;
  /** Generation-qualified WaterBody owner key in this renderer view. */
  readonly bodyGuid: string;
  readonly bodyGeneration: number;
  readonly zoneGeneration: number;
}

export interface WaterMeshInstanceDrawUpload {
  readonly drawKey: string;
  readonly bodyGuid: string;
  readonly bodyGeneration: number;
  readonly zoneGeneration: number;
  readonly viewIdentity: string;
  readonly transitionTargets: readonly WaterMeshTransitionTarget[];
  readonly bytes: Uint8Array;
  readonly coverageBytes: Uint8Array;
  readonly layout: WaterMeshLayoutReceipt;
}

export interface WaterMeshInstanceUpload {
  readonly bytes: Uint8Array;
  readonly dynamicOffsets: ReadonlyMap<string, number>;
  readonly transitionTargetsByDraw: ReadonlyMap<string, readonly WaterMeshTransitionTarget[]>;
  readonly bindingSize: number;
  readonly offsetAlignment: number;
  readonly layout: WaterMeshLayoutReceipt;
}

function isInvalidMeshDrawHeader(draw: WaterMeshInstanceDrawUpload): boolean {
  return (
    !draw.drawKey ||
    !draw.bodyGuid ||
    !draw.viewIdentity ||
    !Number.isInteger(draw.bodyGeneration) ||
    !Number.isInteger(draw.zoneGeneration) ||
    draw.bytes.byteLength === 0 ||
    draw.bytes.byteLength % WATER_MESH_INSTANCE_STRIDE_BYTES !== 0
  );
}

function validateWaterMeshInstanceDraw(draw: WaterMeshInstanceDrawUpload): void {
  if (
    isInvalidMeshDrawHeader(draw) ||
    !isWaterMeshLayoutReceiptValid(draw.layout, draw.bytes, draw.coverageBytes) ||
    !isWaterMeshContinuityPayloadValid(draw.bytes, draw.coverageBytes)
  ) {
    throw new RangeError(
      `WaterMesh draw ${draw.drawKey} has a stale or invalid instance layout receipt`,
    );
  }
}

export function buildWaterMeshInstanceUpload(
  draws: readonly WaterMeshInstanceDrawUpload[],
  alignment = 256,
): WaterMeshInstanceUpload {
  if (!Number.isInteger(alignment) || alignment < 4 || (alignment & (alignment - 1)) !== 0) {
    throw new RangeError('WaterMesh storage offsets require a power-of-two alignment');
  }
  const sorted = [...draws].sort((a, b) => a.drawKey.localeCompare(b.drawKey));
  const dynamicOffsets = new Map<string, number>();
  const transitionTargetsByDraw = new Map<string, readonly WaterMeshTransitionTarget[]>();
  const entries: { readonly draw: WaterMeshInstanceDrawUpload; readonly offset: number }[] = [];
  let cursor = alignment;
  let bindingSize: number = WATER_MESH_INSTANCE_STRIDE_BYTES;
  const expectedView = draws[0]?.viewIdentity;

  for (const draw of sorted) {
    validateWaterMeshInstanceDraw(draw);
    if (draw.viewIdentity !== expectedView) {
      throw new RangeError('WaterMesh tile records cannot mix renderer views');
    }
    if (dynamicOffsets.has(draw.drawKey)) {
      throw new RangeError(`Duplicate WaterMesh draw key ${draw.drawKey}`);
    }
    cursor = Math.ceil(cursor / alignment) * alignment;
    dynamicOffsets.set(draw.drawKey, cursor);
    transitionTargetsByDraw.set(draw.drawKey, Object.freeze([...draw.transitionTargets]));
    entries.push({ draw, offset: cursor });
    const span = draw.bytes.byteLength + draw.coverageBytes.byteLength;
    cursor += span;
    bindingSize = Math.max(bindingSize, span);
  }

  const bytes = new Uint8Array(Math.max(WATER_MESH_INSTANCE_STRIDE_BYTES, cursor + bindingSize));
  const totalCovBytes = sorted.reduce((sum, draw) => sum + draw.coverageBytes.byteLength, 0);
  const coverageBytes = new Uint8Array(totalCovBytes);
  let covCursor = 0;

  for (const { draw, offset } of entries) {
    bytes.set(draw.bytes, offset);
    bytes.set(draw.coverageBytes, offset + draw.bytes.byteLength);
    coverageBytes.set(draw.coverageBytes, covCursor);
    covCursor += draw.coverageBytes.byteLength;
  }

  return Object.freeze({
    bytes,
    dynamicOffsets,
    transitionTargetsByDraw,
    bindingSize,
    offsetAlignment: alignment,
    layout: createWaterMeshLayoutReceipt(bytes, coverageBytes),
  });
}

export interface WaterInfoDescriptorInput {
  readonly sliceIndex?: number | undefined;
  readonly widthPx: number;
  readonly heightPx: number;
  readonly waterYMinM: number;
  readonly waterYMaxM: number;
  readonly groundYMinM: number;
  readonly maxVelocityMPerSec?: number | undefined;
  readonly centerX: number;
  readonly centerZ: number;
  readonly extentX: number;
  readonly extentZ: number;
}

/** Packs the 48-byte `WaterInfoDescriptor` uniform block matching `water-waves.wgsl`. */
export function writeWaterInfoDescriptorBytes(
  out: Uint8Array,
  byteOffset: number,
  info: WaterInfoDescriptorInput | undefined,
): void {
  const view = new DataView(out.buffer, out.byteOffset + byteOffset, WATER_INFO_DESCRIPTOR_BYTES);
  if (info === undefined || !(info.extentX > 0 && info.extentZ > 0)) {
    for (let i = 0; i < WATER_INFO_DESCRIPTOR_BYTES; i += 4) view.setUint32(i, 0, true);
    return;
  }
  view.setUint32(0, (info.sliceIndex ?? 0) >>> 0, true);
  view.setUint32(4, Math.max(1, info.widthPx | 0) >>> 0, true);
  view.setUint32(8, Math.max(1, info.heightPx | 0) >>> 0, true);
  view.setUint32(12, 1, true);

  view.setFloat32(16, info.waterYMinM, true);
  view.setFloat32(20, info.waterYMaxM, true);
  view.setFloat32(24, info.groundYMinM, true);
  view.setFloat32(28, info.maxVelocityMPerSec ?? 10.24, true);

  view.setFloat32(32, info.centerX, true);
  view.setFloat32(36, info.centerZ, true);
  view.setFloat32(40, info.extentX, true);
  view.setFloat32(44, info.extentZ, true);
}

/** Packs the 16-byte `WaterMaterialDrawData` uniform block matching `water-waves.wgsl`. */
export function writeWaterMaterialDrawDataBytes(
  out: Uint8Array,
  byteOffset: number,
  bodyIndex: number,
  viewOrigin: readonly [number, number, number] = [0, 0, 0],
): void {
  const view = new DataView(
    out.buffer,
    out.byteOffset + byteOffset,
    WATER_MATERIAL_DRAW_DATA_BYTES,
  );
  view.setUint32(0, bodyIndex >>> 0, true);
  view.setFloat32(4, viewOrigin[0], true);
  view.setFloat32(8, viewOrigin[1], true);
  view.setFloat32(12, viewOrigin[2], true);
}

const BUF_USAGE_STORAGE_COPY_DST = 0x0080 | 0x0008;
const BUF_USAGE_UNIFORM_COPY_DST = 0x0040 | 0x0008;

interface ManagedGpuBuffer {
  id: BufferId | undefined;
  capacity: number;
}

function ensureAndWriteBuffer(
  assets: KernelAssetApi,
  slot: ManagedGpuBuffer,
  usage: number,
  label: string,
  bytes: Uint8Array,
  minSize: number,
): BufferId | undefined {
  const needed = Math.max(minSize, (bytes.byteLength + 15) & ~15);
  if (slot.id === undefined || slot.capacity < needed) {
    if (slot.id !== undefined) assets.destroyBuffer(slot.id);
    let cap = Math.max(minSize, slot.capacity || minSize);
    while (cap < needed) cap *= 2;
    const created = assets.createBuffer({ size: cap, usage, label });
    if (!created.ok) {
      slot.id = undefined;
      slot.capacity = 0;
      return undefined;
    }
    slot.id = created.value;
    slot.capacity = cap;
  }
  if (bytes.byteLength > 0) {
    if ((bytes.byteLength & 3) === 0) {
      assets.writeBuffer(slot.id, 0, bytes);
    } else {
      const padded = new Uint8Array((bytes.byteLength + 3) & ~3);
      padded.set(bytes);
      assets.writeBuffer(slot.id, 0, padded);
    }
  }
  return slot.id;
}

export interface WaterDrawSurfaceTextures {
  readonly waterInfoTexture?: { readonly textureId?: TextureId; readonly textureKey?: string };
  readonly waterInfoSampler?: { readonly samplerId?: SamplerId; readonly samplerKey?: string };
  readonly opaqueRawDepthTextureId?: TextureId | undefined;
  readonly foamTextureKey: string;
  readonly normalTextureKey: string;
  readonly fluidTexture?: { readonly textureId?: TextureId; readonly textureKey?: string };
  readonly oceanTexture?: { readonly textureId?: TextureId; readonly textureKey?: string };
  readonly oceanFoamTexture?: { readonly textureId?: TextureId; readonly textureKey?: string };
  readonly normalDetailTexture?: { readonly textureId?: TextureId; readonly textureKey?: string };
}

function makeTexBinding(
  binding: number,
  ref: { readonly textureId?: TextureId; readonly textureKey?: string } | undefined,
  fallbackKey: string,
): KernelStandardMaterialCustomBinding {
  if (ref?.textureId !== undefined) {
    return { binding, kind: 'texture', textureId: ref.textureId };
  }
  return { binding, kind: 'texture', textureKey: ref?.textureKey ?? fallbackKey };
}

/**
 * Persistent `KernelAssetApi` buffer pool owning the structured `WATER_MATERIAL_FRAME_BINDINGS`
 * (`0..8`, schema v3) resources across frames without per-frame GPU buffer reallocation.
 */
export class WaterKernelMaterialFramePool {
  private readonly bodyBuf: ManagedGpuBuffer = { id: undefined, capacity: 0 };
  private readonly waveBuf: ManagedGpuBuffer = { id: undefined, capacity: 0 };
  private readonly infoDescBuf: ManagedGpuBuffer = { id: undefined, capacity: 0 };
  private readonly drawDataBuf: ManagedGpuBuffer = { id: undefined, capacity: 0 };
  private readonly meshInstBuf: ManagedGpuBuffer = { id: undefined, capacity: 0 };
  private readonly bakedDescBuf: ManagedGpuBuffer = { id: undefined, capacity: 0 };
  private readonly bakedSamplesBuf: ManagedGpuBuffer = { id: undefined, capacity: 0 };

  private drawStaging = new Uint8Array(WATER_MATERIAL_DRAW_DATA_STRIDE_BYTES * 8);
  private infoStaging = new Uint8Array(WATER_MATERIAL_DRAW_DATA_STRIDE_BYTES * 8);
  private readonly emptyMeshBytes = (() => {
    const emptyDrawBytes = new Uint8Array(WATER_MESH_INSTANCE_STRIDE_BYTES);
    const emptyCovBytes = new Uint8Array(0);
    return buildWaterMeshInstanceUpload([
      {
        drawKey: WATER_BODY_ONLY_BINDING_SLOT,
        bodyGuid: WATER_BODY_ONLY_BINDING_SLOT,
        bodyGeneration: 0,
        zoneGeneration: 0,
        viewIdentity: 'primary',
        transitionTargets: [],
        bytes: emptyDrawBytes,
        coverageBytes: emptyCovBytes,
        layout: createWaterMeshLayoutReceipt(emptyDrawBytes, emptyCovBytes),
      },
    ]).bytes;
  })();
  private meshInstUploaded = false;
  private lastPlan: WaterWaveUploadPlan | undefined;

  get currentPlan(): WaterWaveUploadPlan | undefined {
    return this.lastPlan;
  }

  uploadFrame(
    assets: KernelAssetApi,
    bodies: readonly WaterWaveUploadBody[],
    perBodyInfo: readonly (WaterInfoDescriptorInput | undefined)[],
    viewOrigin: readonly [number, number, number] = [0, 0, 0],
    meshDraws?: readonly WaterMeshInstanceDrawUpload[],
  ): WaterWaveUploadPlan | undefined {
    if (bodies.length === 0) return undefined;
    const planRes = buildWaterWaveUploadPlan(bodies);
    if (!planRes.ok) return undefined;
    const plan = planRes.value;
    this.lastPlan = plan;

    ensureAndWriteBuffer(
      assets,
      this.bodyBuf,
      BUF_USAGE_STORAGE_COPY_DST,
      'water.frame.body-data',
      plan.bodyBuffer,
      WATER_BODY_DATA_STRIDE_BYTES,
    );
    const waveBytes = plan.waveBuffer.byteLength > 0 ? plan.waveBuffer : new Uint8Array(48);
    ensureAndWriteBuffer(
      assets,
      this.waveBuf,
      BUF_USAGE_STORAGE_COPY_DST,
      'water.frame.gerstner-waves',
      waveBytes,
      48,
    );
    ensureAndWriteBuffer(
      assets,
      this.bakedDescBuf,
      BUF_USAGE_STORAGE_COPY_DST,
      'water.frame.baked-descriptors',
      plan.bakedDescriptorBuffer,
      WATER_BAKED_DESCRIPTOR_STRIDE_BYTES,
    );
    const sampleBytes =
      plan.bakedSamplesBuffer.byteLength > 0 ? plan.bakedSamplesBuffer : new Uint8Array(16);
    ensureAndWriteBuffer(
      assets,
      this.bakedSamplesBuf,
      BUF_USAGE_STORAGE_COPY_DST,
      'water.frame.baked-samples',
      sampleBytes,
      16,
    );

    const drawCount = Math.max(1, bodies.length);
    const requiredStrideBytes = drawCount * WATER_MATERIAL_DRAW_DATA_STRIDE_BYTES;
    if (this.drawStaging.byteLength < requiredStrideBytes) {
      this.drawStaging = new Uint8Array(requiredStrideBytes);
      this.infoStaging = new Uint8Array(requiredStrideBytes);
    }
    this.drawStaging.fill(0, 0, requiredStrideBytes);
    this.infoStaging.fill(0, 0, requiredStrideBytes);

    for (let i = 0; i < bodies.length; i++) {
      const body = bodies[i] as WaterWaveUploadBody;
      const ownerKey = waterBodyOwnerKey(
        body.worldIdentity,
        body.bodyGuid,
        body.bodyGeneration,
        body.zoneGeneration,
      );
      const bodyIndex = plan.bodyIndices.get(ownerKey) ?? i;
      const sliceOffset = i * WATER_MATERIAL_DRAW_DATA_STRIDE_BYTES;
      writeWaterMaterialDrawDataBytes(this.drawStaging, sliceOffset, bodyIndex, viewOrigin);
      writeWaterInfoDescriptorBytes(this.infoStaging, sliceOffset, perBodyInfo[i]);
    }

    ensureAndWriteBuffer(
      assets,
      this.drawDataBuf,
      BUF_USAGE_UNIFORM_COPY_DST,
      'water.frame.draw-data',
      this.drawStaging.subarray(0, requiredStrideBytes),
      WATER_MATERIAL_DRAW_DATA_STRIDE_BYTES,
    );
    ensureAndWriteBuffer(
      assets,
      this.infoDescBuf,
      BUF_USAGE_UNIFORM_COPY_DST,
      'water.frame.info-descriptor',
      this.infoStaging.subarray(0, requiredStrideBytes),
      WATER_MATERIAL_DRAW_DATA_STRIDE_BYTES,
    );

    if (meshDraws !== undefined && meshDraws.length > 0) {
      const packed = buildWaterMeshInstanceUpload(meshDraws);
      ensureAndWriteBuffer(
        assets,
        this.meshInstBuf,
        BUF_USAGE_STORAGE_COPY_DST,
        'water.frame.mesh-instances',
        packed.bytes,
        WATER_MESH_INSTANCE_STRIDE_BYTES,
      );
      this.meshInstUploaded = true;
    } else if (!this.meshInstUploaded || this.meshInstBuf.id === undefined) {
      ensureAndWriteBuffer(
        assets,
        this.meshInstBuf,
        BUF_USAGE_STORAGE_COPY_DST,
        'water.frame.mesh-instances',
        this.emptyMeshBytes,
        WATER_MESH_INSTANCE_STRIDE_BYTES,
      );
      this.meshInstUploaded = true;
    }

    return plan;
  }

  buildMaterialBindings(
    drawOrdinal: number,
    textures: WaterDrawSurfaceTextures,
    defaultNormalKey: string,
    defaultBathyKey: string,
    compactFallback = false,
  ): readonly KernelStandardMaterialCustomBinding[] {
    const sliceOffset = drawOrdinal * WATER_MATERIAL_DRAW_DATA_STRIDE_BYTES;
    const bindings: KernelStandardMaterialCustomBinding[] = [];

    if (!compactFallback) {
      if (this.bodyBuf.id !== undefined) {
        bindings.push({
          binding: WATER_MATERIAL_GROUP1_SLOTS.bodyData,
          kind: 'buffer',
          bufferId: this.bodyBuf.id,
        });
      }
      if (this.waveBuf.id !== undefined) {
        bindings.push({
          binding: WATER_MATERIAL_GROUP1_SLOTS.waves,
          kind: 'buffer',
          bufferId: this.waveBuf.id,
        });
      }
    }

    bindings.push(
      makeTexBinding(
        WATER_MATERIAL_GROUP1_SLOTS.waterInfo,
        textures.waterInfoTexture,
        defaultBathyKey,
      ),
    );
    if (textures.waterInfoSampler?.samplerId !== undefined) {
      bindings.push({
        binding: WATER_MATERIAL_GROUP1_SLOTS.waterInfoSampler,
        kind: 'sampler',
        samplerId: textures.waterInfoSampler.samplerId,
      });
    } else if (textures.waterInfoSampler?.samplerKey !== undefined) {
      bindings.push({
        binding: WATER_MATERIAL_GROUP1_SLOTS.waterInfoSampler,
        kind: 'sampler',
        samplerKey: textures.waterInfoSampler.samplerKey,
      });
    }
    if (this.infoDescBuf.id !== undefined) {
      bindings.push({
        binding: WATER_MATERIAL_GROUP1_SLOTS.waterInfoDescriptor,
        kind: 'buffer',
        bufferId: this.infoDescBuf.id,
        offset: sliceOffset,
        size: WATER_INFO_DESCRIPTOR_BYTES,
      });
    }
    if (this.drawDataBuf.id !== undefined) {
      bindings.push({
        binding: WATER_MATERIAL_GROUP1_SLOTS.drawData,
        kind: 'buffer',
        bufferId: this.drawDataBuf.id,
        offset: sliceOffset,
        size: WATER_MATERIAL_DRAW_DATA_BYTES,
      });
    }

    if (!compactFallback) {
      if (this.meshInstBuf.id !== undefined) {
        bindings.push({
          binding: WATER_MATERIAL_GROUP1_SLOTS.waterMeshInstances,
          kind: 'buffer',
          bufferId: this.meshInstBuf.id,
        });
      }
      if (this.bakedDescBuf.id !== undefined) {
        bindings.push({
          binding: WATER_MATERIAL_GROUP1_SLOTS.bakedDescriptors,
          kind: 'buffer',
          bufferId: this.bakedDescBuf.id,
        });
      }
      if (this.bakedSamplesBuf.id !== undefined) {
        bindings.push({
          binding: WATER_MATERIAL_GROUP1_SLOTS.bakedSamples,
          kind: 'buffer',
          bufferId: this.bakedSamplesBuf.id,
        });
      }
    }

    if (textures.opaqueRawDepthTextureId !== undefined) {
      bindings.push({
        binding: WATER_MATERIAL_GROUP1_SLOTS.opaqueRawDepth,
        kind: 'texture',
        textureId: textures.opaqueRawDepthTextureId,
      });
    }
    bindings.push(
      {
        binding: WATER_MATERIAL_GROUP1_SLOTS.foamTexture,
        kind: 'texture',
        textureKey: textures.foamTextureKey,
      },
      {
        binding: WATER_MATERIAL_GROUP1_SLOTS.normalTexture,
        kind: 'texture',
        textureKey: textures.normalTextureKey,
      },
      makeTexBinding(
        WATER_MATERIAL_GROUP1_SLOTS.fluidTexture,
        textures.fluidTexture,
        defaultNormalKey,
      ),
      makeTexBinding(
        WATER_MATERIAL_GROUP1_SLOTS.oceanTexture,
        textures.oceanTexture,
        defaultNormalKey,
      ),
      makeTexBinding(
        WATER_MATERIAL_GROUP1_SLOTS.oceanFoamTexture,
        textures.oceanFoamTexture,
        defaultNormalKey,
      ),
      makeTexBinding(
        WATER_MATERIAL_GROUP1_SLOTS.normalDetailTexture,
        textures.normalDetailTexture,
        defaultNormalKey,
      ),
    );
    return bindings;
  }

  dispose(assets: KernelAssetApi | undefined): void {
    const slots = [
      this.bodyBuf,
      this.waveBuf,
      this.infoDescBuf,
      this.drawDataBuf,
      this.meshInstBuf,
      this.bakedDescBuf,
      this.bakedSamplesBuf,
    ];
    for (const s of slots) {
      if (s.id !== undefined && assets !== undefined) {
        assets.destroyBuffer(s.id);
      }
      s.id = undefined;
      s.capacity = 0;
    }
    this.meshInstUploaded = false;
    this.lastPlan = undefined;
  }
}
