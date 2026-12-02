// The foliage atlas: one set of three maps shared by every conifer variant and LOD, so a
// forest is one material. Layout (atlas pixels, 2048 square, v down):
//
//   [0, 1024) x [0, 1024)       8 needle-spray tiles, 256 x 512 each (LOD0 cards)
//   [0, 1024) x [1024, 2048)    2 branch tiles, 512 x 1024 (LOD1 cards, baked from LOD0 branches)
//   [1024, 2048) x [0, 2048)    impostor views: 8 views x 128 wide, one 256-high row per variant
//
// Maps (linear floats until packed):
//   albedo  RGB base colour, A coverage (alpha-tested)
//   normal  tangent-space XYZ in [-1, 1]; +X toward +u, +Y toward +v (down the tile)
//   ormt    R occlusion, G roughness, B metalness, A diffuse-transmission weight
//
// Spray tiles are painted the way a texture artist renders a branch: twigs as tapered
// capsules and every needle as its own thin capsule, at 3x supersampling with a depth test,
// so the alpha is the silhouette of real needle clusters and the normal is the round of
// each needle and twig.
import { clamp01, fbm2, hash2, mix, noise2, rng, type Rng, smoothstep } from './conifer-math.ts';

export const ATLAS = 2048;

export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export type SprayKind = 'spruce-a' | 'spruce-b' | 'spruce-sparse' | 'tip' | 'comb' | 'fir' | 'dead' | 'fir-tip';
export const SPRAY_KINDS: readonly SprayKind[] = ['spruce-a', 'spruce-b', 'spruce-sparse', 'tip', 'comb', 'fir', 'dead', 'fir-tip'];
export const SPRAY = (kind: SprayKind): number => SPRAY_KINDS.indexOf(kind);

export const sprayRect = (tile: number): Rect => ({ x: (tile % 4) * 256, y: Math.floor(tile / 4) * 512, w: 256, h: 512 });
export const BRANCH_TILES = 2;
export const branchRect = (tile: number): Rect => ({ x: tile * 512, y: 1024, w: 512, h: 1024 });
export const IMPOSTOR_VIEWS = 8;
export const IMPOSTOR_ROWS = 8;
export const impostorRect = (variant: number, view: number): Rect => ({ x: 1024 + view * 128, y: variant * 256, w: 128, h: 256 });

/**
 * The crown-occlusion map (half the atlas resolution, same normalized coordinates, read on
 * UV set 1): the impostor region holds the baked occlusion of each view; a ramp strip in the
 * top-left corner (R = x / 511 along row 2) gives cards their per-vertex value.
 */
export const AO_SIZE = ATLAS / 2;
export function crownAoUv(ao: number): [number, number] {
  return [(0.5 + clamp01(ao) * 511) / AO_SIZE, 2.5 / AO_SIZE];
}
export const crownAoFromUv = (u: number): number => clamp01((u * AO_SIZE - 0.5) / 511);

/** Atlas UV of a point (u, v in [0, 1]) inside a rect, inset half a texel so mips do not bleed. */
export function rectUv(r: Rect, u: number, v: number): [number, number] {
  const x = r.x + 0.5 + u * (r.w - 1);
  const y = r.y + 0.5 + v * (r.h - 1);
  return [x / ATLAS, y / ATLAS];
}

export class AtlasMaps {
  readonly size: number;
  readonly albedo: Float32Array;
  readonly normal: Float32Array;
  readonly ormt: Float32Array;
  /** Crown occlusion, AO_SIZE square, one channel (see crownAoUv). */
  readonly ao: Float32Array;
  constructor(size = ATLAS) {
    this.ao = new Float32Array(AO_SIZE * AO_SIZE).fill(1);
    for (let y = 0; y < 6; y++) for (let x = 0; x < 512; x++) this.ao[y * AO_SIZE + x] = x / 511;
    this.size = size;
    this.albedo = new Float32Array(size * size * 4);
    this.normal = new Float32Array(size * size * 4);
    this.ormt = new Float32Array(size * size * 4);
    for (let i = 0; i < size * size; i++) {
      this.normal[i * 4 + 2] = 1;
      this.ormt[i * 4] = 1;
      this.ormt[i * 4 + 1] = 0.8;
    }
  }
  /** Nearest texel lookup at atlas UV; returns the texel index (times 4). */
  index(u: number, v: number): number {
    const x = Math.min(this.size - 1, Math.max(0, Math.floor(u * this.size)));
    const y = Math.min(this.size - 1, Math.max(0, Math.floor(v * this.size)));
    return (y * this.size + x) * 4;
  }
}

