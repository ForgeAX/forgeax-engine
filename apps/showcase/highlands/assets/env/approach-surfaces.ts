// Tiling surface recipes for shot 1: track gravel, board-formed station concrete, fence-post
// concrete, moss and the ivy leaf card. Each is a function of tile coordinates in [0, 1);
// lattice periods divide the tile so every recipe repeats without a seam.
import { textureFrom } from '@forgeax/engine/modeling';
import type { Asset } from '@forgeax/engine/types';
import { clamp01, fbm2, hash2, mix, smoothstep, worley2 } from './noise.ts';
import type { Texel } from './threshold-surfaces.ts';

type Rgb = [number, number, number];
const lerp3 = (a: Rgb, b: Rgb, t: number): Rgb => [mix(a[0], b[0], t), mix(a[1], b[1], t), mix(a[2], b[2], t)];
const frac = (v: number) => v - Math.floor(v);

/** Tileable fractal value noise in [0, 1]: `period` lattice cells per tile at the first octave. */
function v01(x: number, y: number, octaves: number, seed: number, period: number): number {
  let sum = 0;
  let amp = 0.5;
  let norm = 0;
  let p = period;
  for (let o = 0; o < octaves; o++) {
    const ix = Math.floor(x);
    const iy = Math.floor(y);
    const fx = x - ix;
    const fy = y - iy;
    const sx = fx * fx * (3 - 2 * fx);
    const sy = fy * fy * (3 - 2 * fy);
    const s = seed + o * 131;
    const w = (i: number) => ((i % p) + p) % p;
    const a = hash2(w(ix), w(iy), s);
    const b = hash2(w(ix + 1), w(iy), s);
    const c = hash2(w(ix), w(iy + 1), s);
    const d = hash2(w(ix + 1), w(iy + 1), s);
    sum += amp * (a + (b - a) * sx + (c + (d - c) * sx - a - (b - a) * sx) * sy);
    norm += amp;
    amp *= 0.5;
    x *= 2;
    y *= 2;
    p *= 2;
  }
  return clamp01((sum / norm - 0.5) * 1.5 + 0.5);
}

/** Track gravel, one tile 2.5 m: stones of three sizes bedded in pale earth. */
export function gravel(u: number, v: number): Texel {
  const big = worley2(u * 14, v * 14, 1101, 14);
  const mid = worley2(u * 34, v * 34, 1103, 34);
  const small = worley2(u * 80, v * 80, 1105, 80);
  const earthTone = v01(u * 8, v * 8, 4, 1107, 8);
  // A stone is a cell core; only some cells hold one, so earth shows between them.
  const stone = (c: { d: number; id: number; edge: number }, keep: number, core: number) =>
    c.id < keep ? smoothstep(0.02, 0.1, c.edge) * smoothstep(core, core * 0.55, c.d) : 0;
  const sBig = stone(big, 0.4, 0.5);
  const sMid = stone(mid, 0.55, 0.52) * (1 - sBig);
  const sSmall = stone(small, 0.75, 0.55) * (1 - sBig) * (1 - sMid);
  const any = Math.max(sBig, sMid, sSmall);
  const id = sBig > 0 ? big.id / 0.4 : sMid > 0 ? mid.id / 0.55 : small.id / 0.75;
  // Dark grey grit between the stones, so each stone reads against it.
  const earth = lerp3([0.075, 0.072, 0.066], [0.16, 0.152, 0.138], earthTone);
  // Granite and schist chips: grey, buff and a few rusty ones.
  let rock = lerp3([0.19, 0.188, 0.182], [0.44, 0.43, 0.41], frac(id * 7.13));
  if (frac(id * 3.7) > 0.88) rock = lerp3(rock, [0.26, 0.2, 0.15], 0.5);
  const speck = v01(u * 160, v * 160, 2, 1109, 160);
  const c = lerp3(earth, [rock[0] * (0.8 + 0.3 * speck), rock[1] * (0.8 + 0.3 * speck), rock[2] * (0.8 + 0.3 * speck)], smoothstep(0.1, 0.5, any));
  const h = 0.3 + earthTone * 0.12 + sBig * 0.7 + sMid * 0.45 + sSmall * 0.25 + (speck - 0.5) * 0.05;
  return { c, h, rough: mix(0.95, 0.8, any), metal: 0 };
}

/** Height of one tile of the station wall, metres: the wall's own height, so the tile is laid once up it. */
export const STATION_WALL_TILE = 6;

