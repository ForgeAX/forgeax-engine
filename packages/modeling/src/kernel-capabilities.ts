import { err, ok, type Result } from '@forgeax/engine-types';
import type { KernelResult, RustEditMesh, RustImageBuffer } from '@forgeax/modeling-kernel';
import * as modelingKernel from '@forgeax/modeling-kernel';
import { type ModelingError, modelingError } from './errors';
import { kernelErrorToModelingError } from './mesh-store-rust';

/**
 * Structural contract for `@forgeax/modeling-kernel`'s UV-space mesh map baker.
 * Defined locally so `@forgeax/engine-modeling` compiles against hosts whose
 * `@forgeax/modeling-kernel` predates `bakeMeshMaps`, while staying 100%
 * structurally identical when the host exports it.
 */
export interface BakeMeshMapsOptions {
  readonly width: number;
  readonly height: number;
  readonly ao?: boolean;
  readonly curvature?: boolean;
  readonly normal?: boolean;
  readonly materialMask?: boolean;
  /** Object-space position per texel (3 channels): the input of `fbmAt` and height masks. */
  readonly position?: boolean;
  /** Object-space smooth normal per texel (3 channels): the input of facing masks. */
  readonly worldNormal?: boolean;
  /**
   * Material slot ids whose faces are rasterized (default: every face). The whole mesh
   * occludes either way. Faces laid out outside the unit square are always skipped.
   */
  readonly slots?: readonly number[];
  readonly aoSamples?: number;
  readonly aoMaxDistance?: number;
  readonly aoBias?: number;
  readonly curvatureGain?: number;
  /**
   * Distance from an edge, in mesh units, over which its curvature fades to flat (default
   * 0.02). Curvature is 0.5 on flat surface, above near convex edges, below near concave ones.
   */
  readonly curvatureWidth?: number;
  readonly gutterPadding?: number;
  readonly materialSlot?: number;
  /**
   * Faces meeting at a vertex share its shading normal while their normals differ by at most
   * this many degrees; a sharper edge stays hard (default 60).
   */
  readonly smoothAngle?: number;
}

/** Structural contract for the set of baked float images returned by `bakeMeshMaps`. */
export interface BakedMeshMapSet {
  readonly width: number;
  readonly height: number;
  readonly coveredTexels: number;
  readonly ao?: RustImageBuffer;
  readonly curvature?: RustImageBuffer;
  readonly normal?: RustImageBuffer;
  readonly materialMask?: RustImageBuffer;
  readonly position?: RustImageBuffer;
  readonly worldNormal?: RustImageBuffer;
  dispose(): void;
}

export interface BevelInDomainOptions {
  readonly width: number;
  readonly segments: number;
  readonly material?: number;
  readonly tolerance: number;
}

export interface KernelBevelOptions extends BevelInDomainOptions {
  readonly label?: number;
  readonly tag?: number;
}

export interface ImageFbmAtOptions {
  readonly frequency: number | readonly [number, number, number];
  readonly offset?: readonly [number, number, number];
  readonly octaves?: number;
  readonly persistence?: number;
  readonly seed?: number;
}

interface KernelBakeHost {
  readonly getModelingKernelWasm: typeof modelingKernel.getModelingKernelWasm;
  readonly bakeMeshMaps?: (
    mesh: RustEditMesh,
    options: BakeMeshMapsOptions,
  ) => KernelResult<BakedMeshMapSet>;
}

interface BevelCapabilityMesh {
  readonly bevelInDomain?: (
    edges: ArrayLike<number>,
    options: BevelInDomainOptions,
  ) => KernelResult<boolean>;
  readonly bevel: (
    edges: ArrayLike<number>,
    options: KernelBevelOptions,
  ) => KernelResult<{ readonly bevel: number; readonly corner: number }>;
}

