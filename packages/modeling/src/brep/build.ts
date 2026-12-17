import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type KernelResult,
  type RustBrepDomainOutcome,
  rustBrepApplyPattern,
  rustBrepBuildBox,
  rustBrepBuildCone,
  rustBrepBuildCylinder,
  rustBrepBuildExtrude,
  rustBrepBuildRevolve,
  rustBrepBuildSphere,
  rustBrepBuildTorus,
  rustBrepCircularPattern,
  rustBrepDraftedPrism,
  rustBrepHousing,
  rustBrepLinearPattern,
  rustBrepLoft,
  rustBrepMirrorPair,
  rustBrepPipeElbow,
  rustBrepRevolveProfile,
  rustBrepSweep,
  rustBrepTransformShape,
  rustBrepTub,
} from '@forgeax/modeling-kernel';
import { cos, sin } from '../dmath';
import { type ModelingError, type ModelingErrorCode, modelingError } from '../errors';
import { kernelErrorToModelingError } from '../mesh-store-rust';
import { type InterpolateOptions, interpolate, type NurbsCurve } from '../nurbs';
import { type BooleanOp, unwrapBrepShape } from './ops';
import { markValidStructure } from './structure';
import { frameDefect } from './surfaces';
import { BREP_LIMITS, brepFail, type Curve, deepFreeze, type Frame, type Shape } from './types';
import type { ToleranceOptions } from './validate';
import type { P2, P3 } from './vec';

function isPointList(value: unknown, min: number): value is readonly P2[] {
  return (
    Array.isArray(value) &&
    value.length >= min &&
    value.every(
      (p) => Array.isArray(p) && p.length === 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]),
    )
  );
}

/** Placement, naming and tolerance shared by every builder. Shapes are built in the local frame `z` up. */
export interface BuildOptions extends ToleranceOptions {
  readonly frame?: Frame;
  /** Face labels are `<label>.<face>`; the default is the builder name. */
  readonly label?: string;
  readonly role?: string;
}

export interface BoxOptions extends BuildOptions {
  /** Edge lengths along the frame x, y and z; the box is centered on the frame origin. */
  readonly size: P3;
}

export interface CylinderOptions extends BuildOptions {
  readonly radius: number;
  /** Centered on the frame origin along the frame z. */
  readonly height: number;
}

/** Base circle at `-height / 2`, apex at `+height / 2`. */
export interface ConeOptions extends BuildOptions {
  readonly radius: number;
  readonly height: number;
}

export interface SphereOptions extends BuildOptions {
  readonly radius: number;
}

export interface TorusOptions extends BuildOptions {
  readonly major: number;
  readonly minor: number;
}

export interface ExtrudeOptions extends BuildOptions {
  /** Outline in the frame xy plane, either winding. */
  readonly profile: readonly P2[];
  /** Through holes strictly inside the outline, either winding. */
  readonly holes?: readonly (readonly P2[])[];
  /** Extent along the frame +z from the xy plane. */
  readonly depth: number;
}

export interface RevolveOptions extends BuildOptions {
  /**
   * `[radius, z]` polyline, counter-clockwise in the (radius, z) plane, revolved a full turn
   * about the frame z. Open profiles start and end on the axis (radius 0); closed ones repeat
   * the first point and keep every radius positive.
   */
  readonly profile: readonly P2[];
}

function checkFrame(options: BuildOptions): Result<never, ModelingError> | undefined {
  if (options.frame === undefined) return undefined;
  const defect = frameDefect(options.frame);
  if (defect !== undefined) {
    return brepFail('brep-bad-argument', 'an orthonormal right-handed frame', { reason: defect });
  }
  return undefined;
}

function finishBuilt(res: ReturnType<typeof unwrapBrepShape>): Result<Shape, ModelingError> {
  if (res.ok) markValidStructure(res.value);
  return res;
}

export function box(options: BoxOptions): Result<Shape, ModelingError> {
  const fErr = checkFrame(options);
  if (fErr !== undefined) return fErr;
  if (!Array.isArray(options.size) || options.size.length !== 3) {
    return brepFail('brep-bad-argument', 'size is a 3-number tuple', { size: options.size });
  }
  return finishBuilt(unwrapBrepShape(rustBrepBuildBox(options)));
}

