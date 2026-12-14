// Board-formed concrete for the pump hall: the pier between the pumps and the plinth block
// under each pump set. Geometry carries what a silhouette shows (lift offsets, the kicker,
// broken arrises, corner break-outs, anchor pockets, the silt at the foot); a unique atlas
// per asset carries the rest, composed from baked curvature and occlusion and from the
// distance of the broken surface below the as-cast solid.
//
// Metres, Y up. Pier: 3.2 x 3.2 x 11, origin at the centre of its foot. Plinth: 5.2 x 0.75 x 5.6
// in the pump's local frame (see pump.ts), origin at the centre of its footprint on the floor.
import { type AssetsJob, bakeMaps, model, normalTexture, sel, textureFrom } from '@forgeax/engine/modeling';
import { AssetGuid } from '@forgeax/engine/pack/source';
import { moduleDigest } from '@forgeax/engine/modeling/tools';
import { Materials } from '@forgeax/engine/render';
import type { Asset, AssetGuid as AssetGuidValue, ByteCache, MeshAsset, TextureAsset } from '@forgeax/engine/types';
import { ok, type Result } from '@forgeax/engine/types';

type V3 = readonly [number, number, number];
type P2 = readonly [number, number];
type Rgb = readonly [number, number, number];

const PIER_SLOT = 'arch-pier';
const PLINTH_SLOT = 'arch-plinth';
/** One export mode for the mesh and for the bake: the baked frame is the rendered frame. */
const NORMALS = { mode: 'weighted' } as const;
/** Faces that meet above this angle are a fracture or a formed arris, not a facet of one. */
const SHARP = 24;

// ---- deterministic noise --------------------------------------------------------------------

function hash3(x: number, y: number, z: number, seed: number): number {
  let h = Math.imul(x, 0x27d4eb2d) ^ Math.imul(y, 0x165667b1) ^ Math.imul(z, 0x9e3779b1) ^ Math.imul(seed, 0x632be5ab);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** Value noise in [0, 1]. */
function noise3(x: number, y: number, z: number, seed: number): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const iz = Math.floor(z);
  let fx = x - ix;
  let fy = y - iy;
  let fz = z - iz;
  fx = fx * fx * (3 - 2 * fx);
  fy = fy * fy * (3 - 2 * fy);
  fz = fz * fz * (3 - 2 * fz);
  const a = hash3(ix, iy, iz, seed);
  const b = hash3(ix + 1, iy, iz, seed);
  const c = hash3(ix, iy + 1, iz, seed);
  const d = hash3(ix + 1, iy + 1, iz, seed);
  const e = hash3(ix, iy, iz + 1, seed);
  const f = hash3(ix + 1, iy, iz + 1, seed);
  const g = hash3(ix, iy + 1, iz + 1, seed);
  const h = hash3(ix + 1, iy + 1, iz + 1, seed);
  const ab = a + (b - a) * fx;
  const cd = c + (d - c) * fx;
  const ef = e + (f - e) * fx;
  const gh = g + (h - g) * fx;
  const lo = ab + (cd - ab) * fy;
  const hi = ef + (gh - ef) * fy;
  return lo + (hi - lo) * fz;
}

/** Fractal value noise in [0, 1]. */
function fbm3(x: number, y: number, z: number, octaves: number, seed: number): number {
  let sum = 0;
  let amp = 0.5;
  let norm = 0;
  let f = 1;
  for (let o = 0; o < octaves; o++) {
    sum += amp * noise3(x * f, y * f, z * f, seed + o * 17);
    norm += amp;
    amp *= 0.5;
    f *= 2.03;
  }
  return sum / norm;
}

/** A seeded stream for placing features; every list below is a pure function of its seed. */
function stream(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const sat = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);
const step = (a: number, b: number, v: number) => {
  const t = sat((v - a) / (b - a));
  return t * t * (3 - 2 * t);
};
const mixN = (a: number, b: number, t: number) => a + (b - a) * t;
const at = (values: ArrayLike<number>, i: number) => values[i] as number;

// ---- breakage: every chip is a shallow dish cut out of the as-cast solid ---------------------

/**
 * A fracture: the solid above the dish `n . (p - c) = -depth (1 - (along/la)^2 - (across/lb)^2)`
 * is gone. `c` sits on the arris (or face) that broke, `n` points out of the cut and `a` runs
 * along the arris, so a chip is long where the edge is and stops where the dish leaves the solid.
 */
interface Chip {
  readonly c: V3;
  readonly n: V3;
  readonly a: V3;
  readonly depth: number;
  readonly along: number;
  readonly across: number;
}

function unit(x: number, y: number, z: number): V3 {
  const l = Math.hypot(x, y, z) || 1;
  return [x / l, y / l, z / l];
}

const scale = (v: V3, k: number): V3 => [v[0] * k, v[1] * k, v[2] * k];

function chip(c: V3, n: V3, a: V3, depth: number, along: number, across: number): Chip {
  // Keep the long axis in the cut plane.
  const d = a[0] * n[0] + a[1] * n[1] + a[2] * n[2];
  return { c, n, a: unit(a[0] - n[0] * d, a[1] - n[1] * d, a[2] - n[2] * d), depth, along, across };
}

/** Move an as-cast surface point onto the broken surface. */
function breakPoint(p: V3, chips: readonly Chip[]): V3 {
  let x = p[0];
  let y = p[1];
  let z = p[2];
  for (const k of chips) {
    const dx = x - k.c[0];
    const dy = y - k.c[1];
    const dz = z - k.c[2];
    const reach = k.along > k.across ? k.along : k.across;
    if (dx * dx + dy * dy + dz * dz > reach * reach * 4) continue;
    const dn = dx * k.n[0] + dy * k.n[1] + dz * k.n[2];
    const da = dx * k.a[0] + dy * k.a[1] + dz * k.a[2];
    const q = dx * dx + dy * dy + dz * dz - dn * dn - da * da;
    const s = dn + k.depth * (1 - (da * da) / (k.along * k.along) - (q > 0 ? q : 0) / (k.across * k.across));
    if (s <= 0) continue;
    x -= k.n[0] * s;
    y -= k.n[1] * s;
    z -= k.n[2] * s;
  }
  return [x, y, z];
}

// ---- shell mesher: rings of as-cast points, broken, stitched and lifted ----------------------

/**
 * The kernel's `loft` takes planar sections only and it has no per-vertex displacement, so a
 * broken shell is written as indexed triangles with its own unique UVs and brought into a
 * session with `lift`; hard edges, export and the bakes are the kernel's.
 */
class Shell {
  private readonly pos: number[] = [];
  private readonly uv: number[] = [];
  private readonly idx: number[] = [];
  private readonly ids = new Map<string, number>();
  private readonly chips: readonly Chip[];
  constructor(chips: readonly Chip[]) {
    this.chips = chips;
  }

  /** The vertex named `key`: `p` is the as-cast point; the same point under two keys is a UV seam. */
  v(key: string, p: V3, u: number, v: number, slide?: readonly [V3, V3]): number {
    const had = this.ids.get(key);
    if (had !== undefined) return had;
    const q = breakPoint(p, this.chips);
    const id = this.pos.length / 3;
    this.pos.push(q[0], q[1], q[2]);
    // A broken point keeps the texel under it: its UV moves with it across the chart (`slide`
    // is the chart's u and v per metre), so a deep break is not a smear of stretched texels.
    const d: V3 = [q[0] - p[0], q[1] - p[1], q[2] - p[2]];
    const dot = (a: V3) => a[0] * d[0] + a[1] * d[1] + a[2] * d[2];
    this.uv.push(u + (slide === undefined ? 0 : dot(slide[0])), v + (slide === undefined ? 0 : dot(slide[1])));
    this.ids.set(key, id);
    return id;
  }

  tri(a: number, b: number, c: number): void {
    if (a !== b && b !== c && a !== c) this.idx.push(a, b, c);
  }

  quad(a: number, b: number, c: number, d: number): void {
    this.tri(a, b, c);
    this.tri(a, c, d);
  }

  /**
   * Join two lines that run the same way. Seen from outside, `a` runs left to right and `b`
   * lies above it; the lines may hold different numbers of points (`ta`, `tb` order them).
   */
  stitch(a: readonly number[], ta: readonly number[], b: readonly number[], tb: readonly number[]): void {
    let i = 0;
    let j = 0;
    while (i < a.length - 1 || j < b.length - 1) {
      const stepA = j === b.length - 1 || (i < a.length - 1 && at(ta, i + 1) <= at(tb, j + 1));
      if (stepA) {
        this.tri(at(a, i), at(a, i + 1), at(b, j));
        i++;
      } else {
        this.tri(at(a, i), at(b, j + 1), at(b, j));
        j++;
      }
    }
  }

  mesh(slot: string): MeshAsset {
    return {
      kind: 'mesh',
      attributes: { position: new Float32Array(this.pos), uv: new Float32Array(this.uv) },
      indices: new Uint32Array(this.idx),
      submeshes: [{ topology: 'triangle-list', indexOffset: 0, indexCount: this.idx.length, vertexCount: this.pos.length / 3, materialSlot: 0 }],
      materialSlots: [{ slotName: slot }],
    } as unknown as MeshAsset;
  }
}

/** The as-cast rectangular section at one height. */
interface Dims {
  hx: number;
  hz: number;
  ox: number;
  oz: number;
}

/** A station on a rectangular ring: sides run +z, +x, -z, -x, anticlockwise seen from above. */
interface Col {
  readonly side: number;
  /** Position along the side in nominal metres, from -(half - leg) to half - leg. */
  readonly s: number;
  /** Nominal arc length from the start of side 0. */
  readonly u: number;
}

interface Ring {
  readonly cols: readonly Col[];
  readonly length: number;
  /** First column of each side, then `cols.length`. */
  readonly sides: readonly number[];
}

/** Stations of a ring whose corners are cut by a chamfer of leg `leg`. */
function ring(hx: number, hz: number, leg: number, stations: (half: number) => readonly number[]): Ring {
  const cols: Col[] = [];
  const sides: number[] = [];
  let u = 0;
  for (let side = 0; side < 4; side++) {
    const half = side % 2 === 0 ? hx : hz;
    sides.push(cols.length);
    for (const s of stations(half)) cols.push({ side, s, u: u + s + half - leg });
    u += 2 * (half - leg) + leg * Math.SQRT2;
  }
  sides.push(cols.length);
  return { cols, length: u, sides };
}

/** The point of column `c` on the section `d`, whose nominal half extents are (hx, hz). */
function ringPoint(c: Col, d: Dims, hx: number, hz: number, y: number): V3 {
  if (c.side === 0) return [d.ox + (c.s * d.hx) / hx, y, d.oz + d.hz];
  if (c.side === 1) return [d.ox + d.hx, y, d.oz - (c.s * d.hz) / hz];
  if (c.side === 2) return [d.ox - (c.s * d.hx) / hx, y, d.oz - d.hz];
  return [d.ox - d.hx, y, d.oz + (c.s * d.hz) / hz];
}

/** Outward normal and travel direction of a side. */
const SIDE_OUT: readonly V3[] = [[0, 0, 1], [1, 0, 0], [0, 0, -1], [-1, 0, 0]];
const SIDE_RUN: readonly V3[] = [[1, 0, 0], [0, 0, -1], [-1, 0, 0], [0, 0, 1]];

/** Silt against the foot: how far it reaches over the floor at arc length `u`. */
function siltReach(u: number, seed: number): number {
  return 0.008 + 0.085 * sat(fbm3(u * 0.9, 1.7, 0.3, 3, seed) * 2.4 - 0.9);
}

// ---- pier ------------------------------------------------------------------------------------

const PIER_HALF = 1.6;
const PIER_HEIGHT = 11;
/** Arris fillet of the forms: the leg of the small chamfer every corner starts with. */
const PIER_LEG = 0.007;
const KICK = 0.11;
const KICK_Y0 = 0.3;
const KICK_Y1 = 0.42;
/** Lift joints: each pour above the kicker is its own slightly displaced prism. */
const PIER_JOINTS: readonly number[] = [2.1, 3.85, 5.5, 7.3, 9.05];
const JOINT_HALF = 0.008;
const SKIRT = 0.04;

const PIER_LIFTS: readonly Dims[] = (() => {
  const r = stream(7101);
  const out: Dims[] = [];
  for (let i = 0; i <= PIER_JOINTS.length; i++) {
    const ex = 0.002 + 0.012 * r();
    const ez = 0.002 + 0.012 * r();
    out.push({ hx: PIER_HALF - ex, hz: PIER_HALF - ez, ox: (r() * 2 - 1) * ex, oz: (r() * 2 - 1) * ez });
  }
  return out;
})();

