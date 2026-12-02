// Ground cover around the portal of shot 2: frost-bitten grass along the rail and the foot
// of the wall, dead stalks and fallen leaves. Placement is by rule from the same layout
// the slab and the terrain are cut from, so nothing floats or sinks.
import { fbm2, hash2 } from './noise.ts';
import type { Scatter } from './scatter.ts';
import { TERRAIN } from './terrain-constants.ts';
import { TERRAIN_ORIGIN, terrainHeightAt } from './terrain-field.ts';
import { RAIL, railAt, SITE_SHIFT, THRESHOLD } from './threshold-layout.ts';

const T = THRESHOLD;

/** Height of the cooked terrain under a site-frame point, in the site frame (placement is in the site frame). */
const groundY = (x: number, z: number) => worldGroundY(x + SITE_SHIFT[0], z + SITE_SHIFT[2]) - SITE_SHIFT[1];

/** Height of the cooked terrain: the field sampled on its grid and interpolated, as drawn. */
function worldGroundY(x: number, z: number): number {
  const gx = (x - TERRAIN_ORIGIN) / TERRAIN.spacing;
  const gz = (z - TERRAIN_ORIGIN) / TERRAIN.spacing;
  const ix = Math.floor(gx);
  const iz = Math.floor(gz);
  const fx = gx - ix;
  const fz = gz - iz;
  const at = (i: number, j: number) => terrainHeightAt(TERRAIN_ORIGIN + i * TERRAIN.spacing, TERRAIN_ORIGIN + j * TERRAIN.spacing);
  const a = at(ix, iz) + (at(ix + 1, iz) - at(ix, iz)) * fx;
  const b = at(ix, iz + 1) + (at(ix + 1, iz + 1) - at(ix, iz + 1)) * fx;
  return a + (b - a) * fz;
}

function matrix(x: number, y: number, z: number, yaw: number, sx: number, sy: number, tilt = 0): number[] {
  const c = Math.cos(yaw);
  const s = Math.sin(yaw);
  const ct = Math.cos(tilt);
  const st = Math.sin(tilt);
  return [c * sx, 0, -s * sx, 0, s * st * sy, ct * sy, c * st * sy, 0, s * ct * sx, -st * sx, c * ct * sx, 0, x + SITE_SHIFT[0], y + SITE_SHIFT[1], z + SITE_SHIFT[2], 1];
}
function pack(rows: number[][]): Scatter {
  const transforms = new Float32Array(rows.length * 16);
  rows.forEach((row, i) => transforms.set(row, i * 16));
  return { transforms, count: rows.length };
}

/** True on the slab, given the signed distance `side` from the rail line. */
const onSlab = (side: number) => side > -RAIL.margin && side < RAIL.width;

interface Zone {
  /** Range along the rail and across it (positive toward the bank). */
  readonly t: readonly [number, number];
  readonly side: readonly [number, number];
  readonly cell: number;
  /** Chance that a cell holds a tuft, given the candidate. */
  chance(t: number, side: number, wall: number): number;
}

/** Candidates of a zone as world positions with their distance to the wall. */
function* candidates(zone: Zone, seed: number): Generator<{ x: number; z: number; t: number; side: number; wall: number; r: (salt: number) => number }> {
  const nt = Math.ceil((zone.t[1] - zone.t[0]) / zone.cell);
  const ns = Math.ceil((zone.side[1] - zone.side[0]) / zone.cell);
  for (let j = 0; j < ns; j++)
    for (let i = 0; i < nt; i++) {
      const r = (salt: number) => hash2(i, j, seed + salt);
      const t = zone.t[0] + (i + r(1)) * zone.cell;
      const side = zone.side[0] + (j + r(2)) * zone.cell;
      const [x, z] = railAt(t, side);
      const wall = T.wallX - x;
      // Nothing inside the wall, and nothing past its corner in mid-air.
      if (wall < 0.04) continue;
      yield { x, z, t, side, wall, r };
    }
}

const ZONES: readonly Zone[] = [
  // The verge under the rail: thick outside the slab, thinning onto it.
  // Thin near the camera, so the river shows through the rail; thick toward the wall.
  { t: [-4, 9.4], side: [-1.25, 0.4], cell: 0.11, chance: (t, side) => (side < -RAIL.margin ? 0.72 : 0.7 - side * 1.1) * Math.min(1, Math.max(0.22, (t - 1.5) / 3.5)) },
  // The foot of the wall, left of the door: grass has taken the corner.
  { t: [5.6, 9.2], side: [0.3, 3.1], cell: 0.12, chance: (_t, _side, wall) => (wall < 1.1 ? 0.75 - wall * 0.65 : 0) },
  // The bank on the right of the slab and the wall foot beyond the door.
  { t: [-2, 8], side: [RAIL.width - 0.05, RAIL.width + 2.4], cell: 0.13, chance: (_t, side) => 0.35 + (side - RAIL.width) * 0.35 },
];

