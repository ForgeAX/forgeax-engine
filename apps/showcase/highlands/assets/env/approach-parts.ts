// Meshes of shot 1 ("Approach"): the hero ground with the track, its puddles, the fence, the
// station, ivy, plants and mossy boulders. Positions come from approach-layout.ts. Meshes
// that follow the terrain are in metres relative to `APPROACH_ORIGIN`; props are local.
import {
  FENCE,
  rimZ,
  RIVER_POINTS,
  SHOT1,
  STAND_S,
  STATION,
  TRACK,
  TRACK_LENGTH,
  TRENCH,
  trackNear,
  trackPoint,
  trackTangent,
  trackTrench,
} from './approach-layout.ts';
import { RIVER } from './dam-layout.ts';
import { type Buffers, buffers, face, tube, type V3 } from './mesh-kit.ts';
import { clamp01, fbm2, hash2, mix, smoothstep } from './noise.ts';
import { terrainHeightAt } from './terrain-field.ts';

type V2 = [number, number];
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (v: V3): V3 => {
  const l = Math.hypot(v[0], v[1], v[2]);
  return l < 1e-12 ? [0, 1, 0] : [v[0] / l, v[1] / l, v[2] / l];
};

/** Origin of the terrain-following meshes: under the camera, at Y = 0. */
export const APPROACH_ORIGIN = [SHOT1.position[0], 0, SHOT1.position[2]] as const;
const rel = (x: number, y: number, z: number): V3 => [x - APPROACH_ORIGIN[0], y, z - APPROACH_ORIGIN[2]];

// ---- hero ground -------------------------------------------------------------------------

/** Potholes that hold water: station along the track from the camera, side, radii along and across. */
export const POTHOLES: readonly { ds: number; side: number; along: number; across: number }[] = [
  { ds: 9.3, side: 1.1, along: 0.7, across: 0.36 },
  { ds: 16.5, side: -0.74, along: 1.0, across: 0.4 },
  { ds: 27, side: 0.72, along: 1.2, across: 0.45 },
];
const POTHOLE_DEPTH = 0.04;

export interface GroundSample {
  readonly x: number;
  readonly z: number;
  readonly y: number;
  /** 0 on bare gravel, 1 on turf. */
  readonly turf: number;
  /** 0 dry, 1 wet. */
  readonly wet: number;
}

/** Datum of the hero ground: the terrain as authored, before the trench is cut under the mesh. */
function datum(x: number, z: number, s: number, side: number): number {
  const h = terrainHeightAt(x, z);
  return z < rimZ(x) ? h + trackTrench({ s, side }) : h;
}

/** The track surface before any pothole: datum, ruts, crown and grain. */
function trackSurface(s: number, side: number) {
  const [x, z] = trackPoint(s, side);
  const a = Math.abs(side);
  const base = datum(x, z, s, side);
  const core = 1 - smoothstep(1.35, 1.95, a + 0.25 * fbm2(s / 3, side, 2, 771));
  // Two wheel ruts and a crown between them; the ruts wander and vary in depth.
  const wander = 0.09 * fbm2(s / 5, 3.1, 2, 773);
  const rutAt = (c: number) => Math.exp(-(((side - c - wander) / 0.2) ** 2));
  const depth = 0.05 + 0.035 * (fbm2(s / 4, 9.7, 2, 775) * 0.5 + 0.5);
  const rut = Math.max(rutAt(-0.74), rutAt(0.74));
  const crown = 0.035 * Math.exp(-(((side - wander) / 0.32) ** 2));
  const micro = fbm2(x * 5, z * 5, 3, 777) * 0.012 + fbm2(x * 1.3, z * 1.3, 2, 779) * 0.02;
  const y = base + core * (crown - rut * depth) + micro * (0.5 + 0.5 * core) + 0.02;
  return { x, z, y, a, core, rut, wander };
}

/**
 * Water level of each pothole: just under the ground round its rim,
 * so the water is brim-full and level with the track. Set lower, the rim stands proud,
 * the low sun puts the bowl in shadow and the puddle reads as a black pit.
 */
const PUDDLE_LEVELS: readonly number[] = POTHOLES.map((p) => {
  const rim: number[] = [];
  for (let k = 0; k < 24; k++) {
    const a = (k / 24) * Math.PI * 2;
    rim.push(trackSurface(STAND_S + p.ds + Math.cos(a) * p.along * 1.15, p.side + Math.sin(a) * p.across * 1.15).y);
  }
  // A rut can cut one side lower; the mud lip below builds that side up, so the level
  // follows most of the rim rather than its lowest point.
  rim.sort((u, v) => u - v);
  return (rim[Math.floor(rim.length * 0.6)] as number) - 0.006;
});

