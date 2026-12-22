import { err, type MeshAsset, ok, type Result } from '@forgeax/engine-types';
import {
  type KernelResult,
  type RustFfDomainOutcome,
  type RustFfErrorPayload,
  rustFfCheckSurfaceQuality,
  rustFfCurvatureComb,
  rustFfCurvatureShading,
  rustFfCurveFairness,
  rustFfHighlightLines,
  rustFfInflectionRanges,
  rustFfIsoparm,
  rustFfMeasureEdge,
  rustFfSurfaceField,
  rustFfZebraStripes,
  rustMeshFaceThickness,
} from '@forgeax/modeling-kernel/poly';
import { overlayMesh } from './diagnostics';
import { atan2, cos, sin } from './dmath';
import {
  failedPrecondition,
  type ModelingError,
  type ModelingErrorCode,
  modelingError,
} from './errors';
import { cross, dot, length as norm, sub, type Tuple3, normalize as unit } from './geom';
import type { EditMesh } from './mesh';
import {
  kernelErrorToModelingError,
  type RustEditMeshStore,
  syncTsToRust,
} from './mesh-store-rust';
import type { Continuity, NurbsCurve, NurbsSurface, PatchSide } from './nurbs';
import type { Point2 } from './primitives';
import type { Coverage, Issue } from './report';
import { getExportedVertexDomain } from './rust-mesh-export';

/**
 * Surface-quality views: zebra stripes, Gaussian and mean curvature
 * shading and curvature combs. Values come from the exact NURBS patch where a render
 * vertex still lies on one (using its normalized patch coordinates), else
 * from a quadric fitted to the vertex's mesh neighbourhood around its smoothed normal.
 */
export interface SurfaceField {
  readonly positions: Float64Array;
  readonly normals: Float64Array;
  readonly indices: Uint32Array;
  readonly gaussian: Float64Array;
  readonly mean: Float64Array;
  /** Patch index (into the given surfaces) of exact vertices, -1 for mesh estimates. */
  readonly patch: Int32Array;
  /** Patch parameters (u, v) of exact vertices. */
  readonly parameters: Float64Array;
  readonly exactVertices: number;
}

/** Triangles with per-vertex RGBA, ready for an unlit vertex-color material. */
export interface ColoredTriangles {
  readonly positions: Float32Array;
  readonly colors: Float32Array;
  readonly triangles: number;
}

/** Colored triangles as a MeshAsset (one `analysis` slot) for an unlit vertex-color material. */
export function coloredMesh(colored: ColoredTriangles): Result<MeshAsset, ModelingError> {
  const count = colored.positions.length / 3;
  if (count === 0 || colored.colors.length !== count * 4)
    return err(invalid('colored triangles hold one RGBA per vertex', { vertices: count }));
  return overlayMesh({ position: colored.positions, color: colored.colors }, 'triangle-list', {
    slot: 'analysis',
  });
}

