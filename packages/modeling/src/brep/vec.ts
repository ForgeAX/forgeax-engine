import { atan2, cos, sin } from '../dmath';
import { add, cross, dot, length, scale, sub } from '../geom';

export type P3 = readonly [number, number, number];
export type P2 = readonly [number, number];

export const TWO_PI = 2 * Math.PI;
export const HALF_PI = Math.PI / 2;

export const add3: (a: P3, b: P3) => P3 = add;
export const sub3: (a: P3, b: P3) => P3 = sub;
export const scale3: (a: P3, s: number) => P3 = scale;
export const dot3: (a: P3, b: P3) => number = dot;
export const cross3: (a: P3, b: P3) => P3 = cross;
export const len3: (a: P3) => number = length;

/** Arithmetic mean in source order. */
export function centroid(points: readonly P3[]): P3 {
  let x = 0,
    y = 0,
    z = 0;
  for (const p of points) {
    x += p[0];
    y += p[1];
    z += p[2];
  }
  return [x / points.length, y / points.length, z / points.length];
}

/** a + b * s */
export function madd3(a: P3, b: P3, s: number): P3 {
  return [a[0] + b[0] * s, a[1] + b[1] * s, a[2] + b[2] * s];
}

export function unit3(a: P3): P3 {
  const l = len3(a);
  return l === 0 ? a : [a[0] / l, a[1] / l, a[2] / l];
}

export function dist3(a: P3, b: P3): number {
  const x = a[0] - b[0],
    y = a[1] - b[1],
    z = a[2] - b[2];
  return Math.sqrt(x * x + y * y + z * z);
}

export function neg3(a: P3): P3 {
  return [-a[0], -a[1], -a[2]];
}

export function boundsOf(pts: readonly P3[]): { lo: P3; hi: P3 } {
  let lx = Infinity,
    ly = Infinity,
    lz = Infinity,
    hx = -Infinity,
    hy = -Infinity,
    hz = -Infinity;
  for (const [x, y, z] of pts) {
    if (x < lx) lx = x;
    if (y < ly) ly = y;
    if (z < lz) lz = z;
    if (x > hx) hx = x;
    if (y > hy) hy = y;
    if (z > hz) hz = z;
  }
  return { lo: [lx, ly, lz], hi: [hx, hy, hz] };
}

/** Crossing-number containment in the polygon's plane. Drop the dominant normal axis. */
export function containsProjected<T>(
  ring: readonly T[],
  point: P3,
  normal: P3,
  position: (element: T) => P3,
): boolean {
  if (ring.length === 0) return false;
  const nx = Math.abs(normal[0]),
    ny = Math.abs(normal[1]),
    nz = Math.abs(normal[2]);
  const axis = nx >= ny && nx >= nz ? 0 : ny >= nz ? 1 : 2;
  const u = (axis + 1) % 3,
    v = (axis + 2) % 3;
  const pu = point[u] as number,
    pv = point[v] as number;
  let last = position(ring[ring.length - 1] as T);
  let inside = false;
  for (const element of ring) {
    const p = position(element);
    const au = p[u] as number,
      av = p[v] as number,
      bu = last[u] as number,
      bv = last[v] as number;
    if (av > pv !== bv > pv && pu < ((bu - au) * (pv - av)) / (bv - av) + au) inside = !inside;
    last = p;
  }
  return inside;
}

