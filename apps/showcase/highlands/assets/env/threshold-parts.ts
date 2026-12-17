// Geometry of the portal of shot 2, in site coordinates: origin on the walkway at the wall
// face under the middle of the door, +X into the wall, +Y up, +Z along the wall to the
// right as the camera sees it. Metres.
import { type Buffers, box, buffers, face, torus, tube, type V3 } from './mesh-kit.ts';
import { hash2 } from './noise.ts';
import { RAIL, railAt, THRESHOLD } from './threshold-layout.ts';
import type { ApronFeatures, WallFeatures } from './threshold-surfaces.ts';

type V2 = [number, number];
const T = THRESHOLD;
const D = T.door;
const C = T.corridor;
const HALF = D.width / 2;

const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const unit = (v: V3): V3 => {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
};

/** Site position of a world (x, z). */
export const toSite = (x: number, z: number): V2 => [x - T.wallX, z - T.doorZ];
export const SITE_ORIGIN = [T.wallX, T.floorY, T.doorZ] as const;
/** Z of the battered end face (the wall's left edge) at site height y. */
const endZ = (y: number) => T.z0 - T.doorZ + T.endBatter * y;

/** Append `part` rotated about Y so its +X runs along (dx, dz), then moved to `at`. */
function place(out: Buffers, part: Buffers, at: V3, dx = 1, dz = 0): void {
  const l = Math.hypot(dx, dz) || 1;
  const c = dx / l;
  const s = dz / l;
  const base = out.position.length / 3;
  for (let i = 0; i < part.position.length; i += 3) {
    const x = part.position[i] ?? 0;
    const y = part.position[i + 1] ?? 0;
    const z = part.position[i + 2] ?? 0;
    out.position.push(at[0] + x * c - z * s, at[1] + y, at[2] + x * s + z * c);
    const nx = part.normal[i] ?? 0;
    const nz = part.normal[i + 2] ?? 0;
    out.normal.push(nx * c - nz * s, part.normal[i + 1] ?? 0, nx * s + nz * c);
  }
  out.uv.push(...part.uv);
  out.color.push(...part.color);
  for (const k of part.indices) out.indices.push(base + k);
}

/** A box whose +X runs along (dx, dz). */
function obox(out: Buffers, at: V3, size: V3, dx: number, dz: number): void {
  const part = buffers();
  box(part, [0, 0, 0], size);
  place(out, part, at, dx, dz);
}

/** A run of pipe through `points`. */
function pipe(out: Buffers, points: readonly V3[], radius: number, sides = 10): void {
  for (let i = 0; i + 1 < points.length; i++) tube(out, points[i] as V3, points[i + 1] as V3, radius, radius, sides);
}

/** Points of a quarter bend from `from` to `to` around `corner`. */
function bend(from: V3, corner: V3, to: V3, steps = 5): V3[] {
  const out: V3[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const a = 1 - Math.sin((t * Math.PI) / 2);
    const b = 1 - Math.cos((t * Math.PI) / 2);
    out.push([
      corner[0] + (from[0] - corner[0]) * a + (to[0] - corner[0]) * b,
      corner[1] + (from[1] - corner[1]) * a + (to[1] - corner[1]) * b,
      corner[2] + (from[2] - corner[2]) * a + (to[2] - corner[2]) * b,
    ]);
  }
  return out;
}

// ---- the wall ----------------------------------------------------------------------------

/** The part of the wall face with its own texture: a square of metres around the door. */
// Up to 6.5 m: at 4.75 the tiled concrete above it met the baked square in a hard horizontal
// seam across the top of shot 2 (round 31).
// Round 41: 9.45 m along the wall by 6.65 m up (was a 9.45 m square reaching 3 m under the
// walkway, where the slab hides it): the texels go to the face the camera sees.
export const HERO = Object.freeze({ z0: -5.35, y1: 6.5, size: 9.45, height: 6.65 });
const heroUv = (p: V3): V2 => [(p[2] - HERO.z0) / HERO.size, (HERO.y1 - p[1]) / HERO.height];
const HERO_Y0 = HERO.y1 - HERO.height + 0.05;
const HERO_Z1 = HERO.z0 + HERO.size - 0.05;

// Fixings on the wall, shared by the geometry and by the stains below them.
/** The lamp over the door: its glass centre, how far it stands off the wall, and its size against the hall pendants. */
export const LAMP = Object.freeze({ z: -0.28, y: 2.82, reach: 0.26, scale: 0.68 });
export const CONDUIT = Object.freeze({ ys: [3.32, 3.47, 3.62] as const, radius: 0.033, stand: 0.06, box: { z: -2.5, y: 2.86, w: 0.46, h: 0.5 } });
const SUPPORTS = [-4.6, -3.5, -1.45, -0.2, 1.0, 2.2, 3.4, 5, 7, 9, 11, 12.8] as const;

/**
 * Lichen grows in colonies where the wall stays wet and sees the sky: rosettes crowd
 * round a few centres high on the right of the door and down its right side, small ones
 * at the edges of each colony. [z, y, radius].
 */