/**
 * A supersampled tile canvas with a depth test. Each sample keeps colour, the tangent-space
 * normal, occlusion, roughness and transmission of the nearest stroke.
 */
export class TileCanvas {
  readonly w: number;
  readonly h: number;
  readonly ss: number;
  readonly depth: Float32Array;
  readonly color: Float32Array;
  readonly nrm: Float32Array;
  readonly ormt: Float32Array;
  constructor(rect: Rect, ss: number) {
    this.ss = ss;
    this.w = rect.w * ss;
    this.h = rect.h * ss;
    const n = this.w * this.h;
    this.depth = new Float32Array(n).fill(-Infinity);
    this.color = new Float32Array(n * 3);
    this.nrm = new Float32Array(n * 3);
    this.ormt = new Float32Array(n * 4);
  }

  /**
   * A tapered capsule from (x0, y0) to (x1, y1) in tile units (0..1 across, 0..1 along),
   * radii in tile-width units. `z` is the stroke's height above the card; the round of
   * the capsule adds to it, so crossing needles occlude correctly.
   */
  capsule(
    x0: number, y0: number, x1: number, y1: number, r0: number, r1: number, z0: number, z1: number,
    color: readonly [number, number, number], ao: number, rough: number, trans: number, tilt = 0,
  ): void {
    const W = this.w;
    const H = this.h;
    // Tile coordinates to samples: x by width, y by height. Radii scale with the width.
    const ax = x0 * W, ay = y0 * H, bx = x1 * W, by = y1 * H;
    const ra = Math.max(0.55, r0 * W), rb = Math.max(0.45, r1 * W);
    const minX = Math.max(0, Math.floor(Math.min(ax, bx) - Math.max(ra, rb) - 1));
    const maxX = Math.min(W - 1, Math.ceil(Math.max(ax, bx) + Math.max(ra, rb) + 1));
    const minY = Math.max(0, Math.floor(Math.min(ay, by) - Math.max(ra, rb) - 1));
    const maxY = Math.min(H - 1, Math.ceil(Math.max(ay, by) + Math.max(ra, rb) + 1));
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy || 1e-9;
    const len = Math.sqrt(len2);
    const tx = dx / len, ty = dy / len;
    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        const px = x + 0.5 - ax, py = y + 0.5 - ay;
        const t = clamp01((px * dx + py * dy) / len2);
        const qx = px - dx * t, qy = py - dy * t;
        const d = Math.hypot(qx, qy);
        const r = ra + (rb - ra) * t;
        if (d > r) continue;
        const s = d / r;
        const bulge = Math.sqrt(Math.max(0, 1 - s * s));
        const z = z0 + (z1 - z0) * t + bulge * r * 0.002;
        const i = y * W + x;
        if (z <= (this.depth[i] as number)) continue;
        this.depth[i] = z;
        // Round cross-section: the normal turns across the stroke; `tilt` pitches it along.
        const nx = (qx / (d || 1)) * s * 0.85 + tx * tilt;
        const ny = (qy / (d || 1)) * s * 0.85 + ty * tilt;
        const nz = bulge + 0.15;
        const nl = Math.hypot(nx, ny, nz) || 1;
        this.nrm[i * 3] = nx / nl;
        this.nrm[i * 3 + 1] = ny / nl;
        this.nrm[i * 3 + 2] = nz / nl;
        // A little darker at the edge of the round: needles shade their own flanks.
        const edge = 0.82 + 0.18 * bulge;
        this.color[i * 3] = color[0] * edge;
        this.color[i * 3 + 1] = color[1] * edge;
        this.color[i * 3 + 2] = color[2] * edge;
        this.ormt[i * 4] = ao;
        this.ormt[i * 4 + 1] = rough;
        this.ormt[i * 4 + 2] = 0;
        this.ormt[i * 4 + 3] = trans;
      }
    }
  }

  /** Resolve the samples into the atlas rect: coverage to alpha, covered means to colour. */
  resolve(maps: AtlasMaps, rect: Rect): void {
    const ss = this.ss;
    const fill = [0, 0, 0];
    let filled = 0;
    for (let i = 0; i < this.w * this.h; i++)
      if ((this.depth[i] as number) > -Infinity) {
        fill[0] += this.color[i * 3] as number;
        fill[1] += this.color[i * 3 + 1] as number;
        fill[2] += this.color[i * 3 + 2] as number;
        filled++;
      }
    const mean = filled > 0 ? [fill[0] / filled, fill[1] / filled, fill[2] / filled] : [0.05, 0.08, 0.03];
    for (let y = 0; y < rect.h; y++)
      for (let x = 0; x < rect.w; x++) {
        let n = 0;
        const c = [0, 0, 0];
        const nn = [0, 0, 0];
        const o = [0, 0, 0, 0];
        for (let j = 0; j < ss; j++)
          for (let i = 0; i < ss; i++) {
            const s = (y * ss + j) * this.w + (x * ss + i);
            if ((this.depth[s] as number) === -Infinity) continue;
            n++;
            for (let k = 0; k < 3; k++) {
              c[k] = (c[k] as number) + (this.color[s * 3 + k] as number);
              nn[k] = (nn[k] as number) + (this.nrm[s * 3 + k] as number);
            }
            for (let k = 0; k < 4; k++) o[k] = (o[k] as number) + (this.ormt[s * 4 + k] as number);
          }
        const a = (rect.y + y) * maps.size + rect.x + x;
        if (n === 0) {
          maps.albedo.set([mean[0] as number, mean[1] as number, mean[2] as number, 0], a * 4);
          maps.normal.set([0, 0, 1, 1], a * 4);
          maps.ormt.set([0.7, 0.8, 0, 0.6], a * 4);
          continue;
        }
        const l = Math.hypot(nn[0] as number, nn[1] as number, nn[2] as number) || 1;
        maps.albedo.set([(c[0] as number) / n, (c[1] as number) / n, (c[2] as number) / n, n / (ss * ss)], a * 4);
        maps.normal.set([(nn[0] as number) / l, (nn[1] as number) / l, (nn[2] as number) / l, 1], a * 4);
        maps.ormt.set([(o[0] as number) / n, (o[1] as number) / n, (o[2] as number) / n, (o[3] as number) / n], a * 4);
      }
  }
}

