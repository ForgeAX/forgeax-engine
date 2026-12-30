/**
 * Pure TypeScript validators and immutable typed payloads for deform, refinement,
 * remesh, voxel, pipe-network, and strand operations (`D01-D09`, `D15`).
 *
 * Zero WASM imports and zero ambient `Math.hypot` / `Math.cos` / `Math.sin` calls.
 */

import { err, ok, type Result } from '@forgeax/engine-types';
import { hypot3 } from '../dmath';
import { type ModelingError, modelingError } from '../errors';
import type {
  BendOptions,
  CageOptions,
  Falloff,
  FalloffCurve,
  FalloffDistance,
  LatticeOptions,
  PipeBendOptions,
  PipeNetworkOptions,
  PipeWeldOptions,
  PreserveLevel,
  PreserveOptions,
  RemeshOptions,
  SimplifyOptions,
  SmoothOptions,
  SpherizeOptions,
  StrandsOptions,
  TaperOptions,
  TilingOptions,
  TwistOptions,
} from '../model-op-types';
import {
  isValidVec3,
  validateCount,
  validateNonNegativeFinite,
  validatePositiveFinite,
} from './profile-validation';
import type { Vec3 } from './types';

export type AxisName = 'x' | 'y' | 'z';
export type SignedAxisName = '+x' | '-x' | '+y' | '-y' | '+z' | '-z';
export type ConstraintCode = 0 | 1 | 2;
export type ShrinkwrapMode = 'nearest' | 'project-dir' | 'project-normal';
export type SubdivisionSchemeName = 'catmullClark' | 'simple';
export type SubdivisionBoundaryName = 'edgeOnly' | 'edgeAndCorner';
export type QuadricName = 'plane' | 'volume' | 'attribute';
export type VoxelSignName = 'parity' | 'winding';

export const DEFAULT_TOLERANCE = 1e-5;
export const DEFAULT_MAX_STRANDS = 512;
export const DEFAULT_MAX_PIPE_RING = 64;
export const DEFAULT_MAX_PIPE_STRUT = 64;
export const DEFAULT_MAX_PIPE_LEVELS = 3;
export const DEFAULT_MAX_LATTICE_RES = 16;
export const DEFAULT_MAX_SUBDIV_LEVELS = 6;
export const DEFAULT_MAX_SMOOTH_ITERATIONS = 1000;
export const DEFAULT_MAX_IMPLICIT_ITERATIONS = 100;
export const DEFAULT_MAX_ARAP_ITERATIONS = 200;
export const DEFAULT_MAX_REMESH_ITERATIONS = 100;
export const DEFAULT_MAX_SDF_SAMPLES = 1 << 24;

const VALID_AXES: ReadonlySet<string> = new Set(['x', 'y', 'z']);
const VALID_SIGNED_AXES: ReadonlySet<string> = new Set(['+x', '-x', '+y', '-y', '+z', '-z']);
const VALID_FALLOFF_CURVES: ReadonlySet<string> = new Set([
  'smooth',
  'linear',
  'sharp',
  'constant',
]);
const VALID_FALLOFF_DISTANCES: ReadonlySet<string> = new Set(['euclidean', 'connected']);
const VALID_QUADRICS: ReadonlySet<string> = new Set(['plane', 'volume', 'attribute']);

export interface ValidatedBudget {
  readonly faceBudget?: number;
  readonly workBudget: number;
  readonly cancelled: boolean;
}

export interface ValidatedPreserveConstraints {
  readonly boundary: ConstraintCode;
  readonly sharp: ConstraintCode;
  readonly seam: ConstraintCode;
  readonly material: ConstraintCode;
  readonly label: ConstraintCode;
  /** Packed 2-bit-per-class ABI mask: boundary | sharp<<2 | seam<<4 | material<<6 | label<<8. */
  readonly mask: number;
}

export interface ValidatedFalloff {
  readonly radius: number;
  readonly curve: FalloffCurve;
  readonly distance: FalloffDistance;
}

export interface ValidatedBendPayload {
  readonly axis: AxisName;
  readonly toward: SignedAxisName;
  readonly angleDeg: number;
  readonly range?: readonly [number, number];
  readonly origin?: Vec3;
  readonly tolerance: number;
}

export interface ValidatedTwistPayload {
  readonly axis: AxisName;
  readonly angleDeg: number;
  readonly range?: readonly [number, number];
  readonly origin?: Vec3;
  readonly tolerance: number;
}

export interface ValidatedTaperPayload {
  readonly axis: AxisName;
  readonly factor: number;
  readonly axesMask: number;
  readonly range?: readonly [number, number];
  readonly origin?: Vec3;
  readonly tolerance: number;
}

export interface ValidatedSpherizePayload {
  readonly factor: number;
  readonly center?: Vec3;
  readonly radii?: Vec3;
  readonly falloff?: ValidatedFalloff;
  readonly tolerance: number;
}

export interface ValidatedLatticePayload {
  readonly resolution: readonly [number, number, number];
  readonly bounds?: { readonly min: Vec3; readonly max: Vec3 };
  readonly offsets: readonly {
    readonly index: readonly [number, number, number];
    readonly offset: Vec3;
  }[];
  readonly tolerance: number;
}

export interface ValidatedCagePayload {
  readonly points: readonly Vec3[];
  readonly deformed: readonly Vec3[];
  readonly faces: readonly (readonly number[])[];
  readonly tolerance: number;
}

export interface ValidatedCurveDeformPayload {
  readonly points: readonly Vec3[];
  readonly axis: AxisName;
  readonly origin?: Vec3;
  readonly stretch: boolean;
  readonly tolerance: number;
}

export interface DraftInput {
  readonly direction: Vec3;
  readonly angleDeg: number;
  readonly tolerance?: number;
}

export interface ValidatedDraftPayload {
  readonly direction: Vec3;
  readonly angleDeg: number;
  readonly tolerance: number;
}

export interface ValidatedSmoothPayload {
  readonly iterations: number;
  readonly lambda: number;
  readonly mu: number;
  readonly pinBoundary: boolean;
  readonly pinSharp: boolean;
  readonly tolerance: number;
}

export interface ImplicitSmoothInput {
  readonly lambda: number;
  readonly iterations?: number;
  readonly pinBoundary?: boolean;
  readonly pinSharp?: boolean;
  readonly preserveVolume?: boolean;
  readonly solverTolerance?: number;
  readonly solverMaxIterations?: number;
  readonly tolerance?: number;
}

export interface ValidatedImplicitSmoothPayload {
  readonly lambda: number;
  readonly iterations: number;
  readonly pinBoundary: boolean;
  readonly pinSharp: boolean;
  readonly preserveVolume: boolean;
  readonly solverTolerance: number;
  readonly solverMaxIterations?: number;
  readonly tolerance: number;
}

export interface ArapInput {
  readonly iterations?: number;
  readonly pinBoundary?: boolean;
  readonly pinSharp?: boolean;
  readonly solverTolerance?: number;
  readonly solverMaxIterations?: number;
  readonly tolerance?: number;
}

export interface ValidatedArapPayload {
  readonly iterations: number;
  readonly pinBoundary: boolean;
  readonly pinSharp: boolean;
  readonly solverTolerance: number;
  readonly solverMaxIterations?: number;
  readonly tolerance: number;
}

export interface ShrinkwrapInput {
  readonly mode?: ShrinkwrapMode;
  readonly direction?: Vec3;
  readonly offset?: number;
  readonly maxDistance?: number;
  readonly falloff?: Falloff;
  readonly tolerance?: number;
}