const LICHEN: readonly (readonly [number, number, number, number, number, number, number])[] = (() => {
  const out: [number, number, number, number, number, number, number][] = [];
  const colonies: readonly (readonly [number, number, number, number, number, number, number])[] = [
    // centre z, centre y, spread z, spread y, count, size scale, hue (0 grey-green, 1 yellow-green)
    // Round 42: fewer and smaller, pale grey-green, toward the top right (concept); the large
    // splats beside the door are gone.
    [2.05, 3.9, 0.42, 0.5, 22, 0.55, 0.12],
    [1.88, 3.3, 0.2, 0.5, 16, 0.75, 0.15],
    [1.95, 2.45, 0.14, 0.3, 7, 0.65, 0.25],
    [1.35, 3.95, 0.12, 0.12, 3, 0.45, 0.15],
    [-4.1, 2.55, 0.22, 0.25, 6, 0.5, 0.4],
    [-3.3, 0.9, 0.18, 0.2, 5, 0.5, 0.85],
    [-1.6, 4.3, 0.2, 0.15, 4, 0.65, 0.2],
    // Round 41: above and beside the stencil, where the frame shows the face right of the
    // door (z 0.7 to 2.0, up to 3.1 m); hue 2 is the orange Xanthoria the concept scatters among them.
    [1.5, 2.9, 0.4, 0.14, 5, 0.42, 0.1],
    [1.85, 2.55, 0.1, 0.2, 3, 0.4, 0.2],
    [1.8, 2.12, 0.06, 0.1, 3, 0.25, 2],
  ];
  colonies.forEach(([cz, cy, sz, sy, count, size, hue], c) => {
    for (let i = 0; i < count; i++) {
      const r = (salt: number) => hash2(i, c * 17 + salt, 931);
      // Gaussian-ish spread: the sum of two uniforms.
      const dz = (r(1) + r(2) - 1) * sz;
      const dy = (r(3) + r(4) - 1) * sy;
      const edge = Math.hypot(dz / sz, dy / sy);
      // Many small, a few large: young colonies at the edge of the group.
      // Round 40: larger rosettes (concept: 15 to 20 cm crusts; ours read as small splats).
      const radius = (0.03 + r(5) ** 2 * 0.17) * size * (1.2 - edge * 0.55);
      out.push([cz + dz, cy + dy, radius, hue > 1.5 ? hue : Math.min(1, Math.max(0, hue + (r(6) - 0.5) * 0.5)), 0.7 + r(7) * 0.7, r(8) * Math.PI, r(9)]);
    }
  });
  return out;
})();

export const WALL_FEATURES: WallFeatures = {
  door: { z0: -HALF, z1: HALF, top: D.height },
  drips: [
    [LAMP.z - 0.05, LAMP.y + 0.3, 1.2],
    [LAMP.z + 0.06, LAMP.y + 0.3, 0.8],
    [CONDUIT.box.z - 0.2, CONDUIT.box.y - 0.25, 1.5],
    [CONDUIT.box.z + 0.2, CONDUIT.box.y - 0.25, 1.1],
    [-HALF - 0.05, 2.1, 0.9],
    [-HALF - 0.05, 1.2, 0.7],
    [-HALF - 0.05, 0.35, 0.5],
    [HALF + 0.05, D.height + 0.03, 0.9],
    ...SUPPORTS.filter((z) => z < 2.4).map((z) => [z, CONDUIT.ys[0] - 0.04, -(0.7 + hash2(Math.round(z * 10), 3, 77) * 0.9)] as const),
  ],
  // Round 41: the wet runs stop just right of the door (to z 3 before): the concept's face is
  // dry with lichen there.
  runs: [[CONDUIT.ys[0] - 0.03, -6, 1.0]],
  stencil: [HALF + 0.24, 1.96],
  lichen: LICHEN,
};

/** The textured part of the wall face, with the door opening cut out of it. */
export function wallHero(): Buffers {
  const out = buffers();
  const ys = [HERO_Y0, 0, D.height, HERO.y1];
  for (let r = 0; r < 3; r++) {
    const y0 = ys[r] as number;
    const y1 = ys[r + 1] as number;
    const columns: readonly (readonly [(y: number) => number, (y: number) => number])[] = [
      [endZ, () => -HALF],
      [() => -HALF, () => HALF],
      [() => HALF, () => HERO_Z1],
    ];
    columns.forEach(([za, zb], k) => {
      if (r === 1 && k === 1) return;
      face(out, [[0, y0, za(y0)], [0, y0, zb(y0)], [0, y1, zb(y1)], [0, y1, za(y1)]], [-1, 0, 0], heroUv);
    });
  }
  return out;
}

/** The rest of the block, the door reveals and the hall behind them. */
export function block(): { concrete: Buffers; surround: Buffers; floor: Buffers; hall: Buffers } {
  const concrete = buffers();
  const surround = buffers();
  const floor = buffers();
  const hall = buffers();
  const z1 = T.z1 - T.doorZ;
  const top = T.top;
  const foot = -T.foot;
  const X = (y: number, z: number): V3 => [0, y, z];
  // Front face around the textured square.
  face(concrete, [X(foot, HERO_Z1), X(foot, z1), X(top, z1), X(top, HERO_Z1)], [-1, 0, 0]);
  face(concrete, [X(HERO.y1, endZ(HERO.y1)), X(HERO.y1, HERO_Z1), X(top, HERO_Z1), X(top, endZ(top))], [-1, 0, 0]);
  face(concrete, [X(foot, endZ(foot)), X(foot, HERO_Z1), X(HERO_Y0, HERO_Z1), X(HERO_Y0, endZ(HERO_Y0))], [-1, 0, 0]);
  // Battered end, far end, top.
  face(concrete, [[0, foot, endZ(foot)], [T.depth, foot, endZ(foot)], [T.depth, top, endZ(top)], [0, top, endZ(top)]], [0, 0, -1]);
  face(concrete, [[0, foot, z1], [T.depth, foot, z1], [T.depth, top, z1], [0, top, z1]], [0, 0, 1]);
  face(concrete, [[0, top, endZ(top)], [T.depth, top, endZ(top)], [T.depth, top, z1], [0, top, z1]], [0, 1, 0]);
  // A coping along the top of the face.
  box(concrete, [-0.06, top + 0.2, (endZ(top) + z1) / 2], [0.5, 0.4, z1 - endZ(top) + 0.3]);
  // Door reveals through the half-metre wall.
  const w = HALLWAY.wall;
  face(concrete, [[0, 0, -HALF], [w, 0, -HALF], [w, D.height, -HALF], [0, D.height, -HALF]], [0, 0, 1]);
  face(concrete, [[0, 0, HALF], [w, 0, HALF], [w, D.height, HALF], [0, D.height, HALF]], [0, 0, -1]);
  face(concrete, [[0, D.height, -HALF], [w, D.height, -HALF], [w, D.height, HALF], [0, D.height, HALF]], [0, -1, 0]);
  face(floor, [[-0.02, 0.001, -HALF], [w, 0.001, -HALF], [w, 0.001, HALF], [-0.02, 0.001, HALF]], [0, 1, 0]);
  // Round 39: no cast surround. Round 38's 12 cm proud jambs and block lintel read as a
  // protruding concrete box (both reviews); the concept's door sits in a slim steel frame set
  // flush in the wall (threshold-door.ts `buildFrame`, its face flange).
  // The hall: a skewed passage so the camera, which stands to one side, looks down its length.
  const plan = HALLWAY.plan;
  const centre: V3 = [(plan[0][0] + plan[2][0]) / 2, C.height / 2, (plan[0][1] + plan[2][1]) / 2];
  for (let i = 0; i < 3; i++) {
    const a = plan[i] as V2;
    const b = plan[i + 1] as V2;
    const mid: V3 = [(a[0] + b[0]) / 2, C.height / 2, (a[1] + b[1]) / 2];
    face(hall, [[a[0], 0, a[1]], [b[0], 0, b[1]], [b[0], C.height, b[1]], [a[0], C.height, a[1]]], sub(centre, mid));
  }
  const p0 = plan[0];
  const p3 = plan[3];
  face(hall, [[w, 0, p3[1]], [w, 0, -HALF], [w, C.height, -HALF], [w, C.height, p3[1]]], [1, 0, 0]);
  face(hall, [[w, 0, HALF], [w, 0, p0[1]], [w, C.height, p0[1]], [w, C.height, HALF]], [1, 0, 0]);
  face(hall, [[w, D.height, -HALF], [w, D.height, HALF], [w, C.height, HALF], [w, C.height, -HALF]], [1, 0, 0]);
  face(floor, plan.map((p): V3 => [p[0], 0, p[1]]), [0, 1, 0]);
  face(hall, plan.map((p): V3 => [p[0], C.height, p[1]]), [0, -1, 0]);
  return { concrete, surround, floor, hall };
}