// ---- needle sprays -----------------------------------------------------------------------

type C3 = readonly [number, number, number];
interface Palette {
  readonly old: C3;
  readonly young: C3;
  readonly twig: C3;
}
// Linear albedo. Mature spruce needles are about 0.04 / 0.075 / 0.03; this year's shoots
// at the tips are about twice as bright and yellower. The vertex colour and the light do
// the rest; keep these physical.
const SPRUCE: Palette = { old: [0.034, 0.066, 0.026], young: [0.14, 0.21, 0.05], twig: [0.11, 0.065, 0.038] };
const FIR: Palette = { old: [0.03, 0.062, 0.04], young: [0.075, 0.14, 0.07], twig: [0.1, 0.07, 0.045] };
const DEAD: Palette = { old: [0.16, 0.1, 0.055], young: [0.2, 0.14, 0.08], twig: [0.13, 0.11, 0.09] };

interface ShootStyle {
  readonly palette: Palette;
  /** Needle length as a fraction of tile width. */
  readonly needle: number;
  /** Needle half-width as a fraction of tile width. */
  readonly thick: number;
  /** Needles per unit of shoot length (tile width units). */
  readonly perLength: number;
  /** Angle of needles off the shoot, radians. */
  readonly angle: number;
  /** 0: needles all round (spruce bottle brush), 1: flat two-ranked (fir). */
  readonly flat: number;
  /** Probability a needle is present: thins sparse and dead sprays. */
  readonly keep: number;
  /** Fraction of a shoot (at its tip) carrying this year's light growth. */
  readonly youngTip: number;
}

