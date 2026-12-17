// One authority for the far wall of the gorge below the dam: the granite face on the
// higher-Z bank that shot 1 looks at across the white water (concept: a lit, ledged cliff
// from the river to the treeline right of the dam). The terrain carves its base shape
// (`gorgeBank`, read by terrain-field.ts) and a fine mesh (`gorgeWallMesh`) stands a little
// proud of it with strata, ribs and joints the 2 m terrain grid cannot hold.
//
// Shot 2 stands on this bank and looks past its portal wall down the basin: the face is
// kept below its sightlines wherever that frame shows the river (`shot2Cap`).
import { DAM, gorgeZ, RIVER } from './dam-layout.ts';
import type { Buffers, V3 } from './mesh-kit.ts';
import { buffers } from './mesh-kit.ts';
import { clamp01, fbm2, hash2, mix, smoothstep } from './noise.ts';
import { SHOT2, THRESHOLD } from './threshold-layout.ts';

export const GORGE = Object.freeze({
  /**
   * X range of the face, with the ramps at both ends. Round 35: downstream of the dam's far
   * section, at the right edge of shot 1 (concept x 1600 to 1920); up to round 34 it stood
   * in front of that section and hid it and the lake.
   */
  x: [-66, -54, -4, 6] as const,
  /** Foot of the face: a little under the water. */
  footY: RIVER.waterY - 0.8,
  /** Run into the bank per metre of rise: about 73 degrees on average. */
  batter: 0.3,
  /** Height of the rim where shot 2 does not see the face. */
  top: DAM.crestY + 2.5,
  /** Strata: mean bed height in metres. */
  bed: 3.1,
});

/** Z of the foot of the face at world X: the far edge of the basin and the river below it. */
// Round 35: 14 m further back, so the river runs at its foot (approach-layout.ts RIVER_COURSE).
export const gorgeFootZ = (x: number) => gorgeZ(x) + 26 + 9 * smoothstep(30, 54, x) + 2.2 * fbm2(x / 23, 0.5, 2, 9101);

// Shot 2's camera, flattened: its pitch is 0.3 degrees, so screen X does not depend on height.
const E2 = SHOT2.position;
const F2 = (() => {
  const dx = SHOT2.target[0] - E2[0];
  const dz = SHOT2.target[2] - E2[2];
  const l = Math.hypot(dx, dz);
  return [dx / l, dz / l] as const;
})();
const TAN2 = Math.tan(SHOT2.fov / 2);

/**
 * Highest the bank may stand at (x, z) without showing in shot 2 where that frame wants the
 * dam and the river: left of the portal wall (frame x under 660) a point must stay below
 * frame y 960 (a looser limit at the far left hid the river and the outlet fall).
 * Behind the wall or outside the frame there is no limit. `margin` widens the frame's left
 * edge by that many pixels: a face column just outside it still swings its relief and its
 * fold into the frame (round 35, the wall's upstream end at x 0 to 6 hung there as a curtain).
 */
export function shot2Cap(x: number, z: number, margin = 0): number {
  const dx = x - E2[0];
  const dz = z - E2[2];
  const depth = dx * F2[0] + dz * F2[1];
  if (depth < 2) return Number.POSITIVE_INFINITY;
  const across = dx * -F2[1] + dz * F2[0];
  const px = 960 + (960 * across) / (depth * TAN2 * (16 / 9));
  if (px > 660 || px < -60 - margin) return Number.POSITIVE_INFINITY;
  const target = 960;
  return E2[1] + ((540 - target) / 540) * TAN2 * depth;
}

/** Weight of the face along X: 0 outside, 1 between the ramps. */
const along = (x: number) => smoothstep(GORGE.x[0], GORGE.x[1], x) * (1 - smoothstep(GORGE.x[2], GORGE.x[3], x));

/** Height of the face's rim at X before shot 2's limit: broken, lower toward the portal. */
const rimY = (x: number) => {
  // Round 34 ("razor-straight top edge"): a broad rise and fall, and the rim broken into
  // blocks that each stop at their own height, a few with a notch where a slab has fallen.
  const block = Math.floor(x / 4.2 + 0.6 * fbm2(x / 9, 2.1, 2, 9104));
  const step = 2.6 * (hash2(block, 3, 9106) - 0.5) - 3.2 * (hash2(block, 4, 9106) > 0.82 ? 1 : 0);
  return GORGE.top + 2 + 2.5 * fbm2(x / 13, 3.7, 3, 9103) + 4.5 * fbm2(x / 37, 1.3, 2, 9105) + step;
};