/** As-cast section of the pier at height `y` (written into `out`). */
function pierDims(y: number, out: Dims): Dims {
  let i = 0;
  while (i < PIER_JOINTS.length && y > at(PIER_JOINTS, i) + JOINT_HALF) i++;
  const hi = PIER_LIFTS[i] as Dims;
  const below = i < PIER_JOINTS.length ? at(PIER_JOINTS, i) - y : 1;
  if (below < JOINT_HALF) {
    // Inside the joint band the section runs from the pour below to the pour above.
    const lo = PIER_LIFTS[i + 1] as Dims;
    const t = (JOINT_HALF - below) / (2 * JOINT_HALF);
    out.hx = mixN(hi.hx, lo.hx, t);
    out.hz = mixN(hi.hz, lo.hz, t);
    out.ox = mixN(hi.ox, lo.ox, t);
    out.oz = mixN(hi.oz, lo.oz, t);
  } else {
    out.hx = hi.hx;
    out.hz = hi.hz;
    out.ox = hi.ox;
    out.oz = hi.oz;
  }
  if (y < KICK_Y1) {
    const k = KICK * (y <= KICK_Y0 ? 1 : (KICK_Y1 - y) / (KICK_Y1 - KICK_Y0));
    out.hx += k;
    out.hz += k;
  }
  return out;
}

function pierChips(): Chip[] {
  const r = stream(7203);
  const out: Chip[] = [];
  const d: Dims = { hx: 0, hz: 0, ox: 0, oz: 0 };
  const up: V3 = [0, 1, 0];
  for (let k = 0; k < 4; k++) {
    const sx = k === 0 || k === 1 ? 1 : -1;
    const sz = k === 0 || k === 3 ? 1 : -1;
    const corner = (y: number): V3 => {
      pierDims(y, d);
      return [d.ox + sx * d.hx, y, d.oz + sz * d.hz];
    };
    const tilt = () => unit(sx * (0.7 + 0.6 * r()), (r() - 0.5) * 0.3, sz * (0.7 + 0.6 * r()));
    // The arris: crowded and deep where trolleys and chains reach, sparse above.
    let y = 0.46 + 0.1 * r();
    while (y < PIER_HEIGHT - 0.15) {
      const low = y < 2.5;
      const depth = low ? 0.016 + 0.075 * r() ** 2 : 0.009 + 0.022 * r() ** 2;
      const along = depth * (2 + 5 * r());
      out.push(chip(corner(y), tilt(), up, depth, along, depth * (3 + 3 * r())));
      y += along * 0.8 + (low ? 0.04 + 0.4 * r() : 0.25 + 1.3 * r());
    }
    // One or two real break-outs low down, and the kicker's own corner.
    for (let i = 0, n = 1 + Math.floor(r() * 1.6); i < n; i++) {
      const depth = 0.07 + 0.07 * r();
      out.push(chip(corner(0.55 + 1.5 * r()), tilt(), up, depth, 0.2 + 0.28 * r(), depth * (2.5 + 2 * r())));
    }
    for (let i = 0, n = 2 + Math.floor(r() * 2); i < n; i++) {
      const depth = 0.03 + 0.06 * r();
      out.push(chip(corner(0.03 + 0.24 * r()), tilt(), up, depth, 0.07 + 0.13 * r(), depth * 3));
    }
    if (r() < 0.8) {
      const size = 0.12 + 0.12 * r();
      out.push(chip(corner(KICK_Y0), unit(sx * (0.6 + r()), 0.6 + r(), sz * (0.6 + r())), [sx, 0, -sz], 0.04 + 0.05 * r(), size, size));
    }
    // Pour corners crumble where two lifts meet.
    for (const joint of PIER_JOINTS) {
      if (r() > 0.75) continue;
      const depth = 0.015 + 0.03 * r();
      out.push(chip(corner(joint + (r() - 0.5) * 0.08), tilt(), up, depth, 0.05 + 0.1 * r(), depth * 3));
    }
  }
  for (let side = 0; side < 4; side++) {
    const o = SIDE_OUT[side] as V3;
    const t = SIDE_RUN[side] as V3;
    const on = (s: number, y: number, inset: number): V3 => {
      pierDims(y, d);
      const h = (side % 2 === 0 ? d.hz : d.hx) - inset;
      return [d.ox * Math.abs(o[2]) + t[0] * s + o[0] * h, y, d.oz * Math.abs(o[0]) + t[2] * s + o[2] * h];
    };
    // The kicker's top edge is at boot height: nibbled along its whole length.
    let s = -1.5 + 0.3 * r();
    while (s < 1.5) {
      const depth = 0.012 + 0.032 * r() ** 2;
      const along = 0.05 + 0.2 * r();
      const w = 0.6 + 0.8 * r();
      out.push(chip(on(s, KICK_Y0, 0), unit(o[0] * w, 1.4 - w * 0.5, o[2] * w), t, depth, along, depth * 3.5));
      s += along * 0.7 + 0.2 + 0.8 * r();
    }
  }
  return out;
}

/** Texels per metre of the pier atlas at size 1: the shaft is one strip around the perimeter. */
const PIER_PAD = 0.004;
const PIER_V_SPAN = 0.93;

function pierShell(): MeshAsset {
  const shell = new Shell(pierChips());
  const near = [PIER_LEG, 0.03, 0.065, 0.11, 0.17, 0.26, 0.4, 0.6];
  const sparse = (half: number) => [...near.map((x) => -(half - x)), 0, ...near.map((x) => half - x).reverse()];
  const dense = (half: number) => {
    const out = new Set(sparse(half));
    for (let i = -11; i <= 11; i++) out.add(i / 10);
    return [...out].sort((a, b) => a - b);
  };
  const rings = { dense: ring(PIER_HALF, PIER_HALF, PIER_LEG, dense), sparse: ring(PIER_HALF, PIER_HALF, PIER_LEG, sparse) };
  // Rows: the silt wedge at the foot, the kicker at boot height on the dense ring, then the shaft.
  const ys: number[] = [0.12, 0.2, 0.26, KICK_Y0, 0.345, KICK_Y1, 0.47];
  const denseRows = 3 + ys.length;
  const jitter = stream(7307);
  const regular: number[] = [];
  for (let y = 0.47; y < PIER_HEIGHT - 0.05; ) {
    y += (y < 2.6 ? 0.045 : y < 5 ? 0.08 : 0.15) * (0.85 + 0.3 * jitter());
    regular.push(y);
  }
  const jointRows = PIER_JOINTS.flatMap((j) => [j - JOINT_HALF, j + JOINT_HALF]);
  ys.push(...regular.filter((y) => y < PIER_HEIGHT - 0.05 && jointRows.every((j) => Math.abs(j - y) > 0.025)), ...jointRows, PIER_HEIGHT);
  const wall = ys.slice(0, 7).concat(ys.slice(7).sort((a, b) => a - b));
  const total = SKIRT * 2 + PIER_HEIGHT;
  const d: Dims = { hx: 0, hz: 0, ox: 0, oz: 0 };
  const line = (row: number): { ids: number[]; t: number[] } => {
    const set = row < denseRows ? rings.dense : rings.sparse;
    const ids: number[] = [];
    const t: number[] = [];
    for (let i = 0; i <= set.cols.length; i++) {
      const c = set.cols[i % set.cols.length] as Col;
      const u = i === set.cols.length ? set.length : c.u;
      const reach = siltReach(c.u, 7411);
      // Rows 0 and 1 are the silt's outer edge (below and at the floor), row 2 where it meets the wall.
      const y = row === 0 ? -SKIRT : row === 1 ? 0 : row === 2 ? 0.012 + reach * 0.7 : at(wall, row - 3);
      pierDims(Math.max(0, y), d);
      if (row < 2) {
        d.hx += reach;
        d.hz += reach;
      }
      const vm = row === 0 ? 0 : row === 1 ? SKIRT : SKIRT * 2 + y;
      // The ring is named by nominal arc length, so dense and sparse rows share the seam.
      ids.push(shell.v(`w:${row}:${i === set.cols.length ? 'end' : c.u.toFixed(4)}`, ringPoint(c, d, PIER_HALF, PIER_HALF, y), PIER_PAD + (u / set.length) * (1 - 2 * PIER_PAD), PIER_PAD + (vm / total) * PIER_V_SPAN, [scale(SIDE_RUN[c.side] as V3, (1 - 2 * PIER_PAD) / set.length), [0, PIER_V_SPAN / total, 0]]));
      t.push(u);
    }
    return { ids, t };
  };
  let below = line(0);
  for (let row = 1; row < wall.length + 3; row++) {
    const above = line(row);
    shell.stitch(below.ids, below.t, above.ids, above.t);
    below = above;
  }
  // The head is buried in the soffit: a fan on a corner of the atlas closes it.
  pierDims(PIER_HEIGHT, d);
  const capUv = (p: V3): P2 => [0.004 + ((p[0] + PIER_HALF) / (2 * PIER_HALF)) * 0.045, 0.946 + ((p[2] + PIER_HALF) / (2 * PIER_HALF)) * 0.045];
  const centre: V3 = [d.ox, PIER_HEIGHT, d.oz];
  const hub = shell.v('cap:hub', centre, ...capUv(centre));
  const cols = rings.sparse.cols;
  for (let i = 0; i < cols.length; i++) {
    const a = ringPoint(cols[i] as Col, d, PIER_HALF, PIER_HALF, PIER_HEIGHT);
    const b = ringPoint(cols[(i + 1) % cols.length] as Col, d, PIER_HALF, PIER_HALF, PIER_HEIGHT);
    shell.tri(shell.v(`cap:${i}`, a, ...capUv(a)), shell.v(`cap:${(i + 1) % cols.length}`, b, ...capUv(b)), hub);
  }
  return shell.mesh(PIER_SLOT);
}

// ---- plinth ----------------------------------------------------------------------------------

const PLINTH_HX = 2.6;
const PLINTH_HZ = 2.8;
const PLINTH_TOP = 0.75;
/** The body stands back under a projecting top course with a splayed drip underside. */
const NOSING = 0.035;
const NOSING_Y0 = 0.585;
const NOSING_Y1 = 0.615;
/** Formed chamfers: the vertical arrises and the top edge. */
const PLINTH_LEG = 0.06;
const TOP_LEG = 0.045;
/** Spare anchor pockets of a removed auxiliary set, clear of the pump's own base plates. */
const POCKETS: readonly P2[] = [[0.8, -0.9], [1.5, -0.9], [0.8, -1.85], [1.5, -1.85], [-1.5, -0.9], [-1.5, -1.85]];
const POCKET_HALF = 0.11;
const POCKET_DEPTH = 0.08;
/** Grouted pockets under the pump's anchor bolts (pump.ts: saddle, drive unit, valve stand). */
const GROUT: readonly P2[] = [
  [-1.13, 1.36], [-1.13, 1.81], [-1.13, 2.26], [0.43, 1.36], [0.43, 1.81], [0.43, 2.26],
  [0.7, 0.45], [1.5, 0.45], [0.7, 1.55], [1.5, 1.55], [-0.71, -1.145], [0.01, -1.145],
];
/** Where the dense edge rings hand over to the coarse grid of the top. */
const TOP_GRID_INSET = 0.75;

const plinthInset = (y: number) => NOSING * sat((NOSING_Y1 - y) / (NOSING_Y1 - NOSING_Y0));