export function cylinder(options: CylinderOptions): Result<Shape, ModelingError> {
  const fErr = checkFrame(options);
  if (fErr !== undefined) return fErr;
  return finishBuilt(unwrapBrepShape(rustBrepBuildCylinder(options)));
}

export function cone(options: ConeOptions): Result<Shape, ModelingError> {
  const fErr = checkFrame(options);
  if (fErr !== undefined) return fErr;
  return finishBuilt(unwrapBrepShape(rustBrepBuildCone(options)));
}

export function sphere(options: SphereOptions): Result<Shape, ModelingError> {
  const fErr = checkFrame(options);
  if (fErr !== undefined) return fErr;
  return finishBuilt(unwrapBrepShape(rustBrepBuildSphere(options)));
}

export function torus(options: TorusOptions): Result<Shape, ModelingError> {
  const fErr = checkFrame(options);
  if (fErr !== undefined) return fErr;
  return finishBuilt(unwrapBrepShape(rustBrepBuildTorus(options)));
}

export function extrude(options: ExtrudeOptions): Result<Shape, ModelingError> {
  const fErr = checkFrame(options);
  if (fErr !== undefined) return fErr;
  if (!isPointList(options.profile, 3)) {
    return brepFail('brep-bad-argument', 'profile with at least three finite 2D points', {});
  }
  if (options.holes !== undefined) {
    if (!Array.isArray(options.holes)) {
      return brepFail('brep-bad-argument', 'holes is an array of 2D point lists', {});
    }
    for (let i = 0; i < options.holes.length; i++) {
      if (!isPointList(options.holes[i], 3)) {
        return brepFail('brep-bad-argument', 'hole with at least three finite 2D points', {
          hole: i,
        });
      }
    }
  }
  return finishBuilt(unwrapBrepShape(rustBrepBuildExtrude(options)));
}

export function revolve(options: RevolveOptions): Result<Shape, ModelingError> {
  const fErr = checkFrame(options);
  if (fErr !== undefined) return fErr;
  if (!isPointList(options.profile, 3)) {
    return brepFail(
      'brep-bad-argument',
      'profile with at least three finite [radius, z] points',
      {},
    );
  }
  return finishBuilt(unwrapBrepShape(rustBrepBuildRevolve(options)));
}

/** One profile edge in the (radius, z) plane, from the previous point to `to`. */
export type ProfileSegment =
  | { readonly kind: 'line'; readonly to: P2 }
  | {
      readonly kind: 'arc';
      readonly to: P2;
      /** Centre of the circle in the (radius, z) plane; on the axis it makes a sphere, off it a torus. */
      readonly center: P2;
      /** Direction about `center` (default true: counter-clockwise in the (radius, z) plane). */
      readonly ccw?: boolean;
    }
  | {
      /**
       * Free-form profile: `curve` has control points `[radius, z, 0]` and clamped end points at the
       * previous profile point and `to`. Requires a full-turn revolve; the surface is exact and rational.
       */
      readonly kind: 'nurbs';
      readonly to: P2;
      readonly curve: NurbsCurve;
    };

export interface RevolveProfileOptions extends ToleranceOptions {
  readonly start: P2;
  /**
   * Counter-clockwise in the (radius, z) plane. An open profile starts and ends on the axis
   * (radius 0); a closed one returns to `start` and keeps every radius positive.
   */
  readonly segments: readonly ProfileSegment[];
  /** Sweep about the frame z through the frame origin, in (0, 2 pi]; default a full turn. */
  readonly angle?: number;
  readonly frame?: Frame;
  /** Face labels are `<label>.s<i>`, `<label>.cap0` and `<label>.cap1`. */
  readonly label?: string;
  readonly role?: string;
}

function bad(expected: string, detail: Record<string, unknown> = {}): Result<never, ModelingError> {
  return err(
    modelingError('model-invalid-argument', expected, { brep: 'brep-bad-argument', ...detail }),
  );
}

function isP2(p: unknown): p is P2 {
  return Array.isArray(p) && p.length === 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]);
}

/**
 * Profile segment through `points` ([radius, z] pairs, the first being the previous profile point
 * and the last the segment end) by interpolation with `interpolate`.
 */
export function nurbsSegment(
  points: readonly P2[],
  options: InterpolateOptions = {},
): Result<ProfileSegment, ModelingError> {
  if (points.length < 2 || !points.every(isP2)) {
    return bad('at least two finite [radius, z] points');
  }
  const fit = interpolate(
    points.map((p): [number, number, number] => [p[0], p[1], 0]),
    options,
  );
  if (!fit.ok) return fit;
  return ok({
    kind: 'nurbs',
    to: points[points.length - 1] as P2,
    curve: fit.value,
  });
}