/**
 * The bank's base shape: from the foot it rises at the face's batter to the rim. Only ever
 * raises the carved ground `h`, and stays off the portal's bench.
 */
export function gorgeBank(x: number, z: number, h: number): number {
  const w = along(x);
  if (w <= 0 || z > THRESHOLD.z0 - 5) return h;
  const e = z - gorgeFootZ(x);
  if (e < -1) return h;
  // The terrain sits 1.6 m behind the mesh face so the mesh is always the surface. One top
  // per column (`faceTop`): a limit taken point by point stood a mesa behind the low face.
  const face = GORGE.footY + Math.max(0, e - 1.6) / GORGE.batter;
  let y = Math.min(face, faceTop(x));
  // The end of the tall part stands 1.6 m behind its own mesh too.
  if (x >= X_END) y = Math.min(y, h + Math.max(0, x - X_END - 1.6) / (GORGE.batter * 0.6));
  // Round 35: the face now ends beside shot 2's walkway (x up to 6), so the bank behind its
  // rim falls back to the carved ground within 14 m and keeps under shot 2's sightlines; a
  // plateau held at the rim's height to the bench edge stood beside the rail as a grey wall.
  const rimE = (faceTop(x) - GORGE.footY) * GORGE.batter + 1.6;
  const back = 1 - smoothstep(rimE + 4, rimE + 14, e);
  y = Math.min(y, shot2Cap(x, z, 200));
  return Math.max(h, mix(h, y, w * smoothstep(-1, 1, e) * back));
}

// ---- the face mesh ------------------------------------------------------------------------

const frac = (v: number) => v - Math.floor(v);

/**
 * Metres the rock stands proud of the batter plane at (x, y). Buttresses a dozen metres
 * wide split by gullies, beds that stand out at their base and are cut back under the next
 * (a ledge on top, a dark undercut below), and blocky joints. At 200 m a metre is 9 px, so
 * anything under half a metre is left to the texture.
 */
export function relief(x: number, y: number): number {
  const buttress = 4.6 * smoothstep(-0.3, 0.35, fbm2(x / 13, y / 55, 3, 9111));
  const gully = 1.8 * smoothstep(0.25, 0.0, Math.abs(fbm2(x / 5.5, y / 40, 2, 9113)));
  // Beds of uneven height: the phase wanders, and each bed's own thickness varies.
  const phase = y / GORGE.bed + 0.9 * fbm2(x / 23, y / 37, 3, 9115) + 0.25 * fbm2(x / 6, y / 9, 2, 9114);
  const f = frac(phase);
  const bed = Math.floor(phase);
  // Some beds weather back further than others; a few barely show.
  const depth = 1.6 * hash2(bed, 7, 9116) ** 1.5;
  const beds = depth * (smoothstep(0, 0.18, f) * (1 - f) ** 0.7 - 0.2 * smoothstep(0.9, 1, f));
  // Joint blocks: vertical cracks at irregular spacing split each bed into slabs that stand
  // out by different amounts (flat facets with sharp risers, not rounded scales).
  const jx = x / 3.6 + 1.1 * fbm2(x / 11, y / 11, 2, 9118) + 0.37 * bed;
  const blocks = 0.9 * hash2(Math.floor(jx), bed, 9117) * smoothstep(0, 0.12, frac(jx)) * smoothstep(1, 0.88, frac(jx));
  const joints = 0.22 * fbm2(x / 1.1, y / 0.9, 2, 9119);
  // A second, diagonal joint set: slabs sheared off along dipping fractures, so the face
  // reads as fractured granite rather than level courses (round 33 reviews: tiled).
  const dx = (x * 0.8 + y * 0.6) / 6.5 + 0.8 * fbm2(x / 15, y / 15, 2, 9131);
  const slab = Math.floor(dx);
  const sheared = 1.3 * hash2(slab, Math.floor(y / 9), 9133) ** 2 * smoothstep(0, 0.1, frac(dx)) * smoothstep(1, 0.8, frac(dx));
  return 0.6 + buttress - gully + beds + blocks + joints + sheared;
}

/** X where the tall part of the face ends: downstream of it shot 2 sees the bank (`shot2Cap`). */
export const X_END = 41;
const TOPS = new Map<number, number>();
/** Highest height of the face at X: the rim, or shot 2's limit at the face's own position. */
export function faceTop(x: number): number {
  const key = Math.round(x * 4);
  const known = TOPS.get(key);
  if (known !== undefined) return known;
  x = key >= X_END * 4 ? Math.max(key / 4, X_END + 1) : key / 4;
  let top = rimY(x);
  for (let y = GORGE.footY + 1; y < top; y += 0.5) {
    const z = gorgeFootZ(x) + (y - GORGE.footY) * GORGE.batter;
    if (y > shot2Cap(x, z, 200) + 0.6) {
      top = y;
      break;
    }
  }
  TOPS.set(key, top);
  return top;
}