export interface ValidatedShrinkwrapPayload {
  readonly mode: 0 | 1 | 2;
  readonly direction: Vec3;
  readonly offset: number;
  readonly maxDistance: number;
  readonly falloff?: ValidatedFalloff;
  readonly tolerance: number;
}

export interface SubdivideInput {
  readonly levels: number;
  readonly scheme?: SubdivisionSchemeName;
  readonly boundary?: SubdivisionBoundaryName;
  readonly creaseSharpness?: number;
  readonly tolerance?: number;
}

export interface ValidatedSubdividePayload {
  readonly levels: number;
  readonly scheme: SubdivisionSchemeName;
  readonly boundary: SubdivisionBoundaryName;
  readonly creaseSharpness: number;
  readonly tolerance: number;
}

export interface SubdLimitInput {
  readonly boundary?: SubdivisionBoundaryName;
  readonly creaseSharpness?: number;
}

export interface ValidatedSubdLimitPayload {
  readonly boundary: SubdivisionBoundaryName;
  readonly creaseSharpness: number;
}

export interface ValidatedSimplifyPayload {
  readonly targetTriangles?: number;
  readonly maxError?: number;
  readonly quadric: QuadricName;
  readonly clearance?: number;
  readonly maxAspect?: number;
  readonly maxValence?: number;
  readonly silhouetteWeight: number;
  readonly preserve: ValidatedPreserveConstraints;
  readonly workBudget: number;
}

export interface ValidatedRemeshPayload {
  readonly targetEdgeLength: number;
  readonly iterations: number;
  readonly smoothing: number;
  readonly clearance?: number;
  readonly adaptive?: { readonly error: number; readonly minEdge: number };
  readonly anisotropy?: number;
  readonly preserve: ValidatedPreserveConstraints;
  readonly workBudget: number;
}

export interface ValidatedTilingPayload {
  readonly maxAspect: number;
  readonly maxError: number;
  readonly iterations: number;
  readonly clearance?: number;
  readonly preserve: ValidatedPreserveConstraints;
  readonly workBudget: number;
}

export interface VoxelInput {
  readonly voxelSize: number;
  readonly band?: number;
  readonly sign?: VoxelSignName;
  readonly union?: boolean;
  readonly smoothRadius?: number;
  readonly margin?: number;
  readonly iso?: number;
  readonly smoothIterations?: number;
  readonly sharp?: boolean;
  readonly workBudget?: number;
}

export interface ValidatedVoxelPayload {
  readonly voxelSize: number;
  readonly band: number;
  readonly sign: VoxelSignName;
  readonly union: boolean;
  readonly smoothRadius: number;
  readonly margin: number;
  readonly iso: number;
  readonly smoothIterations: number;
  readonly sharp: boolean;
  readonly workBudget: number;
}

export interface ValidatedPipeNetworkPayload {
  readonly nodes: readonly Vec3[];
  readonly edges: readonly (readonly [number, number])[];
  readonly radius: number;
  readonly nodeRadius?: readonly number[];
  readonly edgeRadius?: readonly (number | readonly [number, number])[];
  readonly ringSegments: number;
  readonly strutSegments: number;
  readonly levels?: number;
  readonly weld?: PipeWeldOptions;
  readonly bend?: PipeBendOptions;
  readonly faceBudget: number;
  readonly workBudget: number;
  readonly tolerance: number;
}

export interface ValidatedStrandsPayload {
  readonly count: number;
  readonly rootFaces: number;
  readonly path: readonly Vec3[];
  readonly comb: Vec3;
  readonly combFrame: 'surface' | 'world';
  readonly scale: readonly number[];
  readonly varyLength: readonly [number, number];
  readonly varyTurn: number;
  readonly seed: number;
  readonly faceBudget?: number;
  readonly workBudget: number;
  readonly tolerance: number;
}

export interface BudgetInput {
  readonly faceBudget?: number;
  readonly workBudget?: number;
  readonly cancelled?: boolean;
}

function freezeVec3(v: Vec3): Vec3 {
  return Object.freeze([v[0], v[1], v[2]] as const);
}

function invalid(expected: string, detail?: Readonly<Record<string, unknown>>) {
  return err(modelingError('model-invalid-argument', expected, detail));
}

function checkTolerance(tol: number | undefined): Result<number, ModelingError> {
  const value = tol ?? DEFAULT_TOLERANCE;
  return validateNonNegativeFinite('tolerance', value);
}

function checkRange(
  range: readonly [number, number] | undefined,
): Result<readonly [number, number] | undefined, ModelingError> {
  if (range === undefined) return ok(undefined);
  if (
    !Array.isArray(range) ||
    range.length !== 2 ||
    typeof range[0] !== 'number' ||
    typeof range[1] !== 'number' ||
    !Number.isFinite(range[0]) ||
    !Number.isFinite(range[1]) ||
    range[1] <= range[0]
  ) {
    return invalid('range must be [start, end] with finite numbers and start < end', { range });
  }
  return ok(Object.freeze([range[0], range[1]] as const));
}

function levelToCode(level: PreserveLevel | undefined): Result<ConstraintCode, ModelingError> {
  if (level === undefined || level === true) return ok(1);
  if (level === false) return ok(0);
  if (level === 'pin') return ok(2);
  return invalid("preserve level must be boolean or 'pin'", { level });
}

export function validateBudgetOptions(opts?: BudgetInput): Result<ValidatedBudget, ModelingError> {
  if (opts?.cancelled === true) {
    return err(modelingError('model-cancelled', 'operation was cancelled before dispatch'));
  }
  let faceBudget: number | undefined;
  if (opts?.faceBudget !== undefined) {
    const checked = validateCount('faceBudget', opts.faceBudget, 1, Number.MAX_SAFE_INTEGER);
    if (!checked.ok) return checked;
    faceBudget = checked.value;
  }
  const workBudget = opts?.workBudget ?? Number.POSITIVE_INFINITY;
  if (typeof workBudget !== 'number' || Number.isNaN(workBudget) || workBudget <= 0) {
    return invalid('workBudget must be > 0 (finite or Infinity)', { workBudget });
  }
  return ok(
    Object.freeze({
      ...(faceBudget === undefined ? {} : { faceBudget }),
      workBudget,
      cancelled: false,
    }),
  );
}

export function validatePreserveConstraints(
  preserve?: PreserveOptions,
): Result<ValidatedPreserveConstraints, ModelingError> {
  const b = levelToCode(preserve?.boundaries);
  if (!b.ok) return b;
  const s = levelToCode(preserve?.sharp);
  if (!s.ok) return s;
  const uv = levelToCode(preserve?.uvSeams);
  if (!uv.ok) return uv;
  const mat = levelToCode(preserve?.materials);
  if (!mat.ok) return mat;
  const lbl = levelToCode(preserve?.labels);
  if (!lbl.ok) return lbl;
  const mask = b.value | (s.value << 2) | (uv.value << 4) | (mat.value << 6) | (lbl.value << 8);
  return ok(
    Object.freeze({
      boundary: b.value,
      sharp: s.value,
      seam: uv.value,
      material: mat.value,
      label: lbl.value,
      mask,
    }),
  );
}

