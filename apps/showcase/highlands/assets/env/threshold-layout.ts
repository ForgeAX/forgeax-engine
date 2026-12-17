// One authority for the service structure of shot 2 ("Threshold"): a portal block on the
// bank below the dam, the walkway that reaches it, its rail, and the capture camera.
// Terrain carving, meshes, lights, scatter and the camera all read it. World metres.
//
// The picture fixes the arrangement: the wall is on the camera's right and recedes to the
// left, parallel to the dam, with the dam beyond its corner. Looking upstream (+X) the
// right-hand side is +Z, so the block stands on the higher-Z bank.
import { ACTIVE_SHOT } from '../shared/active-shot.ts';
import { DAM, gorgeFloorY, gorgeZ } from './dam-layout.ts';

export const THRESHOLD = Object.freeze({
  /** X of the wall face at walkway level; the face looks downstream (-X). */
  wallX: -2.9,
  /** Z of the middle of the door opening. */
  doorZ: 7.3,
  /** Walkway and corridor floor. */
  floorY: DAM.crestY - 21,
  /** The block: from the wall face back into the bank, and along the wall. */
  depth: 11,
  z0: 2.3,
  z1: 20.5,
  /** Height of the block above the walkway and how far it goes below it. */
  top: 11,
  foot: 24,
  /** Run per metre of height: the face leans back, the end face (z0) leans inward. */
  faceBatter: 0,
  // Round 36: 0.2 (was 0.1); the concept's corner leans visibly, wider at the foot.
  endBatter: 0.2,
  // Round 36: 30 degrees (was 40). From the eye, 41 degrees off the wall's normal, the leaf
  // at 40 showed little more than its edge; at 30 it covers half the opening (concept: two
  // thirds) and still lets the hall light out onto the wet slab, which 24 shut off.
  door: Object.freeze({ width: 1.4, height: 2.4, recess: 0.38, openDeg: 30 }),
  // Round 41: 20 m long and 1.35 m wide (was 11 x 2.1). Through the gap the leaf leaves, the
  // 11 m hall ended in a lit end wall at the door's own scale: a shallow bright box (both
  // round 40 reviews). The concept's corridor recedes past two or three lamps to a small lit end.
  corridor: Object.freeze({ length: 20, width: 1.35, height: 2.75 }),
});

/** X of the battered wall face at world height y. */
export const wallFaceX = (y: number) => THRESHOLD.wallX + THRESHOLD.faceBatter * (y - THRESHOLD.floorY);
/** Z of the battered end face at world height y. */
export const wallEndZ = (y: number) => THRESHOLD.z0 + THRESHOLD.endBatter * (y - THRESHOLD.floorY);

/** The rail along the open edge of the walkway: a line that meets the wall left of the door. */
export const RAIL = Object.freeze({
  origin: [-10.31, 8.99] as const,
  dir: [0.848, -0.53] as const,
  /** Parameter range of the rail and of the walkway slab. */
  t0: -13,
  t1: 8.62,
  /** Width of the slab to the right of the rail and its margin beyond the rail. */
  width: 3.9,
  margin: 0.55,
  height: 1.05,
});
export const railAt = (t: number, side = 0): readonly [number, number] => [
  RAIL.origin[0] + RAIL.dir[0] * t - RAIL.dir[1] * side,
  RAIL.origin[1] + RAIL.dir[1] * t + RAIL.dir[0] * side,
];
/** Z of the rail line at world X. */
export const railZ = (x: number) => RAIL.origin[1] + ((x - RAIL.origin[0]) / RAIL.dir[0]) * RAIL.dir[1];

/**
 * Round 39: where the dawn cook stands the site. Everything in this file is laid out in the
 * site's own frame, which is the world as the other cooks have it (the bank right below the
 * dam, where play mode starts). From there the dam's wing was 130 to 180 m off and filled the
 * frame's left third down to a river level with the walkway. The concept's dam is a far,
 * receding crest (frame x 90 to 600, y 330 to 250) with its foot about 300 px under it, seen
 * from an eye 1.7 m over the walkway pitched 4.3 degrees down (horizon y 400; its rail posts
 * and door give both). A least-squares solve over crest and toe, the dam fixed in the world
 * and the site's heading kept (scratchpad r39/solve3.mts, solve7.mts: the dam's higher-Z end
 * also behind the wall's corner, else the bank beyond it stood in the vista as a green slope),
 * stands the eye 280 to 330 m from the wing: the site moves 70 m downstream, 157 m onto the
 * higher-Z bank and 3.3 m up, and
 * the ground under its sightlines is carved into a valley (terrain-field.ts `dawnValley`).
 * Block, walkway, rail, bench, ground cover and camera all move by this one offset.
 */
export const SITE_SHIFT: readonly [number, number, number] = ACTIVE_SHOT === 'threshold' ? [-70.4, 3.3, 157] : [0, 0, 0];
/** World position of a point given in the site frame. */
export const siteToWorld = (x: number, y: number, z: number): readonly [number, number, number] => [x + SITE_SHIFT[0], y + SITE_SHIFT[1], z + SITE_SHIFT[2]];

/**
 * Shot 2: 35 mm lens on a 16:9 gate, past the wall's corner at the dam's lower-Z reach and
 * the bottom outlet (dam-layout.ts `OUTLET`) falling into the gorge. Round 39 (dawn cook):
 * eye 1.72 m over the walkway (was 1.2) pitched 4.3 degrees down (was 0.3 up), which puts
 * the door at frame y 190 to 860 as in the concept. Other cooks keep the old pose: their
 * keep-outs and sightline caps read it.
 */