function plinthChips(): Chip[] {
  const r = stream(8203);
  const out: Chip[] = [];
  const up: V3 = [0, 1, 0];
  const virtual = TOP_LEG / Math.SQRT2;
  for (let side = 0; side < 4; side++) {
    const o = SIDE_OUT[side] as V3;
    const t = SIDE_RUN[side] as V3;
    const half = side % 2 === 0 ? PLINTH_HX : PLINTH_HZ;
    const reach = side % 2 === 0 ? PLINTH_HZ : PLINTH_HX;
    const on = (s: number, y: number, inset: number): V3 => [t[0] * s + o[0] * (reach - inset), y, t[2] * s + o[2] * (reach - inset)];
    // The top arris: chips are measured from the sharp edge the chamfer already removed.
    // Breaks come in clusters where something heavy struck, with long sound runs between.
    let s = -half + 0.2 + 0.6 * r();
    let cluster = 0;
    while (s < half - 0.2) {
      if (cluster <= 0) {
        cluster = 1 + Math.floor(r() * 4);
        s += 0.6 + 1.6 * r();
        if (s >= half - 0.2) break;
      }
      cluster--;
      const big = r() < 0.22;
      const depth = virtual + (big ? 0.02 + 0.025 * r() : 0.006 + 0.018 * r());
      const along = big ? 0.2 + 0.3 * r() : 0.06 + 0.16 * r();
      const w = 0.65 + 0.7 * r();
      out.push(chip(on(s, PLINTH_TOP, 0), unit(o[0] * w, 1.35 - w * 0.5, o[2] * w), t, depth, along, depth * (2.2 + 2.5 * r())));
      s += along * 0.8 + 0.04 + 0.2 * r();
    }
    // The drip edge under the top course loses pieces too.
    s = -half + 0.4 + r();
    while (s < half - 0.3) {
      const depth = 0.012 + 0.02 * r();
      out.push(chip(on(s, NOSING_Y1, 0), unit(o[0], -0.7 - 0.5 * r(), o[2]), t, depth, 0.06 + 0.16 * r(), depth * 3));
      s += 0.5 + 1.5 * r();
    }
    // A shallow spall on most side faces.
    if (r() < 0.7) {
      const size = 0.09 + 0.07 * r();
      out.push(chip(on((r() * 2 - 1) * (half - 0.5), 0.2 + 0.25 * r(), NOSING), unit(o[0] + t[0] * (r() - 0.5) * 0.3, (r() - 0.5) * 0.4, o[2] + t[2] * (r() - 0.5) * 0.3), t, 0.014 + 0.016 * r(), size * (1 + 0.8 * r()), size));
    }
  }
  for (let k = 0; k < 4; k++) {
    const sx = k === 0 || k === 1 ? 1 : -1;
    const sz = k === 0 || k === 3 ? 1 : -1;
    const tilt = () => unit(sx * (0.6 + 0.8 * r()), (r() - 0.5) * 0.3, sz * (0.6 + 0.8 * r()));
    // Every corner has lost its top; no two the same. Kept small: a deep corner break
    // stretches the top course's skin into a curled sheet at the hero's scale.
    const size = 0.12 + 0.1 * r();
    out.push(chip([sx * PLINTH_HX, PLINTH_TOP, sz * PLINTH_HZ], unit(sx * (0.5 + r()), 0.5 + r(), sz * (0.5 + r())), [sx, 0, -sz], 0.05 + 0.04 * r(), size, size * (0.8 + 0.4 * r())));
    const foot = (y: number): V3 => [sx * (PLINTH_HX - NOSING), y, sz * (PLINTH_HZ - NOSING)];
    for (let i = 0, n = 1 + Math.floor(r() * 2.4); i < n; i++) {
      const depth = PLINTH_LEG / Math.SQRT2 + 0.012 + 0.04 * r();
      out.push(chip(foot(0.06 + 0.45 * r()), tilt(), up, depth, 0.07 + 0.16 * r(), depth * 3));
    }
  }
  return out;
}

/** Plinth atlas in metres: the top, then one strip per side (profile from the floor to the top arris). */
const PLINTH_ATLAS = 7.42;
const PLINTH_MARGIN = 0.02;
/** Profile rows of a side: [inset from the footprint, height, strip coordinate]. */
const PLINTH_ROWS: readonly V3[] = [
  [NOSING, -SKIRT, 0],
  [NOSING, 0, 0.04],
  [NOSING, 0.05, 0.1],
  [NOSING, 0.16, 0.21],
  [NOSING, 0.24, 0.29],
  [NOSING, 0.32, 0.37],
  [NOSING, 0.39, 0.44],
  [NOSING, 0.46, 0.51],
  [NOSING, 0.525, 0.575],
  [NOSING, NOSING_Y0, 0.635],
  [0, NOSING_Y1, 0.68],
  [0, 0.665, 0.73],
  [0, PLINTH_TOP - TOP_LEG, 0.77],
  [TOP_LEG, PLINTH_TOP, 0.835],
  [0.1, PLINTH_TOP, 0],
  [0.17, PLINTH_TOP, 0],
  [0.27, PLINTH_TOP, 0],
  [0.45, PLINTH_TOP, 0],
];
/** The row both charts share: the top arris. */
const PLINTH_SEAM = 13;

function plinthShell(): MeshAsset {
  const shell = new Shell(plinthChips());
  const set = ring(PLINTH_HX, PLINTH_HZ, PLINTH_LEG, (half) => {
    const end = half - PLINTH_LEG;
    const n = Math.round((2 * end) / 0.09);
    const out: number[] = [];
    for (let i = 0; i <= n; i++) out.push(-end + (2 * end * i) / n);
    out.splice(1, 0, -end + 0.04);
    out.splice(out.length - 1, 0, end - 0.04);
    return out;
  });
  const cols = set.cols;
  const uv = (x: number, y: number): P2 => [(x + PLINTH_MARGIN) / PLINTH_ATLAS, (y + PLINTH_MARGIN) / PLINTH_ATLAS];
  const point = (row: number, c: Col): V3 => {
    const [inset, y] = PLINTH_ROWS[row] as V3;
    const reach = row < 2 ? siltReach(c.u, 8411) : 0;
    const lift = row === 2 ? siltReach(c.u, 8411) * 0.7 - 0.038 : 0;
    return ringPoint(c, { hx: PLINTH_HX - inset + reach, hz: PLINTH_HZ - inset + reach, ox: 0, oz: 0 }, PLINTH_HX, PLINTH_HZ, y + lift);
  };
  // Side strips: +z and -z lie under the top chart, +x and -x stand to its right.
  const strip = (side: number, along: number, across: number): P2 => {
    if (side === 0) return uv(along, 5.66 + across);
    if (side === 2) return uv(along, 6.54 + across);
    return uv((side === 1 ? 5.26 : 6.14) + across, along);
  };
  for (let side = 0; side < 4; side++) {
    const first = at(set.sides, side);
    const last = at(set.sides, side + 1);
    const start = (cols[first] as Col).u;
    const line = (row: number): { ids: number[]; t: number[] } => {
      const ids: number[] = [];
      const t: number[] = [];
      // The corner chamfer goes with the side that runs into it.
      for (let i = first; i <= last; i++) {
        const c = cols[i % cols.length] as Col;
        const along = (i === cols.length ? set.length : c.u) - start;
        ids.push(shell.v(`s${side}:${row}:${i}`, point(row, c), ...strip(side, along, at(PLINTH_ROWS[row] as V3, 2)), side % 2 === 0 ? [scale(SIDE_RUN[side] as V3, 1 / PLINTH_ATLAS), [0, 1 / PLINTH_ATLAS, 0]] : [[0, 1 / PLINTH_ATLAS, 0], scale(SIDE_RUN[side] as V3, 1 / PLINTH_ATLAS)]));
        t.push(along);
      }
      return { ids, t };
    };
    let below = line(0);
    for (let row = 1; row <= PLINTH_SEAM; row++) {
      const above = line(row);
      shell.stitch(below.ids, below.t, above.ids, above.t);
      below = above;
    }
  }
  // The top: dense rings behind the arris, planar chart in plan.
  const plan = (p: V3): P2 => uv(p[0] + PLINTH_HX, p[2] + PLINTH_HZ);
  const loop = (row: number): { ids: number[]; t: number[] } => {
    const ids: number[] = [];
    const t: number[] = [];
    for (let i = 0; i <= cols.length; i++) {
      const c = cols[i % cols.length] as Col;
      const p = point(row, c);
      ids.push(shell.v(`t:${row}:${i % cols.length}`, p, ...plan(p), [[1 / PLINTH_ATLAS, 0, 0], [0, 0, 1 / PLINTH_ATLAS]]));
      t.push(i === cols.length ? set.length : c.u);
    }
    return { ids, t };
  };
  let outer = loop(PLINTH_SEAM);
  for (let row = PLINTH_SEAM + 1; row < PLINTH_ROWS.length; row++) {
    const inner = loop(row);
    shell.stitch(outer.ids, outer.t, inner.ids, inner.t);
    outer = inner;
  }
  // A coarse grid inside, cut on the pocket lines; pockets are tapered so the bakes see their walls.
  const lines = (values: readonly number[], limit: number) => [...new Set([-limit, limit, ...values.flatMap((v) => [v - POCKET_HALF, v + POCKET_HALF])])].sort((a, b) => a - b);
  const xs = lines(POCKETS.map((p) => p[0]), PLINTH_HX - TOP_GRID_INSET);
  const zs = lines(POCKETS.map((p) => p[1]), PLINTH_HZ - TOP_GRID_INSET);
  const grid = (i: number, j: number) => {
    const p: V3 = [at(xs, i), PLINTH_TOP, at(zs, j)];
    return shell.v(`g:${i}:${j}`, p, ...plan(p));
  };
  for (let i = 0; i < xs.length - 1; i++) {
    for (let j = 0; j < zs.length - 1; j++) {
      const cx = (at(xs, i) + at(xs, i + 1)) / 2;
      const cz = (at(zs, j) + at(zs, j + 1)) / 2;
      const rim = [grid(i, j + 1), grid(i + 1, j + 1), grid(i + 1, j), grid(i, j)];
      const pocket = POCKETS.findIndex((p) => Math.abs(p[0] - cx) < 0.01 && Math.abs(p[1] - cz) < 0.01);
      if (pocket < 0) {
        shell.quad(at(rim, 0), at(rim, 1), at(rim, 2), at(rim, 3));
        continue;
      }
      // The floor keeps 60% of the opening in the atlas, so the short walls get texels.
      const corners: P2[] = [[-1, 1], [1, 1], [1, -1], [-1, -1]];
      const floor = corners.map(([sx, sz], k) => {
        const p: V3 = [cx + sx * (POCKET_HALF - 0.02), PLINTH_TOP - POCKET_DEPTH, cz + sz * (POCKET_HALF - 0.02)];
        return shell.v(`p:${pocket}:${k}`, p, ...plan([cx + sx * POCKET_HALF * 0.6, 0, cz + sz * POCKET_HALF * 0.6]));
      });
      shell.quad(at(floor, 0), at(floor, 1), at(floor, 2), at(floor, 3));
      for (let k = 0; k < 4; k++) shell.quad(at(rim, k), at(rim, (k + 1) % 4), at(floor, (k + 1) % 4), at(floor, k));
    }
  }
  // Hand the dense ring over to the grid boundary, side by side, then close the corners.
  const ringSide = (side: number) => {
    const ids: number[] = [];
    const t: number[] = [];
    const first = at(set.sides, side);
    const last = at(set.sides, side + 1) - 1;
    for (let i = first; i <= last; i++) {
      ids.push(at(outer.ids, i));
      t.push((i - first) / (last - first));
    }
    return { ids, t };
  };
  const nx = xs.length - 1;
  const nz = zs.length - 1;
  const span = (values: readonly number[], i: number) => (at(values, i) - at(values, 0)) / (at(values, values.length - 1) - at(values, 0));
  const border = [
    xs.map((_, i) => ({ id: grid(i, nz), t: span(xs, i) })),
    zs.map((_, j) => ({ id: grid(nx, nz - j), t: 1 - span(zs, nz - j) })),
    xs.map((_, i) => ({ id: grid(nx - i, 0), t: 1 - span(xs, nx - i) })),
    zs.map((_, j) => ({ id: grid(0, j), t: span(zs, j) })),
  ];
  for (let side = 0; side < 4; side++) {
    const a = ringSide(side);
    const b = border[side] as { id: number; t: number }[];
    shell.stitch(a.ids, a.t, b.map((e) => e.id), b.map((e) => e.t));
    const next = at(outer.ids, at(set.sides, side + 1) % cols.length);
    shell.tri(at(a.ids, a.ids.length - 1), next, (b[b.length - 1] as { id: number }).id);
  }
  return shell.mesh(PLINTH_SLOT);
}

// ---- atlas raster: exact surface position and normal per texel -----------------------------

interface Raster {
  readonly size: number;
  readonly covered: Uint8Array;
  readonly position: Float32Array;
  readonly normal: Float32Array;
}

function rasterizeTriangle(
  out: Raster,
  position: Float32Array,
  normals: Float32Array,
  uv: Float32Array,
  a: number,
  b: number,
  c: number,
): void {
  const size = out.size;
  const ax = at(uv, a * 2) * size - 0.5;
  const ay = at(uv, a * 2 + 1) * size - 0.5;
  const bx = at(uv, b * 2) * size - 0.5;
  const by = at(uv, b * 2 + 1) * size - 0.5;
  const cx = at(uv, c * 2) * size - 0.5;
  const cy = at(uv, c * 2 + 1) * size - 0.5;
  const area = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
  if (area === 0) return;
  // One texel of slack so chart rims are covered before the gutter grows.
  const x0 = Math.max(0, Math.floor(Math.min(ax, bx, cx) - 1));
  const x1 = Math.min(size - 1, Math.ceil(Math.max(ax, bx, cx) + 1));
  const y0 = Math.max(0, Math.floor(Math.min(ay, by, cy) - 1));
  const y1 = Math.min(size - 1, Math.ceil(Math.max(ay, by, cy) + 1));
  const slack = 0.75 / Math.sqrt(Math.abs(area));
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const wa = ((bx - x) * (cy - y) - (by - y) * (cx - x)) / area;
      const wb = ((cx - x) * (ay - y) - (cy - y) * (ax - x)) / area;
      const wc = 1 - wa - wb;
      const inside = wa >= 0 && wb >= 0 && wc >= 0;
      if (!inside && (wa < -slack || wb < -slack || wc < -slack)) continue;
      const t = y * size + x;
      // A texel strictly inside a triangle wins over a rim texel of a neighbour.
      if (!inside && out.covered[t] !== 0) continue;
      out.covered[t] = 1;
      for (let k = 0; k < 3; k++) {
        out.position[t * 3 + k] = at(position, a * 3 + k) * wa + at(position, b * 3 + k) * wb + at(position, c * 3 + k) * wc;
        out.normal[t * 3 + k] = at(normals, a * 3 + k) * wa + at(normals, b * 3 + k) * wb + at(normals, c * 3 + k) * wc;
      }
    }
  }
}