export function validateFalloff(
  falloff: Falloff | undefined,
): Result<ValidatedFalloff | undefined, ModelingError> {
  if (falloff === undefined) return ok(undefined);
  const r = validatePositiveFinite('falloff.radius', falloff.radius);
  if (!r.ok) return r;
  const curve = falloff.curve ?? 'smooth';
  if (!VALID_FALLOFF_CURVES.has(curve)) {
    return invalid("falloff.curve must be 'smooth', 'linear', 'sharp', or 'constant'", { curve });
  }
  const distance = falloff.distance ?? 'euclidean';
  if (!VALID_FALLOFF_DISTANCES.has(distance)) {
    return invalid("falloff.distance must be 'euclidean' or 'connected'", { distance });
  }
  return ok(Object.freeze({ radius: r.value, curve, distance }));
}

export function validateBendOptions(
  opts: BendOptions & { readonly tolerance?: number },
): Result<ValidatedBendPayload, ModelingError> {
  if (!VALID_AXES.has(opts.axis))
    return invalid("axis must be 'x', 'y', or 'z'", { axis: opts.axis });
  if (!VALID_SIGNED_AXES.has(opts.toward)) {
    return invalid("toward must be '+x', '-x', '+y', '-y', '+z', or '-z'", { toward: opts.toward });
  }
  if (opts.toward[1] === opts.axis) {
    return invalid('toward must be perpendicular to axis', {
      axis: opts.axis,
      toward: opts.toward,
    });
  }
  if (
    typeof opts.angle !== 'number' ||
    !Number.isFinite(opts.angle) ||
    opts.angle === 0 ||
    Math.abs(opts.angle) > 360
  ) {
    return invalid('angle must be non-zero within [-360, 360] degrees', { angle: opts.angle });
  }
  const range = checkRange(opts.range);
  if (!range.ok) return range;
  if (opts.origin !== undefined && !isValidVec3(opts.origin)) {
    return invalid('origin must be a finite Vec3', { origin: opts.origin });
  }
  const tol = checkTolerance(opts.tolerance);
  if (!tol.ok) return tol;
  return ok(
    Object.freeze({
      axis: opts.axis,
      toward: opts.toward,
      angleDeg: opts.angle,
      ...(range.value === undefined ? {} : { range: range.value }),
      ...(opts.origin === undefined ? {} : { origin: freezeVec3(opts.origin) }),
      tolerance: tol.value,
    }),
  );
}

export function validateTwistOptions(
  opts: TwistOptions & { readonly tolerance?: number },
): Result<ValidatedTwistPayload, ModelingError> {
  if (!VALID_AXES.has(opts.axis))
    return invalid("axis must be 'x', 'y', or 'z'", { axis: opts.axis });
  if (typeof opts.angle !== 'number' || !Number.isFinite(opts.angle) || opts.angle === 0) {
    return invalid('angle must be finite and non-zero', { angle: opts.angle });
  }
  const range = checkRange(opts.range);
  if (!range.ok) return range;
  if (opts.origin !== undefined && !isValidVec3(opts.origin)) {
    return invalid('origin must be a finite Vec3', { origin: opts.origin });
  }
  const tol = checkTolerance(opts.tolerance);
  if (!tol.ok) return tol;
  return ok(
    Object.freeze({
      axis: opts.axis,
      angleDeg: opts.angle,
      ...(range.value === undefined ? {} : { range: range.value }),
      ...(opts.origin === undefined ? {} : { origin: freezeVec3(opts.origin) }),
      tolerance: tol.value,
    }),
  );
}

function resolveTaperMask(
  axis: AxisName,
  axes: readonly AxisName[] | undefined,
): Result<number, ModelingError> {
  const axisBit = axis === 'x' ? 1 : axis === 'y' ? 2 : 4;
  if (axes === undefined) return ok(0b111 & ~axisBit);
  if (!Array.isArray(axes) || axes.length === 0) {
    return invalid('axes must list at least one perpendicular axis', { axes });
  }
  let mask = 0;
  for (const a of axes) {
    if (!VALID_AXES.has(a) || a === axis) {
      return invalid('axes entries must be perpendicular to axis', { axis, axes });
    }
    mask |= a === 'x' ? 1 : a === 'y' ? 2 : 4;
  }
  return ok(mask);
}

export function validateTaperOptions(
  opts: TaperOptions & { readonly tolerance?: number },
): Result<ValidatedTaperPayload, ModelingError> {
  if (!VALID_AXES.has(opts.axis))
    return invalid("axis must be 'x', 'y', or 'z'", { axis: opts.axis });
  if (
    typeof opts.factor !== 'number' ||
    !Number.isFinite(opts.factor) ||
    opts.factor <= 0 ||
    opts.factor === 1
  ) {
    return invalid('factor must be finite, > 0, and not equal to 1', { factor: opts.factor });
  }
  const maskRes = resolveTaperMask(opts.axis, opts.axes);
  if (!maskRes.ok) return maskRes;
  const range = checkRange(opts.range);
  if (!range.ok) return range;
  if (opts.origin !== undefined && !isValidVec3(opts.origin)) {
    return invalid('origin must be a finite Vec3', { origin: opts.origin });
  }
  const tol = checkTolerance(opts.tolerance);
  if (!tol.ok) return tol;
  return ok(
    Object.freeze({
      axis: opts.axis,
      factor: opts.factor,
      axesMask: maskRes.value,
      ...(range.value === undefined ? {} : { range: range.value }),
      ...(opts.origin === undefined ? {} : { origin: freezeVec3(opts.origin) }),
      tolerance: tol.value,
    }),
  );
}

export function validateSpherizeOptions(
  opts: SpherizeOptions & { readonly tolerance?: number },
): Result<ValidatedSpherizePayload, ModelingError> {
  if (typeof opts.factor !== 'number' || !Number.isFinite(opts.factor)) {
    return invalid('factor must be a finite number', { factor: opts.factor });
  }
  if (opts.center !== undefined && !isValidVec3(opts.center)) {
    return invalid('center must be a finite Vec3', { center: opts.center });
  }
  if (opts.radii !== undefined) {
    if (
      !isValidVec3(opts.radii) ||
      opts.radii[0] <= 0 ||
      opts.radii[1] <= 0 ||
      opts.radii[2] <= 0
    ) {
      return invalid('radii must be three finite lengths > 0', { radii: opts.radii });
    }
  }
  const falloff = validateFalloff(opts.falloff);
  if (!falloff.ok) return falloff;
  const tol = checkTolerance(opts.tolerance);
  if (!tol.ok) return tol;
  return ok(
    Object.freeze({
      factor: opts.factor,
      ...(opts.center === undefined ? {} : { center: freezeVec3(opts.center) }),
      ...(opts.radii === undefined ? {} : { radii: freezeVec3(opts.radii) }),
      ...(falloff.value === undefined ? {} : { falloff: falloff.value }),
      tolerance: tol.value,
    }),
  );
}

function validateLatticeBounds(
  raw: LatticeOptions['bounds'],
): Result<{ readonly min: Vec3; readonly max: Vec3 } | undefined, ModelingError> {
  if (raw === undefined) return ok(undefined);
  if (!isValidVec3(raw.min) || !isValidVec3(raw.max)) {
    return invalid('bounds.min and bounds.max must be finite Vec3 values', { bounds: raw });
  }
  if (raw.min[0] > raw.max[0] || raw.min[1] > raw.max[1] || raw.min[2] > raw.max[2]) {
    return invalid('bounds.min must be <= bounds.max on every axis', { bounds: raw });
  }
  return ok(Object.freeze({ min: freezeVec3(raw.min), max: freezeVec3(raw.max) }));
}

