import { approachBackdrop, approachBank, approachGravel, approachSkyline, approachValley, leftSlopes, RESERVOIR, reservoirDistance, riverDistance, toCamera } from './approach-layout.ts';
import { DAM, DAWN_HIGH_EXTENSION, damBend, gorgeFloorY, gorgeZ, MORNING_CHANNEL, RIVER } from './dam-layout.ts';
import { gorgeBank, shot2Cap } from './gorge.ts';
import { clamp01, fbm2, mix, ridged2, smoothstep } from './noise.ts';
import { TERRAIN } from './terrain-constants.ts';
import { TIME_OF_DAY } from '../shared/time-of-day.ts';
import { dawnRiverDistance, SITE_SHIFT, shot2Plan, THRESHOLD, thresholdGround } from './threshold-layout.ts';

// One authority for the landscape: the Pack cooks it into the Terrain asset, scatter
// places props on it and gameplay queries it. All positions are world metres.
export { TERRAIN } from './terrain-constants.ts';
export const TERRAIN_SIZE = (TERRAIN.columns - 1) * TERRAIN.spacing;
export const TERRAIN_ORIGIN = -TERRAIN_SIZE / 2;
export const LAKE = Object.freeze({ x: 150, z: -70, radius: 95 });
/**
 * The reservoir's long reach: from the basin behind the dam away up the valley, along the
 * view of shot 1, so the water behind the crest is a band and not a strip.
 */
export const LAKE_ARM = Object.freeze({ x: 310, z: 80, radius: 105 });
/** Distance from the lake's middle as a fraction of its radius there: below 1 is water. */
function lakeReach(x: number, z: number): number {
  const ax = LAKE_ARM.x - LAKE.x;
  const az = LAKE_ARM.z - LAKE.z;
  const t = clamp01(((x - LAKE.x) * ax + (z - LAKE.z) * az) / (ax * ax + az * az));
  const basin = Math.hypot(x - LAKE.x - ax * t, z - LAKE.z - az * t) / mix(LAKE.radius, LAKE_ARM.radius, t);
  // The wide reach shot 1 frames (approach-layout.ts `RESERVOIR`): its shore sits where the
  // basin's does, about 0.6 of a radius out.
  return Math.min(basin, Math.max(0, 0.6 + reservoirDistance(x, z) / RESERVOIR.shelf));
}

export function terrainHeightAt(x: number, z: number): number {
  const s = TERRAIN.seed;
  const r = Math.hypot(x, z);
  // Mountains ring a gentle central basin so the play space stays walkable and the horizon is never empty.
  const ring = smoothstep(110, 430, r);
  const warpX = x + 38 * fbm2(x / 210, z / 210, 3, s + 11);
  const warpZ = z + 38 * fbm2(x / 210, z / 210, 3, s + 23);
  const dawnRange = TIME_OF_DAY === 'dawn' ? shot2Range(x, z) : 1;
  const mountains =
    ridged2(warpX / 330, warpZ / 330, 6, s + 1) ** 1.35 * 190 * ring * approachSkyline(x, z) * dawnRange +
    approachBackdrop(x, z, ridged2(warpX / 150, warpZ / 150, 6, s + 5));
  const hills = fbm2(x / 120, z / 120, 5, s + 2) * 16 * (0.35 + 0.65 * ring) * dawnRange;
  const knolls = fbm2(x / 38, z / 38, 4, s + 3) * 3.2;
  const micro = fbm2(x / 9, z / 9, 3, s + 4) * 0.35;
  let h = mountains + hills + knolls + micro + 4;
  // Round 42: stepped forested slopes left of the lake in shot 1 (approach-layout.ts).
  h = leftSlopes(x, z, h);
  // Round 37: one ridged summit at the terrain's lower-Z edge rose 20 m over its shoulders
  // in 8 m: shot 2 showed it as a needle on its skyline (frame x 465 to 495, y 30 to 80).
  // Flatten it into the ridge it stands on.
  h -= 16 * Math.exp(-((x - 338) ** 2 + (z + 493) ** 2) / (2 * 7 ** 2));
  // Lake basin with a soft shore shelf.
  const lake = lakeReach(x, z);
  const basin = 1 - smoothstep(0.25, 1.15, lake);
  h = mix(h, TERRAIN.waterLevel - 7 + lake * 5, basin);
  // Level the spawn clearing.
  const clearing = 1 - smoothstep(10, 34, r);
  h = mix(h, 4.2 + micro, clearing);
  return carveDamSite(x, z, h, micro);
}

