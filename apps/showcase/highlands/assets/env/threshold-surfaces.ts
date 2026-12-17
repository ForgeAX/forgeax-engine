// Surface recipes for the portal of shot 2. Each is a pure function of a position in
// metres on the surface it belongs to, so stains, moss, the stencil and the wear sit where
// the geometry puts their causes: below the lamp and the clamps, along the pour joints,
// up from the ground, on the door's edges and around its rivets.
import { normalFromHeight, textureFrom } from '@forgeax/engine/modeling';
import type { Asset } from '@forgeax/engine/types';
import { clamp01, fbm2, hash2, mix, smoothstep, worley2 } from './noise.ts';

type Rgb = [number, number, number];
const gauss = (x: number) => Math.exp(-x * x);
const lerp3 = (a: Rgb, b: Rgb, t: number): Rgb => [mix(a[0], b[0], t), mix(a[1], b[1], t), mix(a[2], b[2], t)];
const frac = (v: number) => v - Math.floor(v);
const n01 = (x: number, y: number, octaves: number, seed: number) => fbm2(x, y, octaves, seed) * 0.5 + 0.5;
/**
 * Fractal value noise in [0, 1]: four hashes per octave and no trigonometry, about five
 * times cheaper than gradient noise. Used for the fine layers, where its lattice bias is
 * below a texel; the broad masks keep gradient noise.
 */
function v01(x: number, y: number, octaves: number, seed: number): number {
  let sum = 0;
  let amp = 0.5;
  let norm = 0;
  for (let o = 0; o < octaves; o++) {
    const ix = Math.floor(x);
    const iy = Math.floor(y);
    const fx = x - ix;
    const fy = y - iy;
    const sx = fx * fx * (3 - 2 * fx);
    const sy = fy * fy * (3 - 2 * fy);
    const s = seed + o * 131;
    const a = hash2(ix, iy, s);
    const b = hash2(ix + 1, iy, s);
    const c = hash2(ix, iy + 1, s);
    const d = hash2(ix + 1, iy + 1, s);
    sum += amp * (a + (b - a) * sx + (c + (d - c) * sx - a - (b - a) * sx) * sy);
    norm += amp;
    amp *= 0.5;
    x = x * 2 + 17.3;
    y = y * 2 + 9.1;
  }
  // Stretch toward the spread of gradient fbm so thresholds transfer.
  return clamp01((sum / norm - 0.5) * 1.5 + 0.5);
}

export interface Texel {
  /** Linear albedo. */
  c: Rgb;
  /** Relief in arbitrary units; the normal map is its gradient. */
  h: number;
  rough: number;
  metal: number;
}

/** Bake a recipe over a rectangle of metres into albedo, normal and roughness/metal maps. */
export function bake(
  key: string,
  width: number,
  height: number,
  at: (u: number, v: number) => Texel,
  relief: number,
): Record<string, Asset> {
  const n = width * height;
  const rgb = new Float32Array(n * 3);
  const h = new Float32Array(n);
  const rm = new Float32Array(n * 2);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const t = at((x + 0.5) / width, (y + 0.5) / height);
      const i = y * width + x;
      rgb[i * 3] = t.c[0];
      rgb[i * 3 + 1] = t.c[1];
      rgb[i * 3 + 2] = t.c[2];
      h[i] = t.h;
      rm[i * 2] = t.rough;
      rm[i * 2 + 1] = t.metal;
    }
  const cx = (x: number) => Math.max(0, Math.min(width - 1, x));
  const cy = (y: number) => Math.max(0, Math.min(height - 1, y));
  return {
    [`texture/${key}/albedo`]: textureFrom(
      width,
      height,
      (x, y) => {
        const i = (y * width + x) * 3;
        return [rgb[i] ?? 0, rgb[i + 1] ?? 0, rgb[i + 2] ?? 0, 1];
      },
      { colorSpace: 'srgb' },
    ).unwrap(),
    [`texture/${key}/normal`]: normalFromHeight(width, height, (x, y) => h[cy(y) * width + cx(x)] ?? 0, relief).unwrap(),
    // glTF packing: roughness in green, metallic in blue.
    [`texture/${key}/orm`]: textureFrom(width, height, (x, y) => {
      const i = (y * width + x) * 2;
      return [1, rm[i] ?? 1, rm[i + 1] ?? 0, 1];
    }).unwrap(),
  };
}

// ---- board-formed concrete -------------------------------------------------------------

const BOARD = 0.14;
const LIFT = BOARD * 9;

/** Signed distance to a rounded rectangle centred at (cx, cy) with half sizes (hx, hy). */
function roundRect(x: number, y: number, cx: number, cy: number, hx: number, hy: number, r: number): number {
  const dx = Math.abs(x - cx) - (hx - r);
  const dy = Math.abs(y - cy) - (hy - r);
  return Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0) - r;
}

/** Signed distance to a box from (x0, y0) to (x1, y1). */
const boxDistance = (x: number, y: number, x0: number, y0: number, x1: number, y1: number) =>
  roundRect(x, y, (x0 + x1) / 2, (y0 + y1) / 2, (x1 - x0) / 2, (y1 - y0) / 2, 0);

/**
 * Stencil glyphs as signed distances (metres, negative inside) in a 0.3 m by 0.5 m cell,
 * x to the right as the wall is seen and y up. A cut stencil keeps its counters with
 * bridges: the 0 is broken top and bottom, the 3 where its tongue meets the bowls.
 */
function stencil(digit: 0 | 3, x: number, y: number): number {
  const stroke = 0.068;
  if (digit === 0) {
    const ring = Math.max(roundRect(x, y, 0.15, 0.25, 0.15, 0.25, 0.12), -roundRect(x, y, 0.15, 0.25, 0.15 - stroke, 0.25 - stroke, 0.12 - stroke * 0.7));
    return Math.max(ring, -boxDistance(x, y, 0.137, -1, 0.163, 2));
  }
  // 3: two bowls stacked, the lower one a little wider, both open to the left. Each bowl is a
  // ring kept right of its own centre, plus the straight runs to the left at its ends.
  const bowl = (cy: number, hy: number, cx: number, topFrom: number, footFrom: number) => {
    const ring = Math.max(roundRect(x, y, cx, cy, 0.3 - cx, hy, hy * 0.95), -roundRect(x, y, cx, cy, 0.3 - cx - stroke, hy - stroke, Math.max(0.01, hy * 0.95 - stroke)));
    const right = Math.max(ring, cx - x);
    const top = boxDistance(x, y, topFrom, cy + hy - stroke, cx, cy + hy);
    const foot = boxDistance(x, y, footFrom, cy - hy, cx, cy - hy + stroke);
    return Math.min(right, top, foot);
  };
  // The upper bowl is narrower; the inner runs stop short so the middle is a tongue.
  const upper = bowl(0.374, 0.126, 0.13, 0.012, 0.09);
  const lower = bowl(0.13, 0.13, 0.14, 0.09, 0.012);
  let d = Math.min(upper, lower);
  // Bridges: a gap where the tongue joins the bowls, and one through each bowl's back.
  d = Math.max(d, -boxDistance(x, y, 0.19, 0.2, 0.212, 0.3));
  d = Math.max(d, -boxDistance(x, y, 0.12, 0.47, 0.138, 0.52), -boxDistance(x, y, 0.13, -0.02, 0.148, 0.03));
  return d;
}

