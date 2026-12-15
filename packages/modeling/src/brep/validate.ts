import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type KernelResult,
  type RustBrepContinuityReport,
  type RustBrepDomainOutcome,
  rustBrepColliderFit,
  rustBrepDeriveFeatureConstraints,
  rustBrepDeserializeJson,
  rustBrepFindDefects,
  rustBrepHeal,
  rustBrepInspectConstraints,
  rustBrepMeasureContinuity,
  rustBrepSerializeJson,
  rustBrepShapeSurfaces,
  rustBrepValidate,
} from '@forgeax/modeling-kernel';
import { type ModelingError, type ModelingErrorCode, modelingError } from '../errors';
import { kernelErrorToModelingError } from '../mesh-store-rust';
import type { NurbsSurface } from '../nurbs';
import type { Point2 } from '../primitives';
import type { EditResult } from './edit';
import { unwrapBrepDomain, unwrapBrepShape } from './ops';
import { type BrepIssue, precheckJsShape } from './structure';
import { brepError, brepFail, deepFreeze, type Shape } from './types';
import type { P3 } from './vec';

export type { BrepIssue };

export interface ShellTopology {
  readonly vertices: number;
  readonly edges: number;
  readonly faces: number;
  readonly euler: number;
  readonly genus: number;
}

/** Exact solid facts, present only when the Shape validates. */
export interface SolidReport {
  readonly source: 'exact';
  readonly volume: number;
  /** Present only when a density option was supplied. */
  readonly mass?: number;
}

export interface ValidationOptions {
  /** Mass density; must be a finite number above 0. */
  readonly density?: number;
}

export interface ValidationReport {
  readonly ok: boolean;
  readonly issues: readonly BrepIssue[];
  /** Per shell; degenerate edges (poles, apexes) are not edges of the surface complex. */
  readonly shells: readonly ShellTopology[];
  readonly solid?: SolidReport;
}

const settled = new WeakMap<Shape, ValidationReport>();

/** A Shape whose top level and tables are all frozen is an immutable value, so its report cannot go stale. */
function isImmutable(shape: Shape): boolean {
  return (
    Object.isFrozen(shape) &&
    Object.isFrozen(shape.vertices) &&
    Object.isFrozen(shape.curves) &&
    Object.isFrozen(shape.surfaces) &&
    Object.isFrozen(shape.edges) &&
    Object.isFrozen(shape.coedges) &&
    Object.isFrozen(shape.loops) &&
    Object.isFrozen(shape.faces) &&
    Object.isFrozen(shape.shells)
  );
}

function validateShape(shape: Shape, options?: ValidationOptions): ValidationReport {
  const density = options?.density;
  if (
    density !== undefined &&
    !(typeof density === 'number' && Number.isFinite(density) && density > 0)
  ) {
    return {
      ok: false,
      issues: [{ code: 'brep-bad-argument', message: 'a finite density above 0', ids: {} }],
      shells: [],
    };
  }
  const guard = precheckJsShape(shape);
  if (guard !== undefined) return { ok: false, issues: [guard], shells: [] };
  const res = rustBrepValidate(shape, options);
  if (!res.ok) {
    return {
      ok: false,
      issues: [{ code: 'brep-bad-argument', message: res.error.reason, ids: {} }],
      shells: [],
    };
  }
  return res.value as ValidationReport;
}

/**
 * Structural and geometric consistency of a Shape; never throws. An immutable Shape is validated once: the
 * assembler validates every Shape it builds, so a kernel result passed back in as an operand is not re-measured.
 */
export function validate(shape: Shape, options?: ValidationOptions): ValidationReport {
  try {
    if (options !== undefined || shape === null || typeof shape !== 'object' || !isImmutable(shape))
      return validateShape(shape, options);
    const known = settled.get(shape);
    if (known !== undefined) return known;
    const report = validateShape(shape, options);
    settled.set(shape, report);
    return report;
  } catch {
    return {
      ok: false,
      issues: [{ code: 'brep-bad-argument', message: 'a well-formed Shape value', ids: {} }],
      shells: [],
    };
  }
}

/** Floor of every tolerance: below this f64 geometry carries no information. */
export const TOL_FLOOR = 1e-9;

export interface ToleranceOptions {
  readonly tol?: number;
  readonly maxTol?: number;
}

export interface ToleranceModel {
  readonly tol: number;
  readonly maxTol: number;
}

/**
 * One face patch. It has the shape of the kernel's `NamedSurface`, so the list goes straight into
 * `checkSurfaceQuality`, `highlightLines`, `surfaceDeviation` and the other surface views.
 */