/**
 * Round 39, dawn cook: how much of the ring mountains stands beyond the dam in shot 2. From
 * the new eye they rose to the frame's top over the whole vista; the concept's peaks stand
 * low (frame y 140 to 230) over valley fog under a wide twilight sky.
 */
function shot2Range(x: number, z: number): number {
  const { depth, px } = shot2Plan(x, z);
  return 1 - 0.58 * smoothstep(320, 420, depth) * smoothstep(-900, -350, px) * (1 - smoothstep(1100, 1600, px));
}

/** The reservoir against the dam, the gorge below it and the two shot sites on its banks. */
function carveDamSite(x: number, z: number, natural: number, micro: number): number {
  let h = natural;
  const s = TERRAIN.seed;
  if (x >= DAM.x - 2) {
    // Deep water right up to the upstream face, fading into the lake basin.
    const along = 1 - smoothstep(40, 95, x - DAM.x);
    const half = z < DAM.z ? DAM.z - DAM.z0 : DAM.z1 - DAM.z;
    // On the lower-Z side the water runs round the end of the wing to a shore beyond it.
    const across = 1 - (z < DAM.z ? smoothstep(half + 2, half + 20, DAM.z - z) : smoothstep(half - 20, half - 2, z - DAM.z));
    h = mix(h, Math.min(h, TERRAIN.waterLevel - 9), along * across);
  }
  if (x <= DAM.x + 2) {
    // Round 35: below the dam the higher-Z wall stands back toward the dam's far end, so
    // shot 1 sees the far section's face down to the gorge floor (concept x 1450 to 1640);
    // the bank buried it to the crest. Behind shot 2's portal wall, out of its frame.
    const open = z > gorgeZ(x) ? 34 * smoothstep(DAM.x - 48, DAM.x - 16, x) : 0;
    const d = Math.max(0, Math.abs(z - gorgeZ(x)) - open);
    const ragged = fbm2(x / 17, z / 17, 4, s + 71) * 5;
    const rim = 38 + (DAM.x - x) * 0.05 + ragged;
    // Sheer lower walls, a broken upper slope.
    const wall = smoothstep(9, rim, d) ** 0.55;
    const floor = gorgeFloorY(x) + fbm2(x / 6, z / 6, 3, s + 72) * 0.8;
    const rimHeight = Math.max(h, DAM.crestY + 4 + ragged * 0.4);
    h = mix(floor, rimHeight, wall);
    // The lower-Z side opens into the valley of shot 1: wall, gravel bar and river.
    if (z < gorgeZ(x)) h = approachValley(x, z, h);
    // The bay on the higher-Z bank that holds the service portal of shot 2.
    h = thresholdGround(x, z, h, fbm2(x / 7, z / 7, 3, s + 73));
    // The far wall of the gorge that shot 1 looks at: base shape under its mesh (gorge.ts).
    h = gorgeBank(x, z, h);
    h = riverBed(x, z, h);
    h = riverShelves(x, z, h);
    h = tailBasin(x, z, h);
    if (TIME_OF_DAY === 'morning') h = morningGorge(x, z, h);
    if (TIME_OF_DAY === 'dawn') h = dawnValley(x, z, h);
    if (TIME_OF_DAY === 'dawn') h = dawnAbutment(x, z, h);
  }
  // The bank behind the rim: track bench, station pad and the slope above them.
  return approachBank(x, z, h);
}

/**
 * Below the stilling basin the river runs in its channel (approach-layout.ts `riverDistance`)
 * between shelves of dark wet rock that stand out of the water in blocks (concept: white
 * water among rocks under the cliff). Round 32 had the whole gorge floor flooded or awash,
 * which read from shot 1 as one flat ochre plane. Only raises the ground, and stays below
 * what shot 2 must see over (`shot2Cap`).
 */
function riverShelves(x: number, z: number, h: number): number {
  const reach = 1 - smoothstep(24, 38, x);
  if (reach <= 0) return h;
  const rd = riverDistance(x, z);
  if (rd < -1) return h;
  const s = TERRAIN.seed;
  const blocks = ridged2(x / 9, z / 9, 3, s + 91);
  const shelf = RIVER.waterY - 0.6 + 3.4 * blocks ** 1.5 + 1.4 * smoothstep(4, 25, rd) + fbm2(x / 3, z / 3, 2, s + 92) * 0.4;
  const y = Math.min(mix(h, shelf, reach * smoothstep(-1, 3, rd)), shot2Cap(x, z));
  return Math.max(h, y);
}