function validateSegment(s: ProfileSegment, index: number): Result<void, ModelingError> {
  if (s === null || typeof s !== 'object' || !isP2(s.to)) {
    return bad('a segment with a finite end point', { index });
  }
  if (s.kind === 'arc') {
    if (!isP2(s.center)) return bad('an arc with a finite centre', { index });
    return ok(undefined);
  }
  if (s.kind === 'line' || s.kind === 'nurbs') return ok(undefined);
  return err(
    modelingError('model-partial', 'a line or circular-arc profile edge', {
      reason: 'profile-edge-kind',
      index,
      kind: (s as { kind?: unknown }).kind,
    }),
  );
}

function unwrapShape(
  res: KernelResult<RustBrepDomainOutcome<Shape>>,
): Result<Shape, ModelingError> {
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) {
    const e = res.value.error;
    return err(
      modelingError(e.code as ModelingErrorCode, e.expected, e.detail, e.hint ?? undefined),
    );
  }
  return ok(deepFreeze(res.value.value));
}

/** Revolve a mixed line/arc/NURBS profile about the frame z axis, delegated to Rust/WASM. */
export function revolveProfile(options: RevolveProfileOptions): Result<Shape, ModelingError> {
  if (!isP2(options.start) || !Array.isArray(options.segments) || options.segments.length < 1) {
    return bad('a finite start point and at least one profile segment');
  }
  for (let i = 0; i < options.segments.length; i++) {
    const segCheck = validateSegment(options.segments[i] as ProfileSegment, i);
    if (!segCheck.ok) return segCheck;
  }
  return unwrapShape(rustBrepRevolveProfile(options));
}

export interface LoftSection {
  /** Closed polygonal outline in the frame's xy plane; any vertex count. */
  readonly profile: readonly P2[];
  /** Through holes; every section must have the same number of holes, matched by position in the list. */
  readonly holes?: readonly (readonly P2[])[];
  /** Placement; z must point along the loft direction (towards the next section). */
  readonly frame: Frame;
}

export interface LoftOptions extends ToleranceOptions {
  /** Two or more sections in order along the loft. */
  readonly sections: readonly LoftSection[];
  /** `ruled`: straight rails between consecutive sections; `smooth` (default): one NURBS rail through all. */
  readonly mode?: 'ruled' | 'smooth';
  /** Vertices per ring after resampling by arc length (default: the largest ring size, at least 3). */
  readonly samples?: number;
  readonly label?: string;
  readonly role?: string;
}

const MAX_SAMPLES = 256;

function __loft_bad(
  expected: string,
  detail: Record<string, unknown> = {},
): Result<never, ModelingError> {
  return err(
    modelingError('model-invalid-argument', expected, { brep: 'brep-bad-argument', ...detail }),
  );
}

function validateLoftInput(options: LoftOptions): Result<void, ModelingError> {
  const { sections } = options;
  if (!Array.isArray(sections) || sections.length < 2) {
    return __loft_bad('at least two loft sections', { reason: 'too-few-sections' });
  }
  const mode = options.mode ?? 'smooth';
  if (mode !== 'ruled' && mode !== 'smooth') return __loft_bad('mode ruled or smooth', { mode });
  for (let si = 0; si < sections.length; si++) {
    const section = sections[si] as LoftSection | undefined;
    if (section === undefined || !Array.isArray(section.profile)) {
      return __loft_bad('a non-degenerate polygonal profile with at least 3 finite points', {
        section: si,
      });
    }
    if (section.holes !== undefined && !Array.isArray(section.holes)) {
      return __loft_bad('holes that are non-degenerate polygonal rings', { section: si });
    }
    if (section.frame === undefined) {
      return __loft_bad('an orthonormal right-handed section frame', {
        reason: 'missing-frame',
        section: si,
      });
    }
  }
  if (
    options.samples !== undefined &&
    (!Number.isInteger(options.samples) || options.samples < 3 || options.samples > MAX_SAMPLES)
  ) {
    return __loft_bad(`an integer sample count from 3 through ${MAX_SAMPLES}`, {
      samples: options.samples,
    });
  }
  return ok(undefined);
}