export interface WallFeatures {
  /** Door opening: z range and top, metres in wall coordinates (y up from the walkway). */
  readonly door: { z0: number; z1: number; top: number };
  /** Rust sources: [z, y, strength]. Stains run down from each. */
  readonly drips: readonly (readonly [number, number, number])[];
  /** Horizontal fixings: [y, z0, z1]. Dirt gathers on and below them. */
  readonly runs: readonly (readonly [number, number, number])[];
  /** Lower-left corner of the stencilled number, or undefined for none. */
  readonly stencil?: readonly [number, number];
  /**
   * Lichen colonies: [z, y, radius, hue (0 pale grey-green, 1 yellow-green), aspect,
   * turn (radians), lobing (0 smooth, 1 deeply lobed)].
   */
  readonly lichen: readonly (readonly [number, number, number, number, number, number, number])[];
}

/** A scalar field of metres. */
export type Field = (x: number, y: number) => number;

/**
 * Sample slow fields once on a coarse grid over a rectangle and read them back bilinearly.
 * The broad masks of a recipe (body tone, damp, moss) change over decimetres; evaluating
 * their noise at every texel of a 2048 map is most of a bake.
 */
export function cacheFields<K extends string>(
  fields: Readonly<Record<K, Field>>,
  rect: { x0: number; x1: number; y0: number; y1: number },
  n: number,
): Record<K, Field> {
  const out = {} as Record<K, Field>;
  for (const key of Object.keys(fields) as K[]) {
    const fn = fields[key];
    const grid = new Float32Array((n + 1) * (n + 1));
    for (let j = 0; j <= n; j++)
      for (let i = 0; i <= n; i++) grid[j * (n + 1) + i] = fn(rect.x0 + ((rect.x1 - rect.x0) * i) / n, rect.y0 + ((rect.y1 - rect.y0) * j) / n);
    out[key] = (x, y) => {
      const u = clamp01((x - rect.x0) / (rect.x1 - rect.x0)) * n;
      const v = clamp01((y - rect.y0) / (rect.y1 - rect.y0)) * n;
      const i = Math.min(n - 1, Math.floor(u));
      const j = Math.min(n - 1, Math.floor(v));
      const fu = u - i;
      const fv = v - j;
      const k = j * (n + 1) + i;
      const a = (grid[k] ?? 0) + ((grid[k + 1] ?? 0) - (grid[k] ?? 0)) * fu;
      const b = (grid[k + n + 1] ?? 0) + ((grid[k + n + 2] ?? 0) - (grid[k + n + 1] ?? 0)) * fu;
      return a + (b - a) * fv;
    };
  }
  return out;
}

/** The slow fields of the wall recipe, as functions of (z, y). */
export const wallFields = (seed = 0) => ({
  body: (z: number, y: number) => n01(z * 0.35, y * 0.35, 4, seed + 313),
  blotch: (z: number, y: number) => n01(z * 1.4 + 2, y * 1.1, 4, seed + 314),
  pore: (z: number, y: number) => n01(z * 1.3, y * 1.3, 3, seed + 307),
  spall: (z: number, y: number) => n01(z * 0.9 + 9, y * 0.9, 4, seed + 309),
  moss: (z: number, y: number) => n01(z * 1.1 + 4, y * 0.5, 4, seed + 329),
  wet: (z: number, y: number) => n01(z * 0.45 + 7, y * 0.16, 3, seed + 318),
  // How much of a pour joint shows along its length: lines that come and go, not stripes.
  joint: (z: number, y: number) => n01(z * 0.55 + 13, y * 0.9, 3, seed + 371),
  // Broad irregular stains: damp patches with a tide mark, leaching haze below joints.
  stain: (z: number, y: number) => n01(z * 0.42 + 21, y * 0.3, 4, seed + 373),
  leach: (z: number, y: number) => n01(z * 0.9 + 17, y * 0.45, 4, seed + 377),
  groove: (z: number, y: number) => n01(z * 1.3 + 31, y * 2.2, 2, seed + 381),
  waver: (z: number, y: number) => fbm2(z * 0.7 + 3, y * 0.5, 2, seed + 379),
});
export type WallFields = ReturnType<typeof wallFields>;
const WALL_DIRECT = wallFields();

/**
 * White efflorescence drips under a pour joint: lanes 5 cm apart, of which the leaching
 * stretches of the joint (`low.leach`) feed many and the rest a few; each drip starts at the
 * joint as a thin crust, runs down with its own wander, length and breaks, and tapers to a
 * point. Coverage in [0, 1].
 */
function efflorescence(z: number, y: number, liftRow: number, lift: number, low: WallFields, seed: number): number {
  const lane = Math.floor(z / 0.05);
  let cover = 0;
  // Round 45: varied runs, not a comb of short dashes under every lift (concept: clusters of
  // long white runs under a few leaching stretches, some a finger wide with a pale veil, some
  // hair-thin, the longest running on past the next joint). Picks follow the leach field
  // steeply, so most of the face has none; a drip can start one joint up.
  for (const up of [0, 1]) {
    const row = liftRow + up;
    const jointY = (row + 1) * LIFT;
    const below = (up + 1 - lift) * LIFT;
    for (const k of [lane - 1, lane, lane + 1]) {
      const rowWeight = jointY < 1.5 ? 0.45 : jointY > 2.2 && jointY < 3.3 ? 1.35 : 1;
      const leach = smoothstep(0.42, 0.68, low.leach(k * 0.05, jointY)) * rowWeight;
      const pick = hash2(k, row, seed + 421);
      if (pick > (0.025 + 0.8 * leach * leach) * (jointY < 1.5 ? 0.5 : 1)) continue;
      const length = 0.15 + hash2(k, row, seed + 423) ** 1.3 * (0.35 + 2.1 * leach);
      const b = below - hash2(k, row, seed + 425) * 0.04;
      if (b < -0.01 || b > length + 0.02) continue;
      const t = clamp01(b / length);
      const wander = fbm2(y * 2.6 + k * 1.7, k * 0.31 + row, 2, seed + 427) * 0.022 + Math.sin(y * 11 + k) * 0.002;
      const centre = (k + 0.5) * 0.05 + (hash2(k, row, seed + 429) - 0.5) * 0.03 + wander;
      const w0 = hash2(k, row, seed + 431);
      const width = (0.0025 + w0 * w0 * 0.022) * (1.15 - 0.8 * t) + 0.0015;
      const broken = smoothstep(0.12, 0.3, v01(y * 3.2 + k * 1.3, k * 0.7 + row, 2, seed + 433));
      const along = smoothstep(-0.01, 0.02, b) * smoothstep(1, 0.5, t) * (t < 0.2 ? 1 : broken);
      const core = gauss((z - centre) / width);
      const veil = gauss((z - centre) / (width * 3.5 + 0.01)) * 0.32 * smoothstep(0.004, 0.015, width);
      cover = Math.max(cover, Math.max(core, veil) * along * (0.5 + 0.5 * leach));
    }
  }
  // A thin crust along the leaching stretches of the joint itself.
  const below = (1 - lift) * LIFT;
  const jointY = (liftRow + 1) * LIFT;
  const crust = smoothstep(0.035, 0, below) * smoothstep(0.5, 0.72, low.leach(z, jointY)) * smoothstep(0.3, 0.6, v01(z * 30, liftRow, 2, seed + 435));
  return clamp01(Math.max(cover, crust * 0.8));
}

/** Water runoff source strength below horizontal runs and beside the doorway. */
function wallRunoffSource(z: number, y: number, f: WallFeatures, low: WallFields, baseSource: number): number {
  let source = baseSource;
  // Round 36: each stretch of the run wets its own length of wall below it; one length
  // for all ended the streaks in a ruled band (a "barcode" under the conduits).
  for (const [ry, z0, z1] of f.runs)
    if (y < ry && z > z0 && z < z1) source = Math.max(source, smoothstep(1.2 + 3.6 * low.blotch(z * 2.1 + 7, 1.7), 0.2, ry - y) * smoothstep(0.35, 0.65, low.blotch(z * 0.8, 3.3)));
  const side = Math.min(Math.abs(z - f.door.z0), Math.abs(z - f.door.z1));
  if (y < f.door.top + 0.6) source = Math.max(source, Math.exp(-((side / 0.45) ** 2)) * 0.9);
  return source;
}