export interface ShapePatch {
  readonly name: string;
  readonly surface: NurbsSurface;
  /** Boundary loops of the regions trimmed away, in the normalized domain ([0, 1] x [0, 1]). */
  readonly trims?: readonly (readonly Point2[])[];
}

/** Exact NURBS views of Shape faces, with the source face index for every emitted patch. */
export interface ShapeSurfaces {
  readonly surfaces: ShapePatch[];
  readonly faces: number[];
  readonly skipped: { readonly face: number; readonly reason: string }[];
}

/** Circular carrier spans are split into exact rational arcs no wider than this angle. */
export interface ShapeSurfacesOptions {
  readonly arcDegrees?: 90 | 120;
}

/**
 * Convert analytic carriers and rectangular NURBS domains exactly into NURBS patches. Full periodic turns
 * are split into arcs of at most `arcDegrees`. Curved inner trims are sampled polylines; NURBS carrier trims
 * and non-rectangular outer boundaries are not masked because `trims` only represents removed regions.
 */
export function shapeSurfaces(
  shape: Shape,
  options: ShapeSurfacesOptions = {},
): Result<ShapeSurfaces, ModelingError> {
  if (options === null || typeof options !== 'object') {
    return err(modelingError('model-invalid-argument', 'options is an object', { options }));
  }
  const arcDegrees = options.arcDegrees ?? 90;
  if (arcDegrees !== 90 && arcDegrees !== 120) {
    return err(modelingError('model-invalid-argument', 'arcDegrees is 90 or 120', { arcDegrees }));
  }
  const guard = precheckJsShape(shape);
  if (guard !== undefined) return err(brepError(guard.code, guard.message, guard.ids));
  const res = unwrapBrepDomain(rustBrepShapeSurfaces(shape, { arcDegrees }));
  if (!res.ok) return res;
  return ok({
    surfaces: [...res.value.surfaces] as ShapePatch[],
    faces: [...res.value.faces],
    skipped: [...res.value.skipped],
  });
}

/**
 * How well two faces join along an edge, worst to best:
 * `open` the two faces do not meet; `G0` they meet in a crease; `G1` the normals agree;
 * `G2` the normals and the normal curvature across the edge agree.
 */
export type Continuity = 'open' | 'G0' | 'G1' | 'G2';

export interface ContinuityOptions {
  /** Face-to-face distance above which an edge is `open`; default `shape.maxTol`. */
  readonly gapTol?: number;
  /** Normal angle in radians above which an edge is a crease (`G0`); default 1e-4. */
  readonly angleTol?: number;
  /** Relative cross-edge normal curvature difference above which a tangent edge is only `G1`; default 0.02. */
  readonly curvatureTol?: number;
  /** Samples per edge, at the midpoints of equal parameter intervals; default 9. */
  readonly samples?: number;
}

export interface ContinuitySample {
  /** Edge parameter. */
  readonly t: number;
  readonly point: P3;
  /** Distance between the two faces' surface points at the edge's pcurves. */
  readonly gap: number;
  /** Angle between the two outward face normals, radians. */
  readonly angle: number;
  /** Signed normal curvature across the edge on each face (positive where the outward normal diverges, convex); undefined at a degenerate parametrisation. */
  readonly curvature: readonly [number, number] | undefined;
  readonly grade: Continuity;
}

export interface EdgeContinuity {
  readonly edge: number;
  readonly faces: readonly [number, number];
  /** Both uses belong to one face (a periodic seam). */
  readonly seam: boolean;
  /** The worst sample's grade. */
  readonly grade: Continuity;
  readonly gap: number;
  readonly angle: number;
  /** Largest absolute curvature difference over the samples that could evaluate curvature. */
  readonly curvatureJump: number | undefined;
  /** Samples whose curvature could not be evaluated; they count as `G1` at best. */
  readonly unevaluated: number;
  readonly samples: readonly ContinuitySample[];
}

export interface ContinuitySkip {
  readonly edge: number;
  readonly reason: 'boundary' | 'non-manifold' | 'degenerate';
}

export interface ContinuityReport {
  readonly edges: readonly EdgeContinuity[];
  /** Edges that carry no pair of faces to compare. */
  readonly skipped: readonly ContinuitySkip[];
  readonly counts: Readonly<Record<Continuity, number>>;
}

