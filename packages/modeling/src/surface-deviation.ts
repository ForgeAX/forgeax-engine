import { err, ok, type Result } from '@forgeax/engine-types';
import {
  buildMedianTriangleBvh,
  type MedianTriangleBvh,
  nearestMedianDistance2,
  packedTriangleDistance2,
} from './compute/mesh-query';
import { invalidArgument, type ModelingError } from './errors';
import type { Tuple3 } from './geom';
import { cross, dot, length, sub } from './geom';
import {
  checkSurface,
  type NurbsSurface,
  type SurfaceFoot,
  surfaceDerivatives,
  surfaceDomain,
  surfaceLocator,
  surfacePoint,
} from './nurbs';
import type { Issue } from './report';

/** Target geometry compared against the measured NURBS patches. */
export type DeviationTarget =
  | { readonly points: readonly Tuple3[] }
  | {
      readonly mesh: { readonly positions: ArrayLike<number>; readonly indices: ArrayLike<number> };
    }
  | { readonly surfaces: readonly NurbsSurface[] };

/** Sampling density, pass tolerance and absolute-distance bands for a deviation report. */
export interface DeviationOptions {
  /** Maximum permitted deviation in meters (default 1e-4). */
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

/** Bidirectional sampled deviation and its tolerance findings. */
export interface DeviationReport {
  readonly pass: boolean;
  readonly tolerance: number;
  readonly toSurfaces: DeviationSide;
  readonly toTarget?: DeviationSide;
  readonly issues: readonly Issue<DeviationCode>[];
}

interface Measurement {
  readonly magnitude: number;
  readonly signed: number;
  readonly place: DeviationPlace;
}

interface ClosestSurface {
  readonly point: Tuple3;
  readonly normal: Tuple3 | undefined;
  readonly distance: number;
  readonly patch: number;
  readonly u: number;
  readonly v: number;
}

/** One measured patch prepared for many closest-point queries. */
interface Patch {
  readonly surface: NurbsSurface;
  readonly closest: (point: Tuple3) => SurfaceFoot;
  /** Bounds of the control net; the patch lies inside its hull (weights are positive). */
  readonly min: Tuple3;
  readonly max: Tuple3;
}

interface MeshTarget {
  readonly kind: 'mesh';
  readonly positions: readonly number[];
  readonly indices: readonly number[];
}

type PreparedTarget =
  | { readonly kind: 'points'; readonly points: readonly Tuple3[] }
  | MeshTarget
  | { readonly kind: 'surfaces'; readonly surfaces: readonly NurbsSurface[] };

function invalid(expected: string, detail: Record<string, unknown> = {}) {
  return invalidArgument(expected, detail);
}

function finiteTuple(value: unknown): value is Tuple3 {
  return (
    Array.isArray(value) &&
    value.length === 3 &&
    value.every((coordinate) => typeof coordinate === 'number' && Number.isFinite(coordinate))
  );
}

function safeCheckSurface(surface: unknown): Result<NurbsSurface, ModelingError> {
  if (typeof surface !== 'object' || surface === null)
    return invalid('surface is a valid NURBS patch');
  try {
    return checkSurface(surface as NurbsSurface);
  } catch {
    return invalid('surface is a valid NURBS patch');
  }
}

function checkedSurfaces(
  value: unknown,
  name: string,
): Result<readonly NurbsSurface[], ModelingError> {
  if (!Array.isArray(value)) return invalid(`${name} is an array of valid NURBS patches`);
  for (const [index, surface] of value.entries()) {
    const checked = safeCheckSurface(surface);
    if (!checked.ok)
      return err({
        ...checked.error,
        detail: { ...checked.error.detail, surface: name, index },
      });
  }
  return ok(value as readonly NurbsSurface[]);
}

function pointAt(positions: readonly number[], index: number): Tuple3 {
  return [
    positions[3 * index] as number,
    positions[3 * index + 1] as number,
    positions[3 * index + 2] as number,
  ];
}

function prepareTarget(target: unknown): Result<PreparedTarget, ModelingError> {
  if (typeof target !== 'object' || target === null)
    return invalid('target has exactly one of points, mesh or surfaces');
  const input = target as Record<string, unknown>;
  const kinds = ['points', 'mesh', 'surfaces'].filter((kind) => kind in input);
  if (kinds.length !== 1) return invalid('target has exactly one of points, mesh or surfaces');
  const kind = kinds[0];
  if (kind === 'points') {
    if (!Array.isArray(input.points)) return invalid('target points are finite [x, y, z] tuples');
    const points: Tuple3[] = [];
    for (const [index, point] of input.points.entries()) {
      if (!finiteTuple(point))
        return invalid('target points are finite [x, y, z] tuples', { index, point });
      points.push([point[0], point[1], point[2]]);
    }
    return ok({ kind, points });
  }
  if (kind === 'surfaces') {
    const surfaces = checkedSurfaces(input.surfaces, 'target surfaces');
    if (!surfaces.ok) return surfaces;
    return ok({ kind, surfaces: surfaces.value });
  }

  const mesh = input.mesh;
  if (typeof mesh !== 'object' || mesh === null)
    return invalid('target mesh has finite positions and triangle indices');
  const positions = (mesh as { positions?: unknown }).positions;
  const indices = (mesh as { indices?: unknown }).indices;
  const isArrayLike = (value: unknown): value is ArrayLike<number> =>
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { length?: unknown }).length === 'number' &&
    Number.isInteger((value as { length: number }).length) &&
    (value as { length: number }).length >= 0;
  if (!isArrayLike(positions) || positions.length % 3 !== 0)
    return invalid('mesh positions are finite triples', {
      length: isArrayLike(positions) ? positions.length : undefined,
    });
  if (!isArrayLike(indices) || indices.length % 3 !== 0)
    return invalid('mesh indices contain complete triangles', {
      length: isArrayLike(indices) ? indices.length : undefined,
    });
  const values = Array.from({ length: positions.length }, (_, index) => positions[index] as number);
  if (!values.every((value) => typeof value === 'number' && Number.isFinite(value)))
    return invalid('mesh positions are finite triples');
  const vertexCount = positions.length / 3;
  const indexValues: number[] = [];
  for (let index = 0; index < indices.length; index++) {
    const value = indices[index] as number;
    if (!Number.isInteger(value) || value < 0 || value >= vertexCount)
      return invalid('mesh indices are integers within the position array', {
        at: index,
        index: value,
        vertexCount,
      });
    indexValues.push(value);
  }
  return ok({ kind: 'mesh', positions: values, indices: indexValues });
}