const style = (palette: Palette, over: Partial<ShootStyle> = {}): ShootStyle => ({
  palette, needle: 0.075, thick: 0.0042, perLength: 190, angle: 0.75, flat: 0, keep: 1, youngTip: 0.3, ...over,
});

function traceShootSpine(
  r: Rng, x: number, y: number, dx: number, dy: number, len: number, level: number, steps: number,
): [number, number][] {
  const bend = r.jitter(0.9) * (level === 0 ? 0.35 : 1);
  let px = x, py = y;
  let ddx = dx, ddy = dy;
  const pts: [number, number][] = [[px, py]];
  for (let s = 1; s <= steps; s++) {
    const a = (bend * len) / steps;
    const ca = Math.cos(a), sa = Math.sin(a);
    [ddx, ddy] = [ddx * ca - ddy * sa, ddx * sa + ddy * ca];
    px += (ddx * len) / steps;
    py += (ddy * len) / steps;
    pts.push([px, py]);
  }
  return pts;
}

function paintTwig(
  c: TileCanvas, st: ShootStyle, aspect: number, pts: readonly [number, number][], steps: number, level: number, z: number, ao: number,
): void {
  const twigR = level === 0 ? 0.011 : level === 1 ? 0.0065 : 0.004;
  for (let s = 0; s < steps; s++) {
    const [ax, ay] = pts[s] as [number, number];
    const [bx, by] = pts[s + 1] as [number, number];
    const t0 = s / steps, t1 = (s + 1) / steps;
    c.capsule(ax, ay / aspect, bx, by / aspect, twigR * (1 - 0.6 * t0), twigR * (1 - 0.6 * t1), z, z, st.palette.twig, ao * 0.8, 0.85, 0.05);
  }
}

function paintShootNeedles(
  c: TileCanvas, r: Rng, st: ShootStyle, aspect: number, pts: readonly [number, number][], steps: number, len: number, level: number, z: number, ao: number,
): void {
  // Needles along the shoot. The spruce brush has them all round: seen from above some
  // point at the eye (short in projection), some lie flat to either side, some hang below.
  const count = Math.round(len * st.perLength);
  for (let i = 0; i < count; i++) {
    if (r() > st.keep) continue;
    const t = (i + r()) / count;
    const k = Math.min(steps - 1, Math.floor(t * steps));
    const [ax, ay] = pts[k] as [number, number];
    const [bx, by] = pts[k + 1] as [number, number];
    const f = t * steps - k;
    const qx = ax + (bx - ax) * f, qy = ay + (by - ay) * f;
    const tl = Math.hypot(bx - ax, by - ay) || 1;
    const tdx = (bx - ax) / tl, tdy = (by - ay) / tl;
    // Around the shoot: phi is the needle's azimuth about the twig; cos(phi) is its
    // sideways spread in the card plane, sin(phi) its height above or below.
    const phi = st.flat > 0.5 ? (r() < 0.5 ? 0 : Math.PI) + r.jitter(0.45) : r() * Math.PI * 2;
    const spread = Math.cos(phi);
    const up = Math.sin(phi);
    const ang = st.angle + r.jitter(0.22);
    const ca = Math.cos(ang), sa = Math.sin(ang) * spread;
    const ndx = tdx * ca - tdy * sa, ndy = tdx * sa + tdy * ca;
    // Shorter at the very tip and at the base of the shoot; foreshortened when it points up.
    const nl = st.needle * (0.55 + 0.45 * Math.sin(Math.PI * Math.min(1, 0.15 + t * 0.95))) * r.range(0.8, 1.15) * (0.45 + 0.55 * Math.abs(spread) + 0.15);
    const young = smoothstep(1 - st.youngTip, 1, t) * (level === 0 ? 0.7 : 1);
    const pal = st.palette;
    const tone = r.range(0.7, 1.3);
    const col: C3 = [mix(pal.old[0], pal.young[0], young) * tone, mix(pal.old[1], pal.young[1], young) * tone, mix(pal.old[2], pal.young[2], young) * tone];
    // Needles under the twig are in its shade.
    const shade = up < 0 ? 0.35 + 0.65 * (1 + up) : 1;
    const nz = z + up * 0.4;
    c.capsule(qx, qy / aspect, qx + ndx * nl, (qy + ndy * nl) / aspect, st.thick, st.thick * 0.35, nz, nz + up * 0.2,
      [col[0] * shade, col[1] * shade, col[2] * shade], ao * (0.78 + 0.22 * shade), 0.78 + r.jitter(0.06), 0.85 + 0.15 * young, up * 0.35);
  }
}

