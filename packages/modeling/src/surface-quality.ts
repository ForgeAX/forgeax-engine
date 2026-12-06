import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type KernelResult,
  type RustFfDomainOutcome,
  type RustFfErrorPayload,
  rustFfCheckSurfaceQuality,
  rustFfClosestSidePoint,
  rustFfCurveFairness,
  rustFfInflectionRanges,
  rustFfIsoparm,
  rustFfMeasureEdge,
  rustFfMeasureEdgeTo,
} from '@forgeax/modeling-kernel';
import { type ModelingError, type ModelingErrorCode, modelingError } from './errors';
import type { Tuple3 } from './geom';
import { fieldOf, type HighlightOptions } from './highlight-lines';
import { kernelErrorToModelingError } from './mesh-store-rust';
import type { NurbsCurve, NurbsSurface } from './nurbs';
import type { Continuity, PatchSide } from './nurbs-surface';
import type { Point2 } from './primitives';
import type { Coverage, Issue } from './report';

export { sideParameters } from './nurbs-surface';
/**
 * Surface-quality checks: continuity along the shared edges of NURBS
 * patches, control-net density, and the fairness of feature curves. Everything is
 * measured on the exact evaluated geometry and reported with its location.
 */
export type { Continuity, PatchSide };

/**
 * What makes a patch a transition: `kind` 'blend' a fillet or blend band, 'corner' a quad of
 * a setback corner fill; `continuity` what it holds at its contact edges (the blend's or
 * corner's continuity option, default G1).
 */
export interface PatchTransition {
  readonly kind: 'blend' | 'corner';
  readonly continuity: 'G1' | 'G2';
  /**
   * Largest gap its contact edges hold (a blend's fit target, `tolerance / 2`): the position
   * limit there when tighter than its class's, so a fit that stopped short is a finding.
   */
  readonly gap?: number;
}

/** One seam of a surface call, as `m.diagnostics().surfaces` and the surface diagnostic report it. */
export interface SurfaceSeam {
  /** The owner patch (emitted first, its points are the seam's) and its side. */
  readonly a: string;
  readonly sideA: PatchSide;
  /** The other patch, which emits the owner's points along its side. */
  readonly b: string;
  /** `b`'s side, or `trimK`: the seam runs along `b`'s trim K (a blend's contact). */
  readonly sideB: PatchSide | `trim${number}`;
  /** Largest distance between the owner's seam points and `b`'s own side (measureEdge's gap), m. */
  readonly gap: number;
  /** Largest positional merge between the two patches' vertices, m (0: the seam joins by identity alone). */
  readonly weldMove: number;
  /** Where that merge happened. */
  readonly weldAt?: Tuple3;
}

export interface NamedSurface {
  readonly name: string;
  readonly surface: NurbsSurface;
  /**
   * Designed S-shapes: inflections allowed on this patch's isoparms running along u
   * (`u`) or along v (`v`), for example 1 in v for a wheel-arch flare. Overrides the
   * global `fairness.maxInflections` for this patch only; spikes and the rate still apply.
   */
  readonly inflections?: { readonly u?: number; readonly v?: number };
  /**
   * A transition patch, whose edges are of class 'blend' (see `PatchTransition`), and so are
   * the trim edges along it: corner quads' edges to other corner quads (the spokes) require at
   * most G1, the designed interior continuity; a `G1` blend band declares its contact edges
   * tangent breaks for highlight lines. A blend band's net counts only across it for density.
   */
  readonly transition?: PatchTransition;
  /**
   * Boundary loops of the regions trimmed away, in the normalized domain ([0, 1] x [0, 1]):
   * their edges are sampled too, as class 'trim' (class 'blend' along a transition patch).
   */
  readonly trims?: readonly (readonly Point2[])[];
  /**
   * The seams this patch owns (it was emitted first in its `m.surface` call): each shared
   * side pair with its measured gap and largest positional weld move.
   */
  readonly seams?: readonly SurfaceSeam[];
  /**
   * The tessellation criteria this patch was meshed with (`m.surface` `chord` in meters and
   * `angle` in degrees; defaults 0.001 and 12): the analytic bake bounds how far a ray bake of that
   * tessellation may differ from the exact patch (BK63).
   */
  readonly chord?: number;
  readonly angle?: number;
}

