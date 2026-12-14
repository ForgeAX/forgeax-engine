/// <reference types="@webgpu/types" />
import { err, ok, type Result } from '@forgeax/engine-types';
import {
  BLAS_INPUT_BUFFER_USAGE,
  deriveRayQueryCaps,
  RAY_QUERY_BACKEND_UNSUPPORTED,
  RAY_QUERY_FEATURE,
  RhiError,
  type RhiRayQueryCaps,
  type RhiRayQueryLimits,
  type RhiRayQueryUnsupportedReason,
} from '@forgeax/engine-types/internal/rhi';

export {
  BLAS_INPUT_BUFFER_USAGE,
  deriveRayQueryCaps,
  RAY_QUERY_BACKEND_UNSUPPORTED,
  RAY_QUERY_FEATURE,
  type RhiRayQueryCaps,
  type RhiRayQueryLimits,
  type RhiRayQueryUnsupportedReason,
};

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

export interface BlasTriangleGeometry<TBuffer = GPUBuffer> {
  readonly vertexBuffer: TBuffer;
  readonly firstVertex?: number | undefined;
  readonly vertexStride: number;
  readonly index?:
    | { readonly buffer: TBuffer; readonly firstIndex?: number | undefined }
    | undefined;
}

export interface BlasBuildEntry<TBlas = object, TBuffer = GPUBuffer> {
  readonly blas: TBlas;
  readonly geometries: readonly BlasTriangleGeometry<TBuffer>[];
}

export interface TlasInstance<TBlas = object> {
  readonly blas: TBlas;
  readonly transform: ArrayLike<number>;
  readonly customIndex: number;
  readonly mask: number;
}

export interface TlasBuildEntry<TTlas = object, TBlas = object> {
  readonly tlas: TTlas;
  readonly instances: readonly TlasInstance<TBlas>[];
}

export function validateRayQueryBufferUsage(
  caps: RhiRayQueryCaps,
  usage: number,
): Result<void, RhiError> {
  if (caps.supported || (usage & BLAS_INPUT_BUFFER_USAGE) === 0) return ok(undefined);
  return err(rayQueryNotEnabled('a buffer with BLAS_INPUT_BUFFER_USAGE', caps));
}

export type AccelerationStructureBindingLayout = Readonly<Record<string, never>>;
export const RAY_QUERY_WGSL_ENABLE = 'enable wgpu_ray_query;';
const ENABLE_DIRECTIVE = /^\s*enable\s+([^;]+);/gm;

export function wgslEnablesRayQuery(code: string): boolean {
  for (const match of code.matchAll(ENABLE_DIRECTIVE)) {
    const names = (match[1] ?? '').split(',').map((name) => name.trim());
    if (names.includes('wgpu_ray_query')) return true;
  }
  return false;
}

function rayQueryNotEnabled(operation: string, caps: RhiRayQueryCaps): RhiError {
  const reason = caps.supported ? 'supported' : caps.reason;
  return RhiError.featureNotEnabled(
    'caps.rayQuery.supported === true',
    `${operation} requires hardware Ray Query; this device reports caps.rayQuery.reason='${reason}'. Select the compute-BVH or SDF traversal instead`,
  );
}

function invalid(expected: string, hint: string) {
  return err<RhiError>(RhiError.invalidDescriptor(expected, hint));
}

function isCount(value: number, min: number): boolean {
  return Number.isInteger(value) && value >= min;
}

export function validateRayQueryShader(
  caps: RhiRayQueryCaps,
  code: string,
): Result<void, RhiError> {
  if (caps.supported || !wgslEnablesRayQuery(code)) return ok(undefined);
  return err(rayQueryNotEnabled(`a shader module with '${RAY_QUERY_WGSL_ENABLE}'`, caps));
}

function primitiveCount(size: BlasTriangleGeometrySize): number | undefined {
  if (size.opaque !== undefined && typeof size.opaque !== 'boolean') return undefined;
  if (size.vertexFormat !== 'float32x3' || !isCount(size.vertexCount, 3)) return undefined;
  const count = size.index === undefined ? size.vertexCount : size.index.count;
  if (!isCount(count, 3) || count % 3 !== 0) return undefined;
  return count / 3;
}

export function validateBlasDescriptor(
  caps: RhiRayQueryCaps,
  desc: BlasDescriptor,
): Result<void, RhiError> {
  if (!caps.supported) return err(rayQueryNotEnabled('createBlas', caps));
  const count = desc.geometries.length;
  if (count === 0 || count > caps.maxBlasGeometryCount) {
    return invalid(
      `1..caps.rayQuery.maxBlasGeometryCount (${caps.maxBlasGeometryCount}) geometries`,
      `got ${count}; split the mesh across several BLAS`,
    );
  }
  let primitives = 0;
  for (const [index, size] of desc.geometries.entries()) {
    const geometryPrimitives = primitiveCount(size);
    if (geometryPrimitives === undefined) {
      return invalid(
        'float32x3 positions with a whole triangle list (vertex or index count a positive multiple of 3)',
        `geometries[${index}] is not a triangle list`,
      );
    }
    primitives += geometryPrimitives;
  }
  if (primitives > caps.maxBlasPrimitiveCount) {
    return invalid(
      `at most caps.rayQuery.maxBlasPrimitiveCount (${caps.maxBlasPrimitiveCount}) triangles per BLAS`,
      `got ${primitives}; split the mesh across several BLAS`,
    );
  }
  return ok(undefined);
}

