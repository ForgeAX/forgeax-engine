import { pipelineDescriptorJson, snapshotPipelineDescriptor } from './pipeline-descriptor.js';
/// <reference types="@webgpu/types" />

import type { TextureFormatBlock } from './texture/block.js';

export type RhiRayQueryUnsupportedReason = 'backend-has-no-ray-query' | 'adapter-lacks-feature';

/** Admitted acceleration-structure limits of a Ray Query device. */
export interface RhiRayQueryLimits {
  readonly maxBlasGeometryCount: number;
  readonly maxBlasPrimitiveCount: number;
  readonly maxTlasInstanceCount: number;
  readonly maxAccelerationStructuresPerShaderStage: number;
}

/** `caps.rayQuery`: unsupported with a closed reason, or supported with limits. */
export type RhiRayQueryCaps =
  | { readonly supported: false; readonly reason: RhiRayQueryUnsupportedReason }
  | ({ readonly supported: true } & RhiRayQueryLimits);

/** The unsupported value shared by every backend family without acceleration structures. */
export const RAY_QUERY_BACKEND_UNSUPPORTED: RhiRayQueryCaps = /* @__PURE__ */ Object.freeze({
  supported: false,
  reason: 'backend-has-no-ray-query',
});

/** Device feature name of wgpu's experimental Ray Query extension. */
export const RAY_QUERY_FEATURE = 'wgpu-ray-query';

/** Buffer usage bit of a BLAS build input (`wgpu::BufferUsages::BLAS_INPUT = 1 << 10`). */
export const BLAS_INPUT_BUFFER_USAGE = 0x400;

export function deriveRayQueryCaps(
  extension: boolean,
  hasFeature: boolean,
  limits: Readonly<Record<string, unknown>>,
): RhiRayQueryCaps {
  if (!extension) return RAY_QUERY_BACKEND_UNSUPPORTED;
  const limit = (name: keyof RhiRayQueryLimits): number => {
    const value = limits[name];
    return typeof value === 'number' ? value : 0;
  };
  const admitted: RhiRayQueryLimits = {
    maxBlasGeometryCount: limit('maxBlasGeometryCount'),
    maxBlasPrimitiveCount: limit('maxBlasPrimitiveCount'),
    maxTlasInstanceCount: limit('maxTlasInstanceCount'),
    maxAccelerationStructuresPerShaderStage: limit('maxAccelerationStructuresPerShaderStage'),
  };
  if (!hasFeature || Object.values(admitted).some((value) => value <= 0)) {
    return Object.freeze({ supported: false, reason: 'adapter-lacks-feature' });
  }
  return Object.freeze({ supported: true, ...admitted });
}

/** Hardware-probe layer: readonly boolean capability flags. */
export interface RhiCaps {
  readonly backendKind: 'webgpu' | 'wgpu-native' | 'wgpu-webgl2' | 'null';
  readonly compute: boolean;
  readonly timestampQuery: boolean;
  readonly timestampPeriodNanoseconds: number | null;
  readonly indirectDrawing: boolean;
  readonly nativeVertexOnlyRenderBundles?: boolean;
  readonly textureCompressionBc: boolean;
  readonly textureCompressionEtc2: boolean;
  readonly textureCompressionAstc: boolean;
  readonly multiDrawIndirect: boolean;
  readonly pushConstants: boolean;
  readonly textureBindingArray: boolean;
  readonly samplerAliasing: boolean;
  readonly firstInstanceIndirect: boolean;
  readonly storageBuffer: boolean;
  readonly storageTexture: boolean;
  readonly depthTextureLoad: boolean;
  readonly rgba16floatRenderable: boolean;
  readonly rgba32floatRenderable?: boolean;
  readonly rgba16floatArrayRenderable?: boolean;
  readonly rgba32floatArrayRenderable?: boolean;
  readonly depth32floatSampled?: boolean;
  readonly rg16floatRenderable?: boolean;
  readonly rgba16floatStorage?: boolean;
  /** Per-format storage texture load support, distinct from storage writes and sampling. */
  readonly rgba16floatStorageLoad?: boolean;
  readonly rg16floatStorageLoad?: boolean;
  readonly r16floatStorageLoad?: boolean;
  readonly rgba32floatStorage?: boolean;
  readonly rg11b10ufloatRenderable: boolean;
  readonly float32Filterable: boolean;
  readonly textureImport: boolean;
  readonly externalTexture: boolean;
  readonly maxColorAttachments: number;
  readonly rayQuery: RhiRayQueryCaps;
}