/** Which limits an edge is judged by: patch sides, edges of a transition patch, trim edges. */
export type EdgeClass = 'primary' | 'blend' | 'trim';

/** Per-class limits: gap (m), kink (degrees), curvature and curvature-rate jumps relative to the larger side. */
export interface EdgeLimits {
  readonly position?: number;
  readonly angle?: number;
  readonly curvatureRatio?: number;
  readonly rateRatio?: number;
}

/**
 * Surface-quality limits: G2 edges between primary and secondary surfaces 0.01 mm / 0.1 degree / 2 %
 * (G3 rate within 10 %), fillet edges 5 % with no G3 requirement, trim edges as primary.
 */
export const D09_CLASSES: Readonly<Record<EdgeClass, Required<EdgeLimits>>> = {
  primary: { position: 1e-5, angle: 0.1, curvatureRatio: 0.02, rateRatio: 0.1 },
  blend: { position: 1e-5, angle: 0.1, curvatureRatio: 0.05, rateRatio: Number.POSITIVE_INFINITY },
  trim: { position: 1e-5, angle: 0.1, curvatureRatio: 0.02, rateRatio: 0.1 },
};

/**
 * A styling feature line. `continuity`, when given, is what the shared edges lying on
 * it must reach: `G0` tags them a designed break (a crease, later blended), `G1` or
 * `G2` a smooth crossing. Every feature line is checked for fairness.
 */
export interface FeatureLine {
  readonly name: string;
  readonly curve: NurbsCurve;
  readonly continuity?: Continuity;
  /**
   * Designed S-curves: normalized parameter ranges `[t0, t1]` (0 to 1 along the curve)
   * that each hold one designed inflection. An inflection in a range is reported as
   * `designed`; a second one there, or any outside every range, still fails.
   */
  readonly inflections?: readonly (readonly [number, number])[];
}

export interface FairnessOptions {
  /** Curvature samples along each curve (default 256, 16 to 4096). */
  readonly samples?: number;
  /** Inflections allowed per curve (default 0). */
  readonly maxInflections?: number;
  /**
   * A curvature spike is a local peak that rises above both neighbouring valleys by
   * more than `spike` times the curve's median curvature (at least 1 / length) and is
   * narrower than a fifth of the curve, or one of three or more maxima that each stand
   * that far above their troughs, which is a ripple of any wavelength (default 0.5).
   */
  readonly spike?: number;
  /** Largest curvature rate |dk/ds|, 1/m^2 (per scene; default none). */
  readonly maxCurvatureRate?: number;
  /**
   * Largest rate ratio |dk/ds| x length / max curvature, dimensionless (default 15): a
   * quarter ellipse of axis ratio 3.3 reaches 8, a fair arc under 1, a densely
   * interpolated noisy trace over 50. Near-straight curves (max curvature x length below
   * 0.05, a sagitta of about a hundredth of the length) count as straight (ratio 0).
   */
  readonly maxRateRatio?: number;
}