/**
 * The station's weathered board-formed concrete, laid once up the wall (round 38): the tile is
 * the wall's height (`STATION_WALL_TILE`) in the station's object space, so `v` is height above
 * the floor (v * 6 m) and the weathering can follow it: water runs down from the roof edge and
 * the sills, the foot is dark with damp and moss, the pour joints every 1.5 m carry leaching and
 * moss, and the arrises spall. Boards 30 cm tall with soft joints; the old 4 m tile of 14 cm
 * boards and fine grain printed as horizontal smear bands from shot 1.
 */
export function stationWall(u: number, v: number): Texel {
  const T = STATION_WALL_TILE;
  const y = v * T;
  const x = u * T;
  const boards = 20;
  const row = Math.floor(v * boards);
  const fy = frac(v * boards);
  const rowHash = hash2(row, 3, 1221);
  const groove = Math.exp(-((Math.min(fy, 1 - fy) * (T / boards) / 0.012) ** 2));
  const lift = Math.exp(-((Math.min(frac(y / 1.5), 1 - frac(y / 1.5)) * 1.5 / 0.025) ** 2));
  const butt = Math.exp(-((Math.min(frac(u * 3 + rowHash * 0.7), 1 - frac(u * 3 + rowHash * 0.7)) * (T / 3) / 0.01) ** 2)) * 0.6;
  const body = v01(u * 6, v * 6, 4, 1223, 6);
  const tone = v01(u * 2, v * 3, 3, 1225, 2);
  const pores = smoothstep(0.14, 0.03, worley2(u * 160, v * 160, 1227, 160).d);
  // Water runs from the roof edge (y 5.7): narrow across, each lane its own length.
  // Round 41: lanes of two widths (u 40 alone ruled even dashes along the roof edge).
  const lane = v01(u * 40, 0.5, 3, 1229, 40) * 0.6 + v01(u * 9, 0.5, 2, 1228, 9) * 0.4;
  const laneLen = 0.8 + 3.6 * v01(u * 12, 1.5, 2, 1231, 12);
  const fromTop = 5.75 - y;
  // Round 41: each run narrows and fades down its length and is broken along it (flat bars
  // of one darkness with hard ends read as a barcode on the end wall shot 1 sees).
  const tRoof = clamp01(fromTop / laneLen);
  const roofRun = smoothstep(0.42 + 0.16 * tRoof, 0.56 + 0.16 * tRoof, lane) * (1 - tRoof) ** 0.8 * smoothstep(-0.05, 0.1, fromTop) * (0.55 + 0.45 * v01(u * 40, v * 9, 2, 1253, 40));
  // Below the sills (y 0.9) and the string course (y 3.5): shorter runs.
  // Round 41: only under the string course, which every wall has, each run its own length;
  // the sill runs at 0.9 m printed a row of dashes along the windowless end the camera sees.
  const courseLen = 0.4 + 1.6 * v01(u * 17, 4.5, 2, 1234, 17);
  const tCourse = clamp01((3.5 - y) / courseLen);
  const sillRun = smoothstep(0.6 + 0.12 * tCourse, 0.72 + 0.12 * tCourse, v01(u * 30, 2.5, 2, 1233, 30) * 0.7 + v01(u * 7, 2.5, 2, 1232, 7) * 0.3) * (1 - tCourse) ** 0.8 * smoothstep(-0.02, 0.12, 3.5 - y) * (0.55 + 0.45 * v01(u * 30, v * 9, 2, 1254, 30));
  const run = clamp01(Math.max(roofRun, sillRun * 0.8));
  // Damp foot: a ragged tide line 0.3 to 0.9 m up.
  const tideY = 0.35 + 0.55 * v01(u * 10, 3.5, 3, 1235, 10);
  const damp = smoothstep(tideY + 0.08, tideY - 0.12, y);
  const tide = Math.exp(-(((y - tideY) / 0.03) ** 2)) * 0.5;
  // Leaching from the pour joints, ragged and fading downward.
  const leach = smoothstep(0.6, 0.75, v01(u * 24, v * 4, 2, 1237, 24)) * Math.exp(-(((frac(y / 1.5) * 1.5 > 0.75 ? 1.5 - frac(y / 1.5) * 1.5 : 9)) / 0.35)) ;
  // Spalls: patches where the skin has gone to the aggregate.
  // Spalls only near the arrises' height bands (sills, string course, plinth) and few: as
  // scattered blotches they read as decals.
  const band = Math.max(Math.exp(-(((y - 0.9) / 0.25) ** 2)), Math.exp(-(((y - 3.5) / 0.3) ** 2)), Math.exp(-(((y - 5.5) / 0.3) ** 2)), smoothstep(0.4, 0.0, y));
  const spall = smoothstep(0.64, 0.72, v01(u * 14, v * 14, 3, 1239, 14)) * smoothstep(0.5, 0.7, v01(u * 4, v * 4, 2, 1241, 4)) * band;
  const agg = worley2(u * 220, v * 220, 1243, 220).d;
  const moss = smoothstep(0.5, 0.75, v01(u * 20, v * 20, 4, 1245, 20) * 0.5 + damp * 0.45 + lift * 0.3 + run * 0.25) * smoothstep(0.3, 0.6, v01(u * 60, v * 60, 2, 1247, 60));
  // Round 41: board-to-board tone 0.05 (was 0.15): the rows read as siding bands, and the
  // concept's station is plain cast concrete under its stains. Broad grime patches instead.
  const grimeField = smoothstep(0.45, 0.72, v01(u * 3 + 0.3 * v, v * 1.6, 3, 1251, 3)) * (0.6 + 0.4 * v01(u * 18, v * 18, 2, 1256, 18));
  let c = lerp3([0.27, 0.265, 0.24], [0.42, 0.41, 0.375], body * 0.6 + tone * 0.35 + rowHash * 0.05);
  c = lerp3(c, [c[0] * 0.45, c[1] * 0.45, c[2] * 0.42], grimeField * 0.75);
  c = lerp3(c, [c[0] * 0.75, c[1] * 0.76, c[2] * 0.74], tone * 0.5);
  c = lerp3(c, [0.2, 0.19, 0.165], spall * 0.7);
  c = lerp3(c, [c[0] * (0.75 + 0.4 * agg), c[1] * (0.75 + 0.4 * agg), c[2] * (0.72 + 0.4 * agg)], spall);
  c = lerp3(c, [0.07, 0.068, 0.058], run * 0.9);
  c = lerp3(c, [0.11, 0.105, 0.085], damp * 0.8);
  // Round 41: leaching a faint thin film (0.6 printed pale bars under every lift line).
  c = lerp3(c, [0.5, 0.49, 0.45], (tide + leach * 0.28 * smoothstep(0.45, 0.7, v01(u * 70, v * 6, 2, 1255, 70))) * (1 - damp * 0.5));
  c = lerp3(c, lerp3([0.05, 0.075, 0.02], [0.13, 0.16, 0.04], body), moss * 0.85);
  c = lerp3(c, [c[0] * 0.6, c[1] * 0.6, c[2] * 0.6], clamp01(groove * 0.15 + butt * 0.15 + lift * 0.4 + pores * 0.4));
  const h = 0.6 + (rowHash - 0.5) * 0.06 - groove * 0.1 - butt * 0.06 - lift * 0.25 - pores * 0.15 - spall * (0.25 + 0.15 * agg) + moss * 0.06;
  return { c, h, rough: mix(0.9, 0.97, moss + damp * 0.3), metal: 0 };
}