/** Right-handed orthonormal pair `(u, v)` perpendicular to unit normal `n` (`n x u = v`). */
export function orthoBasis(n: P3): readonly [P3, P3] {
  const seed: P3 = Math.abs(n[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
  const u = unit3(cross3(n, seed));
  return [u, cross3(n, u)];
}

/** Distance from `p` to the closed segment `[a, b]`. */
export function pointSegmentDist3(p: P3, a: P3, b: P3): number {
  const e = sub3(b, a);
  const l2 = dot3(e, e);
  const t = l2 === 0 ? 0 : Math.max(0, Math.min(1, dot3(sub3(p, a), e) / l2));
  return dist3(p, madd3(a, e, t));
}

/** Distance from `p` to the nearest boundary segment of a closed 3D polygon ring. */
export function ringBoundaryDist3(ring: readonly P3[], p: P3): number {
  let best = Number.POSITIVE_INFINITY;
  for (let i = 0; i < ring.length; i++) {
    best = Math.min(best, pointSegmentDist3(p, ring[i] as P3, ring[(i + 1) % ring.length] as P3));
  }
  return best;
}

/** Deterministic arccosine in [-1, 1] via IEEE sqrt + fdlibm atan2. */
export function acos(x: number): number {
  if (!(x >= -1 && x <= 1)) return Number.NaN;
  return 2 * atan2(Math.sqrt(1 - x), Math.sqrt(1 + x));
}

const LN2_HI = 6.9314718036912382e-1;
const LN2_LO = 1.9082149292705877e-10;
const LG1 = 6.666666666666735e-1;
const LG2 = 3.999999999940942e-1;
const LG3 = 2.857142874366239e-1;
const LG4 = 2.222219843214978e-1;
const LG5 = 1.818357216161805e-1;
const LG6 = 1.5313837699209373e-1;
const LG7 = 1.4798198605116586e-1;
const INV_LN2 = Math.LOG2E;
const O_THRESHOLD = 7.09782712893384e2;
const U_THRESHOLD = -7.451332191019411e2;
const EP1 = 1.6666666666666019e-1;
const EP2 = -2.7777777777015593e-3;
const EP3 = 6.613756321437934e-5;
const EP4 = -1.6533902205465252e-6;
const EP5 = 4.1381367970572385e-8;
const WORD = new DataView(new ArrayBuffer(8));
const TWO_54 = 18014398509481984;

function pow2(k: number): number {
  WORD.setUint32(0, (k + 1023) * 0x100000);
  WORD.setUint32(4, 0);
  return WORD.getFloat64(0);
}

/** Deterministic natural logarithm (FreeBSD msun/fdlibm port). */
export function log(input: number): number {
  let x = input;
  if (Number.isNaN(x) || x < 0) return Number.NaN;
  if (x === 0) return Number.NEGATIVE_INFINITY;
  if (x === Number.POSITIVE_INFINITY) return x;
  let k = 0;
  if (x < 2.2250738585072014e-308) {
    k -= 54;
    x *= TWO_54;
  }
  WORD.setFloat64(0, x);
  const hi = WORD.getUint32(0);
  k += (hi >>> 20) - 1023;
  WORD.setUint32(0, (hi & 0x000fffff) | 0x3ff00000);
  let f = WORD.getFloat64(0);
  if (f > Math.SQRT2) {
    f *= 0.5;
    k += 1;
  }
  f -= 1;
  const s = f / (2 + f);
  const z = s * s;
  const w = z * z;
  const r = z * (LG1 + w * (LG3 + w * (LG5 + w * LG7))) + w * (LG2 + w * (LG4 + w * LG6));
  const hfsq = 0.5 * f * f;
  if (k === 0) return f - (hfsq - s * (hfsq + r));
  return k * LN2_HI - (hfsq - (s * (hfsq + r) + k * LN2_LO) - f);
}

/** Deterministic e^x (FreeBSD msun/fdlibm port). */
export function exp(x: number): number {
  if (Number.isNaN(x)) return x;
  if (x > O_THRESHOLD) return Number.POSITIVE_INFINITY;
  if (x < U_THRESHOLD) return 0;
  let hi = x;
  let lo = 0;
  let k = 0;
  if (Math.abs(x) > 0.5 * Math.LN2) {
    k =
      Math.abs(x) < 1.5 * Math.LN2
        ? x > 0
          ? 1
          : -1
        : Math.trunc(INV_LN2 * x + (x < 0 ? -0.5 : 0.5));
    hi = x - k * LN2_HI;
    lo = k * LN2_LO;
  } else if (Math.abs(x) < 3.725290298461914e-9) {
    return 1 + x;
  }
  const r = hi - lo;
  const t = r * r;
  const c = r - t * (EP1 + t * (EP2 + t * (EP3 + t * (EP4 + t * EP5))));
  if (k === 0) return 1 - ((r * c) / (c - 2) - r);
  const y = 1 - (lo - (r * c) / (2 - c) - hi);
  const half = Math.trunc(k / 2);
  return y * pow2(half) * pow2(k - half);
}

/** Deterministic tan x as sin x / cos x. */
export function tan(x: number): number {
  return sin(x) / cos(x);
}