function __loft_unwrapShape(
  res: KernelResult<RustBrepDomainOutcome<Shape>>,
): Result<Shape, ModelingError> {
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) {
    const e = res.value.error;
    return err(
      modelingError(e.code as ModelingErrorCode, e.expected, e.detail, e.hint ?? undefined),
    );
  }
  return ok(deepFreeze(res.value.value));
}

/** Lofts planar polygonal sections (optionally with holes and different vertex counts) into one solid. */
export function loft(options: LoftOptions): Result<Shape, ModelingError> {
  const checked = validateLoftInput(options);
  if (!checked.ok) return checked;
  return __loft_unwrapShape(rustBrepLoft(options));
}

export interface SweepOptions extends ToleranceOptions {
  /** Closed polygonal outline in the start frame's xy plane. */
  readonly profile: readonly P2[];
  /** Through holes in the profile plane. */
  readonly holes?: readonly (readonly P2[])[];
  /** Centerline; supported kinds are line, circle, ellipse and NURBS. */
  readonly path: Curve;
  /** Path interval; defaults to [0, 1] for line and [0, 2*pi] for circles and ellipses. */
  readonly range?: readonly [number, number];
  /** Number of interpolation stations for a curved path (2 through 128). */
  readonly stations?: number;
  /** Maximum allowed station-fit error relative to the profile/path extent (default 0.06). */
  readonly fitTolerance?: number;
  /** Total rotation of the profile about the moving tangent, in radians. */
  readonly twist?: number;
  /** Preferred x direction for the start frame. */
  readonly xHint?: P3;
  readonly label?: string;
  readonly role?: string;
}

function __sweep_bad(
  expected: string,
  detail: Record<string, unknown> = {},
): Result<never, ModelingError> {
  return err(
    modelingError('model-invalid-argument', expected, { brep: 'brep-bad-argument', ...detail }),
  );
}

function validateSweepInput(options: SweepOptions): Result<void, ModelingError> {
  if (!Array.isArray(options.profile)) {
    return __sweep_bad('a non-degenerate polygonal profile with at least 3 finite points');
  }
  if (options.holes !== undefined && !Array.isArray(options.holes)) {
    return __sweep_bad('holes that are non-degenerate polygonal rings');
  }
  if (
    options.path === undefined ||
    !['line', 'circle', 'ellipse', 'nurbs'].includes(options.path.kind)
  ) {
    return __sweep_bad('a line, circle, ellipse or NURBS path');
  }
  if (
    options.stations !== undefined &&
    (!Number.isInteger(options.stations) || options.stations < 2 || options.stations > 128)
  ) {
    return __sweep_bad('an integer station count from 2 through 128', {
      stations: options.stations,
    });
  }
  return ok(undefined);
}

function __sweep_unwrapShape(
  res: KernelResult<RustBrepDomainOutcome<Shape>>,
): Result<Shape, ModelingError> {
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) {
    const e = res.value.error;
    return err(
      modelingError(e.code as ModelingErrorCode, e.expected, e.detail, e.hint ?? undefined),
    );
  }
  return ok(deepFreeze(res.value.value));
}

/** Sweep a closed polygonal profile (with optional holes) along a curve path, delegated to Rust/WASM. */
export function sweep(options: SweepOptions): Result<Shape, ModelingError> {
  const checked = validateSweepInput(options);
  if (!checked.ok) return checked;
  return __sweep_unwrapShape(rustBrepSweep(options));
}

export interface PipeElbowOptions extends ToleranceOptions {
  /** Centreline bend radius about the z axis; must exceed `outer`. */
  readonly bend: number;
  /** Outer tube radius. */
  readonly outer: number;
  /** Bore radius, 0 < inner < outer. */
  readonly inner: number;
  /** Length of each straight leg measured from the bend tangent point. */
  readonly leg: number;
  readonly label?: string;
}

function __elbow_unwrapShape(
  res: KernelResult<RustBrepDomainOutcome<Shape>>,
): Result<Shape, ModelingError> {
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) {
    const e = res.value.error;
    return err(
      modelingError(e.code as ModelingErrorCode, e.expected, e.detail, e.hint ?? undefined),
    );
  }
  return ok(deepFreeze(res.value.value));
}

