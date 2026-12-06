import { err, ok, type Result } from '@forgeax/engine-types';
import {
  createRustTriangleBvh,
  type RustTriangleBvh,
  type RustTriBvhBatchRay,
} from '@forgeax/modeling-kernel';
import { pushAll } from './arrays';
import { atan2 } from './dmath';
import { type ModelingError, modelingError } from './errors';
import type { Falloff } from './falloff';
import { cross, dot, length, normalize, scale, sub, type Tuple3, triangulateLoop } from './geom';
import type { EditMesh } from './mesh';
import { kernelErrorToModelingError } from './mesh-store-rust';

/** How a wrapped vertex finds its surface point. */
export type ShrinkwrapMode = 'nearest' | 'project';

export interface ShrinkwrapOptions {
  /**
   * `nearest` (default): the surface point along the normal of the closest point;
   * `project`: the nearest hit along `direction`, both ways.
   */
  readonly mode?: ShrinkwrapMode;
  /** `project` only: a world direction, or `normal` (default), each vertex's own normal. */
  readonly direction?: Tuple3 | 'normal';
  /** Signed distance from the surface along its interpolated outward normal (default 0). */
  readonly offset?: number;
  /** Vertices farther from the surface (or with no hit) stay and are reported (default unlimited). */
  readonly maxDistance?: number;
  /** Soft blend: unselected vertices within the radius move by their falloff weight. */
  readonly falloff?: Falloff;
}

/** A surface point with its interpolated outward unit normal and the face it lies on. */
export interface SurfacePoint {
  readonly point: Tuple3;
  readonly normal: Tuple3;
  readonly distance: number;
  readonly face: number;
}

/** One ray query for `SurfaceQuery.occludedBatch`. */
export interface SurfaceOcclusionQuery {
  readonly point: Tuple3;
  readonly direction: Tuple3;
  readonly face: number;
}

/**
 * Closest-point and ray queries against faces of a mesh: the faces' export
 * triangulation in a Rust SAH `TriangleBvh`, with angle-weighted vertex normals
 * interpolated barycentrically, so offsets follow a faceted surface without steps
 * at its edges. Positions are copied: later edits of the mesh do not move the query surface.
 */
export class SurfaceQuery {
  private readonly bvh: RustTriangleBvh;
  private normals:
    | { readonly vertices: Float64Array; readonly triangles: readonly Tuple3[] }
    | undefined;

  private readonly positions: Float64Array;
  private readonly indices: Int32Array;
  /** Source face of every triangle. */
  private readonly faces: Int32Array;

  private constructor(
    positions: Float64Array,
    indices: Int32Array,
    faces: Int32Array,
    bvh: RustTriangleBvh,
  ) {
    this.positions = positions;
    this.indices = indices;
    this.faces = faces;
    this.bvh = bvh;
  }

  /** Release the underlying Rust BVH handle early (also freed on GC). */
  dispose(): void {
    this.bvh.dispose();
  }

  [Symbol.dispose](): void {
    this.dispose();
  }

  private surfaceNormals() {
    if (this.normals !== undefined) return this.normals;
    const { positions, indices } = this;
    const vertices = new Float64Array(positions.length);
    const triangles: Tuple3[] = [];
    const at = (i: number): Tuple3 => [
      positions[i * 3] as number,
      positions[i * 3 + 1] as number,
      positions[i * 3 + 2] as number,
    ];
    for (let t = 0; t < indices.length; t += 3) {
      const ids = [indices[t], indices[t + 1], indices[t + 2]] as [number, number, number];
      const [a, b, c] = ids.map(at) as [Tuple3, Tuple3, Tuple3];
      const n = normalize(cross(sub(b, a), sub(c, a)));
      triangles.push(n);
      for (let k = 0; k < 3; k++) {
        const here = at(ids[k] as number);
        const next = sub(at(ids[(k + 1) % 3] as number), here);
        const prev = sub(at(ids[(k + 2) % 3] as number), here);
        const angle = atan2(length(cross(next, prev)), dot(next, prev));
        for (let c = 0; c < 3; c++) {
          vertices[(ids[k] as number) * 3 + c] =
            (vertices[(ids[k] as number) * 3 + c] as number) + (n[c] as number) * angle;
        }
      }
    }
    this.normals = { vertices, triangles };
    return this.normals;
  }

  /** The surface of `faces`; `model-precondition` when none of them triangulates. */
  static of(mesh: EditMesh, faces: readonly number[]): Result<SurfaceQuery, ModelingError> {
    const index = new Map<number, number>();
    const positions: number[] = [];
    const indices: number[] = [];
    const owners: number[] = [];
    for (const f of faces) {
      const loop = mesh.faceVertices(f);
      const triangles = triangulateLoop(loop.map((v) => mesh.position(v)));
      if (triangles === undefined) continue;
      for (const k of triangles) {
        const v = loop[k] as number;
        let i = index.get(v);
        if (i === undefined) {
          i = index.size;
          index.set(v, i);
          pushAll(positions, mesh.position(v));
        }
        indices.push(i);
      }
      for (let t = 0; t < triangles.length; t += 3) owners.push(f);
    }
    if (indices.length === 0) {
      return err(
        modelingError('model-precondition', 'the target surface has at least one valid face', {
          faces: faces.length,
        }),
      );
    }
    const posArr = Float64Array.from(positions);
    const idxArr = Int32Array.from(indices);
    const faceArr = Int32Array.from(owners);
    const created = createRustTriangleBvh(posArr, idxArr);
    if (!created.ok) return err(kernelErrorToModelingError(created.error));
    const attached = created.value.setGroups(faceArr);
    if (!attached.ok) {
      created.value.dispose();
      return err(kernelErrorToModelingError(attached.error));
    }
    return ok(new SurfaceQuery(posArr, idxArr, faceArr, created.value));
  }

