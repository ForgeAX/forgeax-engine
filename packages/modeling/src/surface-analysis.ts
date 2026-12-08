import type { MeshAsset } from '@forgeax/engine-types';
import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type KernelResult,
  type RustFfDomainOutcome,
  type RustFfErrorPayload,
  rustFfCurvatureComb,
  rustFfCurvatureShading,
  rustFfSurfaceField,
  rustFfZebraStripes,
} from '@forgeax/modeling-kernel';
import { overlayMesh } from './diagnostics';
import { atan2, cos, sin } from './dmath';
import {
  failedPrecondition,
  type ModelingError,
  type ModelingErrorCode,
  modelingError,
} from './errors';
import { cross, dot, sub, type Tuple3, normalize as unit } from './geom';
import { kernelErrorToModelingError } from './mesh-store-rust';
import type { NurbsCurve, NurbsSurface } from './nurbs';

/**
 * Surface-quality views: zebra stripes, Gaussian and mean curvature
 * shading and curvature combs. Values come from the exact NURBS patch where a render
 * vertex still lies on one (found through its uv1 normalized patch coordinates), else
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
  /** MeshAsset attribute holding the normalized patch domain (default `uv1`; BK56 may move it to `uv2`..`uv7`). */
  readonly domain?: 'uv1' | 'uv2' | 'uv3' | 'uv4' | 'uv5' | 'uv6' | 'uv7';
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
 * Normals and curvatures of every render vertex. Exact where the vertex's uv1 maps to a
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
  const carrier = mesh.attributes[options.domain ?? 'uv1'];
  const domainUv =
    carrier instanceof Float32Array && carrier.length === count * 2 ? carrier : undefined;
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