export function scatterTufts(variants: number): Scatter[] {
  const rows: number[][][] = Array.from({ length: variants }, () => []);
  ZONES.forEach((zone, k) => {
    for (const c of candidates(zone, 5000 + k * 97)) {
      // Keep the way out of the door clear.
      const doorway = Math.abs(c.z - T.doorZ - 0.2) < T.door.width / 2 + 0.75 && c.wall < 2.6;
      // Clumps with bare ground between them.
      const clump = Math.min(1, Math.max(0, (fbm2(c.x * 1.3, c.z * 1.3, 3, 4711) * 0.5 + 0.5 - 0.36) / 0.22));
      // Sparser than the round 30 even clumps: three in four of the old chance.
      if (doorway || c.r(3) > zone.chance(c.t, c.side, c.wall) * clump * 0.75) continue;
      const y = onSlab(c.side) ? T.floorY - 0.01 : groundY(c.x, c.z) - 0.04;
      // Round 40: wider spread of size and lean, so the verge reads tangled, not as even spikes.
      const scale = 0.55 + c.r(4) ** 1.6 * 1.4;
      rows[Math.floor(c.r(5) * variants) % variants]?.push(matrix(c.x, y, c.z, c.r(6) * 6.283, scale, scale * (0.65 + c.r(7) * 0.75), (c.r(8) - 0.5) * 0.75));
    }
  });
  return rows.map(pack);
}

export function scatterStalks(): Scatter {
  const rows: number[][] = [];
  for (const c of candidates({ t: [-3, 9], side: [-1.4, RAIL.width + 2], cell: 0.55, chance: () => 0 }, 6100)) {
    if (onSlab(c.side) && c.side > 0.3 && c.wall > 0.5) continue;
    // Round 39: more seed heads standing over the frosted tufts (concept), half the cells (was 0.3).
    if (c.r(3) > 0.5) continue;
    const y = onSlab(c.side) ? T.floorY - 0.01 : groundY(c.x, c.z) - 0.03;
    const height = 0.4 + c.r(4) * 0.5;
    rows.push(matrix(c.x, y, c.z, c.r(5) * 6.283, height, height, (c.r(6) - 0.5) * 0.2));
  }
  return pack(rows);
}

export function scatterLeaves(): Scatter {
  const rows: number[][] = [];
  for (const c of candidates({ t: [-3, 9.2], side: [-0.5, RAIL.width + 0.6], cell: 0.4, chance: () => 0 }, 6200)) {
    // In drifts, not evenly: the wind leaves them in a few places.
    const heap = Math.min(1, Math.max(0, (fbm2(c.x * 0.9 + 4, c.z * 0.9, 3, 4801) * 0.5 + 0.5 - 0.4) / 0.2));
    // Leaves gather against the verge and the wall, and lie thinly elsewhere.
    // Clustered at the edges (concept): along the verge and the wall foot, hardly any on the open slab.
    // Round 32: a scatter across the open slab too (concept: wet maple leaves lie out on it).
    const drift = Math.max(1 - Math.abs(c.side - 0.3) / 0.8, 1 - c.wall / 0.9, 0.16) ** 1.5;
    // Round 42: more of them (0.6 before), out on the slab too.
    if (c.r(3) > Math.max(drift, 0.3) * (0.3 + heap * 0.9) * 0.95) continue;
    // Flat on the ground: wet leaves cling to the slab.
    const y = (onSlab(c.side) ? T.floorY : groundY(c.x, c.z)) + 0.0015 + c.r(4) * 0.003;
    // Round 40: each instance is a drift of four leaves (threshold-parts.ts `leafCard`).
    // Round 43: a wider spread of sizes, and the curl kept (y was 0.6 of the size, flattening it).
    const size = 0.1 + c.r(5) ** 1.5 * 0.2;
    rows.push(matrix(c.x, y, c.z, c.r(6) * 6.283, size, size * 0.9, (c.r(7) - 0.5) * 0.16));
  }
  return pack(rows);
}