function validateLatticeOffsets(
  rawOffsets: LatticeOptions['offsets'],
  dims: readonly [number, number, number],
): Result<
  readonly { readonly index: readonly [number, number, number]; readonly offset: Vec3 }[],
  ModelingError
> {
  if (!Array.isArray(rawOffsets) || rawOffsets.length === 0) {
    return invalid('offsets must list at least one control-point move');
  }
  const [nx, ny, nz] = dims;
  const seen = new Set<number>();
  const offsets: { readonly index: readonly [number, number, number]; readonly offset: Vec3 }[] =
    [];
  for (const entry of rawOffsets) {
    if (!Array.isArray(entry.index) || entry.index.length !== 3) {
      return invalid('offset index must be [i, j, k]', { index: entry.index });
    }
    const [i, j, k] = entry.index;
    const inRange =
      Number.isInteger(i) &&
      Number.isInteger(j) &&
      Number.isInteger(k) &&
      i >= 0 &&
      j >= 0 &&
      k >= 0 &&
      i < nx &&
      j < ny &&
      k < nz;
    if (!inRange) {
      return invalid('offset index lies outside resolution', {
        index: entry.index,
        resolution: [...dims],
      });
    }
    const flat = (i * ny + j) * nz + k;
    if (seen.has(flat))
      return invalid('each control point may only be offset once', { index: entry.index });
    seen.add(flat);
    if (!isValidVec3(entry.offset))
      return invalid('offset must be a finite Vec3', { offset: entry.offset });
    offsets.push(
      Object.freeze({ index: Object.freeze([i, j, k] as const), offset: freezeVec3(entry.offset) }),
    );
  }
  return ok(Object.freeze(offsets));
}

export function validateLatticeOptions(
  opts: LatticeOptions & { readonly tolerance?: number },
): Result<ValidatedLatticePayload, ModelingError> {
  if (!Array.isArray(opts.resolution) || opts.resolution.length !== 3) {
    return invalid('resolution must be [nx, ny, nz] integers in 2..16', {
      resolution: opts.resolution,
    });
  }
  const res: number[] = [];
  for (let i = 0; i < 3; i++) {
    const c = validateCount(
      `resolution[${i}]`,
      opts.resolution[i] as number,
      2,
      DEFAULT_MAX_LATTICE_RES,
    );
    if (!c.ok) return c;
    res.push(c.value);
  }
  const dims = Object.freeze([res[0] as number, res[1] as number, res[2] as number] as const);
  const bounds = validateLatticeBounds(opts.bounds);
  if (!bounds.ok) return bounds;
  const offsets = validateLatticeOffsets(opts.offsets, dims);
  if (!offsets.ok) return offsets;
  const tol = checkTolerance(opts.tolerance);
  if (!tol.ok) return tol;
  return ok(
    Object.freeze({
      resolution: dims,
      ...(bounds.value === undefined ? {} : { bounds: bounds.value }),
      offsets: offsets.value,
      tolerance: tol.value,
    }),
  );
}

export function validateCageOptions(
  opts: CageOptions & { readonly tolerance?: number },
): Result<ValidatedCagePayload, ModelingError> {
  const { points, faces } = opts.cage;
  const { deformed } = opts;
  if (!Array.isArray(points) || points.length < 4 || !Array.isArray(faces) || faces.length < 4) {
    return invalid('cage requires at least 4 points and 4 faces');
  }
  if (points.some((p) => !isValidVec3(p))) {
    return invalid('cage points must be finite Vec3 values');
  }
  if (
    !Array.isArray(deformed) ||
    deformed.length !== points.length ||
    deformed.some((p) => !isValidVec3(p))
  ) {
    return invalid('deformed must supply one finite Vec3 per rest cage point', {
      points: points.length,
      deformed: Array.isArray(deformed) ? deformed.length : -1,
    });
  }
  const frozenFaces: (readonly number[])[] = [];
  for (let fi = 0; fi < faces.length; fi++) {
    const face = faces[fi];
    if (
      !Array.isArray(face) ||
      face.length < 3 ||
      face.some((idx) => !Number.isInteger(idx) || idx < 0 || idx >= points.length)
    ) {
      return invalid('every cage face must list at least 3 valid point indices', { face: fi });
    }
    frozenFaces.push(Object.freeze([...face]));
  }
  const tol = checkTolerance(opts.tolerance);
  if (!tol.ok) return tol;
  return ok(
    Object.freeze({
      points: Object.freeze(points.map(freezeVec3)),
      deformed: Object.freeze(deformed.map(freezeVec3)),
      faces: Object.freeze(frozenFaces),
      tolerance: tol.value,
    }),
  );
}

export function validateCurveDeformOptions(opts: {
  readonly points: readonly Vec3[];
  readonly axis: AxisName;
  readonly origin?: Vec3;
  readonly stretch?: boolean;
  readonly tolerance?: number;
}): Result<ValidatedCurveDeformPayload, ModelingError> {
  if (!VALID_AXES.has(opts.axis))
    return invalid("axis must be 'x', 'y', or 'z'", { axis: opts.axis });
  if (
    !Array.isArray(opts.points) ||
    opts.points.length < 2 ||
    opts.points.some((p) => !isValidVec3(p))
  ) {
    return invalid('curveDeform requires at least 2 finite 3D path points');
  }
  if (opts.origin !== undefined && !isValidVec3(opts.origin)) {
    return invalid('origin must be a finite Vec3', { origin: opts.origin });
  }
  const tol = checkTolerance(opts.tolerance);
  if (!tol.ok) return tol;
  return ok(
    Object.freeze({
      points: Object.freeze(opts.points.map(freezeVec3)),
      axis: opts.axis,
      ...(opts.origin === undefined ? {} : { origin: freezeVec3(opts.origin) }),
      stretch: opts.stretch ?? false,
      tolerance: tol.value,
    }),
  );
}

export function validateDraftOptions(
  opts: DraftInput,
): Result<ValidatedDraftPayload, ModelingError> {
  if (!isValidVec3(opts.direction)) {
    return invalid('direction must be a finite non-zero Vec3', { direction: opts.direction });
  }
  const len = hypot3(opts.direction[0], opts.direction[1], opts.direction[2]);
  if (!(len > 0)) {
    return invalid('direction must be non-zero', { direction: opts.direction });
  }
  if (
    typeof opts.angleDeg !== 'number' ||
    !Number.isFinite(opts.angleDeg) ||
    opts.angleDeg <= 0 ||
    opts.angleDeg >= 45
  ) {
    return invalid('angleDeg must be within (0, 45) degrees', { angleDeg: opts.angleDeg });
  }
  const tol = checkTolerance(opts.tolerance);
  if (!tol.ok) return tol;
  return ok(
    Object.freeze({
      direction: Object.freeze([
        opts.direction[0] / len,
        opts.direction[1] / len,
        opts.direction[2] / len,
      ] as const),
      angleDeg: opts.angleDeg,
      tolerance: tol.value,
    }),
  );
}

