import { fbm2, hash2, mix, smoothstep } from './noise.ts';
import { approachKeepsClear, approachSightLine, toCamera } from './approach-layout.ts';
import { SHOT2 } from './threshold-layout.ts';
import { damSiteKeepsClear as damKeepsClear } from './dam-layout.ts';
import { LAKE, TERRAIN, terrainSurfaceAt } from './terrain-field.ts';

const damSiteKeepsClear = (x: number, z: number) => damKeepsClear(x, z) || approachKeepsClear(x, z);

// Build-time placement. Each rule reads the same terrain facts the ground was painted from,
// so props agree with the surface they stand on: trees on soil-bearing grass, boulders where
// rock breaks through, grass where grass dominates.

export interface Scatter {
  /** Column-major mat4 per instance; the owning entity keeps an identity Transform. */
  readonly transforms: Float32Array;
  readonly count: number;
}

function pack(rows: number[][]): Scatter {
  const transforms = new Float32Array(rows.length * 16);
  rows.forEach((row, i) => transforms.set(row, i * 16));
  return { transforms, count: rows.length };
}

function matrix(x: number, y: number, z: number, yaw: number, sx: number, sy: number, tilt = 0): number[] {
  const c = Math.cos(yaw);
  const s = Math.sin(yaw);
  const ct = Math.cos(tilt);
  const st = Math.sin(tilt);
  // R = Ry(yaw) * Rx(tilt), scaled per axis.
  return [c * sx, 0, -s * sx, 0, s * st * sy, ct * sy, c * st * sy, 0, s * ct * sx, -st * sx, c * ct * sx, 0, x, y, z, 1];
}

interface Rule {
  readonly cell: number;
  readonly radius: number;
  readonly centre?: readonly [number, number];
  readonly seed: number;
  readonly variants: number;
  /** Returns the instance matrix, or undefined to leave the cell empty. */
  place(x: number, z: number, random: (salt: number) => number): number[] | undefined;
}

/** One candidate per jittered grid cell: even coverage without visible rows, deterministic per cell. */
function scatter(rule: Rule): Scatter[] {
  const [cx, cz] = rule.centre ?? [0, 0];
  const rows: number[][][] = Array.from({ length: rule.variants }, () => []);
  const n = Math.ceil(rule.radius / rule.cell);
  for (let j = -n; j <= n; j++)
    for (let i = -n; i <= n; i++) {
      const random = (salt: number) => hash2(i, j, rule.seed + salt);
      const x = cx + (i + random(1)) * rule.cell;
      const z = cz + (j + random(2)) * rule.cell;
      if (Math.hypot(x - cx, z - cz) > rule.radius) continue;
      const row = rule.place(x, z, random);
      if (row !== undefined) rows[Math.floor(random(3) * rule.variants) % rule.variants]?.push(row);
    }
  return rows.map(pack);
}

/**
 * How far a position is into the far forest of shot 1: the slopes beyond the lake inside
 * its view, where the concept has closed dark spruce. 0 elsewhere.
 */
function farForest(x: number, z: number): number {
  const [ahead, left] = toCamera(x, z);
  if (ahead < 200) return 0;
  const inView = 1 - smoothstep(0.58, 0.66, Math.abs(Math.atan2(left, ahead)));
  return inView * smoothstep(300, 420, Math.hypot(ahead, left));
}
/** True inside the view of shot 2, whose far slopes stay as that shot was composed. */
function inShot2View(x: number, z: number): boolean {
  const dx = x - SHOT2.position[0];
  const dz = z - SHOT2.position[2];
  const vx = SHOT2.target[0] - SHOT2.position[0];
  const vz = SHOT2.target[2] - SHOT2.position[2];
  return (dx * vx + dz * vz) / (Math.hypot(dx, dz) * Math.hypot(vx, vz)) > Math.cos((40 * Math.PI) / 180);
}

export function scatterTrees(variants: number): Scatter[] {
  return scatter({
    cell: 7.5,
    radius: 700,
    seed: 9001,
    variants,
    place(x, z, random) {
      if (Math.hypot(x, z) < 24) return undefined;
      // Beyond the old radius only the far forest of shot 1 is planted, inside the terrain.
      const far = farForest(x, z);
      if (Math.hypot(x, z) > 440 && (far <= 0 || Math.max(Math.abs(x), Math.abs(z)) > 488 || inShot2View(x, z))) return undefined;
      if (damSiteKeepsClear(x, z) || approachSightLine(x, z)) return undefined;
      const s = terrainSurfaceAt(x, z);
      if (s.height < TERRAIN.waterLevel + 1.2 || s.slope > mix(0.62, 0.8, far) || s.snow > 0.25 || s.rock > mix(0.45, 0.7, far)) return undefined;
      // Stands and clearings from low-frequency noise; the tree line thins with altitude.
      // The far forest is closed, with only small gaps.
      const stand = fbm2(x / 130, z / 130, 3, 777) * 0.5 + 0.5;
      const altitude = Math.max(0, 1 - Math.max(0, s.height - 55) / 55);
      if (random(4) > mix(stand * 1.5 * altitude - 0.15, 0.72 + 0.4 * stand, far)) return undefined;
      const scale = (0.7 + random(5) * 0.7) * (0.75 + 0.25 * altitude);
      return matrix(x, s.height - 0.25, z, random(6) * 6.283, scale, scale * (0.9 + random(7) * 0.25), (random(8) - 0.5) * 0.06);
    },
  });
}

export function scatterRocks(variants: number): Scatter[] {
  return scatter({
    cell: 11,
    radius: 470,
    seed: 4242,
    variants,
    place(x, z, random) {
      if (Math.hypot(x, z) < 9) return undefined;
      if (damSiteKeepsClear(x, z)) return undefined;
      const s = terrainSurfaceAt(x, z);
      if (s.height < TERRAIN.waterLevel - 1.5) return undefined;
      const chance = 0.05 + s.rock * 0.7 + s.soil * 0.12;
      if (random(4) > chance) return undefined;
      // Many small stones, few large boulders.
      const scale = 0.35 + random(5) ** 3 * 3.4;
      return matrix(x, s.height - 0.12 * scale, z, random(6) * 6.283, scale, scale, (random(7) - 0.5) * 0.5);
    },
  });
}

export function scatterGrass(): Scatter {
  const [scattered] = scatter({
    cell: 0.62,
    radius: 78,
    centre: [0, -6],
    seed: 1337,
    variants: 1,
    place(x, z, random) {
      if (damSiteKeepsClear(x, z)) return undefined;
      const s = terrainSurfaceAt(x, z);
      if (s.grass < 0.55 || s.slope > 0.55) return undefined;
      const patch = fbm2(x / 9, z / 9, 2, 55) * 0.5 + 0.5;
      if (random(4) > 0.35 + patch * 0.6) return undefined;
      const scale = 0.8 + random(5) * 0.9;
      return matrix(x, s.height - 0.02, z, random(6) * 6.283, scale, scale * (0.8 + patch * 0.7));
    },
  });
  return scattered ?? pack([]);
}

export const LAKE_CENTRE = [LAKE.x, TERRAIN.waterLevel, LAKE.z] as const;