export interface SurfaceQualityOptions {
  /** G0: largest gap along a shared edge, meters (default 1e-5, the D09 primary limit). */
  readonly position?: number;
  /** G1: largest kink across a shared edge, degrees (default 0.1, the D09 primary limit). */
  readonly angle?: number;
  /**
   * G2: largest jump of the cross-edge normal curvature, 1/m. Default per scene: 5 % of
   * the larger of the two curvatures, at least 0.01.
   */
  readonly curvature?: number;
  /** Floor of the per-scene G2 limit, 1/m (default 0.01; ignored with `curvature`). */
  readonly curvatureFloor?: number;
  /**
   * G3: largest jump of the cross-edge curvature rate dk/ds relative to the larger side
   * (default 0.1, floor 0.01 1/m^2).
   */
  readonly rate?: number;
  /**
   * Limits per edge class, overriding the ones above for that class (`D09_CLASSES` holds the
   * surface-quality values): 'primary' patch sides, 'blend' edges of a transition patch,
   * 'trim' edges along a trim loop.
   */
  readonly classes?: Partial<Readonly<Record<EdgeClass, EdgeLimits>>>;
  /** Continuity a shared edge must reach unless a feature line on it says otherwise (default G1). */
  readonly continuity?: Continuity;
  /** Sides closer than this are adjacent and get measured (default 1e-3 m, at least 10 x position). */
  readonly adjacency?: number;
  /**
   * Reach (m) within which a side facing another patch's side across an open gap is paired with
   * it and measured, so a seam left open wider than `adjacency` fails its position limit with
   * its real gap (default 0.1 m; at most `adjacency` turns the search off). Only partners that
   * lie across the side, near its tangent plane and with no nearer side between count.
   */
  readonly reach?: number;
  /** Samples per patch side (default 16, 2 to 256). */
  readonly samples?: number;
  /**
   * Control net limit: [longer direction, shorter direction] (default [8, 6]); a blend
   * transition's net is judged across only (its shorter direction).
   */
  readonly maxNet?: readonly [number, number];
  readonly fairness?: FairnessOptions;
  /**
   * Interior isoparms per direction checked for fairness on every patch (default 5, at
   * 1/6 ... 5/6 of the domain; 0 turns the check off). A panel whose control net ripples
   * shows inflections, spikes or a high rate ratio on them (`surface-fairness`).
   */
  readonly isoparms?: number;
  /** Highlight-line audit options (`highlightLines`). */
  readonly highlights?: HighlightOptions;
}

export interface SurfaceDensity {
  readonly name: string;
  /** Control points along u and v. */
  readonly net: readonly [number, number];
  readonly pass: boolean;
}

/** Where the largest deviation of one measure occurs: side parameter (normalized) and point. */
export interface Worst {
  readonly value: number;
  readonly t: number;
  readonly point: Tuple3;
}

export interface ContinuityEdge {
  readonly a: string;
  /** `a`'s side, or 'trim' for an edge along `a`'s trim loop number `trim`. */
  readonly sideA: PatchSide | 'trim';
  readonly trim?: number;
  readonly b: string;
  readonly sideB: PatchSide;
  /** Normalized parameter range of the shared part along `a`'s side. */
  readonly range: readonly [number, number];
  readonly samples: number;
  /** Samples left out at a run-out tip (a transition band under 1 % of its widest station). */
  readonly skipped: number;
  /** Largest gap (m), kink (degrees) and cross-edge curvature jump (1/m). */
  readonly gap: Worst;
  readonly angle: Worst;
  readonly curvature: Worst;
  /** Largest jump of the cross-edge curvature rate (1/m^2), measured where the edge is G2. */
  readonly rate: Worst;
  readonly class: EdgeClass;
  readonly achieved: Continuity | 'none';
  readonly required: Continuity;
  /** The feature line that sets `required`, when one runs along the edge. */
  readonly feature?: string;
  /** True when that feature line declares a designed break (G0). */
  readonly designedBreak: boolean;
  readonly pass: boolean;
}

export interface CurvePlace {
  readonly t: number;
  readonly point: Tuple3;
}

export interface CurveFairness {
  readonly name: string;
  readonly length: number;
  readonly maxCurvature: number;
  /** Inflections the line does not declare (see `FeatureLine.inflections`). */
  readonly inflections: readonly CurvePlace[];
  /** Inflections inside the line's declared ranges, one per range. */
  readonly designed: readonly CurvePlace[];
  readonly spikes: readonly (CurvePlace & {
    readonly curvature: number;
    readonly prominence: number;
  })[];
  /** Largest |dk/ds| (1/m^2), its ratio to max curvature / length, and where it occurs. */
  readonly curvatureRate: number;
  readonly rateRatio: number;
  readonly rateAt: CurvePlace;
  readonly pass: boolean;
}

export type SurfaceQualityCode =
  | 'surface-density'
  | 'surface-continuity'
  | 'curve-inflection'
  | 'curve-spike'
  | 'curve-curvature-rate'
  | 'surface-fairness'
  | 'highlight'
  | 'nothing-checked';