/** The hall behind the door: plan corners (x, z), its axis and a point along it. */
export const HALLWAY = (() => {
  const wall = 0.5;
  // Round 41: turned 23 degrees off the wall normal (was 20), onto the sight line through the
  // gap the open leaf leaves (frame x 1412 to 1519): the hall's vanishing point stands at
  // x 1570, just past the gap's right edge, so the camera looks down its whole length and its left
  // wall recedes into the gap from about 12 m in (scratchpad r41/proj.mts).
  const turn = (23 * Math.PI) / 180;
  const axis: V2 = [Math.cos(turn), -Math.sin(turn)];
  const side: V2 = [-Math.sin(turn), -Math.cos(turn)];
  const p0: V2 = [wall, C.width / 2];
  const width0 = C.width + 0.2;
  const p1: V2 = [p0[0] + axis[0] * C.length, p0[1] + axis[1] * C.length];
  const p2: V2 = [p1[0] + side[0] * width0, p1[1] + side[1] * width0];
  const back = (p2[0] - wall) / axis[0];
  const p3: V2 = [wall, p2[1] - axis[1] * back];
  /** A point `s` metres along the middle of the hall, `lateral` metres to its left. */
  const width = width0;
  const c0: V2 = [p0[0] + side[0] * (width / 2), p0[1] + side[1] * (width / 2)];
  const at = (s: number, y: number, lateral = 0): V3 => [c0[0] + axis[0] * s + side[0] * lateral, y, c0[1] + axis[1] * s + side[1] * lateral];
  return { wall, axis, side, c0, width, plan: [p0, p1, p2, p3] as const, at };
})();

