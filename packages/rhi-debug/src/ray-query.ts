/// <reference types="@webgpu/types" />

export type RhiRayQueryUnsupportedReason = 'backend-has-no-ray-query' | 'adapter-lacks-feature';

/** Admitted acceleration-structure limits of a Ray Query device. */
export interface RhiRayQueryLimits {
  readonly maxBlasGeometryCount: number;
  readonly maxBlasPrimitiveCount: number;
  readonly maxTlasInstanceCount: number;
  readonly maxAccelerationStructuresPerShaderStage: number;
}

/** Ray Query capability summary derived from a WebGPU/wgpu device. */
export type RhiRayQueryCaps =
  | { readonly supported: false; readonly reason: RhiRayQueryUnsupportedReason }
  | ({ readonly supported: true } & RhiRayQueryLimits);

export const RAY_QUERY_BACKEND_UNSUPPORTED: RhiRayQueryCaps = Object.freeze({
  supported: false,
  reason: 'backend-has-no-ray-query',
});

/** Device feature name of wgpu's experimental Ray Query extension (`Features::EXPERIMENTAL_RAY_QUERY`). */
export const RAY_QUERY_FEATURE = 'wgpu-ray-query';

/** Buffer usage bit of a BLAS build input (`BufferUsages::BLAS_INPUT`, `1 << 10`). */
export const BLAS_INPUT_BUFFER_USAGE = 0x400;

/** WGSL enable directive for wgpu's Ray Query extension. */
export const RAY_QUERY_WGSL_ENABLE = 'enable wgpu_ray_query;';

const ENABLE_DIRECTIVE = /^\s*enable\s+([^;]+);/gm;

/** Whether WGSL source enables the `wgpu_ray_query` extension. */
export function wgslEnablesRayQuery(code: string): boolean {
  for (const match of code.matchAll(ENABLE_DIRECTIVE)) {
    const names = (match[1] ?? '').split(',').map((name) => name.trim());
    if (names.includes('wgpu_ray_query')) return true;
  }
  return false;
}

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

export type AccelerationStructureBuildPreference = 'fast-trace' | 'fast-build';
export type AccelerationStructureUpdateMode = 'rebuild' | 'refit';
export type BlasVertexFormat = 'float32x3';

export interface BlasTriangleGeometrySize {
  readonly vertexFormat: BlasVertexFormat;
  readonly vertexCount: number;
  readonly opaque?: boolean | undefined;
  readonly index?: { readonly format: GPUIndexFormat; readonly count: number } | undefined;
}

export interface BlasDescriptor {
  readonly label?: string | undefined;
  readonly geometries: readonly BlasTriangleGeometrySize[];
  readonly preference?: AccelerationStructureBuildPreference | undefined;
  readonly updateMode?: AccelerationStructureUpdateMode | undefined;
}

export interface TlasDescriptor {
  readonly label?: string | undefined;
  readonly maxInstances: number;
  readonly preference?: AccelerationStructureBuildPreference | undefined;
  readonly updateMode?: AccelerationStructureUpdateMode | undefined;
}

/** Acceleration structure handle exposed by wgpu's WebGPU Ray Query extension. */
export interface GPUAccelerationStructure {
  readonly label?: string;
  destroy(): void;
}

export type GPUBlas = GPUAccelerationStructure;
export type GPUTlas = GPUAccelerationStructure;

export interface GPUBlasTriangleGeometry {
  readonly vertexBuffer: GPUBuffer;
  readonly firstVertex?: number | undefined;
  readonly vertexStride: number;
  readonly index?:
    | { readonly buffer: GPUBuffer; readonly firstIndex?: number | undefined }
    | undefined;
}

export interface GPUBlasBuildEntry {
  readonly blas: GPUBlas;
  readonly geometries: readonly GPUBlasTriangleGeometry[];
}

export interface GPUTlasInstance {
  readonly blas: GPUBlas;
  readonly transform: ArrayLike<number>;
  readonly customIndex: number;
  readonly mask: number;
}

export interface GPUTlasBuildEntry {
  readonly tlas: GPUTlas;
  readonly instances: readonly GPUTlasInstance[];
}

export interface GPURayQueryDeviceExtensions {
  readonly timestampPeriod?: number | undefined;
  createBlas?(descriptor: BlasDescriptor): GPUBlas;
  createTlas?(descriptor: TlasDescriptor): GPUTlas;
}

export interface GPURayQueryEncoderExtensions {
  buildAccelerationStructures?(
    blas: readonly GPUBlasBuildEntry[],
    tlas: readonly GPUTlasBuildEntry[],
  ): void;
}

export type RecordableGPUDevice = GPUDevice & GPURayQueryDeviceExtensions;
export type RecordableGPUCommandEncoder = GPUCommandEncoder & GPURayQueryEncoderExtensions;

export function hasRayQueryExtension(
  device: GPUDevice,
): device is GPUDevice & Required<Pick<GPURayQueryDeviceExtensions, 'createBlas' | 'createTlas'>> {
  const ext = device as RecordableGPUDevice;
  return typeof ext.createBlas === 'function' && typeof ext.createTlas === 'function';
}

export function webgpuRayQueryCaps(device: GPUDevice): RhiRayQueryCaps {
  const features = device.features as ReadonlySet<string> | undefined;
  const limits = (device.limits ?? {}) as unknown as Readonly<Record<string, unknown>>;
  return deriveRayQueryCaps(
    hasRayQueryExtension(device),
    features?.has(RAY_QUERY_FEATURE) === true,
    limits,
  );
}

/** Nanoseconds per resolved timestamp tick on `device`, or `null` when `timestamp-query` is disabled. */
export function deviceTimestampPeriodNanoseconds(device: GPUDevice): number | null {
  const features = device.features as ReadonlySet<string> | undefined;
  if (features?.has('timestamp-query') !== true) return null;
  const period = (device as RecordableGPUDevice).timestampPeriod;
  return typeof period === 'number' && period > 0 ? period : 1;
}
