// The highlands forest on the conifer set (conifer/): every tree of both shots. Placement
// keeps its owners (scatter.ts for the valley and the far forest, approach-scatter.ts for
// the trees the picture places); this module turns their instances into conifer variants,
// gives the far forest its gaps and ragged top, and binds each set to a level of detail.
import type { SceneEntity } from '@forgeax/engine/types';
import { CONIFER_PACKAGE } from '../conifer/conifer.pack.ts';
import { coniferEntities, coniferInstances, coniferMatrix, type ConiferScatter, mergeConifers, splitByDistance } from '../conifer/conifer-place.ts';
import { CONIFER_SPECS, CONIFER_VARIANTS } from '../conifer/conifer-species.ts';
import { ACTIVE_SHOT } from '../shared/active-shot.ts';
import { HELD_SHOT } from '../shared/shot.ts';
import { RIVER } from './dam-layout.ts';
import { SHOT2 } from './threshold-layout.ts';
import { fromCamera, SHOT1, stationDistance, toCamera, trackNear } from './approach-layout.ts';
import { terrainHeightAt, terrainSurfaceAt } from './terrain-field.ts';
import { leftEdgeConifers, scatterConifers, seenFromShot2 } from './approach-scatter.ts';
import { faceTop, GORGE, gorgeFootZ, relief } from './gorge.ts';
import { fbm2, hash2, smoothstep } from './noise.ts';
import { rangeGroundAt } from './range-field.ts';
import { TIME_OF_DAY } from '../shared/time-of-day.ts';
import type { Scatter } from './scatter.ts';
import { scatterTrees } from './scatter.ts';
import { TERRAIN } from './terrain-constants.ts';

/** Height in metres of the old cone tree at instance scale 1 (props.pack.ts, 10 to 16 m). */
const OLD_HEIGHT = 13;
/** Old placement sets per variant (props.pack.ts `TREE_VARIANTS`). */
const OLD_SETS = 2;

type Weights = readonly number[];
/** Variant weights (CONIFER_SPECS order: spruce open, forest, tall, young; fir spire, forest). */
const MATURE: Weights = [0.4, 1.4, 1.0, 0.5, 0.6, 0.9];
// Full crowns far out: the forest-grown variants' bare lower trunks read as a row of poles.
// Round 37: fewer fir spires (1.4), which from 400 m read as evenly spaced "lollipops".
const FAR: Weights = [1.6, 0.5, 0.2, 1.4, 0.7, 0.2];
/** Crown widening of the far forest: overlapping crowns close the canopy at 300 to 700 m. */
const FAR_WIDE = 0.32;
const YOUNG: Weights = [0.2, 0.2, 0, 1.6, 1.0, 0.2];

function pick(weights: Weights, r: number): number {
  const total = weights.reduce((a, b) => a + b, 0);
  let left = r * total;
  for (let v = 0; v < weights.length; v++) {
    left -= weights[v] as number;
    if (left < 0) return v;
  }
  return weights.length - 1;
}

/**
 * How a held shot binds levels. 'chain': the engine picks a level per instance on the
 * `screenSize` thresholds; 'split': sets split by distance from the held eye (50 / 400 m)
 * bound to LOD0, LOD1 and the impostor. Measured round 34 (1280x720 headed, shot 1): chain
 * 6.8 fps, split 8.9 fps, and the chain's settled image drifts between captures (3.6 mean
 * abs against 0.65); engine-designs/OPEN.md. Free play always uses the chain.
 * Round 36, after engine adcefedf5e (the scene-data pass drew every instance at LOD0) and
 * `lodHysteresis` 0 on the conifer chain: chain 10.2 / 9.8 fps (idle / moving, p50 97 ms)
 * against split 10.1 / 9.5 (p50 99 ms), same harness; the chain is kept.
 */
const LEVELS: 'chain' | 'split' = 'chain';

/** Plan distance from the eye of shot 1 beyond which the far forest begins. */
const FAR_FROM = 250;

/**
 * Re-seat old instances on conifer variants. Each keeps its position, yaw and its old
 * height (times an irregular factor); the far forest also thins into stands and clearings,
 * so its top edge is ragged and the lake shows between the stands.
 */
