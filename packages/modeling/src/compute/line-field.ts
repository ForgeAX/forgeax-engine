import { rustLineField } from '@forgeax/modeling-kernel/poly';
import { atan2 } from '../dmath';
import { cross, dot, length as norm, sub, type Tuple3 } from '../geom';
import { kernelErrorToModelingError } from '../mesh-store-rust';
import type { FaceSelector } from '../selectors';

/**
 * The direction a remesh's long edges follow on a surface: a fixed direction
 * (`along`), circles about an axis (`around`), rays from a point (`from`) or the tangent of
 * the nearest point of a polyline (`curve`). Each is projected onto the local tangent plane.
 */
export type Flow =
  | { readonly along: Tuple3 }
  | { readonly around: { readonly axis: Tuple3; readonly center: Tuple3 } }
  | { readonly from: Tuple3 }
  | { readonly curve: readonly Tuple3[] };

/** A flow over the faces `faces` selects (every face without it); the first guide covering a face wins. */
export interface FlowGuide {
  readonly faces?: FaceSelector;
  readonly flow: Flow;
  /** Remesh only: this guide's long over short edge length, instead of the direction's. */
  readonly anisotropy?: number;
  /**
   * meshQuality only: report the border rows apart. A border row is a measured triangle with
   * an edge on a structure line (open, sharp, or between labels or materials) that crosses
   * the flow by more than `crossing` degrees; such a triangle's longest edge is often the
   * border edge, whatever the remesh does.
   */
  readonly border?: { readonly crossing: number };
}

/** `d` projected onto the plane of unit normal `n`, unit length, or undefined when it vanishes. */
export function tangent(d: Tuple3, n: Tuple3): Tuple3 | undefined {
  const k = dot(d, n);
  const t: Tuple3 = [d[0] - k * n[0], d[1] - k * n[1], d[2] - k * n[2]];
  const l = norm(t);
  return l > 1e-12 ? [t[0] / l, t[1] / l, t[2] / l] : undefined;
}

/** The flow's tangent direction at point `p` with unit normal `n` (undefined where it degenerates). */
export function flowAt(flow: Flow, p: Tuple3, n: Tuple3): Tuple3 | undefined {
  if ('along' in flow) return tangent(flow.along, n);
  if ('around' in flow) return tangent(cross(flow.around.axis, sub(p, flow.around.center)), n);
  if ('from' in flow) return tangent(sub(p, flow.from), n);
  const points = flow.curve;
  let best: Tuple3 | undefined;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (let i = 0; i + 1 < points.length; i++) {
    const a = points[i] as Tuple3;
    const b = points[i + 1] as Tuple3;
    const ab = sub(b, a);
    const l2 = dot(ab, ab);
    if (l2 === 0) continue;
    const t = Math.min(1, Math.max(0, dot(sub(p, a), ab) / l2));
    const q: Tuple3 = [a[0] + ab[0] * t, a[1] + ab[1] * t, a[2] + ab[2] * t];
    const d = dot(sub(p, q), sub(p, q));
    if (d < bestDistance) {
      bestDistance = d;
      best = ab;
    }
  }
  return best === undefined ? undefined : tangent(best, n);
}

/** Angle in degrees between two line directions (mod 180, so at most 90). */
export function lineAngle(a: Tuple3, b: Tuple3): number {
  const c = Math.abs(dot(a, b)) / (norm(a) * norm(b) || 1);
  const k = Math.min(1, c);
  return (atan2(Math.sqrt(1 - k * k), k) * 180) / Math.PI;
}

export interface LineFieldInput {
  /** Vertex positions (x, y, z per vertex). */
  readonly positions: ArrayLike<number>;
  /** Triangles as vertex triples. */
  readonly triangles: ArrayLike<number>;
  /** Desired direction on a triangle (any length, projected per vertex), or undefined: no data. */
  readonly data?: (triangle: number, centroid: Tuple3, normal: Tuple3) => Tuple3 | undefined;
  /** Use the minimum principal curvature direction as data instead. */
  readonly principal?: boolean;
  /**
   * Hard constraints: at these edges' vertices (vertex pairs) the field runs along the edges,
   * or across them where the data is nearer the perpendicular.
   */
  readonly constraints?: readonly (readonly [number, number])[];
  /** Gauss-Seidel smoothing passes (default 30). */
  readonly iterations?: number;
  /** Weight of a vertex's data against one neighbour (default 4). */
  readonly dataWeight?: number;
}

export interface LineField {
  /** Unit tangent per vertex (0, 0, 0 where nothing reached it). */
  readonly field: Float64Array;
  readonly normals: Float64Array;
  /** Vertices fixed by constraint edges. */
  readonly constrained: number;
  /** Mean angle (degrees) between the field at the two ends of each edge: 0 is uniform. */
  readonly roughness: number;
}

/**
 * A smooth line field (direction mod pi) on a triangle mesh: data from the
 * caller's directions or principal curvature, hard constraints along edges, then local
 * averaging of doubled angles (the orientation phase of Instant Meshes for 2-RoSy).
 * Delegates smoothing, curvature fitting, and roughness calculation to Rust/WASM.
 */
export function lineField(input: LineFieldInput): LineField {
  const P = input.positions;
  const T = input.triangles;
  const triCount = Math.floor(T.length / 3);
  let triData: Float64Array | undefined;
  let triDataMask: Uint8Array | undefined;
  if (input.data !== undefined) {
    triData = new Float64Array(triCount * 3);
    triDataMask = new Uint8Array(triCount);
    for (let t = 0; t < triCount; t++) {
      const i0 = (T[t * 3] as number) * 3;
      const i1 = (T[t * 3 + 1] as number) * 3;
      const i2 = (T[t * 3 + 2] as number) * 3;
      const a: Tuple3 = [P[i0] as number, P[i0 + 1] as number, P[i0 + 2] as number];
      const b: Tuple3 = [P[i1] as number, P[i1 + 1] as number, P[i1 + 2] as number];
      const c: Tuple3 = [P[i2] as number, P[i2 + 1] as number, P[i2 + 2] as number];
      const face = cross(sub(b, a), sub(c, a));
      const l = norm(face);
      const unit: Tuple3 = l > 0 ? [face[0] / l, face[1] / l, face[2] / l] : [0, 0, 1];
      const centroid: Tuple3 = [
        (a[0] + b[0] + c[0]) / 3,
        (a[1] + b[1] + c[1]) / 3,
        (a[2] + b[2] + c[2]) / 3,
      ];
      const d = input.data(t, centroid, unit);
      if (d !== undefined) {
        triData[t * 3] = d[0];
        triData[t * 3 + 1] = d[1];
        triData[t * 3 + 2] = d[2];
        triDataMask[t] = 1;
      }
    }
  }
  const res = rustLineField(P, T, {
    ...(input.principal === undefined ? {} : { principal: input.principal }),
    ...(input.constraints === undefined ? {} : { constraints: input.constraints }),
    ...(triData === undefined || triDataMask === undefined ? {} : { triData, triDataMask }),
    ...(input.iterations === undefined ? {} : { iterations: input.iterations }),
    ...(input.dataWeight === undefined ? {} : { dataWeight: input.dataWeight }),
  });
  if (!res.ok) throw kernelErrorToModelingError(res.error);
  return res.value;
}