/** Steel inside the hall: pipes, a cabinet, a floor grate, a far rail. */
export function hallFittings(): { zinc: Buffers; iron: Buffers; pit: Buffers; lamp: Buffers } {
  const zinc = buffers();
  const iron = buffers();
  const pit = buffers();
  const lamp = buffers();
  const { axis, at } = HALLWAY;
  // Half the hall's width: the left wall stands at +H, the right at -H.
  const H = HALLWAY.width / 2;
  for (const [lateral, y, r] of [
    [H - 0.33, C.height - 0.22, 0.05],
    [H - 0.49, C.height - 0.2, 0.035],
    [-(H - 0.25), C.height - 0.16, 0.022],
    // Round 41: a low run along the left wall, so its line recedes with the floor's.
    [H - 0.09, 0.42, 0.045],
  ] as const) {
    // The hall is skewed, so a run on the left starts further in: it must not come out
    // through the front wall.
    const from = Math.max(0.3, (HALLWAY.wall + 0.08 - HALLWAY.c0[0] - HALLWAY.side[0] * lateral) / axis[0]);
    pipe(zinc, [at(from, y, lateral), at(C.length - 0.1, y, lateral)], r, 10);
    for (let s = from + 0.5; s < C.length; s += 1.5) obox(iron, at(s, y + r * 0.2, lateral), [0.04, r * 2 + 0.07, r * 2 + 0.05], axis[0], axis[1]);
  }
  // Round 41: switchgear on the left wall where it recedes into the gap past the leaf (concept:
  // a grey cabinet halfway down, conduits rising from it), a smaller box beyond, each with a
  // door seam, a handle and a conduit up to the ceiling run.
  for (const [s, w, h, y] of [
    [13.4, 0.62, 0.9, 1.35],
    [15.1, 0.45, 0.6, 1.5],
    [17.4, 0.62, 0.9, 1.35],
  ] as const) {
    obox(iron, at(s, y, H - 0.1), [w, h, 0.2], axis[0], axis[1]);
    obox(zinc, at(s, y, H - 0.21), [w - 0.06, h - 0.06, 0.02], axis[0], axis[1]);
    obox(iron, at(s + w / 2 - 0.08, y, H - 0.23), [0.03, 0.14, 0.03], axis[0], axis[1]);
    for (const ds of [-w / 4, w / 4]) pipe(zinc, [at(s + ds, y + h / 2, H - 0.06), at(s + ds, C.height - 0.2, H - 0.06)], 0.02, 8);
  }
  // Floor grate just inside the door, over a dark drain.
  const g0 = 0.75;
  const g1 = 1.85;
  face(pit, [at(g0, 0.004, 0.42), at(g1, 0.004, 0.42), at(g1, 0.004, -0.42), at(g0, 0.004, -0.42)], [0, 1, 0]);
  for (const lateral of [-0.44, 0.44]) obox(iron, at((g0 + g1) / 2, 0.02, lateral), [g1 - g0 + 0.06, 0.04, 0.04], axis[0], axis[1]);
  for (const s of [g0 - 0.02, g1 + 0.02]) obox(iron, at(s, 0.02, 0), [0.04, 0.04, 0.92], axis[0], axis[1]);
  for (let k = 0; k < 13; k++) obox(iron, at((g0 + g1) / 2, 0.022, -0.39 + k * 0.065), [g1 - g0, 0.03, 0.016], axis[0], axis[1]);
  for (let k = 1; k < 4; k++) obox(iron, at(g0 + (k * (g1 - g0)) / 4, 0.018, 0), [0.014, 0.022, 0.86], axis[0], axis[1]);
  // A rail across the far end (a stair head beyond it) and a small bulkhead light on the back wall.
  for (const y of [0.55, 1.02]) pipe(iron, [at(C.length - 1.6, y, -(H - 0.04)), at(C.length - 1.6, y, H - 0.04)], 0.021, 8);
  for (const lateral of [-(H - 0.06), 0, H - 0.06]) pipe(iron, [at(C.length - 1.6, 0, lateral), at(C.length - 1.6, 1.02, lateral)], 0.024, 8);
  // The back wall: a switch box and its conduit.
  obox(zinc, at(C.length - 0.06, 1.3, H - 0.25), [0.08, 0.2, 0.12], axis[0], axis[1]);
  pipe(zinc, [at(C.length - 0.06, 1.4, H - 0.25), at(C.length - 0.06, C.height - 0.2, H - 0.25)], 0.02, 8);
  void lamp;
  return { zinc, iron, pit, lamp };
}

// ---- conduit run -------------------------------------------------------------------------

/** Conduits along the wall, their supports, the junction box and the drops from it. */
export function conduits(): { zinc: Buffers; iron: Buffers } {
  const zinc = buffers();
  const iron = buffers();
  const z1 = T.z1 - T.doorZ - 0.3;
  const stand = -CONDUIT.stand - CONDUIT.radius;
  CONDUIT.ys.forEach((y, k) => {
    // Each run goes on round the corner and along the end face (concept: the pipes leave the
    // frame at the wall's edge). Round 36: turned into the wall short of the corner, the
    // three elbows and their collars stood stacked at the edge like a traffic light.
    const zc = endZ(y) + stand;
    const z0 = zc + 0.12;
    pipe(zinc, [[1.6, y, zc], ...bend([stand + 0.12, y, zc], [stand, y, zc], [stand, y, z0], 6), [stand, y, z1]], CONDUIT.radius, 12);
    // Couplings every few metres.
    for (let z = z0 + 1.3 + k * 0.4; z < z1; z += 3.05) tube(zinc, [stand, y, z - 0.04], [stand, y, z + 0.04], CONDUIT.radius + 0.008, CONDUIT.radius + 0.008, 12);
  });
  const mid = CONDUIT.ys[1];
  for (const z of SUPPORTS) {
    if (z < endZ(mid) + 0.15) continue;
    // Strut channel behind, a strap over each conduit, two anchor bolts.
    box(iron, [-0.018, mid, z], [0.036, 0.46, 0.045]);
    for (const y of CONDUIT.ys) {
      tube(iron, [stand, y, z - 0.016], [stand, y, z + 0.016], CONDUIT.radius + 0.007, CONDUIT.radius + 0.007, 12);
      box(iron, [-0.045, y + CONDUIT.radius + 0.012, z], [0.05, 0.012, 0.03]);
    }
    for (const y of [mid - 0.2, mid + 0.2]) tube(iron, [-0.036, y, z], [-0.05, y, z], 0.012, 0.009, 6);
  }
  // Junction box below the run: body, lid, corner screws, hubs.
  const b = CONDUIT.box;
  // Round 38: on a mounting plate with a strut behind it, so the box sits on the wall rather
  // than floating in front of it (round 37 review).
  box(iron, [-0.006, b.y, b.z], [0.012, b.h + 0.12, b.w + 0.1]);
  for (const sz of [-1, 1]) box(iron, [-0.02, b.y, b.z + sz * (b.w / 2 + 0.035)], [0.04, b.h + 0.2, 0.04]);
  box(zinc, [-0.097, b.y, b.z], [0.17, b.h, b.w]);
  box(zinc, [-0.176, b.y, b.z], [0.014, b.h + 0.03, b.w + 0.03]);
  for (const sy of [-1, 1]) for (const sz of [-1, 1]) tube(iron, [-0.183, b.y + sy * (b.h / 2 - 0.035), b.z + sz * (b.w / 2 - 0.035)], [-0.193, b.y + sy * (b.h / 2 - 0.035), b.z + sz * (b.w / 2 - 0.035)], 0.014, 0.01, 6);
  // Up into the lowest conduit of the run.
  for (const dz of [-0.1, 0.1]) {
    pipe(zinc, [[stand, b.y + b.h / 2, b.z + dz], [stand, CONDUIT.ys[0], b.z + dz]], 0.022, 10);
    tube(zinc, [stand, b.y + b.h / 2, b.z + dz], [stand, b.y + b.h / 2 + 0.05, b.z + dz], 0.032, 0.032, 10);
  }
  // Two lower conduits from the box to the corner.
  // The lower pair ends in a pull box near the corner.
  // Round 42: the lower pair and its pull box are gone (concept: one box on the run).
  const pull = Math.max(-4.36, endZ(b.y) + 0.3);
  for (const y of [] as number[]) {
    pipe(zinc, [[stand, y, b.z - b.w / 2], [stand, y, pull + 0.11]], 0.022, 10);
    tube(zinc, [stand, y, b.z - b.w / 2 - 0.05], [stand, y, b.z - b.w / 2], 0.032, 0.032, 10);
    for (const z of [-3.3, (pull - 3.3) / 2 - 0.05]) {
      tube(iron, [stand, y, z - 0.014], [stand, y, z + 0.014], 0.029, 0.029, 10);
      box(iron, [-0.02, y, z], [0.04, 0.07, 0.03]);
    }
  }

  // The drop from the box toward the door: down, a set to the right, down to a switch.
  const dropZ = b.z + 0.14;
  const drop: V3[] = [
    [stand, b.y - b.h / 2, dropZ],
    ...bend([stand, 2.3, dropZ], [stand, 2.18, dropZ], [stand, 2.18, dropZ + 0.12]),
    ...bend([stand, 2.18, dropZ + 0.42], [stand, 2.18, dropZ + 0.54], [stand, 2.06, dropZ + 0.54]),
    [stand, 1.32, dropZ + 0.54],
  ];
  pipe(zinc, drop, 0.02, 10);
  tube(zinc, [stand, b.y - b.h / 2 - 0.05, dropZ], [stand, b.y - b.h / 2, dropZ], 0.03, 0.03, 10);
  for (const y of [1.9, 1.55]) {
    tube(iron, [stand, y - 0.014, dropZ + 0.54], [stand, y + 0.014, dropZ + 0.54], 0.027, 0.027, 10);
    box(iron, [-0.02, y, dropZ + 0.54], [0.04, 0.03, 0.08]);
  }
  // Round 44: no switch box at its foot (concept: one box on the run, a plain drop beside the
  // door); the drop ends in a coupling and a gland into the wall.
  tube(zinc, [stand, 1.3, dropZ + 0.54], [stand, 1.36, dropZ + 0.54], 0.03, 0.03, 10);
  pipe(zinc, [[stand, 1.33, dropZ + 0.54], [-0.01, 1.33, dropZ + 0.54]], 0.02, 10);
  // Round 38: the conduit goes on from the switch down into the slab (it ended mid-wall).
  // Round 42: the drop ends at the switch (the run on down to the slab read as an extra
  // mid-wall conduit).
  // The feed to the lamp above the door.
  pipe(zinc, [[stand, CONDUIT.ys[0], LAMP.z], [stand, LAMP.y + 0.47 * LAMP.scale, LAMP.z]], 0.02, 10);
  tube(zinc, [stand, CONDUIT.ys[0] - 0.06, LAMP.z], [stand, CONDUIT.ys[0] - 0.01, LAMP.z], 0.03, 0.03, 10);
  return { zinc, iron };
}