/**
 * Gutter: empty texels take a covered neighbour, ring by ring, so bilinear taps and mips
 * at chart rims read surface values.
 */
function dilateRasterGutter(out: Raster, passes: number): void {
  const size = out.size;
  let frontier: number[] = [];
  for (let t = 0; t < size * size; t++) if (out.covered[t] !== 0) frontier.push(t);
  for (let pass = 0; pass < passes; pass++) {
    const next: number[] = [];
    for (const t of frontier) {
      const x = t % size;
      const y = (t - x) / size;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= size || ny >= size) continue;
        const n = ny * size + nx;
        if (out.covered[n] !== 0) continue;
        out.covered[n] = 2;
        for (let k = 0; k < 3; k++) {
          out.position[n * 3 + k] = at(out.position, t * 3 + k);
          out.normal[n * 3 + k] = at(out.normal, t * 3 + k);
        }
        next.push(n);
      }
    }
    frontier = next;
  }
}

/**
 * Rasterize the exported triangles into their uv0 atlas. The bake's own position map is
 * 8 bits per axis (43 mm steps on the pier), too coarse to place a 30 mm tie hole.
 */
function rasterize(mesh: MeshAsset, size: number): Raster {
  const position = mesh.attributes.position as Float32Array;
  const normals = mesh.attributes.normal as Float32Array;
  const uv = mesh.attributes.uv as Float32Array;
  const indices = mesh.indices as ArrayLike<number>;
  const out: Raster = { size, covered: new Uint8Array(size * size), position: new Float32Array(size * size * 3), normal: new Float32Array(size * size * 3) };
  for (let i = 0; i < indices.length; i += 3) {
    rasterizeTriangle(out, position, normals, uv, at(indices, i), at(indices, i + 1), at(indices, i + 2));
  }
  dilateRasterGutter(out, 8);
  return out;
}

/** Bilinear tap of the red channel of a baked rgba8 map at atlas texel (x, y) of `size`. */
function tap(map: TextureAsset, size: number, x: number, y: number): number {
  const w = map.shape.extent.width;
  const fx = Math.min(w - 1.001, Math.max(0, ((x + 0.5) / size) * w - 0.5));
  const fy = Math.min(w - 1.001, Math.max(0, ((y + 0.5) / size) * w - 0.5));
  const ix = Math.floor(fx);
  const iy = Math.floor(fy);
  const tx = fx - ix;
  const ty = fy - iy;
  const d = map.data;
  const a = at(d, (iy * w + ix) * 4);
  const b = at(d, (iy * w + ix + 1) * 4);
  const c = at(d, ((iy + 1) * w + ix) * 4);
  const e = at(d, ((iy + 1) * w + ix + 1) * 4);
  return (a + (b - a) * tx + (c + (e - c) * tx - a - (b - a) * tx) * ty) / 255;
}

/** Box blur of a mask over covered texels only, so charts do not bleed into each other's gutters. */
function blurMask(mask: Float32Array, covered: Uint8Array, size: number, radius: number): Float32Array {
  const pass = (src: Float32Array, weight: Float32Array, stride: number, lineStride: number) => {
    const out = new Float32Array(src.length);
    const outWeight = new Float32Array(src.length);
    for (let line = 0; line < size; line++) {
      let sum = 0;
      let w = 0;
      const index = (i: number) => line * lineStride + i * stride;
      for (let i = 0; i < Math.min(radius, size); i++) {
        sum += at(src, index(i));
        w += at(weight, index(i));
      }
      for (let i = 0; i < size; i++) {
        if (i + radius < size) {
          sum += at(src, index(i + radius));
          w += at(weight, index(i + radius));
        }
        if (i - radius - 1 >= 0) {
          sum -= at(src, index(i - radius - 1));
          w -= at(weight, index(i - radius - 1));
        }
        out[index(i)] = sum;
        outWeight[index(i)] = w;
      }
    }
    return [out, outWeight] as const;
  };
  const weight = new Float32Array(mask.length);
  const masked = new Float32Array(mask.length);
  for (let t = 0; t < mask.length; t++) {
    if (covered[t] !== 1) continue;
    weight[t] = 1;
    masked[t] = at(mask, t);
  }
  const [h, hw] = pass(masked, weight, 1, size);
  const [v, vw] = pass(h, hw, size, 1);
  for (let t = 0; t < v.length; t++) v[t] = at(vw, t) > 0 ? at(v, t) / at(vw, t) : 0;
  return v;
}

// ---- what was cast: boards, ties, joints, and what has run down them since --------------------

/** Where a surface point sits on the as-cast block. */
interface Site {
  /** Side 0..3 (+z, +x, -z, -x). */
  face: number;
  /** Position along that side, metres. */
  a: number;
  /** Depth of the surface below the as-cast solid (broken away), metres. */
  cut: number;
  /** 1 on the silt against the foot. */
  silt: number;
  /** 1 on a horizontal cast top (trowelled, not formed). */
  top: number;
  /** Index of the anchor pocket the point is in, or -1. */
  pocket: number;
  /** Distance to the nearest edge of the top, metres. */
  rim: number;
}

interface Tie {
  readonly a: number;
  readonly y: number;
  /** 0 open with a rusting tie end, 1 plugged with mortar, 2 open and clean. */
  readonly kind: number;
}

/** A run of water down one face: 0 damp, 1 efflorescence, 2 rust, 3 damp with growth. */
interface Run {
  readonly a: number;
  readonly y: number;
  readonly len: number;
  readonly w: number;
  readonly k: number;
  readonly type: number;
  /** Carries to the floor: no fade along its length. */
  readonly floor: boolean;
  readonly seed: number;
}

/** A patch where the face has spalled to the aggregate; `bar` is a rusted bar across it. */
interface Spall {
  readonly a: number;
  readonly y: number;
  readonly r: number;
  readonly depth: number;
  /** Width over height of the patch. */
  readonly stretch: number;
  readonly bar: boolean;
}

interface Casting {
  readonly seed: number;
  readonly site: (px: number, py: number, pz: number, ny: number, out: Site) => void;
  /** Board course boundaries per side, ascending. */
  readonly courses: readonly Float32Array[];
  /** Lift joints (heights): honeycombed bands that weep. */
  readonly joints: readonly number[];
  readonly ties: readonly (readonly Tie[])[];
  readonly tieRadius: number;
  readonly runs: readonly (readonly (readonly Run[])[])[];
  readonly spalls: readonly (readonly Spall[])[];
  /** Mean height of the damp front above the floor, and how far it wanders. */
  readonly damp: P2;
  /** How readily growth takes in the damp, 0..1. */
  readonly growth: number;
  /** Algae along the board streaks (not fed by a drip), 0..1. */
  readonly streakGrowth: number;
}

const RUN_CELL = 0.25;
const RUN_ORIGIN = 3.5;

function bucketRuns(runs: readonly Run[]): Run[][] {
  const out: Run[][] = [];
  for (let i = 0; i < Math.ceil((2 * RUN_ORIGIN) / RUN_CELL); i++) out.push([]);
  for (const run of runs) {
    const reach = run.w * 1.4 + 0.08;
    const from = Math.max(0, Math.floor((run.a - reach + RUN_ORIGIN) / RUN_CELL));
    const to = Math.min(out.length - 1, Math.floor((run.a + reach + RUN_ORIGIN) / RUN_CELL));
    for (let i = from; i <= to; i++) (out[i] as Run[]).push(run);
  }
  return out;
}

function boardCourses(r: () => number, breaks: readonly number[]): Float32Array {
  const out: number[] = [];
  for (let i = 0; i < breaks.length - 1; i++) {
    let y = at(breaks, i);
    out.push(y);
    for (;;) {
      const w = 0.15 + 0.05 * r();
      if (y + w > at(breaks, i + 1) - 0.07) break;
      y += w;
      out.push(y);
    }
  }
  out.push(at(breaks, breaks.length - 1));
  return new Float32Array(out);
}

function populatePierFaceTies(
  r: () => number,
  face: number,
  breaks: readonly number[],
  faceTies: Tie[],
  faceRuns: Run[],
): void {
  // Form ties on a regular grid: four across, two rows to a lift.
  for (let lift = 1; lift < breaks.length - 1; lift++) {
    for (const rise of [0.45, 1.25]) {
      const y = at(breaks, lift) + rise;
      if (y > Math.min(PIER_HEIGHT, at(breaks, lift + 1)) - 0.25) continue;
      for (const a of [-1.2, -0.4, 0.4, 1.2]) {
        const kind = r() < 0.45 ? 0 : r() < 0.6 ? 1 : 2;
        const tie = { a: a + (r() - 0.5) * 0.02, y: y + (r() - 0.5) * 0.02, kind };
        faceTies.push(tie);
        const pick = r();
        const weep = { a: tie.a, y: tie.y - 0.02, floor: false, seed: faceRuns.length + face * 1000 };
        if (kind === 0 && pick < 0.55) faceRuns.push({ ...weep, len: 0.25 + 1.4 * r() ** 2, w: 0.022 + 0.03 * r(), k: 0.7 + 0.3 * r(), type: 2 });
        else if (pick < 0.7 && kind !== 1) faceRuns.push({ ...weep, len: 0.3 + 1.9 * r() ** 2, w: 0.03 + 0.045 * r(), k: 0.6 + 0.4 * r(), type: 0 });
        else if (pick > 0.93) faceRuns.push({ ...weep, len: 0.2 + 0.5 * r(), w: 0.04 + 0.05 * r(), k: 0.7 + 0.3 * r(), type: 1 });
      }
    }
  }
}

function populatePierFaceRuns(r: () => number, face: number, faceRuns: Run[]): void {
  // The soffit leaks: many strong runs (round 36: the concept's piers are streaked top to
  // bottom), one broad faint sheet.
  for (let i = 0, n = 5 + Math.floor(r() * 3); i < n; i++) {
    const len = 4 + 9 * r();
    const floor = len > PIER_HEIGHT - 0.6;
    faceRuns.push({ a: (r() * 2 - 1) * 1.35, y: PIER_HEIGHT, len: floor ? PIER_HEIGHT + 0.2 : len, w: 0.08 + 0.3 * r(), k: 1, type: floor || r() < 0.4 ? 3 : 0, floor, seed: 500 + i + face * 1000 });
  }
  faceRuns.push({ a: (r() * 2 - 1) * 0.9, y: PIER_HEIGHT, len: 2.5 + 3 * r(), w: 0.45 + 0.4 * r(), k: 0.4, type: 0, floor: false, seed: 600 + face * 1000 });
  // Joints weep where the pour was poorly compacted: damp streaks and lime curtains.
  for (const joint of PIER_JOINTS) {
    for (let i = 0, n = Math.floor(r() * 3.2); i < n; i++) {
      const lime = r() < 0.5;
      faceRuns.push({ a: (r() * 2 - 1) * 1.4, y: joint, len: lime ? 0.35 + 1.2 * r() : 0.3 + 2.2 * r() ** 2, w: lime ? 0.12 + 0.3 * r() : 0.03 + 0.11 * r(), k: lime ? 1 : 0.7 + 0.3 * r(), type: lime ? 1 : r() < 0.3 ? 3 : 0, floor: false, seed: 700 + faceRuns.length + face * 1000 });
    }
  }
  // The kicker's ledge sheds onto its face.
  for (let i = 0, n = 3 + Math.floor(r() * 3); i < n; i++) faceRuns.push({ a: (r() * 2 - 1) * 1.55, y: KICK_Y0, len: KICK_Y0 + 0.2, w: 0.05 + 0.14 * r(), k: 0.8, type: 3, floor: true, seed: 800 + i + face * 1000 });
}