export interface SurfaceFieldOptions {
  /** Largest distance between a render vertex and its patch point to count as exact (default 2e-5 m). */
  readonly tolerance?: number;
  /**
   * Defaults to the export's local patch data. Across a worker boundary, pass the
   * exported sidecar.vertexDomain ([patchId, u, v] per vertex). Name a texture
   * channel only when the source deliberately stores patch parameters there.
   */
  readonly domain?: Float32Array | 'uv1' | 'uv2' | 'uv3' | 'uv4' | 'uv5' | 'uv6' | 'uv7';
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

/** Triangle indices of every triangle-list submesh. */
function meshTriangles(mesh: MeshAsset): Result<Uint32Array, ModelingError> {
  const position = mesh.attributes.position;
  if (!(position instanceof Float32Array) || position.length % 3 !== 0)
    return failedPrecondition('the mesh carries float32 xyz positions', {});
  const count = position.length / 3;
  const out: number[] = [];
  for (const submesh of mesh.submeshes) {
    if (submesh.topology !== 'triangle-list') continue;
    for (let i = submesh.indexOffset; i < submesh.indexOffset + submesh.indexCount; i++) {
      const r = mesh.indices === undefined ? i : (mesh.indices[i] as number);
      if (!(Number.isInteger(r) && r >= 0 && r < count))
        return failedPrecondition('every index addresses a vertex', { at: i });
      out.push(r);
    }
  }
  if (out.length === 0) return failedPrecondition('the mesh has triangles', {});
  return ok(Uint32Array.from(out));
}

/**
 * Normals and curvatures of every render vertex. Exact where its patch parameters map to a
 * point of one of `surfaces` within `tolerance` (normals then follow the mesh side);
 * elsewhere the mesh normal and a quadric fit over the vertex's one-ring (two-ring when
 * the one-ring has fewer than five vertices), with vertices welded by position and
 * normal so UV seams do not cut the neighbourhood while sharp edges do.
 */
export function surfaceField(
  mesh: MeshAsset,
  surfaces: readonly NurbsSurface[] = [],
  options: SurfaceFieldOptions = {},
): Result<SurfaceField, ModelingError> {
  const tolerance = options.tolerance ?? 2e-5;
  if (!(typeof tolerance === 'number' && Number.isFinite(tolerance) && tolerance > 0))
    return err(invalid('tolerance is positive', { tolerance }));
  const triangles = meshTriangles(mesh);
  if (!triangles.ok) return triangles;
  const position = mesh.attributes.position as Float32Array;
  const count = position.length / 3;
  const normal =
    mesh.attributes.normal instanceof Float32Array && mesh.attributes.normal.length === count * 3
      ? mesh.attributes.normal
      : undefined;
  const domain = options.domain ?? getExportedVertexDomain(mesh);
  let domainUv: Float32Array | undefined;
  if (typeof domain === 'string') {
    const carrier = mesh.attributes[domain];
    if (!(carrier instanceof Float32Array) || carrier.length !== count * 2)
      return err(invalid('the named patch channel holds one UV pair per vertex', { domain }));
    domainUv = carrier;
  } else if (domain !== undefined) {
    if (!(domain instanceof Float32Array) || domain.length !== count * 3)
      return err(
        invalid('vertexDomain holds one patch id and UV pair per vertex', { vertices: count }),
      );
    domainUv = new Float32Array(count * 2);
    for (let i = 0; i < count; i++) {
      domainUv[i * 2] = domain[i * 3 + 1] as number;
      domainUv[i * 2 + 1] = domain[i * 3 + 2] as number;
    }
  }
  return unwrapFf(
    rustFfSurfaceField(
      {
        positions: position,
        ...(normal === undefined ? {} : { normals: normal }),
        ...(domainUv === undefined ? {} : { domainUv }),
        indices: triangles.value,
      },
      surfaces,
      options.tolerance === undefined ? {} : { tolerance: options.tolerance },
    ),
  );
}

export type CurvatureKind = 'gaussian' | 'mean';

export interface CurvatureShadingOptions {
  readonly kind: CurvatureKind;
  /**
   * Values mapped to the ends of the diverging map (1/m^2 for Gaussian, 1/m for mean);
   * default per scene: the 95th percentile of |value|.
   */
  readonly range?: number;
}

const NEGATIVE: Tuple3 = [0.15, 0.3, 0.95];
const ZERO: Tuple3 = [0.96, 0.96, 0.96];
const POSITIVE: Tuple3 = [0.92, 0.18, 0.12];

/**
 * Diverging blue-white-red color of `x` in [-1, 1], as linear RGB for a vertex-color
 * material: the display color is interpolated, then squared (gamma 2 into linear).
 */
export function divergingColor(x: number): Tuple3 {
  const t = Math.min(1, Math.max(-1, x));
  const end = t < 0 ? NEGATIVE : POSITIVE;
  const a = Math.abs(t);
  const display = (k: 0 | 1 | 2) => ZERO[k] + (end[k] - ZERO[k]) * a;
  return [display(0) * display(0), display(1) * display(1), display(2) * display(2)];
}

/** Curvature-shaded triangles and the range the colors span. */
export function curvatureShading(
  field: SurfaceField,
  options: CurvatureShadingOptions,
): Result<
  ColoredTriangles & { readonly range: number; readonly kind: CurvatureKind },
  ModelingError
> {
  return unwrapFf(rustFfCurvatureShading(field, options));
}

export interface ZebraOptions {
  /** Eye position (perspective) or, with `direction`, an orthographic view. */
  readonly eye?: Tuple3;
  /** Direction from the subject toward the eye (orthographic views). */
  readonly direction?: Tuple3;
  /** Screen axes of the camera; the stripes run along `right` turned by `orientation`. */
  readonly right: Tuple3;
  readonly up: Tuple3;
  /** Angular width of one stripe of the light tube environment, degrees (default 4). */
  readonly width?: number;
  /** Stripe direction, degrees counter-clockwise from screen right (default 0: horizontal). */
  readonly orientation?: number;
  /** Largest triangle subdivision depth where stripes cross densely (default 3). */
  readonly refine?: number;
}

/**
 * The reflection-line field shared by `zebraStripes` and `highlightLines`: the view ray
 * at `p` reflected about the normal `n`, as its angle around the stripe axis divided by
 * the stripe width, so stripe borders (reflection lines) lie at integral values. `period`
 * is the value range of one turn; the branch cut faces away from the viewer.
 * @internal
 */
export function reflectionPhase(options: ZebraOptions): Result<
  {
    readonly phase: (p: Tuple3, n: Tuple3) => number;
    /** Cosine of the angle between the reflected ray and the stripe axis (1 at the pole). */
    readonly axial: (p: Tuple3, n: Tuple3) => number;
    readonly period: number;
  },
  ModelingError
> {
  const width = options.width ?? 4;
  if (!(Number.isFinite(width) && width > 0 && width <= 90))
    return err(invalid('stripe width is in (0, 90] degrees', { width }));
  if ((options.eye === undefined) === (options.direction === undefined))
    return err(invalid('a zebra view gives either an eye or a direction', {}));
  const orientation = ((options.orientation ?? 0) * Math.PI) / 180;
  const right = unit(options.right);
  const up = unit(options.up);
  const toward = unit(cross(right, up));
  // Stripe axis in the screen plane; the reference direction faces the viewer.
  const ca = cos(orientation);
  const sa = sin(orientation);
  const axis = unit([
    right[0] * ca + up[0] * sa,
    right[1] * ca + up[1] * sa,
    right[2] * ca + up[2] * sa,
  ]);
  const e1 = toward;
  const e2 = cross(axis, e1);
  const step = (width * Math.PI) / 180;
  const direction = options.direction;
  const eye = options.eye as Tuple3;
  const reflected = (p: Tuple3, n: Tuple3): Tuple3 => {
    const view =
      direction !== undefined
        ? unit([-direction[0], -direction[1], -direction[2]])
        : unit(sub(p, eye));
    const k = 2 * dot(view, n);
    return [view[0] - k * n[0], view[1] - k * n[1], view[2] - k * n[2]];
  };
  const phase = (p: Tuple3, n: Tuple3): number => {
    const r = reflected(p, n);
    return atan2(dot(r, e2), dot(r, e1)) / step;
  };
  const axial = (p: Tuple3, n: Tuple3): number => Math.abs(dot(unit(reflected(p, n)), axis));
  return ok({ phase, axial, period: (2 * Math.PI) / step });
}

/**
 * Zebra stripes: each point reflects the view ray about its normal, and the reflected
 * direction's angle around the stripe axis picks a stripe of a cylinder of parallel
 * light tubes. Triangles are split exactly along the stripe borders of the linearly
 * interpolated angle; triangles spanning more than two stripes subdivide first,
 * re-evaluating exact patch points and normals when all three corners lie on one patch.
 */
export function zebraStripes(
  field: SurfaceField,
  surfaces: readonly NurbsSurface[],
  options: ZebraOptions,
): Result<ColoredTriangles, ModelingError> {
  return unwrapFf(rustFfZebraStripes(field, surfaces, options));
}

export interface CombOptions {
  /** Samples along the curve (default 64, 2 to 1024). */
  readonly samples?: number;
  /**
   * Tooth length per unit curvature, meters^2; default: the longest tooth is 15 % of the
   * curve length, less on gentle lines (curvature below 1 / length counts as 1 / length).
   */
  readonly scale?: number;
}

export interface CurvatureComb {
  /** Line-list positions: the teeth, then the envelope through their tips. */
  readonly positions: Float32Array;
  readonly colors: Float32Array;
  readonly scale: number;
  readonly maxCurvature: number;
}

/**
 * Curvature comb of a curve: at each sample a tooth from the curve away from its center
 * of curvature, of length curvature x `scale`, and the envelope through the tooth tips.
 * Teeth jump to the other side at an inflection.
 */
export function curvatureComb(
  curve: NurbsCurve,
  options: CombOptions = {},
): Result<CurvatureComb, ModelingError> {
  return unwrapFf(rustFfCurvatureComb(curve, options));
}

/**
 * Which highlight lines to extract. `reflection`: the zebra's stripe borders, the lines
 * where the reflected view ray's angle around the stripe axis is a multiple of `width`
 * (`refine` is unused). `isophote`: the view-independent lines where the angle between the
 * patch normal (dS/du x dS/dv) and `direction` is a multiple of `step` degrees, so
 * n · direction = cos(k · step). `section`: planes cut p · normal = origin + k · step
 * with distances in meters. `weld`: largest distance between line ends chained across patch
 * boundaries, meters (default 1e-6 x the diagonal of the patches' bounding box).
 */
export type HighlightOptions = (
  | ({ readonly field: 'reflection' } & ZebraOptions)
  | {
      readonly field: 'isophote';
      readonly direction: Tuple3;
      /** Angle between neighbouring isophotes, degrees, in (0, 90]. */
      readonly step: number;
    }
  | {
      readonly field: 'section';
      readonly normal: Tuple3;
      /** Distance between neighbouring planes, meters (> 0). */
      readonly step: number;
      /** Plane offset of level 0 along `normal`, meters (default 0). */
      readonly origin?: number;
    }
) & {
  readonly weld?: number;
};

export interface HighlightLine {
  /** Cubic least-squares fit of the traced points. */
  readonly curve: NurbsCurve;
  /** The line's level: degrees for reflection/isophote, plane offset in meters for section. */
  readonly level: number;
  /** Indices of the patches the line crosses, in the order it crosses them. */
  readonly patches: readonly number[];
}

/** A traced point: exactly on the level, with its patch, parameters and normal. @internal */
export interface HighlightPoint {
  readonly p: Tuple3;
  readonly n: Tuple3;
  readonly patch: number;
  readonly u: number;
  readonly v: number;
  /** Whether the point lies on a side of its patch. */
  readonly side: boolean;
}

/** A traced highlight line, chained across patches. @internal */
export interface HighlightTrace {
  readonly level: number;
  readonly points: readonly HighlightPoint[];
}

const POLE = 5;
const POLE_COS = cos((POLE * Math.PI) / 180);

function __highlight_lines_invalid(
  expected: string,
  detail: Record<string, unknown>,
): ModelingError {
  return modelingError('model-invalid-argument', expected, detail);
}

function __highlight_lines_ffErrorToModelingError(error: RustFfErrorPayload): ModelingError {
  return modelingError(
    error.code as ModelingErrorCode,
    error.expected || error.message,
    error.detail,
    error.hint ?? undefined,
  );
}

function __highlight_lines_unwrapFf<T>(
  res: KernelResult<RustFfDomainOutcome<T>>,
): Result<T, ModelingError> {
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) return err(__highlight_lines_ffErrorToModelingError(res.value.error));
  return ok(res.value.value);
}