// ---- lamps -------------------------------------------------------------------------------

/** A caged bulkhead head, origin at the middle of its glass: cap, jar and wire guard. */
function lampHead(iron: Buffers, glass: Buffers): void {
  const Y = (y: number): V3 => [0, y, 0];
  // Cast cap with a gland on top.
  tube(iron, Y(0.3), Y(0.24), 0.035, 0.045, 14);
  tube(iron, Y(0.24), Y(0.2), 0.06, 0.1, 18);
  tube(iron, Y(0.2), Y(0.13), 0.1, 0.168, 22);
  tube(iron, Y(0.13), Y(0.095), 0.172, 0.172, 22);
  // Glass jar: shoulder, belly, rounded base.
  const jar: readonly V2[] = [[0.1, 0.118], [0.03, 0.128], [-0.06, 0.122], [-0.13, 0.098], [-0.175, 0.06], [-0.19, 0.02]];
  for (let i = 0; i + 1 < jar.length; i++) {
    const a = jar[i] as V2;
    const b = jar[i + 1] as V2;
    tube(glass, Y(a[0]), Y(b[0]), a[1], b[1], 20);
  }
  // Guard: hoops and eight wires following the jar.
  const hoops: readonly V2[] = [[0.085, 0.14], [-0.02, 0.15], [-0.12, 0.128], [-0.2, 0.05]];
  for (const [y, r] of hoops) torus(iron, Y(y), [0, 1, 0], r, () => 0.0075, 22, 6);
  for (let k = 0; k < 8; k++) {
    const a = (k / 8) * Math.PI * 2;
    const at = (h: V2): V3 => [Math.cos(a) * h[1], h[0], Math.sin(a) * h[1]];
    for (let i = 0; i + 1 < hoops.length; i++) tube(iron, at(hoops[i] as V2), at(hoops[i + 1] as V2), 0.0055, 0.0055, 5);
  }
  tube(iron, Y(-0.2), Y(-0.225), 0.05, 0.012, 10);
}

/** The lamp over the door: a wall box, a swan-neck arm and the head hanging from it. */
export function wallLamp(): { iron: Buffers; glass: Buffers } {
  const iron = buffers();
  const glass = buffers();
  lampHead(iron, glass);
  // Built at pendant size, then scaled: the arm still meets the wall.
  const w = LAMP.reach / LAMP.scale;
  box(iron, [w - 0.04, 0.47, 0], [0.08, 0.2, 0.2]);
  tube(iron, [w - 0.08, 0.47, 0], [w - 0.1, 0.47, 0], 0.05, 0.04, 12);
  pipe(iron, [[w - 0.08, 0.47, 0], ...bend([0.12, 0.47, 0], [0, 0.47, 0], [0, 0.36, 0], 6), [0, 0.29, 0]], 0.021, 10);
  for (const b of [iron, glass]) for (let i = 0; i < b.position.length; i++) b.position[i] = (b.position[i] ?? 0) * LAMP.scale;
  return { iron, glass };
}