function pierCasting(): Casting {
  const d: Dims = { hx: 0, hz: 0, ox: 0, oz: 0 };
  const breaks = [-0.2, KICK_Y1, ...PIER_JOINTS, PIER_HEIGHT + 0.2];
  const courses: Float32Array[] = [];
  const ties: Tie[][] = [];
  const runs: Run[][][] = [];
  const spalls: Spall[][] = [];
  for (let face = 0; face < 4; face++) {
    const r = stream(7500 + face * 97);
    courses.push(boardCourses(r, breaks));
    const faceTies: Tie[] = [];
    const faceRuns: Run[] = [];
    populatePierFaceTies(r, face, breaks, faceTies, faceRuns);
    populatePierFaceRuns(r, face, faceRuns);
    ties.push(faceTies);
    runs.push(bucketRuns(faceRuns));
    const faceSpalls: Spall[] = [];
    for (let i = 0, n = 4 + Math.floor(r() * 3); i < n; i++) faceSpalls.push({ a: (r() * 2 - 1) * 1.3, y: i === 0 ? 0.7 + 1.5 * r() : 0.6 + 8 * r() ** 1.6, r: 0.1 + 0.34 * r() ** 2, depth: 0.012 + 0.012 * r(), stretch: 0.6 + 0.9 * r(), bar: r() < 0.3 });
    spalls.push(faceSpalls);
  }
  return {
    seed: 7000,
    site: (px, py, pz, _ny, out) => {
      pierDims(Math.max(0, py), d);
      const ex = Math.abs(px - d.ox) - d.hx;
      const ez = Math.abs(pz - d.oz) - d.hz;
      const sd = Math.max(ex, ez);
      if (ex > ez) {
        out.face = px > d.ox ? 1 : 3;
        out.a = pz - d.oz;
      } else {
        out.face = pz > d.oz ? 0 : 2;
        out.a = px - d.ox;
      }
      out.cut = -sd;
      out.silt = step(0.004, 0.02, sd) * step(0.2, 0.1, py);
      out.top = py > PIER_HEIGHT - 0.002 ? 1 : 0;
      out.pocket = -1;
      out.rim = 1;
    },
    courses,
    joints: PIER_JOINTS,
    ties,
    tieRadius: 0.03,
    runs,
    spalls,
    damp: [3.2, 1.4],
    growth: 1,
    streakGrowth: 1,
  };
}

function plinthCasting(): Casting {
  const courses: Float32Array[] = [];
  const ties: Tie[][] = [];
  const runs: Run[][][] = [];
  const spalls: Spall[][] = [];
  for (let face = 0; face < 4; face++) {
    const r = stream(8500 + face * 97);
    const half = face % 2 === 0 ? PLINTH_HX : PLINTH_HZ;
    // Poured against plywood, not boards: one course under the nosing, one in it. Board
    // lines on a block this low read as stretched stripes once the hero is scaled up.
    courses.push(new Float32Array([-0.2, NOSING_Y0 + 0.015, PLINTH_TOP + 0.2]));
    const faceTies: Tie[] = [];
    const faceRuns: Run[] = [];
    for (let a = -half + 0.6 + (half % 1) * 0.5; a < half - 0.4; a += 1) {
      const kind = r() < 0.5 ? 0 : r() < 0.5 ? 1 : 2;
      faceTies.push({ a: a + (r() - 0.5) * 0.02, y: 0.36 + (r() - 0.5) * 0.015, kind });
      if (kind === 0 && r() < 0.7) faceRuns.push({ a, y: 0.34, len: 0.5, w: 0.02 + 0.025 * r(), k: 0.8, type: 2, floor: true, seed: faceRuns.length + face * 1000 });
    }
    // Water leaves the top over the drip edge: a few heavy mossed drips, many short stains.
    let a = -half + 0.1 + 0.3 * r();
    while (a < half - 0.1) {
      const heavy = r() < 0.45;
      const over = r() < 0.5;
      const y = over ? PLINTH_TOP - 0.01 : NOSING_Y0;
      const len = heavy ? y + 0.2 : 0.1 + 0.45 * r();
      faceRuns.push({ a, y, len, w: heavy ? 0.07 + 0.16 * r() : 0.025 + 0.06 * r(), k: heavy ? 1 : 0.6 + 0.4 * r(), type: heavy || r() < 0.4 ? 3 : r() < 0.25 ? 1 : 0, floor: heavy, seed: 300 + faceRuns.length + face * 1000 });
      a += heavy ? 0.25 + 0.7 * r() : 0.08 + 0.4 * r();
    }
    ties.push(faceTies);
    runs.push(bucketRuns(faceRuns));
    spalls.push(r() < 0.6 ? [{ a: (r() * 2 - 1) * (half - 0.6), y: 0.2 + 0.25 * r(), r: 0.09 + 0.08 * r(), depth: 0.01, stretch: 0.7 + r(), bar: false }] : []);
  }
  return {
    seed: 8000,
    site: (px, py, pz, ny, out) => {
      const ins = plinthInset(py);
      const ax = Math.abs(px);
      const az = Math.abs(pz);
      const dx = ax - (PLINTH_HX - ins);
      const dz = az - (PLINTH_HZ - ins);
      const dy = py - PLINTH_TOP;
      const sd = Math.max(dx, dz, dy, (dx + dz + PLINTH_LEG) * Math.SQRT1_2, (dx + dy + TOP_LEG) * Math.SQRT1_2, (dz + dy + TOP_LEG) * Math.SQRT1_2);
      if (dx > dz) {
        out.face = px > 0 ? 1 : 3;
        out.a = pz;
      } else {
        out.face = pz > 0 ? 0 : 2;
        out.a = px;
      }
      out.rim = Math.min(PLINTH_HX - ax, PLINTH_HZ - az);
      out.pocket = -1;
      if (out.rim > 0.6 && py < PLINTH_TOP - 0.001) {
        for (let i = 0; i < POCKETS.length; i++) {
          const p = POCKETS[i] as P2;
          if (Math.abs(px - p[0]) < POCKET_HALF + 0.02 && Math.abs(pz - p[1]) < POCKET_HALF + 0.02) out.pocket = i;
        }
      }
      out.cut = out.pocket >= 0 ? 0 : -sd;
      out.silt = step(0.004, 0.02, sd) * step(0.2, 0.1, py);
      out.top = out.pocket >= 0 || (py > PLINTH_TOP - 0.0015 && ny > 0.5) ? 1 : 0;
    },
    courses,
    joints: [],
    ties,
    tieRadius: 0.024,
    runs,
    spalls,
    // A level water line about half way up the block, from years of standing in the
    // flooded floor: dark below it, moss along it.
    damp: [0.42, 0.2],
    growth: 1,
    // On the plinth the green follows the drips; algae down every board streak read as stripes.
    streakGrowth: 0.2,
  };
}

// ---- composition ---------------------------------------------------------------------------

/**
 * Linear colours. The body is a pale blue-grey (the lamps bring the warmth, the concrete keeps
 * the cool); everything else is what has happened to it.
 */
const CONCRETE: Rgb = [0.29, 0.298, 0.31];
const AGGREGATE: Rgb = [0.43, 0.42, 0.4];
const GRIME: Rgb = [0.036, 0.037, 0.04];
const LIME: Rgb = [0.62, 0.63, 0.62];
const RUST: Rgb = [0.21, 0.082, 0.027];
const RUST_DARK: Rgb = [0.06, 0.027, 0.013];
const ALGAE: Rgb = [0.026, 0.036, 0.015];
const MOSS: Rgb = [0.052, 0.074, 0.02];
const MOSS_TIP: Rgb = [0.115, 0.135, 0.036];
const SILT: Rgb = [0.05, 0.043, 0.033];
const OIL: Rgb = [0.018, 0.015, 0.012];

export interface ArchTextureSet {
  readonly albedo: TextureAsset;
  readonly normal: TextureAsset;
  readonly orm: TextureAsset;
}

interface ComposeInput {
  readonly raster: Raster;
  readonly casting: Casting;
  readonly curvature: TextureAsset;
  /** Mean curvature (1/m) at the ends of the curvature map. */
  readonly curvatureRange: number;
  readonly ao: TextureAsset;
  /** Atlas texels per metre of surface. */
  readonly density: number;
  /** 'masks' writes edge, cavity and damp to the albedo's R, G and B instead. */
  readonly view: 'final' | 'masks';
}

/** Accumulated strength of the runs reaching one point: damp, lime, rust, growth. */
const flow = { damp: 0, lime: 0, rust: 0, growth: 0 };

function runsAt(buckets: readonly (readonly Run[])[], a: number, y: number): void {
  flow.damp = 0;
  flow.lime = 0;
  flow.rust = 0;
  flow.growth = 0;
  const bucket = buckets[Math.floor((a + RUN_ORIGIN) / RUN_CELL)];
  if (bucket === undefined) return;
  for (const run of bucket) {
    const drop = run.y - y;
    if (drop < 0 || drop > run.len) continue;
    const t = drop / run.len;
    const id = run.seed * 0.37;
    // Water wanders as it falls, swells and thins, and breaks into reaches.
    const centre = run.a + (fbm3(y * 0.55, id, 0.5, 2, 91) - 0.5) * 0.3 * Math.min(1, drop * 1.2);
    const swell = 0.45 + 1.1 * noise3(y * 1.7, id, 1.5, 92) ** 1.5;
    if (run.type === 1) {
      // Lime spreads below the leak as a ragged curtain, densest at its lower lobes.
      const half = run.w * (0.55 + 0.6 * t) * swell;
      const d = Math.abs(a - centre) / half;
      if (d >= 1) continue;
      const lobe = fbm3(a * 9, y * 2.2, id, 3, 94);
      const reach = t / (0.45 + 0.9 * lobe);
      if (reach >= 1) continue;
      const s = run.k * (1 - d * d) * Math.min(1, drop / 0.02) * (0.35 + 0.65 * reach) * step(1, 0.8, reach);
      flow.lime = Math.max(flow.lime, s * (0.4 + 0.6 * step(0.35, 0.6, fbm3(a * 31, y * 12, id, 2, 95))));
      flow.damp = Math.max(flow.damp, s * 0.2);
      continue;
    }
    const half = run.w * (run.floor ? 0.7 + 0.3 * t : 0.4 + 0.6 * Math.sqrt(1 - t)) * swell;
    const d = Math.abs(a - centre) / half;
    if (d >= 1) continue;
    const profile = (1 - d * d) ** 2;
    const fade = (run.floor ? 1 : (1 - t) ** 0.6) * Math.min(1, drop / 0.03);
    // Trickles inside the run: narrow vertical fingers, not a flat band.
    const finger = (0.35 + 0.65 * noise3(a * 55, y * 0.9, id, 93)) * (0.45 + 0.55 * step(0.25, 0.6, noise3(y * 0.9, id, 2.5, 96)));
    const s = run.k * profile * fade;
    if (run.type === 2) {
      flow.rust = Math.max(flow.rust, s * (0.5 + 0.5 * finger));
    } else {
      flow.damp = Math.max(flow.damp, s * finger);
      if (run.type === 3) flow.growth = Math.max(flow.growth, s * finger);
    }
  }
}

interface GeometryMasks {
  readonly edge: Float32Array;
  readonly crease: Float32Array;
  readonly cavity: Float32Array;
  readonly nearEdge: Float32Array;
  readonly nearCavity: Float32Array;
}

interface TexelContext {
  px: number;
  py: number;
  pz: number;
  e: number;
  cav: number;
  crease: number;
  up: number;
  patch: number;
  fine: number;
  grain: number;
  seep: number;
}

interface SurfaceState {
  h: number;
  tone: number;
  grime: number;
  lime: number;
  rust: number;
  damp: number;
  growth: number;
  pool: number;
  oil: number;
  hole: number;
  mossy: number;
  broken: number;
  fresh: number;
}

function buildGeometryMasks(input: ComposeInput): GeometryMasks {
  const { raster } = input;
  const size = raster.size;
  const n = size * size;
  const edge = new Float32Array(n);
  const crease = new Float32Array(n);
  const cavity = new Float32Array(n);
  // The bake clips curvature at its 95th percentile. On a block that is almost all flat that
  // percentile is zero and the map only says convex, flat or concave; use it as a sign then.
  const physical = input.curvatureRange > 4;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const t = y * size + x;
      if (raster.covered[t] === 0) continue;
      const k = (tap(input.curvature, size, x, y) - 0.5) * 2;
      edge[t] = physical ? step(2.5, 11, k * input.curvatureRange) : step(0.25, 0.9, k);
      crease[t] = physical ? step(2.5, 11, -k * input.curvatureRange) : step(0.25, 0.9, -k);
      cavity[t] = 1 - tap(input.ao, size, x, y);
    }
  }
  const nearEdge = blurMask(edge, raster.covered, size, Math.max(2, Math.round(input.density * 0.035)));
  const nearCavity = blurMask(cavity, raster.covered, size, Math.max(2, Math.round(input.density * 0.06)));
  return { edge, crease, cavity, nearEdge, nearCavity };
}