/** @internal */
export interface Field {
  /** Scalar per point and normal (NaN where the field is undefined). */
  readonly value: (p: Tuple3, n: Tuple3) => number;
  /** The field in line spacings, used to measure joint jumps. */
  readonly coordinate: (p: Tuple3, n: Tuple3) => number;
  /** The level values crossing (lo, hi]: [level index, value][]. */
  readonly levels: (lo: number, hi: number) => [number, number][];
  /** Reported value per level index: degrees, or meters for section. */
  readonly step: number;
  /** Reported value at level index zero (0 for reflection/isophote, origin for section). */
  readonly origin: number;
  /** Value range of a branch cut (cells spanning more than half of it are skipped). */
  readonly period: number;
}

function isophoteFieldOf(
  options: Extract<HighlightOptions, { readonly field: 'isophote' }>,
): Result<Field, ModelingError> {
  const step = options.step;
  if (!(Number.isFinite(step) && step > 0 && step <= 90))
    return err(__highlight_lines_invalid('isophote step is in (0, 90] degrees', { step }));
  const d = options.direction;
  const length = Array.isArray(d) && d.every(Number.isFinite) ? norm(d) : 0;
  if (!(length > 0))
    return err(
      __highlight_lines_invalid('isophote direction is a nonzero vector', { direction: d }),
    );
  const direction: Tuple3 = [d[0] / length, d[1] / length, d[2] / length];
  const table: [number, number][] = [];
  for (let k = 1; k * step < 180; k++) table.push([k, cos((k * step * Math.PI) / 180)]);
  return ok({
    value: (_p, n) => dot(n, direction),
    coordinate: (_p, n) =>
      (atan2(norm(cross(n, direction)), dot(n, direction)) * 180) / Math.PI / step,
    levels: (lo, hi) => table.filter(([, c]) => lo < c && c <= hi),
    step,
    origin: 0,
    period: Number.POSITIVE_INFINITY,
  });
}

