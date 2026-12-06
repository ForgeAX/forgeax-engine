import type { Result } from '@forgeax/engine-types';
import {
  type ComputeJobRequest,
  type ComputeJobResult,
  type ComputeOptions,
  type ComputePolicy,
  runComputeJob,
  type VoxelSign,
} from './compute/job';
import { tsProcessBackend } from './compute/process-backend';
import { type SdfData, sampleSdf } from './compute/voxel-ts';
import type { ModelingError } from './errors';
import type { Tuple3 } from './geom';
import { jobRunOptions } from './model-helpers';
import type { OpDiagnostic } from './ops';

export interface VoxelizeOptions {
  /** Grid spacing in meters. */
  readonly voxelSize: number;
  /** Narrow band half-width in voxels (>= 1) with exact distances; farther samples clamp to it. */
  readonly band: number;
  /**
   * Inside test (default 'winding': generalized winding number >= 1/2, robust to holes
   * and overlaps; 'parity': signed ray crossings voted over the three grid axes).
   */
  readonly sign?: VoxelSign;
  readonly compute?: ComputePolicy;
  /** Work units for the job (default: the session budget). */
  readonly budget?: number;
}

export interface VoxelSurfaceOptions {
  /** Relaxation sweeps of the surface vertices, each kept inside its cell (default 0). */
  readonly smooth?: number;
  /** Place cell vertices at the dual-contouring minimizer of the crossing planes, keeping edges and corners. */
  readonly sharp?: boolean;
  readonly compute?: ComputePolicy;
  readonly budget?: number;
}

export interface VoxelMeshOptions extends VoxelSurfaceOptions {
  /** Extracted distance level in meters (default 0); > 0 grows the surface (within the band). */
  readonly iso?: number;
}

interface VoxelFieldOptions extends VoxelSurfaceOptions {
  readonly voxelSize: number;
  /** Narrow band in voxels (default: what the operation needs, at least 2). */
  readonly band?: number;
  readonly sign?: VoxelSign;
}

export interface VoxelUnionOptions extends VoxelFieldOptions {
  /** Blend radius in meters of the smooth union (0: the hard union). */
  readonly radius: number;
}

export interface VoxelOffsetOptions extends VoxelFieldOptions {
  /** Offset distance in meters, outward > 0. */
  readonly distance: number;
}

export type VoxelFillOptions = VoxelFieldOptions;

export type VoxelSurfaceOperation = 'union' | 'offset' | 'fill';

/**
 * Signed distance grid from `m.voxel.fromMesh`: samples at origin + (i, j, k) *
 * voxelSize (x fastest), negative inside, exact within `band` voxels of the surface
 * and clamped beyond. It remembers the faces it was built from, so `m.voxel.toMesh`
 * can give each output face the tags and material slot of its nearest source face.
 */
export class SdfGrid implements SdfData {
  readonly origin: Tuple3;
  readonly voxelSize: number;
  readonly dims: readonly [number, number, number];
  readonly band: number;
  readonly values: Float64Array;
  readonly nearest: Int32Array;
  /** @internal FXSD bytes of the grid (job input). */
  readonly _bytes: Uint8Array;
  /** @internal FXEM snapshot of the session the grid was built from. */
  readonly _source: Uint8Array;

  /** @internal */
  constructor(data: SdfData, bytes: Uint8Array, source: Uint8Array) {
    this.origin = data.origin;
    this.voxelSize = data.voxelSize;
    this.dims = data.dims;
    this.band = data.band;
    this.values = data.values;
    this.nearest = data.nearest;
    this._bytes = bytes;
    this._source = source;
  }

  /** The grid a failed or skipped fromMesh returns. */
  static readonly empty = new SdfGrid(
    {
      origin: [0, 0, 0],
      voxelSize: 0,
      dims: [0, 0, 0],
      band: 0,
      values: new Float64Array(0),
      nearest: new Int32Array(0),
    },
    new Uint8Array(0),
    new Uint8Array(0),
  );

  get isEmpty(): boolean {
    return this.values.length === 0;
  }

  /** Trilinear distance at p (clamped to the grid box); NaN for the empty grid. */
  sample(p: Tuple3): number {
    return this.isEmpty ? Number.NaN : sampleSdf(this, p);
  }
}

/** Session facts a voxel or remesh job needs. */
export interface ProcessContext extends ComputeOptions {
  readonly policy: ComputePolicy;
  readonly tolerance: number;
  readonly faceBudget: number;
}

export function runProcessJob<K extends 'voxel' | 'remesh'>(
  request: ComputeJobRequest<K>,
  context: ProcessContext,
  options: { readonly compute?: ComputePolicy; readonly budget?: number },
): Result<ComputeJobResult<K>, ModelingError> {
  return runComputeJob(request, tsProcessBackend, jobRunOptions(context, options));
}

/** The info diagnostic every compute-job operation reports. */
export function jobDiagnostic(
  op: string,
  report: ComputeJobResult['report'],
  detail: Readonly<Record<string, unknown>>,
  metrics: Readonly<Record<string, number>> = {},
): OpDiagnostic {
  return {
    severity: 'info',
    message: `${op} ran on the ${report.backend} backend (${report.quality})`,
    detail: {
      ...detail,
      backend: report.backend,
      backendIdentity: report.backendIdentity,
      quality: report.quality,
      cacheKey: report.cacheKey,
      metrics: { ...report.metrics, ...metrics },
    },
  };
}