/** Old cast concrete for fence posts, one tile 0.8 m: pitted, lichen-spotted, mossy. */
export function postConcrete(u: number, v: number): Texel {
  const body = v01(u * 4, v * 4, 4, 1301, 4);
  const pit = smoothstep(0.22, 0.05, worley2(u * 24, v * 24, 1303, 24).d);
  const agg = worley2(u * 40, v * 40, 1305, 40);
  const stoneShow = smoothstep(0.3, 0.12, agg.d) * smoothstep(0.55, 0.75, body);
  const lichen = worley2(u * 6, v * 6, 1307, 6);
  const spot = smoothstep(0.34, 0.26, lichen.d) * (lichen.id > 0.55 ? 1 : 0);
  const moss = smoothstep(0.55, 0.7, v01(u * 4 + 1.5, v * 4, 4, 1309, 4));
  let c = lerp3([0.1, 0.095, 0.085], [0.23, 0.215, 0.19], body);
  c = lerp3(c, [0.25, 0.23, 0.2], stoneShow * 0.6);
  c = lerp3(c, [0.3, 0.31, 0.22], spot * 0.6);
  c = lerp3(c, [0.075, 0.1, 0.035], moss * 0.7);
  c = lerp3(c, [c[0] * 0.5, c[1] * 0.5, c[2] * 0.5], pit * 0.7);
  return { c, h: 0.5 + (body - 0.5) * 0.3 - pit * 0.4 + stoneShow * 0.15 + moss * 0.2 + spot * 0.08, rough: 0.92, metal: 0 };
}