/**
 * Round 39, dawn cook: the valley under shot 2's sightlines. The site now stands 300 m from
 * the dam on the higher-Z bank (threshold-layout.ts `SITE_SHIFT`), so the bank between them
 * would hide the dam to its crest. Inside the frame left of the portal wall the ground comes
 * down to a broad rocky floor a few metres over the river, which runs along `DAWN_RIVER` in its
 * own channel; just outside the frame's left edge it rises back to the bank as the gorge's far
 * wall, and under the walkway it falls as a cliff (concept: the walkway high over a misty
 * canyon, the river far below). Only lowers the ground, and stops short of the dam's toe.
 */
function dawnValley(x: number, z: number, h: number): number {
  const { depth, px } = shot2Plan(x, z);
  if (depth < 8 || px > 780) return h;
  const toe = DAM.x + damBend(z - DAM.z) - DAM.crestWidth / 2 - (DAM.crestY - DAM.toeY) * DAM.batter;
  const w = smoothstep(-340, -70, px) * (1 - smoothstep(680, 780, px)) * (1 - smoothstep(toe - 1.5, toe + 0.5, x));
  if (w <= 0) return h;
  const s = TERRAIN.seed;
  const rd = dawnRiverDistance(x, z);
  const blocks = ridged2(x / 9, z / 9, 3, s + 191);
  // Shelves of dark rock beside the channel, then a floor of boulder fans that rises gently
  // away from it.
  const floor =
    RIVER.waterY - 1.6 + smoothstep(3, 9, rd) * (3.6 + 3.2 * blocks ** 1.5) + 6 * smoothstep(20, 70, rd) + fbm2(x / 4, z / 4, 2, s + 192) * 0.5 * smoothstep(3, 8, rd);
  // The walkway's cliff: from the bench edge down to the floor within about 10 m.
  const benchY = THRESHOLD.floorY + SITE_SHIFT[1] - 1.3;
  const cliff = benchY - Math.max(0, depth - 13) * 2.4 + fbm2(x / 6, z / 6, 2, s + 193) * 1.5;
  const target = Math.max(floor, Math.min(benchY, cliff));
  return mix(h, Math.min(h, target), w);
}

/**
 * Round 40, dawn cook: the ground under the higher-Z section where shot 2's cook runs it on
 * into the bank (dam-layout.ts `DAWN_HIGH_EXTENSION`), capped under the battered face and the
 * crest so the bank does not stand through them. Only lowers the ground.
 */
function dawnAbutment(x: number, z: number, h: number): number {
  if (z < DAM.z1 - 2 || z > DAM.z1 + DAWN_HIGH_EXTENSION - 1) return h;
  const crestX = DAM.x - DAM.crestWidth / 2;
  if (x > DAM.x + DAM.crestWidth / 2 + 1) return h;
  const face = x >= crestX ? DAM.crestY - 0.4 : DAM.crestY - (crestX - x) / DAM.batter - 0.5;
  return Math.min(h, face);
}

/**
 * The stilling basin in front of the lower-Z wing: water from the toe out to about 25 m,
 * with boulders breaking it (round 36). It was a bar a metre or two above the river,
 * which read from shot 2 as a pale dry floor under the dam (concept: a turbulent river in
 * a dark gorge below the falls) and from shot 1 as a flat grey slab. Only lowers the ground.
 */
function tailBasin(x: number, z: number, h: number): number {
  if (z > gorgeZ(x) + 6) return h;
  const toe = DAM.x + damBend(z - DAM.z) - DAM.crestWidth / 2 - (DAM.crestY - DAM.toeY) * DAM.batter;
  const dx = toe - x;
  if (dx < -3) return h;
  const w = (1 - smoothstep(18, 36, dx + fbm2(x / 13, z / 13, 2, TERRAIN.seed + 96) * 6)) * smoothstep(DAM.z0 - 4, DAM.z0 + 8, z);
  if (w <= 0) return h;
  // Rounded slabs of rock a few metres across break the water (a ridged field on the 2 m
  // grid stood out as rows of pyramids).
  const boulders = smoothstep(0.3, 0.75, fbm2(x / 8, z / 8, 3, TERRAIN.seed + 95) * 0.5 + 0.5);
  const bed = RIVER.waterY - 1.5 + 2.3 * boulders + fbm2(x / 3, z / 3, 2, TERRAIN.seed + 97) * 0.3;
  return Math.min(h, mix(h, bed, w));
}

