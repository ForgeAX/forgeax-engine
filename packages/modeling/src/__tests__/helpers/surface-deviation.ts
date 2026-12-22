import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type KernelResult,
  type RustFfDomainOutcome,
  type RustFfErrorPayload,
  rustFfSurfaceDeviation,
} from '@forgeax/modeling-kernel';
import {
  invalidArgument,
  type ModelingError,
  type ModelingErrorCode,
  modelingError,
} from '../../errors';
import type { Tuple3 } from '../../geom';
import { kernelErrorToModelingError } from '../../mesh-store-rust';
import type { NurbsSurface } from '../../nurbs';
import type { Issue } from '../../report';

/** Target geometry compared against the measured NURBS patches. */
export type DeviationTarget =
  | { readonly points: readonly Tuple3[] }
  | {
      readonly mesh: { readonly positions: ArrayLike<number>; readonly indices: ArrayLike<number> };
    }
  | { readonly surfaces: readonly NurbsSurface[] };

/** Sampling density, optional pass tolerance and absolute-distance bands for a deviation report. */
export interface DeviationOptions {
  /** Optional maximum permitted deviation in meters; omitted means measure-only with no pass/warning verdict. */
  readonly tolerance?: number;
  /** Samples per surface parameter direction (default 24). */
  readonly samples?: number;
  /** Increasing non-negative absolute-distance limits in meters. */
  readonly bands?: readonly number[];
}

/** Closed findings emitted by a deviation report. */
export type DeviationCode = 'deviation-exceeded' | 'nothing-checked';

interface DeviationPlace {
  readonly point: Tuple3;
  readonly onSurface: Tuple3;
  readonly patch: number;
  readonly u: number;
  readonly v: number;
  readonly distance: number;
}

/** Summary statistics for one direction of a deviation measurement. */
export interface DeviationSide {
  readonly count: number;
  /** Largest unsigned deviation in meters. */
  readonly max: number;
  /** Mean unsigned deviation in meters. */
  readonly mean: number;
  /** Root-mean-square unsigned deviation in meters. */
  readonly rms: number;
  /** 95th percentile unsigned deviation in meters. */
  readonly p95: number;
  /** Smallest and largest signed distances along the measured patch normal. */
  readonly signed: readonly [number, number];
  readonly worst: DeviationPlace;
  /** Fractions of samples at or below each absolute-distance limit. */
  readonly bands: readonly { readonly limit: number; readonly share: number }[];
}

/** Bidirectional sampled deviation and optional explicit-tolerance findings. */
export interface DeviationReport {
  readonly pass?: boolean;
  readonly tolerance?: number;
  readonly toSurfaces: DeviationSide;
  readonly toTarget?: DeviationSide;
  readonly issues: readonly Issue<DeviationCode>[];
}

function invalid(expected: string, detail: Record<string, unknown> = {}) {
  return invalidArgument(expected, detail);
}

function ffErrorToModelingError(error: RustFfErrorPayload): ModelingError {
  return modelingError(
    error.code as ModelingErrorCode,
    error.expected || error.message,
    error.detail,
    error.hint ?? undefined,
  );
}

function unwrapFf<T>(res: KernelResult<RustFfDomainOutcome<T>>): Result<T, ModelingError> {
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) return err(ffErrorToModelingError(res.value.error));
  return ok(res.value.value);
}

function finiteTuple(value: unknown): value is Tuple3 {
  return (
    Array.isArray(value) &&
    value.length === 3 &&
    value.every((coordinate) => typeof coordinate === 'number' && Number.isFinite(coordinate))
  );
}

function isArrayLike(value: unknown): value is ArrayLike<number> {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { length?: unknown }).length === 'number' &&
    Number.isInteger((value as { length: number }).length) &&
    (value as { length: number }).length >= 0
  );
}

function isSurfaceShape(value: unknown): value is NurbsSurface {
  if (typeof value !== 'object' || value === null) return false;
  const s = value as Partial<NurbsSurface>;
  return Array.isArray(s.points) && Array.isArray(s.knotsU) && Array.isArray(s.knotsV);
}