/** A hollow 90 degree pipe elbow in the xy plane. */
export function pipeElbow(options: PipeElbowOptions): Result<Shape, ModelingError> {
  return __elbow_unwrapShape(rustBrepPipeElbow(options));
}

export interface HousingOptions {
  /** Base box size [x, y, z], centred on the origin. */
  readonly size: readonly [number, number, number];
  /** Boss on the top and bottom of the base at this x position, centred on y = 0. */
  readonly bossX: number;
  readonly bossRadius: number;
  /** Total boss height; the boss is raised to z = H/2 and must extend past both faces. */
  readonly bossHeight: number;
  /** Through-bore at the same x position as the boss. */
  readonly boreRadius: number;
  readonly label?: string;
}

function __housing_unwrapShape(
  res: KernelResult<RustBrepDomainOutcome<Shape>>,
): Result<Shape, ModelingError> {
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) {
    const e = res.value.error;
    return err(
      modelingError(e.code as ModelingErrorCode, e.expected, e.detail, e.hint ?? undefined),
    );
  }
  return ok(deepFreeze(res.value.value));
}

/** A rectangular base with one cylindrical boss unioned on and one through-bore cut through it. */
export function housing(options: HousingOptions): Result<Shape, ModelingError> {
  return __housing_unwrapShape(rustBrepHousing(options));
}

export interface TubOptions extends ToleranceOptions {
  /** Outer rectangle as [xmin, ymin, xmax, ymax] in the world xy plane. */
  readonly outer: readonly [number, number, number, number];
  /** Outer height from z = 0 to z = height; the top is open. */
  readonly height: number;
  /** Wall thickness per side: [xmin, ymin, xmax, ymax] inward offsets. A zero side is not allowed. */
  readonly walls: readonly [number, number, number, number];
  /** Floor thickness measured up from z = 0. */
  readonly floor: number;
  readonly label?: string;
}

function __tub_unwrapShape(
  res: KernelResult<RustBrepDomainOutcome<Shape>>,
): Result<Shape, ModelingError> {
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) {
    const e = res.value.error;
    return err(
      modelingError(e.code as ModelingErrorCode, e.expected, e.detail, e.hint ?? undefined),
    );
  }
  return ok(deepFreeze(res.value.value));
}

/** A rectangular open-top tub with an independent thickness on each of its four walls. */
export function tub(options: TubOptions): Result<Shape, ModelingError> {
  return __tub_unwrapShape(rustBrepTub(options));
}

export interface DraftedPrismOptions extends ToleranceOptions {
  /** Convex outline in the world xy plane, either winding, without collinear vertices. */
  readonly profile: readonly P2[];
  /** Extent along +z from the bottom face at z = 0. */
  readonly height: number;
  /** Draft angle from the z axis in radians, 0 <= angle < pi/2. Sides lean inward as they rise. */
  readonly angle: number;
  readonly label?: string;
}

function __draft_unwrapShape(
  res: KernelResult<RustBrepDomainOutcome<Shape>>,
): Result<Shape, ModelingError> {
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) {
    const e = res.value.error;
    return err(
      modelingError(e.code as ModelingErrorCode, e.expected, e.detail, e.hint ?? undefined),
    );
  }
  return ok(deepFreeze(res.value.value));
}

/**
 * A convex prism whose side faces are tilted inward by a draft angle. The bottom face is the
 * profile at z = 0; the top face is the profile mitred inward by `height * tan(angle)`, so each
 * side is a plane through its bottom edge and its inward-shifted top edge.
 */
export function draftedPrism(options: DraftedPrismOptions): Result<Shape, ModelingError> {
  if (!Array.isArray(options.profile)) {
    return brepFail('brep-bad-argument', 'profile of at least 3 points');
  }
  return __draft_unwrapShape(rustBrepDraftedPrism(options));
}

export interface PatternLine {
  readonly origin: P3;
  readonly direction: P3;
}

export interface LinearPatternOptions {
  /** Direction of the row; normalised. */
  readonly direction: P3;
  /** Distance between neighbouring copies, > 0. */
  readonly spacing: number;
  /** Copies including the original, an integer in [1, 4096]. */
  readonly count: number;
}

export interface CircularPatternOptions {
  readonly axis: PatternLine;
  /** Copies including the original, an integer in [1, 4096]. */
  readonly count: number;
  /** Total angle in radians, default a full turn (copies then step by sweep / count; else by sweep / (count - 1)). */
  readonly sweep?: number;
}