function convert(sets: readonly Scatter[], salt: number, near: Weights): ConiferScatter {
  const rows: number[][] = Array.from({ length: CONIFER_VARIANTS }, () => []);
  let count = 0;
  let n = 0;
  for (const set of sets)
    for (let i = 0; i < set.count; i++, n++) {
      const m = set.transforms.subarray(i * 16, i * 16 + 16);
      const x = m[12] as number;
      const y = m[13] as number;
      const z = m[14] as number;
      const sy = Math.hypot(m[4] as number, m[5] as number, m[6] as number);
      const yaw = Math.atan2(-(m[2] as number), m[0] as number);
      const r = (k: number) => hash2(n, k, salt);
      // The far forest of shot 1 is its own dense band (farBand).
      if (inBand(x, z)) continue;
      const [ahead, left] = toCamera(x, z);
      const distance = Math.hypot(ahead, left);
      const far = smoothstep(FAR_FROM - 40, FAR_FROM + 60, distance) * (ahead > 0 ? 1 : 0);
      // Stands and clearings: low-frequency noise, wider gaps the farther out.
      const stand = fbm2(x / 85, z / 85, 3, salt + 3) * 0.5 + 0.5;
      const keep = 1 - far * (1 - smoothstep(0.2, 0.42, stand));
      if (r(1) > keep) continue;
      // Low by the water: the shore trees thin and stay short so the lake reads to its edge.
      const shore = far * (1 - smoothstep(TERRAIN.waterLevel + 3, TERRAIN.waterLevel + 16, y));
      if (r(2) < shore * 0.55) continue;
      // Irregular heights: a broad stand factor and a per-tree spread, taller in mid-stand.
      const spread = far > 0.5 ? 0.5 + 0.9 * r(4) ** 1.3 : 0.7 + 0.6 * r(4);
      const tall = OLD_HEIGHT * sy * spread * (0.8 + 0.4 * stand) * (1 - 0.35 * shore);
      // Small trees are young ones, full to the ground: a forest-grown variant scaled to
      // 6 m is a bare pole with a tuft (round 34, the river bars).
      const v = pick(tall < 13 ? YOUNG : far > 0.5 ? FAR : near, r(3));
      const spec = CONIFER_SPECS[v] as (typeof CONIFER_SPECS)[number];
      const s = tall / spec.height;
      const wide = 1 + FAR_WIDE * far * (0.6 + 0.8 * r(8));
      (rows[v] as number[]).push(...coniferMatrix(x, y - 0.2 * s, z, yaw, s * wide, s * (0.92 + 0.16 * r(5)), 0.04 * r(6), r(7) * 6.283));
      count++;
    }
  return { transforms: rows.map((row) => Float32Array.from(row)), count };
}

/**
 * The far forest of shot 1: the slopes beyond the lake inside its view, where the concept
 * has closed dark spruce in stands with gaps, thinning into the mist toward the water.
 * Parts shot 2 sees keep the converted valley scatter.
 */
function inBand(x: number, z: number): boolean {
  if (Math.max(Math.abs(x), Math.abs(z)) > 486) return false;
  const [ahead, left] = toCamera(x, z);
  if (ahead < 300 || Math.abs(Math.atan2(left, ahead)) > 0.66) return false;
  return !seenFromShot2(x, terrainHeightAt(x, z) + 8, z);
}
function farBand(): ConiferScatter {
  return widen(coniferInstances({
    seed: 71,
    area: { kind: 'polygon', points: [fromCamera(300, 220), fromCamera(300, -230), fromCamera(760, -560), fromCamera(760, 520)] },
    // Round 37: 620 (was 380), fewer glades and a tree line over the far ridges: a closed
    // canopy with stands of varying height, not single spires over bare ground.
    density: 620,
    heightAt: terrainHeightAt,
    accept: (x, z) => {
      if (!inBand(x, z)) return 0;
      const s = terrainSurfaceAt(x, z);
      if (s.height < TERRAIN.waterLevel + 1.5 || s.slope > 0.85 || s.snow > 0.3) return 0;
      // Thinner on the low shore (it thins into the mist) and up toward the tree line.
      const shore = smoothstep(TERRAIN.waterLevel + 1.5, TERRAIN.waterLevel + 14, s.height);
      const line = 1 - smoothstep(150, 190, s.height);
      // Clearings: open glades a few stands wide.
      const glade = smoothstep(0.2, 0.34, fbm2(x / 60, z / 45, 3, 7301) * 0.5 + 0.5);
      return (0.35 + 0.65 * shore) * line * glade * (1 - 0.6 * s.rock);
    },
    weights: FAR,
    scale: [0.45, 1.05],
    clumping: 0.4,
    sink: 0.4,
  }), 7307);
}