interface ExtendedImageBuffer {
  readonly dispose: () => void;
  readonly resize?: (width: number, height: number) => KernelResult<RustImageBuffer>;
  readonly fbmAt?: (options: ImageFbmAtOptions) => KernelResult<RustImageBuffer>;
  readonly project?: (
    axis: readonly [number, number, number],
    bias?: number,
  ) => KernelResult<RustImageBuffer>;
}

function capabilityUnavailable(capability: string): Result<never, ModelingError> {
  return err(
    modelingError(
      'model-capability-unavailable',
      `host @forgeax/modeling-kernel provides ${capability}`,
      { capability },
    ),
  );
}

/** Whether the host `RustEditMesh` exposes the bevel-domain probe. */
export function hasKernelBevelInDomain(mesh: RustEditMesh): boolean {
  const capable: BevelCapabilityMesh = mesh;
  return typeof capable.bevelInDomain === 'function';
}

/** Probe whether `mesh.bevel` reproduces the TypeScript reference; returns `undefined` if unsupported. */
export function kernelBevelInDomain(
  mesh: RustEditMesh,
  edges: ArrayLike<number>,
  options: BevelInDomainOptions,
): KernelResult<boolean> | undefined {
  const capable: BevelCapabilityMesh = mesh;
  if (typeof capable.bevelInDomain !== 'function') return undefined;
  return capable.bevelInDomain(edges, options);
}

/** Invoke `RustEditMesh.bevel` with the extended tolerance option. */
export function kernelBevel(
  mesh: RustEditMesh,
  edges: ArrayLike<number>,
  options: KernelBevelOptions,
): KernelResult<{ readonly bevel: number; readonly corner: number }> {
  const capable: BevelCapabilityMesh = mesh;
  return capable.bevel(edges, options);
}

/** Invoke `@forgeax/modeling-kernel`'s `bakeMeshMaps` when exported by the host kernel. */
export function kernelBakeMeshMaps(
  mesh: RustEditMesh,
  options: BakeMeshMapsOptions,
): Result<BakedMeshMapSet, ModelingError> {
  const host: KernelBakeHost = modelingKernel;
  if (typeof host.bakeMeshMaps !== 'function') {
    return capabilityUnavailable('bakeMeshMaps');
  }
  const baked = host.bakeMeshMaps(mesh, options);
  return baked.ok ? ok(baked.value) : err(kernelErrorToModelingError(baked.error));
}

/** Bilinear resample via `RustImageBuffer.resize` when exported by the host kernel. */
export function kernelResizeImage(
  image: RustImageBuffer,
  width: number,
  height: number,
): Result<RustImageBuffer, ModelingError> {
  const capable: ExtendedImageBuffer = image;
  if (typeof capable.resize !== 'function') {
    return capabilityUnavailable('RustImageBuffer.resize');
  }
  const resized = capable.resize(width, height);
  return resized.ok ? ok(resized.value) : err(kernelErrorToModelingError(resized.error));
}

/** Object-space fBm via `RustImageBuffer.fbmAt` when exported by the host kernel. */
export function kernelFbmAtImage(
  image: RustImageBuffer,
  options: ImageFbmAtOptions,
): Result<RustImageBuffer, ModelingError> {
  const capable: ExtendedImageBuffer = image;
  if (typeof capable.fbmAt !== 'function') {
    return capabilityUnavailable('RustImageBuffer.fbmAt');
  }
  const res = capable.fbmAt(options);
  return res.ok ? ok(res.value) : err(kernelErrorToModelingError(res.error));
}

/** Directional projection via `RustImageBuffer.project` when exported by the host kernel. */
export function kernelProjectImage(
  image: RustImageBuffer,
  axis: readonly [number, number, number],
  bias = 0,
): Result<RustImageBuffer, ModelingError> {
  const capable: ExtendedImageBuffer = image;
  if (typeof capable.project !== 'function') {
    return capabilityUnavailable('RustImageBuffer.project');
  }
  const res = capable.project(axis, bias);
  return res.ok ? ok(res.value) : err(kernelErrorToModelingError(res.error));
}