export interface RhiFeatures extends ReadonlySet<GPUFeatureName> {}

export type RhiLimits = Readonly<GPUSupportedLimits>;

export interface RhiAdapterInfo {
  readonly vendor: string;
  readonly architecture: string;
  readonly device: string;
  readonly description: string;
  readonly isFallbackAdapter: boolean;
}

/** Same-realm display target. The Host owns extent changes and native context identity. */
export interface RhiCanvasTarget {
  readonly width: number;
  readonly height: number;
  getContext(kind: string, options?: unknown): unknown;
}

/** Configure-time proof that a storage surface can present through its endpoint. */
export interface RhiCanvasSurfaceDescriptorFacts {
  readonly format: string;
  readonly usage: number;
  readonly width: number;
  readonly height: number;
  readonly alphaMode: string;
  readonly presentMode: string;
}

export interface RhiCanvasSurfacePresentationProof {
  readonly descriptor: boolean;
  readonly acquisition: boolean;
  readonly validation: boolean;
  readonly surfaceIdentity?: string;
  readonly requested?: RhiCanvasSurfaceDescriptorFacts;
  readonly validated?: RhiCanvasSurfaceDescriptorFacts;
}

export type RhiCapabilityStatus = 'supported' | 'unsupported' | 'unvalidated';

/** Descriptor-validation facts. These do not certify a renderer or physical residency. */
export function inspectRhiDeviceFacts(
  caps: Readonly<RhiCaps>,
  limits: Readonly<Record<string, number>>,
) {
  const status = (value: boolean | undefined): RhiCapabilityStatus =>
    value === undefined ? 'unvalidated' : value ? 'supported' : 'unsupported';
  return {
    version: 1 as const,
    compute: status(caps.compute),
    storageBuffer: status(caps.storageBuffer),
    indirectDraw: status(caps.indirectDrawing),
    timestampQuery: status(caps.timestampQuery),
    formats: {
      rgba16float: {
        renderSample: status(caps.rgba16floatRenderable),
        arrayRenderSample: status(caps.rgba16floatArrayRenderable),
        storageSample: status(caps.rgba16floatStorage),
      },
      rgba32float: {
        renderSample: status(caps.rgba32floatRenderable),
        arrayRenderSample: status(caps.rgba32floatArrayRenderable),
        storageSample: status(caps.rgba32floatStorage),
      },
      depth32float: { renderSample: status(caps.depth32floatSampled) },
      rg16float: { renderSample: status(caps.rg16floatRenderable) },
    },
    limits: { ...limits },
  };
}

export type RhiDeviceFacts = ReturnType<typeof inspectRhiDeviceFacts>;

/** WebGPU buffer-to-texture row pitch alignment shared by upload and readback owners. */
export const TEXTURE_COPY_BYTES_PER_ROW_ALIGNMENT = 256;

/** Buffer layout for one admitted texture slice copied by a command encoder. */
export function textureReadbackLayout(width: number, height: number, block: TextureFormatBlock) {
  const rowBytes = Math.ceil(width / block.blockWidth) * block.bytesPerBlock;
  const rowsPerImage = Math.ceil(height / block.blockHeight);
  const bytesPerRow =
    Math.ceil(rowBytes / TEXTURE_COPY_BYTES_PER_ROW_ALIGNMENT) *
    TEXTURE_COPY_BYTES_PER_ROW_ALIGNMENT;
  return { rowBytes, rowsPerImage, bytesPerRow, byteLength: bytesPerRow * rowsPerImage };
}