/** Calcite seepage streaks below a single horizontal fixing run. */
function wallRunCalcite(z: number, y: number, ry: number, seed: number): number {
  const below = ry - y;
  // Seepage comes out in a few groups where the run leaks, not as a comb: lanes 9 cm
  // wide, each with its own start, length, wander and breaks.
  const lane = Math.floor(z / 0.09);
  let calcite = 0;
  for (const k of [lane - 1, lane, lane + 1]) {
    const pick = hash2(k, 5, seed + 351);
    // Most of the seepage is left of the door, under the junction box and the run, and
    // it clusters where the run leaks.
    const leakHere = smoothstep(0.42, 0.66, v01(k * 0.37, 1.3, 2, seed + 359));
    const share = (z < -0.9 ? 0.95 : 0.15) * leakHere;
    if (pick > share) continue;
    const start = hash2(k, 9, seed + 361) ** 2 * 0.7;
    // Round 38: to 1.4 m (was 2.7): the longest two ran as stray white lines down the wall.
    const length = 0.3 + hash2(k, 6, seed + 353) ** 1.2 * 1.1;
    const b = below - start;
    if (b < -0.03 || b > length + 0.03) continue;
    const wander = fbm2(y * 2.2 + k * 3.1, k, 2, seed + 363) * 0.03 + Math.sin(y * 9 + k) * 0.003;
    const centre = (k + 0.5) * 0.09 + (hash2(k, 7, seed + 355) - 0.5) * 0.06 + wander;
    const width = (0.01 + hash2(k, 8, seed + 357) * 0.022) * (0.6 + 0.8 * v01(y * 6 + k, k, 2, seed + 365)) * (1 + 0.6 * smoothstep(length - 0.06, length, b));
    // Broken runs: the film dries in places and the streak stops and starts.
    const broken = smoothstep(0.3, 0.45, v01(y * 3.5 + k * 1.7, k * 0.3, 3, seed + 367));
    const along = smoothstep(length + 0.02, length * 0.4, b) * smoothstep(-0.03, 0.04, b) * broken;
    calcite = Math.max(calcite, gauss((z - centre) / width) * along * (0.45 + 0.55 * pick / Math.max(share, 1e-3)));
  }
  return calcite;
}

/** Rust, grime and calcite stains shed from horizontal fixing runs and steel drip sources. */
function wallFixingStains(z: number, y: number, f: WallFeatures, runFine: number, seed: number): readonly [number, number, number] {
  let rust = 0;
  let grime = 0;
  let calcite = 0;
  for (const [ry, z0, z1] of f.runs) {
    if (z < z0 || z > z1 || y > ry + 0.05) continue;
    // Dirt runs down from the conduits in some lanes only, each its own length: in every
    // lane at one length it printed a ruled "barcode" band under the run (round 35).
    const dirtLane = Math.floor(z / 0.23);
    const dirtLen = 1 + hash2(dirtLane, 3, seed + 389) * 4;
    const dirtKeep = hash2(dirtLane, 4, seed + 389) < 0.4 ? 1 : 0.12;
    grime = Math.max(grime, smoothstep(dirtLen, 0, ry - y) * smoothstep(0.42, 0.62, runFine) * 0.8 * dirtKeep);
    // Calcite: water seeping past the fixings leaves white runs, a few centimetres apart,
    // each a narrow streak that wanders, thins and ends in a drip.
    calcite = Math.max(calcite, wallRunCalcite(z, y, ry, seed));
  }
  for (const [dz, dy, strength] of f.drips) {
    if (y > dy || Math.abs(z - dz) > 0.3) continue;
    const below = dy - y;
    const width = 0.02 + below * 0.03;
    const wander = Math.sin(y * 7 + dz * 13) * 0.012;
    const streak = gauss((z - dz - wander) / width) * smoothstep(1.5 * Math.abs(strength), 0, below);
    if (strength < 0) grime = Math.max(grime, streak * -strength);
    else rust = Math.max(rust, streak * strength);
  }
  return [rust, grime, calcite];
}

/** Green algae halo around the doorway opening. */
function applyDoorAlgae(c: Rgb, z: number, y: number, f: WallFeatures, mossClump: number, mossFine: number): Rgb {
  const dz = z < f.door.z0 ? f.door.z0 - z : z > f.door.z1 ? z - f.door.z1 : 0;
  const dy = Math.max(0, y - f.door.top);
  const near = Math.exp(-((Math.hypot(dz, dy) / 0.55) ** 2)) * smoothstep(0.35, 0.7, mossClump * 0.6 + mossFine * 0.4);
  return lerp3(c, [0.05, 0.075, 0.025], near * 0.75);
}

/** Lichen rosettes: pale crusts with ragged, merging edges. Mutates `texel` in place. */
function applyWallLichen(texel: Texel, z: number, y: number, lichen: WallFeatures['lichen'], mossFine: number, seed: number): void {
  for (const [lz, ly, radius, hue, aspect, turn, lobing] of lichen) {
    const dx0 = z - lz;
    const dy0 = y - ly;
    const reachOut = radius * 1.9 * Math.max(aspect, 1 / aspect);
    if (Math.abs(dx0) > reachOut || Math.abs(dy0) > reachOut) continue;
    // Each colony its own shape: stretched and turned, with its own count and depth of lobes,
    // and an edge broken by noise at two scales so neighbours merge raggedly.
    const ct = Math.cos(turn);
    const st = Math.sin(turn);
    const dx = (dx0 * ct + dy0 * st) / aspect;
    const dy = (-dx0 * st + dy0 * ct) * aspect;
    const angle = Math.atan2(dy, dx);
    // Round 40: foliose rosettes (concept: flower-like crusts of rounded lobes with deep
    // notches between them), not round splats: the radius dips sharply between lobes.
    const k = Math.round(7 + lobing * 6);
    const lobeWave = Math.abs(Math.cos((angle * k) / 2 + lz * 9));
    const notch = (0.1 + lobing * 0.2) * (1 - lobeWave ** 0.35);
    const lobes = notch + 0.03 * Math.sin(angle * (k * 2 + 1) + ly * 7);
    const ragged = fbm2(z * 16 + lz, y * 16 + ly, 3, seed + 337) * (0.12 + lobing * 0.12) + fbm2(z * 55, y * 55, 2, seed + 338) * 0.08;
    const d = Math.hypot(dx, dy) / radius + lobes + ragged;
    const cover = smoothstep(1, 0.96, d);
    if (cover <= 0) continue;
    // Crust with a paler lobed margin; areolae in the old middle, a few dark fruit. Small
    // young colonies have no cracked middle.
    const rim = smoothstep(0.5 - lobing * 0.2, 0.95, d);
    const cells = worley2(z * 70 + lz, y * 70, seed + 339);
    const old = smoothstep(0.03, 0.09, radius);
    const cracks = smoothstep(0.05, 0.0, cells.edge) * (1 - rim) * smoothstep(0.1, 0.4, 1 - d) * old;
    const fruit = smoothstep(0.22, 0.12, cells.d) * (cells.id > 0.82 ? 1 : 0) * (1 - rim) * old;
    // Hue from pale grey-green (0) through sage to yellow-green (1).
    // Round 40: warmer sage (under the blue dawn fill the grey-green crusts read cyan), and
    // each lobe ridged from the middle out, its tip paler.
    // Round 41: paler lobe margins over a darker middle, so each rosette reads as a form and
    // not a flat blot (concept: near-white grey-green lobes, shadowed between).
    // Round 44: pale green-white (round 43 reviews: blue-grey splotches under the dawn fill).
    const pale = lerp3([0.27, 0.32, 0.16], [0.7, 0.76, 0.47], rim * (0.6 + 0.4 * mossFine));
    const yellow = lerp3([0.17, 0.19, 0.07], [0.44, 0.46, 0.18], rim * (0.6 + 0.4 * mossFine));
    // Hue above 1: orange Xanthoria, a smaller crust of the same form.
    let tone = hue > 1.5 ? lerp3([0.26, 0.1, 0.02], [0.5, 0.24, 0.05], rim * (0.6 + 0.4 * mossFine)) : lerp3(pale, yellow, hue);
    const ridge = lobeWave ** 3 * smoothstep(0.25, 0.8, d);
    tone = lerp3(tone, [tone[0] * 0.62, tone[1] * 0.64, tone[2] * 0.6], (1 - lobeWave) * smoothstep(0.3, 0.9, d) * 0.7);
    tone = lerp3(tone, [0.1, 0.11, 0.075], cracks * 0.6);
    tone = lerp3(tone, [0.06, 0.05, 0.03], fruit * 0.8);
    texel.c = lerp3(texel.c, tone, cover * (0.8 + 0.15 * mossFine));
    texel.h += cover * (0.2 + rim * 0.1 + ridge * 0.14 - cracks * 0.12 + fruit * 0.05);
    texel.rough = mix(texel.rough, 0.98, cover);
  }
}