function normalizeReport(raw: RustBrepContinuityReport): ContinuityReport {
  return {
    edges: raw.edges.map((e) => ({
      edge: e.edge,
      faces: e.faces,
      seam: e.seam,
      grade: e.grade,
      gap: e.gap,
      angle: e.angle,
      curvatureJump: e.curvatureJump,
      unevaluated: e.unevaluated,
      samples: e.samples.map((s) => ({
        t: s.t,
        point: s.point,
        gap: s.gap,
        angle: s.angle,
        curvature: s.curvature,
        grade: s.grade,
      })),
    })),
    skipped: raw.skipped,
    counts: raw.counts,
  };
}

/**
 * Per edge G0 / G1 / G2 measure straight from the exact surfaces and pcurves, never a tessellation.
 * G2 compares the normal curvature of each face in the direction across the edge, the usual cross-boundary
 * curvature continuity; it is a measurement at sample points, not a proof between them.
 */
export function measureContinuity(
  shape: Shape,
  options: ContinuityOptions = {},
): Result<ContinuityReport, ModelingError> {
  const guard = precheckJsShape(shape);
  if (guard !== undefined) return err(brepError(guard.code, guard.message, guard.ids));
  const res = unwrapBrepDomain(rustBrepMeasureContinuity(shape, options));
  return res.ok ? ok(normalizeReport(res.value)) : res;
}

/**
 * What a quad layout must honour along a B-rep curve. The set is closed on purpose: a consumer switches on
 * `kind` only, never on `origin`.
 *
 * - `align-tangent`: the first row of quads runs along the curve, so the cross edges meet it at 90 degrees.
 * - `even-count`: the total sample count of the listed edges is even (a trimmed face pairs triangles into quads).
 * - `continue-across`: quad rows continue through the listed tangent-continuous edges into the neighbour face.
 */
export type ConstraintKind = 'align-tangent' | 'even-count' | 'continue-across';

/** Which B-rep fact produced the constraint; informational, for inspection and tests. */
export type ConstraintOrigin = 'trim-loop' | 'sharp-edge' | 'g1-chain';

export interface FeatureConstraint {
  /** Stable across runs: `<kind>:<origin>:<key>` built from B-rep ids. */
  readonly id: string;
  readonly kind: ConstraintKind;
  readonly origin: ConstraintOrigin;
  /**
   * B-rep edge ids; for a trim loop in loop order, degenerate (pole) edges left out. Every consumer samples these
   * edges once and publishes the same mesh ids to every face in `faces` (ring-id sharing).
   */
  readonly edges: readonly number[];
  /** Every face that uses one of `edges`, ascending. */
  readonly faces: readonly number[];
  /** Set for `trim-loop`: the loop index in `shape.loops`. */
  readonly loop?: number;
  /** Fail closed (`model-partial`) when unmet, instead of dropping the constraint. */
  readonly hard: boolean;
}

export interface FeatureConstraintSet {
  readonly constraints: readonly FeatureConstraint[];
  /** Faces whose boundary is trimmed: holes, or an outer loop that is not an iso-rectangle. */
  readonly trimmedFaces: readonly number[];
}

export function constraintsOfFace(set: FeatureConstraintSet, face: number): FeatureConstraint[] {
  return set.constraints.filter((c) => c.faces.includes(face));
}

/**
 * Derives the constraints from topology and surface kinds only (exact continuity grades from
 * `measureContinuity`, never a tessellation).
 */
export function deriveFeatureConstraints(
  shape: Shape,
): Result<FeatureConstraintSet, ModelingError> {
  const guard = precheckJsShape(shape);
  if (guard !== undefined) return err(brepError(guard.code, guard.message, guard.ids));
  return unwrapBrepDomain(rustBrepDeriveFeatureConstraints(shape));
}

export interface ConstraintInspection {
  readonly constraints: readonly FeatureConstraint[];
  readonly byKind: Readonly<Record<ConstraintKind, number>>;
  readonly byOrigin: Readonly<Record<ConstraintOrigin, number>>;
  readonly trimmedFaces: readonly number[];
}

/** A JSON-safe summary for AI callers: the derived set plus counts per kind and origin. */
export function inspectConstraints(shape: Shape): Result<ConstraintInspection, ModelingError> {
  const guard = precheckJsShape(shape);
  if (guard !== undefined) return err(brepError(guard.code, guard.message, guard.ids));
  return unwrapBrepDomain(rustBrepInspectConstraints(shape));
}

/**
 * Data-only fit of a B-rep shape by simple collider primitives. Nothing here
 * creates a physics collider; consumers decide whether a candidate is usable.
 * Volumes are exact (`measure`); deviations are measured over tessellated
 * surface samples, so they carry the tessellation error of `angle`.
 */