/** The lamp inside the hall, hanging from a short stem. */
export function pendantLamp(drop: number): { iron: Buffers; glass: Buffers } {
  const iron = buffers();
  const glass = buffers();
  lampHead(iron, glass);
  tube(iron, [0, 0.29, 0], [0, 0.3 + drop, 0], 0.016, 0.016, 8);
  tube(iron, [0, 0.3 + drop - 0.03, 0], [0, 0.3 + drop, 0], 0.07, 0.07, 12);
  return { iron, glass };
}

// ---- the door ----------------------------------------------------------------------------
// The leaf and its frame are modelling sessions with composed wear (threshold-door.ts, a
// cooked job); their dimensions live here so the scene and the wall texture agree.

/** The door stands this far inside the wall face: the concrete reveal is in front of it. */
export const DOOR_SET = 0.26;
export const FRAME = 0.065;
/** Hinge line of the leaf in site coordinates. */
export const DOOR_HINGE = [DOOR_SET - 0.03, 0, -HALF + FRAME + 0.004] as const;
export const LEAF = Object.freeze({ width: D.width - 2 * FRAME - 0.012, height: D.height - FRAME - 0.022, y0: 0.012, face: -0.02, back: 0.065 });
/** The window: a diamond-mesh panel in a heavy frame, upper middle of the leaf. */
export const WINDOW = Object.freeze({ z0: 0.3, z1: 0.8, y0: 1.36, y1: 1.98 });
const BAR = 0.085;
/** Rivet centres on the raised border, (z, y) on the leaf. */
export const RIVETS: readonly V2[] = (() => {
  const out: V2[] = [];
  const top = LEAF.y0 + LEAF.height;
  for (let y = LEAF.y0 + 0.06; y < top - 0.03; y += 0.16) out.push([0.02 + BAR / 2, y], [LEAF.width - BAR / 2, y]);
  for (let z = 0.02 + BAR + 0.1; z < LEAF.width - BAR - 0.05; z += 0.16) out.push([z, LEAF.y0 + BAR / 2], [z, top - BAR / 2], [z, 1.02]);
  return out;
})();
export const HANDLE = Object.freeze({ z: LEAF.width - 0.17, y: 1.05 });

/** The expanded-metal panel in the leaf window, mid-thickness, in the leaf frame. */
export function doorWindow(): Buffers {
  const mesh = buffers();
  const mx = (LEAF.face + LEAF.back) / 2;
  const scale = 1 / 0.42;
  face(mesh, [[mx, WINDOW.y0, WINDOW.z0], [mx, WINDOW.y0, WINDOW.z1], [mx, WINDOW.y1, WINDOW.z1], [mx, WINDOW.y1, WINDOW.z0]], [-1, 0, 0], (p) => [p[2] * scale, p[1] * scale]);
  return mesh;
}

// ---- walkway and rail --------------------------------------------------------------------

/** The slab in site coordinates: a strip along the rail that ends against the wall. */
export const SLAB = (() => {
  const edgeT = (side: number) => (T.wallX - RAIL.origin[0] + RAIL.dir[1] * side) / RAIL.dir[0];
  const corner = (t: number, side: number): V2 => {
    const p = railAt(t, side);
    return toSite(p[0], p[1]);
  };
  const left = -RAIL.margin;
  const right = RAIL.width;
  /** Counter-clockwise from above is not required: `face` orients it. */
  const outline: V2[] = [corner(RAIL.t0, left), corner(edgeT(left), left), corner(edgeT(right), right), corner(RAIL.t0, right)];
  return { outline, left, right, heroX: -9, heroZ0: -3.75, heroZ1: 7 };
})();

/** Signed distance (metres) from a site point to the rail line: positive on the slab side. */
export function railSide(x: number, z: number): number {
  const wx = x + T.wallX - RAIL.origin[0];
  const wz = z + T.doorZ - RAIL.origin[1];
  return -wx * RAIL.dir[1] + wz * RAIL.dir[0];
}
export const APRON_FEATURES: ApronFeatures = {
  doorZ: 0,
  wall: (x) => -x,
  edge: (x, z) => {
    const s = railSide(x, z);
    return Math.min(s - SLAB.left, SLAB.right - s);
  },
};
export const apronUv = (p: V3): V2 => [(p[2] - SLAB.heroZ0) / (SLAB.heroZ1 - SLAB.heroZ0), (p[0] - SLAB.heroX) / -SLAB.heroX];

/** Keep the part of a convex polygon where x >= limit (or <= limit when `below`). */
function clipX(poly: readonly V2[], limit: number, below: boolean): V2[] {
  const inside = (p: V2) => (below ? p[0] <= limit : p[0] >= limit);
  const out: V2[] = [];
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i] as V2;
    const b = poly[(i + 1) % poly.length] as V2;
    if (inside(a)) out.push(a);
    if (inside(a) !== inside(b)) {
      const t = (limit - a[0]) / (b[0] - a[0]);
      out.push([limit, a[1] + (b[1] - a[1]) * t]);
    }
  }
  return out;
}

/** The slab: the textured apron near the door, the plain strip behind, and its skirts. */
export function slab(): { apron: Buffers; concrete: Buffers } {
  const apron = buffers();
  const concrete = buffers();
  const near = clipX(SLAB.outline, SLAB.heroX, false);
  const far = clipX(SLAB.outline, SLAB.heroX, true);
  face(apron, near.map((p): V3 => [p[0], 0, p[1]]), [0, 1, 0], apronUv);
  face(concrete, far.map((p): V3 => [p[0], 0, p[1]]), [0, 1, 0]);
  // Skirts: deep on the open side where the ground falls away.
  const o = SLAB.outline;
  const skirt = (a: V2, b: V2, depth: number, toward: V3) => face(concrete, [[a[0], 0, a[1]], [b[0], 0, b[1]], [b[0], -depth, b[1]], [a[0], -depth, a[1]]], toward);
  const out: V3 = [RAIL.dir[1], 0, -RAIL.dir[0]];
  skirt(o[0] as V2, o[1] as V2, 3.2, out);
  skirt(o[3] as V2, o[2] as V2, 0.5, [-out[0], 0, -out[2]]);
  skirt(o[0] as V2, o[3] as V2, 1.5, [-RAIL.dir[0], 0, -RAIL.dir[1]]);
  return { apron, concrete };
}