/**
 * Weathered timber for the fence posts, one tile 0.8 m (concept: timber posts carrying a
 * rusty rail, not cast concrete): silver-grey checked grain running along `v`, darker and
 * browner toward the ground, with splits, rot and lichen.
 */
export function postTimber(u: number, v: number): Texel {
  const grain = v01(u * 40, v * 3, 3, 1321, 40);
  const rings = v01(u * 90 + grain * 3, v * 2, 2, 1323, 90);
  const split = smoothstep(0.82, 0.9, v01(u * 14, v * 1.5, 2, 1325, 14));
  const tone = v01(u * 3, v * 3, 3, 1327, 3);
  const lichen = worley2(u * 7, v * 7, 1329, 7);
  const spot = smoothstep(0.32, 0.22, lichen.d) * (lichen.id > 0.6 ? 1 : 0);
  let c = lerp3([0.09, 0.075, 0.06], [0.24, 0.22, 0.19], tone * 0.6 + grain * 0.4);
  c = lerp3(c, [c[0] * 0.7, c[1] * 0.66, c[2] * 0.6], rings * 0.5);
  c = lerp3(c, [0.03, 0.025, 0.02], split * 0.8);
  c = lerp3(c, [0.3, 0.31, 0.24], spot * 0.5);
  return { c, h: 0.5 + (grain - 0.5) * 0.35 + (rings - 0.5) * 0.15 - split * 0.45, rough: 0.9, metal: 0 };
}

/**
 * Weathered granite, one tile 2.4 m: grey grain of feldspar and quartz with dark mica
 * flecks, broad weathering tones, fine cracks and pale lichen rosettes.
 */
export function granite(u: number, v: number): Texel {
  const tone = v01(u * 3, v * 3, 4, 1601, 3);
  const grain = v01(u * 96, v * 96, 2, 1603, 96);
  const mica = smoothstep(0.62, 0.78, v01(u * 192, v * 192, 1, 1605, 192));
  const feldspar = smoothstep(0.55, 0.7, v01(u * 64, v * 64, 2, 1607, 64));
  const crack = worley2(u * 6, v * 6, 1609, 6);
  const fissure = (1 - smoothstep(0.0, 0.018, crack.edge)) * smoothstep(0.35, 0.6, v01(u * 8, v * 8, 2, 1613, 8));
  const lichenCell = worley2(u * 12, v * 12, 1611, 12);
  const lichen = lichenCell.id < 0.28 ? smoothstep(0.32, 0.18, lichenCell.d) * (0.6 + 0.4 * grain) : 0;
  // Metre-scale weathering: grey-brown stains and black lichen crusts break the smooth
  // pale read of the large boulders (round 30: "white plastic").
  const stain = smoothstep(0.45, 0.75, v01(u * 5, v * 5, 3, 1615, 5));
  const crust = smoothstep(0.6, 0.72, v01(u * 22, v * 22, 3, 1617, 22)) * smoothstep(0.3, 0.6, tone);
  let c = lerp3([0.1, 0.1, 0.096], [0.21, 0.206, 0.198], tone * 0.8 + grain * 0.2);
  c = lerp3(c, [0.3, 0.29, 0.275], feldspar * 0.25);
  c = lerp3(c, [0.1, 0.092, 0.075], stain * 0.55);
  c = lerp3(c, [0.03, 0.03, 0.028], crust * 0.7);
  c = lerp3(c, [0.08, 0.08, 0.08], mica * 0.45);
  c = lerp3(c, [0.07, 0.068, 0.064], fissure * 0.6);
  c = lerp3(c, [0.27, 0.28, 0.24], lichen * 0.45);
  const h = 0.5 + (tone - 0.5) * 0.3 + (grain - 0.5) * 0.1 - fissure * 0.3 + lichen * 0.04 + crust * 0.03;
  return { c, h, rough: mix(0.86, 0.94, fissure + lichen * 0.5), metal: 0 };
}