export interface ColliderFitOptions {
  /** Tessellation angle in radians; default pi / 64 (the normals-contract step). */
  readonly angle?: number;
  readonly chord?: number;
}

/**
 * `maxDeviation` is measured over the tessellated surface samples only. It is a sampled
 * diagnostic, not a Hausdorff bound: surface between samples is not measured, and it never
 * bounds the distance from the shape to the primitive. A box reports the largest distance from a
 * sample to its nearest box face, one-sided because the samples lie inside the box they define.
 * A sphere or capsule reports the largest absolute radial error. Do not use it as a guaranteed
 * fit tolerance.
 */
export type ColliderCandidate =
  | {
      readonly kind: 'box';
      readonly center: P3;
      readonly half: P3;
      readonly volumeRatio: number;
      readonly maxDeviation: number;
    }
  | {
      readonly kind: 'sphere';
      readonly center: P3;
      readonly radius: number;
      readonly volumeRatio: number;
      readonly maxDeviation: number;
    }
  | {
      readonly kind: 'capsule';
      readonly center: P3;
      readonly axis: 0 | 1 | 2;
      readonly radius: number;
      readonly halfLength: number;
      readonly volumeRatio: number;
      readonly maxDeviation: number;
    }
  | {
      /** Hull of the surface samples. Deviation is not reported: every sample is a hull generator. */
      readonly kind: 'convex-hull';
      readonly faces: number;
      readonly volumeRatio: number;
    };

export interface ColliderFitReport {
  readonly shapeVolume: number;
  readonly sampleCount: number;
  readonly candidates: readonly ColliderCandidate[];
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

/** Fit box, sphere, capsule, and convex-hull collider candidates to a B-rep shape, delegated to Rust/WASM. */
export function colliderFit(
  shape: Shape,
  options: ColliderFitOptions = {},
): Result<ColliderFitReport, ModelingError> {
  return unwrapBrep(rustBrepColliderFit(shape, options));
}

export interface HealOptions {
  /**
   * Vertices closer than this are one vertex, edges shorter than this and faces thinner than this are slivers,
   * and unsewn edges closer than this are one edge; default `shape.maxTol`, the largest tolerance a Shape allows.
   */
  readonly tol?: number;
}

export type Defect =
  /** Two vertices that no edge joins, closer than `tol`. */
  | {
      readonly kind: 'duplicate-vertex';
      readonly vertices: readonly [number, number];
      readonly distance: number;
    }
  /** An edge's curve ends farther from its vertex than `max(vertex.tol, edge.tol)`. */
  | {
      readonly kind: 'vertex-gap';
      readonly vertex: number;
      readonly edge: number;
      readonly gap: number;
    }
  /** An edge's curve leaves its face surface by more than `max(edge.tol, shape.tol)` along a coedge. */
  | { readonly kind: 'edge-gap'; readonly edge: number; readonly gap: number }
  /** A non-degenerate edge used by one face. */
  | { readonly kind: 'free-edge'; readonly edge: number }
  | { readonly kind: 'sliver-edge'; readonly edge: number; readonly length: number }
  /** `width = 2 area / perimeter`. */
  | { readonly kind: 'sliver-face'; readonly face: number; readonly width: number };

export type DefectKind = Defect['kind'];

export type RepairKind =
  | 'merge-vertices'
  | 'raise-edge-tolerance'
  | 'fit-vertex'
  | 'sew-edges'
  | 'merge-sliver-face'
  | 'merge-sliver-edge';

/** One applied repair; ids are those of the input Shape, `at` is where it happened. */
export interface Repair {
  readonly kind: RepairKind;
  readonly at: P3;
  /** The gap, merge spread, sliver length or sliver width the repair removed or absorbed. */
  readonly amount: number;
  readonly vertices: readonly number[];
  readonly edges: readonly number[];
  readonly faces: readonly number[];
}

export interface Unrepaired {
  /** Ids of the healed Shape. */
  readonly defect: Defect;
  readonly reason: string;
}

export interface HealReport {
  /** Defects of the input Shape, by input ids. */
  readonly before: readonly Defect[];
  readonly repairs: readonly Repair[];
  readonly unrepaired: readonly Unrepaired[];
  readonly issuesBefore: readonly BrepIssue[];
  readonly issuesAfter: readonly BrepIssue[];
  /** The healed Shape passes `validate`. */
  readonly valid: boolean;
  /** Checks that could not run (a sliver-face check needs measurable faces). */
  readonly notes: readonly string[];
}

export interface HealResult extends EditResult {
  readonly report: HealReport;
}

/** Detect duplicate vertices, vertex/edge gaps, free edges and slivers on `shape`. */
export function findDefects(
  shape: Shape,
  options: HealOptions = {},
): Result<readonly Defect[], ModelingError> {
  const guard = precheckJsShape(shape);
  if (guard !== undefined) return err(brepError(guard.code, guard.message, guard.ids));
  return unwrapBrepDomain(rustBrepFindDefects(shape, options));
}

/** Heal bounded-tolerance defects on `shape` and return the repaired shape, provenance and report. */
export function heal(shape: Shape, options: HealOptions = {}): Result<HealResult, ModelingError> {
  const guard = precheckJsShape(shape);
  if (guard !== undefined) return err(brepError(guard.code, guard.message, guard.ids));
  const res = unwrapBrepDomain(rustBrepHeal(shape, options));
  if (!res.ok) return res;
  const report = res.value.report as HealReport;
  const outShape = report.repairs.length === 0 ? shape : deepFreeze(res.value.shape as Shape);
  return ok({
    shape: outShape,
    provenance: res.value.provenance,
    report,
  });
}

/** Document tag; a reader refuses any other `format` and any `version` it does not know. */
export const BREP_JSON_FORMAT = 'forgeax-brep';
export const BREP_JSON_VERSION = 1;

const SURFACE_KINDS = ['plane', 'cylinder', 'sphere', 'cone', 'torus', 'nurbs'] as const;
const CURVE_KINDS = ['line', 'circle', 'ellipse', 'nurbs'] as const;
const PCURVE_KINDS = ['line', 'circle', 'nurbs'] as const;

function schemaError(
  reason: string,
  path: string,
  extra?: Readonly<Record<string, unknown>>,
): Result<never, ModelingError> {
  return brepFail('brep-bad-argument', 'a forgeax-brep document this version can read', {
    reason,
    path,
    ...extra,
  });
}

function checkKindList(
  items: unknown,
  path: string,
  name: string,
  known: readonly string[],
  extract: (item: unknown) => unknown,
): Result<never, ModelingError> | undefined {
  if (!Array.isArray(items)) return schemaError('not-an-array', path);
  for (let i = 0; i < items.length; i++) {
    const raw = extract(items[i]);
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      return schemaError('not-an-object', `${path}[${i}]`);
    }
    const kind = (raw as Record<string, unknown>).kind;
    if (typeof kind !== 'string' || !known.includes(kind)) {
      return schemaError(`unknown-${name}-kind`, `${path}[${i}].kind`, {
        kind: typeof kind === 'string' ? kind : typeof kind,
        known: [...known],
      });
    }
  }
  return undefined;
}