export function validateTlasDescriptor(
  caps: RhiRayQueryCaps,
  desc: TlasDescriptor,
): Result<void, RhiError> {
  if (!caps.supported) return err(rayQueryNotEnabled('createTlas', caps));
  if (!isCount(desc.maxInstances, 1) || desc.maxInstances > caps.maxTlasInstanceCount) {
    return invalid(
      `maxInstances in 1..caps.rayQuery.maxTlasInstanceCount (${caps.maxTlasInstanceCount})`,
      `got ${desc.maxInstances}`,
    );
  }
  return ok(undefined);
}

export function validateBlasBuild<TBuffer = GPUBuffer, TBlas = object>(
  desc: BlasDescriptor,
  entry: BlasBuildEntry<TBlas, TBuffer>,
  usageOf: (buffer: TBuffer) => number,
): Result<void, RhiError> {
  if (entry.geometries.length !== desc.geometries.length) {
    return invalid(
      `one build geometry per declared geometry (${desc.geometries.length})`,
      `got ${entry.geometries.length}; BLAS topology is fixed at creation, create a new BLAS to change it`,
    );
  }
  for (const [index, geometry] of entry.geometries.entries()) {
    const size = desc.geometries[index];
    const indexed = size?.index !== undefined;
    if (indexed !== (geometry.index !== undefined)) {
      return invalid(
        'build geometry index buffer present exactly when the declaration is indexed',
        `geometries[${index}] disagrees with its creation-time declaration`,
      );
    }
    if (!isCount(geometry.vertexStride, 12) || geometry.vertexStride % 4 !== 0) {
      return invalid(
        'vertexStride >= 12 and a multiple of 4',
        `geometries[${index}] stride is invalid`,
      );
    }
    for (const buffer of [geometry.vertexBuffer, geometry.index?.buffer]) {
      if (buffer !== undefined && (usageOf(buffer) & BLAS_INPUT_BUFFER_USAGE) === 0) {
        return invalid(
          'BLAS vertex and index buffers created with BLAS_INPUT_BUFFER_USAGE',
          `geometries[${index}] binds a buffer without it; add BLAS_INPUT_BUFFER_USAGE to its usage`,
        );
      }
    }
  }
  return ok(undefined);
}

export function validateTlasBuild<TTlas = object, TBlas = object>(
  desc: TlasDescriptor,
  entry: TlasBuildEntry<TTlas, TBlas>,
): Result<void, RhiError> {
  if (entry.instances.length > desc.maxInstances) {
    return invalid(
      `at most TlasDescriptor.maxInstances (${desc.maxInstances}) instances`,
      `got ${entry.instances.length}; create a larger TLAS`,
    );
  }
  for (const [index, instance] of entry.instances.entries()) {
    const transform = instance.transform;
    let finite = transform.length === 12;
    for (let i = 0; finite && i < 12; i++) finite = Number.isFinite(transform[i]);
    if (!finite) {
      return invalid(
        'transform of 12 finite numbers (3x4 row-major)',
        `instances[${index}] transform is invalid`,
      );
    }
    const { customIndex, mask } = instance;
    if (!Number.isInteger(customIndex) || customIndex < 0 || customIndex >= 1 << 24)
      return invalid('customIndex in 0..2^24-1', `instances[${index}] customIndex=${customIndex}`);
    if (!Number.isInteger(mask) || mask < 0 || mask > 0xff)
      return invalid('mask in 0..255', `instances[${index}] mask=${mask}`);
  }
  return ok(undefined);
}

export function validateRayQueryBindGroupLayout(
  caps: RhiRayQueryCaps,
  desc: {
    readonly entries: readonly {
      readonly binding: number;
      readonly accelerationStructure?: unknown;
    }[];
  },
): Result<void, RhiError> {
  if (caps.supported) return ok(undefined);
  for (const entry of desc.entries) {
    if (entry.accelerationStructure !== undefined) {
      return err(
        rayQueryNotEnabled(
          `bind group layout entry ${entry.binding} (accelerationStructure)`,
          caps,
        ),
      );
    }
  }
  return ok(undefined);
}

export function rayQueryUnsupported(
  operation: string,
  caps: RhiRayQueryCaps,
): Result<never, RhiError> {
  return err(rayQueryNotEnabled(operation, caps));
}