/**
 * One shoot: its twig, its needles and its side shoots, drawn recursively. Coordinates in
 * tile units with the aspect corrected: `y` is scaled by `aspect` (tile height / width) so
 * angles are true on the card.
 */
function shoot(
  c: TileCanvas, r: Rng, st: ShootStyle, aspect: number,
  x: number, y: number, dx: number, dy: number, len: number, level: number, maxLevel: number, z: number, ao: number,
): void {
  const steps = Math.max(2, Math.round(len * 40));
  const pts = traceShootSpine(r, x, y, dx, dy, len, level, steps);
  // Twig, tapering to the tip.
  paintTwig(c, st, aspect, pts, steps, level, z, ao);
  // Side shoots, alternating, shorter toward the tip.
  if (level < maxLevel) {
    const spacing = level === 0 ? 0.06 : 0.04;
    let side = r() < 0.5 ? -1 : 1;
    for (let t = spacing * r.range(0.6, 1.2); t < 0.88; t += spacing * r.range(0.75, 1.25)) {
      const k = Math.floor(t * steps);
      const [ax, ay] = pts[k] as [number, number];
      const [bx, by] = pts[Math.min(steps, k + 1)] as [number, number];
      const tl = Math.hypot(bx - ax, by - ay) || 1;
      const tdx = (bx - ax) / tl, tdy = (by - ay) / tl;
      const ang = side * (st.flat > 0.5 ? r.range(1.0, 1.25) : r.range(0.8, 1.15));
      const ca = Math.cos(ang), sa = Math.sin(ang);
      const ndx = tdx * ca - tdy * sa, ndy = tdx * sa + tdy * ca;
      // Laterals of the main axis reach to the tile edge; finer ones stay short.
      const sl = (level === 0 ? 0.56 : Math.min(0.2, len * 0.5)) * (1 - 0.6 * t) * r.range(0.45, 1.2);
      if (sl > 0.03 && r() > (st.keep < 1 ? 0.25 : 0.05))
        shoot(c, r, st, aspect, ax, ay, ndx, ndy, sl, level + 1, maxLevel, z + r.jitter(0.25) - 0.1 * level, ao * (level === 0 ? 0.95 : 1));
      side = -side;
    }
  }
  paintShootNeedles(c, r, st, aspect, pts, steps, len, level, z, ao);
}

/** Lichen and bark flecks on dead twigs: small irregular blobs. */
function lichen(c: TileCanvas, r: Rng, aspect: number, count: number): void {
  for (let i = 0; i < count; i++) {
    const x = r.range(0.25, 0.75), y = r.range(0.1, 0.95);
    const s = r.range(0.006, 0.02);
    const pale: C3 = r() < 0.6 ? [0.2, 0.22, 0.16] : [0.14, 0.15, 0.12];
    for (let k = 0; k < 5; k++) {
      const a = r() * 6.28;
      c.capsule(x, y / aspect, x + Math.cos(a) * s, (y + Math.sin(a) * s) / aspect, s * 0.6, s * 0.3, 0.6, 0.6, pale, 0.85, 0.9, 0.1);
    }
  }
}