function squaredDistance(a: Tuple3, b: Tuple3): number {
  const x = a[0] - b[0];
  const y = a[1] - b[1];
  const z = a[2] - b[2];
  return x * x + y * y + z * z;
}

function pointBoxDistanceSquared(point: Tuple3, min: Tuple3, max: Tuple3): number {
  let distanceSquared = 0;
  for (let axis = 0; axis < 3; axis++) {
    const coordinate = point[axis] as number;
    const delta =
      coordinate < (min[axis] as number)
        ? (min[axis] as number) - coordinate
        : coordinate > (max[axis] as number)
          ? coordinate - (max[axis] as number)
          : 0;
    distanceSquared += delta * delta;
  }
  return distanceSquared;
}

function closestOnMesh(
  p: Tuple3,
  mesh: MeshTarget,
  tree: MedianTriangleBvh,
  out: Float64Array,
): { point: Tuple3; distance: number } | undefined {
  const { positions: v, indices } = mesh;
  let closest: Tuple3 | undefined;
  const distance = nearestMedianDistance2(tree, p, (t, best) => {
    const a = 3 * (indices[3 * t] as number),
      b = 3 * (indices[3 * t + 1] as number),
      c = 3 * (indices[3 * t + 2] as number);
    const d = packedTriangleDistance2(v, a, b, c, p[0], p[1], p[2], out, true);
    if (d < best) closest = [out[0] as number, out[1] as number, out[2] as number];
    return d;
  });
  return closest === undefined ? undefined : { point: closest, distance: Math.sqrt(distance) };
}