/** Stencilled wall number with weathering and chipped paint. Mutates `texel` in place. */
function applyWallStencil(
  texel: Texel, z: number, y: number, origin: readonly [number, number], groove: number, pit: number, run: number, seed: number,
): void {
  const sx = (z - origin[0]) / 0.84;
  const sy = (y - origin[1]) / 0.84;
  if (!(sy > -0.06 && sy < 0.56 && sx > -0.06 && sx < 0.76)) return;
  // Distance in metres to the nearer glyph: a crisp cut edge with a faint overspray.
  const d = Math.min(stencil(0, sx, sy), stencil(3, sx - 0.4, sy)) * 0.84;
  const paint = smoothstep(0.0025, -0.0025, d);
  const spray = smoothstep(0.022, 0, d) * (1 - paint) * smoothstep(0.45, 0.75, n01(z * 60, y * 60, 2, seed + 341));
  // Faded and flaked: the paint survives on the high ground of the boards, and is
  // washed thin where the water runs.
  const worn = smoothstep(0.3, 0.52, n01(z * 30, y * 30, 3, seed + 333) * 0.55 + n01(z * 4, y * 4, 2, seed + 335) * 0.45);
  // Round 40: chipped, with hard-edged flakes gone to bare concrete (concept), not only
  // a soft mottle.
  const flake = worley2(z * 26, y * 26, seed + 441);
  const chipped = flake.id < 0.32 ? smoothstep(0.62, 0.5, flake.d) : 0;
  const keep = paint * worn * (1 - chipped) * (1 - groove * 0.85) * (1 - pit) * (1 - run * 0.6) + spray * 0.25;
  texel.c = lerp3(texel.c, [0.5, 0.49, 0.45], clamp01(keep) * 0.78);
  texel.rough = mix(texel.rough, 0.7, clamp01(keep) * 0.5);
}

