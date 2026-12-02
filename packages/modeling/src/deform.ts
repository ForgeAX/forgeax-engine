import { err, ok, type Result } from '@forgeax/engine-types';
import type { FrameMode, PathInput } from './curve';
import { atan2, sin } from './dmath';
import { type ModelingError, modelingError } from './errors';
import {
  type Axis,
  cross,
  dot,
  faceCentroid,
  facesVolume,
  length,
  newell,
  type SignedAxis,
  scale,
  sub,
  type Tuple3,
  triangulateLoop,
} from './geom';
import type { EditMesh } from './mesh';
import { isClosed, type OpDiagnostic, type RoleCounts, requireSegments } from './ops';

/** Axis-aligned box `{ min, max }` in meters. */
export interface DeformBounds {
  readonly min: Tuple3;
  readonly max: Tuple3;
}

export interface LatticeOptions {
  /** Control points per axis, each 2 to 16 (degree = points - 1). */
  readonly resolution: readonly [number, number, number];
  /**
   * Lattice box (default: bounds of the deformed vertices). Vertices outside move with
   * the nearest point of the box, so the deformation stays continuous.
   */
  readonly bounds?: DeformBounds;
  /** Moves of individual control points `[i, j, k]` (x, y, z order) in meters. */
  readonly offsets: readonly {
    readonly index: readonly [number, number, number];
    readonly offset: Tuple3;
  }[];
}

export interface CageOptions {
  /** Rest cage: a closed, outward-facing polygon mesh around the deformed vertices. */
  readonly cage: {
    readonly points: readonly Tuple3[];
    readonly faces: readonly (readonly number[])[];
  };
  /** Moved cage points, one per rest point. */
  readonly deformed: readonly Tuple3[];
}

/** Shared parameterization of bend, twist and taper. */
export interface AxisRange {
  /** The axis the deformation runs along. */
  readonly axis: Axis;
  /** `[start, end]` along `axis` in meters (default: the extent of the deformed vertices). */
  readonly range?: readonly [number, number];
  /** Center of the cross section (default: the center of the deformed vertices' bounds). */
  readonly origin?: Tuple3;
}

export interface BendOptions extends AxisRange {
  /** The perpendicular direction the bent end curls toward. */
  readonly toward: SignedAxis;
  /** Total bend over the range, degrees (non-zero, within [-360, 360]). */
  readonly angle: number;
}

export interface TwistOptions extends AxisRange {
  /** Rotation reached at the end of the range, degrees (non-zero; right-handed about axis). */
  readonly angle: number;
}

export interface TaperOptions extends AxisRange {
  /** Cross-section scale at the end of the range (> 0, not 1); 1 at the start. */
  readonly factor: number;
  /** Perpendicular axes that scale (default both). */
  readonly axes?: readonly Axis[];
}

export interface CurveDeformOptions {
  readonly path: PathInput;
  /** Mesh axis laid along the path; the other two follow the path frame (cyclic order). */
  readonly axis: Axis;
  /** Mesh point mapped to the path start (default: bounds minimum along axis, center across). */
  readonly origin?: Tuple3;
  /** Frames along the path (default 'rmf'). */
  readonly frame?: FrameMode;
  readonly up?: Tuple3;
  /** Scale the length so the deformed extent along `axis` spans the whole path. */
  readonly stretch?: boolean;
}

export interface SmoothOptions {
  readonly iterations: number;
  /** Shrink factor (default 0.5, within (0, 1]). */
  readonly lambda?: number;
  /** Inflate factor (default -0.53, below -lambda). */
  readonly mu?: number;
  /** Keep mesh-boundary and sharp-edge vertices in place (both default true). */
  readonly pin?: { readonly boundary?: boolean; readonly sharp?: boolean };
}

const MAX_REPORTED = 32;

function invalid(expected: string, detail: Record<string, unknown>): Result<never, ModelingError> {
  return err(modelingError('model-invalid-argument', expected, detail));
}

function boundsOf(mesh: EditMesh, vertices: readonly number[]): DeformBounds {
  const min: Tuple3 = [Infinity, Infinity, Infinity];
  const max: Tuple3 = [-Infinity, -Infinity, -Infinity];
  for (const v of vertices) {
    const p = mesh.position(v);
    for (let k = 0; k < 3; k++) {
      min[k] = Math.min(min[k] as number, p[k] as number);
      max[k] = Math.max(max[k] as number, p[k] as number);
    }
  }
  return { min, max };
}

/**
 * A face whose canonical triangulation (the one export uses) fails or contains a
 * triangle turned against the face normal: export would reject it.
 */
export function faceFolded(mesh: EditMesh, f: number): boolean {
  const points = mesh.faceVertices(f).map((v) => mesh.position(v));
  const n = newell(points);
  const triangles = triangulateLoop(points);
  if (triangles === undefined) return true;
  for (let i = 0; i < triangles.length; i += 3) {
    const [a, b, c] = [0, 1, 2].map((k) => points[triangles[i + k] as number] as Tuple3) as [
      Tuple3,
      Tuple3,
      Tuple3,
    ];
    if (dot(cross(sub(b, a), sub(c, a)), n) <= 0) return true;
  }
  return false;
}