function precheckSerializeInput(value: unknown): Result<never, ModelingError> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return schemaError('not-an-object', '$');
  }
  const src = value as Record<string, unknown>;
  const sErr = checkKindList(src.surfaces, '$.surfaces', 'surface', SURFACE_KINDS, (x) => x);
  if (sErr !== undefined) return sErr;
  const cErr = checkKindList(src.curves, '$.curves', 'curve', CURVE_KINDS, (x) => x);
  if (cErr !== undefined) return cErr;
  return checkKindList(
    src.coedges,
    '$.coedges',
    'pcurve',
    PCURVE_KINDS,
    (x) => (x as { pcurve?: unknown } | null)?.pcurve,
  );
}

/**
 * The exact JSON text of a Shape: finite doubles print in the shortest form that parses back to the
 * same bits (and `-0` is kept), keys follow one fixed order, so equal Shapes give equal text and
 * a digest of the text is a digest of the Shape. Never reads a kind it does not know.
 */
export function serializeShape(value: Shape): Result<string, ModelingError> {
  const pre = precheckSerializeInput(value);
  if (pre !== undefined) return pre;
  return unwrapBrepDomain(rustBrepSerializeJson(value));
}

/**
 * Parse text from {@link serializeShape}. Strict: an unknown `format`, `version`, surface / curve /
 * pcurve kind, field or malformed value is a `model-invalid-argument` error whose `detail.reason`
 * and `detail.path` name it; a document that parses but is not an indexable Shape reports the
 * structural issue instead. The result is frozen.
 */
export function deserializeShape(text: string): Result<Shape, ModelingError> {
  if (typeof text !== 'string') return schemaError('invalid-json', '$');
  return unwrapBrepShape(rustBrepDeserializeJson(text));
}