/** Old board-formed concrete at wall position (z along the wall, y up), in metres. */
export function boardConcrete(z: number, y: number, f: WallFeatures | undefined, seed = 0, low: WallFields = WALL_DIRECT): Texel {
  const row = Math.floor(y / BOARD);
  const fy = frac(y / BOARD);
  const rowHash = hash2(row, 7, seed + 301);
  // Boards: each sits a little proud or shy, with a groove between and grain along it.
  // Boards: the grooves faint and broken (strong regular grooves banded the whole face).
  // Round 41: the board lines read again (concept: a horizontal line every board across the
  // whole face): wider, darker and seldom gone, but still broken along their length.
  // Round 42: board marks, not siding (reviews): fainter and more often gone.
  const grooveKeep = smoothstep(0.4, 0.75, low.groove(z, y));
  // Round 44: the board-form seams read across the face (concept): seldom gone.
  const groove = gauss((Math.min(fy, 1 - fy) * BOARD) / (0.0045 + rowHash * 0.005)) * (0.5 + 0.5 * grooveKeep);
  const grain = v01(z * 2.2 + rowHash * 40, y * 70, 2, seed + 303) * 2 - 1;
  const jointAt = frac((z + rowHash * 7.3) / 2.4);
  const butt = gauss((Math.min(jointAt, 1 - jointAt) * 2.4) / 0.005);
  // Grain at 0.08 (14 mm along the height, metres along the board) aliased into long
  // horizontal streaks across the wall in the lamp's raking light (round 32 review).
  let h = 0.5 + (rowHash - 0.5) * 0.12 - groove * 0.16 - butt * 0.1 + grain * 0.02;
  // Pour joints: a ledge, honeycombing just under it. Each joint wanders a few centimetres
  // and shows only in stretches: an unbroken dark line every lift read as regular banding.
  const ly = y + low.waver(z, y) * 0.05;
  const lift = frac(ly / LIFT);
  const liftRow = Math.floor(ly / LIFT);
  const jointShow = smoothstep(0.38, 0.66, low.joint(z, liftRow * LIFT));
  const liftLine = gauss((Math.min(lift, 1 - lift) * LIFT) / (0.008 + 0.01 * jointShow)) * (0.15 + 0.85 * jointShow);
  const under = smoothstep(0.16, 0, (1 - lift) * LIFT) * (1 - liftLine);
  // A soft ledge: at 0.35 the joint read as a seam across the face at door height (round 32).
  h -= liftLine * 0.12;
  const fine = v01(z * 18, y * 18, 3, seed + 315);
  const pores = worley2(z * 55, y * 55, seed + 305);
  const poreMask = smoothstep(0.55, 0.78, low.pore(z, y)) * 0.8 + under * 0.35 + 0.03;
  const pit = smoothstep(0.26, 0.08, pores.d) * (pores.id < poreMask * 0.3 ? 1 : 0);
  h -= pit * 0.4;
  const spall = smoothstep(0.6, 0.68, low.spall(z, y)) * smoothstep(0.3, 0.7, fine);
  h -= spall * 0.3;
  // Form-tie holes: set out on a grid, but the carpenters drifted, some were plugged flush
  // with mortar and some never cut through, so only about half still read as holes.
  const ci = Math.floor(z / 1.2 + 0.5);
  const cj = Math.floor(y / (BOARD * 6) + 0.5);
  const tieHash = hash2(ci, cj, seed + 343);
  const tz = frac(z / 1.2 + 0.5) * 1.2 - 0.6 - (hash2(ci, cj, seed + 345) - 0.5) * 0.22;
  const ty = frac(y / (BOARD * 6) + 0.5) * BOARD * 6 - BOARD * 3 - (hash2(ci, cj, seed + 347) - 0.5) * 0.05;
  const tieR = 0.011 + hash2(ci, cj, seed + 349) * 0.012;
  const tieD = Math.hypot(tz, ty * 1.15);
  const tie = tieHash < 0.45 ? smoothstep(tieR, tieR * 0.6, tieD) : 0;
  const plug = tieHash >= 0.45 && tieHash < 0.7 ? smoothstep(tieR * 1.8, tieR * 1.3, tieD) : 0;
  h -= tie * 0.5 - plug * 0.03;

  // Colour: a grey body with warm and cool patches, board to board variation.
  const body = low.body(z, y);
  const blotch = low.blotch(z, y);
  // Round 36: a paler body (the concept's wall is mid-grey) with more board-to-board tone,
  // so the board form reads in tone and not only in the thin grooves.
  // Round 40: warmer and a step paler: under the blue dawn fill the wall read blue-grey (frame
  // rgb 45/51/68 against the concept's neutral 61/62/63).
  // Round 41: blotch 0.4 (was 0.3): the drier face right of the door keeps a mottle.
  // Round 45: paler and warmer again (0.15 / 0.137 / 0.115 to 0.42 / 0.39 / 0.33 before): the
  // face still rendered blue-purple (rgb 47 / 53 / 67 against the concept's pale grey 60 / 59 / 58).
  let c = lerp3([0.21, 0.185, 0.13], [0.58, 0.52, 0.36], clamp01(body * 0.5 + blotch * 0.4 + rowHash * 0.18 - 0.03));
  c = lerp3(c, [c[0] * 1.12, c[1] * 1.03, c[2] * 0.86], smoothstep(0.5, 0.75, blotch) * 0.5);
  c = lerp3(c, [c[0] * 0.7, c[1] * 0.7, c[2] * 0.7], fine * 0.6);
  c = lerp3(c, [0.3, 0.295, 0.27], spall * 0.5);
  let rough = 0.9;
  // Water running down the face: broad dark sheets with fine streaks inside them, each
  // starting at a pour joint and fading down.
  const sheet = low.wet(z, y);
  // Round 41: shorter, wider cells (z 14, y 0.55 before: 7 cm stripes two metres long tiled
  // the whole face as one stretched streak pattern).
  const runFine = v01(z * 9 + 0.4 * Math.sin(y * 2.3), y * 1.3, 3, seed + 319);
  const column = v01(z * 3.2 + liftRow * 5.1, liftRow * 1.7, 2, seed + 317);
  const fromJoint = smoothstep(LIFT * (0.5 + column * 1.6), 0, (1 - lift) * LIFT);
  // Widths from a hand to a metre: one narrow band of noise alone reads as a barcode.
  const runMid = v01(z * 3.1 + 11, y * 0.22, 3, seed + 320);
  // Algae streaks: dark bands from the top of the wall, broken by the board joints.
  // Round 34: the mid band at 0.32 made 30 cm columns 4 m tall, read as painted dark bars;
  // the fine streaks lead now, so a run is a sheaf of narrow drips.
  let run = smoothstep(0.5, 0.7, sheet * 0.5 + runMid * 0.16 + runFine * 0.34) * 0.85;
  // The water comes from somewhere: under the conduit run and the junction box, down both
  // sides of the door, and in a few broad irregular washes; elsewhere the face is drier, so
  // the streaks do not repeat across the whole wall.
  let source = smoothstep(0.42, 0.72, low.body(z * 0.55 + 3.1, y * 0.2));
  // Fixings shed dirt: below each horizontal run, and rust from each steel source.
  let rust = 0;
  let grime = 0;
  let calcite = 0;
  if (f !== undefined) {
    source = wallRunoffSource(z, y, f, low, source);
    [rust, grime, calcite] = wallFixingStains(z, y, f, runFine, seed);
  }
  // Round 41: dry away from a source (0.2 before): the streak field covered the whole face.
  run *= 0.04 + 0.96 * source;
  // Leaching from a pour joint only where the wall is wet anyway.
  const leak = smoothstep(0.5, 0.68, low.moss(z + 3.7, y * 0.3));
  run = Math.max(run, smoothstep(0.56, 0.74, column) * fromJoint * smoothstep(0.3, 0.55, runFine) * leak);
  run = Math.max(run, clamp01(grime));
  // Round 36: long black-green runs from the top of the wall to its foot (concept: broad
  // dark streaks down the whole face left of the door), each from a hand to most of a metre
  // wide, coming and going down their length.
  const zw = z + 0.12 * fbm2(y * 0.9, z * 0.3, 2, seed + 397);
  const laneOf = v01(zw * 0.85 + 5, 0.37, 3, seed + 391);
  const laneFine = v01(zw * 6 + 3, y * 0.08, 2, seed + 393);
  const laneAlong = smoothstep(0.22, 0.5, v01(zw * 0.85 + 5, y * 0.11 + 2, 2, seed + 395));
  // Round 39: heavier (concept: dark runoff down most of the face, right of the door too).
  const leftOfDoor = f !== undefined && z < f.door.z0 - 0.3 ? 1 : 0.6;
  // Round 45: 0.6 right of the door (0.92 before): the concept's face round the stencil is the
  // palest, drier concrete with fewer runs.
  // Round 40: torn into fine streaks a few centimetres wide inside each run (they read as
  // smooth blurred bands), and a little more of the face covered.
  // Round 41: torn at two widths and broken along their length (z 26, y 0.9 alone combed each
  // run into even 4 cm stripes); the run's own edge frays with a moss-speckled margin below.
  const streakFine = v01(z * 26 + 7 + 0.05 * Math.sin(y * 3), y * 2.2, 3, seed + 399) * 0.55 + v01(z * 8 + 3, y * 0.7, 2, seed + 398) * 0.45;
  // Round 42: heavier (0.36 to 0.56 before): more of the face under dark runs.
  // Round 44: denser (0.31 to 0.53 before). Round 45: back to 0.31 to 0.53: the concept's face is
  // pale grey between its dark runs.
  const longRun = smoothstep(0.31, 0.53, laneOf * 0.62 + laneFine * 0.38) * laneAlong * leftOfDoor * (0.5 + 0.5 * smoothstep(0.3, 0.62, streakFine));
  // Broad damp stains of a metre or more: darker inside, a faint pale tide mark at the edge
  // where the water dried, so the face is mottled at the scale it is seen from.
  const stainField = low.stain(z, y);
  const stainIn = smoothstep(0.5, 0.64, stainField);
  const tide = gauss((stainField - 0.5) / 0.018) * 0.6;
  c = lerp3(c, [c[0] * 0.55, c[1] * 0.56, c[2] * 0.54], stainIn * 0.75);
  c = lerp3(c, [0.36, 0.35, 0.32], tide * 0.35 * smoothstep(0.3, 0.6, fine));
  rough = mix(rough, 0.7, stainIn * 0.5);
  // Leaching: a pale lime haze below some stretches of joint, ragged and fading downward.
  const leachBelow = smoothstep(LIFT * (0.25 + 0.6 * low.leach(z + 5, y)), 0, (1 - lift) * LIFT);
  const leachHaze = smoothstep(0.6, 0.76, low.leach(z, y)) * leachBelow * smoothstep(0.25, 0.7, runFine * 0.6 + fine * 0.4);
  // Efflorescence: stronger white bloom under the joints (concept: pale crusts at the lifts).
  c = lerp3(c, [0.46, 0.46, 0.43], leachHaze * 0.55);
  // Runs darken the concrete under them rather than painting it black.
  c = lerp3(c, [c[0] * 0.4, c[1] * 0.43, c[2] * 0.38], run * 0.8);
  rough = mix(rough, 0.72, run * 0.7);
  c = lerp3(c, lerp3([0.022, 0.026, 0.018], [0.04, 0.05, 0.022], laneFine), longRun * 0.88);
  // Matt: glossy, the runs mirrored the bright dawn sky at this grazing view and vanished.
  rough = mix(rough, 0.85, longRun);
  // Lime leaching out of the joints: pale drips with hard tops and ragged tails.
  // Round 40: efflorescence as drips hanging from the pour joints (concept: rows of thin white
  // runs under a lift, each its own length, wandering and tapering to a point). The old lane
  // mask had a hard top at the joint and a hard foot, and printed pale rectangles (round 39
  // reviews: "a stray pale rectangle" right of the door).
  const lime = efflorescence(z, y, liftRow, lift, low, seed);
  c = lerp3(c, [0.6, 0.6, 0.56], lime * 0.92);
  h += lime * 0.06;
  rough = mix(rough, 0.75, lime);
  const white = clamp01(calcite) * smoothstep(0.25, 0.55, runFine + 0.2);
  // Round 38: lime film, short runs (was [0.62, 0.62, 0.58] at 0.95 down to 2.7 m: stray lines).
  c = lerp3(c, [0.55, 0.55, 0.51], white * 0.75);
  h += white * 0.08;
  rough = mix(rough, 0.6, white);
  // Algae and moss: in the damp runs, up from the ground and under the joints.
  const mossField = low.moss(z, y);
  const mossFine = v01(z * 28, y * 28, 3, seed + 331);
  const mossClump = v01(z * 6, y * 6, 3, seed + 361);
  // Damp at the foot, in the dark streaks, and along the pour-joint ledges where silt lodges.
  // Moss lodges in the pour-joint seams (concept: green lines along the lifts).
  const damp = smoothstep(1.1, 0, y) * 0.95 + run * 0.45 + liftLine * 0.65 * jointShow + under * 0.25 * jointShow + stainIn * 0.2;
  // Round 39: a ragged moss band along the foot (concept), up to about a metre.
  // Round 44: a taller band (0.55 + 0.6 before): the concept moss climbs most of a metre.
  const band = smoothstep(0.8 + 0.7 * mossClump, 0.05, y) * smoothstep(0.3, 0.55, mossFine * 0.6 + mossClump * 0.4);
  const moss = Math.max(band, smoothstep(0.52, 0.72, mossField * 0.45 + damp * 0.45 + mossClump * 0.2) * smoothstep(0.32, 0.6, mossFine * 0.5 + mossClump * 0.5 + damp * 0.2));
  c = lerp3(c, lerp3([0.04, 0.065, 0.014], [0.12, 0.17, 0.035], mossFine), moss * 0.88);
  h += moss * 0.14 * mossFine;
  rough = mix(rough, 0.97, moss);
  // Green algae round the door, where the hall breathes damp air out.
  if (f !== undefined) c = applyDoorAlgae(c, z, y, f, mossClump, mossFine);
  // Rust washed down from steel: brown, orange only at its core.
  const r = clamp01(rust);
  c = lerp3(c, [0.1, 0.045, 0.02], r * 0.7);
  c = lerp3(c, [0.2, 0.08, 0.025], smoothstep(0.6, 1, r) * 0.4);
  c = lerp3(c, [0.05, 0.03, 0.02], tie * 0.9);
  c = lerp3(c, [0.24, 0.23, 0.21], plug * 0.45);
  // Splash zone at the foot of the wall.
  const splash = smoothstep(0.45, 0, y) * (0.6 + 0.4 * fine);
  c = lerp3(c, [0.025, 0.027, 0.022], splash * 0.6);
  rough = mix(rough, 0.5, splash * 0.5);
  const texel: Texel = { c, h, rough, metal: 0 };
  if (f !== undefined) {
    applyWallLichen(texel, z, y, f.lichen, mossFine, seed);
    if (f.stencil !== undefined) applyWallStencil(texel, z, y, f.stencil, groove, pit, run, seed);
  }
  texel.c = lerp3(texel.c, [texel.c[0] * 0.35, texel.c[1] * 0.35, texel.c[2] * 0.35], clamp01(pit + groove * 0.34 + butt * 0.2 + liftLine * 0.3));
  // Round 45: the whole face a step warmer, stains and runs included: the dawn sky's fill is
  // about twice as blue as it is red, and the face rendered blue-purple (concept: pale grey).
  texel.c = [texel.c[0] * 1.1, texel.c[1], texel.c[2] * 0.85];
  return texel;
}