/** The hero ground at track station `s`, `side` metres right of the centre line. */
export function groundAt(s: number, side: number): GroundSample {
  const { x, z, y: surface, a, core, rut, wander } = trackSurface(s, side);
  let y = surface;
  // The ruts are compacted, darker and damp: two clear wheel lines.
  let wet = core * rut * 0.6;
  for (const [i, p] of POTHOLES.entries()) {
    const da = (s - STAND_S - p.ds) / p.along;
    if (Math.abs(da) > 1.9) continue;
    const dc = (side - p.side) / p.across;
    // A ragged outline, so no puddle is an ellipse.
    const r = Math.hypot(da, dc) * (1 + 0.22 * fbm2(da * 2.1 + p.ds, dc * 2.1, 2, 781));
    if (r > 1.9) continue;
    const level = PUDDLE_LEVELS[i] as number;
    const bowl = level - 0.01 - POTHOLE_DEPTH * (1 - Math.min(1, r) ** 2);
    const inside = 1 - smoothstep(0.85, 1.05, r);
    // A low lip of mud keeps the water in where the track falls away.
    const lip = level + 0.008;
    y = mix(y, bowl, inside);
    if (r >= 0.95 && r < 1.6) y = Math.max(y, mix(lip, y, smoothstep(1.2, 1.6, r)));
    wet = Math.max(wet, 1 - smoothstep(0.9, 1.6, r));
  }
  // Outside the trench the mesh runs down into the terrain.
  y -= 0.75 * smoothstep(TRENCH.inner + 0.2, TRENCH.outer, a);
  const strip = Math.exp(-(((side - wander) / 0.3) ** 2)) * (0.45 + 0.55 * (fbm2(s / 2.2, 1.7, 2, 783) * 0.5 + 0.5));
  const turf = clamp01(Math.max(1 - core, strip * 0.9) - rut * 0.6);
  return { x, z, y, turf, wet };
}

/** Rows along the track and columns across it: fine by the camera, coarser with distance. */
function groundGrid(): { rows: number[]; cols: number[] } {
  const rows: number[] = [];
  const s0 = STAND_S - TRENCH.lead + 0.5;
  for (let s = s0; s < TRACK_LENGTH - 3; ) {
    rows.push(s);
    const ds = s - STAND_S;
    s += ds < -1 ? 0.3 : ds < 15 ? 0.09 : ds < 30 ? 0.2 : ds < 50 ? 0.4 : 0.8;
  }
  const cols: number[] = [];
  for (let c = -TRENCH.outer; c <= TRENCH.outer + 1e-6; ) {
    cols.push(c);
    c += Math.abs(c + 0.05) < 2.2 ? 0.075 : Math.abs(c + 0.15) < 3.6 ? 0.18 : 0.38;
  }
  return { rows, cols };
}

/** The hero ground mesh: one grid over the track, its verges and the top of the shoulder. */
export function ground(): Buffers {
  const out = buffers();
  const { rows, cols } = groundGrid();
  const nr = rows.length;
  const nc = cols.length;
  const pos = new Float64Array(nr * nc * 3);
  for (let j = 0; j < nr; j++)
    for (let i = 0; i < nc; i++) {
      const g = groundAt(rows[j] as number, cols[i] as number);
      const k = (j * nc + i) * 3;
      pos[k] = g.x;
      pos[k + 1] = g.y;
      pos[k + 2] = g.z;
      // Dry gravel is the texture itself; turf and wet are tints of it.
      // Cool grey: the low sun is orange, and the concept's gravel still reads grey under it.
      const dry: V3 = [0.82, 0.86, 0.93];
      const tw = g.turf;
      const turf: V3 = [0.5, 0.62, 0.3];
      const w = g.wet * (1 - tw);
      // Wet ground is brown mud: darker, and warmer than the grey gravel.
      const c: V3 = [mix(dry[0], turf[0], tw) * (1 - 0.36 * w), mix(dry[1], turf[1], tw) * (1 - 0.43 * w), mix(dry[2], turf[2], tw) * (1 - 0.56 * w)];
      out.color.push(c[0], c[1], c[2], 1);
    }
  const P = (j: number, i: number): V3 => {
    const k = (Math.max(0, Math.min(nr - 1, j)) * nc + Math.max(0, Math.min(nc - 1, i))) * 3;
    return [pos[k] as number, pos[k + 1] as number, pos[k + 2] as number];
  };
  for (let j = 0; j < nr; j++)
    for (let i = 0; i < nc; i++) {
      const p = P(j, i);
      const n = unit(cross(sub(P(j, i + 1), P(j, i - 1)), sub(P(j + 1, i), P(j - 1, i))));
      const up: V3 = n[1] < 0 ? [-n[0], -n[1], -n[2]] : n;
      out.position.push(...rel(p[0], p[1], p[2]));
      out.normal.push(...up);
      out.uv.push(p[0], p[2]);
    }
  for (let j = 0; j + 1 < nr; j++)
    for (let i = 0; i + 1 < nc; i++) {
      const a = j * nc + i;
      const b = a + nc;
      // Wound so the front faces up: rows advance along the track, columns to its right.
      out.indices.push(a, a + 1, b, a + 1, b + 1, b);
    }
  return out;
}

