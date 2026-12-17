// Placement for shot 1: grass, fireweed, low flowers, shrubs and mossy boulders along the
// track. Everything stands on the hero ground mesh where that is the surface and on the
// cooked terrain grid beyond it.
import { DAM, gorgeZ, RIVER } from './dam-layout.ts';
import { fromCamera, rimSide, riverDistance, ROVER, SHOT1, rimZ, RIVER_POINTS, STAND_S, STATION, stationDistance, TRACK_LENGTH, TRENCH, trackNear, trackPoint } from './approach-layout.ts';
import { groundAt } from './approach-parts.ts';
import { GORGE } from './gorge.ts';
import { fbm2, hash2 } from './noise.ts';
import type { Scatter } from './scatter.ts';
import { TERRAIN } from './terrain-constants.ts';
import { SHOT2 } from './threshold-layout.ts';
import { TERRAIN_ORIGIN, terrainHeightAt } from './terrain-field.ts';

/** Height of the cooked terrain: the field sampled on its grid and interpolated, as drawn. */
export function terrainY(x: number, z: number): number {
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

export interface Spot {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly turf: number;
  readonly wet: number;
}
/** The visible ground at track station `s`, `side` metres right of the centre line. */
export function spotAt(s: number, side: number): Spot {
  if (Math.abs(side) < TRENCH.inner && s > STAND_S - TRENCH.lead + 1 && s < TRACK_LENGTH - 4) {
    const g = groundAt(s, side);
    return { x: g.x, y: g.y, z: g.z, turf: g.turf, wet: g.wet };
  }
  const [x, z] = trackPoint(s, side);
  return { x, y: terrainY(x, z), z, turf: 1, wet: 0 };
}

function matrix(x: number, y: number, z: number, yaw: number, sx: number, sy: number, tilt = 0): number[] {
  const c = Math.cos(yaw);
  const s = Math.sin(yaw);
  const ct = Math.cos(tilt);
  const st = Math.sin(tilt);
  return [c * sx, 0, -s * sx, 0, s * st * sy, ct * sy, c * st * sy, 0, s * ct * sx, -st * sx, c * ct * sx, 0, x, y, z, 1];
}
function pack(rows: number[][]): Scatter {
  const transforms = new Float32Array(rows.length * 16);
  rows.forEach((row, i) => transforms.set(row, i * 16));
  return { transforms, count: rows.length };
}

interface Zone {
  /** Range along the track from the camera's station, and across it. */
  readonly ds: readonly [number, number];
  readonly side: readonly [number, number];
  readonly cell: number;
}
function* candidates(zone: Zone, seed: number): Generator<{ ds: number; side: number; spot: Spot; r: (salt: number) => number }> {
  const ns = Math.ceil((zone.ds[1] - zone.ds[0]) / zone.cell);
  const nc = Math.ceil((zone.side[1] - zone.side[0]) / zone.cell);
  for (let j = 0; j < nc; j++)
    for (let i = 0; i < ns; i++) {
      const r = (salt: number) => hash2(i, j, seed + salt);
      const ds = zone.ds[0] + (i + r(1)) * zone.cell;
      const side = zone.side[0] + (j + r(2)) * zone.cell;
      const spot = spotAt(STAND_S + ds, side);
      if (stationDistance(spot.x, spot.z) < 0.25) continue;
      yield { ds, side, spot, r };
    }
}

/** A place the picture fixes, given in the camera's frame, as [ds, side] on the track. */
function onTrack(ahead: number, left: number): readonly [number, number] {
  const near = trackNear(...fromCamera(ahead, left));
  return [near.s - STAND_S, near.side];
}

/**
 * Mossy boulders placed by hand from the picture, in the camera's frame:
 * [ahead, left, scale, yaw, sink]. The group at the lower left, stones up the left verge,
 * and the rock that closes the lower right corner.
 */
const BOULDERS_VIEW: readonly (readonly [number, number, number, number, number])[] = [
  [7.2, 5.9, 1.45, 0.4, 0.3],
  [10.8, 6.6, 1.9, 2.3, 0.35],
  [14.0, 8.6, 1.3, 1.2, 0.3],
  [5.6, 4.4, 0.55, 4.1, 0.25],
  [9.8, 5.6, 0.7, 5.0, 0.25],
  [17.0, 9.8, 0.9, 5.9, 0.3],
  [12.3, 5.6, 0.4, 0.5, 0.2],
  [10.6, -5.9, 2.0, 5.2, 0.2],
  [12.4, -6.6, 0.85, 0.9, 0.3],
  [7.3, -3.8, 0.5, 3.3, 0.25],
  [12.8, -4.8, 0.45, 2.2, 0.2],
  [15.5, -2.2, 0.38, 2.9, 0.2],
  [21, 3.0, 0.5, 3.9, 0.25],
];
/** The same boulders on the track: [ds, side, scale, yaw, sink]. */
export const BOULDERS: readonly (readonly [number, number, number, number, number])[] = BOULDERS_VIEW.map(([a, l, scale, yaw, sink]) => [...onTrack(a, l), scale, yaw, sink] as const);

/** True on the slope shot 2 looks down across to the spillway: it stays as that shot composed it. */
function inShot2(x: number, z: number): boolean {
  const dx = x - SHOT2.position[0];
  const dz = z - SHOT2.position[2];
  const vx = SHOT2.target[0] - SHOT2.position[0];
  const vz = SHOT2.target[2] - SHOT2.position[2];
  const range = Math.hypot(dx, dz);
  return range < 85 && (dx * vx + dz * vz) / (range * Math.hypot(vx, vz)) > Math.cos((36 * Math.PI) / 180);
}

/**
 * True where a point shows in the picture of shot 2: inside its frustum and left of the
 * portal block, which fills the frame from a third of its width rightward.
 */
export function seenFromShot2(x: number, y: number, z: number): boolean {
  const p = screenOf(SHOT2, x, y, z);
  return p !== undefined && Math.abs(p[1]) < 1.05 && p[0] > -1.05 && p[0] < -0.3;
}

/** Normalised screen position ([-1, 1] across a 16:9 frame, +y up) of a point in a held shot, or undefined behind it. */
export function screenOf(shot: { readonly position: readonly number[]; readonly target: readonly number[]; readonly fov: number }, x: number, y: number, z: number): readonly [number, number] | undefined {
  const e = shot.position as readonly [number, number, number];
  const t = shot.target as readonly [number, number, number];
  const f = [t[0] - e[0], t[1] - e[1], t[2] - e[2]];
  const fl = Math.hypot(f[0], f[1], f[2]);
  const fx = f[0] / fl, fy = f[1] / fl, fz = f[2] / fl;
  // Right = forward x up, up = right x forward.
  const rl = Math.hypot(fz, fx);
  const rx = -fz / rl, rz = fx / rl;
  const ux = -fy * rz, uy = rz * fx - rx * fz, uz = fy * rx;
  const dx = x - e[0], dy = y - e[1], dz = z - e[2];
  const depth = dx * fx + dy * fy + dz * fz;
  if (depth <= 0.5) return undefined;
  const th = Math.tan(shot.fov / 2);
  return [(dx * rx + dz * rz) / depth / (th * 16 / 9), (dx * ux + dy * uy + dz * uz) / depth / th];
}

/**
 * True inside the sightline of shot 1 from the fence to the dam's near end (frame x 0.33 to
 * 0.5, y 0.42 to 0.75): rim outcrops there merged into one smooth mound over the abutment.
 */
function inDamSightline(x: number, y: number, z: number): boolean {
  const p = screenOf(SHOT1, x, y, z);
  return p !== undefined && p[0] > -0.36 && p[0] < 0.02 && p[1] < 0.18 && p[1] > -0.55;
}

/**
 * True if a tree from (x, y, z) up to `top` would stand over the dam in shot 1: its top above
 * frame y 740 within frame x 600 to 1700, where the concept has the wall, the spillway and
 * the far section clear down to the mist at their foot (round 35: young spruce on the opened
 * gorge floor rose across the chutes).
 */
function hidesDam(x: number, y: number, z: number, top: number): boolean {
  const p = screenOf(SHOT1, x, y + top, z);
  return p !== undefined && p[0] > -0.375 && p[0] < 0.77 && p[1] > -0.37;
}

/** Near the portal bench, which shot 2 stands on and sees down its corridor: kept clear. */
const nearPortal = (x: number, z: number) => x < 36 && z > -10;
/** True if any of several heights above a ground point shows in shot 2. */
const standsInShot2 = (x: number, y: number, z: number, height: number) =>
  nearPortal(x, z) || [0, 0.35, 0.7, 1].some((f) => seenFromShot2(x, y + f * height, z));

type CragRow = [number, number, number, number, number, number, number, number];

function pushCrag(out: CragRow[], x: number, z: number, scale: number, k: number, tall = 1, wall = 0): void {
  // The last field is 1 for the far gorge wall, drawn as bare dark cliff (scatterCliffs).
  out.push([x, terrainY(x, z) - 0.25 * scale, z, scale, scale * tall * (0.9 + 0.7 * hash2(k, 3, 61)), hash2(k, 4, 61) * 6.283, (hash2(k, 5, 61) - 0.5) * 0.5, wall]);
}

function addRimOutcrops(out: CragRow[], startK: number): number {
  let k = startK;
  // The wall under the rim, from past the eye to the dam's abutment: outcrops that stand
  // proud of the heightfield, largest a few metres down.
  for (let ds = 14; ds < 150; ds += 3.2, k++) {
    const s = STAND_S + ds;
    if (s > TRACK_LENGTH - 6) break;
    for (const [d, scale] of [[1.2 + 2.2 * hash2(k, 1, 61), 1.5 + 1.6 * hash2(k, 2, 61)], [5 + 6 * hash2(k, 6, 61), 2.6 + 2.8 * hash2(k, 7, 61)], [13 + 9 * hash2(k, 8, 61), 3 + 3 * hash2(k, 9, 61)]] as const) {
      const [x, z] = trackPoint(s + (hash2(k, 10, 61) - 0.5) * 3, rimSide(s) + d);
      if (!(x < DAM.x - 8 && z > rimZ(x) + 0.5)) continue;
      // Outcrops stay under the rim: one that rose above it stood on the shoulder as a
      // smooth tan mound across the path's sightline to the dam (round 30, frame x 700-840).
      const [rx, rz] = trackPoint(s, rimSide(s));
      const room = terrainY(rx, rz) - 0.4 - (terrainY(x, z) - 0.25 * scale);
      const tall = Math.min(1.3, room / (1.45 * scale * 1.6));
      if (tall > 0.45 && !inDamSightline(x, terrainY(x, z) + scale, z)) pushCrag(out, x, z, scale, k * 3 + Math.round(d), tall);
    }
  }
  return k;
}

function addFarWallButtresses(out: CragRow[], startK: number): number {
  let k = startK;
  // The far wall, below the bench of the service portal: buttresses and ledges from the
  // gorge floor to the rim. Shot 2 stands on this bank and sees none of its face.
  for (let x = -38; x < 68; x += 8)
    for (let dz = 12; dz < 70; dz += 8, k++) {
      const px = x + (hash2(k, 11, 61) - 0.5) * 7;
      const pz = gorgeZ(px) + dz + (hash2(k, 12, 61) - 0.5) * 7;
      const y = terrainY(px, pz);
      if (y > -17.5 || y < -37.5 || hash2(k, 13, 61) > 0.75 || inShot2(px, pz)) continue;
      pushCrag(out, px, pz, 3.2 + 4.2 * hash2(k, 14, 61), k, 1.25, 1);
    }
  return k;
}

function addFarWallSlabs(out: CragRow[], startK: number): number {
  let k = startK;
  for (let x = 12; x < 66; x += 5)
    for (let dz = 6; dz < 72; dz += 5, k++) {
      const px = x + (hash2(k, 21, 61) - 0.5) * 4.5;
      const pz = gorgeZ(px) + dz + (hash2(k, 22, 61) - 0.5) * 4.5;
      const y = terrainY(px, pz);
      if (y > 3 || y < -41 || hash2(k, 23, 61) > 0.8 || standsInShot2(px, y, pz, 12)) continue;
      // Tall slabs, tilted back into the slope: the faces read as a stepped granite wall.
      pushCrag(out, px, pz, 3.5 + 4.5 * hash2(k, 24, 61), k, 1.7, 1);
    }
  return k;
}

function addRiverBarCrags(out: CragRow[], startK: number): number {
  let k = startK;
  // Boulders on the bar along the river.
  for (let i = 1; i + 1 < RIVER_POINTS.length - 2; i++) {
    const a = RIVER_POINTS[i] as readonly [number, number, number];
    const b = RIVER_POINTS[i + 1] as readonly [number, number, number];
    const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
    // Denser on the first reaches below the toe, which shot 1 looks down on.
    for (let t = 0; t < length; t += i < 3 ? 2.2 : 3.5, k++) {
      const f = t / length;
      const side = hash2(k, 15, 61) > 0.5 ? 1 : -1;
      const off = (a[2] + (b[2] - a[2]) * f) * (0.55 + 1.6 * hash2(k, 16, 61) ** 2) * side;
      const x = a[0] + (b[0] - a[0]) * f - ((b[1] - a[1]) / length) * off;
      const z = a[1] + (b[1] - a[1]) * f + ((b[0] - a[0]) / length) * off;
      pushCrag(out, x, z, 0.7 + 2.4 * hash2(k, 17, 61) ** 2, k, 0.8);
    }
  }
  return k;
}

function buildCrags(): readonly CragRow[] {
  const out: CragRow[] = [];
  let k = addRimOutcrops(out, 0);
  k = addFarWallButtresses(out, k);
  k = addFarWallSlabs(out, k);
  addRiverBarCrags(out, k);
  return out;
}

/** Rock masses of the valley, each [x, y, z, width scale, height scale, yaw, tilt]. */
const CRAGS: readonly (readonly [number, number, number, number, number, number, number, number])[] = buildCrags();

/**
 * Dark wet boulders standing in the white water, each [x, y, z, width scale, height scale,
 * yaw, tilt]: below the toe across the flooded gorge floor, then down the river course
 * shot 1 looks along. Drawn with the wet stone meshes; the wakes (approach-parts.ts) foam
 * round them.
 */
export const RIVER_STONES: readonly (readonly [number, number, number, number, number, number, number])[] = (() => {
  const out: [number, number, number, number, number, number, number][] = [];
  const stone = (x: number, z: number, scale: number, k: number) => {
    const tall = scale * (0.7 + 0.5 * hash2(k, 3, 67));
    // Bedded with about half its height out of the water.
    out.push([x, Math.min(terrainY(x, z), RIVER.waterY - 0.3 * tall), z, scale, tall, hash2(k, 4, 67) * 6.283, (hash2(k, 5, 67) - 0.5) * 0.4]);
  };
  let k = 0;
  for (let i = 0; i < 60; i++, k++) {
    const px = 6 + 46 * hash2(k, 31, 67);
    // Toward the near bank: stones on the far side stood dry on the bar (round 31, frame 1840,820).
    const pz = gorgeZ(px) + (hash2(k, 32, 67) - 0.6) * 30;
    if (terrainY(px, pz) > RIVER.waterY + 0.2) continue;
    stone(px, pz, 0.8 + 2.2 * hash2(k, 33, 67) ** 1.6, k);
  }
  // Down the course: mostly in mid-channel, a few large ones near the banks.
  for (let i = 0; i + 1 < RIVER_POINTS.length - 3; i++) {
    const a = RIVER_POINTS[i] as readonly [number, number, number];
    const b = RIVER_POINTS[i + 1] as readonly [number, number, number];
    const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
    for (let t = 0; t < length; t += 2.2, k++) {
      if (hash2(k, 14, 67) > 0.7) continue;
      const f = t / length;
      const half = Math.min(10, a[2] + (b[2] - a[2]) * f);
      const off = (hash2(k, 16, 67) * 2 - 1) * half * 0.95;
      const x = a[0] + (b[0] - a[0]) * f - ((b[1] - a[1]) / length) * off;
      const z = a[1] + (b[1] - a[1]) * f + ((b[0] - a[0]) / length) * off;
      if (terrainY(x, z) > RIVER.waterY + 0.2) continue;
      stone(x, z, 0.5 + 1.9 * hash2(k, 17, 67) ** 2, k);
    }
  }
  return out;
})();

/** The far gorge wall: the crags of its face as bare dark cliff, one set per stone variant. */
export function scatterCliffs(variants: number): Scatter[] {
  const rows: number[][][] = Array.from({ length: variants }, () => []);
  CRAGS.forEach(([x, y, z, sx, sy, yaw, tilt, wall], k) => {
    // The face beside the dam is a mesh of its own now (gorge.ts); crags there poked through it.
    // Between x 10 and 30 a crag's flank (up to 7 m wide) showed past the portal's corner in
    // shot 2 as a dark vertical slab (frame x 520-600) though its centre was behind the wall.
    // Round 35: the face mesh moved downstream (x up to GORGE.x[3]); x 10 to 30 stays clear
    // for shot 2 (with the mesh gone there, admitted crags hung past its portal corner as a
    // grey curtain), and none stand on the opened floor in front of the dam's far section.
    if (wall === 1 && (x < 10 || x > 30) && !(x < GORGE.x[3] + 2 && x > GORGE.x[0]) && !standsInShot2(x, y, z, sy * 1.6) && !hidesDam(x, y, z, sy * 1.6)) rows[k % variants]?.push(matrix(x, y, z, yaw, sx, sy, tilt));
  });
  return rows.map(pack);
}

/** The river stones as instance sets, one per stone variant. */
export function scatterRiverStones(variants: number): Scatter[] {
  const rows: number[][][] = Array.from({ length: variants }, () => []);
  RIVER_STONES.forEach(([x, y, z, sx, sy, yaw, tilt], k) => rows[k % variants]?.push(matrix(x, y, z, yaw, sx, sy, tilt)));
  return rows.map(pack);
}

/** Downstream unit direction of the river nearest a plan position. */
export function riverFlow(x: number, z: number): readonly [number, number] {
  let best = 1e18;
  let dir: readonly [number, number] = [-1, 0];
  for (let i = 0; i + 1 < RIVER_POINTS.length; i++) {
    const a = RIVER_POINTS[i] as readonly [number, number, number];
    const b = RIVER_POINTS[i + 1] as readonly [number, number, number];
    const dx = b[0] - a[0];
    const dz = b[1] - a[1];
    const l2 = dx * dx + dz * dz;
    const t = Math.max(0, Math.min(1, ((x - a[0]) * dx + (z - a[1]) * dz) / l2));
    const d = (x - a[0] - dx * t) ** 2 + (z - a[1] - dz * t) ** 2;
    if (d < best) {
      best = d;
      dir = [dx / Math.sqrt(l2), dz / Math.sqrt(l2)];
    }
  }
  // Below the toe the water leaves the dam straight downstream before it turns.
  if (x > 30) return [-1, 0];
  return dir;
}

export function scatterBoulders(variants: number): Scatter[] {
  const rows: number[][][] = Array.from({ length: variants }, () => []);
  BOULDERS.forEach(([ds, side, scale, yaw, sink], k) => {
    const p = spotAt(STAND_S + ds, side);
    rows[k % variants]?.push(matrix(p.x, p.y - sink * scale + 0.3 * scale, p.z, yaw, scale, scale, (hash2(k, 1, 77) - 0.5) * 0.3));
  });
  // The valley: crags that break the wall below the rim and the far wall, and river boulders.
  CRAGS.forEach(([x, y, z, sx, sy, yaw, tilt, wall], k) => {
    if (wall === 0) rows[k % variants]?.push(matrix(x, y, z, yaw, sx, sy, tilt));
  });
  // Stones along the verges.
  for (const c of candidates({ ds: [-4, 60], side: [-5, 8], cell: 1.1 }, 8100)) {
    const a = Math.abs(c.side);
    if (a < 1.9 || c.r(3) > 0.3) continue;
    const scale = 0.07 + c.r(4) ** 3 * 0.3;
    rows[Math.floor(c.r(5) * variants) % variants]?.push(matrix(c.spot.x, c.spot.y + 0.1 * scale, c.spot.z, c.r(6) * 6.283, scale, scale, (c.r(7) - 0.5) * 0.6));
  }
  return rows.map(pack);
}
/**
 * Loose stones on the track itself: grey gravel and cobbles on the crown and in the ruts,
 * finer and thicker by the eye, sparser with distance. Drawn with the grey rock meshes.
 */
export function scatterTrackStones(variants: number): Scatter[] {
  const rows: number[][][] = Array.from({ length: variants }, () => []);
  const zones: readonly Zone[] = [
    { ds: [-3, 18], side: [-2.3, 2.3], cell: 0.16 },
    { ds: [18, 40], side: [-2.3, 2.3], cell: 0.26 },
    { ds: [40, 90], side: [-2.2, 2.2], cell: 0.45 },
  ];
  zones.forEach((zone, k) => {
    for (const c of candidates(zone, 8500 + k * 17)) {
      // Sparser in the ruts, where the wheels have swept the stones aside onto the crown.
      const rut = Math.exp(-(((Math.abs(c.side) - 0.74) / 0.25) ** 2));
      // Thinner further off: at 0.26 and 0.45 m cells the stones read as a carpet of
      // identical round pebbles (round 30); the gravel texture carries the fine grain there.
      if (c.spot.wet > 0.5 || c.r(3) > (0.5 - 0.12 * c.spot.turf) * (1 - 0.6 * rut) * (k === 0 ? 1 : 0.45)) continue;
      // Mostly small, a few cobbles; no growth with distance.
      const scale = (0.012 + c.r(4) ** 4 * 0.11) * (1 + 0.15 * k);
      // Bedded about a fifth of their height, at any yaw and a little tilt.
      rows[Math.floor(c.r(5) * variants) % variants]?.push(matrix(c.spot.x, c.spot.y - 0.08 * scale, c.spot.z, c.r(6) * 6.283, scale, scale * (0.8 + 0.5 * c.r(7)), (c.r(8) - 0.5) * 0.5));
    }
  });
  return rows.map(pack);
}
/** The rover's footprint in [ds, side], with `margin`: the grass is flattened round its wheels. */
const ROVER_AT = onTrack(...ROVER.at);
const nearRover = (ds: number, side: number, margin: number) => Math.abs(ds - ROVER_AT[0]) < 1.7 * ROVER.scale + margin && Math.abs(side - ROVER_AT[1]) < 1.2 * ROVER.scale + margin;
const nearBoulder = (ds: number, side: number, margin: number) => BOULDERS.some(([b, s, scale]) => Math.hypot(ds - b, side - s) < scale * 1.1 + margin);

/** Summer grass: thick on the verges and the bank, a broken strip down the crown of the track. */
export function scatterTufts(variants: number): Scatter[] {
  const rows: number[][][] = Array.from({ length: variants }, () => []);
  const zones: readonly Zone[] = [
    { ds: [-3, 22], side: [-6.2, 9], cell: 0.17 },
    { ds: [22, 44], side: [-7, 5.5], cell: 0.32 },
    { ds: [44, 95], side: [-7, 5], cell: 0.6 },
  ];
  zones.forEach((zone, k) => {
    for (const c of candidates(zone, 8200 + k * 131)) {
      if (c.spot.wet > 0.6 || nearBoulder(c.ds, c.side, -0.25) || nearRover(c.ds, c.side, 0.3) || c.spot.z > rimZ(c.spot.x) + 1.5) continue;
      const clump = Math.min(1, Math.max(0, (fbm2(c.spot.x * 0.9, c.spot.z * 0.9, 3, 4711) * 0.5 + 0.5 - 0.3) / 0.25));
      const verge = Math.abs(c.side) > 1.7 ? 0.5 + 0.5 * clump : clump * 0.75;
      if (c.r(3) > c.spot.turf * verge) continue;
      // Taller away from the wheels, and taller still on the uncut bank.
      const rank = Math.abs(c.side) > 2.1 ? 1.25 : Math.abs(c.side) > 1.6 ? 0.85 : 0.5;
      // Low on the shoulder beyond the fence ahead, so the river below reads over it.
      const shoulder = c.side > 2.0 && c.ds > 7 ? 0.4 : 1;
      const scale = (0.6 + c.r(4) ** 1.6 * 1.0) * rank * (k === 2 ? 1.5 : 1) * shoulder;
      rows[Math.floor(c.r(5) * variants) % variants]?.push(matrix(c.spot.x, c.spot.y - 0.03, c.spot.z, c.r(6) * 6.283, scale * (k === 0 ? 1 : 1.5), scale * (0.8 + c.r(7) * 0.5), (c.r(8) - 0.5) * 0.3));
    }
  });
  return rows.map(pack);
}

const LEFT_STAND = onTrack(5.6, 3.0);
const RIGHT_STAND = onTrack(11.5, -2.6);
/** Fireweed stands in drifts on the verges: thick by the camera on the left, along the fence on the right. */
export function scatterFireweed(variants: number): Scatter[] {
  const rows: number[][][] = Array.from({ length: variants }, () => []);
  for (const c of candidates({ ds: [0.5, 46], side: [-6, 8.5], cell: 0.34 }, 8300)) {
    const a = Math.abs(c.side);
    if (a < 1.95 || nearBoulder(c.ds, c.side, -0.1) || nearRover(c.ds, c.side, 0.5) || c.spot.z > rimZ(c.spot.x) + 1) continue;
    // Clumps, not a hedge: a few tight drifts where the noise peaks, bare verge between.
    const drift = Math.min(1, Math.max(0, (fbm2(c.ds * 0.45 + 3, c.side * 0.6, 3, 4721) * 0.5 + 0.5 - 0.565) / 0.1));
    // Two stands are in the picture: the lower-left corner and the verge right of the rover.
    const authored = Math.max(Math.exp(-(((c.ds - LEFT_STAND[0]) / 1.1) ** 2 + ((c.side - LEFT_STAND[1]) / 0.7) ** 2)), Math.exp(-(((c.ds - RIGHT_STAND[0]) / 2.2) ** 2 + ((c.side - RIGHT_STAND[1]) / 1.0) ** 2)));
    if (c.r(3) > Math.max(drift * 0.55, authored * 0.75)) continue;
    const height = 0.75 + c.r(4) * 0.6;
    rows[Math.floor(c.r(5) * variants) % variants]?.push(matrix(c.spot.x, c.spot.y - 0.02, c.spot.z, c.r(6) * 6.283, height, height, (c.r(7) - 0.5) * 0.16));
  }
  return rows.map(pack);
}

/** Low flowers scattered through the grass. */
export function scatterPosies(variants: number): Scatter[] {
  const rows: number[][][] = Array.from({ length: variants }, () => []);
  for (const c of candidates({ ds: [0, 30], side: [-5.5, 8.5], cell: 0.5 }, 8400)) {
    if (Math.abs(c.side) < 1.7 || c.r(3) > 0.3 || nearBoulder(c.ds, c.side, 0) || c.spot.z > rimZ(c.spot.x) + 1) continue;
    const scale = 0.9 + c.r(4) * 0.8;
    rows[Math.floor(c.r(5) * variants) % variants]?.push(matrix(c.spot.x, c.spot.y - 0.01, c.spot.z, c.r(6) * 6.283, scale, scale));
  }
  return rows.map(pack);
}

/**
 * Shrubs in the camera's frame: [ahead, left, scale, variant]. The red-leafed ones stand
 * above the boulder group; green ones follow the fence and screen the track where it
 * bends in front of the station.
 */
const SHRUBS_VIEW: readonly (readonly [number, number, number, number])[] = [
  [18.5, 11.2, 1.7, 1],
  [21.5, 13.0, 1.3, 1],
  [15.5, 10.6, 1.2, 0],
  [25.5, 14.2, 1.1, 0],
  [29, 15.5, 1.0, 1],
  [19.5, 2.6, 0.9, 0],
  [26, 4.6, 1.1, 0],
  [32.5, 6.0, 1.3, 0],
  [38, 6.6, 1.1, 0],
  // Bushes on the sheer lip right of the fence where the path looks to the dam's near end.
  [33.5, 6.4, 1.3, 0],
  [37, 6.2, 1.6, 0],
  [41, 6.0, 1.4, 0],
  [45, 6.2, 1.2, 0],
];
const SHRUBS: readonly (readonly [number, number, number, number])[] = SHRUBS_VIEW.map(([a, l, scale, variant]) => [...onTrack(a, l), scale, variant] as const);
export function scatterShrubs(variants: number): Scatter[] {
  const rows: number[][][] = Array.from({ length: variants }, () => []);
  SHRUBS.forEach(([ds, side, scale, variant], k) => {
    const p = spotAt(STAND_S + ds, side);
    rows[variant % variants]?.push(matrix(p.x, p.y - 0.05, p.z, hash2(k, 1, 91) * 6.283, scale, scale));
  });
  // Along the foot of the station's front and near end.
  for (let k = 0; k < 9; k++) {
    const a = -STATION.length / 2 + 0.6 + k * 1.5 + hash2(k, 2, 91) * 0.6;
    const x = STATION.centre[0] + STATION.along[0] * a - STATION.along[1] * (STATION.depth / 2 + 0.7);
    const z = STATION.centre[1] + STATION.along[1] * a + STATION.along[0] * (STATION.depth / 2 + 0.7);
    const scale = 0.7 + hash2(k, 3, 91) * 0.7;
    rows[(k * 7) % variants]?.push(matrix(x, terrainY(x, z) - 0.05, z, hash2(k, 4, 91) * 6.283, scale, scale));
  }
  return rows.map(pack);
}

/**
 * Conifers the picture places, in the camera's frame: [ahead, left, scale]: the tall ones
 * under the rim at the right edge, with the sun behind them. The dark wall of spruce behind
 * and above the station and the ones on ledges below the fence follow.
 */
const CONIFERS_VIEW: readonly (readonly [number, number, number])[] = [
  // The tall ones that stood 15 to 27 m off the right edge read as dark leaf blobs at that
  // range; the right edge now opens onto the lit far wall of the gorge and its pines.
];
/** Conifers on ledges just under the rim: [station along the track from the eye, metres beyond the rim, scale]. */
const LEDGE_CONIFERS: readonly (readonly [number, number, number])[] = [
  [16, 3.9, 0.7],
  [18.5, 3.6, 0.65],
  [21, 4.1, 0.7],
  [66, 7.0, 0.9],
  [88, 8.0, 1.0],
];
function pushCameraConifer(rows: number[][][], variants: number, ahead: number, left: number, scale: number, k: number): void {
  const [x, z] = fromCamera(ahead, left);
  rows[k % variants]?.push(matrix(x, terrainY(x, z) - 0.4 * scale, z, hash2(k, 5, 97) * 6.283, scale, scale * (0.92 + 0.2 * hash2(k, 6, 97)), (hash2(k, 7, 97) - 0.5) * 0.05));
}

function addFarWallConifers(rows: number[][][], variants: number, startN: number): number {
  let n = startN;
  // Spruce on the ledges of the far gorge wall, out of the sight of shot 2.
  for (let x = 14; x < 66; x += 5)
    for (let dz = 6; dz < 64; dz += 5, n++) {
      const px = x + (hash2(n, 1, 98) - 0.5) * 4;
      const pz = gorgeZ(px) + dz + (hash2(n, 2, 98) - 0.5) * 4;
      const y = terrainY(px, pz);
      if (y < -37 || y > -3 || hash2(n, 3, 98) > 0.55) continue;
      const slope = Math.hypot(terrainY(px + 1.5, pz) - terrainY(px - 1.5, pz), terrainY(px, pz + 1.5) - terrainY(px, pz - 1.5)) / 3;
      const scale = 0.75 + 0.55 * hash2(n, 4, 98);
      if (slope > 1.25 || standsInShot2(px, y, pz, 22) || hidesDam(px, y, pz, 22 * scale)) continue;
      rows[n % variants]?.push(matrix(px, y - 0.4 * scale, pz, hash2(n, 5, 98) * 6.283, scale, scale * (0.9 + 0.25 * hash2(n, 6, 98)), (hash2(n, 7, 98) - 0.5) * 0.12));
    }
  return n;
}

function addRiverBarConifers(rows: number[][][], variants: number, startN: number): number {
  let n = startN;
  // Young spruce on the bars beside the river below the toe, which shot 1 looks down on
  // (concept: dark spires along the white water at the lower right).
  for (let x = -10; x < 50; x += 4.5)
    for (let z = -125; z < -40; z += 4.5, n++) {
      const px = x + (hash2(n, 1, 96) - 0.5) * 4;
      const pz = z + (hash2(n, 2, 96) - 0.5) * 4;
      const y = terrainY(px, pz);
      if (y < RIVER.waterY + 0.6 || y > RIVER.waterY + 9 || riverDistance(px, pz) < 2.5 || hash2(n, 3, 96) > 0.45 || standsInShot2(px, y, pz, 10)) continue;
      const scale = 0.35 + 0.4 * hash2(n, 4, 96);
      if (hidesDam(px, y, pz, 22 * scale)) continue;
      rows[n % variants]?.push(matrix(px, y - 0.3 * scale, pz, hash2(n, 5, 96) * 6.283, scale, scale * (0.95 + 0.3 * hash2(n, 6, 96)), 0));
    }
  return n;
}

function addStationForestConifers(rows: number[][][], variants: number): void {
  // The forest behind the station: close ranks up the bank, taller toward the back.
  let k = 100;
  for (let a = 50; a < 96; a += 5.5)
    for (let l = 13; l < 52; l += 5.5, k++) {
      const ahead = a + (hash2(k, 1, 97) - 0.5) * 4.5;
      const left = l + (hash2(k, 2, 97) - 0.5) * 4.5;
      const [x, z] = fromCamera(ahead, left);
      // A sunlit clearing round the station (concept): the ranks start 12 m off its walls.
      if (stationDistance(x, z) < 12 || trackNear(x, z, 30).side > -5) continue;
      pushCameraConifer(rows, variants, ahead, left, 1.05 + 0.6 * hash2(k, 3, 97), k);
    }
}

export function scatterConifers(variants: number): Scatter[] {
  const rows: number[][][] = Array.from({ length: variants }, () => []);
  CONIFERS_VIEW.forEach(([a, l, scale], k) => pushCameraConifer(rows, variants, a, l, scale, k));
  LEDGE_CONIFERS.forEach(([ds, d, scale], k) => {
    const [x, z] = trackPoint(STAND_S + ds, rimSide(STAND_S + ds) + d);
    if (hidesDam(x, terrainY(x, z), z, 22 * scale)) return;
    rows[k % variants]?.push(matrix(x, terrainY(x, z) - 0.4 * scale, z, hash2(k, 5, 99) * 6.283, scale, scale, 0));
  });
  // The far bank beside the dam's far end is forest.ts `rightBank`.
  const n = addFarWallConifers(rows, variants, 300);
  addRiverBarConifers(rows, variants, n);
  addStationForestConifers(rows, variants);
  return rows.map(pack);
}

/**
 * The open-grown spruce at the left edge of shot 1, beside and before the station (concept:
 * full skirts to the ground, the nearest cut by the frame). Rows [x, y, z, yaw, metres tall].
 */
export function leftEdgeConifers(): (readonly [number, number, number, number, number])[] {
  const out: (readonly [number, number, number, number, number])[] = [];
  let k = 400;
  for (let a = 26; a < 50; a += 5.5)
    for (let l = 25; l < 46; l += 5.5, k++) {
      const ahead = a + (hash2(k, 1, 97) - 0.5) * 4;
      const left = l + (hash2(k, 2, 97) - 0.5) * 4;
      // Round 38: none between the eye and the station's near end: their open skirts laid single
      // dark sprigs over the station wall (the "floating leaf sprites", frame x 100 to 170).
      if (ahead > 28 && ahead < 40 && left / ahead < 0.9) continue;
      const [x, z] = fromCamera(ahead, left);
      // Irregular: a few tall old trees among younger ones.
      const tall = 13 + 15 * hash2(k, 3, 97) ** 1.5;
      out.push([x, terrainY(x, z) - 0.3, z, hash2(k, 5, 97) * 6.283, tall]);
    }
  return out;
}

/**
 * Round 43, dawn: dark wet boulders in the river below shot 2's walkway (concept: white water
 * churning among dark rocks; the reach was one plane). Placed by screen position in shot 2:
 * frame points over the river (x 0 to 560, y 560 to 1080) are cast onto the water and a
 * boulder is bedded wherever the terrain lies under the water there, larger toward the eye.
 */
export const SHOT2_RIVER_ROCKS: readonly (readonly [number, number, number, number, number, number, number])[] = (() => {
  const out: [number, number, number, number, number, number, number][] = [];
  const E = SHOT2.position;
  const f = [SHOT2.target[0] - E[0], SHOT2.target[1] - E[1], SHOT2.target[2] - E[2]];
  const fl = Math.hypot(f[0] as number, f[1] as number, f[2] as number);
  const F = f.map((v) => v / fl) as [number, number, number];
  const rl = Math.hypot(F[2], F[0]);
  // Screen right and up of the shot-2 camera.
  const R: [number, number, number] = [-F[2] / rl, 0, F[0] / rl];
  const U: [number, number, number] = [R[1] * F[2] - R[2] * F[1], R[2] * F[0] - R[0] * F[2], R[0] * F[1] - R[1] * F[0]];
  if (U[1] < 0) for (const i of [0, 1, 2] as const) U[i] = -U[i];
  const t = Math.tan(SHOT2.fov / 2);
  let k = 0;
  for (let py = 575; py < 1080; py += 26)
    for (let px = 10; px < 560; px += 30, k++) {
      const jx = px + (hash2(k, 1, 1301) - 0.5) * 26;
      const jy = py + (hash2(k, 2, 1301) - 0.5) * 20;
      // Clusters: rock gardens with open runs of white water between them.
      if (fbm2(jx / 140, jy / 90, 2, 1303) * 0.5 + 0.5 < 0.5 + 0.4 * hash2(k, 3, 1301)) continue;
      const x = (jx - 960) / 540 * t;
      const y = -(jy - 540) / 540 * t;
      const d = [F[0] + R[0] * x + U[0] * y, F[1] + R[1] * x + U[1] * y, F[2] + R[2] * x + U[2] * y] as const;
      const s = (RIVER.waterY - E[1]) / d[1];
      if (!(s > 0)) continue;
      const wx = E[0] + d[0] * s;
      const wz = E[2] + d[2] * s;
      if (terrainHeightAt(wx, wz) > RIVER.waterY - 0.3) continue;
      // About 40 to 150 px across at any depth: the scale grows with the distance (the first
      // pass, 25 to 70 px, read as small dark debris).
      const scale = s * (0.011 + 0.026 * hash2(k, 4, 1301) ** 2);
      // Standing well out of the water: bedded at the first pass they read as dark blots.
      const tall = scale * (0.85 + 0.45 * hash2(k, 5, 1301));
      out.push([wx, RIVER.waterY - 0.12 * tall, wz, scale, tall, hash2(k, 6, 1301) * 6.283, (hash2(k, 7, 1301) - 0.5) * 0.5]);
    }
  return out;
})();

/** Downstream direction of the reach under shot 2: from the outlet toward the walkway. */
export const shot2RiverFlow = (): readonly [number, number] => [-0.46, 0.89];

export function scatterShot2RiverRocks(variants: number): Scatter[] {
  const rows: number[][][] = Array.from({ length: variants }, () => []);
  SHOT2_RIVER_ROCKS.forEach(([x, y, z, sx, sy, yaw, tilt], k) => rows[k % variants]?.push(matrix(x, y, z, yaw, sx, sy, tilt)));
  return rows.map(pack);
}