export function validateSmoothOptions(
  opts: SmoothOptions & { readonly tolerance?: number },
): Result<ValidatedSmoothPayload, ModelingError> {
  const iterations = validateCount('iterations', opts.iterations, 1, DEFAULT_MAX_SMOOTH_ITERATIONS);
  if (!iterations.ok) return iterations;
  const lambda = opts.lambda ?? 0.5;
  const mu = opts.mu ?? -0.53;
  if (typeof lambda !== 'number' || !Number.isFinite(lambda) || lambda <= 0 || lambda > 1) {
    return invalid('lambda must be within (0, 1]', { lambda });
  }
  if (typeof mu !== 'number' || !Number.isFinite(mu) || mu >= -lambda) {
    return invalid('mu must be finite and strictly below -lambda', { lambda, mu });
  }
  const tol = checkTolerance(opts.tolerance);
  if (!tol.ok) return tol;
  return ok(
    Object.freeze({
      iterations: iterations.value,
      lambda,
      mu,
      pinBoundary: opts.pin?.boundary ?? true,
      pinSharp: opts.pin?.sharp ?? true,
      tolerance: tol.value,
    }),
  );
}

export function validateImplicitSmoothOptions(
  opts: ImplicitSmoothInput,
): Result<ValidatedImplicitSmoothPayload, ModelingError> {
  if (
    typeof opts.lambda !== 'number' ||
    !Number.isFinite(opts.lambda) ||
    opts.lambda <= 0 ||
    opts.lambda > 1e6
  ) {
    return invalid('lambda must be within (0, 1e6]', { lambda: opts.lambda });
  }
  const iterations = validateCount(
    'iterations',
    opts.iterations ?? 1,
    1,
    DEFAULT_MAX_IMPLICIT_ITERATIONS,
  );
  if (!iterations.ok) return iterations;
  const solverTol = opts.solverTolerance ?? 1e-10;
  const sTol = validatePositiveFinite('solverTolerance', solverTol);
  if (!sTol.ok) return sTol;
  if (opts.solverMaxIterations !== undefined) {
    const m = validateCount('solverMaxIterations', opts.solverMaxIterations, 1, 1_000_000);
    if (!m.ok) return m;
  }
  const tol = checkTolerance(opts.tolerance);
  if (!tol.ok) return tol;
  return ok(
    Object.freeze({
      lambda: opts.lambda,
      iterations: iterations.value,
      pinBoundary: opts.pinBoundary ?? true,
      pinSharp: opts.pinSharp ?? true,
      preserveVolume: opts.preserveVolume ?? false,
      solverTolerance: sTol.value,
      ...(opts.solverMaxIterations === undefined
        ? {}
        : { solverMaxIterations: opts.solverMaxIterations }),
      tolerance: tol.value,
    }),
  );
}

export function validateArapOptions(opts: ArapInput): Result<ValidatedArapPayload, ModelingError> {
  const iterations = validateCount(
    'iterations',
    opts.iterations ?? 10,
    1,
    DEFAULT_MAX_ARAP_ITERATIONS,
  );
  if (!iterations.ok) return iterations;
  const solverTol = opts.solverTolerance ?? 1e-10;
  const sTol = validatePositiveFinite('solverTolerance', solverTol);
  if (!sTol.ok) return sTol;
  if (opts.solverMaxIterations !== undefined) {
    const m = validateCount('solverMaxIterations', opts.solverMaxIterations, 1, 1_000_000);
    if (!m.ok) return m;
  }
  const tol = checkTolerance(opts.tolerance);
  if (!tol.ok) return tol;
  return ok(
    Object.freeze({
      iterations: iterations.value,
      pinBoundary: opts.pinBoundary ?? false,
      pinSharp: opts.pinSharp ?? false,
      solverTolerance: sTol.value,
      ...(opts.solverMaxIterations === undefined
        ? {}
        : { solverMaxIterations: opts.solverMaxIterations }),
      tolerance: tol.value,
    }),
  );
}

export function validateShrinkwrapOptions(
  opts: ShrinkwrapInput,
): Result<ValidatedShrinkwrapPayload, ModelingError> {
  const modeName = opts.mode ?? 'nearest';
  const mode: 0 | 1 | 2 | -1 =
    modeName === 'nearest'
      ? 0
      : modeName === 'project-dir'
        ? 1
        : modeName === 'project-normal'
          ? 2
          : -1;
  if (mode === -1) {
    return invalid("mode must be 'nearest', 'project-dir', or 'project-normal'", {
      mode: modeName,
    });
  }
  let direction: Vec3 = Object.freeze([0, 0, 0] as const);
  if (mode === 1) {
    if (!opts.direction || !isValidVec3(opts.direction)) {
      return invalid("mode 'project-dir' requires a finite non-zero direction");
    }
    const len = hypot3(opts.direction[0], opts.direction[1], opts.direction[2]);
    if (!(len > 0)) return invalid('direction must be non-zero', { direction: opts.direction });
    direction = Object.freeze([
      opts.direction[0] / len,
      opts.direction[1] / len,
      opts.direction[2] / len,
    ] as const);
  }
  const offset = opts.offset ?? 0;
  if (typeof offset !== 'number' || !Number.isFinite(offset)) {
    return invalid('offset must be finite', { offset });
  }
  const maxDistance = opts.maxDistance ?? Number.POSITIVE_INFINITY;
  if (typeof maxDistance !== 'number' || Number.isNaN(maxDistance) || maxDistance < 0) {
    return invalid('maxDistance must be >= 0 (or Infinity)', { maxDistance });
  }
  const falloff = validateFalloff(opts.falloff);
  if (!falloff.ok) return falloff;
  const tol = checkTolerance(opts.tolerance);
  if (!tol.ok) return tol;
  return ok(
    Object.freeze({
      mode,
      direction,
      offset,
      maxDistance,
      ...(falloff.value === undefined ? {} : { falloff: falloff.value }),
      tolerance: tol.value,
    }),
  );
}

export function validateSubdivideOptions(
  opts: SubdivideInput,
): Result<ValidatedSubdividePayload, ModelingError> {
  const levels = validateCount('levels', opts.levels, 1, DEFAULT_MAX_SUBDIV_LEVELS);
  if (!levels.ok) return levels;
  const scheme = opts.scheme ?? 'catmullClark';
  if (scheme !== 'catmullClark' && scheme !== 'simple') {
    return invalid("scheme must be 'catmullClark' or 'simple'", { scheme });
  }
  const boundary = opts.boundary ?? 'edgeAndCorner';
  if (boundary !== 'edgeOnly' && boundary !== 'edgeAndCorner') {
    return invalid("boundary must be 'edgeOnly' or 'edgeAndCorner'", { boundary });
  }
  const creaseSharpness = opts.creaseSharpness ?? Number.POSITIVE_INFINITY;
  if (
    typeof creaseSharpness !== 'number' ||
    Number.isNaN(creaseSharpness) ||
    creaseSharpness <= 0
  ) {
    return invalid('creaseSharpness must be > 0 (or Infinity)', { creaseSharpness });
  }
  const tol = checkTolerance(opts.tolerance);
  if (!tol.ok) return tol;
  return ok(
    Object.freeze({
      levels: levels.value,
      scheme,
      boundary,
      creaseSharpness,
      tolerance: tol.value,
    }),
  );
}

export function validateSubdLimitOptions(
  opts?: SubdLimitInput,
): Result<ValidatedSubdLimitPayload, ModelingError> {
  const boundary = opts?.boundary ?? 'edgeAndCorner';
  if (boundary !== 'edgeOnly' && boundary !== 'edgeAndCorner') {
    return invalid("boundary must be 'edgeOnly' or 'edgeAndCorner'", { boundary });
  }
  const creaseSharpness = opts?.creaseSharpness ?? Number.POSITIVE_INFINITY;
  if (
    typeof creaseSharpness !== 'number' ||
    Number.isNaN(creaseSharpness) ||
    creaseSharpness <= 0
  ) {
    return invalid('creaseSharpness must be > 0 (or Infinity)', { creaseSharpness });
  }
  return ok(Object.freeze({ boundary, creaseSharpness }));
}