/** Posts of the rail as parameters along it; the last one stands at the wall. */
export const RAIL_POSTS: readonly number[] = (() => {
  const out: number[] = [];
  for (let t = RAIL.t1 - 0.25; t > RAIL.t0; t -= 2.55) out.push(t);
  return out;
})();

/** Two-rail tubular handrail on bolted base plates. */
export function rail(): Buffers {
  const steel = buffers();
  const site = (t: number, y: number, side = 0): V3 => {
    const p = railAt(t, side);
    const s = toSite(p[0], p[1]);
    return [s[0], y, s[1]];
  };
  const dx = RAIL.dir[0];
  const dz = RAIL.dir[1];
  const first = RAIL_POSTS[RAIL_POSTS.length - 1] ?? RAIL.t0;
  const last = RAIL_POSTS[0] ?? RAIL.t1;
  // Rails sag a little between posts and are not quite straight: old steel.
  const wallT = (T.wallX - RAIL.origin[0]) / RAIL.dir[0];
  // Round 43: heavier pipe (was 0.031 / 0.027): the concept rail is a thick rusted pipe,
  // and from 2 m the thin one read as wire.
  for (const [y, r] of [[RAIL.height, 0.044], [0.56, 0.039]] as const) {
    const points: V3[] = [];
    for (let t = first - 0.25; t <= last + 0.001; t += 0.425) {
      const k = Math.round(t * 10);
      const sag = 0.012 * Math.sin(((t - last) / 2.55) * Math.PI) ** 2 + (hash2(k, y > 0.8 ? 1 : 2, 881) - 0.5) * 0.008;
      points.push(site(Math.min(t, last), y - sag, (hash2(k, 5, 883) - 0.5) * 0.012));
    }
    // On to the wall, where a flange takes the end.
    points.push(site(wallT - 0.01, y));
    pipe(steel, points, r, 12);
    tube(steel, site(wallT - 0.03, y), site(wallT, y), r + 0.025, r + 0.025, 14);
  }
  for (const t of RAIL_POSTS) {
    pipe(steel, [site(t, 0.02), site(t, RAIL.height + 0.012)], 0.048, 14);
    tube(steel, site(t, RAIL.height + 0.012), site(t, RAIL.height + 0.03), 0.04, 0.03, 12);
    // Weld collars where the rails pass the post.
    for (const y of [RAIL.height, 0.56]) tube(steel, site(t - 0.06, y), site(t + 0.06, y), 0.052, 0.052, 14);
    tube(steel, site(t, 0.03), site(t, 0.1), 0.07, 0.05, 14);
    // Round 43: a heavier base plate standing proud of the slab on a grout pad (concept: the
    // bolted foot reads clearly), with four big nuts on studs.
    obox(steel, site(t, 0.012), [0.36, 0.024, 0.36], dx, dz);
    obox(steel, site(t, 0.036), [0.3, 0.024, 0.3], dx, dz);
    for (const a of [-1, 1])
      for (const b of [-1, 1]) {
        const p = site(t + a * 0.11, 0.048, b * 0.11);
        tube(steel, p, [p[0], 0.075, p[2]], 0.026, 0.024, 6);
        tube(steel, [p[0], 0.075, p[2]], [p[0], 0.098, p[2]], 0.012, 0.011, 6);
      }
  }
  return steel;
}

// ---- ground cover ------------------------------------------------------------------------