const __pattern_bad = (expected: string, ids: Record<string, unknown> = {}) =>
  brepFail<never>('brep-bad-argument', expected, ids);

const finite3 = (p: unknown): p is P3 =>
  Array.isArray(p) && p.length === 3 && p.every((x) => typeof x === 'number' && Number.isFinite(x));

function validCount(count: number): boolean {
  return Number.isInteger(count) && count >= 1 && count <= BREP_LIMITS.faces;
}

function unwrapBrep<T>(res: KernelResult<RustBrepDomainOutcome<T>>): Result<T, ModelingError> {
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) {
    const e = res.value.error;
    return err(
      modelingError(e.code as ModelingErrorCode, e.expected, e.detail, e.hint ?? undefined),
    );
  }
  return ok(res.value.value);
}

function unwrapShapes(
  res: KernelResult<RustBrepDomainOutcome<readonly Shape[]>>,
): Result<Shape[], ModelingError> {
  const out = unwrapBrep(res);
  return out.ok ? ok(out.value.map((s) => deepFreeze(s))) : out;
}

/** `count` copies of `tool` in a row; copy 0 is `tool` itself. */
export function linearPattern(
  tool: Shape,
  options: LinearPatternOptions,
): Result<Shape[], ModelingError> {
  if (!finite3(options.direction)) return __pattern_bad('a finite non-zero direction');
  if (!validCount(options.count)) return __pattern_bad('an integer count in [1, 4096]');
  return unwrapShapes(rustBrepLinearPattern(tool, options));
}

/** `count` copies of `tool` turned about `axis`; copy 0 is `tool` itself. */
export function circularPattern(
  tool: Shape,
  options: CircularPatternOptions,
): Result<Shape[], ModelingError> {
  if (!finite3(options.axis?.direction) || !finite3(options.axis?.origin)) {
    return __pattern_bad('an axis with a finite origin and a finite non-zero direction');
  }
  if (!validCount(options.count)) return __pattern_bad('an integer count in [1, 4096]');
  return unwrapShapes(rustBrepCircularPattern(tool, options));
}

/** `tool` and its half turn about `line`. */
export function mirrorPair(tool: Shape, line: PatternLine): Result<Shape[], ModelingError> {
  if (!finite3(line?.direction) || !finite3(line?.origin)) {
    return __pattern_bad('a line with a finite origin and a finite non-zero direction');
  }
  return unwrapShapes(rustBrepMirrorPair(tool, line));
}

/** Applies each tool copy to `base` in order with `op`; stops at the first copy the boolean refuses. */
export function applyPattern(
  base: Shape,
  tools: readonly Shape[],
  op: BooleanOp = 'difference',
): Result<Shape, ModelingError> {
  const out = unwrapBrep(rustBrepApplyPattern(base, tools, op));
  return out.ok ? ok(deepFreeze(out.value)) : out;
}

/**
 * A rigid placement: a proper rotation (rows of `rot` are its axes) followed by a translation.
 * Only rigid motions are accepted, so distances, angles and every pcurve in face (u, v) are preserved.
 */
export interface Placement {
  readonly rot: readonly [P3, P3, P3];
  readonly t: P3;
}

/** The identity placement. */
export const IDENTITY_PLACEMENT: Placement = {
  rot: [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ],
  t: [0, 0, 0],
};

/** Rotation about a coordinate axis by `angle` radians (right-handed). */
export function axisRotation(axis: 0 | 1 | 2, angle: number): Placement['rot'] {
  const c = cos(angle);
  const s = sin(angle);
  if (axis === 0) {
    return [
      [1, 0, 0],
      [0, c, -s],
      [0, s, c],
    ];
  }
  if (axis === 1) {
    return [
      [c, 0, s],
      [0, 1, 0],
      [-s, 0, c],
    ];
  }
  return [
    [c, -s, 0],
    [s, c, 0],
    [0, 0, 1],
  ];
}

/**
 * Moves a shape rigidly. Topology, pcurves and tolerances are unchanged; every 3D point, frame, NURBS
 * control point and line direction is carried by the placement. The move is exact for every surface
 * and curve kind; cached evaluator state is keyed by object identity, so the moved data starts fresh.
 */
export function transformShape(shape: Shape, placement: Placement): Result<Shape, ModelingError> {
  return unwrapBrepShape(rustBrepTransformShape(shape, placement));
}
