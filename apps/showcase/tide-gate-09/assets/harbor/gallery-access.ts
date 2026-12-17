import type { Kit } from './kit.ts';

// Coordinates are shared by the stair mesh and its walkable surface.
export const stair = {
  x: -15.35,
  z: -31.61,
  endX: -23.12,
  endZ: -33.34,
  rise: 4.48,
  width: 1.43,
  steps: 25,
} as const;
const dx = stair.endX - stair.x;
const dz = stair.endZ - stair.z;
const length = Math.hypot(dx, dz);
const ux = dx / length;
const uz = dz / length;

export const stairPoint = (t: number, side: number, h: number): [number, number, number] => [
  stair.x + t * dx - uz * side,
  h,
  stair.z + t * dz + ux * side,
];

export function stairHeight(x: number, z: number, margin = 0): number | undefined {
  const xx = x - stair.x;
  const zz = z - stair.z;
  const t = (xx * ux + zz * uz) / length;
  const side = -xx * uz + zz * ux;
  if (Math.abs(side) > stair.width / 2 + margin || t < -0.025 || t > 1.18) return undefined;
  return Math.min(stair.rise, Math.max(0, t) * stair.rise);
}

export function galleryStair(k: Kit): void {
  const angle = Math.atan2(-uz, ux);
  const w = stair.width;
  for (let i = 0; i < stair.steps; i++) {
    const t = (i + 0.5) / stair.steps;
    const h = ((i + 1) / stair.steps) * stair.rise;
    const p = stairPoint(t, 0, h);
    k.box('deck', p[0], h - 0.06, p[2], length / stair.steps + 0.04, 0.12, w, [0, angle, 0], 1.2);
    const lip = stairPoint(i / stair.steps, 0, h);
    k.box('bronze', lip[0], h - 0.025, lip[2], 0.043, 0.065, w, [0, angle, 0]);
  }
  const end = stairPoint(1.075, 0, stair.rise);
  k.box('deck', end[0], end[1] - 0.09, end[2], length * 0.16, 0.18, w, [0, angle, 0], 1.4);
  for (const side of [-w * 0.48, w * 0.48]) {
    k.pipe('verdigris', stairPoint(0, side, -0.17), stairPoint(1.01, side, stair.rise - 0.17), 0.127);
    const at = (t: number, h: number): [number, number, number] =>
      stairPoint(t, side, Math.min(1, t) * stair.rise + h);
    for (const t of [0, 0.2, 0.4, 0.6, 0.8, 1, 1.15]) {
      if (side < 0 || t !== 0.4) k.pipe('metal', at(t, 0.018), at(t, 1.01), 0.039);
    }
    for (const h of [0.53, 1.01]) {
      const spans: readonly (readonly [number, number])[] =
        side > 0
          ? [
              [0, 0.31],
              [0.56, 1],
            ]
          : [[0, 1]];
      for (const [start, stop] of spans) {
        k.pipe(h > 0.9 ? 'bronze' : 'metal', at(start, h), at(stop, h), h > 0.9 ? 0.045 : 0.025);
      }
      k.pipe(h > 0.9 ? 'bronze' : 'metal', at(1, h), at(1.15, h), h > 0.9 ? 0.045 : 0.025);
    }
    for (const t of [0.27, 0.66, 1.09]) {
      const a = at(t, -0.17);
      const b = stairPoint(t, side, -0.68);
      k.pipe('verdigris', b, a, 0.115, 0.094);
      k.pipe('bronze', b, [b[0], 0.11, b[2]], 0.17);
    }
  }
}

// The stair door occupies one ground-floor growing bay. Use the same opening
// angle on the deck, drip edge, inner drum and inspection corridor.
export function inStairDoor(angle: number): boolean {
  const a = ((angle % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
  return a > 1.456 && a < 1.905;
}

export const entryFlight = {
  x: -18.47,
  z: -33.01,
  endX: -17.37,
  endZ: -36.74,
  bottom: 1.89,
  top: 4.48,
  width: 1.43,
} as const;
const f = entryFlight;
const ex = f.endX - f.x;
const ez = f.endZ - f.z;
export const entryLength = Math.hypot(ex, ez);
export const entryUx = ex / entryLength;
export const entryUz = ez / entryLength;
export const entryPoint = (t: number, side: number, h: number): [number, number, number] => [
  f.x + t * ex - entryUz * side,
  h,
  f.z + t * ez + entryUx * side,
];
export const entryRise = (t: number): number =>
  f.bottom + Math.min(1, Math.max(0, t)) * (f.top - f.bottom);

export function entryFloor(x: number, z: number, margin = 0): number | undefined {
  const xx = x - f.x;
  const zz = z - f.z;
  const t = (xx * entryUx + zz * entryUz) / entryLength;
  const side = -xx * entryUz + zz * entryUx;
  if (t < -0.05 || t > 1.33 || Math.abs(side) > f.width / 2 + margin) return undefined;
  return entryRise(t);
}