/** Paint the eight spray tiles into the atlas. */
export function paintSprays(maps: AtlasMaps): void {
  SPRAY_KINDS.forEach((kind, tile) => {
    const rect = sprayRect(tile);
    const c = new TileCanvas(rect, 3);
    const aspect = rect.h / rect.w;
    const r = rng(9100 + tile * 77);
    // Main axis from the attachment (v = 0) toward the tip (v = 1), in aspect units.
    const axis = (st: ShootStyle, levels: number, len = 0.94 * aspect, x0 = 0.5) =>
      shoot(c, r, st, aspect, x0 + r.jitter(0.03), 0.03 * aspect, r.jitter(0.06), 1, len, 0, levels, 0, 1);
    switch (kind) {
      case 'spruce-a':
        axis(style(SPRUCE), 2);
        break;
      case 'spruce-b':
        axis(style(SPRUCE, { needle: 0.085, angle: 0.85, perLength: 140 }), 2);
        break;
      case 'spruce-sparse':
        axis(style(SPRUCE, { keep: 0.72, perLength: 120, youngTip: 0.2 }), 2);
        break;
      case 'tip':
        // The leader and the top whorls: upright, this year's long shoots, bright.
        axis(style(SPRUCE, { youngTip: 0.55, needle: 0.08, angle: 0.6 }), 1, 0.9 * aspect);
        break;
      case 'comb': {
        // Pendulous branchlets hanging from a twig along the top edge (Norway spruce comb).
        const st = style(SPRUCE, { perLength: 150, needle: 0.07, angle: 0.7, youngTip: 0.35 });
        for (let s = 0; s < 6; s++) {
          const x = 0.12 + (s / 5) * 0.76 + r.jitter(0.04);
          shoot(c, r, st, aspect, x, 0.02 * aspect, r.jitter(0.12), 1, r.range(0.55, 0.92) * aspect, 1, 2, r.jitter(0.3), 0.9);
        }
        for (let k = 0; k < 6; k++) c.capsule(k / 6, 0.012, (k + 1) / 6, 0.012 + r.jitter(0.004), 0.012, 0.012, 0.3, 0.3, SPRUCE.twig, 0.7, 0.85, 0.05);
        break;
      }
      case 'fir':
        axis(style(FIR, { flat: 1, needle: 0.06, angle: 1.25, perLength: 220, thick: 0.005, youngTip: 0.25 }), 2);
        break;
      case 'fir-tip':
        axis(style(FIR, { flat: 0.7, needle: 0.06, angle: 1.0, perLength: 220, thick: 0.005, youngTip: 0.5 }), 1, 0.9 * aspect);
        break;
      case 'dead': {
        axis(style(DEAD, { keep: 0.06, perLength: 60, needle: 0.05 }), 2);
        lichen(c, r, aspect, 40);
        break;
      }
    }
    c.resolve(maps, rect);
    // Inner tile occlusion: the base of a spray sits deeper in the crown.
    for (let y = 0; y < rect.h; y++)
      for (let x = 0; x < rect.w; x++) {
        const a = ((rect.y + y) * maps.size + rect.x + x) * 4;
        const v = y / rect.h;
        const k = kind === 'comb' ? 1 - 0.25 * v : 0.72 + 0.28 * smoothstep(0, 0.6, v);
        maps.ormt[a] = (maps.ormt[a] as number) * k;
      }
  });
}

// ---- bark ---------------------------------------------------------------------------------

export interface BarkMaps {
  readonly w: number;
  readonly h: number;
  readonly albedo: Float32Array;
  readonly normal: Float32Array;
  readonly orm: Float32Array;
  /** Mean bark colour, for impostor bakes. */
  readonly mean: readonly [number, number, number];
}

