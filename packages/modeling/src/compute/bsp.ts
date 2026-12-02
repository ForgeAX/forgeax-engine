import { rustExtBspSplitPoly } from '@forgeax/modeling-kernel';
import { hypot3 } from '../dmath';
import type { Tuple3 } from '../geom';
import { EditMesh } from '../mesh';
import { syncTsToRust } from '../mesh-store-rust';

export interface Plane {
  readonly n: Tuple3;
  readonly w: number;
}

/** A convex planar polygon; `source` indexes the job's source-triangle table. */
export interface Poly {
  readonly points: readonly Tuple3[];
  readonly plane: Plane;
  readonly source: number;
}

export function planeOf(a: Tuple3, b: Tuple3, c: Tuple3): Plane | undefined {
  const ux = b[0] - a[0];
  const uy = b[1] - a[1];
  const uz = b[2] - a[2];
  const vx = c[0] - a[0];
  const vy = c[1] - a[1];
  const vz = c[2] - a[2];
  const nx = uy * vz - uz * vy;
  const ny = uz * vx - ux * vz;
  const nz = ux * vy - uy * vx;
  const l = hypot3(nx, ny, nz);
  if (l === 0) return undefined;
  const n: Tuple3 = [nx / l, ny / l, nz / l];
  return { n, w: n[0] * a[0] + n[1] * a[1] + n[2] * a[2] };
}

export interface Split {
  front?: Poly;
  back?: Poly;
  coplanar?: Poly;
  aligned: boolean;
}

/** Split a convex polygon by a plane using the Rust modeling kernel (`split_poly_band`). */
export function splitPoly(plane: Plane, poly: Poly, eps: number, settle = true): Split {
  const storeRes = syncTsToRust(new EditMesh());
  if (!storeRes.ok) throw storeRes.error;
  const store = storeRes.value;
  try {
    const res = rustExtBspSplitPoly(store.rustMesh, plane, poly, eps, settle);
    if (!res.ok) throw new Error(res.error.message);
    const preserve = (pts: readonly (readonly [number, number, number])[]): Tuple3[] =>
      pts.map((p) => {
        for (const orig of poly.points) {
          if (orig[0] === p[0] && orig[1] === p[1] && orig[2] === p[2]) return orig;
        }
        return [p[0], p[1], p[2]];
      });
    const out: Split = { aligned: res.value.aligned };
    if (res.value.front !== undefined) {
      out.front = { points: preserve(res.value.front), plane: poly.plane, source: poly.source };
    }
    if (res.value.back !== undefined) {
      out.back = { points: preserve(res.value.back), plane: poly.plane, source: poly.source };
    }
    if (res.value.coplanar !== undefined) {
      out.coplanar = {
        points: preserve(res.value.coplanar),
        plane: poly.plane,
        source: poly.source,
      };
    }
    return out;
  } finally {
    store.dispose();
  }
}
