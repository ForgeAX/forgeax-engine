// Structured Single-Layer Water frame binding layout (schema v3, slots 0..8), dirty-gated GPU buffer
// pool aligned with UE 5.8 GerstnerWaterWaveSubsystem::bRebuildGPUData, and zero-scrape 4-BGL shader builders.

import {
  type BufferId,
  buildKernel4BglCustomSurfaceWgsl,
  type KernelAssetApi,
  type KernelCustomMaterialLayoutEntry,
  type KernelStandardMaterialCustomBinding,
  type SamplerId,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import {
  RENDER_WGSL_ASSETS,
  SINGLE_LAYER_WATER_GBUFFER_KERNEL_WGSL,
  SINGLE_LAYER_WATER_OPTICS_KERNEL_WGSL,
  SINGLE_LAYER_WATER_WAVES_KERNEL_WGSL,
  SINGLE_LAYER_WATER_WGSL,
  stripShaderDirectives,
} from '@forgeax/engine-shader';
import {
  buildWaterWaveUploadPlan,
  WATER_BAKED_DESCRIPTOR_STRIDE_BYTES,
  WATER_BODY_DATA_STRIDE_BYTES,
  type WaterWaveUploadBody,
  type WaterWaveUploadPlan,
  waterBodyOwnerKey,
} from '../index.js';
import {
  createWaterMeshLayoutReceipt,
  isWaterMeshLayoutReceiptValid,
  WATER_MESH_INSTANCE_LAYOUT,
  type WaterMeshLayoutReceipt,
} from '../water-mesh.js';
import { WATER_INFO_MAX_VELOCITY_M_PER_SEC } from './water-info-kernel-feature.js';

export const WATER_SLW_SHADER_AUTHORITY = 'forgeax::single-layer-water' as const;
export const WATER_SINGLE_LAYER_AUTHORITATIVE_WGSL = SINGLE_LAYER_WATER_WGSL;
export const WATER_SLW_MAX_EXCLUSION_OBBS = 4;
export const WATER_SLW_EXTRA_VEC4_COUNT = 25 + WATER_SLW_MAX_EXCLUSION_OBBS * 3;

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

export const WATER_MATERIAL_GROUP1_OFFSET = 1;

export const WATER_MATERIAL_GROUP1_SLOTS = Object.freeze({
  bodyData: 1,
  waves: 2,
  waterInfo: 3,
  waterInfoSampler: 4,
  waterInfoDescriptor: 5,
  drawData: 6,
  waterMeshInstances: 7,
  bakedDescriptors: 8,
  bakedSamples: 9,
  opaqueRawDepth: 10,
  foamTexture: 11,
  normalTexture: 12,
  fluidTexture: 13,
  oceanTexture: 14,
  oceanFoamTexture: 15,
});

export const WATER_INFO_DESCRIPTOR_BYTES = 48;
export const WATER_MATERIAL_DRAW_DATA_STRIDE_BYTES = 256;
export const WATER_MATERIAL_DRAW_DATA_BYTES = 16;
export const WATER_MESH_INSTANCE_STRIDE_BYTES = WATER_MESH_INSTANCE_LAYOUT.strideBytes;
export const WATER_MESH_INSTANCE_SCHEMA_VERSION = WATER_MESH_INSTANCE_LAYOUT.schemaVersion;
export const WATER_MATERIAL_FRAME_LAYOUT_SCHEMA_VERSION = 3;
export const WATER_BODY_ONLY_BINDING_KEY = 'water-body-frame';

// Only `bodyData` and `waves` enter the fragment stage as storage buffers (<= 4 WebGPU stage limit);
// `drawData` and `waterMeshInstances` / `bakedDescriptors` / `bakedSamples` stay strictly vertex-only.
const FRAME_LAYOUT_SPECS: readonly (readonly [
  number,
  KernelCustomMaterialLayoutEntry['visibility'],
  KernelCustomMaterialLayoutEntry['kind'],
])[] = [
  [WATER_MATERIAL_GROUP1_SLOTS.bodyData, 'vertex-fragment', 'read-only-storage-buffer'],
  [WATER_MATERIAL_GROUP1_SLOTS.waves, 'vertex-fragment', 'read-only-storage-buffer'],
  [WATER_MATERIAL_GROUP1_SLOTS.waterInfo, 'vertex-fragment', 'texture-2d'],
  [WATER_MATERIAL_GROUP1_SLOTS.waterInfoSampler, 'fragment', 'sampler-filtering'],
  [WATER_MATERIAL_GROUP1_SLOTS.waterInfoDescriptor, 'vertex-fragment', 'uniform-buffer'],
  [WATER_MATERIAL_GROUP1_SLOTS.drawData, 'vertex', 'uniform-buffer'],
  [WATER_MATERIAL_GROUP1_SLOTS.waterMeshInstances, 'vertex', 'read-only-storage-buffer'],
  [WATER_MATERIAL_GROUP1_SLOTS.bakedDescriptors, 'vertex', 'read-only-storage-buffer'],
  [WATER_MATERIAL_GROUP1_SLOTS.bakedSamples, 'vertex', 'read-only-storage-buffer'],
  [WATER_MATERIAL_GROUP1_SLOTS.opaqueRawDepth, 'fragment', 'texture-depth-2d'],
  [WATER_MATERIAL_GROUP1_SLOTS.foamTexture, 'fragment', 'texture-2d'],
  [WATER_MATERIAL_GROUP1_SLOTS.normalTexture, 'fragment', 'texture-2d'],
  [WATER_MATERIAL_GROUP1_SLOTS.fluidTexture, 'vertex-fragment', 'texture-2d'],
  [WATER_MATERIAL_GROUP1_SLOTS.oceanTexture, 'vertex-fragment', 'texture-2d'],
  [WATER_MATERIAL_GROUP1_SLOTS.oceanFoamTexture, 'fragment', 'texture-2d'],
];

export const WATER_MATERIAL_FRAME_LAYOUT: readonly KernelCustomMaterialLayoutEntry[] =
  Object.freeze(
    FRAME_LAYOUT_SPECS.map(([binding, visibility, kind]) => ({ binding, visibility, kind })),
  );

export const WATER_MATERIAL_COMPACT_FALLBACK_LAYOUT: readonly KernelCustomMaterialLayoutEntry[] =
  Object.freeze(
    WATER_MATERIAL_FRAME_LAYOUT.filter((entry) => entry.kind !== 'read-only-storage-buffer'),
  );

export interface WaterMeshTransitionTarget {
  readonly instanceIndex: number;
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

function validateMeshDrawUpload(
  draw: WaterMeshInstanceDrawUpload,
  expectedView: string | undefined,
  seenDrawKeys: ReadonlyMap<string, number>,
): void {
  const hasValidReceipt =
    Boolean(draw.drawKey && draw.bodyGuid && draw.viewIdentity) &&
    Number.isInteger(draw.bodyGeneration) &&
    Number.isInteger(draw.zoneGeneration) &&
    draw.bytes.byteLength > 0 &&
    isWaterMeshLayoutReceiptValid(draw.layout, draw.bytes, draw.coverageBytes);
  if (!hasValidReceipt) {
    throw new RangeError(
      `WaterMesh draw ${draw.drawKey} has a stale or invalid instance layout receipt`,
    );
  }
  if (draw.viewIdentity !== expectedView) {
    throw new RangeError('WaterMesh tile records cannot mix renderer views');
  }
  if (seenDrawKeys.has(draw.drawKey)) {
    throw new RangeError(`Duplicate WaterMesh draw key ${draw.drawKey}`);
  }
}

export function buildWaterMeshInstanceUpload(
  draws: readonly WaterMeshInstanceDrawUpload[],
  alignment = 256,
): WaterMeshInstanceUpload {
  if (!Number.isInteger(alignment) || alignment < 4 || (alignment & (alignment - 1)) !== 0) {
    throw new RangeError('WaterMesh storage offsets require a power-of-two alignment');
  }
  const sortedDraws = [...draws].sort((left, right) => left.drawKey.localeCompare(right.drawKey));
  const dynamicOffsets = new Map<string, number>();
  const transitionTargetsByDraw = new Map<string, readonly WaterMeshTransitionTarget[]>();
  const placedEntries: { draw: WaterMeshInstanceDrawUpload; offset: number }[] = [];
  let cursor = alignment;
  let bindingSize: number = WATER_MESH_INSTANCE_STRIDE_BYTES;
  const expectedView = draws[0]?.viewIdentity;
  let totalCoverageBytes = 0;

  for (const draw of sortedDraws) {
    validateMeshDrawUpload(draw, expectedView, dynamicOffsets);
    cursor = Math.ceil(cursor / alignment) * alignment;
    dynamicOffsets.set(draw.drawKey, cursor);
    transitionTargetsByDraw.set(draw.drawKey, Object.freeze([...draw.transitionTargets]));
    placedEntries.push({ draw, offset: cursor });
    const drawSpanBytes = draw.bytes.byteLength + draw.coverageBytes.byteLength;
    cursor += drawSpanBytes;
    totalCoverageBytes += draw.coverageBytes.byteLength;
    bindingSize = Math.max(bindingSize, drawSpanBytes);
  }

  const bytes = new Uint8Array(Math.max(WATER_MESH_INSTANCE_STRIDE_BYTES, cursor + bindingSize));
  const coverageBytes = new Uint8Array(totalCoverageBytes);
  let coverageOffset = 0;
  for (const { draw, offset } of placedEntries) {
    bytes.set(draw.bytes, offset);
    bytes.set(draw.coverageBytes, offset + draw.bytes.byteLength);
    coverageBytes.set(draw.coverageBytes, coverageOffset);
    coverageOffset += draw.coverageBytes.byteLength;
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

export function writeWaterInfoDescriptorBytes(
  out: Uint8Array,
  byteOffset: number,
  info: WaterInfoDescriptorInput | undefined,
): void {
  if (!info || !(info.extentX > 0 && info.extentZ > 0)) {
    out.fill(0, byteOffset, byteOffset + WATER_INFO_DESCRIPTOR_BYTES);
    return;
  }
  const view = new DataView(out.buffer, out.byteOffset + byteOffset, WATER_INFO_DESCRIPTOR_BYTES);
  view.setUint32(0, (info.sliceIndex ?? 0) >>> 0, true);
  view.setUint32(4, Math.max(1, info.widthPx | 0) >>> 0, true);
  view.setUint32(8, Math.max(1, info.heightPx | 0) >>> 0, true);
  view.setUint32(12, 1, true);
  view.setFloat32(16, info.waterYMinM, true);
  view.setFloat32(20, info.waterYMaxM, true);
  view.setFloat32(24, info.groundYMinM, true);
  view.setFloat32(28, info.maxVelocityMPerSec ?? WATER_INFO_MAX_VELOCITY_M_PER_SEC, true);
  view.setFloat32(32, info.centerX, true);
  view.setFloat32(36, info.centerZ, true);
  view.setFloat32(40, info.extentX, true);
  view.setFloat32(44, info.extentZ, true);
}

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

export interface WaterDrawSurfaceTextures {
  readonly waterInfoTexture?: { readonly textureId?: TextureId; readonly textureKey?: string };
  readonly waterInfoSampler?: { readonly samplerId?: SamplerId; readonly samplerKey?: string };
  readonly opaqueRawDepthTextureId?: TextureId | undefined;
  readonly foamTextureKey: string;
  readonly normalTextureKey: string;
  readonly fluidTexture?: { readonly textureId?: TextureId; readonly textureKey?: string };
  readonly oceanTexture?: { readonly textureId?: TextureId; readonly textureKey?: string };
  readonly oceanFoamTexture?: { readonly textureId?: TextureId; readonly textureKey?: string };
}

const GPU_BUFFER_USAGE_STORAGE_DST = 0x0088;
const GPU_BUFFER_USAGE_UNIFORM_DST = 0x0048;

interface ManagedGpuBuffer {
  id: BufferId | undefined;
  capacity: number;
}

function ensureAndWriteBuffer(
  assets: KernelAssetApi,
  bufferSlot: ManagedGpuBuffer,
  usage: number,
  label: string,
  bytes: Uint8Array,
  minimumSize: number,
): BufferId | undefined {
  const neededBytes = Math.max(minimumSize, (bytes.byteLength + 15) & ~15);
  if (bufferSlot.id === undefined || bufferSlot.capacity < neededBytes) {
    if (bufferSlot.id !== undefined) assets.destroyBuffer(bufferSlot.id);
    let nextCapacity = Math.max(minimumSize, bufferSlot.capacity || minimumSize);
    while (nextCapacity < neededBytes) nextCapacity *= 2;
    const created = assets.createBuffer({ size: nextCapacity, usage, label });
    bufferSlot.id = created.ok ? created.value : undefined;
    bufferSlot.capacity = created.ok ? nextCapacity : 0;
    if (!created.ok) return undefined;
  }
  const id = bufferSlot.id;
  if (id === undefined) return undefined;
  if (bytes.byteLength > 0) {
    let aligned = bytes;
    if ((bytes.byteLength & 3) !== 0) {
      aligned = new Uint8Array((bytes.byteLength + 3) & ~3);
      aligned.set(bytes);
    }
    assets.writeBuffer(id, 0, aligned);
  }
  return id;
}

function computeFnv1aPairDigest(first: Uint8Array, second: Uint8Array): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < first.byteLength; i++) {
    hash = Math.imul(hash ^ (first[i] as number), 0x01000193);
  }
  for (let i = 0; i < second.byteLength; i++) {
    hash = Math.imul(hash ^ (second[i] as number), 0x01000193);
  }
  return `${first.byteLength}:${second.byteLength}:${hash >>> 0}`;
}

function computeWaveUploadSignature(
  bodies: readonly WaterWaveUploadBody[],
  waveByteLength: number,
): string {
  const parts: string[] = [String(waveByteLength)];
  for (const body of bodies) {
    parts.push(
      `${body.worldIdentity}|${body.bodyGuid}|${body.supportsWaves ? 1 : 0}|${body.waveSetGuid ?? ''}|${body.waveSet.inputDigest}`,
    );
  }
  parts.sort();
  return parts.join(';');
}

const bakedGridObjectIds = new WeakMap<object, number>();
let nextBakedGridObjectId = 1;

function getBakedGridIdentityToken(bakedGrid: object): number {
  let id = bakedGridObjectIds.get(bakedGrid);
  if (id === undefined) {
    id = nextBakedGridObjectId++;
    bakedGridObjectIds.set(bakedGrid, id);
  }
  return id;
}

function describeHeightSourceStaticIdentity(body: WaterWaveUploadBody): string {
  const hs = body.heightSource;
  if (hs.kind === 'fixed') return 'fixed';
  if (hs.kind === 'water-info') return `water-info:${hs.zoneIndex}:${hs.slice}`;
  const grid = body.bakedGrid;
  if (!grid) return `baked:${hs.zoneIndex}:${hs.slice}:none`;
  const gridToken = getBakedGridIdentityToken(grid);
  const sampleToken = getBakedGridIdentityToken(grid.samples as unknown as object);
  return `baked:${hs.zoneIndex}:${hs.slice}:${gridToken}:${sampleToken}:${grid.samples.length}`;
}

function computeStaticWavePlanSignature(
  bodies: readonly WaterWaveUploadBody[],
): string | undefined {
  const parts: string[] = [];
  for (const body of bodies) {
    const hs = body.heightSource;
    const finite =
      Number.isFinite(body.timeSeconds) &&
      Number.isFinite(body.previousTimeSeconds) &&
      Number.isFinite(body.baseHeightM) &&
      Number.isFinite(body.tileOriginWorldXZ[0]) &&
      Number.isFinite(body.tileOriginWorldXZ[1]) &&
      body.tileLengthM > 0 &&
      Number.isFinite(body.tileLengthM) &&
      Number.isFinite(hs.fixedHeightM) &&
      Number.isFinite(hs.fixedDepthM) &&
      Number.isFinite(hs.fixedVelocityXZ[0]) &&
      Number.isFinite(hs.fixedVelocityXZ[1]);
    if (!finite) return undefined;

    const ownerKey = waterBodyOwnerKey(
      body.worldIdentity,
      body.bodyGuid,
      body.bodyGeneration,
      body.zoneGeneration,
    );
    parts.push(
      [
        ownerKey,
        body.supportsWaves ? 1 : 0,
        body.usesFlatSurfaceHeight ? 1 : 0,
        body.meshEdgeOverlayEnabled ? 1 : 0,
        body.tileLengthM,
        body.waveSetGuid ?? '',
        body.waveSet.inputDigest,
        body.waveSet.waves.length,
        body.waveSet.depthMaskM,
        body.waveSet.maxWaveHeightM,
        describeHeightSourceStaticIdentity(body),
        body.dynamicBoundsCenterExtentXZ ? body.dynamicBoundsCenterExtentXZ.join(',') : '',
      ].join('|'),
    );
  }
  return parts.join(';');
}

function patchDynamicBodyRowsInPlace(
  bodyStaging: Uint8Array,
  plan: WaterWaveUploadPlan,
  bodies: readonly WaterWaveUploadBody[],
): boolean {
  const view = new DataView(bodyStaging.buffer, bodyStaging.byteOffset, bodyStaging.byteLength);
  for (const body of bodies) {
    const ownerKey = waterBodyOwnerKey(
      body.worldIdentity,
      body.bodyGuid,
      body.bodyGeneration,
      body.zoneGeneration,
    );
    const rowIndex = plan.bodyIndices.get(ownerKey);
    if (rowIndex === undefined) return false;
    const highX = Math.floor(body.tileOriginWorldXZ[0] / body.tileLengthM + 0.5) * body.tileLengthM;
    const highZ = Math.floor(body.tileOriginWorldXZ[1] / body.tileLengthM + 0.5) * body.tileLengthM;
    const byteBase = rowIndex * WATER_BODY_DATA_STRIDE_BYTES;
    const hs = body.heightSource;
    view.setFloat32(byteBase + 16, body.timeSeconds, true);
    view.setFloat32(byteBase + 20, body.previousTimeSeconds, true);
    view.setFloat32(byteBase + 32, highX, true);
    view.setFloat32(byteBase + 36, highZ, true);
    view.setFloat32(byteBase + 48, body.tileOriginWorldXZ[0] - highX, true);
    view.setFloat32(byteBase + 52, body.tileOriginWorldXZ[1] - highZ, true);
    view.setFloat32(byteBase + 72, body.baseHeightM, true);
    view.setFloat32(byteBase + 80, hs.fixedHeightM, true);
    view.setFloat32(byteBase + 84, hs.fixedDepthM, true);
    view.setFloat32(byteBase + 88, hs.fixedVelocityXZ[0], true);
    view.setFloat32(byteBase + 92, hs.fixedVelocityXZ[1], true);
  }
  return true;
}

function resolveTextureBinding(
  binding: number,
  reference: { readonly textureId?: TextureId; readonly textureKey?: string } | undefined,
  fallbackKey: string,
): KernelStandardMaterialCustomBinding {
  return reference?.textureId !== undefined
    ? { binding, kind: 'texture', textureId: reference.textureId }
    : { binding, kind: 'texture', textureKey: reference?.textureKey ?? fallbackKey };
}

function createEmptyMeshInstanceBytes(): Uint8Array {
  const emptyRecord = new Uint8Array(WATER_MESH_INSTANCE_STRIDE_BYTES);
  const emptyCoverage = new Uint8Array(0);
  return buildWaterMeshInstanceUpload([
    {
      drawKey: WATER_BODY_ONLY_BINDING_KEY,
      bodyGuid: WATER_BODY_ONLY_BINDING_KEY,
      bodyGeneration: 0,
      zoneGeneration: 0,
      viewIdentity: 'primary',
      transitionTargets: [],
      bytes: emptyRecord,
      coverageBytes: emptyCoverage,
      layout: createWaterMeshLayoutReceipt(emptyRecord, emptyCoverage),
    },
  ]).bytes;
}

export class WaterKernelMaterialFramePool {
  private readonly bodyBuffer: ManagedGpuBuffer = { id: undefined, capacity: 0 };
  private readonly waveBuffer: ManagedGpuBuffer = { id: undefined, capacity: 0 };
  private readonly infoDescriptorBuffer: ManagedGpuBuffer = { id: undefined, capacity: 0 };
  private readonly drawDataBuffer: ManagedGpuBuffer = { id: undefined, capacity: 0 };
  private readonly meshInstanceBuffer: ManagedGpuBuffer = { id: undefined, capacity: 0 };
  private readonly bakedDescriptorBuffer: ManagedGpuBuffer = { id: undefined, capacity: 0 };
  private readonly bakedSamplesBuffer: ManagedGpuBuffer = { id: undefined, capacity: 0 };
  private bodyStaging = new Uint8Array(WATER_BODY_DATA_STRIDE_BYTES * 8);
  private drawStaging = new Uint8Array(WATER_MATERIAL_DRAW_DATA_STRIDE_BYTES * 8);
  private infoStaging = new Uint8Array(WATER_MATERIAL_DRAW_DATA_STRIDE_BYTES * 8);
  private readonly emptyMeshBytes = createEmptyMeshInstanceBytes();
  private meshInstancesUploaded = false;
  private lastStaticPlanSignature: string | undefined;
  private lastWaveSignature: string | undefined;
  private lastBakedSignature: string | undefined;
  private lastPlan: WaterWaveUploadPlan | undefined;

  get currentPlan(): WaterWaveUploadPlan | undefined {
    return this.lastPlan;
  }

  private uploadStaticWaveAndBakedBuffers(
    assets: KernelAssetApi,
    bodies: readonly WaterWaveUploadBody[],
    plan: WaterWaveUploadPlan,
  ): void {
    const waveSignature = computeWaveUploadSignature(bodies, plan.waveBuffer.byteLength);
    if (this.waveBuffer.id === undefined || waveSignature !== this.lastWaveSignature) {
      const waveBytes = plan.waveBuffer.byteLength > 0 ? plan.waveBuffer : new Uint8Array(48);
      if (
        ensureAndWriteBuffer(
          assets,
          this.waveBuffer,
          GPU_BUFFER_USAGE_STORAGE_DST,
          'water.frame.gerstner-waves',
          waveBytes,
          48,
        ) !== undefined
      ) {
        this.lastWaveSignature = waveSignature;
      }
    }

    const bakedSignature = computeFnv1aPairDigest(
      plan.bakedDescriptorBuffer,
      plan.bakedSamplesBuffer,
    );
    if (
      this.bakedDescriptorBuffer.id === undefined ||
      this.bakedSamplesBuffer.id === undefined ||
      bakedSignature !== this.lastBakedSignature
    ) {
      const descriptorId = ensureAndWriteBuffer(
        assets,
        this.bakedDescriptorBuffer,
        GPU_BUFFER_USAGE_STORAGE_DST,
        'water.frame.baked-descriptors',
        plan.bakedDescriptorBuffer,
        WATER_BAKED_DESCRIPTOR_STRIDE_BYTES,
      );
      const sampleBytes =
        plan.bakedSamplesBuffer.byteLength > 0 ? plan.bakedSamplesBuffer : new Uint8Array(16);
      const samplesId = ensureAndWriteBuffer(
        assets,
        this.bakedSamplesBuffer,
        GPU_BUFFER_USAGE_STORAGE_DST,
        'water.frame.baked-samples',
        sampleBytes,
        16,
      );
      if (descriptorId !== undefined && samplesId !== undefined) {
        this.lastBakedSignature = bakedSignature;
      }
    }
  }

  private resolveAndStagePlan(
    assets: KernelAssetApi,
    bodies: readonly WaterWaveUploadBody[],
  ): { plan: WaterWaveUploadPlan; bodyBytesLength: number } | undefined {
    const staticSignature = computeStaticWavePlanSignature(bodies);
    if (
      staticSignature !== undefined &&
      staticSignature === this.lastStaticPlanSignature &&
      this.lastPlan !== undefined &&
      this.waveBuffer.id !== undefined &&
      this.bakedDescriptorBuffer.id !== undefined &&
      this.bakedSamplesBuffer.id !== undefined &&
      patchDynamicBodyRowsInPlace(this.bodyStaging, this.lastPlan, bodies)
    ) {
      return { plan: this.lastPlan, bodyBytesLength: this.lastPlan.bodyBuffer.byteLength };
    }

    const planResult = buildWaterWaveUploadPlan(bodies);
    if (!planResult.ok) return undefined;
    const plan = planResult.value;
    this.lastPlan = plan;
    this.lastStaticPlanSignature = staticSignature;
    if (this.bodyStaging.byteLength < plan.bodyBuffer.byteLength) {
      this.bodyStaging = new Uint8Array(plan.bodyBuffer.byteLength);
    }
    this.bodyStaging.set(plan.bodyBuffer, 0);
    this.uploadStaticWaveAndBakedBuffers(assets, bodies, plan);
    return { plan, bodyBytesLength: plan.bodyBuffer.byteLength };
  }

  uploadFrame(
    assets: KernelAssetApi,
    bodies: readonly WaterWaveUploadBody[],
    perBodyInfo: readonly (WaterInfoDescriptorInput | undefined)[],
    viewOrigin: readonly [number, number, number] = [0, 0, 0],
    meshDraws?: readonly WaterMeshInstanceDrawUpload[],
  ): WaterWaveUploadPlan | undefined {
    if (bodies.length === 0) return undefined;
    const resolved = this.resolveAndStagePlan(assets, bodies);
    if (!resolved) return undefined;
    const { plan, bodyBytesLength } = resolved;

    ensureAndWriteBuffer(
      assets,
      this.bodyBuffer,
      GPU_BUFFER_USAGE_STORAGE_DST,
      'water.frame.body-data',
      this.bodyStaging.subarray(0, bodyBytesLength),
      WATER_BODY_DATA_STRIDE_BYTES,
    );

    const strideTotal = Math.max(1, bodies.length) * WATER_MATERIAL_DRAW_DATA_STRIDE_BYTES;
    if (this.drawStaging.byteLength < strideTotal) {
      this.drawStaging = new Uint8Array(strideTotal);
      this.infoStaging = new Uint8Array(strideTotal);
    }
    this.drawStaging.fill(0, 0, strideTotal);
    this.infoStaging.fill(0, 0, strideTotal);

    for (let index = 0; index < bodies.length; index++) {
      const body = bodies[index] as WaterWaveUploadBody;
      const ownerKey = waterBodyOwnerKey(
        body.worldIdentity,
        body.bodyGuid,
        body.bodyGeneration,
        body.zoneGeneration,
      );
      const bodyRowIndex = plan.bodyIndices.get(ownerKey) ?? index;
      const byteOffset = index * WATER_MATERIAL_DRAW_DATA_STRIDE_BYTES;
      writeWaterMaterialDrawDataBytes(this.drawStaging, byteOffset, bodyRowIndex, viewOrigin);
      writeWaterInfoDescriptorBytes(this.infoStaging, byteOffset, perBodyInfo[index]);
    }

    ensureAndWriteBuffer(
      assets,
      this.drawDataBuffer,
      GPU_BUFFER_USAGE_UNIFORM_DST,
      'water.frame.draw-data',
      this.drawStaging.subarray(0, strideTotal),
      WATER_MATERIAL_DRAW_DATA_STRIDE_BYTES,
    );
    ensureAndWriteBuffer(
      assets,
      this.infoDescriptorBuffer,
      GPU_BUFFER_USAGE_UNIFORM_DST,
      'water.frame.info-descriptor',
      this.infoStaging.subarray(0, strideTotal),
      WATER_MATERIAL_DRAW_DATA_STRIDE_BYTES,
    );

    const meshBytes =
      meshDraws && meshDraws.length > 0 ? buildWaterMeshInstanceUpload(meshDraws).bytes : undefined;
    if (
      meshBytes !== undefined ||
      !this.meshInstancesUploaded ||
      this.meshInstanceBuffer.id === undefined
    ) {
      ensureAndWriteBuffer(
        assets,
        this.meshInstanceBuffer,
        GPU_BUFFER_USAGE_STORAGE_DST,
        'water.frame.mesh-instances',
        meshBytes ?? this.emptyMeshBytes,
        WATER_MESH_INSTANCE_STRIDE_BYTES,
      );
      this.meshInstancesUploaded = true;
    }
    return plan;
  }

  buildMaterialBindings(
    drawOrdinal: number,
    textures: WaterDrawSurfaceTextures,
    defaultNormalKey: string,
    defaultBathymetryKey: string,
    compactFallback = false,
  ): readonly KernelStandardMaterialCustomBinding[] {
    const sliceOffset = drawOrdinal * WATER_MATERIAL_DRAW_DATA_STRIDE_BYTES;
    const bindings: KernelStandardMaterialCustomBinding[] = [];
    const appendBuffer = (binding: number, slot: ManagedGpuBuffer, size?: number) => {
      if (slot.id === undefined) return;
      bindings.push(
        size === undefined
          ? { binding, kind: 'buffer', bufferId: slot.id }
          : { binding, kind: 'buffer', bufferId: slot.id, offset: sliceOffset, size },
      );
    };

    if (!compactFallback) {
      appendBuffer(WATER_MATERIAL_GROUP1_SLOTS.bodyData, this.bodyBuffer);
      appendBuffer(WATER_MATERIAL_GROUP1_SLOTS.waves, this.waveBuffer);
    }
    bindings.push(
      resolveTextureBinding(
        WATER_MATERIAL_GROUP1_SLOTS.waterInfo,
        textures.waterInfoTexture,
        defaultBathymetryKey,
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
    appendBuffer(
      WATER_MATERIAL_GROUP1_SLOTS.waterInfoDescriptor,
      this.infoDescriptorBuffer,
      WATER_INFO_DESCRIPTOR_BYTES,
    );
    appendBuffer(
      WATER_MATERIAL_GROUP1_SLOTS.drawData,
      this.drawDataBuffer,
      WATER_MATERIAL_DRAW_DATA_BYTES,
    );
    if (!compactFallback) {
      appendBuffer(WATER_MATERIAL_GROUP1_SLOTS.waterMeshInstances, this.meshInstanceBuffer);
      appendBuffer(WATER_MATERIAL_GROUP1_SLOTS.bakedDescriptors, this.bakedDescriptorBuffer);
      appendBuffer(WATER_MATERIAL_GROUP1_SLOTS.bakedSamples, this.bakedSamplesBuffer);
    }
    if (textures.opaqueRawDepthTextureId !== undefined) {
      bindings.push({
        binding: WATER_MATERIAL_GROUP1_SLOTS.opaqueRawDepth,
        kind: 'texture',
        textureId: textures.opaqueRawDepthTextureId,
      });
    }
    bindings.push(
      resolveTextureBinding(
        WATER_MATERIAL_GROUP1_SLOTS.foamTexture,
        undefined,
        textures.foamTextureKey,
      ),
      resolveTextureBinding(
        WATER_MATERIAL_GROUP1_SLOTS.normalTexture,
        undefined,
        textures.normalTextureKey,
      ),
      resolveTextureBinding(
        WATER_MATERIAL_GROUP1_SLOTS.fluidTexture,
        textures.fluidTexture,
        defaultNormalKey,
      ),
      resolveTextureBinding(
        WATER_MATERIAL_GROUP1_SLOTS.oceanTexture,
        textures.oceanTexture,
        defaultNormalKey,
      ),
      resolveTextureBinding(
        WATER_MATERIAL_GROUP1_SLOTS.oceanFoamTexture,
        textures.oceanFoamTexture,
        defaultNormalKey,
      ),
    );
    return bindings;
  }

  dispose(assets: KernelAssetApi | undefined): void {
    for (const slot of [
      this.bodyBuffer,
      this.waveBuffer,
      this.infoDescriptorBuffer,
      this.drawDataBuffer,
      this.meshInstanceBuffer,
      this.bakedDescriptorBuffer,
      this.bakedSamplesBuffer,
    ]) {
      if (slot.id !== undefined && assets) assets.destroyBuffer(slot.id);
      slot.id = undefined;
      slot.capacity = 0;
    }
    this.meshInstancesUploaded = false;
    this.lastStaticPlanSignature = undefined;
    this.lastWaveSignature = undefined;
    this.lastBakedSignature = undefined;
    this.lastPlan = undefined;
  }
}

export type WaterSlwMotionOutputMode = 'none' | 'velocity' | 'temporal';

export interface WaterSlwShaderOptions {
  readonly motionOutput?: WaterSlwMotionOutputMode | undefined;
  readonly compactFallback?: boolean | undefined;
  readonly forwardExtras?: boolean | undefined;
}

const SLW_INTERSTAGE_VARYINGS = [
  { name: 'water_meta', type: 'vec4<f32>' },
  { name: 'water_orig', type: 'vec4<f32>' },
  { name: 'water_curr_clip', type: 'vec4<f32>' },
  { name: 'water_prev_clip', type: 'vec4<f32>' },
  { name: 'water_ids', type: 'vec4<u32>', interpolate: 'flat' as const },
] as const;

const FORWARD_MOTION_VARIANTS: Record<
  WaterSlwMotionOutputMode,
  { readonly structDefine?: string; readonly returnType?: string; readonly returnDefine: string }
> = {
  none: { returnDefine: 'WATER_SLW_OUT_RET_FWD' },
  velocity: {
    structDefine: 'WATER_SLW_OUT_STRUCT_VEL',
    returnType: 'WaterForwardVelocityOut',
    returnDefine: 'WATER_SLW_OUT_RET_VEL',
  },
  temporal: {
    structDefine: 'WATER_SLW_OUT_STRUCT_TEMP',
    returnType: 'WaterForwardTemporalOut',
    returnDefine: 'WATER_SLW_OUT_RET_TEMP',
  },
};

const DEFERRED_MOTION_DEFINES: Record<WaterSlwMotionOutputMode, readonly string[]> = {
  none: [],
  velocity: ['WATER_SLW_DEF_VEL'],
  temporal: ['WATER_SLW_DEF_TEMP'],
};

function composeWaterSlw4BglWgsl(
  compactFallback: boolean,
  forwardExtras: boolean,
  fsOutputPreambleWgsl: string | undefined,
  fsReturnTypeWgsl: string | undefined,
  fsReturnWgsl: string,
): string {
  const modeDefines = new Set<string>(compactFallback ? ['WATER_SLW_COMPACT'] : []);
  const bindingsWgsl = compactFallback
    ? RENDER_WGSL_ASSETS['ecs/water-slw/bindings']
    : `${RENDER_WGSL_ASSETS['ecs/water-slw/bindings-standard']}\n${RENDER_WGSL_ASSETS['ecs/water-slw/bindings']}`;
  const helperWgsl = [
    compactFallback
      ? RENDER_WGSL_ASSETS['ecs/water-slw/water-mesh-tile-vertex']
      : SINGLE_LAYER_WATER_WAVES_KERNEL_WGSL,
    SINGLE_LAYER_WATER_OPTICS_KERNEL_WGSL,
    stripShaderDirectives(
      RENDER_WGSL_ASSETS['ecs/water-slw/water-info-filtered-sample-at'],
      modeDefines,
    ),
  ].join('\n');
  const hookAsset = RENDER_WGSL_ASSETS['ecs/water-slw/hook-asset'];

  return buildKernel4BglCustomSurfaceWgsl({
    skinned: false,
    forwardExtras,
    skipAlphaClip: true,
    extraVec4Count: WATER_SLW_EXTRA_VEC4_COUNT,
    customGroup1BindingsWgsl: bindingsWgsl,
    helperWgsl,
    vsDeformWgsl: stripShaderDirectives(RENDER_WGSL_ASSETS['ecs/water-slw/vs-deform'], modeDefines),
    extraVaryings: SLW_INTERSTAGE_VARYINGS,
    vsExtraVaryingsWgsl: stripShaderDirectives(
      RENDER_WGSL_ASSETS['ecs/water-slw/vs-deform'],
      new Set(['WATER_SLW_VS_VARYINGS']),
    ),
    fsSurfaceWgsl: stripShaderDirectives(
      RENDER_WGSL_ASSETS['ecs/water-slw/fs-surface'],
      modeDefines,
    ),
    fsSpecularOverrideWgsl: stripShaderDirectives(hookAsset, new Set(['WATER_SLW_HOOK_SPECULAR'])),
    fsDirectLightingDeltaWgsl: stripShaderDirectives(hookAsset, new Set(['WATER_SLW_HOOK_DIRECT'])),
    allowBacklitDirectLighting: true,
    fsIndirectLightingWgsl: stripShaderDirectives(hookAsset, new Set(['WATER_SLW_HOOK_INDIRECT'])),
    ...(fsOutputPreambleWgsl !== undefined ? { fsOutputPreambleWgsl } : {}),
    ...(fsReturnTypeWgsl !== undefined ? { fsReturnTypeWgsl } : {}),
    fsReturnWgsl,
  });
}

export function buildWaterSlw4BglShader(options: WaterSlwShaderOptions = {}): string {
  const variant = FORWARD_MOTION_VARIANTS[options.motionOutput ?? 'none'];
  const outputAsset = RENDER_WGSL_ASSETS['ecs/water-slw/output-asset'];
  const outputPreamble = variant.structDefine
    ? stripShaderDirectives(outputAsset, new Set([variant.structDefine]))
    : undefined;
  return composeWaterSlw4BglWgsl(
    options.compactFallback === true,
    options.forwardExtras !== false,
    outputPreamble,
    variant.returnType,
    stripShaderDirectives(outputAsset, new Set([variant.returnDefine])),
  );
}

export function buildWaterSlwDeferredGbufferShader(
  compact: boolean,
  options?: {
    readonly ssrAdmitted?: boolean | undefined;
    readonly motionOutput?: WaterSlwMotionOutputMode | undefined;
    readonly compactFallback?: boolean | undefined;
  },
): string {
  const outputAsset = RENDER_WGSL_ASSETS['ecs/water-slw/output-asset'];
  const motionDefines = DEFERRED_MOTION_DEFINES[options?.motionOutput ?? 'none'];
  const ssrDefines = options?.ssrAdmitted === true ? ['WATER_SLW_SSR_ADMITTED'] : [];
  const structDefine = compact
    ? 'WATER_SLW_OUT_STRUCT_DEF_COMPACT'
    : 'WATER_SLW_OUT_STRUCT_DEF_FULL';
  const returnDefine = compact ? 'WATER_SLW_OUT_RET_DEF_COMPACT' : 'WATER_SLW_OUT_RET_DEF_FULL';
  const outputStructWgsl = stripShaderDirectives(
    outputAsset,
    new Set([structDefine, ...motionDefines]),
  );
  return composeWaterSlw4BglWgsl(
    options?.compactFallback === true,
    true,
    `${SINGLE_LAYER_WATER_GBUFFER_KERNEL_WGSL}\n${outputStructWgsl}`,
    'WaterDeferredSlwOutput',
    stripShaderDirectives(outputAsset, new Set([returnDefine, ...ssrDefines, ...motionDefines])),
  );
}