function validateSurfacesShape(
  value: unknown,
  name: string,
): Result<readonly NurbsSurface[], ModelingError> {
  if (!Array.isArray(value)) return invalid(`${name} is an array of valid NURBS patches`);
  for (let index = 0; index < value.length; index++) {
    if (!isSurfaceShape(value[index]))
      return invalid('surface is a valid NURBS patch', { surface: name, index });
  }
  return ok(value as readonly NurbsSurface[]);
}

function validateMeshTarget(mesh: unknown): Result<DeviationTarget, ModelingError> {
  if (typeof mesh !== 'object' || mesh === null)
    return invalid('target mesh has finite positions and triangle indices');
  const positions = (mesh as { positions?: unknown }).positions;
  const indices = (mesh as { indices?: unknown }).indices;
  if (!isArrayLike(positions) || positions.length % 3 !== 0)
    return invalid('mesh positions are finite triples', {
      length: isArrayLike(positions) ? positions.length : undefined,
    });
  if (!isArrayLike(indices) || indices.length % 3 !== 0)
    return invalid('mesh indices contain complete triangles', {
      length: isArrayLike(indices) ? indices.length : undefined,
    });
  for (let i = 0; i < positions.length; i++) {
    const v = positions[i];
    if (typeof v !== 'number' || !Number.isFinite(v))
      return invalid('mesh positions are finite triples');
  }
  const vertexCount = positions.length / 3;
  for (let i = 0; i < indices.length; i++) {
    const v = indices[i] as number;
    if (!Number.isInteger(v) || v < 0 || v >= vertexCount)
      return invalid('mesh indices are integers within the position array', {
        at: i,
        index: v,
        vertexCount,
      });
  }
  return ok({ mesh: { positions, indices } });
}

function validateTarget(target: unknown): Result<DeviationTarget, ModelingError> {
  if (typeof target !== 'object' || target === null)
    return invalid('target has exactly one of points, mesh or surfaces');
  const input = target as Record<string, unknown>;
  const kinds = ['points', 'mesh', 'surfaces'].filter((kind) => kind in input);
  if (kinds.length !== 1) return invalid('target has exactly one of points, mesh or surfaces');
  const kind = kinds[0];
  if (kind === 'points') {
    if (!Array.isArray(input.points)) return invalid('target points are finite [x, y, z] tuples');
    for (let index = 0; index < input.points.length; index++) {
      if (!finiteTuple(input.points[index]))
        return invalid('target points are finite [x, y, z] tuples', {
          index,
          point: input.points[index],
        });
    }
    return ok({ points: input.points as readonly Tuple3[] });
  }
  if (kind === 'surfaces') {
    const surfaces = validateSurfacesShape(input.surfaces, 'target surfaces');
    return surfaces.ok ? ok({ surfaces: surfaces.value }) : surfaces;
  }
  return validateMeshTarget(input.mesh);
}

function validateBands(bands: unknown): Result<void, ModelingError> {
  if (bands === undefined) return ok(undefined);
  if (
    !Array.isArray(bands) ||
    bands.some((band) => typeof band !== 'number' || !Number.isFinite(band) || band < 0) ||
    bands.some((band, index) => index > 0 && band < (bands[index - 1] as number))
  )
    return invalid('bands are finite, non-negative and increasing', { bands });
  return ok(undefined);
}

/** Compare target samples with NURBS patches and, for meshes/surfaces, sample the reverse direction too. */
export function surfaceDeviation(
  surfaces: readonly NurbsSurface[],
  target: DeviationTarget,
  options: DeviationOptions = {},
): Result<DeviationReport, ModelingError> {
  const checkedSurfaces = validateSurfacesShape(surfaces, 'surfaces');
  if (!checkedSurfaces.ok) return checkedSurfaces;
  if (typeof options !== 'object' || options === null)
    return invalid('options are a valid deviation-options object');
  const bandsChecked = validateBands(options.bands);
  if (!bandsChecked.ok) return bandsChecked;
  const checkedTarget = validateTarget(target);
  if (!checkedTarget.ok) return checkedTarget;
  return unwrapFf(rustFfSurfaceDeviation(checkedSurfaces.value, checkedTarget.value, options));
}