/** One rock curtain: a grid of columns along `u` and rows up the face, pushed out by `relief`. */
interface Curtain {
  readonly u: readonly [number, number];
  /** Point of the batter plane at (u, y), before relief. */
  readonly at: (u: number, y: number) => V3;
  /** Unit horizontal direction the face looks (toward the viewer). */
  readonly out: readonly [number, number];
  /** Bottom and top of the column at `u`. */
  readonly lo: (u: number) => number;
  readonly hi: (u: number) => number;
  /** Offset into the relief noise so two curtains do not repeat each other. */
  readonly seed: number;
}

function curtain(out: Buffers, spec: Curtain, origin: readonly [number, number, number], step: number): void {
  const cols = Math.ceil((spec.u[1] - spec.u[0]) / step) + 1;
  const lo: number[] = [];
  const hi: number[] = [];
  let yMin = Number.POSITIVE_INFINITY;
  let yMax = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < cols; i++) {
    const u = spec.u[0] + i * step;
    lo.push(spec.lo(u));
    hi.push(spec.hi(u));
    yMin = Math.min(yMin, lo[i] as number);
    yMax = Math.max(yMax, hi[i] as number);
  }
  const rows = Math.ceil((yMax + 3 - (yMin - 1.2)) / step) + 1;
  const P: V3[] = new Array(cols * rows);
  const alive: boolean[] = new Array(cols * rows).fill(false);
  const [ox, oz] = spec.out;
  for (let j = 0; j < rows; j++)
    for (let i = 0; i < cols; i++) {
      const u = spec.u[0] + i * step;
      const bottom = lo[i] as number;
      const top = hi[i] as number;
      const yRaw = yMin - 1.2 + j * step;
      // Above its rim a column folds back into the bank, under the terrain.
      const over = Math.max(0, yRaw - top);
      const y = Math.min(yRaw, top) - over * 0.35;
      const r = relief(u + spec.seed, y) * smoothstep(bottom - 1.2, bottom + 1.5, y) * (1 - smoothstep(0, 2.5, over) * 0.6);
      const b = spec.at(u, y);
      P[j * cols + i] = [b[0] + ox * (r - over * 1.6), b[1], b[2] + oz * (r - over * 1.6)];
      alive[j * cols + i] = top > bottom + 0.5 && yRaw > bottom - 1.3 && over < 3;
    }
  const at = (i: number, j: number) => P[Math.max(0, Math.min(rows - 1, j)) * cols + Math.max(0, Math.min(cols - 1, i))] as V3;
  const index = new Int32Array(cols * rows).fill(-1);
  for (let j = 0; j < rows; j++)
    for (let i = 0; i < cols; i++) {
      const k = j * cols + i;
      if (!alive[k]) continue;
      const a = at(i + 1, j);
      const b = at(i - 1, j);
      const up = at(i, j + 1);
      const d = at(i, j - 1);
      const tu: V3 = [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
      const ty: V3 = [up[0] - d[0], up[1] - d[1], up[2] - d[2]];
      let n: V3 = [ty[1] * tu[2] - ty[2] * tu[1], ty[2] * tu[0] - ty[0] * tu[2], ty[0] * tu[1] - ty[1] * tu[0]];
      if (n[0] * ox + n[2] * oz < 0) n = [-n[0], -n[1], -n[2]];
      const l = Math.hypot(n[0], n[1], n[2]) || 1;
      n = [n[0] / l, n[1] / l, n[2] / l];
      const [x, y, z] = at(i, j);
      const u = spec.u[0] + i * step + spec.seed;
      index[k] = out.position.length / 3;
      out.position.push(x - origin[0], y - origin[1], z - origin[2]);
      out.normal.push(...n);
      out.uv.push(u, y);
      const c = tone(u, y, n);
      out.color.push(c[0], c[1], c[2], 1);
    }
  // Wound so the front faces `out`.
  const flip = (() => {
    const p0 = at(0, 0);
    const p1 = at(1, 0);
    const p2 = at(0, 1);
    const e1: V3 = [p2[0] - p0[0], p2[1] - p0[1], p2[2] - p0[2]];
    const e2: V3 = [p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]];
    const nx = e1[1] * e2[2] - e1[2] * e2[1];
    const nz = e1[0] * e2[1] - e1[1] * e2[0];
    return nx * ox + nz * oz < 0;
  })();
  for (let j = 0; j + 1 < rows; j++)
    for (let i = 0; i + 1 < cols; i++) {
      const a = index[j * cols + i] as number;
      const b = index[j * cols + i + 1] as number;
      const c = index[(j + 1) * cols + i] as number;
      const d = index[(j + 1) * cols + i + 1] as number;
      if (a < 0 || b < 0 || c < 0 || d < 0) continue;
      if (flip) out.indices.push(a, b, c, b, d, c);
      else out.indices.push(a, c, b, b, c, d);
    }
}