/** A tuft of frost-bitten grass about `height` metres tall: curved blades from one root. */
export function tuft(seed: number, blades: number, height: number): Buffers {
  const out = buffers();
  for (let k = 0; k < blades; k++) {
    const r = (salt: number) => hash2(k, salt, seed);
    const yaw = r(1) * Math.PI * 2;
    // Round 45: more blades arch over (0.2 + r^1.5 x 1.25 before): low frosted mounds (concept),
    // not upright spikes.
    const lean = 0.35 + r(2) ** 1.2 * 1.6;
    const length = height * (0.45 + r(3) * 0.75);
    const width = 0.0032 + r(4) * 0.0035;
    const root: V2 = [(r(5) - 0.5) * 0.09, (r(6) - 0.5) * 0.09];
    const dx = Math.cos(yaw);
    const dz = Math.sin(yaw);
    const segments = 4;
    const base = out.position.length / 3;
    // Not every blade is rimed: dry straw shows between the frosted ones.
    // Round 38: most blades rimed (was 70 %), the rime heavier.
    // Round 39: three in four rimed, a neutral rime (round 38's cool white read as lavender
    // cards under the blue fill; a first round 39 pass at two thirds read as tan straw).
    // Round 44: subtle frost on dry tawny blades (round 43 reviews: too blue-white): half rimed, lighter.
    // Round 45: the concept's verge is white-grey hoarfrost, dense and pale, dry stalks between
    // (round 44 read as golden straw): four in five rimed, heavily.
    const frost = r(7) < 0.2 ? 0.15 * r(9) : 0.7 + r(7) * 0.3;
    for (let i = 0; i <= segments; i++) {
      const t = i / segments;
      // The blade rises, then bends over under its own weight.
      const bend = lean * t * t;
      const along = Math.sin(bend) * length * t;
      const up = Math.cos(bend * 0.8) * length * t;
      const w = width * (1 - t * 0.85);
      const px = root[0] + dx * along;
      const pz = root[1] + dz * along;
      for (const s of [-1, 1]) {
        out.position.push(px - dz * w * s, up, pz + dx * w * s);
        // Soft shading: mostly up, a little outward.
        const n = unit([dx * 0.35, 1, dz * 0.35]);
        out.normal.push(...n);
        out.uv.push(s * 0.5 + 0.5, t);
        // Dead straw at the root, white with hoar frost from a hand above the ground up.
        const tip = Math.min(1, Math.max(0, (t - 0.12) / 0.5)) ** 0.75 * frost;
        // Warm dead straw under a near-white rime (round 31 read as tan billboard grass at a
        // warm 0.5/0.47/0.41); the blue dusk gives it the cold cast the concept has.
        // Round 39: greyer dry straw, warm only at the root.
        // Round 45: grey-olive dead blades (round 44's tawny tip 0.28 / 0.2 / 0.095 read golden).
        const straw = [0.1 + t * 0.1, 0.095 + t * 0.09, 0.07 + t * 0.06];
        // Rime 0.5 and a little warm: at 0.72 under the blue sky fill the tufts glowed
        // lavender as if emissive (round 32 review).
        // Round 38: a cool white hoar (was a warm 0.5 / 0.49 / 0.45 that read as straw).
        // Round 39: a neutral pale rime (0.56 / 0.58 / 0.6 went lavender under the blue sky fill).
        // Round 42: the tips carry the heaviest rime (concept: white-frosted grass tips).
        // Round 45: brighter toward the tip (0.5 + 0.12 before): the concept's rime is near white.
        const white = 0.52 + 0.2 * Math.max(0, (t - 0.45) / 0.55) * frost;
        // Round 45: a touch of green in the rime: a neutral one rendered lavender between the amber
        // spill and the blue fill (round 43 rgb 102 / 84 / 88 against the concept's grey 73 / 73 / 73).
        out.color.push(straw[0] + (white - 0.06 - straw[0]) * tip, straw[1] + (white + 0.03 - straw[1]) * tip, straw[2] + (white - 0.16 - straw[2]) * tip, 1);
      }
    }
    for (let i = 0; i < segments; i++) {
      const a = base + i * 2;
      out.indices.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
    }
  }
  return out;
}

/** A dead stalk with a seed head. */
export function stalk(seed: number, height: number): Buffers {
  const out = buffers();
  const lean = (hash2(seed, 1, 3) - 0.5) * 0.25;
  const top: V3 = [lean * height, height, (hash2(seed, 2, 3) - 0.5) * 0.2 * height];
  tube(out, [0, 0, 0], top, 0.004, 0.0025, 4);
  for (let k = 0; k < 7; k++) {
    const t = 0.72 + (k / 7) * 0.28;
    const a = k * 2.4;
    const p: V3 = [top[0] * t, top[1] * t, top[2] * t];
    tube(out, p, [p[0] + Math.cos(a) * 0.03, p[1] + 0.035, p[2] + Math.sin(a) * 0.03], 0.006, 0.001, 4);
  }
  for (let i = 0; i < out.color.length; i += 4) {
    // Rimed: the frost greys the dead stem.
    out.color[i] = 0.42;
    out.color[i + 1] = 0.42;
    out.color[i + 2] = 0.42;
  }
  return out;
}

/** One fallen leaf in the XZ plane, curled: its sides roll up about the midrib and the tip lifts. */
export function leafCard(): Buffers {
  const out = buffers();
  const n = 6;
  // Round 40: a small drift of leaves per instance, each its own atlas leaf (threshold-surfaces.ts
  // `leafTexture`), turn, size and curl: one leaf repeated read as identical stickers.
  // [x, z, turn, scale, atlas quadrant, curl, lift]
  const drift: readonly (readonly [number, number, number, number, number, number, number])[] = [
    // Round 43: curled harder, some lifted on their curl and one overlapping another, so they
    // stand off the slab and the contact shadows find them (they read as flat cut-outs).
    [0, 0, 0, 1, 0, 1.2, 0],
    [0.42, 0.18, 2.1, 0.8, 1, 1.6, 0.04],
    [-0.3, 0.35, 4.0, 0.7, 2, 0.5, 0.015],
    [0.15, -0.45, 5.3, 0.85, 3, 1.3, 0.03],
    [0.22, 0.05, 1.2, 0.6, 3, 0.9, 0.06],
  ];
  for (const [ox, oz, turn, scale, q, curl, lift] of drift) {
    const base = out.position.length / 3;
    const ct = Math.cos(turn);
    const st = Math.sin(turn);
    // Dry and curled: the sides roll up about the midrib and the tip lifts, more on some.
    const height = (x: number, z: number) => curl * (0.75 * z * z + 0.4 * Math.max(0, x) ** 2 + 0.12 * x * z) + lift;
    const u0 = (q % 2) * 0.5;
    const v0 = Math.floor(q / 2) * 0.5;
    for (let j = 0; j <= n; j++)
      for (let i = 0; i <= n; i++) {
        const x = i / n - 0.5;
        const z = j / n - 0.5;
        const e = 1e-3;
        const dx = (height(x + e, z) - height(x - e, z)) / (2 * e);
        const dz = (height(x, z + e) - height(x, z - e)) / (2 * e);
        const l = Math.hypot(dx, 1, dz);
        const nx = -dx / l;
        const nz = -dz / l;
        out.position.push(ox + (x * ct - z * st) * scale, height(x, z) * scale, oz + (x * st + z * ct) * scale);
        out.normal.push(nx * ct - nz * st, 1 / l, nx * st + nz * ct);
        out.uv.push(u0 + (i / n) * 0.5, v0 + (j / n) * 0.5);
        out.color.push(1, 1, 1, 1);
      }
    for (let j = 0; j < n; j++)
      for (let i = 0; i < n; i++) {
        const k = base + j * (n + 1) + i;
        out.indices.push(k, k + n + 1, k + 1, k + 1, k + n + 1, k + n + 2);
      }
  }
  return out;
}