function sampleBoardRelief(
  casting: Casting,
  site: Site,
  ctx: TexelContext,
  state: SurfaceState,
  jointWidth: number,
): number {
  const { px, py, pz } = ctx;
  const seed = casting.seed;
  const face = site.face;
  const a = site.a;
  const fs = seed + face * 53;
  const ys = casting.courses[face] as Float32Array;
  let lo = 0;
  let hi = ys.length - 2;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (at(ys, mid) <= py) lo = mid;
    else hi = mid - 1;
  }
  const y0 = at(ys, lo);
  const y1 = at(ys, lo + 1);
  const board = face * 512 + lo;
  const fy = (py - y0) / (y1 - y0);
  const joint = fy < 0.5 ? board : board + 1;
  const dj = Math.min(py - y0, y1 - py);
  const line = Math.exp(-(dj * dj) / (jointWidth * jointWidth));
  const present = step(0.2, 0.55, noise3(a * 4.5, joint * 3.3, 0.5, fs + 6));
  // Each board sat a little proud or shy of its neighbour, cupped, and left its grain.
  const formed =
    (hash3(board, 1, 0, fs) - 0.5) * 0.0026 -
    0.0007 * (2 * fy - 1) ** 2 +
    (fbm3(a * 1.6 + board * 7.3, py * 75, face * 3.1, 3, fs + 5) - 0.5) * 0.0011 +
    line * present * (hash3(joint, 2, 0, fs) < 0.45 ? 0.0017 : -0.0019);
  state.tone *= 1 + (hash3(board, 3, 0, fs) - 0.5) * 0.11;
  state.grime += line * present * (0.04 + 0.5 * step(0.45, 0.8, noise3(a * 1.4, joint * 1.7, 1.5, fs + 7)));
  // A butt joint somewhere along most boards.
  const butt = Math.abs(a - (hash3(board, 4, 0, fs) - 0.5) * 2.6);
  const buttLine = hash3(board, 5, 0, fs) < 0.6 ? Math.exp(-(butt * butt) / (jointWidth * jointWidth)) : 0;
  state.grime += buttLine * 0.2;
  let relief = formed - buttLine * 0.0015;

  // Lift joints: a dark line, honeycombed where the pour was not vibrated home.
  for (const liftJoint of casting.joints) {
    const d = Math.abs(py - liftJoint);
    if (d > 0.14) continue;
    const comb = Math.exp(-(d * d) / 0.0022) * step(0.42, 0.66, noise3(a * 1.7, liftJoint * 3.1, face, fs + 8));
    relief -= comb * (0.0015 + 0.005 * noise3(px * 45, py * 45, pz * 45, seed + 9));
    state.grime += Math.exp(-(d * d) / 0.00006) * 0.6 + comb * 0.35;
    state.tone *= 1 - comb * 0.12;
  }
  // Each pour is its own batch: a shade apart.
  let lift = 0;
  while (lift < casting.joints.length && py > at(casting.joints, lift)) lift++;
  state.tone *= 1 + (hash3(lift, 6, 0, seed) - 0.5) * 0.2;
  return relief;
}

function applyFormedFaceDefects(
  casting: Casting,
  site: Site,
  ctx: TexelContext,
  state: SurfaceState,
  initialRelief: number,
): void {
  const { px, py, pz, patch } = ctx;
  const seed = casting.seed;
  const face = site.face;
  const a = site.a;
  const fs = seed + face * 53;
  let relief = initialRelief;

  // Form ties.
  const radius = casting.tieRadius;
  for (const tie of casting.ties[face] as readonly Tie[]) {
    const dy = py - tie.y;
    if (dy > 0.08 || dy < -0.08) continue;
    const d = Math.hypot(a - tie.a, dy);
    if (d > radius * 2.2) continue;
    const cone = sat(1 - d / radius);
    if (tie.kind === 1) {
      // Plugged: a mortar disc a little shy of the face, paler than the pour.
      relief -= step(radius, radius * 0.85, d) * 0.003 - Math.exp(-((d - radius) ** 2) / 0.00002) * 0.001;
      state.tone *= 1 + 0.22 * step(radius, radius * 0.8, d);
    } else {
      relief -= 0.02 * cone ** 0.75;
      state.hole = Math.max(state.hole, step(0, 0.5, cone));
      if (tie.kind === 0) state.rust = Math.max(state.rust, step(radius * 2.2, radius * 0.7, d) * 0.85);
    }
  }
  // Bug holes: air trapped against the form.
  const cell = 0.036;
  const ci = Math.floor(a / cell);
  const cj = Math.floor(py / cell);
  if (hash3(ci, cj, face, fs + 10) < 0.2) {
    const r = 0.0035 + 0.008 * hash3(ci, cj, 3, fs + 11) ** 2;
    const d = Math.hypot(a - (ci + 0.25 + 0.5 * hash3(ci, cj, 1, fs + 11)) * cell, py - (cj + 0.25 + 0.5 * hash3(ci, cj, 2, fs + 11)) * cell);
    const pit = sat(1 - d / r);
    relief -= pit * 0.0035;
    state.hole = Math.max(state.hole, pit * 0.6);
  }
  // Spalls: the face blown off a patch down to the stone, sometimes off a rusting bar.
  for (const spall of casting.spalls[face] as readonly Spall[]) {
    const d = Math.hypot((a - spall.a) / spall.stretch, py - spall.y);
    if (d > spall.r * 1.6) continue;
    // A ragged outline: lobes from coarse noise, bites from fine, never a disc.
    const lobes = 2.2 / spall.r;
    const outline = spall.r * (0.3 + 1.3 * fbm3(px * lobes, py * lobes, pz * lobes, 3, seed + 12));
    const inside = step(1, 0.9, d / Math.max(0.02, outline));
    if (inside <= 0) continue;
    state.broken = Math.max(state.broken, inside);
    state.h -= spall.depth * (0.35 + 0.65 * step(1, 0.4, d / Math.max(0.02, outline))) * inside * (0.6 + 0.8 * patch);
    if (spall.bar && spall.r > 0.15) {
      const bar = Math.exp(-((py - spall.y - spall.r * 0.1 - (a - spall.a) * 0.08) ** 2) / 0.00007) * step(0.6, 1, inside) * step(0.75, 0.5, d / Math.max(0.02, outline));
      state.h += bar * 0.008;
      state.rust = Math.max(state.rust, bar, inside * 0.35 * step(spall.y + spall.r * 0.3, spall.y - spall.r, py));
    }
  }
  // Hairline cracks wander down a few zones of the face.
  const crack = step(0.0035, 0.0012, Math.abs(fbm3(px * 0.75, py * 0.3, pz * 0.75, 3, seed + 13) - 0.5)) * step(0.56, 0.66, fbm3(px * 0.4 + 9, py * 0.2, pz * 0.4 + 9, 2, seed + 14));
  relief -= crack * 0.0018;
  state.grime += crack * 0.7;
  state.h += relief * (1 - state.broken);
}

function evaluateFormedFace(
  casting: Casting,
  site: Site,
  ctx: TexelContext,
  state: SurfaceState,
  jointWidth: number,
): void {
  // -- a formed face: boards, their joints, ties, lifts ---------------------------------
  const relief = sampleBoardRelief(casting, site, ctx, state, jointWidth);
  applyFormedFaceDefects(casting, site, ctx, state, relief);

  // -- water: what rises from the floor and what runs down -----------------------------
  const { px, py, pz, cav, crease, up, patch, seep } = ctx;
  const seed = casting.seed;
  runsAt(casting.runs[site.face] as readonly (readonly Run[])[], site.a, py);
  const front = casting.damp[0] + casting.damp[1] * ((fbm3(px * 0.6, 0.3, pz * 0.6, 3, seed + 15) - 0.5) * 2.6 + (fbm3(px * 4.2, 2.2, pz * 4.2, 2, seed + 16) - 0.5) * 0.7);
  // Capillary rise is columnar: the front is drawn out into tongues, not scalloped.
  const ragged = py + ((fbm3(px * 5, py * 1.1, pz * 5, 3, seed + 17) - 0.5) * 0.45 + (patch - 0.5) * 0.3) * (0.3 + casting.damp[1]);
  const rising = step(front + 0.22, front - 0.16, ragged) * (0.55 + 0.45 * step(front, front * 0.3, py));
  // Boots, hoses and splash: the lowest metre and a half is never clean.
  state.grime += step(1.7, 0.2, py) * (0.1 + 0.25 * step(0.4, 0.7, fbm3(px * 2.1, py * 2.1, pz * 2.1, 3, seed + 35)));
  // The foot stands in what the floor holds: always wet for a hand's breadth.
  const foot = step(0.24, 0.05, py + (patch - 0.5) * 0.16);
  state.damp = Math.max(rising, step(0.1, 0.55, flow.damp) * 0.88, foot);
  state.grime += foot * 0.5;
  // Weathering in broad blotches a metre or two across, only loosely drawn downward: a mass
  // of stained concrete, never a fluted or corrugated face.
  const wash = fbm3(px * 1.6, py * 0.7, pz * 1.6, 4, seed + 33) * 0.75 + fbm3(px * 6, py * 4, pz * 6, 2, seed + 37) * 0.25;
  state.tone *= (1 - 0.42 * step(0.5, 0.7, wash)) * (1 + 0.12 * step(0.45, 0.25, wash));
  // Dark spotting and mould freckles all over, heavier in the blotches.
  const spots = fbm3(px * 11, py * 11, pz * 11, 3, seed + 43);
  state.grime += step(0.6, 0.72, spots + (wash - 0.5) * 0.35) * 0.6;
  // A few dark streaks from the soffit down: sparse, irregular in width, broken along their length.
  const streak = fbm3(px * 4.5, py * 0.5, pz * 4.5, 3, seed + 40) * 0.6 + fbm3(px * 1.2, py * 0.3, pz * 1.2, 2, seed + 41) * 0.4;
  state.grime += step(0.56, 0.72, streak) * step(0.3, 0.5, fbm3(px * 3, py * 1.5, pz * 3, 2, seed + 44)) * 0.85;
  // Salts come out at the drying front and below weeping joints.
  const tide = Math.exp(-((ragged - front - 0.05) ** 2) / 0.004) * step(0.45, 0.7, fbm3(px * 2.3, py * 2.3, pz * 2.3, 3, seed + 18));
  state.lime = Math.max(step(0.12, 0.7, flow.lime) * 0.9, tide * 0.45);
  state.rust = Math.max(state.rust, step(0.15, 0.6, flow.rust));
  // Growth: where it stays wet, thickest low down, on ledges and in the runs.
  const low = step(front + 0.2, front * 0.25, py);
  const clump = fbm3(px * 6.5, py * 6.5, pz * 6.5, 3, seed + 19) * 0.6 + fbm3(px * 27, py * 27, pz * 27, 2, seed + 20) * 0.4;
  const fed = Math.max(rising * low, flow.growth * step(front + 2.2, front * 0.5, py), up * 0.9 * rising);
  const take = 0.84 - 0.07 * casting.growth;
  state.growth = step(take, take + 0.08, clump + fed * 0.27 + seep * 0.06 + up * 0.08) * step(0.15, 0.4, fed);
  // A run that reaches the damp carries a rope of moss down its core.
  state.growth = Math.max(state.growth, step(0.3, 0.62, flow.growth * step(front + 2.2, front * 0.5, py)) * step(0.38, 0.5, clump) * casting.growth);
  // Green-black algae in the wettest of the streaks, from mid height down.
  const course = step(0.62, 0.74, streak) * step(7.5, 2.5, py) * step(0.45, 0.6, fbm3(px * 7, py * 2, pz * 7, 2, seed + 42));
  state.growth = Math.max(state.growth, course * casting.streakGrowth * casting.growth);
  state.mossy = Math.max(low, step(front + 2.2, front * 0.5, py) * 0.6, course);
  state.grime += step(0.2, 0.75, cav) * 0.75 + seep * 0.3 + crease * 0.4 + up * (0.3 + 0.4 * patch);
}

function evaluatePocket(casting: Casting, site: Site, ctx: TexelContext, state: SurfaceState): void {
  // -- an anchor pocket: silt, a little water, the stain of a bolt that was cut off -----
  const { px, py, pz, patch } = ctx;
  const seed = casting.seed;
  const pocket = POCKETS[site.pocket] as P2;
  const d = Math.hypot(px - pocket[0], pz - pocket[1]);
  const floor = step(PLINTH_TOP - POCKET_DEPTH + 0.02, PLINTH_TOP - POCKET_DEPTH + 0.004, py);
  state.pool = floor * (hash3(site.pocket, 1, 0, seed) < 0.5 ? 1 : step(0.45, 0.6, patch));
  state.rust = Math.max(step(0.07, 0.02, d) * floor, step(0.5, 0.75, fbm3(px * 9, py * 9, pz * 9, 3, seed + 21)) * 0.6);
  state.grime = 0.75 + 0.2 * patch;
  state.growth = (1 - floor) * step(0.45, 0.6, fbm3(px * 14, py * 14, pz * 14, 3, seed + 19)) * 0.9;
  state.damp = 1;
  state.h += (fbm3(px * 40, py * 40, pz * 40, 2, seed + 22) - 0.5) * 0.002;
}

