import type { ModelingError } from '../../errors';
import type { EditMesh } from '../../mesh';
import { box, cone, cylinder, extrude, revolve, sphere, torus } from '../build';
import type { Shape } from '../types';
import { cross3, dot3, len3, type P2, type P3, scale3, sub3, unit3 } from '../vec';

export interface Primitive {
  readonly name: string;
  readonly shape: Shape;
  readonly area: number;
  readonly volume: number;
  readonly euler: number;
  readonly genus: number;
}

function must<T>(r: { ok: true; value: T } | { ok: false; error: ModelingError }): T {
  if (!r.ok) throw new Error(JSON.stringify(r.error));
  return r.value;
}

const PI = Math.PI;
const SQ = Math.sqrt;

/** Primitives with closed-form area, volume and topology, each derived by hand from its definition. */
export function primitives(): Primitive[] {
  return [
    {
      name: 'box',
      shape: must(box({ size: [2, 3, 4] })),
      area: 2 * (2 * 3 + 2 * 4 + 3 * 4),
      volume: 24,
      euler: 2,
      genus: 0,
    },
    {
      name: 'cylinder',
      shape: must(cylinder({ radius: 1.5, height: 3 })),
      area: 2 * PI * 1.5 * 3 + 2 * PI * 2.25,
      volume: PI * 2.25 * 3,
      euler: 2,
      genus: 0,
    },
    {
      name: 'cone',
      shape: must(cone({ radius: 2, height: 3 })),
      area: 2 * PI * SQ(13) + 4 * PI,
      volume: (PI * 4 * 3) / 3,
      euler: 2,
      genus: 0,
    },
    {
      name: 'sphere',
      shape: must(sphere({ radius: 2 })),
      area: 16 * PI,
      volume: (32 * PI) / 3,
      euler: 2,
      genus: 0,
    },
    {
      name: 'torus',
      shape: must(torus({ major: 3, minor: 1 })),
      area: 4 * PI * PI * 3,
      volume: 2 * PI * PI * 3,
      euler: 0,
      genus: 1,
    },
    {
      name: 'extrude-holed',
      shape: must(
        extrude({
          profile: [
            [0, 0],
            [4, 0],
            [4, 3],
            [0, 3],
          ],
          holes: [
            [
              [1, 1],
              [2, 1],
              [2, 2],
              [1, 2],
            ],
          ],
          depth: 2,
        }),
      ),
      area: 2 * 11 + (14 + 4) * 2,
      volume: 22,
      euler: 0,
      genus: 1,
    },
    {
      name: 'revolve',
      shape: must(
        revolve({
          profile: [
            [0, 0],
            [2, 0],
            [2, 1],
            [1, 2],
            [0, 2],
          ],
        }),
      ),
      area: 4 * PI + 4 * PI + 3 * SQ(2) * PI + PI,
      volume: 4 * PI + (7 * PI) / 3,
      euler: 2,
      genus: 0,
    },
  ];
}

export function boundaryEdges(mesh: EditMesh): number {
  let n = 0;
  for (const e of mesh.edges()) if (mesh.hFace[e * 2] === -1 || mesh.hFace[e * 2 + 1] === -1) n++;
  return n;
}

export function meshEuler(mesh: EditMesh): number {
  return mesh.vertexCount - mesh.edgeCount + mesh.faceCount;
}

/** The coedge indices of a face's loops: `outer` first, then holes. */
export function faceLoops(
  shape: Shape,
  f: number,
): { outer: readonly number[]; holes: readonly (readonly number[])[] } {
  const face = shape.faces[f] as Shape['faces'][number];
  const outer: number[] = [];
  const holes: (readonly number[])[] = [];
  for (const l of face.loops) {
    const loop = shape.loops[l] as Shape['loops'][number];
    if (loop.outer && outer.length === 0) outer.push(...loop.coedges);
    else holes.push(loop.coedges);
  }
  return { outer, holes };
}

/** Diagonal-normal scaled Jacobian of one quad (test assertion helper). */
export function quadScaledJacobian(p: readonly P3[]): number {
  const n = cross3(sub3(p[2] as P3, p[0] as P3), sub3(p[3] as P3, p[1] as P3));
  const length = len3(n);
  if (length === 0) return 0;
  const normal = scale3(n, 1 / length);
  let min = Infinity;
  for (let i = 0; i < 4; i++) {
    const here = p[i] as P3;
    const d1 = sub3(p[(i + 1) % 4] as P3, here);
    const d2 = sub3(p[(i + 3) % 4] as P3, here);
    if (len3(d1) === 0 || len3(d2) === 0) return 0;
    min = Math.min(min, dot3(cross3(unit3(d1), unit3(d2)), normal));
  }
  return min;
}

export interface TrimLoop {
  readonly points: readonly P2[];
  readonly outer: boolean;
}

function windingNumber(poly: readonly P2[], p: P2): number {
  let w = 0;
  const n = poly.length;
  for (let i = 0; i < n; i++) {
    const a = poly[i] as P2;
    const b = poly[(i + 1) % n] as P2;
    if (a[1] <= p[1] === b[1] <= p[1]) continue;
    const side = (b[0] - a[0]) * (p[1] - a[1]) - (p[0] - a[0]) * (b[1] - a[1]);
    w += a[1] <= p[1] ? Number(side > 0) : -Number(side < 0);
  }
  return w;
}

/** Point-in-trim classification over the periodic cover (test assertion/oracle helper). */
export function inTrim(
  loops: readonly TrimLoop[],
  p: P2,
  periods: { readonly u: number; readonly v: number },
): boolean {
  let minU = Infinity;
  let maxU = -Infinity;
  let minV = Infinity;
  let maxV = -Infinity;
  for (const l of loops) {
    for (const q of l.points) {
      minU = Math.min(minU, q[0]);
      maxU = Math.max(maxU, q[0]);
      minV = Math.min(minV, q[1]);
      maxV = Math.max(maxV, q[1]);
    }
  }
  const range = (x: number, lo: number, hi: number, period: number): number[] => {
    if (period <= 0) return [0];
    const ks: number[] = [];
    for (let k = Math.ceil((lo - x) / period); x + k * period <= hi; k++) ks.push(k);
    return ks;
  };
  for (const ku of range(p[0], minU, maxU, periods.u)) {
    for (const kv of range(p[1], minV, maxV, periods.v)) {
      const q: P2 = [p[0] + ku * periods.u, p[1] + kv * periods.v];
      let outer = false;
      let excluded = false;
      for (const loop of loops) {
        if (windingNumber(loop.points, q) === 0) continue;
        if (!loop.outer) {
          excluded = true;
          break;
        }
        outer = true;
      }
      if (!excluded && outer) return true;
    }
  }
  return false;
}