/** Moss cushion, one tile 0.6 m: rounded tufts with bright tips. */
export function moss(u: number, v: number): Texel {
  const tuft = worley2(u * 20, v * 20, 1401, 20);
  const fine = worley2(u * 64, v * 64, 1403, 64);
  const tone = v01(u * 4, v * 4, 3, 1405, 4);
  const dome = 1 - smoothstep(0, 0.7, tuft.d);
  const c = lerp3(lerp3([0.04, 0.065, 0.012], [0.14, 0.19, 0.035], dome * 0.7 + tone * 0.3), [0.24, 0.27, 0.07], smoothstep(0.25, 0.05, fine.d) * 0.5 * dome);
  return { c, h: dome * 0.7 + (1 - smoothstep(0, 0.5, fine.d)) * 0.3, rough: 0.96, metal: 0 };
}

/** Rusty flaking steel sheet for the station door, one tile 1.2 m. */
export function rustPlate(u: number, v: number): Texel {
  const a = v01(u * 4, v * 4, 4, 1501, 4);
  const b = v01(u * 24, v * 24, 3, 1503, 24);
  const run = v01(u * 24, v * 2, 3, 1505, 2);
  const flake = worley2(u * 12, v * 12, 1507, 12);
  const paint = smoothstep(0.52, 0.56, a * 0.55 + flake.id * 0.45) * smoothstep(0.02, 0.07, flake.edge);
  const rust = lerp3(lerp3([0.07, 0.03, 0.014], [0.26, 0.105, 0.035], b), [0.4, 0.19, 0.06], smoothstep(0.6, 0.9, run) * 0.5);
  const c = lerp3(rust, lerp3([0.2, 0.21, 0.17], [0.3, 0.31, 0.26], run), paint * 0.8);
  return { c, h: 0.4 + b * 0.25 + paint * 0.15, rough: mix(0.9, 0.62, paint), metal: 0 };
}

/**
 * A spray of ivy leaves on a square card. Alpha is coverage; leaves overlap toward the
 * middle so a card reads as a clump, not as a sticker with a hole pattern.
 */
export function ivyTexture(size: number, seed: number, tint: (shade: number, id: number) => Rgb): Asset {
  const leaves: { x: number; y: number; r: number; a: number; id: number }[] = [];
  for (let i = 0; i < 46; i++) {
    const rr = hash2(i, 1, seed) ** 0.7 * 0.4;
    const th = hash2(i, 2, seed) * Math.PI * 2;
    leaves.push({ x: 0.5 + Math.cos(th) * rr, y: 0.5 + Math.sin(th) * rr, r: 0.065 + hash2(i, 3, seed) * 0.06, a: hash2(i, 4, seed) * Math.PI * 2, id: hash2(i, 5, seed) });
  }
  return textureFrom(
    size,
    size,
    (px, py) => {
      const u = (px + 0.5) / size;
      const v = (py + 0.5) / size;
      let best = -1;
      let shade = 0;
      let id = 0;
      for (let i = 0; i < leaves.length; i++) {
        const l = leaves[i] as (typeof leaves)[number];
        const dx = u - l.x;
        const dy = v - l.y;
        if (Math.abs(dx) > l.r * 1.3 || Math.abs(dy) > l.r * 1.3) continue;
        // Leaf frame: x across, y from the stalk to the tip.
        const lx = (dx * Math.cos(l.a) + dy * Math.sin(l.a)) / l.r;
        const ly = (-dx * Math.sin(l.a) + dy * Math.cos(l.a)) / l.r;
        // A pointed heart: wide near the stalk, drawn to a tip.
        const t = (ly + 1) / 2;
        if (t < 0 || t > 1) continue;
        const halfWidth = Math.sin(Math.PI * t ** 0.62) * (1 - 0.35 * t) * 0.95 + (t < 0.2 ? 0.25 * Math.sin((Math.PI * t) / 0.2) : 0);
        const ax = Math.abs(lx);
        if (ax > halfWidth) continue;
        // Later leaves lie on top.
        best = i;
        const rib = Math.exp(-((ax / 0.07) ** 2)) + Math.exp(-((Math.abs(ax - t * 0.6) / 0.05) ** 2)) * 0.5;
        shade = 0.55 + 0.45 * (1 - ax / Math.max(halfWidth, 1e-3)) ** 0.5 - rib * 0.12 + (hash2(px >> 1, py >> 1, seed + 9) - 0.5) * 0.1;
        id = l.id;
      }
      if (best < 0) return [0.03, 0.05, 0.02, 0];
      const c = tint(clamp01(shade), id);
      return [c[0], c[1], c[2], 1];
    },
    { colorSpace: 'srgb', alphaCutoff: 0.5 },
  ).unwrap();
}