function evaluateTrowelledTop(casting: Casting, site: Site, ctx: TexelContext, state: SurfaceState): void {
  // -- the trowelled top ----------------------------------------------------------------
  const { px, py, pz, cav, patch, fine, seep } = ctx;
  const seed = casting.seed;
  const rim = site.rim;
  const sheet = fbm3(px * 0.85, 0.4, pz * 0.85, 3, seed + 23);
  state.pool = step(0.7, 0.72, sheet * 0.8 + fbm3(px * 3.3, 1.9, pz * 3.3, 3, seed + 39) * 0.25);
  const shore = state.pool * (1 - state.pool) * 4;
  const margin = step(0.6, 0.04, rim) * step(0.32, 0.6, fbm3(px * 1.3, 0.9, pz * 1.3, 3, seed + 36));
  state.damp = Math.max(state.pool, step(0.56, 0.72, sheet + (patch - 0.5) * 0.25) * 0.6, margin * 0.85);
  state.tone *= 0.86 + 0.3 * fbm3(px * 1.7 + 5, 0.6, pz * 1.7, 3, seed + 34);
  // Round 42: dried tide lines round where water stands and has stood: pale rings at two old
  // levels, broken by the fine noise (the top read as clean trowelled concrete).
  const ring = (level: number, w: number) => Math.exp(-(((sheet * 0.8 + fbm3(px * 3.3, 1.9, pz * 3.3, 3, seed + 39) * 0.25 - level) / w) ** 2));
  state.lime = shore * step(0.4, 0.6, fine) * 0.15 + (ring(0.66, 0.006) * 0.55 + ring(0.62, 0.005) * 0.4) * step(0.35, 0.6, fine) * (1 - state.pool);
  // Oil where the machines stand.
  state.oil = step(0.6, 0.72, fbm3(px * 1.3 + 4, 0.8, pz * 1.3, 3, seed + 24)) * step(2.6, 1.2, Math.hypot(px - 0.3, pz - 1)) * (1 - state.pool);
  // Grouted pockets around the pump's anchors: a different mix with a shrinkage gap.
  for (const g of GROUT) {
    const d = Math.max(Math.abs(px - g[0]), Math.abs(pz - g[1])) + (fbm3(px * 9, 0.2, pz * 9, 2, seed + 25) - 0.5) * 0.02;
    if (d > 0.16) continue;
    const inside = step(0.135, 0.125, d);
    state.tone *= 1 - 0.22 * inside;
    state.h += inside * ((noise3(px * 90, 0.5, pz * 90, seed + 26) - 0.5) * 0.0012 - 0.0015);
    const gap = Math.exp(-((d - 0.13) ** 2) / 0.00003);
    state.h -= gap * 0.002;
    state.grime += gap * 0.8;
  }
  const crack = step(0.004, 0.0015, Math.abs(fbm3(px * 0.6, 0.7, pz * 0.6, 3, seed + 13) - 0.5)) * step(0.5, 0.62, fbm3(px * 0.35 + 9, 0.1, pz * 0.35 + 9, 2, seed + 14));
  state.h -= crack * 0.002;
  state.grime += crack * 0.8 + step(0.2, 0.75, cav) * 0.7 + seep * 0.3 + 0.22 + 0.3 * step(0.4, 0.75, patch);
  // Trowel passes left long shallow arcs.
  state.h += (fbm3(px * 2.2, 0.3, pz * 9, 2, seed + 27) - 0.5) * 0.0009;
  const clump = fbm3(px * 6.5, py * 6.5, pz * 6.5, 3, seed + 19) * 0.6 + fbm3(px * 27, py * 27, pz * 27, 2, seed + 20) * 0.4;
  const fed = Math.max(margin * 0.9, step(0.6, 0.72, sheet) * 0.4, crack);
  // Round 42: moss holds the damp rim and the old tide lines, not only the pools' margins.
  state.growth = step(0.46, 0.6, clump * 0.75 + fed * 0.45) * step(0.15, 0.45, fed);
}

function shadeConcreteTexel(
  casting: Casting,
  site: Site,
  ctx: TexelContext,
  state: SurfaceState,
  albedo: Float32Array,
  orm: Float32Array,
  height: Float32Array,
  t: number,
): void {
  const { px, py, pz, e, cav, patch, fine, grain } = ctx;
  const { tone, grime, lime, rust, damp, growth, pool, oil, hole, mossy, broken, fresh } = state;
  const seed = casting.seed;
  let h = state.h;
  let r = CONCRETE[0] * tone;
  let g = CONCRETE[1] * tone;
  let b = CONCRETE[2] * tone;
  let rough = 0.85 + (grain - 0.5) * 0.08 + (patch - 0.5) * 0.06;
  // Brown blooms of form oil and old wash.
  const bloom = step(0.56, 0.78, fbm3(px * 1.1 + 3, py * 0.5, pz * 1.1, 3, seed + 29)) * 0.3;
  r *= 1 - bloom * 0.25;
  g *= 1 - bloom * 0.33;
  b *= 1 - bloom * 0.45;
  // Rubbed arrises go pale before they break.
  const rubbed = e * (1 - broken) * 0.3;
  r *= 1 + rubbed;
  g *= 1 + rubbed;
  b *= 1 + rubbed;
  if (broken > 0) {
    // Fractured concrete: paste, sand and stone, paler where the break is recent.
    const stone = noise3(px * 42, py * 42, pz * 42, seed + 30);
    const pebble = step(0.62, 0.7, stone);
    const shade = (0.62 + 0.3 * fresh) * (0.8 + 0.4 * fine) * (1 - 0.3 * pebble * hash3(Math.floor(px * 42), Math.floor(py * 42), Math.floor(pz * 42), seed) + 0.25 * step(0.3, 0.2, stone));
    r += (AGGREGATE[0] * shade - r) * broken;
    g += (AGGREGATE[1] * shade - g) * broken;
    b += (AGGREGATE[2] * shade * (1 - 0.12 * pebble) - b) * broken;
    rough += (0.92 - rough) * broken;
    h += broken * ((stone - 0.5) * 0.0045 + (grain - 0.5) * 0.002 - 0.0015);
  }
  r += (GRIME[0] - r) * grime * 0.78;
  g += (GRIME[1] - g) * grime * 0.78;
  b += (GRIME[2] - b) * grime * 0.78;
  if (hole > 0) {
    r *= 1 - 0.75 * hole;
    g *= 1 - 0.78 * hole;
    b *= 1 - 0.8 * hole;
  }
  if (rust > 0) {
    const dark = sat(fine * 1.4 - 0.2);
    const k = rust * (0.55 + 0.35 * patch);
    r += (mixN(RUST[0], RUST_DARK[0], dark) - r) * k;
    g += (mixN(RUST[1], RUST_DARK[1], dark) - g) * k;
    b += (mixN(RUST[2], RUST_DARK[2], dark) - b) * k;
  }
  // Damp concrete is darker and cooler, and it shines.
  const wet = damp * (1 - 0.35 * lime);
  const soak = 1 - wet * (0.48 + 0.14 * patch);
  r *= soak * (1 - 0.03 * wet);
  g *= soak;
  b *= soak * (1 + 0.02 * wet);
  rough += (0.45 + (patch - 0.5) * 0.14 - rough) * wet;
  if (lime > 0) {
    const k = lime * (0.55 + 0.4 * fine);
    r += (LIME[0] - r) * k;
    g += (LIME[1] - g) * k;
    b += (LIME[2] - b) * k;
    rough += (0.92 - rough) * k;
    h += k * (0.0006 + (grain - 0.5) * 0.0008);
  }
  // A thin dark film of algae wherever it is damp, then moss in clumps on top of it.
  const film = wet * step(0.38, 0.62, fbm3(px * 2.6, py * 1.3, pz * 2.6, 3, seed + 31)) * 0.55 * casting.growth;
  r += (mixN(GRIME[0], ALGAE[0], mossy) - r) * film;
  g += (mixN(GRIME[1], ALGAE[1], mossy) - g) * film;
  b += (mixN(GRIME[2], ALGAE[2], mossy) - b) * film;
  if (growth > 0) {
    const tip = step(0.45, 0.8, fbm3(px * 60, py * 60, pz * 60, 2, seed + 32)) * (0.35 + 0.65 * fine);
    const brown = step(0.6, 0.8, patch) * 0.5;
    const k = growth * (0.82 + 0.18 * fine);
    r += (mixN(mixN(MOSS[0], MOSS_TIP[0], tip), SILT[0] * 1.3, brown) - r) * k;
    g += (mixN(mixN(MOSS[1], MOSS_TIP[1], tip), SILT[1] * 1.3, brown) - g) * k;
    b += (mixN(mixN(MOSS[2], MOSS_TIP[2], tip), SILT[2] * 1.3, brown) - b) * k;
    rough += (0.78 - rough) * k;
    h += k * (0.0015 + 0.004 * fbm3(px * 60, py * 60, pz * 60, 2, seed + 32));
  }
  if (site.silt > 0) {
    const k = site.silt * (1 - growth) * 0.85;
    r += (SILT[0] - r) * k;
    g += (SILT[1] - g) * k;
    b += (SILT[2] - b) * k;
    rough += (0.5 - rough) * k;
  }
  if (oil > 0) {
    r += (OIL[0] - r) * oil * 0.8;
    g += (OIL[1] - g) * oil * 0.8;
    b += (OIL[2] - b) * oil * 0.8;
    rough += (0.3 - rough) * oil;
  }
  if (pool > 0) {
    // Standing water: nearly black and smooth, with the bed showing through as a tint.
    r *= 1 - 0.5 * pool;
    g *= 1 - 0.48 * pool;
    b *= 1 - 0.45 * pool;
    rough += (0.1 - rough) * pool;
    h *= 1 - pool;
  }
  albedo[t * 3] = r;
  albedo[t * 3 + 1] = g;
  albedo[t * 3 + 2] = b;
  orm[t * 3] = sat((0.3 + 0.7 * (1 - cav)) * (1 - 0.55 * hole));
  orm[t * 3 + 1] = sat(rough);
  orm[t * 3 + 2] = 0;
  height[t] = h;
}

/**
 * Compose albedo, tangent normal and ORM. Wear follows geometry: baked convex curvature and
 * the depth of the break below the as-cast solid expose pale aggregate, baked occlusion
 * (with the floor in it) collects grime and holds the damp, and water runs down from the
 * joints, ties and edges that were modelled or cast. Noise only breaks those masks up; it
 * is sampled in object space, so nothing repeats and no chart shows.
 */