/**
 * Round 45, morning cook: the whitewater gorge below the dam that shot 1 looks down into
 * (concept: a narrow channel leaving the falls toward the lower right of the frame between
 * rock walls, spray over it). The broad flat basin across the whole gorge floor read as a
 * grey pool. A plunge pool stays along the toe under the falls; from it a channel about
 * 14 m wide runs down `MORNING_CHANNEL`, and the rest of the floor rises out of the water
 * as stepped blocks of rock, taller on the near (lower-Z) side and further from the dam.
 * Only raises the ground.
 */
function morningChannelDistance(x: number, z: number): number {
  let best = 1e9;
  for (let i = 0; i + 1 < MORNING_CHANNEL.length; i++) {
    const a = MORNING_CHANNEL[i] as readonly [number, number, number];
    const b = MORNING_CHANNEL[i + 1] as readonly [number, number, number];
    const dx = b[0] - a[0];
    const dz = b[1] - a[1];
    const t = clamp01(((x - a[0]) * dx + (z - a[1]) * dz) / (dx * dx + dz * dz));
    best = Math.min(best, Math.hypot(x - a[0] - dx * t, z - a[1] - dz * t) - mix(a[2], b[2], t));
  }
  return best;
}
function morningGorge(x: number, z: number, h: number): number {
  if (x < -45 || x > DAM.x || z < DAM.z0 - 4 || z > gorgeZ(x) + 40) return h;
  const toe = DAM.x + damBend(z - DAM.z) - DAM.crestWidth / 2 - (DAM.crestY - DAM.toeY) * DAM.batter;
  const s = TERRAIN.seed;
  // The plunge pool: 9 to 13 m out from the toe, ragged.
  const out = toe - x - (12 + 5 * (fbm2(x / 11, z / 11, 2, s + 301) * 0.5 + 0.5));
  const rd = morningChannelDistance(x + fbm2(x / 14, z / 14, 2, s + 302) * 3, z + fbm2(x / 14 + 7, z / 14, 2, s + 303) * 3);
  const away = Math.min(rd, out);
  if (away <= -1) return h;
  // Taller on the near side and downstream; blocks with flat tops and steep risers.
  const near = z < gorgeZ(x) ? 1 : 0.55;
  const downstream = smoothstep(55, 5, x);
  // Low near the channel so the eye 60 m above sees the water over them; no terraces (on the
  // 2 m grid they stood as rows of pyramids).
  const blocks = ridged2(x / 7, z / 7, 3, s + 304) * 0.7 + (fbm2(x / 5, z / 5, 2, s + 305) * 0.5 + 0.5) * 0.3;
  const rise = smoothstep(-1, 8, away);
  const bank = RIVER.waterY + rise * (0.6 + near * (1.2 + 2.8 * downstream) * (0.6 + 0.6 * blocks) + 2 * smoothstep(10, 30, away));
  const w = smoothstep(DAM.z0 - 4, DAM.z0 + 6, z) * (1 - smoothstep(-40, -45, x));
  return Math.max(h, mix(h, bank, w));
}

/**
 * The channel on the higher-Z side of the gorge (round 35: the river runs under the far
 * wall); the lower-Z side carves its own in `approachValley`. Only lowers the ground.
 */
function riverBed(x: number, z: number, h: number): number {
  if (z <= gorgeZ(x) || x > DAM.x - 20) return h;
  const rd = riverDistance(x, z);
  if (rd > 3.5) return h;
  const bed = RIVER.waterY - 1.5 + fbm2(x / 5, z / 5, 2, TERRAIN.seed + 85) * 0.5;
  return Math.min(h, mix(bed, h, smoothstep(-3, 3.5, rd)));
}

/** True on the rock floor of the gorge below the dam, up to a few metres over the river. */
function gorgeFloorRock(x: number, z: number, h: number): number {
  if (x > DAM.x - 8 || Math.abs(z - gorgeZ(x)) > 75) return 0;
  return 1 - smoothstep(RIVER.waterY + 5, RIVER.waterY + 8, h);
}

/**
 * The bank above the far wall of the gorge, right of the dam in shot 1: forest floor and
 * moss, not bare grey rock (round 32: "a grey flat plane above the right cliff"; the
 * concept has dark forest there).
 */
function bankMoss(x: number, z: number, h: number): number {
  const inX = smoothstep(10, 20, x) * (1 - smoothstep(78, 90, x));
  const inZ = smoothstep(-48, -38, z) * (1 - smoothstep(25, 40, z));
  return inX * inZ * smoothstep(RIVER.waterY + 18, RIVER.waterY + 26, h);
}

export interface TerrainSurface {
  readonly height: number;
  /** Rise over run. */
  readonly slope: number;
  readonly grass: number;
  readonly rock: number;
  readonly soil: number;
  readonly snow: number;
  /** Forest floor under the closed forest beyond the lake of shot 1. */
  readonly duff: number;
}