const DAWN = ACTIVE_SHOT === 'threshold';
const EYE = siteToWorld(-9.6, THRESHOLD.floorY + (DAWN ? 1.72 : 1.2), 11);
const YAW = (41 * Math.PI) / 180;
const PITCH = ((DAWN ? -4.3 : 0.3) * Math.PI) / 180;
export const SHOT2 = Object.freeze({
  position: EYE,
  target: [
    EYE[0] + 10 * Math.cos(YAW) * Math.cos(PITCH),
    EYE[1] + 10 * Math.sin(PITCH),
    EYE[2] - 10 * Math.sin(YAW) * Math.cos(PITCH),
  ] as const,
  fov: 0.562,
});

/**
 * Shot 2's frame as seen in plan: depth along the view and frame x of a world (x, z), and
 * the eye. Its pitch only tilts the view; frame x does not depend on height.
 */
export function shot2Plan(x: number, z: number): { readonly depth: number; readonly px: number } {
  const e = SHOT2.position;
  const fx = Math.cos(YAW);
  const fz = -Math.sin(YAW);
  const dx = x - e[0];
  const dz = z - e[2];
  const depth = dx * fx + dz * fz;
  const across = -dx * fz + dz * fx;
  return { depth, px: 960 + (540 / Math.tan(SHOT2.fov / 2)) * (across / Math.max(depth, 1e-3)) };
}

/**
 * Round 39, dawn cook: the river under shot 2's walkway. From the stilling basin below the
 * outlet it bends toward the site and runs 40 to 60 m left of and 21 m under the eye
 * (concept: white water from the fall down to the frame's lower-left corner), then away
 * downstream. World XZ; the middle points are rays through frame (190, 620), (200, 700),
 * (185, 800) and (150, 1000) onto the water.
 */
export const DAWN_RIVER: readonly (readonly [number, number])[] = [
  [46, -80],
  [30, -50],
  [8.3, -9],
  [-15.1, 39],
  [-32.1, 70.8],
  [-49.3, 102.6],
  [-64, 124],
  [-95, 137],
  [-150, 145],
  [-240, 150],
];
/** Distance in plan from the dawn river's course. */
export function dawnRiverDistance(x: number, z: number): number {
  let best = Number.POSITIVE_INFINITY;
  for (let i = 0; i + 1 < DAWN_RIVER.length; i++) {
    const [ax, az] = DAWN_RIVER[i] as readonly [number, number];
    const [bx, bz] = DAWN_RIVER[i + 1] as readonly [number, number];
    const vx = bx - ax;
    const vz = bz - az;
    const t = clamp01(((x - ax) * vx + (z - az) * vz) / (vx * vx + vz * vz));
    best = Math.min(best, Math.hypot(x - ax - vx * t, z - az - vz * t));
  }
  return best;
}

const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
const smooth = (a: number, b: number, v: number) => {
  const t = clamp01((v - a) / (b - a));
  return t * t * (3 - 2 * t);
};

/** Z of the edge of the bench on the higher-Z bank: below it the ground falls to the river. */
function benchEdgeZ(x: number): number {
  const back = THRESHOLD.wallX + THRESHOLD.depth;
  const z = THRESHOLD.z0 - 0.8;
  if (x >= back) return z + (-36 - z) * clamp01((x - back) / (64 - back));
  if (x >= THRESHOLD.wallX) return z;
  if (x >= THRESHOLD.wallX - 10) return railZ(x) - RAIL.margin;
  return railZ(THRESHOLD.wallX - 10) - RAIL.margin + (THRESHOLD.wallX - 10 - x) * 0.12;
}

/**
 * The bay cut into the higher-Z bank below the dam: a bench at walkway level, a cut slope
 * above it and a fall to the stilling basin below. Returns the ground height given the
 * gorge-carved height `h` at world (x, z); `bump` is a small signed roughness term. The bay
 * moves with the site (`SITE_SHIFT`); its fall keeps the shape it has above the gorge.
 */
export function thresholdGround(x: number, z: number, h: number, bump: number): number {
  return benchGround(x - SITE_SHIFT[0], z - SITE_SHIFT[2], h - SITE_SHIFT[1], bump) + SITE_SHIFT[1];
}

/** `thresholdGround` in the site frame. */
function benchGround(x: number, z: number, h: number, bump: number): number {
  const weight = smooth(-44, -18, x) * (1 - smooth(60, 72, x));
  const gz = gorgeZ(x);
  if (weight <= 0 || z <= gz) return h;
  const edge = benchEdgeZ(x);
  let cut: number;
  if (z < edge) {
    const t = clamp01((z - (gz + 10)) / (edge - (gz + 10)));
    // Upstream of the portal block, where shot 1 looks across the gorge at it, the slope is
    // a stepped granite wall: sheer pitches between ledges. Below shot 2's frame.
    const cliffs = smooth(14, 24, x) * (1 - smooth(54, 62, x));
    const q = t ** 1.25 * 4;
    const stepped = (Math.floor(q) + smooth(0.2, 0.45, q - Math.floor(q))) / 4;
    const profile = t ** 1.25 + (stepped - t ** 1.25) * cliffs;
    cut = gorgeFloorY(x) + (THRESHOLD.floorY - 1.3 - gorgeFloorY(x)) * profile + bump * 2.2 * Math.sin(t * Math.PI);
  } else {
    const flat = x >= THRESHOLD.wallX - 1 && x <= THRESHOLD.wallX + THRESHOLD.depth + 1 ? 11 : 6.5;
    cut = THRESHOLD.floorY - 0.16 + Math.max(0, z - edge - flat) * 0.9;
  }
  return h + (Math.min(h, cut) - h) * weight;
}