function sectionFieldOf(
  options: Extract<HighlightOptions, { readonly field: 'section' }>,
): Result<Field, ModelingError> {
  const step = options.step;
  if (!(Number.isFinite(step) && step > 0))
    return err(
      __highlight_lines_invalid('section step is a positive finite distance in meters', { step }),
    );
  const n = options.normal;
  const scale =
    Array.isArray(n) && n.length === 3 && n.every(Number.isFinite)
      ? Math.max(Math.abs(n[0] as number), Math.abs(n[1] as number), Math.abs(n[2] as number))
      : 0;
  if (!(scale > 0))
    return err(
      __highlight_lines_invalid('section normal is a nonzero finite vector', { normal: n }),
    );
  const scaled: Tuple3 = [n[0] / scale, n[1] / scale, n[2] / scale];
  const length = norm(scaled);
  const normal: Tuple3 = [scaled[0] / length, scaled[1] / length, scaled[2] / length];
  const origin = options.origin ?? 0;
  if (!Number.isFinite(origin))
    return err(
      __highlight_lines_invalid('section origin is a finite plane offset in meters', { origin }),
    );
  const levels = (lo: number, hi: number): [number, number][] => {
    const first = Math.floor((lo - origin) / step) + 1;
    const last = Math.floor((hi - origin) / step);
    const out: [number, number][] = [];
    if (!Number.isFinite(first) || !Number.isFinite(last)) return out;
    for (let k = first; k <= last; k++) out.push([k, origin + k * step]);
    return out;
  };
  return ok({
    value: (p) => dot(p, normal),
    coordinate: (p) => (dot(p, normal) - origin) / step,
    levels,
    step,
    origin,
    period: Number.POSITIVE_INFINITY,
  });
}