// ---- the wet apron ---------------------------------------------------------------------

export interface ApronFeatures {
  /** Middle of the door on the wall line (z). */
  readonly doorZ: number;
  /** Distance from the wall (metres) of a point: 0 at the wall. */
  readonly wall: (x: number, z: number) => number;
  /** Signed distance to the open edge of the slab: positive on the slab. */
  readonly edge: (x: number, z: number) => number;
}

/** The slow fields of the apron recipe, as functions of (x, z). */
export const apronFields = (seed = 0) => ({
  body: (x: number, z: number) => n01(x * 0.6, z * 0.6, 4, seed + 401),
  low: (x: number, z: number) => n01(x * 0.75 + 5, z * 0.75, 3, seed + 407),
  warp: (x: number, z: number) => fbm2(x * 2, z * 2, 2, seed + 409),
  broken: (x: number, z: number) => n01(x * 0.5, z * 0.5, 2, seed + 413),
  stain: (x: number, z: number) => n01(x * 0.85 + 3, z * 0.85, 3, seed + 417),
  damp: (x: number, z: number) => n01(x * 1.15, z * 1.15, 3, seed + 419),
  reach: (x: number, z: number) => n01(x * 2 + 11, z * 2, 2, seed + 423),
  wobble: (x: number, z: number) => fbm2(x, z, 2, seed + 421),
});
export type ApronFields = ReturnType<typeof apronFields>;
const APRON_DIRECT = apronFields();