export interface SurfaceQualityReport {
  readonly pass: boolean;
  readonly thresholds: {
    readonly position: number;
    readonly angle: number;
    /** Absolute G2 limit, or undefined for the per-scene default. */
    readonly curvature?: number;
    readonly rate: number;
    readonly classes: Partial<Readonly<Record<EdgeClass, EdgeLimits>>>;
    readonly continuity: Continuity;
    readonly adjacency: number;
    readonly reach: number;
    readonly maxNet: readonly [number, number];
    readonly maxInflections: number;
    readonly spike: number;
    readonly maxCurvatureRate?: number;
    readonly maxRateRatio: number;
  };
  readonly surfaces: readonly SurfaceDensity[];
  readonly edges: readonly ContinuityEdge[];
  readonly curves: readonly CurveFairness[];
  /** Each failing measure; `detail.subject` is the surface, edge (`a:side|b:side`) or curve id. */
  readonly issues: readonly Issue<SurfaceQualityCode>[];
  readonly coverage: Coverage<SurfaceQualityCode>;
}

export interface SurfaceQualityInput {
  readonly surfaces?: readonly NamedSurface[];
  readonly curves?: readonly FeatureLine[];
}

/** Worst cross-edge deviations along one known pair of sides (`measureEdge`). */
export interface EdgeResidual {
  /** Largest gap, meters. */
  readonly gap: number;
  /** Largest kink between the cross-edge tangents, degrees. */
  readonly angle: number;
  /** Largest jump of the cross-edge normal curvature, 1/m, and relative to the larger side (at least 0.01 1/m). */
  readonly curvature: number;
  readonly curvatureRatio: number;
  /** Largest jump of the cross-edge curvature rate dk/ds, 1/m^2, and relative (at least 0.01 1/m^2): G3. */
  readonly rate: number;
  readonly rateRatio: number;
  readonly samples: number;
}

