import {
  createRustTriangleBvh,
  type RustTriangleBvh,
  rustMeshFaceThickness,
} from '@forgeax/modeling-kernel';
import { facePoints, type Tuple3, triangulateLoop } from './geom';
import type { EditMesh } from './mesh';
import {
  kernelErrorToModelingError,
  type RustEditMeshStore,
  syncTsToRust,
} from './mesh-store-rust';

/** Nearest ray hits against a mesh's triangles, backed by a Rust SAH BVH. */
export interface RayGrid {
  /**
   * Nearest hit along `direction` (unit) within `(minimum, maxDistance]`, ignoring
   * faces for which `skip` is true.
   */
  cast(
    origin: Tuple3,
    direction: Tuple3,
    maxDistance: number,
    skip: (face: number) => boolean,
    minimum?: number,
  ): { readonly distance: number; readonly face: number } | undefined;
  /** Release the underlying Rust BVH handle early (also freed on GC). */
  dispose?(): void;
}

function buildRayBvh(
  mesh: EditMesh,
  faces: readonly number[],
): { readonly bvh: RustTriangleBvh; readonly triFaces: Int32Array } | undefined {
  const positions: number[] = [];
  const indices: number[] = [];
  const triFaces: number[] = [];
  for (const f of faces) {
    const points = facePoints(mesh, f);
    const tris = triangulateLoop(points);
    if (tris === undefined) continue;
    const base = positions.length / 3;
    for (const p of points) positions.push(p[0], p[1], p[2]);
    for (let i = 0; i < tris.length; i += 3) {
      indices.push(
        base + (tris[i] as number),
        base + (tris[i + 1] as number),
        base + (tris[i + 2] as number),
      );
      triFaces.push(f);
    }
  }
  if (indices.length === 0) return undefined;
  const created = createRustTriangleBvh(Float64Array.from(positions), Uint32Array.from(indices));
  if (!created.ok) throw kernelErrorToModelingError(created.error);
  const groups = Int32Array.from(triFaces);
  const attached = created.value.setGroups(groups);
  if (!attached.ok) {
    created.value.dispose();
    throw kernelErrorToModelingError(attached.error);
  }
  return { bvh: created.value, triFaces: groups };
}

/**
 * Build a ray-casting acceleration structure for `faces` (default: every face)
 * backed by a Rust 16-bin SAH `TriangleBvh`.
 */
export function rayGrid(mesh: EditMesh, _reach: number, faces = mesh.faces()): RayGrid {
  const built = buildRayBvh(mesh, faces);
  if (built === undefined) {
    return { cast: () => undefined, dispose: () => {} };
  }
  const { bvh, triFaces } = built;
  return {
    cast(origin, direction, maxDistance, skip, minimum = 1e-12) {
      let tMin = minimum;
      let lastSkippedT = minimum;
      let excludeA = -1;
      let excludeB = -1;
      for (;;) {
        const res = bvh.raycastExclude(origin, direction, maxDistance, excludeA, excludeB, {
          minT: tMin,
        });
        if (!res.ok) throw kernelErrorToModelingError(res.error);
        const hit = res.value;
        if (hit === undefined) return undefined;
        const face = triFaces[hit.triIndex] as number;
        if (!skip(face)) return { distance: hit.t, face };
        if (hit.t > lastSkippedT) {
          tMin = lastSkippedT;
          lastSkippedT = hit.t;
          excludeA = face;
          excludeB = -1;
        } else if (excludeA === -1) {
          excludeA = face;
        } else if (excludeB === -1) {
          excludeB = face;
        } else {
          tMin = hit.t;
          excludeA = -1;
          excludeB = -1;
        }
      }
    },
    dispose() {
      bvh.dispose();
    },
  };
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