/** Normalize the WebGPU sequence/dictionary origin union at a copy boundary. */
export function textureCopyOrigin(origin: GPUOrigin2D | GPUOrigin3D | undefined): {
  x: number;
  y: number;
  z: number;
} {
  if (origin === undefined) return { x: 0, y: 0, z: 0 };
  if (Symbol.iterator in Object(origin)) {
    const [x = 0, y = 0, z = 0] = origin as Iterable<number>;
    return { x, y, z };
  }
  const dict = origin as GPUOrigin3DDict;
  return { x: dict.x ?? 0, y: dict.y ?? 0, z: dict.z ?? 0 };
}

export interface RawAdapterInfoSource {
  readonly info?:
    | {
        readonly vendor?: unknown;
        readonly architecture?: unknown;
        readonly device?: unknown;
        readonly description?: unknown;
        readonly isFallbackAdapter?: unknown;
      }
    | null
    | undefined;
  readonly isFallbackAdapter?: unknown;
}

function adapterInfoString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export function projectAdapterInfo(
  rawAdapter: RawAdapterInfoSource | null | undefined,
): RhiAdapterInfo | undefined {
  if (rawAdapter === null || rawAdapter === undefined) return undefined;
  const rawInfo = rawAdapter.info;
  const hasInfo = rawInfo !== null && rawInfo !== undefined && typeof rawInfo === 'object';
  const hasFallbackFlag = typeof rawAdapter.isFallbackAdapter === 'boolean';
  if (!hasInfo && !hasFallbackFlag) return undefined;
  const infoRecord = hasInfo ? rawInfo : undefined;
  const isFallbackAdapter =
    typeof infoRecord?.isFallbackAdapter === 'boolean'
      ? infoRecord.isFallbackAdapter
      : rawAdapter.isFallbackAdapter === true;
  return Object.freeze({
    vendor: adapterInfoString(infoRecord?.vendor),
    architecture: adapterInfoString(infoRecord?.architecture),
    device: adapterInfoString(infoRecord?.device),
    description: adapterInfoString(infoRecord?.description),
    isFallbackAdapter,
  });
}

export function projectAdapterCapabilities(
  rawFeatures: ReadonlySet<GPUFeatureName> | null | undefined,
  rawLimits: Readonly<Record<string, unknown>> | null | undefined,
): {
  readonly features: ReadonlySet<GPUFeatureName>;
  readonly limits: Readonly<Record<string, number>>;
} {
  const features = new Set(rawFeatures ?? []);
  const limits: Record<string, number> = {};
  for (const key in rawLimits ?? {}) {
    const value = rawLimits?.[key];
    if (typeof value === 'number') limits[key] = value;
  }
  return { features, limits };
}

/** Numeric WebGPU IDL constants for hosts without native globals. Each realm owns its copies. */
export function createWebGpuFlags() {
  return {
    GPUBufferUsage: {
      MAP_READ: 1,
      MAP_WRITE: 2,
      COPY_SRC: 4,
      COPY_DST: 8,
      INDEX: 16,
      VERTEX: 32,
      UNIFORM: 64,
      STORAGE: 128,
      INDIRECT: 256,
      QUERY_RESOLVE: 512,
    },
    GPUTextureUsage: {
      COPY_SRC: 1,
      COPY_DST: 2,
      TEXTURE_BINDING: 4,
      STORAGE_BINDING: 8,
      RENDER_ATTACHMENT: 16,
    },
    GPUMapMode: { READ: 1, WRITE: 2 },
    GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
    GPUColorWrite: { RED: 1, GREEN: 2, BLUE: 4, ALPHA: 8, ALL: 15 },
  } as const;
}

/** Build a GPUTextureDescriptor for a cube-array depth texture (point-light shadow atlas). */
export function cubeArrayDepthDescriptor(
  faceSize = 512,
  layers = 4,
  usage = 0x10 | 0x04, // GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING
): GPUTextureDescriptor {
  return {
    size: { width: faceSize, height: faceSize, depthOrArrayLayers: 6 * layers },
    format: 'depth32float',
    dimension: '2d',
    usage,
  };
}