function validateOptionalSimplifyLimits(
  opts: Omit<SimplifyOptions, 'targetFaces'> & { readonly targetTriangles?: number },
): Result<{ readonly targetTriangles?: number; readonly silhouetteWeight: number }, ModelingError> {
  let targetTriangles: number | undefined;
  if (opts.targetTriangles !== undefined) {
    const t = validateCount('targetTriangles', opts.targetTriangles, 1, Number.MAX_SAFE_INTEGER);
    if (!t.ok) return t;
    targetTriangles = t.value;
  }
  if (opts.maxError !== undefined) {
    const e = validateNonNegativeFinite('maxError', opts.maxError);
    if (!e.ok) return e;
  }
  if (opts.clearance !== undefined) {
    const c = validatePositiveFinite('clearance', opts.clearance);
    if (!c.ok) return c;
  }
  if (opts.maxAspect !== undefined) {
    const a = validatePositiveFinite('maxAspect', opts.maxAspect);
    if (!a.ok) return a;
  }
  if (opts.maxValence !== undefined) {
    const v = validateCount('maxValence', opts.maxValence, 3, Number.MAX_SAFE_INTEGER);
    if (!v.ok) return v;
  }
  let silhouetteWeight = 0;
  if (opts.silhouette !== undefined) {
    const w = validatePositiveFinite('silhouette.weight', opts.silhouette.weight);
    if (!w.ok) return w;
    if (!Array.isArray(opts.silhouette.views) || opts.silhouette.views.length === 0) {
      return invalid('silhouette.views must be non-empty when silhouette is set');
    }
    silhouetteWeight = opts.silhouette.weight;
  }
  return ok({ ...(targetTriangles === undefined ? {} : { targetTriangles }), silhouetteWeight });
}

export function validateSimplifyOptions(
  opts: Omit<SimplifyOptions, 'targetFaces'> & { readonly targetTriangles?: number },
): Result<ValidatedSimplifyPayload, ModelingError> {
  const quadric: QuadricName = opts.quadric ?? 'volume';
  if (!VALID_QUADRICS.has(quadric)) {
    return invalid("quadric must be 'plane', 'volume', or 'attribute'", { quadric });
  }
  const lim = validateOptionalSimplifyLimits(opts);
  if (!lim.ok) return lim;
  const preserve = validatePreserveConstraints(opts.preserve);
  if (!preserve.ok) return preserve;
  const budget = validateBudgetOptions(
    opts.budget === undefined ? undefined : { workBudget: opts.budget },
  );
  if (!budget.ok) return budget;
  return ok(
    Object.freeze({
      ...(lim.value.targetTriangles === undefined
        ? {}
        : { targetTriangles: lim.value.targetTriangles }),
      ...(opts.maxError === undefined ? {} : { maxError: opts.maxError }),
      quadric,
      ...(opts.clearance === undefined ? {} : { clearance: opts.clearance }),
      ...(opts.maxAspect === undefined ? {} : { maxAspect: opts.maxAspect }),
      ...(opts.maxValence === undefined ? {} : { maxValence: opts.maxValence }),
      silhouetteWeight: lim.value.silhouetteWeight,
      preserve: preserve.value,
      workBudget: budget.value.workBudget,
    }),
  );
}

function validateRemeshAdaptive(
  adaptive: RemeshOptions['adaptive'],
  targetEdgeLength: number,
): Result<{ readonly error: number; readonly minEdge: number } | undefined, ModelingError> {
  if (adaptive === undefined) return ok(undefined);
  const errRes = validatePositiveFinite('adaptive.error', adaptive.error);
  if (!errRes.ok) return errRes;
  const minRes = validatePositiveFinite('adaptive.minEdge', adaptive.minEdge);
  if (!minRes.ok) return minRes;
  if (minRes.value > targetEdgeLength) {
    return invalid('adaptive.minEdge must be <= targetEdgeLength', {
      minEdge: minRes.value,
      targetEdgeLength,
    });
  }
  return ok(Object.freeze({ error: errRes.value, minEdge: minRes.value }));
}

function validateAnisotropy(opts: RemeshOptions): Result<number | undefined, ModelingError> {
  const a = opts.direction?.anisotropy;
  if (a === undefined) return ok(undefined);
  if (typeof a !== 'number' || !Number.isFinite(a) || a < 1 || a > 6) {
    return invalid('direction.anisotropy must be within [1, 6]', { anisotropy: a });
  }
  return ok(a);
}

export function validateRemeshOptions(
  opts: RemeshOptions,
): Result<ValidatedRemeshPayload, ModelingError> {
  const targetEdgeLength = validatePositiveFinite('targetEdgeLength', opts.targetEdgeLength);
  if (!targetEdgeLength.ok) return targetEdgeLength;
  const iterations = validateCount('iterations', opts.iterations, 1, DEFAULT_MAX_REMESH_ITERATIONS);
  if (!iterations.ok) return iterations;
  const smoothing = opts.smoothing ?? 0.1;
  if (
    typeof smoothing !== 'number' ||
    !Number.isFinite(smoothing) ||
    smoothing < 0 ||
    smoothing > 1
  ) {
    return invalid('smoothing must be within [0, 1]', { smoothing });
  }
  if (opts.clearance !== undefined) {
    const c = validatePositiveFinite('clearance', opts.clearance);
    if (!c.ok) return c;
  }
  const adaptive = validateRemeshAdaptive(opts.adaptive, targetEdgeLength.value);
  if (!adaptive.ok) return adaptive;
  const anisotropy = validateAnisotropy(opts);
  if (!anisotropy.ok) return anisotropy;
  const preserve = validatePreserveConstraints(opts.preserve);
  if (!preserve.ok) return preserve;
  const budget = validateBudgetOptions(
    opts.budget === undefined ? undefined : { workBudget: opts.budget },
  );
  if (!budget.ok) return budget;
  return ok(
    Object.freeze({
      targetEdgeLength: targetEdgeLength.value,
      iterations: iterations.value,
      smoothing,
      ...(opts.clearance === undefined ? {} : { clearance: opts.clearance }),
      ...(adaptive.value === undefined ? {} : { adaptive: adaptive.value }),
      ...(anisotropy.value === undefined ? {} : { anisotropy: anisotropy.value }),
      preserve: preserve.value,
      workBudget: budget.value.workBudget,
    }),
  );
}

export function validateTilingOptions(
  opts: TilingOptions,
): Result<ValidatedTilingPayload, ModelingError> {
  const maxAspect = opts.maxAspect ?? 5;
  const ma = validatePositiveFinite('maxAspect', maxAspect);
  if (!ma.ok) return ma;
  const me = validateNonNegativeFinite('maxError', opts.maxError);
  if (!me.ok) return me;
  const iterations = validateCount(
    'iterations',
    opts.iterations ?? 10,
    1,
    DEFAULT_MAX_REMESH_ITERATIONS,
  );
  if (!iterations.ok) return iterations;
  if (opts.clearance !== undefined) {
    const c = validatePositiveFinite('clearance', opts.clearance);
    if (!c.ok) return c;
  }
  const preserve = validatePreserveConstraints(opts.preserve);
  if (!preserve.ok) return preserve;
  const budget = validateBudgetOptions(
    opts.budget === undefined ? undefined : { workBudget: opts.budget },
  );
  if (!budget.ok) return budget;
  return ok(
    Object.freeze({
      maxAspect: ma.value,
      maxError: me.value,
      iterations: iterations.value,
      ...(opts.clearance === undefined ? {} : { clearance: opts.clearance }),
      preserve: preserve.value,
      workBudget: budget.value.workBudget,
    }),
  );
}