/** Wet concrete paving at slab position (x, z) in metres. */
export function wetApron(x: number, z: number, f: ApronFeatures | undefined, seed = 0, slow: ApronFields = APRON_DIRECT): Texel {
  const body = slow.body(x, z);
  const fine = v01(x * 23, z * 23, 3, seed + 403);
  // Trowelled slab: shallow undulation and saw-cut joints on a grid square to the wall.
  const low = slow.low(x, z);
  const jx = frac(x / 2.4);
  const jz = frac((z + 0.7) / 2.4);
  const joint = Math.max(gauss((Math.min(jx, 1 - jx) * 2.4) / 0.006), gauss((Math.min(jz, 1 - jz) * 2.4) / 0.006));
  const grit = worley2(x * 60, z * 60, seed + 405);
  const stone = smoothstep(0.3, 0.12, grit.d) * (grit.id > 0.6 ? 1 : 0);
  let h = 0.5 + (low - 0.5) * 0.35 - joint * 0.12 + (fine - 0.5) * 0.08 + stone * 0.04;
  // Damp grey concrete: mid-grey body, blotched by old stains, with exposed aggregate.
  const stain = slow.stain(x, z);
  // Round 36: a step paler; the slab read dark and matte against the concept's wet grey.
  // Round 39: a step darker again (round 38 reviews: light beige and matte; concept: dark wet).
  // Round 45: paler and a little green-grey (0.05 / 0.05 / 0.048 to 0.12 / 0.117 / 0.11 before): out
  // of the lamp pool the slab rendered a dark purple-brown (concept: grey wet concrete, 59 / 55 / 53).
  let c = lerp3([0.075, 0.078, 0.068], [0.18, 0.18, 0.158], body * 0.65 + fine * 0.35);
  c = lerp3(c, [c[0] * 0.62, c[1] * 0.64, c[2] * 0.66], smoothstep(0.5, 0.75, stain) * 0.7);
  c = lerp3(c, [0.2, 0.195, 0.185], stone * 0.4);
  let wall = 9;
  let edge = 9;
  // The worn lane from the door toward the eye of shot 2 (about 6.7 m out and 3.7 m along):
  // a narrow damp sheen that draws the doorway light out into one long streak.
  let lane = 0;
  if (f !== undefined) {
    wall = f.wall(x, z);
    edge = f.edge(x, z);
    const wobble = slow.wobble(x, z) * 0.25;
    // Round 36: 0.45 (was 0.38) wide, so the doorway's light lies as a broader streak.
    lane = gauss((Math.abs(z - f.doorZ + x * 0.552 + wobble) / 1.6) / 0.45) * smoothstep(9, 0.4, wall);
  }
  // The whole slab is wet (no standing pools: they read as opaque black holes): one damp
  // gloss with a ripple of variation, so the lamp and the sky lie in it everywhere.
  const damp = smoothstep(0.2, 0.85, slow.damp(x, z) * 0.8 + fine * 0.2);
  // Under the camera's reflection cutoff (0.45) everywhere: rougher concrete falls back to
  // the bright painted sky and the whole slab glowed lavender; traced, it mirrors the dark wall.
  // Gloss varies in broad patches: wet films (0.1) where the lamp lies as a streak, damp
  // satin (0.3) between, where the lamps spread a soft warm sheen instead of a mirror.
  let rough = mix(0.26, 0.09, damp) + (fine - 0.5) * 0.05 + (low - 0.5) * 0.06 + stone * 0.02;
  c = lerp3(c, [c[0] * 0.72, c[1] * 0.72, c[2] * 0.74], 0.5 + damp * 0.3);
  // A wet film with a little texture, not a mirror: at 0.09 the lamp lay only as a short
  // patch at the bottom edge; at about 0.17 the glossy lobe draws it out into a long streak
  // from the door to the frame's foot (concept).
  // Round 39: 0.14 (was 0.17), with the lights' source size (engine e6c4f94d9c) the film
  // draws the doorway out into a long streak.
  rough = mix(rough, 0.14, lane * (0.75 + 0.25 * fine));
  c = lerp3(c, [c[0] * 0.6, c[1] * 0.6, c[2] * 0.62], lane * 0.7);
  // Round 36: shallow puddles strung along the lane and in the slab's low spots, where the
  // doorway and the lamp lie as bright patches (concept); only a film deep, so they are
  // dark glass, not holes, and they stay small.
  const pool = smoothstep(0.55, 0.64, v01(x * 1.3 + 3, z * 1.3, 3, seed + 431) * 0.7 + fine * 0.3) * clamp01(lane * 1.6 + 0.25) * smoothstep(0.25, 0.8, wall);
  rough = mix(rough, 0.04, pool);
  c = lerp3(c, [c[0] * 0.55, c[1] * 0.56, c[2] * 0.58], pool * 0.8);
  h -= pool * 0.06;
  // Moss and dirt against the wall and along the open edge.
  const mossNoise = v01(x * 11, z * 11, 3, seed + 415);
  const mossy = clamp01(smoothstep(0.5, 0, wall) * 0.9 + smoothstep(0.3, -0.1, edge) * 0.6);
  const moss = mossy * smoothstep(0.3, 0.65, mossNoise + mossy * 0.3);
  c = lerp3(c, lerp3([0.026, 0.04, 0.012], [0.075, 0.1, 0.028], fine), moss * 0.85);
  rough = mix(rough, 0.95, moss);
  h += moss * 0.08;
  // Hoar frost: a white rime along the open edge where the slab stays coldest, in ragged
  // tongues reaching in, and a light dusting on the dry crowns away from the lane.
  // Round 40: a band hugging the edge that feathers inward in fine crystals (round 39 reviews:
  // "white noise blotches"): narrower, its inner margin broken by a few-millimetre grain, no
  // dusting over the open slab.
  const reach = 0.16 + 0.34 * slow.reach(x, z);
  const crystals = v01(x * 140, z * 140, 2, seed + 437);
  // Round 42: the band broken into patches along the edge (it read as a clean bright lip).
  const patchy = smoothstep(0.32, 0.62, v01(x * 6 + 2, z * 6, 3, seed + 451));
  const rime = smoothstep(reach, 0.01, edge + (crystals - 0.5) * 0.08) * (0.55 + 0.45 * crystals) * (0.35 + 0.65 * patchy);
  const frost = clamp01(rime);
  // Round 42: a worn lip: the last few centimetres chipped, darker and dirtier, with moss in
  // the breaks (concept: an old concrete edge with grass over it, not a clean CG edge).
  const chip = smoothstep(0.09, 0.0, edge + (v01(x * 22, z * 22, 3, seed + 453) - 0.5) * 0.07);
  c = lerp3(c, [c[0] * 0.5, c[1] * 0.52, c[2] * 0.48], chip * 0.8);
  c = lerp3(c, [0.05, 0.07, 0.02], chip * smoothstep(0.5, 0.75, mossNoise) * 0.7);
  h -= chip * 0.12;
  rough = mix(rough, 0.9, chip);
  c = lerp3(c, [0.56, 0.59, 0.63], frost * 0.8);
  rough = mix(rough, 0.75, frost);
  h += frost * 0.04;
  // Joints hold dirt.
  c = lerp3(c, [0.03, 0.03, 0.028], joint * 0.6);
  return { c, h, rough: clamp01(rough), metal: 0 };
}


// ---- tiling steel for small parts ------------------------------------------------------

/**
 * Rusted steel pipe crusted with lichen, tiling every `period` cells: rails and posts. Rust in
 * blotches from dark scale to orange, the old paint gone but for a few flakes, and pale
 * grey-green lichen in round crusts of every size, thickest on the upper faces.
 */
export function railSteel(u: number, v: number, period: number): Texel {
  const p = period;
  const a = fbm2(u * p, v * p, 4, 601, p) * 0.5 + 0.5;
  const b = fbm2(u * p * 4, v * p * 4, 3, 603, p * 4) * 0.5 + 0.5;
  const flake = worley2(u * p * 5, v * p * 5, 605, p * 5);
  let c = lerp3(lerp3([0.045, 0.022, 0.013], [0.2, 0.085, 0.03], b), [0.3, 0.13, 0.045], smoothstep(0.55, 0.85, a) * 0.7);
  const paint = smoothstep(0.82, 0.86, a * 0.6 + flake.id * 0.4) * smoothstep(0.02, 0.06, flake.edge);
  const scale = smoothstep(0.0, 0.09, flake.edge);
  c = lerp3(c, [0.16, 0.16, 0.15], paint * 0.6);
  c = lerp3(c, [c[0] * 0.45, c[1] * 0.45, c[2] * 0.45], 1 - scale);
  // Lichen crusts: round colonies from a few millimetres to a few centimetres.
  const big = worley2(u * p * 3, v * p * 3, 611, p * 3);
  const small = worley2(u * p * 11, v * p * 11, 613, p * 11);
  const crust = Math.max(
    smoothstep(0.42, 0.3, big.d + (b - 0.5) * 0.25) * (big.id > 0.45 ? 1 : 0),
    smoothstep(0.38, 0.26, small.d + (b - 0.5) * 0.2) * (small.id > 0.55 ? 1 : 0),
  );
  const lichen = crust * smoothstep(0.55, 0.8, a + b * 0.3);
  c = lerp3(c, lerp3([0.16, 0.17, 0.13], [0.27, 0.29, 0.23], b), lichen * 0.8);
  // Round 43: a pale lichen crust over more of the pipe and hoar frost in the pits (concept:
  // the rail is crusted grey-white along its length, not only spotted).
  const crust2 = smoothstep(0.5, 0.36, worley2(u * p * 7, v * p * 7, 617, p * 7).d + (a - 0.5) * 0.4) * smoothstep(0.45, 0.7, b + a * 0.4);
  c = lerp3(c, lerp3([0.17, 0.19, 0.14], [0.3, 0.32, 0.26], a), crust2 * 0.35);
  const rime = smoothstep(0.7, 0.85, fbm2(u * p * 16, v * p * 16, 2, 619, p * 16) * 0.5 + 0.5) * (1 - scale * 0.5);
  c = lerp3(c, [0.55, 0.57, 0.6], rime * 0.18);
  const h = 0.35 + b * 0.2 + scale * 0.25 * flake.id + lichen * 0.25 + crust2 * 0.2 - smoothstep(0.3, 0.1, a) * 0.2;
  return { c, h, rough: mix(0.85, 0.95, Math.max(lichen, crust2)), metal: 0 };
}