/** Sign of the Jacobian determinant of a point map at p (central differences). */
function jacobianSign(map: (p: Tuple3) => Tuple3, p: Tuple3, h: number): number {
  const columns = [0, 1, 2].map((k) => {
    const a: Tuple3 = [...p];
    const b: Tuple3 = [...p];
    a[k] = (a[k] as number) + h;
    b[k] = (b[k] as number) - h;
    return sub(map(a), map(b));
  }) as [Tuple3, Tuple3, Tuple3];
  return Math.sign(dot(columns[0], cross(columns[1], columns[2])));
}

/** How a deformer moves vertices: a point map, or per-vertex positions (smoothing). */
export type Deformation =
  | { readonly kind: 'field'; readonly map: (p: Tuple3) => Tuple3 }
  | {
      readonly kind: 'positions';
      readonly position: (v: number) => Tuple3;
      /**
       * The direction a face normal should keep after the move (default: the normal
       * before), for solvers that rotate regions on purpose.
       */
      readonly orient?: (face: number, normal: Tuple3) => Tuple3;
    };

/**
 * Apply new positions to vertices, assert the effect and report it: the largest move
 * (`model-op-no-effect` when nothing moves farther than the tolerance), and as a
 * warning the faces turned inside out (a point map whose Jacobian determinant is not
 * positive at a face vertex; for per-vertex positions, a face normal that turns against
 * its `orient` direction, by default its direction before),
 * collapsed or folded so export would reject them.
 */
export function applyDeformation(
  mesh: EditMesh,
  op: string,
  vertices: readonly number[],
  deformation: Deformation,
  tolerance: number,
  diagnostics: OpDiagnostic[],
  /** Facts gathered while computing the new positions, added to the report. */
  facts: () => Readonly<Record<string, unknown>> = () => ({}),
): Result<RoleCounts, ModelingError> {
  const moved = new Map<number, Tuple3>();
  let maxDisplacement = 0;
  let maxVertex = -1;
  for (const v of vertices) {
    const p = mesh.position(v);
    const q = deformation.kind === 'field' ? deformation.map(p) : deformation.position(v);
    if (!q.every(Number.isFinite)) {
      return err(
        modelingError('model-degenerate', `${op} yields finite positions`, {
          vertex: v,
          position: q,
        }),
      );
    }
    const d = length(sub(q, p));
    if (d > 0) moved.set(v, q);
    if (d > maxDisplacement) {
      maxDisplacement = d;
      maxVertex = v;
    }
  }
  const extra = facts();
  if (maxDisplacement <= tolerance) {
    return err(
      modelingError(
        'model-op-no-effect',
        `${op} moves at least one vertex farther than the tolerance`,
        { maxDisplacement, tolerance, vertices: vertices.length, ...extra },
        'check that the deformation range, offsets or angle reach the selected vertices',
      ),
    );
  }
  const touched = new Set<number>();
  for (const f of mesh.faces()) {
    if (mesh.faceVertices(f).some((v) => moved.has(v))) touched.add(f);
  }
  const reversed = new Set<number>();
  if (deformation.kind === 'field') {
    const box = boundsOf(mesh, vertices);
    const h = Math.max(tolerance, length(sub(box.max, box.min)) * 1e-5);
    for (const v of moved.keys()) {
      if (jacobianSign(deformation.map, mesh.position(v), h) <= 0) reversed.add(v);
    }
  }
  const before = new Map<number, Tuple3>();
  const foldedBefore = new Set<number>();
  for (const f of touched) {
    before.set(f, newell(mesh.faceVertices(f).map((v) => mesh.position(v))));
    if (faceFolded(mesh, f)) foldedBefore.add(f);
  }
  const closed = isClosed(mesh);
  const volumeBefore = closed ? facesVolume(mesh, mesh.faces()) : 0;
  for (const [v, q] of moved) mesh.setPosition(v, ...q);
  const inverted: number[] = [];
  const collapsed: number[] = [];
  const folded: number[] = [];
  for (const f of touched) {
    const n1 = newell(mesh.faceVertices(f).map((v) => mesh.position(v)));
    if (length(n1) / 2 <= tolerance * tolerance) collapsed.push(f);
    else if (
      deformation.kind === 'field'
        ? mesh.faceVertices(f).some((v) => reversed.has(v))
        : dot(
            deformation.orient === undefined
              ? (before.get(f) as Tuple3)
              : deformation.orient(f, before.get(f) as Tuple3),
            n1,
          ) <= 0
    )
      inverted.push(f);
    else if (!foldedBefore.has(f) && faceFolded(mesh, f)) folded.push(f);
  }
  diagnostics.push({
    severity: 'info',
    message: `${op} moved ${moved.size} vertices by up to ${maxDisplacement.toPrecision(4)} m`,
    detail: {
      maxDisplacement,
      at: mesh.position(maxVertex),
      movedVertices: moved.size,
      faces: touched.size,
      ...(closed ? { volumeBefore, volumeAfter: facesVolume(mesh, mesh.faces()) } : {}),
      ...extra,
    },
  });
  if (inverted.length + collapsed.length + folded.length > 0) {
    const flagged = [...inverted, ...collapsed, ...folded];
    diagnostics.push({
      severity: 'warn',
      message: `${op} inverted ${inverted.length}, collapsed ${collapsed.length} and folded ${folded.length} face(s)`,
      detail: {
        invertedFaces: inverted.slice(0, MAX_REPORTED),
        collapsedFaces: collapsed.slice(0, MAX_REPORTED),
        foldedFaces: folded.slice(0, MAX_REPORTED),
        at: flagged.slice(0, MAX_REPORTED).map((f) => faceCentroid(mesh, f)),
      },
    });
  }
  return ok({ moved: touched.size });
}