function invalid(expected: string, detail: Record<string, unknown>): ModelingError {
  return modelingError('model-invalid-argument', expected, detail);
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

function unwrapOrThrow<T>(res: KernelResult<RustFfDomainOutcome<T>>): T {
  const out = unwrapFf(res);
  if (!out.ok) throw out.error;
  return out.value;
}

function checkInflectionShape(line: FeatureLine): ModelingError | undefined {
  if (line.inflections === undefined) return undefined;
  if (!Array.isArray(line.inflections))
    return invalid('inflections are ranges [t0, t1] with 0 <= t0 < t1 <= 1', {
      name: line.name,
      inflections: line.inflections,
    });
  for (const r of line.inflections) {
    if (!Array.isArray(r) || r.length !== 2 || typeof r[0] !== 'number' || typeof r[1] !== 'number')
      return invalid('inflections are ranges [t0, t1] with 0 <= t0 < t1 <= 1', {
        name: line.name,
        inflections: line.inflections,
      });
  }
  return undefined;
}

function validateQualityFairnessInts(
  fairness: FairnessOptions | undefined,
): ModelingError | undefined {
  if (fairness === undefined) return undefined;
  if (
    fairness.samples !== undefined &&
    (!Number.isInteger(fairness.samples) || fairness.samples < 16 || fairness.samples > 4096)
  )
    return invalid('fairness samples is an integer from 16 to 4096', { samples: fairness.samples });
  if (
    fairness.maxInflections !== undefined &&
    (!Number.isInteger(fairness.maxInflections) || fairness.maxInflections < 0)
  )
    return invalid('maxInflections is a non-negative integer', {
      maxInflections: fairness.maxInflections,
    });
  return undefined;
}

function validateSurfaceInflections(entry: NamedSurface): ModelingError | undefined {
  const inf = entry.inflections;
  if (inf === undefined) return undefined;
  if (inf.u !== undefined && (!Number.isInteger(inf.u) || inf.u < 0))
    return invalid('inflections.u is a non-negative integer', {
      surface: entry.name,
      inflections: inf,
    });
  if (inf.v !== undefined && (!Number.isInteger(inf.v) || inf.v < 0))
    return invalid('inflections.v is a non-negative integer', {
      surface: entry.name,
      inflections: inf,
    });
  return undefined;
}

function validateQualityClasses(
  classes: SurfaceQualityOptions['classes'],
): ModelingError | undefined {
  if (classes === undefined) return undefined;
  if (typeof classes !== 'object' || classes === null)
    return invalid('classes maps primary, blend or trim to edge limits', { classes });
  for (const key of Object.keys(classes)) {
    if (key !== 'primary' && key !== 'blend' && key !== 'trim')
      return invalid('edge class is primary, blend or trim', { class: key });
  }
  return undefined;
}

function validateQualityEntries(input: SurfaceQualityInput): ModelingError | undefined {
  const surfaces = input.surfaces ?? [];
  const curves = input.curves ?? [];
  const names = new Set<string>();
  const all = [...surfaces, ...curves];
  for (let index = 0; index < all.length; index++) {
    const entry = all[index];
    if (typeof entry?.name !== 'string' || entry.name.length === 0 || names.has(entry.name))
      return invalid('every surface and curve has a unique non-empty name', { index });
    names.add(entry.name);
  }
  for (const surface of surfaces) {
    const badInf = validateSurfaceInflections(surface);
    if (badInf !== undefined) return badInf;
  }
  for (const curve of curves) {
    const badInf = checkInflectionShape(curve);
    if (badInf !== undefined) return badInf;
  }
  return undefined;
}

/** The exact isoparm of `s` at normalized `f` across direction `along` ('u' runs along u, v fixed). */
export function isoparm(s: NurbsSurface, along: 'u' | 'v', f: number): NurbsCurve {
  return unwrapOrThrow(rustFfIsoparm(s, along, f));
}

/** Closest point of `s`'s side to `p`: normalized position along the side and distance. */
export function closestSidePoint(
  s: NurbsSurface,
  side: PatchSide,
  p: Tuple3,
): { readonly f: number; readonly distance: number } {
  return unwrapOrThrow(rustFfClosestSidePoint(s, side, p));
}

/**
 * Measure the edge between `a`'s `sideA` and `b`'s `sideB`: each sample of `a`'s side is
 * paired with the closest point of `b`'s side (no adjacency guess), and the worst gap,
 * kink, curvature jump and curvature-rate jump are reported.
 */
export function measureEdge(
  a: NurbsSurface,
  sideA: PatchSide,
  b: NurbsSurface,
  sideB: PatchSide,
  samples = 32,
): Result<EdgeResidual, ModelingError> {
  return unwrapFf(rustFfMeasureEdge(a, sideA, b, sideB, samples));
}

/**
 * @internal `measureEdge` against a side made of several neighbour sides (or parts of
 * them): each sample pairs with the closest point over all of them.
 */
export function measureEdgeTo(
  a: NurbsSurface,
  sideA: PatchSide,
  targets: readonly { readonly surface: NurbsSurface; readonly side: PatchSide }[],
  samples = 32,
): Result<EdgeResidual, ModelingError> {
  return unwrapFf(rustFfMeasureEdgeTo(a, sideA, targets, samples));
}

/** A feature line's designed inflection ranges, checked. */
export function inflectionRanges(
  line: FeatureLine,
): Result<readonly (readonly [number, number])[], ModelingError> {
  const bad = checkInflectionShape(line);
  if (bad !== undefined) return err(bad);
  return unwrapFf(rustFfInflectionRanges(line));
}

/** Arc length, curvature and fairness facts of one feature curve. */
export function curveFairness(
  line: FeatureLine,
  options: FairnessOptions = {},
): Result<CurveFairness, ModelingError> {
  const bad = checkInflectionShape(line);
  if (bad !== undefined) return err(bad);
  return unwrapFf(rustFfCurveFairness(line, options));
}

/**
 * Check a surface model: control-net density of every patch, continuity along every
 * shared edge (G0 gap, G1 kink, G2 cross-edge curvature jump, against what the edge
 * requires), and the fairness of every feature line.
 */
export function checkSurfaceQuality(
  input: SurfaceQualityInput,
  options: SurfaceQualityOptions = {},
): Result<SurfaceQualityReport, ModelingError> {
  const entryErr = validateQualityEntries(input);
  if (entryErr !== undefined) return err(entryErr);
  const classesErr = validateQualityClasses(options.classes);
  if (classesErr !== undefined) return err(classesErr);
  const fairnessErr = validateQualityFairnessInts(options.fairness);
  if (fairnessErr !== undefined) return err(fairnessErr);
  if (options.highlights !== undefined) {
    const hlErr = fieldOf(options.highlights);
    if (!hlErr.ok) return hlErr;
  }
  return unwrapFf(rustFfCheckSurfaceQuality(input, options));
}