/** Weathered galvanised steel, tiling: conduit, boxes, clamps. */
export function zincSteel(u: number, v: number, period: number): Texel {
  const p = period;
  const a = fbm2(u * p, v * p, 4, 701, p) * 0.5 + 0.5;
  const b = fbm2(u * p * 6, v * p * 6, 3, 703, p * 6) * 0.5 + 0.5;
  const spangle = worley2(u * p * 8, v * p * 8, 705, p * 8);
  let c = lerp3([0.12, 0.125, 0.125], [0.23, 0.235, 0.23], spangle.id * 0.5 + a * 0.5);
  const white = smoothstep(0.55, 0.75, b) * 0.4;
  c = lerp3(c, [0.36, 0.37, 0.36], white);
  const rust = smoothstep(0.6, 0.7, a * 0.65 + b * 0.35);
  c = lerp3(c, lerp3([0.09, 0.04, 0.018], [0.25, 0.1, 0.035], b), rust);
  return { c, h: 0.5 + b * 0.15 - rust * 0.15 * b, rough: mix(0.55, 0.9, Math.max(rust, white)), metal: mix(0.75, 0, Math.max(rust, white)) };
}

/** Dark fixture enamel over cast iron, tiling: the lamp body, hinges, the door frame. */
export function castIron(u: number, v: number, period: number): Texel {
  const p = period;
  const a = fbm2(u * p, v * p, 4, 801, p) * 0.5 + 0.5;
  const b = fbm2(u * p * 8, v * p * 8, 3, 803, p * 8) * 0.5 + 0.5;
  const rust = smoothstep(0.5, 0.62, a * 0.6 + b * 0.4);
  let c = lerp3([0.03, 0.04, 0.04], [0.065, 0.08, 0.08], b);
  c = lerp3(c, lerp3([0.07, 0.03, 0.014], [0.24, 0.1, 0.035], b), rust);
  return { c, h: 0.5 + (b - 0.5) * 0.3 - rust * 0.1, rough: mix(0.5, 0.9, rust), metal: 0 };
}

/**
 * Four dead leaves in a 2 x 2 atlas (threshold-parts.ts `leafCard` lays a cluster of them):
 * maple outlines with their own lobing, size and colour, from wet umber through brown to a
 * dull rust, with darker decay blotches, a few holes and pale veins. Alpha is coverage.
 * Round 40: one orange stamp repeated read as identical stickers (round 39 reviews).
 */
// Round 43: browner and more varied (the rust-orange pair read as uniform orange cut-outs under
// the lamp), a frost rime on the margins and veins of two of them (concept: some leaves frosted).
const LEAVES: readonly (readonly [lobes: number, depth: number, dark: Rgb, light: Rgb, holes: number, frost: number])[] = [
  // Round 45: brown, not orange (concept: dull brown maple leaves; the amber lamp already warms them).
  [5, 0.75, [0.04, 0.026, 0.018], [0.12, 0.078, 0.05], 0.1, 0.4],
  [5, 0.55, [0.055, 0.04, 0.026], [0.15, 0.105, 0.065], 0.25, 0],
  [3, 0.6, [0.025, 0.019, 0.013], [0.075, 0.05, 0.032], 0, 0.3],
  [5, 0.9, [0.06, 0.035, 0.02], [0.17, 0.095, 0.05], 0.15, 0],
];
export function leafTexture(size: number): Asset {
  const half = size / 2;
  return textureFrom(
    size,
    size,
    (x, y) => {
      const q = (x >= half ? 1 : 0) + (y >= half ? 2 : 0);
      const [lobes, depth, dark, light, holes, frost] = LEAVES[q] as (typeof LEAVES)[number];
      const u = ((x % half) + 0.5) / half - 0.5;
      const v = ((y % half) + 0.5) / half - 0.5;
      const angle = Math.atan2(u, -v);
      const radius = Math.hypot(u, v);
      const lobe = Math.abs(Math.sin((angle * lobes) / 2));
      const edge = fbm2(angle * 3 + q, q, 2, 905) * 0.02;
      const outline = 0.17 + 0.27 * (1 - depth + depth * lobe ** 0.7) * (0.72 + 0.28 * Math.cos(angle)) - 0.025 * Math.abs(Math.sin(angle * (lobes * 2 + 2.5))) + edge;
      const stem = Math.abs(u) < 0.012 && v > 0 && v < 0.48 ? 1 : 0;
      const blotch = fbm2(u * 9 + q * 3, v * 9, 3, 901) * 0.5 + 0.5;
      const decay = worley2(u * 7 + q, v * 7, 907);
      const hole = holes > 0 && decay.id < holes && decay.d < 0.28 ? 1 : 0;
      const inside = (radius < outline && hole === 0) || stem === 1 ? 1 : 0;
      const rib = gauss((Math.abs(Math.sin((angle * lobes) / 2 + Math.PI / 2)) * radius) / 0.01);
      let c = lerp3(dark, light, blotch);
      // Dark rot spreading in from the edge and round the holes.
      c = lerp3(c, [dark[0] * 0.6, dark[1] * 0.6, dark[2] * 0.6], smoothstep(0.75, 1, radius / outline) * 0.6 + smoothstep(0.45, 0.28, decay.d) * (decay.id < holes * 2 ? 0.5 : 0));
      c = lerp3(c, [light[0] * 1.25, light[1] * 1.15, light[2] * 1.05], rib * 0.45);
      // Wet: the sodden middle darker than the drying margin.
      c = lerp3(c, [c[0] * 0.6, c[1] * 0.6, c[2] * 0.62], smoothstep(0.6, 0.2, radius / outline) * (fbm2(u * 5 + q, v * 5, 2, 911) * 0.5 + 0.5) * 0.7);
      // Hoar frost along the margin and the ribs, in crystals.
      const rime = frost * Math.max(smoothstep(0.7, 0.98, radius / outline), rib * 0.6) * smoothstep(0.45, 0.7, fbm2(u * 40 + q, v * 40, 2, 913) * 0.5 + 0.5 + 0.15);
      c = lerp3(c, [0.3, 0.31, 0.33], clamp01(rime));
      return [c[0], c[1], c[2], inside];
    },
    { colorSpace: 'srgb', alphaCutoff: 0.5 },
  ).unwrap();
}

/** Expanded-metal mesh for the door window: diamond openings. Alpha is coverage. */
export function meshTexture(size: number): Asset {
  return textureFrom(
    size,
    size,
    (x, y) => {
      const u = (x + 0.5) / size;
      const v = (y + 0.5) / size;
      // Fewer, bolder diamonds: thin wires broke up into grain at the walkway's distance.
      const cells = 7;
      const a = Math.abs(frac((u + v * 0.62) * cells) - 0.5);
      const b = Math.abs(frac((u - v * 0.62) * cells) - 0.5);
      const wire = a < 0.13 || b < 0.13 ? 1 : 0;
      const t = fbm2(u * 20, v * 20, 2, 911) * 0.5 + 0.5;
      return [mix(0.05, 0.16, t), mix(0.035, 0.07, t), mix(0.025, 0.035, t), wire];
    },
    { colorSpace: 'srgb', alphaCutoff: 0.5 },
  ).unwrap();
}