/** The scalar field of a highlight view (see `HighlightOptions`). @internal */
export function fieldOf(options: HighlightOptions): Result<Field, ModelingError> {
  if (options.field === 'reflection') {
    const reflection = reflectionPhase(options);
    if (!reflection.ok) return reflection;
    const { phase, axial } = reflection.value;
    const value = (p: Tuple3, n: Tuple3) => (axial(p, n) > POLE_COS ? Number.NaN : phase(p, n));
    const levels = (lo: number, hi: number): [number, number][] => {
      const out: [number, number][] = [];
      for (let k = Math.floor(lo) + 1; k <= hi; k++) out.push([k, k]);
      return out;
    };
    return ok({
      value,
      coordinate: value,
      levels,
      step: options.width ?? 4,
      origin: 0,
      period: reflection.value.period,
    });
  }
  if (options.field === 'isophote') return isophoteFieldOf(options);
  if (options.field === 'section') return sectionFieldOf(options);
  return err(
    __highlight_lines_invalid("field is 'reflection', 'isophote' or 'section'", {
      field: (options as { readonly field?: unknown }).field,
    }),
  );
}

/** Extract the highlight lines of `surfaces` as fitted curves (see `HighlightOptions`). */
export function highlightLines(
  surfaces: readonly NurbsSurface[],
  options: HighlightOptions,
): Result<{ readonly lines: readonly HighlightLine[] }, ModelingError> {
  const checked = fieldOf(options);
  if (!checked.ok) return checked;
  const res = __highlight_lines_unwrapFf(rustFfHighlightLines(surfaces, options));
  if (!res.ok) return res;
  return ok({ lines: res.value });
}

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
  /** Optional cap on undeclared inflections per curve (unset by default: measured without failing). */
  readonly maxInflections?: number;
  /**
   * A curvature spike is a local peak that rises above both neighbouring valleys by
   * more than `spike` times the curve's median curvature (at least 1 / length) and is
   * narrower than a fifth of the curve, or one of three or more maxima that each stand
   * that far above their troughs, which is a ripple of any wavelength. Measured at 0.5
   * when omitted; fails `pass` only when explicitly set.
   */
  readonly spike?: number;
  /** Largest curvature rate |dk/ds|, 1/m^2 (unset by default: measured without failing). */
  readonly maxCurvatureRate?: number;
  /**
   * Optional cap on rate ratio |dk/ds| x length / max curvature, dimensionless (unset by default:
   * measured without failing). Near-straight curves (max curvature x length below 0.05) report ratio 0.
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
  /** Optional continuity a shared edge must reach unless a feature line or transition says otherwise (unset by default: measured without failing). */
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
   * Optional control net limit: [longer direction, shorter direction] (unset by default: no
   * automatic density cap); when specified, a blend transition's net is checked across only.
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
  /** Present only when `maxNet` was explicitly requested; omitted when unbounded. */
  readonly pass?: boolean;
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
  /** Largest jump of the cross-edge curvature rate (1/m^2), measured where the edge is G2 or whenever an explicit rate / rateRatio limit is requested; omitted when unmeasured. */
  readonly rate?: Worst;
  readonly class: EdgeClass;
  readonly achieved: Continuity | 'none';
  readonly required?: Continuity;
  /** The feature line that sets `required`, when one runs along the edge. */
  readonly feature?: string;
  /** True when that feature line declares a designed break (G0). */
  readonly designedBreak: boolean;
  /** Present only when a continuity requirement or explicit metric limit applies; omitted for measurement-only calls. */
  readonly pass?: boolean;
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
  /** Present only when at least one explicit fairness limit was requested; omitted for measurement-only calls. */
  readonly pass?: boolean;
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
  /** Present only when at least one checkable constraint (or empty-input `nothing-checked`) applies; omitted for measurement-only calls. */
  readonly pass?: boolean;
  readonly thresholds: {
    readonly position: number;
    readonly angle: number;
    /** Absolute G2 limit, or undefined for the per-scene default. */
    readonly curvature?: number;
    readonly rate: number;
    readonly classes: Partial<Readonly<Record<EdgeClass, EdgeLimits>>>;
    readonly continuity?: Continuity;
    readonly adjacency: number;
    readonly reach: number;
    readonly maxNet?: readonly [number, number];
    readonly maxInflections?: number;
    readonly spike?: number;
    readonly maxCurvatureRate?: number;
    readonly maxRateRatio?: number;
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

function __surface_quality_invalid(
  expected: string,
  detail: Record<string, unknown>,
): ModelingError {
  return modelingError('model-invalid-argument', expected, detail);
}

function __surface_quality_ffErrorToModelingError(error: RustFfErrorPayload): ModelingError {
  return modelingError(
    error.code as ModelingErrorCode,
    error.expected || error.message,
    error.detail,
    error.hint ?? undefined,
  );
}

function __surface_quality_unwrapFf<T>(
  res: KernelResult<RustFfDomainOutcome<T>>,
): Result<T, ModelingError> {
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) return err(__surface_quality_ffErrorToModelingError(res.value.error));
  return ok(res.value.value);
}