function normalFromDerivatives(derivatives: Tuple3[][]): Tuple3 | undefined {
  const su = (derivatives[1] as Tuple3[])[0] as Tuple3;
  const sv = (derivatives[0] as Tuple3[])[1] as Tuple3;
  const product = cross(su, sv);
  const magnitude = length(product);
  return magnitude > 0 && Number.isFinite(magnitude)
    ? [product[0] / magnitude, product[1] / magnitude, product[2] / magnitude]
    : undefined;
}

function signedDistance(
  point: Tuple3,
  foot: Tuple3,
  distance: number,
  normal: Tuple3 | undefined,
): number {
  if (distance === 0 || normal === undefined) return distance;
  return (dot(sub(point, foot), normal) < 0 ? -1 : 1) * distance;
}

function patchOf(surface: NurbsSurface): Patch {
  const min: Tuple3 = [Infinity, Infinity, Infinity];
  const max: Tuple3 = [-Infinity, -Infinity, -Infinity];
  for (const row of surface.points) {
    for (const point of row) {
      for (let axis = 0; axis < 3; axis++) {
        min[axis] = Math.min(min[axis] as number, point[axis] as number);
        max[axis] = Math.max(max[axis] as number, point[axis] as number);
      }
    }
  }
  return { surface, closest: surfaceLocator(surface), min, max };
}

/** The locator's foot point, then damped Gauss-Newton steps that only ever shorten the distance. */
function closestOnPatch(patch: Patch, point: Tuple3): Omit<ClosestSurface, 'patch'> {
  const { surface } = patch;
  const initial = patch.closest(point);
  const [[u0, u1], [v0, v1]] = surfaceDomain(surface);
  let u = initial.u;
  let v = initial.v;
  let foot = initial.point;
  let bestSquared = squaredDistance(point, foot);
  for (let iteration = 0; iteration < 40; iteration++) {
    const derivatives = surfaceDerivatives(surface, u, v, 1);
    const su = (derivatives[1] as Tuple3[])[0] as Tuple3;
    const sv = (derivatives[0] as Tuple3[])[1] as Tuple3;
    const residual = sub(foot, point);
    const a = dot(su, su);
    const b = dot(su, sv);
    const c = dot(sv, sv);
    const determinant = a * c - b * b;
    if (!(determinant > 0) || !Number.isFinite(determinant)) break;
    const ru = dot(su, residual);
    const rv = dot(sv, residual);
    const du = (c * ru - b * rv) / determinant;
    const dv = (a * rv - b * ru) / determinant;
    // The locator has converged: the step is below the parameter resolution.
    if (Math.abs(du) <= 1e-13 * (u1 - u0) && Math.abs(dv) <= 1e-13 * (v1 - v0)) break;
    let accepted = false;
    for (let scale = 1; scale >= 1 / 1024; scale /= 2) {
      const candidateU = Math.min(u1, Math.max(u0, u - scale * du));
      const candidateV = Math.min(v1, Math.max(v0, v - scale * dv));
      if (candidateU === u && candidateV === v) continue;
      const candidate = surfacePoint(surface, candidateU, candidateV);
      const candidateSquared = squaredDistance(point, candidate);
      if (candidateSquared < bestSquared) {
        u = candidateU;
        v = candidateV;
        foot = candidate;
        bestSquared = candidateSquared;
        accepted = true;
        break;
      }
    }
    if (!accepted) break;
  }
  const derivatives = surfaceDerivatives(surface, u, v, 1);
  return {
    point: foot,
    normal: normalFromDerivatives(derivatives),
    distance: Math.sqrt(bestSquared),
    u,
    v,
  };
}

/** The nearest patch; a patch whose control-net bounds are no closer than the best foot is skipped. */
function closestOnPatches(patches: readonly Patch[], point: Tuple3): ClosestSurface | undefined {
  let best: ClosestSurface | undefined;
  for (let index = 0; index < patches.length; index++) {
    const patch = patches[index] as Patch;
    if (
      best !== undefined &&
      pointBoxDistanceSquared(point, patch.min, patch.max) >= best.distance * best.distance
    )
      continue;
    const hit = closestOnPatch(patch, point);
    if (best === undefined || hit.distance < best.distance) best = { ...hit, patch: index };
  }
  return best;
}