/** Gradient fbm in [0, 1] that tiles along v (the flow) by crossfading two copies a tile apart. */
function flowNoise(u: number, v: number, fu: number, fv: number, octaves: number, seed: number): number {
  const a = fbm2(u * fu, v * fv, octaves, seed);
  const b = fbm2(u * fu, (v - 1) * fv, octaves, seed);
  // Keep the spread where the two copies mix.
  return clamp01(((a * (1 - v) + b * v) / Math.hypot(1 - v, v)) * 0.5 + 0.5);
}

/**
 * White water for the river: streaks long along v (the flow) and narrow across it, torn by
 * clumps of foam, over a dark film. Tiles along v; fades out at both banks (u = 0 and 1).
 * Alpha is coverage, read stochastically by the material.
 */
export function rapidsTexture(size: number): Asset {
  return textureFrom(
    size,
    size * 2,
    (px, py) => {
      const u = (px + 0.5) / size;
      const v = (py + 0.5) / (size * 2);
      const streak = flowNoise(u, v, 14, 3, 4, 1601);
      const tear = flowNoise(u, v, 60, 9, 3, 1603);
      const clump = flowNoise(u, v, 9, 6, 3, 1605);
      const body = streak * 0.5 + tear * 0.3 + clump * 0.2;
      // Broken white water over most of the channel: the river below the dam runs in rapids.
      // Streaks of white over green-black water: a sheet of near-solid white read flat and
      // over-bright (round 29 review).
      const white = smoothstep(0.46, 0.66, body);
      const bank = Math.min(u, 1 - u);
      // Whole where white and nothing between: partial hashed coverage keeps a fine grain
      // under TSR (docs/feedback.md), so only the margins of each streak are partial.
      const cover = clamp01(smoothstep(0.44, 0.5, body) * smoothstep(0.0, 0.1 + 0.08 * clump, bank));
      return [mix(0.035, 0.62, white), mix(0.06, 0.66, white), mix(0.055, 0.66, white), cover];
    },
    { colorSpace: 'srgb' },
  ).unwrap();
}

/**
 * Foam round a stone in the current, in a quad `u` across (0 to 1) and `v` downstream: a
 * cushion piled against the upstream face and two arms that trail off and spread, with
 * streaks between them. The stone stands at (0.5, 0.2); a unit is the stone's radius.
 */
export function wakeTexture(size: number): Asset {
  return textureFrom(
    size,
    size * 2,
    (px, py) => {
      const u = (px + 0.5) / size;
      const v = (py + 0.5) / (size * 2);
      const x = (u - 0.5) * 2.4;
      const y = v * 6 - 1.2;
      const r = Math.hypot(x, y * (y < 0 ? 1.15 : 1));
      const n = fbm2(u * 12, v * 10, 3, 1611) * 0.5 + 0.5;
      const fine = fbm2(u * 40, v * 20, 2, 1613) * 0.5 + 0.5;
      const ring = Math.exp(-(((r - 1.05) / (0.22 + 0.12 * n)) ** 2)) * (y < 0.6 ? 1 : Math.exp(-(y - 0.6) * 1.5));
      const spread = 0.95 + 0.22 * Math.max(0, y);
      const arms = y > 0 ? Math.exp(-(((Math.abs(x) - spread) / (0.12 + 0.05 * y)) ** 2)) * Math.exp(-y / 3.2) : 0;
      const fill = y > 0.4 ? smoothstep(spread, spread * 0.4, Math.abs(x)) * Math.exp(-y / 2.2) * smoothstep(0.45, 0.75, fine * 0.6 + n * 0.4) : 0;
      const body = clamp01((ring + arms * 0.9 + fill * 0.8) * (0.55 + 0.6 * n));
      const white = smoothstep(0.25, 0.7, body);
      // Fade at the quad's own edges so neighbours blend.
      const edge = smoothstep(0, 0.12, Math.min(u, 1 - u)) * smoothstep(0, 0.08, Math.min(v, 1 - v));
      return [mix(0.3, 0.76, white), mix(0.33, 0.78, white), mix(0.35, 0.8, white), clamp01(body * 1.3 * edge)];
    },
    { colorSpace: 'srgb' },
  ).unwrap();
}