function unwrapOrThrow<T>(res: KernelResult<RustFfDomainOutcome<T>>): T {
  const out = __surface_quality_unwrapFf(res);
  if (!out.ok) throw out.error;
  return out.value;
}

function checkInflectionShape(line: FeatureLine): ModelingError | undefined {
  if (line.inflections === undefined) return undefined;
  if (!Array.isArray(line.inflections))
    return __surface_quality_invalid('inflections are ranges [t0, t1] with 0 <= t0 < t1 <= 1', {
      name: line.name,
      inflections: line.inflections,
    });
  for (const r of line.inflections) {
    if (!Array.isArray(r) || r.length !== 2 || typeof r[0] !== 'number' || typeof r[1] !== 'number')
      return __surface_quality_invalid('inflections are ranges [t0, t1] with 0 <= t0 < t1 <= 1', {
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
    return __surface_quality_invalid('fairness samples is an integer from 16 to 4096', {
      samples: fairness.samples,
    });
  if (
    fairness.maxInflections !== undefined &&
    (!Number.isInteger(fairness.maxInflections) || fairness.maxInflections < 0)
  )
    return __surface_quality_invalid('maxInflections is a non-negative integer', {
      maxInflections: fairness.maxInflections,
    });
  return undefined;
}

function validateSurfaceInflections(entry: NamedSurface): ModelingError | undefined {
  const inf = entry.inflections;
  if (inf === undefined) return undefined;
  if (inf.u !== undefined && (!Number.isInteger(inf.u) || inf.u < 0))
    return __surface_quality_invalid('inflections.u is a non-negative integer', {
      surface: entry.name,
      inflections: inf,
    });
  if (inf.v !== undefined && (!Number.isInteger(inf.v) || inf.v < 0))
    return __surface_quality_invalid('inflections.v is a non-negative integer', {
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
    return __surface_quality_invalid('classes maps primary, blend or trim to edge limits', {
      classes,
    });
  for (const key of Object.keys(classes)) {
    if (key !== 'primary' && key !== 'blend' && key !== 'trim')
      return __surface_quality_invalid('edge class is primary, blend or trim', { class: key });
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
      return __surface_quality_invalid('every surface and curve has a unique non-empty name', {
        index,
      });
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
  return __surface_quality_unwrapFf(rustFfMeasureEdge(a, sideA, b, sideB, samples));
}

/** A feature line's designed inflection ranges, checked. */
export function inflectionRanges(
  line: FeatureLine,
): Result<readonly (readonly [number, number])[], ModelingError> {
  const bad = checkInflectionShape(line);
  if (bad !== undefined) return err(bad);
  return __surface_quality_unwrapFf(rustFfInflectionRanges(line));
}

/** Arc length, curvature and fairness facts of one feature curve. */
export function curveFairness(
  line: FeatureLine,
  options: FairnessOptions = {},
): Result<CurveFairness, ModelingError> {
  const bad = checkInflectionShape(line);
  if (bad !== undefined) return err(bad);
  return __surface_quality_unwrapFf(rustFfCurveFairness(line, options));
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
  return __surface_quality_unwrapFf(rustFfCheckSurfaceQuality(input, options));
}

/**
 * Compute exact wall thickness `(face -> distance)` directly on a live `RustEditMeshStore`
 * without mirroring into TypeScript.
 */
export function faceThicknessOnRustStore(
  store: RustEditMeshStore,
  maxWidth: number,
  minimum = 1e-12,
): Map<number, number> {
  if (!(maxWidth > 0)) return new Map<number, number>();
  const res = rustMeshFaceThickness(store.rustMesh, maxWidth, minimum);
  if (!res.ok) throw kernelErrorToModelingError(res.error);
  return res.value;
}

/**
 * Distance from each face centroid to the nearest other face along the reversed
 * face normal, up to `maxWidth` (absent beyond it). Only faces the ray leaves through
 * their back count, except walls of another part whose solid contains the start
 * (overlapping parts); hits within `minimum` are the face's own contact (a part resting
 * within tolerance) and are ignored.
 */
export function faceThickness(
  mesh: EditMesh,
  maxWidth: number,
  minimum = 1e-12,
): Map<number, number> {
  if (!(maxWidth > 0)) return new Map<number, number>();
  const srcFaces = mesh.faces();
  if (srcFaces.length === 0) return new Map<number, number>();
  const synced = syncTsToRust(mesh);
  if (!synced.ok) throw synced.error;
  const store = synced.value;
  try {
    const raw = faceThicknessOnRustStore(store, maxWidth, minimum);
    if (srcFaces.length === mesh.faceHighWater) return raw;
    const mapped = new Map<number, number>();
    for (const [rf, distance] of raw) {
      const orig = srcFaces[rf];
      if (orig !== undefined) mapped.set(orig, distance);
    }
    return mapped;
  } finally {
    store.dispose();
  }
}

export { sideParameters } from './nurbs';