export function validateVoxelOptions(
  opts: VoxelInput,
): Result<ValidatedVoxelPayload, ModelingError> {
  const voxelSize = validatePositiveFinite('voxelSize', opts.voxelSize);
  if (!voxelSize.ok) return voxelSize;
  const band = validateCount('band', opts.band ?? 2, 1, 64);
  if (!band.ok) return band;
  const sign = opts.sign ?? 'winding';
  if (sign !== 'parity' && sign !== 'winding') {
    return invalid("sign must be 'parity' or 'winding'", { sign });
  }
  const smoothRadius = validateNonNegativeFinite('smoothRadius', opts.smoothRadius ?? 0);
  if (!smoothRadius.ok) return smoothRadius;
  const margin = validateNonNegativeFinite('margin', opts.margin ?? 0);
  if (!margin.ok) return margin;
  const iso = opts.iso ?? 0;
  if (typeof iso !== 'number' || !Number.isFinite(iso)) {
    return invalid('iso must be finite', { iso });
  }
  const smoothIterations = validateCount('smoothIterations', opts.smoothIterations ?? 0, 0, 100);
  if (!smoothIterations.ok) return smoothIterations;
  const budget = validateBudgetOptions(
    opts.workBudget === undefined ? undefined : { workBudget: opts.workBudget },
  );
  if (!budget.ok) return budget;
  return ok(
    Object.freeze({
      voxelSize: voxelSize.value,
      band: band.value,
      sign,
      union: opts.union ?? false,
      smoothRadius: smoothRadius.value,
      margin: margin.value,
      iso,
      smoothIterations: smoothIterations.value,
      sharp: opts.sharp ?? false,
      workBudget: budget.value.workBudget,
    }),
  );
}

function validatePipeEdges(
  rawEdges: PipeNetworkOptions['edges'],
  nodeCount: number,
): Result<readonly (readonly [number, number])[], ModelingError> {
  if (!Array.isArray(rawEdges) || rawEdges.length === 0) {
    return invalid('edges must be a non-empty list of node index pairs');
  }
  const seenPairs = new Set<number>();
  const edges: (readonly [number, number])[] = [];
  for (let ei = 0; ei < rawEdges.length; ei++) {
    const pair = rawEdges[ei];
    if (!Array.isArray(pair) || pair.length !== 2) {
      return invalid('each edge must be a [nodeA, nodeB] index pair', { edge: ei });
    }
    const [a, b] = pair;
    if (
      !Number.isInteger(a) ||
      !Number.isInteger(b) ||
      a < 0 ||
      b < 0 ||
      a >= nodeCount ||
      b >= nodeCount ||
      a === b
    ) {
      return invalid('each edge must join two distinct valid node indices', {
        edge: ei,
        nodes: nodeCount,
      });
    }
    const key = Math.min(a, b) * nodeCount + Math.max(a, b);
    if (seenPairs.has(key))
      return invalid('duplicate edge between the same node pair', { edge: ei, nodes: [a, b] });
    seenPairs.add(key);
    edges.push(Object.freeze([a, b] as const));
  }
  return ok(Object.freeze(edges));
}

function validatePipeRadii(
  opts: PipeNetworkOptions,
  nodeCount: number,
  edgeCount: number,
): Result<void, ModelingError> {
  if (opts.nodeRadius !== undefined) {
    if (
      opts.nodeRadius.length !== nodeCount ||
      opts.nodeRadius.some((r) => typeof r !== 'number' || !Number.isFinite(r) || r <= 0)
    ) {
      return invalid('nodeRadius must supply one positive finite radius per node');
    }
  }
  if (opts.edgeRadius === undefined) return ok(undefined);
  if (opts.edgeRadius.length !== edgeCount) {
    return invalid('edgeRadius must supply one radius or [r0, r1] pair per edge');
  }
  for (const r of opts.edgeRadius) {
    const okNum = typeof r === 'number' && Number.isFinite(r) && r > 0;
    const okPair =
      Array.isArray(r) &&
      r.length === 2 &&
      Number.isFinite(r[0]) &&
      Number.isFinite(r[1]) &&
      r[0] > 0 &&
      r[1] > 0;
    if (!okNum && !okPair)
      return invalid('edgeRadius entries must be positive finite numbers or [r0, r1] pairs');
  }
  return ok(undefined);
}

function checkPipeFaceBudget(
  edgeCount: number,
  nodeCount: number,
  ringSegments: number,
  strutSegments: number,
  levels: number | undefined,
  faceBudget: number,
): Result<void, ModelingError> {
  let predicted = edgeCount * ringSegments * strutSegments + nodeCount * ringSegments;
  const steps = levels ?? 0;
  for (let i = 0; i < steps; i++) {
    predicted *= 4;
    if (predicted > faceBudget) {
      return err(
        modelingError(
          'model-work-budget',
          `predicted pipe network faces exceed faceBudget ${faceBudget}`,
          {
            predicted,
            faceBudget,
          },
        ),
      );
    }
  }
  if (predicted > faceBudget) {
    return err(
      modelingError(
        'model-work-budget',
        `predicted pipe network faces exceed faceBudget ${faceBudget}`,
        {
          predicted,
          faceBudget,
        },
      ),
    );
  }
  return ok(undefined);
}

function freezePipeEdgeRadii(
  edgeRadius: PipeNetworkOptions['edgeRadius'],
): readonly (number | readonly [number, number])[] | undefined {
  if (edgeRadius === undefined) return undefined;
  return Object.freeze(
    edgeRadius.map((e) => (typeof e === 'number' ? e : Object.freeze([e[0], e[1]] as const))),
  );
}

function freezePipeBend(bend: PipeNetworkOptions['bend']): PipeNetworkOptions['bend'] | undefined {
  if (bend === undefined) return undefined;
  return Object.freeze({
    ...bend,
    ...(bend.nodes === undefined ? {} : { nodes: Object.freeze([...bend.nodes]) }),
  });
}

function validatePipeSegments(
  opts: PipeNetworkOptions,
): Result<
  { readonly ringSegments: number; readonly strutSegments: number; readonly levels?: number },
  ModelingError
> {
  if (opts.weld !== undefined && (opts.bend !== undefined || opts.levels !== undefined)) {
    return invalid('weld cannot be combined with bend or levels');
  }
  const ring = validateCount(
    'ringSegments',
    opts.ringSegments ?? (opts.weld === undefined ? 8 : 16),
    4,
    DEFAULT_MAX_PIPE_RING,
  );
  if (!ring.ok) return ring;
  if (ring.value % 2 !== 0)
    return invalid('ringSegments must be even', { ringSegments: ring.value });
  const strut = validateCount(
    'strutSegments',
    opts.strutSegments ?? (opts.weld === undefined ? 4 : 1),
    1,
    DEFAULT_MAX_PIPE_STRUT,
  );
  if (!strut.ok) return strut;
  if (opts.weld !== undefined) return ok({ ringSegments: ring.value, strutSegments: strut.value });
  const lv = validateCount('levels', opts.levels ?? 1, 1, DEFAULT_MAX_PIPE_LEVELS);
  if (!lv.ok) return lv;
  return ok({ ringSegments: ring.value, strutSegments: strut.value, levels: lv.value });
}