/** Still water in the potholes: one flat fan each, cropped by the ground it lies in. */
export function puddles(): Buffers {
  const out = buffers();
  for (const p of POTHOLES) {
    const s = STAND_S + p.ds;
    const [cx, cz] = trackPoint(s, p.side);
    const [tx, tz] = trackTangent(s);
    const y = PUDDLE_LEVELS[POTHOLES.indexOf(p)] as number;
    const ring: V3[] = [];
    for (let k = 0; k < 20; k++) {
      const a = (k / 20) * Math.PI * 2;
      const al = Math.cos(a) * p.along * 1.22;
      const ac = Math.sin(a) * p.across * 1.22;
      ring.push(rel(cx + tx * al - tz * ac, y, cz + tz * al + tx * ac));
    }
    face(out, ring, [0, 1, 0]);
  }
  return out;
}

// ---- fence -------------------------------------------------------------------------------

export interface FencePost {
  readonly s: number;
  readonly base: V3;
  readonly axis: V3;
  readonly height: number;
}
/** Posts of the fence, from behind the camera to the dam. Each leans a little; a few lean a lot. */
export const FENCE_POSTS: readonly FencePost[] = (() => {
  const posts: FencePost[] = [];
  let k = 0;
  for (let s = STAND_S - 7.2; s < TRACK_LENGTH - 0.5; s += FENCE.post, k++) {
    const g = groundAt(s, FENCE.side);
    const hard = hash2(k, 1, 4401) > 0.8 ? 2.6 : 1;
    const lx = (hash2(k, 2, 4401) - 0.5) * 0.11 * hard;
    const lz = (hash2(k, 3, 4401) - 0.3) * 0.13 * hard;
    posts.push({ s, base: [g.x, g.y, g.z], axis: unit([lx, 1, lz]), height: FENCE.height * (0.93 + 0.14 * hash2(k, 4, 4401)) });
  }
  return posts;
})();

const ST = STATION;
const HL = ST.length / 2;
const HD = ST.depth / 2;

// ---- river ------------------------------------------------------------------------------

/** White water down the river's course: a ribbon just above the water, torn by its texture. */
export function rapids(): Buffers {
  const out = buffers();
  const pts = RIVER_POINTS;
  let v = 0;
  const rows: { l: V3; r: V3; v: number }[] = [];
  for (let i = 0; i + 1 < pts.length; i++) {
    const a = pts[i] as readonly [number, number, number];
    const b = pts[i + 1] as readonly [number, number, number];
    const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const steps = Math.max(1, Math.round(length / 4));
    for (let k = i === 0 ? 0 : 1; k <= steps; k++) {
      const t = k / steps;
      const x = mix(a[0], b[0], t);
      const z = mix(a[1], b[1], t);
      const half = Math.min(13, mix(a[2], b[2], t)) * 0.97;
      const dx = (b[0] - a[0]) / length;
      const dz = (b[1] - a[1]) / length;
      const y = RIVER.waterY + 0.07;
      rows.push({ l: rel(x - dz * half, y, z + dx * half), r: rel(x + dz * half, y, z - dx * half), v: v + (length * t) / 18 });
    }
    v += length / 18;
  }
  rows.forEach((row, i) => {
    for (const [p, u] of [[row.l, 0], [row.r, 1]] as const) {
      out.position.push(...p);
      out.normal.push(0, 1, 0);
      out.uv.push(u, row.v);
      out.color.push(1, 1, 1, 1);
    }
    if (i > 0) {
      const k = i * 2;
      out.indices.push(k - 2, k, k - 1, k - 1, k, k + 1);
    }
  });
  return out;
}

/**
 * Foam round each stone standing in the river (approach-scatter.ts `RIVER_STONES`): a quad on
 * the water from just upstream of the stone to several radii downstream, along the flow.
 * The wake texture puts the stone at (0.5, 0.2).
 */
export function wakes(stones: readonly (readonly number[])[], flow: (x: number, z: number) => readonly [number, number]): Buffers {
  const out = buffers();
  stones.forEach((s, k) => {
    const [x, , z, scale] = s as [number, number, number, number];
    const [fx, fz] = flow(x, z);
    // Across the flow, to its right.
    const ax = -fz;
    const az = fx;
    const radius = scale * 1.15;
    const half = radius * 1.2;
    const back = radius * 1.2;
    const ahead = radius * 4.8;
    // Stacked a hair apart so overlapping wakes do not fight.
    const y = RIVER.waterY + 0.06 + (k % 7) * 0.006;
    const base = out.position.length / 3;
    for (const [along, across, u, v] of [[-back, -half, 0, 0], [-back, half, 1, 0], [ahead, half, 1, 1], [ahead, -half, 0, 1]] as const) {
      out.position.push(...rel(x + fx * along + ax * across, y, z + fz * along + az * across));
      out.normal.push(0, 1, 0);
      out.uv.push(u, v);
      out.color.push(1, 1, 1, 1);
    }
    // Upward-facing either way round: the material draws both sides.
    out.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  });
  return out;
}