function compose(input: ComposeInput): ArchTextureSet {
  const { raster, casting } = input;
  const size = raster.size;
  const n = size * size;
  const seed = casting.seed;
  const { edge, crease, cavity, nearEdge, nearCavity } = buildGeometryMasks(input);

  const albedo = new Float32Array(n * 3);
  const orm = new Float32Array(n * 3);
  const height = new Float32Array(n);
  const site: Site = { face: 0, a: 0, cut: 0, silt: 0, top: 0, pocket: -1, rim: 1 };
  const ctx: TexelContext = { px: 0, py: 0, pz: 0, e: 0, cav: 0, crease: 0, up: 0, patch: 0, fine: 0, grain: 0, seep: 0 };
  const state: SurfaceState = { h: 0, tone: 0, grime: 0, lime: 0, rust: 0, damp: 0, growth: 0, pool: 0, oil: 0, hole: 0, mossy: 1, broken: 0, fresh: 0 };
  const jointWidth = Math.max(0.0035, 0.8 / input.density);
  for (let t = 0; t < n; t++) {
    if (raster.covered[t] === 0) {
      albedo[t * 3] = CONCRETE[0] * 0.6;
      albedo[t * 3 + 1] = CONCRETE[1] * 0.6;
      albedo[t * 3 + 2] = CONCRETE[2] * 0.6;
      orm[t * 3] = 1;
      orm[t * 3 + 1] = 0.8;
      continue;
    }
    const px = at(raster.position, t * 3);
    const py = at(raster.position, t * 3 + 1);
    const pz = at(raster.position, t * 3 + 2);
    const ny = at(raster.normal, t * 3 + 1);
    casting.site(px, py, pz, ny, site);
    const e = at(edge, t);
    const cav = at(cavity, t);
    const large = fbm3(px * 0.45, py * 0.45, pz * 0.45, 3, seed + 1);
    const patch = fbm3(px * 3.1, py * 3.1, pz * 3.1, 4, seed + 2);
    const fine = fbm3(px * 24, py * 24, pz * 24, 3, seed + 3);
    const grain = noise3(px * 120, py * 120, pz * 120, seed + 4);
    const near = sat(at(nearEdge, t) * 3.5);
    ctx.px = px;
    ctx.py = py;
    ctx.pz = pz;
    ctx.e = e;
    ctx.cav = cav;
    ctx.crease = at(crease, t);
    ctx.up = ny > 0 ? ny : 0;
    ctx.patch = patch;
    ctx.fine = fine;
    ctx.grain = grain;
    ctx.seep = sat(at(nearCavity, t) * 1.7 - 0.2);

    state.h = (grain - 0.5) * 0.0005 + (fine - 0.5) * 0.0008;
    state.tone = 0.76 + 0.5 * large + (patch - 0.5) * 0.2 + (fine - 0.5) * 0.08;
    state.grime = 0;
    state.lime = 0;
    state.rust = 0;
    state.damp = 0;
    state.growth = 0;
    state.pool = 0;
    state.oil = 0;
    state.hole = 0;
    /** How green the damp is here: algae needs light and standing damp, a run high up is only dark. */
    state.mossy = 1;
    // The break shows where the surface lies below the cast one; its outline is as ragged as the stone.
    state.broken = step(0.004, 0.012, site.cut + (patch - 0.5) * 0.014 + (fine - 0.5) * 0.008) * step(0.0005, 0.002, site.cut);

    if (site.top === 0) evaluateFormedFace(casting, site, ctx, state, jointWidth);
    else if (site.pocket >= 0) evaluatePocket(casting, site, ctx, state);
    else evaluateTrowelledTop(casting, site, ctx, state);

    // -- arrises: baked convex curvature wears pale and nibbles the edge ---------------------
    // Only stretches of an arris are nibbled; between them it is still the formed edge.
    const worn = step(0.4, 0.62, fbm3(px * 2.3, py * 2.3, pz * 2.3, 2, seed + 38)) + step(2.6, 1.2, py) * 0.25;
    const nibble = step(0.5, 0.56, (e * 0.42 + near * 0.26) * worn + (patch - 0.5) * 0.5 + (fine - 0.5) * 0.45) * (1 - state.hole);
    state.broken = Math.max(state.broken, nibble * step(0.02, 0.2, near + e));
    state.fresh = state.broken * (0.55 + 0.45 * step(0.3, 0.7, e + near * 0.5));
    if (site.silt > 0) {
      state.grime = Math.max(state.grime, 0.2);
      state.growth = Math.max(state.growth, site.silt * step(0.56, 0.66, fbm3(px * 9, py * 9, pz * 9, 3, seed + 19) * 0.6 + fbm3(px * 1.6, py, pz * 1.6, 2, seed + 37) * 0.5));
      state.mossy = 1;
      state.damp = Math.max(state.damp, site.silt);
      state.h += site.silt * (fbm3(px * 30, py * 30, pz * 30, 3, seed + 28) - 0.5) * 0.004;
    }
    state.grime = sat(state.grime * (1 - 0.6 * state.broken));

    if (input.view === 'masks') {
      albedo[t * 3] = e;
      albedo[t * 3 + 1] = cav;
      albedo[t * 3 + 2] = state.damp;
      orm[t * 3] = 1;
      orm[t * 3 + 1] = 0.8;
      continue;
    }

    shadeConcreteTexel(casting, site, ctx, state, albedo, orm, height, t);
  }

  // Tangent normal from the height field: slope per metre of surface, read through the
  // exact positions, so texel density and chart scale drop out.
  const slope = (i: number, j: number): number => {
    if (raster.covered[i] === 0 || raster.covered[j] === 0) return 0;
    const dx = at(raster.position, j * 3) - at(raster.position, i * 3);
    const dy = at(raster.position, j * 3 + 1) - at(raster.position, i * 3 + 1);
    const dz = at(raster.position, j * 3 + 2) - at(raster.position, i * 3 + 2);
    const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
    // A jump means the neighbours belong to different charts.
    if (d < 1e-5 || d > 0.1) return 0;
    return (at(height, j) - at(height, i)) / d;
  };
  /** Millimetres of relief are seen from metres away: the slope is drawn stronger than cast. */
  const RELIEF = 1.8;
  const albedoTexture = textureFrom(size, size, (x, y) => [at(albedo, (y * size + x) * 3), at(albedo, (y * size + x) * 3 + 1), at(albedo, (y * size + x) * 3 + 2), 1], { colorSpace: 'srgb' });
  const ormTexture = textureFrom(size, size, (x, y) => [at(orm, (y * size + x) * 3), at(orm, (y * size + x) * 3 + 1), at(orm, (y * size + x) * 3 + 2), 1]);
  const normalMap = normalTexture(size, size, (x, y) => {
    const sx = slope(y * size + Math.max(0, x - 1), y * size + Math.min(size - 1, x + 1));
    const sy = slope(Math.max(0, y - 1) * size + x, Math.min(size - 1, y + 1) * size + x);
    return [-sx * RELIEF, -sy * RELIEF, 1];
  });
  if (!albedoTexture.ok) throw albedoTexture.error;
  if (!ormTexture.ok) throw ormTexture.error;
  if (!normalMap.ok) throw normalMap.error;
  return { albedo: albedoTexture.value, normal: normalMap.value, orm: ormTexture.value };
}

// ---- public API ---------------------------------------------------------------------------

interface Piece {
  readonly key: 'pier' | 'plinth';
  readonly slot: string;
  readonly shell: () => MeshAsset;
  readonly casting: () => Casting;
  /** Atlas texels per metre at atlas size 1. */
  readonly density: number;
}

const PIECES: readonly Piece[] = [
  { key: 'pier', slot: PIER_SLOT, shell: pierShell, casting: pierCasting, density: (1 - 2 * PIER_PAD) / (4 * (2 * (PIER_HALF - PIER_LEG) + PIER_LEG * Math.SQRT2)) },
  { key: 'plinth', slot: PLINTH_SLOT, shell: plinthShell, casting: plinthCasting, density: 1 / PLINTH_ATLAS },
];

/** The broken shell of one piece before it enters a session: for a shape-only lab view. */
export const archShell = (key: 'pier' | 'plinth'): MeshAsset => (key === 'pier' ? pierShell() : plinthShell());

export interface ArchOptions {
  /** Atlas size of the pier (default 2048: 160 texels per metre). */
  readonly pier?: number;
  /** Atlas size of the plinth (default 2048: 276 texels per metre). */
  readonly plinth?: number;
  /** Size of the baked curvature and occlusion masks (default 1024). */
  readonly bake?: number;
  /** Occlusion rays per texel (default 16). */
  readonly aoRays?: number;
  /** Build one piece only (a lab view); default both. */
  readonly only?: 'pier' | 'plinth';
  /** Host store for the bake jobs, so unchanged geometry does not bake again. */
  readonly cache?: ByteCache;
  /** Called as each stage starts; the build host may time stages with it. */
  readonly onStage?: (stage: string) => void;
  /** 'masks' publishes the edge, cavity and damp masks as the albedo's R, G and B. */
  readonly view?: 'final' | 'masks';
}

/** Output keys of `archAssets`, for a host that publishes them as cook sources. */
export const ARCH_OUTPUT_KEYS: readonly string[] = PIECES.flatMap((piece) => [
  `mesh/${piece.key}`,
  `material/${piece.slot}`,
  ...['albedo', 'normal', 'orm'].map((map) => `texture/arch/${piece.key}-${map}`),
]).sort();

/**
 * The pier and the plinth with everything they need: `mesh/pier`, `mesh/plinth`,
 * `texture/arch/<piece>-<map>` and `material/arch-<piece>`. Deterministic: output depends on
 * this source and `options` only.
 */
export function archAssetsResult(
  guid: (key: string) => AssetGuidValue,
  text: (key: string) => string,
  options: ArchOptions = {},
): Result<Record<string, Asset>, { readonly code: string; readonly expected: string }> {
  const stage = options.onStage ?? (() => undefined);
  const out: Record<string, Asset> = {};
  for (const piece of PIECES) {
    if (options.only !== undefined && options.only !== piece.key) continue;
    const atlas = options[piece.key] ?? 2048;
    stage(`${piece.key} geometry`);
    const m = model();
    m.lift(piece.shell(), { label: piece.key });
    m.markSharp(sel.edges.dihedral('>', SHARP));
    const finished = m.finish({ key: piece.key, normals: NORMALS });
    if (!finished.ok) return finished;
    const exported = finished.value[`mesh/${piece.key}`] as MeshAsset;
    stage(`${piece.key} bake`);
    const baked = bakeMaps({
      base: m,
      detail: m,
      maps: ['curvature', 'ao'],
      resolution: options.bake ?? 1024,
      normals: NORMALS,
      detailNormals: NORMALS,
      mips: false,
      cage: { offset: 0.004, maxRay: 0.012 },
      // The floor is part of the occlusion: the foot of the block is where the damp holds.
      ao: { rays: options.aoRays ?? 16, distance: 0.5, denoise: 2, floor: 0 },
      // Sixteen occlusion rays for each of about a million texels: the pier bake spends 305 million
      // work units and the plinth 79 million, against a default of 200 million.
      budget: 400_000_000,
      ...(options.cache === undefined ? {} : { cache: options.cache }),
    });
    if (!baked.ok) return baked;
    stage(`${piece.key} compose`);
    const textures = compose({
      raster: rasterize(exported, atlas),
      casting: piece.casting(),
      curvature: baked.value.textures.curvature as TextureAsset,
      curvatureRange: baked.value.provenance.curvatureRange,
      ao: baked.value.textures.ao as TextureAsset,
      density: piece.density * atlas,
      view: options.view ?? 'final',
    });
    out[`texture/arch/${piece.key}-albedo`] = textures.albedo;
    out[`texture/arch/${piece.key}-normal`] = textures.normal;
    out[`texture/arch/${piece.key}-orm`] = textures.orm;
    out[`material/${piece.slot}`] = Materials.standard({
      // The hall is low-key: aged concrete under tungsten sits well below the bake's value.
      // The piers stand nearest the lamps: a little darker, but the lit face must still read as pale concrete.
      // Piers pale, as the concept's: the room's rhythm, not dark recesses.
      // Round 45: piers 0.68 (from 0.52): the concept's pillars are pale grimy concrete, and the
      // grime and runs, mixed toward a fixed dark, gain contrast as the clean face pales.
      baseColor: piece.key === 'pier' ? [0.68, 0.68, 0.69, 1] : [0.5, 0.5, 0.5, 1],
      baseColorTexture: text(`texture/arch/${piece.key}-albedo`),
      normalTexture: text(`texture/arch/${piece.key}-normal`),
      metallicRoughnessTexture: text(`texture/arch/${piece.key}-orm`),
      occlusionTexture: text(`texture/arch/${piece.key}-orm`),
      metallic: 1,
      roughness: 1,
    });
    out[`mesh/${piece.key}`] = {
      ...exported,
      materialSlots: (exported.materialSlots ?? []).map((slot) => {
        const materialKey = `material/${slot.slotName}` in out ? `material/${slot.slotName}` : `material/${piece.slot}`;
        return { slotName: slot.slotName, sourceKey: `vault:${materialKey}`, defaultMaterial: guid(materialKey) };
      }),
    };
  }
  stage('done');
  return ok(out);
}

/** `archAssetsResult` for a Pack build that spreads the outputs; a failure throws its error. */
export function archAssets(guid: (key: string) => AssetGuidValue, text: (key: string) => string, options: ArchOptions = {}): Record<string, Asset> {
  const result = archAssetsResult(guid, text, options);
  if (!result.ok) throw new Error(`arch: ${result.error.code}: ${result.error.expected}`);
  return result.value;
}

/**
 * The same build as a deferred job: the bakes and the composition outgrow the 15 s Pack build
 * budget. A game Pack publishes
 * `assetsJobSources(ARCH_JOB, { key: 'arch', packageId, params, outputs: ARCH_OUTPUT_KEYS })`
 * and its build plugin registers the job with `createMeshJobCooker`.
 */
export const ARCH_JOB: AssetsJob<{ readonly pier: number; readonly plinth: number; readonly bake: number }> = {
  kind: 'assets',
  name: 'vault-arch',
  // The cook key hashes only `build`'s own text; the digest of this module and the helpers it
  // imports makes a geometry or surface edit miss the cache instead of reusing stale outputs.
  fingerprint: moduleDigest(import.meta.url),
  build: ({ pier, plinth, bake }, { packageId, cache }) =>
    archAssetsResult(
      (key) => AssetGuid.derive(packageId, key),
      (key) => AssetGuid.format(AssetGuid.derive(packageId, key)),
      { pier, plinth, bake, ...(cache === undefined ? {} : { cache }) },
    ),
};