// ---- cage (mean value coordinates) ---------------------------------------------------

function asin(x: number): number {
  const c = Math.min(1, Math.max(-1, x));
  return atan2(c, Math.sqrt(Math.max(0, 1 - c * c)));
}

/**
 * Mean value coordinates of `x` against a closed triangle cage; undefined when every triangle degenerates.
 */
export function meanValueWeights(
  x: Tuple3,
  points: readonly Tuple3[],
  triangles: readonly (readonly [number, number, number])[],
  epsilon: number,
): Float64Array | undefined {
  const weights = new Float64Array(points.length);
  const d = new Float64Array(points.length);
  const u: Tuple3[] = [];
  for (const [j, p] of points.entries()) {
    const r = sub(p, x);
    d[j] = length(r);
    if ((d[j] as number) < epsilon) {
      weights[j] = 1;
      return weights;
    }
    u.push(scale(r, 1 / (d[j] as number)));
  }
  let total = 0;
  for (const tri of triangles) {
    const uu = tri.map((j) => u[j] as Tuple3);
    const theta = [0, 1, 2].map(
      (i) => 2 * asin(length(sub(uu[(i + 1) % 3] as Tuple3, uu[(i + 2) % 3] as Tuple3)) / 2),
    );
    const h = ((theta[0] as number) + (theta[1] as number) + (theta[2] as number)) / 2;
    if (Math.PI - h < epsilon) {
      weights.fill(0);
      let sum = 0;
      for (let i = 0; i < 3; i++) {
        const w =
          sin(theta[i] as number) *
          (d[tri[(i + 2) % 3] as number] as number) *
          (d[tri[(i + 1) % 3] as number] as number);
        weights[tri[i] as number] = (weights[tri[i] as number] as number) + w;
        sum += w;
      }
      if (sum <= 0) return undefined;
      for (let j = 0; j < weights.length; j++) weights[j] = (weights[j] as number) / sum;
      return weights;
    }
    const c = [0, 1, 2].map(
      (i) =>
        (2 * sin(h) * sin(h - (theta[i] as number))) /
          (sin(theta[(i + 1) % 3] as number) * sin(theta[(i + 2) % 3] as number)) -
        1,
    );
    const det = dot(uu[0] as Tuple3, cross(uu[1] as Tuple3, uu[2] as Tuple3));
    const sign = det < 0 ? -1 : 1;
    const s = c.map((ci) => sign * Math.sqrt(Math.max(0, 1 - ci * ci)));
    if (s.some((si) => Math.abs(si) <= epsilon)) continue;
    for (let i = 0; i < 3; i++) {
      const prev = (i + 2) % 3;
      const next = (i + 1) % 3;
      const w =
        ((theta[i] as number) -
          (c[next] as number) * (theta[prev] as number) -
          (c[prev] as number) * (theta[next] as number)) /
        ((d[tri[i] as number] as number) * sin(theta[next] as number) * (s[prev] as number));
      weights[tri[i] as number] = (weights[tri[i] as number] as number) + w;
      total += w;
    }
  }
  if (!(Math.abs(total) > 0)) return undefined;
  for (let j = 0; j < weights.length; j++) weights[j] = (weights[j] as number) / total;
  return weights;
}

// ---- Taubin smoothing settings ------------------------------------------------------------

export function smoothSettings(options: SmoothOptions): Result<
  {
    readonly iterations: number;
    readonly lambda: number;
    readonly mu: number;
  },
  ModelingError
> {
  const iterations = requireSegments('iterations', options.iterations, 1);
  if (!iterations.ok) return iterations;
  if (options.iterations > 1000) {
    return invalid('iterations is at most 1000', { iterations: options.iterations });
  }
  const lambda = options.lambda ?? 0.5;
  const mu = options.mu ?? -0.53;
  if (!(lambda > 0 && lambda <= 1)) return invalid('lambda is within (0, 1]', { lambda });
  if (!(Number.isFinite(mu) && mu < -lambda)) return invalid('mu is below -lambda', { lambda, mu });
  return ok({ iterations: iterations.value, lambda, mu });
}