// ---- ivy and shrubs ----------------------------------------------------------------------

/** One leafy card: a quad centred at `c`, `size` across, facing `n`, turned by `roll`. */
function card(out: Buffers, c: V3, n: V3, size: number, roll: number, shadeNormal: V3, tint: V3): void {
  const helper: V3 = Math.abs(n[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  const u0 = unit(cross(helper, n));
  const v0 = cross(n, u0);
  const cr = Math.cos(roll);
  const sr = Math.sin(roll);
  const u: V3 = [u0[0] * cr + v0[0] * sr, u0[1] * cr + v0[1] * sr, u0[2] * cr + v0[2] * sr];
  const v: V3 = [v0[0] * cr - u0[0] * sr, v0[1] * cr - u0[1] * sr, v0[2] * cr - u0[2] * sr];
  const base = out.position.length / 3;
  const h = size / 2;
  for (const [a, b] of [[-1, -1], [1, -1], [1, 1], [-1, 1]] as const) {
    out.position.push(c[0] + (u[0] * a + v[0] * b) * h, c[1] + (u[1] * a + v[1] * b) * h, c[2] + (u[2] * a + v[2] * b) * h);
    out.normal.push(...shadeNormal);
    out.uv.push(a * 0.5 + 0.5, b * 0.5 + 0.5);
    out.color.push(tint[0], tint[1], tint[2], 1);
  }
  out.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
}

/**
 * Ivy over a rectangle of a wall: `origin` is its lower corner, `u` runs along it, `n` is
 * the wall's outward normal. `cover(a, b)` in [0, 1] says how thick the growth is there.
 */
export function ivyOn(
  out: Buffers,
  origin: V3,
  u: V3,
  n: V3,
  width: number,
  height: number,
  cover: (a: number, b: number) => number,
  seed: number,
  step = 0.2,
): void {
  const nu = Math.ceil(width / step);
  const nv = Math.ceil(height / step);
  for (let j = 0; j < nv; j++)
    for (let i = 0; i < nu; i++) {
      const r = (salt: number) => hash2(i, j, seed + salt);
      const a = (i + r(1)) * step;
      const b = (j + r(2)) * step;
      const k = cover(a, b);
      // Round 38: only where the growth is thick: thin cover left single big leaves floating
      // on the wall (the dark sprites of shot 1).
      if (k < 0.3 || r(3) > k) continue;
      // Round 41: a mat with depth (0.02 to 0.12 m before read as a flat decal): thick growth
      // stands up to 0.3 m proud, and near the top it hangs out over the oversailing roof edge.
      const top = smoothstep(height - 1.6, height - 0.1, b);
      const off = 0.02 + r(4) * 0.26 * k * k + top * (0.12 + 0.2 * r(11));
      const c: V3 = [origin[0] + u[0] * a + n[0] * off, origin[1] + b, origin[2] + u[2] * a + n[2] * off];
      // Leaves tip outward and downward a little, each its own way.
      const tilt = unit([n[0] + u[0] * (r(5) - 0.5) * 1.1, 0.25 + (r(6) - 0.5) * 0.9, n[2] + u[2] * (r(5) - 0.5) * 1.1]);
      const g = 0.62 + 0.38 * r(7);
      card(out, c, tilt, 0.16 + r(8) * 0.14, r(9) * 6.28, unit([n[0], 0.55, n[2]]), [g * (0.9 + 0.2 * r(10)), g, g * 0.85]);
    }
}

/** Ivy on the station, in the station's frame: down from the roof and up the corners. */
export function stationIvy(): Buffers {
  const out = buffers();
  const H = ST.height;
  const drape = (seed: number, reach: number) => (a: number, b: number) => {
    const edge = fbm2(a * 0.45 + seed, 0.5, 3, 5401) * 0.5 + 0.5;
    // Round 38: the drape breaks into hanging strands, each its own length (was one ragged sheet).
    const strand = smoothstep(0.35, 0.7, fbm2(a * 3.2 + seed, 2.5, 2, 5409) * 0.5 + 0.5);
    const depth = reach * (0.12 + 0.35 * edge + 0.6 * strand * edge);
    return clamp01((b - (H - depth)) / 0.8) * (0.55 + 0.45 * (fbm2(a * 1.3, b * 1.3, 2, 5403 + seed) * 0.5 + 0.5));
  };
  const climb = (centre: number, width: number, top: number, seed: number) => (a: number, b: number) => {
    const sway = centre + 0.5 * fbm2(b * 0.4, seed, 2, 5405);
    const half = width * (1 - 0.55 * (b / top)) * (0.7 + 0.5 * (fbm2(b * 0.9, seed + 3, 2, 5407) * 0.5 + 0.5));
    return b < top ? clamp01((half - Math.abs(a - sway)) / 0.5) * 0.8 : 0;
  };
  const both = (f: (a: number, b: number) => number, g: (a: number, b: number) => number) => (a: number, b: number) => Math.max(f(a, b), g(a, b));
  // Front (faces the track).
  // Round 38: smaller leaves, three times as many (step 0.11, was 0.2), in clumps.
  ivyOn(out, [-HL, 0, HD], [1, 0, 0], [0, 0, 1], ST.length, H + 0.3, both(drape(1, 2.6), both(climb(0.5, 1.5, 5.6, 1), climb(ST.length - 0.4, 1.3, 4.6, 2))), 5501, 0.11);
  // Near end (faces the camera).
  // The second climb moved off the door (a 5.6 covered it) to the corner beyond it.
  ivyOn(out, [-HL, 0, -HD], [0, 0, 1], [-1, 0, 0], ST.depth, H + 0.3, both(drape(7, 2.9), both(climb(0.3, 1.6, 6.2, 5), climb(ST.depth - 0.35, 0.8, 4.2, 6))), 5503, 0.11);
  return out;
}

/** A shrub: a leafy dome of cards about `height` tall, on a few bare stems. */
export function shrub(seed: number, height: number, width: number): { leaves: Buffers; wood: Buffers } {
  const leaves = buffers();
  const wood = buffers();
  const count = 150;
  for (let i = 0; i < count; i++) {
    const r = (salt: number) => hash2(i, salt, seed);
    const th = r(1) * Math.PI * 2;
    const phi = Math.acos(1 - r(2) * 1.15);
    const lump = 0.75 + 0.5 * (fbm2(Math.cos(th) * 1.5 + seed, phi * 2, 2, seed + 31) * 0.5 + 0.5);
    const rad = (0.55 + 0.45 * r(3) ** 0.5) * lump;
    const d: V3 = [Math.sin(phi) * Math.cos(th), Math.cos(phi), Math.sin(phi) * Math.sin(th)];
    const c: V3 = [d[0] * rad * width * 0.5, 0.12 * height + d[1] * rad * height * 0.82, d[2] * rad * width * 0.5];
    const n = unit([d[0] + (r(4) - 0.5) * 0.9, d[1] * 0.6 + 0.35 + (r(5) - 0.5) * 0.6, d[2] + (r(6) - 0.5) * 0.9]);
    // Darker inside and low down.
    const g = (0.45 + 0.55 * rad) * (0.7 + 0.3 * r(7)) * (0.6 + 0.4 * clamp01(c[1] / height));
    card(leaves, c, n, width * (0.26 + 0.2 * r(8)), r(9) * 6.28, unit([d[0], d[1] + 0.6, d[2]]), [g, g, g]);
  }
  for (let k = 0; k < 5; k++) {
    const a = (k / 5) * 6.28 + hash2(k, 1, seed + 7);
    tube(wood, [Math.cos(a) * 0.05, -0.1, Math.sin(a) * 0.05], [Math.cos(a) * width * 0.25, height * 0.6, Math.sin(a) * width * 0.25], 0.018, 0.008, 5);
  }
  return { leaves, wood };
}

// ---- grass and flowers -------------------------------------------------------------------

/** A tuft of summer grass about `height` tall: curved blades from one root, green to straw. */
export function tuft(seed: number, blades: number, height: number, spread: number): Buffers {
  const out = buffers();
  for (let k = 0; k < blades; k++) {
    const r = (salt: number) => hash2(k, salt, seed);
    const yaw = r(1) * Math.PI * 2;
    const lean = 0.15 + r(2) ** 1.5 * 1.15;
    const length = height * (0.45 + r(3) * 0.75);
    const width = (0.004 + r(4) * 0.0045) * (0.8 + height);
    const root: V2 = [(r(5) - 0.5) * spread, (r(6) - 0.5) * spread];
    const dx = Math.cos(yaw);
    const dz = Math.sin(yaw);
    const segments = 4;
    const base = out.position.length / 3;
    const straw = r(7) > 0.7 ? 0.6 + 0.4 * r(8) : r(8) * 0.35;
    for (let i = 0; i <= segments; i++) {
      const t = i / segments;
      const bend = lean * t * t;
      const along = Math.sin(bend) * length * t;
      const up = Math.cos(bend * 0.8) * length * t;
      const w = width * (1 - t * 0.88);
      const px = root[0] + dx * along;
      const pz = root[1] + dz * along;
      for (const s of [-1, 1]) {
        out.position.push(px - dz * w * s, up, pz + dx * w * s);
        out.normal.push(...unit([dx * 0.3, 1, dz * 0.3]));
        out.uv.push(s * 0.5 + 0.5, t);
        // Dark at the root, where blades shade each other; green, or straw toward the tip.
        const lit = 0.3 + 0.7 * t;
        const green: V3 = [0.075 + 0.07 * t, 0.15 + 0.09 * t, 0.028 + 0.012 * t];
        const dry: V3 = [0.3, 0.26, 0.11];
        const m = straw * smoothstep(0.15, 0.9, t);
        out.color.push(mix(green[0], dry[0], m) * lit, mix(green[1], dry[1], m) * lit, mix(green[2], dry[2], m) * lit, 1);
      }
    }
    for (let i = 0; i < segments; i++) {
      const a = base + i * 2;
      out.indices.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
    }
  }
  return out;
}

/** A flat coloured quad strip from `a` to `b`, `w` wide at `a`, pointed at `b`. */
function blade(out: Buffers, a: V3, b: V3, w: number, colour: V3, tipColour: V3 = colour): void {
  const d = unit(sub(b, a));
  const side = unit(cross(d, Math.abs(d[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0]));
  const mid: V3 = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2];
  const base = out.position.length / 3;
  const pts: readonly V3[] = [a, [mid[0] + side[0] * w, mid[1] + side[1] * w, mid[2] + side[2] * w], b, [mid[0] - side[0] * w, mid[1] - side[1] * w, mid[2] - side[2] * w]];
  pts.forEach((p, i) => {
    out.position.push(...p);
    out.normal.push(...unit([d[0] * 0.2, 1, d[2] * 0.2]));
    out.uv.push(i & 1, i >> 1);
    const c = i === 2 ? tipColour : colour;
    out.color.push(c[0], c[1], c[2], 1);
  });
  out.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
}

/** Fireweed: a tall leafy stem with a spire of magenta flowers, buds at the tip. */
export function fireweed(seed: number, height: number): Buffers {
  const out = buffers();
  const r = (k: number, salt: number) => hash2(k, salt, seed);
  const lean: V3 = [(r(0, 1) - 0.5) * 0.22, 1, (r(0, 2) - 0.5) * 0.22];
  const at = (t: number): V3 => [lean[0] * height * t * t, height * t, lean[2] * height * t * t];
  tube(out, at(0), at(0.5), 0.006, 0.0045, 5);
  tube(out, at(0.5), at(1), 0.0045, 0.002, 5);
  for (let i = 0; i < out.color.length; i += 4) {
    out.color[i] = 0.16;
    out.color[i + 1] = 0.13;
    out.color[i + 2] = 0.07;
  }
  // Willow-like leaves up the lower two thirds.
  for (let k = 0; k < 22; k++) {
    const t = 0.06 + (k / 22) * 0.56;
    const a = k * 2.4 + r(k, 3);
    const p = at(t);
    const l = 0.11 * (0.7 + 0.5 * r(k, 4)) * (1 - 0.4 * t);
    const g = 0.7 + 0.3 * r(k, 5);
    blade(out, p, [p[0] + Math.cos(a) * l, p[1] + l * (0.25 - 0.5 * r(k, 6)), p[2] + Math.sin(a) * l], 0.012, [0.07 * g, 0.14 * g, 0.03 * g], [0.11 * g, 0.19 * g, 0.04 * g]);
  }
  // The spire: open flowers below, buds above.
  for (let k = 0; k < 46; k++) {
    const u = k / 46;
    const t = 0.62 + u * 0.38;
    const a = k * 2.4 + r(k, 7) * 0.8;
    const p = at(t);
    const open = 1 - smoothstep(0.55, 0.9, u);
    const l = mix(0.012, 0.034, open) * (0.8 + 0.4 * r(k, 8));
    // Muted purple-pink, as fireweed reads in low sun; buds a duller wine.
    const c: V3 = open > 0.3 ? [0.3 + 0.08 * r(k, 9), 0.1 + 0.035 * r(k, 10), 0.3 + 0.08 * r(k, 11)] : [0.17, 0.075, 0.13];
    const tip: V3 = [c[0] * 1.15, c[1] * 1.25 + 0.02, c[2] * 1.15];
    const q: V3 = [p[0] + Math.cos(a) * l, p[1] + l * 0.5, p[2] + Math.sin(a) * l];
    blade(out, p, q, l * 0.55, c, tip);
    blade(out, p, [p[0] + Math.cos(a + 1.3) * l, p[1] + l * 0.2, p[2] + Math.sin(a + 1.3) * l], l * 0.5, c, tip);
  }
  return out;
}

/** A small clump of low flowers: `colour` petals round a yellow eye on thin stalks. */
export function posy(seed: number, colour: V3, height: number): Buffers {
  const out = buffers();
  for (let k = 0; k < 7; k++) {
    const r = (salt: number) => hash2(k, salt, seed);
    const root: V3 = [(r(1) - 0.5) * 0.24, 0, (r(2) - 0.5) * 0.24];
    const h = height * (0.6 + 0.6 * r(3));
    const top: V3 = [root[0] + (r(4) - 0.5) * 0.1, h, root[2] + (r(5) - 0.5) * 0.1];
    blade(out, root, top, 0.004, [0.08, 0.14, 0.03]);
    for (let p = 0; p < 6; p++) {
      const a = (p / 6) * 6.28;
      blade(out, top, [top[0] + Math.cos(a) * 0.022, top[1] + 0.006, top[2] + Math.sin(a) * 0.022], 0.008, colour);
    }
    blade(out, [top[0] - 0.006, top[1] + 0.004, top[2]], [top[0] + 0.006, top[1] + 0.004, top[2]], 0.006, [0.8, 0.6, 0.06]);
  }
  return out;
}

// ---- boulders ----------------------------------------------------------------------------

function noise3(x: number, y: number, z: number, seed: number): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const iz = Math.floor(z);
  const s = (t: number) => t * t * (3 - 2 * t);
  const fx = s(x - ix);
  const fy = s(y - iy);
  const fz = s(z - iz);
  const at = (i: number, j: number, k: number) => hash2(ix + i + (iz + k) * 57, iy + j + (iz + k) * 131, seed);
  const plane = (k: number) => mix(mix(at(0, 0, k), at(1, 0, k), fx), mix(at(0, 1, k), at(1, 1, k), fx), fy);
  return mix(plane(0), plane(1), fz) * 2 - 1;
}
function fbm3(p: V3, octaves: number, seed: number): number {
  let sum = 0;
  let amp = 0.5;
  let f = 1;
  for (let o = 0; o < octaves; o++) {
    sum += amp * noise3(p[0] * f, p[1] * f, p[2] * f, seed + o * 17);
    amp *= 0.5;
    f *= 2.03;
  }
  return sum;
}

/**
 * A boulder about one metre in radius with a coat of moss where rain and litter settle:
 * the moss is its own shell just proud of the rock, on the faces that look up.
 */
export function boulder(seed: number): { rock: Buffers; moss: Buffers } {
  const rock = buffers();
  const mossy = buffers();
  // Fine enough that the near boulders of shot 1 do not facet (56 x 30 read as cut planes).
  const nu = 112;
  const nv = 60;
  const squash: V3 = [1 + hash2(seed, 1) * 0.5, 0.62 + hash2(seed, 2) * 0.35, 1 + hash2(seed, 3) * 0.45];
  const at = (u: number, v: number): V3 => {
    const theta = u * Math.PI * 2;
    const phi = v * Math.PI;
    const d: V3 = [Math.sin(phi) * Math.cos(theta), Math.cos(phi), Math.sin(phi) * Math.sin(theta)];
    const lumps = fbm3([d[0] * 1.25 + seed, d[1] * 1.25, d[2] * 1.25], 4, seed);
    // Planes cut into the lump: fractured rock, not a pebble.
    const cut = Math.abs(noise3(d[0] * 2.6, d[1] * 2.6 + seed, d[2] * 2.6, seed + 9));
    const fine = fbm3([d[0] * 7, d[1] * 7, d[2] * 7], 3, seed + 21) * 0.065;
    const rad = 1 + lumps * 0.5 - cut * 0.26 + fine;
    return [d[0] * rad * squash[0], Math.max(d[1] * rad * squash[1], -0.3), d[2] * rad * squash[2]];
  };
  const P: V3[] = [];
  const N: V3[] = [];
  const e = 2e-3;
  for (let j = 0; j <= nv; j++)
    for (let i = 0; i <= nu; i++) {
      const u = i / nu;
      // Stay off the poles: a parametric normal vanishes there and would shade as NaN.
      const v = Math.min(1 - 1e-3, Math.max(1e-3, j / nv));
      const p = at(u, v);
      let n = cross(sub(at(u, Math.min(1, v + e)), at(u, Math.max(0, v - e))), sub(at(u + e, v), at(u - e, v)));
      if (Math.hypot(n[0], n[1], n[2]) < 1e-10) n = [p[0], p[1] + (v < 0.5 ? 1 : -1), p[2]];
      n = unit(n);
      // Outward: a clamped underside can flip the cross product.
      if (n[0] * p[0] + n[1] * (v < 0.5 ? 1 : -1) * 0.2 + n[2] * p[2] < 0 && Math.abs(n[1]) < 0.9) n = [-n[0], -n[1], -n[2]];
      P.push(p);
      N.push(n);
    }
  const row = nu + 1;
  // Moss grows only where a face looks nearly straight up, in patches: the flanks stay bare granite. Its shell rises through the rock where the
  // cover is positive and dives under it elsewhere, so a patch ends in a soft irregular line.
  const cover = P.map((p, k) => (N[k] as V3)[1] - 0.56 + 0.38 * fbm3([p[0] * 1.6 + seed, p[1] * 1.6, p[2] * 1.6], 3, seed + 51) + 0.12 * fbm3([p[0] * 7, p[1] * 7, p[2] * 7], 2, seed + 53));
  const emit = (out: Buffers, lift: (k: number) => number, colour: (p: V3, n: V3) => V3): void => {
    for (let k = 0; k < P.length; k++) {
      const p = P[k] as V3;
      const n = N[k] as V3;
      const l = lift(k);
      out.position.push(p[0] + n[0] * l, p[1] + n[1] * l, p[2] + n[2] * l);
      out.normal.push(...n);
      out.uv.push(p[0] + p[1] * 0.5, p[2] + p[1] * 0.5);
      out.color.push(...colour(p, n), 1);
    }
  };
  emit(rock, () => 0, (p) => {
    const g = 0.5 + 0.5 * clamp01((p[1] + 0.3) / 0.9);
    return [g, g, g];
  });
  // Moss as cushions, not paint: inside a patch the shell swells in small lumps.
  const cushion = P.map((p) => 0.5 + 0.5 * fbm3([p[0] * 9 + seed, p[1] * 9, p[2] * 9], 3, seed + 57));
  emit(mossy, (k) => Math.max(-0.05, Math.min(0.03, (cover[k] as number) * 0.3)) + 0.035 * (cushion[k] as number) * clamp01((cover[k] as number) * 6), (p, n) => {
    const g = 0.45 + 0.4 * clamp01(n[1]) + 0.3 * fbm3([p[0] * 5, p[1] * 5, p[2] * 5], 3, seed + 41);
    return [g, g, g * 0.9];
  });
  for (let j = 0; j < nv; j++)
    for (let i = 0; i < nu; i++) {
      const a = j * row + i;
      const c = a + row;
      rock.indices.push(a, a + 1, c, a + 1, c + 1, c);
      const most = Math.max(cover[a] as number, cover[a + 1] as number, cover[c] as number, cover[c + 1] as number);
      if (most > -0.12 && (P[a] as V3)[1] > -0.1) mossy.indices.push(a, a + 1, c, a + 1, c + 1, c);
    }
  return { rock, moss: mossy };
}

/** The track's half width, re-exported for scatter rules. */
export const TRACK_HALF = TRACK.halfWidth;
export { trackNear };

/**
 * A loose stone for the track, about one unit across: each seed its own build, from a flat
 * slab to a blocky cobble, fractured by a few planes so no two read as the same shell.
 * Pale weathered granite; only the buried underside darkens.
 */
export function pebble(seed: number): Buffers {
  const out = buffers();
  const nu = 20;
  const nv = 12;
  const flat = hash2(seed, 2);
  const squash: V3 = [0.8 + hash2(seed, 1) * 0.7, 0.5 + flat * 0.5, 0.7 + hash2(seed, 3) * 0.5];
  // A few fracture planes: |dot(d, n)| beyond a depth is cut away.
  const planes: [V3, number][] = [];
  for (let k = 0; k < 4; k++) {
    const a = hash2(seed, 10 + k) * Math.PI * 2;
    const b = (hash2(seed, 20 + k) - 0.5) * 2.2;
    planes.push([[Math.cos(a) * Math.cos(b), Math.sin(b), Math.sin(a) * Math.cos(b)], 0.62 + hash2(seed, 30 + k) * 0.3]);
  }
  const at = (u: number, v: number): V3 => {
    const theta = u * Math.PI * 2;
    const phi = v * Math.PI;
    const d: V3 = [Math.sin(phi) * Math.cos(theta), Math.cos(phi), Math.sin(phi) * Math.sin(theta)];
    let rad = 1 + fbm3([d[0] * 1.4 + seed, d[1] * 1.4, d[2] * 1.4], 3, seed) * 0.28;
    for (const [n, depth] of planes) {
      const c = d[0] * n[0] + d[1] * n[1] + d[2] * n[2];
      if (c > 0.05) rad = Math.min(rad, depth / c);
    }
    return [d[0] * rad * squash[0], Math.max(d[1] * rad * squash[1], -0.18), d[2] * rad * squash[2]];
  };
  const tone = 0.82 + hash2(seed, 5) * 0.18;
  const warm = hash2(seed, 6) * 0.06;
  const e = 2e-3;
  for (let j = 0; j <= nv; j++)
    for (let i = 0; i <= nu; i++) {
      const u = i / nu;
      const v = Math.min(1 - 1e-3, Math.max(1e-3, j / nv));
      const p = at(u, v);
      let n = cross(sub(at(u, Math.min(1, v + e)), at(u, Math.max(0, v - e))), sub(at(u + e, v), at(u - e, v)));
      if (Math.hypot(n[0], n[1], n[2]) < 1e-10) n = [p[0], p[1] + (v < 0.5 ? 1 : -1), p[2]];
      n = unit(n);
      if (n[0] * p[0] + n[1] * (v < 0.5 ? 1 : -1) * 0.2 + n[2] * p[2] < 0 && Math.abs(n[1]) < 0.9) n = [-n[0], -n[1], -n[2]];
      out.position.push(...p);
      out.normal.push(...n);
      out.uv.push(p[0] + p[1] * 0.5, p[2] + p[1] * 0.5);
      const g = tone * (0.55 + 0.45 * clamp01((p[1] + 0.15) / 0.35));
      out.color.push(g * (1 + warm), g, g * (1 - warm), 1);
    }
  const row = nu + 1;
  for (let j = 0; j < nv; j++)
    for (let i = 0; i < nu; i++) {
      const a = j * row + i;
      const c = a + row;
      out.indices.push(a, a + 1, c, a + 1, c + 1, c);
    }
  return out;
}