/**
 * Rock tone at (u, y) on a face with normal `n`, as vertex colour over the granite texture:
 * beds of slightly different stone with a few warm iron bands, recesses and undercuts dark,
 * seepage streaks hanging from the beds, wet and dark at the waterline, moss where it faces up.
 */
function tone(u: number, y: number, n: V3): V3 {
  const phase = y / GORGE.bed + 0.55 * fbm2(u / 17, y / 30, 3, 9115);
  const bedId = Math.floor(phase);
  const bedTone = 0.72 + 0.32 * hash2(bedId, 3, 9121);
  const warm = hash2(bedId, 5, 9121) > 0.72 ? 1 : 0;
  const blotch = fbm2(u / 5, y / 5, 3, 9123);
  const proud = relief(u, y);
  const around = 0.25 * (relief(u - 1.4, y) + relief(u + 1.4, y) + relief(u, y - 1.1) + relief(u, y + 1.1));
  const occl = clamp01(0.55 + 0.5 * (proud - around)) * (1 - 0.5 * smoothstep(-0.1, -0.6, n[1]));
  const seep = smoothstep(0.25, 0.6, fbm2(u / 1.3, y / 18, 3, 9125)) * smoothstep(-0.2, 0.4, fbm2(u / 11, 1.3, 2, 9127));
  const wet = 1 - smoothstep(RIVER.waterY + 0.3, RIVER.waterY + 3.2, y + 0.8 * blotch);
  const mossy = smoothstep(0.5, 0.78, n[1] + 0.25 * fbm2(u / 3, y / 3, 2, 9129)) * (1 - wet);
  let g = bedTone * (0.85 + 0.3 * blotch) * occl;
  g *= 1 - 0.5 * seep;
  g *= 1 - 0.55 * wet;
  const c: V3 = [g * (1 + 0.12 * warm), g * (1 + 0.03 * warm), g * (0.95 - 0.1 * warm)];
  return [clamp01(mix(c[0], 0.24, mossy)), clamp01(mix(c[1], 0.34, mossy)), clamp01(mix(c[2], 0.1, mossy))];
}

/**
 * The far wall as rock meshes in world metres minus `origin`: the face along the gorge
 * (looking -Z, toward the river and shot 1) and the end of its tall part (`X_END`, looking
 * -X), where shot 2's sightlines bring the rim down. `ground` is the cooked terrain height.
 */
export function gorgeWallMesh(origin: readonly [number, number, number], ground: (x: number, z: number) => number, step = 0.32): Buffers {
  const out = buffers();
  curtain(
    out,
    {
      u: [GORGE.x[0] - 1, GORGE.x[3] + 1],
      at: (x, y) => [x, y, gorgeFootZ(x) + (y - GORGE.footY) * GORGE.batter],
      out: [0, -1],
      lo: () => GORGE.footY,
      hi: (x) => GORGE.footY + (faceTop(x) - GORGE.footY) * along(x),
      seed: 0,
    },
    origin,
    step,
  );
  // The end: from the front corner back to the portal's bench, its foot on the low ground.
  // Only while the face reaches past X_END (round 35 ends it downstream of there).
  if (GORGE.x[3] <= X_END) return out;
  const corner = gorgeFootZ(X_END);
  const lo = (z: number) => ground(X_END - 1, z) - 0.8;
  curtain(
    out,
    {
      u: [corner - 1, THRESHOLD.z0 - 5],
      at: (z, y) => [X_END + Math.max(0, y - lo(z)) * GORGE.batter * 0.6, y, z],
      out: [-1, 0],
      lo,
      hi: (z) => Math.min(faceTop(X_END + 2), GORGE.footY + Math.max(0, z - corner) / GORGE.batter),
      seed: 500,
    },
    origin,
    step,
  );
  return out;
}