/** Build a GPUSamplerDescriptor for a depth-comparison sampler. */
export function comparisonSamplerDescriptor(): GPUSamplerDescriptor {
  return {
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
    addressModeW: 'clamp-to-edge',
    magFilter: 'linear',
    minFilter: 'linear',
    compare: 'less',
  };
}

/** Build a 2D face GPUTextureViewDescriptor into a cube-array depth texture. */
export function cubeArrayDepthFaceView(
  layer: number,
  face: 0 | 1 | 2 | 3 | 4 | 5,
  label?: string,
): GPUTextureViewDescriptor {
  return {
    ...(label === undefined ? {} : { label }),
    format: 'depth32float',
    dimension: '2d',
    aspect: 'depth-only',
    baseMipLevel: 0,
    mipLevelCount: 1,
    baseArrayLayer: layer * 6 + face,
    arrayLayerCount: 1,
  };
}

/** @internal Cold, immutable native state. Modules and layout are bound by the device. */
export class PipelineRecipeState {
  readonly #admitted = true;
  readonly key: string;
  readonly value: Readonly<Record<string, unknown>>;

  constructor(
    readonly kind: 'render' | 'compute',
    state: Record<string, unknown>,
  ) {
    if ('layout' in state || 'label' in state)
      throw new Error('Pipeline state excludes handles and labels');
    for (const stage of ['vertex', 'fragment', 'compute']) {
      const value = state[stage];
      if (value !== undefined && typeof value === 'object' && value !== null && 'module' in value)
        throw new Error('Pipeline state excludes shader handles');
    }
    const snapshot = snapshotPipelineDescriptor(state) as Record<string, unknown>;
    const freeze = (value: unknown): void => {
      if (value === null || typeof value !== 'object') return;
      for (const child of Object.values(value)) freeze(child);
      Object.freeze(value);
    };
    freeze(snapshot);
    this.value = snapshot;
    this.key = pipelineDescriptorJson(snapshot);
    Object.freeze(this);
  }

  /** Compare a lazy projection using the same POD equality as the cold snapshot:
   * absent/undefined object values are omitted; array slots and null stay ordered. */
  matches(fields: Iterable<readonly [string, unknown]>): boolean {
    let count = 0;
    for (const [key, value] of fields) {
      if (value === undefined) continue;
      count++;
      if (!Object.hasOwn(this.value, key) || !sameFact(this.value[key], value)) return false;
    }
    return count === Object.keys(this.value).length;
  }

  static is(value: unknown): value is PipelineRecipeState {
    return value !== null && typeof value === 'object' && #admitted in value;
  }
}

/** @internal The same decomposition is used by raw requests and managed admission. */
export function pipelineDescriptorState(
  kind: 'render' | 'compute',
  descriptor: Record<string, unknown>,
): PipelineRecipeState {
  const { layout: _layout, label: _label, ...state } = descriptor;
  for (const stage of ['vertex', 'fragment', 'compute']) {
    const value = state[stage];
    if (value !== undefined) {
      const { module: _module, ...facts } = value as Record<string, unknown>;
      state[stage] = facts;
    }
  }
  return new PipelineRecipeState(kind, state);
}

function sameFact(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object')
    return false;
  if (Array.isArray(left)) return sameArray(left, right);
  if (Array.isArray(right)) return false;
  return sameObject(left as Record<string, unknown>, right);
}

function sameArray(left: readonly unknown[], right: object): boolean {
  if (!Array.isArray(right) || left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    const field = Object.getOwnPropertyDescriptor(right, String(i));
    if (field === undefined || !('value' in field) || !sameFact(left[i], field.value)) return false;
  }
  return true;
}

function sameObject(left: Record<string, unknown>, right: object): boolean {
  const prototype = Object.getPrototypeOf(right);
  if (prototype !== Object.prototype && prototype !== null) return false;
  let count = 0;
  for (const key of Object.keys(right)) {
    const field = Object.getOwnPropertyDescriptor(right, key);
    if (field === undefined || !('value' in field)) return false;
    if (field.value === undefined) continue;
    count++;
    if (!Object.hasOwn(left, key) || !sameFact((left as Record<string, unknown>)[key], field.value))
      return false;
  }
  return count === Object.keys(left).length;
}