/**
 * Round 42, morning: the far shore of the lake, on the far range's foot 1 to 1.5 km out
 * (range-field.ts `SHORE`): closed spruce stands over the water (concept: the forested far
 * shore with mist at its foot), where the range alone was a bare painted slope.
 */
function farShore(): ConiferScatter {
  if (TIME_OF_DAY !== 'morning') return { transforms: Array.from({ length: CONIFER_VARIANTS }, () => new Float32Array(0)), count: 0 };
  // The range's own frame (range.pack.ts params).
  const view = { eye: SHOT1.position, axis: Math.atan2(SHOT1.target[2] - SHOT1.position[2], SHOT1.target[0] - SHOT1.position[0]) };
  return widen(coniferInstances({
    seed: 79,
    area: { kind: 'polygon', points: [fromCamera(1030, 60), fromCamera(1480, 80), fromCamera(1480, -960), fromCamera(1030, -660)] },
    density: 170,
    heightAt: (x, z) => rangeGroundAt(view, x, z),
    accept: (x, z) => {
      const y = rangeGroundAt(view, x, z);
      // A fringe along the water only: higher up the painted range carries the forest, and
      // a full stand stood as a sunlit wall over the lake (round 42 a2).
      // Round 43: up to wl+50, thinning, now that the shore lies in shade (scene.pack.ts `farShoreShade`).
      if (y < TERRAIN.waterLevel + 1.2 || y > TERRAIN.waterLevel + 50) return 0;
      const glade = smoothstep(0.25, 0.4, fbm2(x / 70, z / 50, 3, 7901) * 0.5 + 0.5);
      return (1 - 0.8 * smoothstep(TERRAIN.waterLevel + 12, TERRAIN.waterLevel + 50, y)) * glade;
    },
    weights: FAR,
    scale: [0.35, 0.75],
    clumping: 0.5,
    sink: 0.6,
  }), 7907);
}

/** Widen each crown by an irregular factor (instance X and Z columns), keeping its height. */
function widen(set: ConiferScatter, salt: number): ConiferScatter {
  let n = 0;
  for (const t of set.transforms)
    for (let i = 0; i < t.length; i += 16, n++) {
      const k = 1 + FAR_WIDE * (0.5 + hash2(n, 1, salt));
      for (const c of [0, 1, 2, 8, 9, 10]) t[i + c] = (t[i + c] as number) * k;
    }
  return set;
}

/**
 * The tall stand on the bank right of the dam (concept: old spruce to the top of the frame
 * at its right edge, the low sun behind them throwing rays). Shot 2's portal block hides it.
 */
function rightBank(): ConiferScatter {
  return coniferInstances({
    seed: 83,
    // Also the flat bank top behind the gorge rim (round 33: "a flat grass plane").
    area: { kind: 'rect', min: [-50, -45], max: [118, 80] },
    density: 300,
    heightAt: terrainHeightAt,
    accept: (x, z) => {
      // Behind the rim of the gorge wall, never on its face.
      if (x > GORGE.x[0] && x < GORGE.x[3] && z < gorgeFootZ(x) + (faceTop(x) - GORGE.footY) * GORGE.batter + 2.5) return 0;
      const y = terrainHeightAt(x, z);
      if (y < TERRAIN.waterLevel + 1.2) return 0;
      if ([0, 12, 25, 42].some((h) => seenFromShot2(x, y + h, z))) return 0;
      // Glades: the stand opens here and there so it does not read as a hedge.
      return smoothstep(0.3, 0.45, fbm2(x / 30, z / 30, 2, 8301) * 0.5 + 0.5);
    },
    weights: [0.6, 1.2, 1.6, 0.3, 0.4, 0.9],
    scale: [0.8, 1.55],
    clumping: 0.45,
  });
}

/**
 * The old spruce the low sun stands behind at the right edge of shot 1 (concept: rays
 * through their crowns). [variant, ahead, left, yaw, metres tall] in shot 1's camera frame
 * (the sun turns with the view, time-of-day.ts); screen x 1800 to 1880.
 */