function surfaceSamples(
  surfaces: readonly NurbsSurface[],
  samples: number,
): { point: Tuple3; patch: number; u: number; v: number; normal: Tuple3 | undefined }[] {
  const output: {
    point: Tuple3;
    patch: number;
    u: number;
    v: number;
    normal: Tuple3 | undefined;
  }[] = [];
  for (let patch = 0; patch < surfaces.length; patch++) {
    const surface = surfaces[patch] as NurbsSurface;
    const [[u0, u1], [v0, v1]] = surfaceDomain(surface);
    for (let i = 0; i < samples; i++) {
      const u = u0 + ((u1 - u0) * i) / (samples - 1);
      for (let j = 0; j < samples; j++) {
        const v = v0 + ((v1 - v0) * j) / (samples - 1);
        const derivatives = surfaceDerivatives(surface, u, v, 1);
        output.push({
          point: (derivatives[0] as Tuple3[])[0] as Tuple3,
          patch,
          u,
          v,
          normal: normalFromDerivatives(derivatives),
        });
      }
    }
  }
  return output;
}

function sideOf(
  measurements: readonly Measurement[],
  bandLimits: readonly number[],
): DeviationSide {
  if (measurements.length === 0) {
    return {
      count: 0,
      max: 0,
      mean: 0,
      rms: 0,
      p95: 0,
      signed: [0, 0],
      worst: { point: [0, 0, 0], onSurface: [0, 0, 0], patch: -1, u: 0, v: 0, distance: 0 },
      bands: bandLimits.map((limit) => ({ limit, share: 0 })),
    };
  }
  let sum = 0;
  let squares = 0;
  let low = Infinity;
  let high = -Infinity;
  let worst = measurements[0] as Measurement;
  for (const measurement of measurements) {
    sum += measurement.magnitude;
    squares += measurement.magnitude * measurement.magnitude;
    low = Math.min(low, measurement.signed);
    high = Math.max(high, measurement.signed);
    if (measurement.magnitude > worst.magnitude) worst = measurement;
  }
  const sorted = measurements.map((measurement) => measurement.magnitude).sort((a, b) => a - b);
  const max = sorted[sorted.length - 1] as number;
  return {
    count: measurements.length,
    max,
    mean: sum / measurements.length,
    rms: Math.sqrt(squares / measurements.length),
    p95: sorted[Math.max(0, Math.ceil(0.95 * sorted.length) - 1)] as number,
    signed: [low, high],
    worst: worst.place,
    bands: bandLimits.map((limit) => ({
      limit,
      share:
        measurements.filter((measurement) => measurement.magnitude <= limit).length /
        measurements.length,
    })),
  };
}

function record(
  point: Tuple3,
  foot: Tuple3,
  normal: Tuple3 | undefined,
  distance: number,
  patch: number,
  u: number,
  v: number,
): Measurement {
  const signed = signedDistance(point, foot, distance, normal);
  return {
    magnitude: distance,
    signed,
    place: { point, onSurface: foot, patch, u, v, distance: signed },
  };
}