  private surfacePoint(triangle: number, u: number, v: number, distance: number): SurfacePoint {
    const normals = this.surfaceNormals();
    const ids = [0, 1, 2].map((k) => this.indices[triangle * 3 + k] as number);
    const weights = [1 - u - v, u, v];
    const point: Tuple3 = [0, 0, 0];
    let normal: Tuple3 = [0, 0, 0];
    for (let k = 0; k < 3; k++) {
      const i = ids[k] as number;
      const w = weights[k] as number;
      for (let c = 0; c < 3; c++) {
        point[c] = (point[c] as number) + (this.positions[i * 3 + c] as number) * w;
        normal[c] = (normal[c] as number) + (normals.vertices[i * 3 + c] as number) * w;
      }
    }
    normal = normalize(normal);
    if (length(normal) === 0) normal = normals.triangles[triangle] as Tuple3;
    return { point, normal, distance, face: this.faces[triangle] as number };
  }

  /** True when a ray from `p` along `direction` hits a face other than `face`. */
  occluded(p: Tuple3, direction: Tuple3, face: number): boolean {
    const hit = this.bvh.raycastExclude(p, direction, Infinity, face, -1, {
      anyHit: true,
      minT: 1e-12,
    });
    if (!hit.ok) throw kernelErrorToModelingError(hit.error);
    return hit.value !== undefined;
  }

  /** Vectorized occlusion check for many rays in a single Rust FFI call. */
  occludedBatch(queries: readonly SurfaceOcclusionQuery[]): boolean[] {
    if (queries.length === 0) return [];
    const rays: RustTriBvhBatchRay[] = new Array(queries.length);
    for (let i = 0; i < queries.length; i++) {
      const q = queries[i] as SurfaceOcclusionQuery;
      rays[i] = {
        origin: q.point,
        dir: q.direction,
        maxT: Infinity,
        excludeA: q.face,
        excludeB: -1,
      };
    }
    const res = this.bvh.raycastBatch(rays, { anyHit: true, minT: 1e-12 }, this.faces);
    if (!res.ok) throw kernelErrorToModelingError(res.error);
    return res.value.map((hit) => hit !== undefined);
  }

  /** Vectorized nearest surface point query for many points in a single Rust FFI call. */
  nearestBatch(points: readonly Tuple3[] | Float64Array): (SurfacePoint | undefined)[] {
    const res = this.bvh.surfaceNearestBatch(points);
    if (!res.ok) throw kernelErrorToModelingError(res.error);
    return res.value.map((hit) =>
      hit === undefined
        ? undefined
        : {
            point: hit.point,
            normal: hit.normal,
            distance: hit.distance,
            face: hit.group,
          },
    );
  }

  nearest(p: Tuple3): SurfacePoint | undefined {
    this.surfaceNormals();
    return this.nearestBatch([p])[0];
  }

  /**
   * The surface point under `p`: along the interpolated normal of its nearest point.
   * Points in the normal cone of a convex corner share that nearest point; following
   * the normal spreads them over the corner's faces instead of collapsing them.
   */
  below(p: Tuple3): SurfacePoint | undefined {
    const closest = this.nearest(p);
    if (closest === undefined) return undefined;
    const along = this.project(p, closest.normal, Infinity);
    return along === undefined || along.distance > closest.distance * 4 + 1e-9 ? closest : along;
  }

  /** The nearest hit along `direction` only. */
  cast(p: Tuple3, direction: Tuple3): SurfacePoint | undefined {
    const hit = this.bvh.raycast(p, direction, Infinity);
    if (!hit.ok) throw kernelErrorToModelingError(hit.error);
    return hit.value === undefined
      ? undefined
      : this.surfacePoint(hit.value.triIndex, hit.value.u, hit.value.v, hit.value.t);
  }

  /** The nearest hit along `+direction` or `-direction` within `maxDistance` (forward on ties). */
  project(p: Tuple3, direction: Tuple3, maxDistance: number): SurfacePoint | undefined {
    const forward = this.bvh.raycast(p, direction, maxDistance);
    if (!forward.ok) throw kernelErrorToModelingError(forward.error);
    const backward = this.bvh.raycast(p, scale(direction, -1), maxDistance);
    if (!backward.ok) throw kernelErrorToModelingError(backward.error);
    const hit =
      forward.value === undefined ||
      (backward.value !== undefined && backward.value.t < forward.value.t)
        ? backward.value
        : forward.value;
    if (hit === undefined) return undefined;
    return this.surfacePoint(hit.triIndex, hit.u, hit.v, hit.t);
  }
}