const SUN_TREES: readonly (readonly [number, number, number, number, number])[] = [
  [2, 238.9, -131.3, 0.7, 50],
  [1, 237.8, -125.6, 2.1, 46],
  [2, 240.7, -139.2, 4.0, 52],
  [0, 245.4, -129.5, 1.3, 40],
  [1, 243.3, -144.9, 5.1, 47],
];
function sunTrees(): ConiferScatter {
  const rows: number[][] = Array.from({ length: CONIFER_VARIANTS }, () => []);
  let count = 0;
  for (const [v, ahead, left, yaw, tall] of SUN_TREES) {
    const [x, z] = fromCamera(ahead, left);
    const y = terrainHeightAt(x, z);
    if (y < TERRAIN.waterLevel + 1) continue;
    if ([0, 20, 40, tall].some((h) => seenFromShot2(x, y + h, z))) continue;
    const spec = CONIFER_SPECS[v] as (typeof CONIFER_SPECS)[number];
    (rows[v] as number[]).push(...coniferMatrix(x, y - 0.5, z, yaw, tall / spec.height));
    count++;
  }
  return { transforms: rows.map((r) => Float32Array.from(r)), count };
}

/**
 * The dense stand behind and above the station (concept: a dark mass of spruce over the
 * building): fills between the converted ranks, which alone read see-through with the new
 * open crowns. A sunlit clearing stays round the station.
 */
function stationStand(): ConiferScatter {
  return coniferInstances({
    seed: 97,
    area: { kind: 'polygon', points: [fromCamera(48, 12), fromCamera(48, 58), fromCamera(105, 62), fromCamera(105, 12)] },
    density: 300,
    heightAt: terrainHeightAt,
    accept: (x, z) => (stationDistance(x, z) < 12 || trackNear(x, z, 30).side > -5 ? 0 : 1),
    weights: [1.4, 1.0, 0.6, 0.5, 0.6, 0.3],
    scale: [0.75, 1.2],
    clumping: 0.3,
  });
}

/** Hand-placed rows [x, y, z, yaw, metres tall] on one variant. */
function singles(trees: readonly (readonly [number, number, number, number, number])[], variant: number): ConiferScatter {
  const rows: number[][] = Array.from({ length: CONIFER_VARIANTS }, () => []);
  const spec = CONIFER_SPECS[variant] as (typeof CONIFER_SPECS)[number];
  for (const [x, y, z, yaw, tall] of trees) (rows[variant] as number[]).push(...coniferMatrix(x, y, z, yaw, tall / spec.height));
  return { transforms: rows.map((r) => Float32Array.from(r)), count: trees.length };
}

/**
 * Young spruce and fir rooted in the ledges and joints of the gorge's far wall (concept:
 * trees growing out of the right cliff), leaning out of the face and turning up. Kept out of
 * shot 2, which sees parts of this bank.
 */
function cliffConifers(): ConiferScatter {
  const rows: number[][] = Array.from({ length: CONIFER_VARIANTS }, () => []);
  let count = 0;
  let n = 0;
  for (let x = GORGE.x[1]; x < GORGE.x[2]; x += 2.3)
    for (let y = GORGE.footY + 5; y < faceTop(x) - 0.5; y += 2.1, n++) {
      const r = (k: number) => hash2(n, k, 611);
      const px = x + (r(1) - 0.5) * 1.8;
      const py = y + (r(2) - 0.5) * 1.2;
      // On ledges and in joints only: where the rock stands out less than just above it.
      const step = relief(px, py + 0.9) - relief(px, py);
      if (r(3) > 0.08 + 0.5 * smoothstep(0.2, 1.2, step)) continue;
      if (r(4) > 0.55) continue;
      const pz = gorgeFootZ(px) + (py - GORGE.footY) * GORGE.batter - relief(px, py) + 0.5;
      const tall = 3.5 + 7 * r(5) ** 1.4;
      if (seenFromShot2(px, py, pz) || seenFromShot2(px, py + tall, pz)) continue;
      const v = r(6) < 0.6 ? 3 : 4;
      const spec = CONIFER_SPECS[v] as (typeof CONIFER_SPECS)[number];
      const sc = tall / spec.height;
      (rows[v] as number[]).push(...coniferMatrix(px, py - 0.3 * sc, pz, r(7) * 6.283, sc, sc, 0.12 + 0.2 * r(8), Math.PI + (r(9) - 0.5) * 0.8));
      count++;
    }
  return { transforms: rows.map((row) => Float32Array.from(row)), count };
}