/** Compare target samples with NURBS patches and, for meshes/surfaces, sample the reverse direction too. */
export function surfaceDeviation(
  surfaces: readonly NurbsSurface[],
  target: DeviationTarget,
  options: DeviationOptions = {},
): Result<DeviationReport, ModelingError> {
  const checked = checkedSurfaces(surfaces, 'surfaces');
  if (!checked.ok) return checked;
  if (typeof options !== 'object' || options === null)
    return invalid('options are a valid deviation-options object');
  const tolerance = options.tolerance ?? 1e-4;
  if (!(typeof tolerance === 'number' && Number.isFinite(tolerance) && tolerance > 0))
    return invalid('tolerance is finite and positive', { tolerance });
  const samples = options.samples ?? 24;
  if (!Number.isInteger(samples) || samples < 2)
    return invalid('samples is an integer >= 2', { samples });
  const bands = options.bands ?? [tolerance / 4, tolerance / 2, tolerance, 2 * tolerance];
  if (
    !Array.isArray(bands) ||
    bands.some((band) => typeof band !== 'number' || !Number.isFinite(band) || band < 0) ||
    bands.some((band, index) => index > 0 && band < (bands[index - 1] as number))
  )
    return invalid('bands are finite, non-negative and increasing', { bands });
  const prepared = prepareTarget(target);
  if (!prepared.ok) return prepared;
  const targetData = prepared.value;
  const inputSurfaces = checked.value;
  const inputPatches = inputSurfaces.map(patchOf);
  const bandLimits = bands as readonly number[];
  const toSurfaces: Measurement[] = [];
  const measure = (point: Tuple3) => {
    const hit = closestOnPatches(inputPatches, point);
    if (hit !== undefined)
      toSurfaces.push(record(point, hit.point, hit.normal, hit.distance, hit.patch, hit.u, hit.v));
  };
  if (targetData.kind === 'mesh') {
    const { positions, indices } = targetData;
    for (let i = 0; i < positions.length; i += 3) measure(pointAt(positions, i / 3));
    for (let i = 0; i < indices.length; i += 3) {
      const center: Tuple3 = [0, 0, 0],
        a = 3 * (indices[i] as number),
        b = 3 * (indices[i + 1] as number),
        c = 3 * (indices[i + 2] as number);
      for (let k = 0; k < 3; k++)
        center[k] =
          ((positions[a + k] as number) +
            (positions[b + k] as number) +
            (positions[c + k] as number)) /
          3;
      measure(center);
    }
  } else if (targetData.kind === 'surfaces') {
    for (const { point } of surfaceSamples(targetData.surfaces, samples)) measure(point);
  } else for (const point of targetData.points) measure(point);

  let toTargetMeasurements: Measurement[] | undefined;
  if (targetData.kind === 'mesh' && targetData.indices.length > 0) {
    const tree = buildMedianTriangleBvh(targetData.positions, targetData.indices, 8, 'box');
    const foot = new Float64Array(6);
    toTargetMeasurements = [];
    for (const sample of surfaceSamples(inputSurfaces, samples)) {
      const hit = closestOnMesh(sample.point, targetData, tree, foot);
      if (hit !== undefined)
        toTargetMeasurements.push(
          record(
            sample.point,
            hit.point,
            sample.normal,
            hit.distance,
            sample.patch,
            sample.u,
            sample.v,
          ),
        );
    }
  } else if (targetData.kind === 'surfaces' && targetData.surfaces.length > 0) {
    toTargetMeasurements = [];
    const targetPatches = targetData.surfaces.map(patchOf);
    for (const sample of surfaceSamples(inputSurfaces, samples)) {
      const hit = closestOnPatches(targetPatches, sample.point);
      if (hit !== undefined)
        toTargetMeasurements.push(
          record(sample.point, hit.point, hit.normal, hit.distance, hit.patch, hit.u, hit.v),
        );
    }
  }

  const forward = sideOf(toSurfaces, bandLimits);
  const reverse =
    toTargetMeasurements === undefined ? undefined : sideOf(toTargetMeasurements, bandLimits);
  const measured = [forward, ...(reverse === undefined ? [] : [reverse])].filter(
    (side) => side.count > 0,
  );
  const pass = measured.length > 0 && measured.every((side) => side.max <= tolerance);
  const issues: Issue<DeviationCode>[] = [];
  const addExceeded = (side: 'toSurfaces' | 'toTarget', value: DeviationSide) => {
    if (value.count > 0 && value.max > tolerance)
      issues.push({
        code: 'deviation-exceeded',
        severity: 'warn',
        detail: {
          side,
          max: value.max,
          tolerance,
          point: value.worst.point,
          patch: value.worst.patch,
          u: value.worst.u,
          v: value.worst.v,
        },
      });
  };
  addExceeded('toSurfaces', forward);
  if (reverse !== undefined) addExceeded('toTarget', reverse);
  if (measured.length === 0)
    issues.push({
      code: 'nothing-checked',
      severity: 'warn',
      detail: { subject: '', reason: 'no NURBS patches or target samples to compare' },
    });
  return ok({
    pass,
    tolerance,
    toSurfaces: forward,
    ...(reverse === undefined ? {} : { toTarget: reverse }),
    issues,
  });
}