/**
 * Spruce bark: thin rounded scales in loose vertical rows, red-brown to grey, with
 * furrows between and pale lichen. Tiles in u and v. One texel row of u spans the trunk's
 * circumference repeat; v runs up the trunk.
 */
export function paintBark(w = 512, h = 1024): BarkMaps {
  const height = new Float32Array(w * h);
  const tone = new Float32Array(w * h);
  const lichenMask = new Float32Array(w * h);
  // Elongated cells: a Voronoi of jittered points on a grid stretched along v.
  const cx = 30, cy = 44;
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const u = (x / w) * cx, v = (y / h) * cy;
      const iu = Math.floor(u), iv = Math.floor(v);
      let d1 = 9, d2 = 9, id = 0;
      for (let j = -1; j <= 1; j++)
        for (let i = -1; i <= 1; i++) {
          const gu = iu + i, gv = iv + j;
          const wu = ((gu % cx) + cx) % cx, wv = ((gv % cy) + cy) % cy;
          const pu = gu + 0.15 + 0.7 * hash2(wu, wv, 71);
          const pv = gv + 0.15 + 0.7 * hash2(wu, wv, 73);
          const d = Math.hypot((u - pu) * 1.0, (v - pv) * 1.25);
          if (d < d1) { d2 = d1; d1 = d; id = hash2(wu, wv, 79); }
          else if (d < d2) d2 = d;
        }
      const edge = d2 - d1;
      // Thin scales with soft rims, broken by long vertical fissures: no cell grid reads.
      const plate = smoothstep(0.0, 0.12, edge);
      const grain = fbm2((x / w) * 40, (y / h) * 12, 3, 83);
      const fissure = smoothstep(0.62, 0.8, fbm2((x / w) * 14, (y / h) * 2.2, 3, 87));
      const i = y * w + x;
      height[i] = 0.55 + plate * 0.25 * (0.6 + 0.4 * id) + (grain - 0.5) * 0.35 - fissure * 0.35;
      tone[i] = id;
      lichenMask[i] = smoothstep(0.62, 0.78, fbm2((x / w) * 6, (y / h) * 5, 4, 91)) * plate;
    }
  const albedo = new Float32Array(w * h * 4);
  const normal = new Float32Array(w * h * 4);
  const orm = new Float32Array(w * h * 4);
  const at = (x: number, y: number) => height[((y + h) % h) * w + ((x + w) % w)] as number;
  let mr = 0, mg = 0, mb = 0;
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      const hv = height[i] as number;
      const t = tone[i] as number;
      // Red-brown scales, grey where weathered, near black in the furrows.
      const grey = smoothstep(0.35, 0.9, t + 0.25 * noise2((x / w) * 8, (y / h) * 4, 97));
      let r = mix(0.1, 0.11, grey), g = mix(0.055, 0.085, grey), b = mix(0.04, 0.07, grey);
      const furrow = clamp01(0.25 + hv * 0.95);
      r *= furrow; g *= furrow; b *= furrow;
      const l = lichenMask[i] as number;
      r = mix(r, 0.2, l * 0.5); g = mix(g, 0.22, l * 0.5); b = mix(b, 0.16, l * 0.5);
      albedo.set([r, g, b, 1], i * 4);
      mr += r; mg += g; mb += b;
      const dx = (at(x + 1, y) - at(x - 1, y)) * 2.2;
      const dy = (at(x, y + 1) - at(x, y - 1)) * 2.2;
      const nl = Math.hypot(dx, dy, 1);
      normal.set([-dx / nl, -dy / nl, 1 / nl, 1], i * 4);
      orm.set([clamp01(0.45 + hv * 0.7), 0.9 - 0.1 * l, 0, 1], i * 4);
    }
  const n = w * h;
  return { w, h, albedo, normal, orm, mean: [mr / n, mg / n, mb / n] };
}