export function validatePipeNetworkOptions(
  opts: PipeNetworkOptions & {
    readonly faceBudget?: number;
    readonly workBudget?: number;
    readonly tolerance?: number;
  },
): Result<ValidatedPipeNetworkPayload, ModelingError> {
  const radius = validatePositiveFinite('radius', opts.radius);
  if (!radius.ok) return radius;
  const tol = checkTolerance(opts.tolerance);
  if (!tol.ok) return tol;
  if (radius.value < 10 * tol.value) {
    return err(
      modelingError('model-precondition', 'radius must be at least 10x tolerance', {
        radius: radius.value,
        tolerance: tol.value,
      }),
    );
  }
  if (
    !Array.isArray(opts.nodes) ||
    opts.nodes.length === 0 ||
    opts.nodes.some((n) => !isValidVec3(n))
  ) {
    return invalid('nodes must be a non-empty list of finite Vec3 positions');
  }
  const edgesRes = validatePipeEdges(opts.edges, opts.nodes.length);
  if (!edgesRes.ok) return edgesRes;
  const segsRes = validatePipeSegments(opts);
  if (!segsRes.ok) return segsRes;
  const radiiRes = validatePipeRadii(opts, opts.nodes.length, edgesRes.value.length);
  if (!radiiRes.ok) return radiiRes;
  const fb = validateCount('faceBudget', opts.faceBudget ?? 200_000, 1, Number.MAX_SAFE_INTEGER);
  if (!fb.ok) return fb;
  const budget = validateBudgetOptions({
    faceBudget: fb.value,
    ...(opts.workBudget === undefined ? {} : { workBudget: opts.workBudget }),
  });
  if (!budget.ok) return budget;
  const fitRes = checkPipeFaceBudget(
    edgesRes.value.length,
    opts.nodes.length,
    segsRes.value.ringSegments,
    segsRes.value.strutSegments,
    segsRes.value.levels,
    fb.value,
  );
  if (!fitRes.ok) return fitRes;
  const edgeRadius = freezePipeEdgeRadii(opts.edgeRadius);
  const bend = freezePipeBend(opts.bend);
  return ok(
    Object.freeze({
      nodes: Object.freeze(opts.nodes.map(freezeVec3)),
      edges: edgesRes.value,
      radius: radius.value,
      ...(opts.nodeRadius === undefined ? {} : { nodeRadius: Object.freeze([...opts.nodeRadius]) }),
      ...(edgeRadius === undefined ? {} : { edgeRadius }),
      ringSegments: segsRes.value.ringSegments,
      strutSegments: segsRes.value.strutSegments,
      ...(segsRes.value.levels === undefined ? {} : { levels: segsRes.value.levels }),
      ...(opts.weld === undefined ? {} : { weld: Object.freeze({ ...opts.weld }) }),
      ...(bend === undefined ? {} : { bend }),
      faceBudget: fb.value,
      workBudget: budget.value.workBudget,
      tolerance: tol.value,
    }),
  );
}

function validateStrandsScaleAndVary(opts: StrandsOptions): Result<
  {
    readonly scale: readonly number[];
    readonly varyLength: readonly [number, number];
    readonly varyTurn: number;
    readonly seed: number;
  },
  ModelingError
> {
  const scaleRaw =
    opts.scale === undefined
      ? [1, 0.2]
      : typeof opts.scale === 'number'
        ? [opts.scale]
        : opts.scale;
  if (
    !Array.isArray(scaleRaw) ||
    scaleRaw.length === 0 ||
    scaleRaw.some((s) => typeof s !== 'number' || !Number.isFinite(s) || s <= 0)
  ) {
    return invalid('scale values must be positive and finite', { scale: opts.scale });
  }
  const varyLength = opts.vary?.length ?? ([1, 1] as const);
  if (
    !Array.isArray(varyLength) ||
    varyLength.length !== 2 ||
    !Number.isFinite(varyLength[0]) ||
    !Number.isFinite(varyLength[1]) ||
    varyLength[0] <= 0 ||
    varyLength[1] < varyLength[0]
  ) {
    return invalid('vary.length must be [min, max] with 0 < min <= max', { varyLength });
  }
  const varyTurn = opts.vary?.turn ?? 0;
  if (typeof varyTurn !== 'number' || !Number.isFinite(varyTurn)) {
    return invalid('vary.turn must be a finite angle in degrees', { varyTurn });
  }
  const seed = opts.seed ?? 1;
  if (typeof seed !== 'number' || !Number.isFinite(seed)) {
    return invalid('seed must be finite', { seed });
  }
  return ok({
    scale: Object.freeze([...scaleRaw]),
    varyLength: Object.freeze([varyLength[0], varyLength[1]] as const),
    varyTurn,
    seed,
  });
}

export function validateStrandsOptions(
  opts: StrandsOptions & {
    readonly faceBudget?: number;
    readonly workBudget?: number;
    readonly tolerance?: number;
  },
): Result<ValidatedStrandsPayload, ModelingError> {
  const count = validateCount('count', opts.count, 1, DEFAULT_MAX_STRANDS);
  if (!count.ok) return count;
  const rootFaces = validateCount('rootFaces', opts.rootFaces ?? 1, 1, Number.MAX_SAFE_INTEGER);
  if (!rootFaces.ok) return rootFaces;
  if (!Array.isArray(opts.path) || opts.path.length < 2 || opts.path.some((p) => !isValidVec3(p))) {
    return invalid('path must contain at least 2 finite Vec3 points');
  }
  if (!isValidVec3(opts.comb) || hypot3(opts.comb[0], opts.comb[1], opts.comb[2]) === 0) {
    return invalid('comb must be a finite non-zero Vec3', { comb: opts.comb });
  }
  const combFrame = opts.combFrame ?? 'surface';
  if (combFrame !== 'surface' && combFrame !== 'world') {
    return invalid("combFrame must be 'surface' or 'world'", { combFrame });
  }
  const sv = validateStrandsScaleAndVary(opts);
  if (!sv.ok) return sv;
  const tol = checkTolerance(opts.tolerance);
  if (!tol.ok) return tol;
  const budget = validateBudgetOptions({
    ...(opts.faceBudget === undefined ? {} : { faceBudget: opts.faceBudget }),
    ...(opts.workBudget === undefined ? {} : { workBudget: opts.workBudget }),
  });
  if (!budget.ok) return budget;
  const predictedAdded = count.value * rootFaces.value * ((opts.path.length - 1) * 4 + 1);
  if (budget.value.faceBudget !== undefined && predictedAdded > budget.value.faceBudget) {
    return err(
      modelingError(
        'model-work-budget',
        `predicted strand faces exceed faceBudget ${budget.value.faceBudget}`,
        {
          predicted: predictedAdded,
          faceBudget: budget.value.faceBudget,
        },
      ),
    );
  }
  return ok(
    Object.freeze({
      count: count.value,
      rootFaces: rootFaces.value,
      path: Object.freeze(opts.path.map(freezeVec3)),
      comb: freezeVec3(opts.comb),
      combFrame,
      scale: sv.value.scale,
      varyLength: sv.value.varyLength,
      varyTurn: sv.value.varyTurn,
      seed: sv.value.seed,
      ...(budget.value.faceBudget === undefined ? {} : { faceBudget: budget.value.faceBudget }),
      workBudget: budget.value.workBudget,
      tolerance: tol.value,
    }),
  );
}