export function terrainSurfaceAt(x: number, z: number): TerrainSurface {
  const e = 1.5;
  const h = terrainHeightAt(x, z);
  const dx = (terrainHeightAt(x + e, z) - terrainHeightAt(x - e, z)) / (2 * e);
  const dz = (terrainHeightAt(x, z + e) - terrainHeightAt(x, z - e)) / (2 * e);
  const slope = Math.hypot(dx, dz);
  return surfaceWeights(x, z, h, slope);
}

/** Layer weights from height and slope: the Pack paints with it and scatter reads it. */
export function surfaceWeights(x: number, z: number, h: number, slope: number): TerrainSurface {
  const breakup = fbm2(x / 23, z / 23, 3, TERRAIN.seed + 40);
  const rock = Math.max(smoothstep(0.55, 0.95, slope + breakup * 0.18) * (1 - 0.85 * bankMoss(x, z, h)), gorgeFloorRock(x, z, h));
  // Round 36: shot 2 (dawn) sees the ring mountains at 400 to 900 m; snow from 50 m made them
  // one white massif over the dam. Its concept has dark forested ridges with one snow peak.
  // Round 39: 62 (was 105) now that the range beyond the dam stands lower in shot 2's view.
  const snowLine = (TIME_OF_DAY === 'dawn' ? 54 : 50) + breakup * 20;
  // The forested ridges at the far edge of shot 1's view carry no snow: its snow is on the
  // far range (range.ts), kilometres behind them.
  const [ahead, left] = toCamera(x, z);
  // Round 42, morning: wider to the left and nearer, over the stepped slopes left of the lake
  // (approach-layout.ts `leftSlopes`), which rise past the snow line.
  const morning = TIME_OF_DAY === 'morning';
  const ridges = ahead > (morning ? 170 : 300) ? (1 - (morning ? smoothstep(0.72, 0.84, Math.atan2(left, ahead)) : smoothstep(0.5, 0.62, Math.atan2(left, ahead)))) * (1 - smoothstep(0.55, 0.65, -Math.atan2(left, ahead))) : 0;
  const snow = smoothstep(snowLine, snowLine + 30, h) * (1 - smoothstep(1.3, 2.4, slope)) * (1 - ridges);
  const shore = 1 - smoothstep(0.4, 2.6, h - TERRAIN.waterLevel);
  // Round 37: the land beyond the lake in shot 1 is under closed forest (concept), so its
  // ground is dark needle litter and undergrowth: no open soil, alpine gravel or grey rock but
  // on cliffs. It showed as bare grey patches between the trees. Morning cook only; kept
  // inside the snow-free `ridges` wedge with a margin (a subsection holds four layers).
  const a = Math.atan2(left, ahead);
  const farFloor = TIME_OF_DAY === 'dawn' ? 0 : smoothstep(270, 330, ahead) * (1 - smoothstep(0.36, 0.46, a)) * (1 - smoothstep(0.42, 0.52, -a));
  // Round 42, morning: granite, not a pale beach, where the stepped slopes left of the lake
  // meet the water (concept: rock shelves at the headland's foot).
  const ledge = morning && ahead > 240 && a > 0.02 ? shore * smoothstep(0.3, 0.6, breakup + 0.5) * 0.85 : 0;
  const rockF = Math.max(rock * (1 - farFloor * (1 - smoothstep(1.5, 2.2, slope + breakup * 0.2))), ledge);
  // Bare patches near the play space; the far slopes are forest floor, not open soil.
  const patches = smoothstep(0.22, 0.5, fbm2(x / 46, z / 46, 4, TERRAIN.seed + 41)) * (1 - smoothstep(330, 430, Math.hypot(x, z)));
  const alpine = smoothstep(70, 115, h + breakup * 12);
  const open = mix(Math.max(shore, patches * 0.55, alpine * 0.8, approachGravel(x, z, h)), shore * 0.8, farFloor);
  const soil = clamp01(open) * (1 - rockF) * (1 - 0.8 * bankMoss(x, z, h));
  const wRock = rockF * (1 - snow);
  const wSoil = soil * (1 - snow);
  const wGround = Math.max(0, 1 - wRock - wSoil - snow);
  const wDuff = wGround * farFloor;
  const wGrass = wGround - wDuff;
  const sum = wGrass + wDuff + wRock + wSoil + snow || 1;
  return { height: h, slope, grass: wGrass / sum, rock: wRock / sum, soil: wSoil / sum, snow: snow / sum, duff: wDuff / sum };
}