/**
 * Shot 2's left edge (round 36): tall spruce on the lower-Z bank beyond the wing's
 * abutment, framing the vista (concept: a tall dark spruce at the left edge over the gorge
 * cliff). [screen x, metres out, metres tall] from shot 2's eye; its dawn cook only.
 * Round 39: on the valley floor 65 to 140 m out, left of the river, since the site moved
 * (threshold-layout.ts `SITE_SHIFT`): tall dark spires from the frame's top down into the
 * gorge, as in the concept, where they had been small trees beside the dam.
 */
const SHOT2_EDGE: readonly (readonly [number, number, number])[] = [
  [30, 72, 30],
  [96, 86, 26],
  [-14, 66, 34],
  [58, 112, 22],
  [10, 138, 25],
  [128, 126, 17],
];
function shot2Edge(): ConiferScatter {
  const rows: number[][] = Array.from({ length: CONIFER_VARIANTS }, () => []);
  const E = SHOT2.position;
  const f = 540 / Math.tan(SHOT2.fov / 2);
  const yaw0 = Math.atan2(-(SHOT2.target[2] - E[2]), SHOT2.target[0] - E[0]);
  let count = 0;
  SHOT2_EDGE.forEach(([sx, d, tall], i) => {
    const yaw = yaw0 + Math.atan((960 - sx) / f);
    const x = E[0] + Math.cos(yaw) * d;
    const z = E[2] - Math.sin(yaw) * d;
    const y = terrainHeightAt(x, z);
    if (y < RIVER.waterY + 0.6) return;
    const v = i % 3 === 2 ? 1 : 0;
    const spec = CONIFER_SPECS[v] as (typeof CONIFER_SPECS)[number];
    (rows[v] as number[]).push(...coniferMatrix(x, y - 0.5, z, hash2(i, 1, 641) * 6.283, tall / spec.height));
    count++;
  });
  return { transforms: rows.map((r) => Float32Array.from(r)), count };
}

/** Every conifer of the scene as entities: cards for the nearest, proxies for the rest. */
export function forestEntities(): [string, SceneEntity][] {
  const valley = convert(scatterTrees(OLD_SETS), 501, MATURE);
  const approach = convert(scatterConifers(OLD_SETS), 503, MATURE);
  // The left-edge spruce of shot 1: open-grown, skirts to the ground (conifer-lab: ~1.25).
  const edge = leftEdgeConifers();
  const hero = singles(edge.slice(0, 6), 0);
  const rest = singles(edge.slice(6), 0);
  const cliff = cliffConifers();
  const band = farBand();
  const bank = rightBank();
  const sun = sunTrees();
  const station = stationStand();
  const shore = farShore();
  const edge2 = ACTIVE_SHOT === 'threshold' ? [shot2Edge()] : [];
  const all = mergeConifers(valley, approach, rest, cliff, band, bank, sun, station, shore, ...edge2);
  console.log(`[forest] hero ${hero.count}, valley ${valley.count}, approach ${approach.count}, edge ${rest.count}, cliff ${cliff.count}, band ${band.count}, bank ${bank.count}, sun ${sun.count}, station ${station.count}, far shore ${shore.count}`);
  const out: [string, SceneEntity][] = [...coniferEntities(hero, { key: 'forest/hero', packageId: CONIFER_PACKAGE, shadow: 'cards', level: 0 })];
  if (LEVELS === 'chain' || HELD_SHOT === undefined) return [...out, ...coniferEntities(all, { key: 'forest/all', packageId: CONIFER_PACKAGE, shadow: 'proxy', level: 'chain' })];
  const [near, mid, far] = splitByDistance(all, HELD_SHOT.position, 50, 400);
  return [
    ...out,
    ...coniferEntities(near, { key: 'forest/lod0', packageId: CONIFER_PACKAGE, shadow: 'proxy', level: 0 }),
    ...coniferEntities(mid, { key: 'forest/lod1', packageId: CONIFER_PACKAGE, shadow: 'proxy', level: 1 }),
    ...coniferEntities(far, { key: 'forest/lod2', packageId: CONIFER_PACKAGE, shadow: 'proxy', level: 2 }),
  ];
}
