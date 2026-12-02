// One authority for shot 1 ("Approach"): the track on the lower-Z bank, the rim it follows,
// the valley wall below the rim, the river that leaves the stilling basin, the station
// building, the rover and the capture camera. Terrain carving, the ground mesh, the fence,
// scatter and the scene all read it. World metres; +X is upstream, the dam runs along Z.
//
// The picture fixes the arrangement: the eye stands above the track on the lower-Z bank and
// looks upstream and across the valley, so the dam is seen obliquely from downstream with
// its near end left of centre and its face falling into the gorge on the right. The track
// comes in under the eye, climbs away to the left to the station and bends back behind it
// to the dam's near end; the rim of the valley keeps right of it. Places the picture fixes
// are written in the camera's own frame (`fromCamera`): metres ahead and to the left.
import { DAM, gorgeZ, RIVER } from './dam-layout.ts';
import { fbm2, ridged2 } from './noise.ts';
import { TERRAIN } from './terrain-constants.ts';
import { TIME_OF_DAY } from '../shared/time-of-day.ts';

const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
const smooth = (a: number, b: number, v: number) => {
  const t = clamp01((v - a) / (b - a));
  return t * t * (3 - 2 * t);
};
const mix = (a: number, b: number, t: number) => a + (b - a) * t;

// ---- camera ------------------------------------------------------------------------------

/**
 * Heading of the view from +X toward +Z, pitch (negative looks down) and vertical field of
 * view: a 30 mm lens on a 16:9 gate. Solved in round 35 from the concept's geometry
 * (JOURNAL.md, "Round 35 shot 1"): the crest's near end at (650, 525) and far end at
 * (1640, 488) of a 1920x1080 frame, the toe under the spillway at y 790, the horizon at
 * y 352. The eye stands about 220 m downstream of the dam and 75 m to the lower-Z side of
 * the gorge, looking almost straight upstream: the dam runs across the frame with its near
 * end swung toward the eye, the lake opens above the crest and the gorge leaves to the
 * lower right. (Rounds 22 to 34 looked from 130 m off at 42.6 degrees: the wing came at
 * the eye as an inclined slab and the far bank hid the lake.)
 */
const VIEW = Object.freeze({ azimuth: (8.95 * Math.PI) / 180, pitch: (-6.7 * Math.PI) / 180, fov: (37.3 * Math.PI) / 180 });
/** Plan position of the eye, and its height above the track. */
const CAMERA = Object.freeze([-144.0, -146.04] as const);
const EYE_HEIGHT = 3.2;
const AHEAD = [Math.cos(VIEW.azimuth), Math.sin(VIEW.azimuth)] as const;
/** Plan unit vector of the view of shot 1. */
export const AHEAD_PLAN = AHEAD;
/** Plan position of a place given in the camera's frame: metres ahead along the view, and to its left. */
export const fromCamera = (ahead: number, left: number): readonly [number, number] => [
  CAMERA[0] + ahead * AHEAD[0] + left * AHEAD[1],
  CAMERA[1] + ahead * AHEAD[1] - left * AHEAD[0],
];
/** The inverse: [ahead, left] of a plan position. */
export const toCamera = (x: number, z: number): readonly [number, number] => [
  (x - CAMERA[0]) * AHEAD[0] + (z - CAMERA[1]) * AHEAD[1],
  (x - CAMERA[0]) * AHEAD[1] - (z - CAMERA[1]) * AHEAD[0],
];

// ---- track -------------------------------------------------------------------------------

/**
 * Height of the track by world X: level under the eye and past the station, then the long
 * fall to the crest. The eye stands about 24 m above the lake, which opens the water behind
 * the crest into a band.
 */
const BENCH: readonly (readonly [number, number])[] = [
  [-330, 15.0],
  [-170, 15.3],
  [-144, 15.5],
  [-120, 15.6],
  [-96, 15.7],
  [-84, 15.6],
  // Past the station the track falls away at once (round 35): the eye looks along it to the
  // dam's near end, and a bench held at 10 m stood over the wing as a tan mound.
  [-74, 14.6],
  [-60, 11.5],
  [-40, 7.0],
  [-10, 2.5],
  [30, 0.0],
  [56, -0.8],
  [68, DAM.crestY],
  [120, DAM.crestY],
];
export function benchY(x: number): number {
  for (let i = 1; i < BENCH.length; i++) {
    const [x1, y1] = BENCH[i] as readonly [number, number];
    if (x <= x1) {
      const [x0, y0] = BENCH[i - 1] as readonly [number, number];
      return mix(y0, y1, smooth(x0, x1, x) * 0.5 + clamp01((x - x0) / (x1 - x0)) * 0.5);
    }
  }
  return DAM.crestY;
}

/**
 * The centre line in the camera's frame: in under the eye, away to the upper left past the
 * rover, round to the right in front of the station, then behind it on to the dam's near end.
 */
const TRACK_VIEW: readonly (readonly [number, number])[] = [
  [-80, -34],
  [-40, -15],
  [-16, -8.6],
  [0, -3.0],
  [8.6, 1.2],
  [16, 5.2],
  // Round 35: from the rover on, a little further left than before, so the rim beside the
  // station falls away under the sightlines to the dam's near end (frame x 650 to 760).
  [24, 9.2],
  [31, 11.0],
  [38, 12.0],
  [48, 12.8],
  // Past the station the track keeps left of the sightlines to the dam's wing and comes to
  // its near end from the left, so the wing shows over the falling bank.
  [62, 15.5],
  [85, 22],
  [115, 30],
  [150, 37],
  [185, 42],
];
/** Control points of the track centre line (x, z), from downstream to the dam crest. */
const TRACK_POINTS: readonly (readonly [number, number])[] = [...TRACK_VIEW.map(([a, l]) => fromCamera(a, l)), [DAM.x - 1.5, DAM.z0 - 2.2]];
export const TRACK = Object.freeze({ halfWidth: 1.75, step: 0.5 });

interface TrackTable {
  readonly x: Float64Array;
  readonly z: Float64Array;
  /** Unit tangent. */
  readonly tx: Float64Array;
  readonly tz: Float64Array;
  /** Arc length. */
  readonly s: Float64Array;
  readonly count: number;
  readonly bounds: readonly [number, number, number, number];
}
const TRACK_TABLE: TrackTable = (() => {
  const xs: number[] = [];
  const zs: number[] = [];
  const P = TRACK_POINTS;
  const at = (i: number) => P[Math.max(0, Math.min(P.length - 1, i))] as readonly [number, number];
  for (let i = 0; i + 1 < P.length; i++) {
    const [p0, p1, p2, p3] = [at(i - 1), at(i), at(i + 1), at(i + 2)];
    const length = Math.hypot(p2[0] - p1[0], p2[1] - p1[1]);
    const n = Math.max(2, Math.ceil(length / 0.25));
    for (let k = 0; k < n; k++) {
      const t = k / n;
      const c = (a: number, b: number, cc: number, d: number) =>
        0.5 * (2 * b + (-a + cc) * t + (2 * a - 5 * b + 4 * cc - d) * t * t + (-a + 3 * b - 3 * cc + d) * t * t * t);
      xs.push(c(p0[0], p1[0], p2[0], p3[0]));
      zs.push(c(p0[1], p1[1], p2[1], p3[1]));
    }
  }
  // Resample to even arc length.
  const x: number[] = [xs[0] as number];
  const z: number[] = [zs[0] as number];
  let carry = 0;
  for (let i = 1; i < xs.length; i++) {
    let ax = xs[i - 1] as number;
    let az = zs[i - 1] as number;
    const bx = xs[i] as number;
    const bz = zs[i] as number;
    let seg = Math.hypot(bx - ax, bz - az);
    while (carry + seg >= TRACK.step) {
      const f = (TRACK.step - carry) / seg;
      ax += (bx - ax) * f;
      az += (bz - az) * f;
      x.push(ax);
      z.push(az);
      seg = Math.hypot(bx - ax, bz - az);
      carry = 0;
    }
    carry += seg;
  }
  const n = x.length;
  const tx = new Float64Array(n);
  const tz = new Float64Array(n);
  const s = new Float64Array(n);
  let x0 = Infinity;
  let x1 = -Infinity;
  let z0 = Infinity;
  let z1 = -Infinity;
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, i - 1);
    const b = Math.min(n - 1, i + 1);
    const dx = (x[b] as number) - (x[a] as number);
    const dz = (z[b] as number) - (z[a] as number);
    const l = Math.hypot(dx, dz) || 1;
    tx[i] = dx / l;
    tz[i] = dz / l;
    s[i] = i * TRACK.step;
    x0 = Math.min(x0, x[i] as number);
    x1 = Math.max(x1, x[i] as number);
    z0 = Math.min(z0, z[i] as number);
    z1 = Math.max(z1, z[i] as number);
  }
  return { x: Float64Array.from(x), z: Float64Array.from(z), tx, tz, s, count: n, bounds: [x0, x1, z0, z1] };
})();
export const TRACK_LENGTH = (TRACK_TABLE.count - 1) * TRACK.step;

/** Point on the centre line at arc length `s`, `side` metres to its right (toward the valley). */
export function trackPoint(s: number, side = 0): readonly [number, number] {
  const T = TRACK_TABLE;
  const f = Math.max(0, Math.min(T.count - 1.001, s / TRACK.step));
  const i = Math.floor(f);
  const t = f - i;
  const x = mix(T.x[i] as number, T.x[i + 1] as number, t);
  const z = mix(T.z[i] as number, T.z[i + 1] as number, t);
  const tx = mix(T.tx[i] as number, T.tx[i + 1] as number, t);
  const tz = mix(T.tz[i] as number, T.tz[i + 1] as number, t);
  return [x - tz * side, z + tx * side];
}
export function trackTangent(s: number): readonly [number, number] {
  const T = TRACK_TABLE;
  const i = Math.max(0, Math.min(T.count - 1, Math.round(s / TRACK.step)));
  return [T.tx[i] as number, T.tz[i] as number];
}

export interface TrackNear {
  /** Arc length of the nearest centre-line point. */
  readonly s: number;
  /** Signed distance: positive to the right of travel (the valley side). */
  readonly side: number;
}
const FAR: TrackNear = Object.freeze({ s: 0, side: 1e9 });
/** Nearest point of the track, or a far result when the position is more than `reach` away. */
export function trackNear(x: number, z: number, reach = 60): TrackNear {
  const T = TRACK_TABLE;
  const b = T.bounds;
  if (x < b[0] - reach || x > b[1] + reach || z < b[2] - reach || z > b[3] + reach) return FAR;
  let best = 1e18;
  let bi = 0;
  for (let i = 0; i < T.count; i += 8) {
    const d = ((T.x[i] as number) - x) ** 2 + ((T.z[i] as number) - z) ** 2;
    if (d < best) {
      best = d;
      bi = i;
    }
  }
  const lo = Math.max(0, bi - 8);
  const hi = Math.min(T.count - 1, bi + 8);
  for (let i = lo; i <= hi; i++) {
    const d = ((T.x[i] as number) - x) ** 2 + ((T.z[i] as number) - z) ** 2;
    if (d < best) {
      best = d;
      bi = i;
    }
  }
  if (best > reach * reach) return FAR;
  const dx = x - (T.x[bi] as number);
  const dz = z - (T.z[bi] as number);
  const along = dx * (T.tx[bi] as number) + dz * (T.tz[bi] as number);
  const side = -dx * (T.tz[bi] as number) + dz * (T.tx[bi] as number);
  return { s: (T.s[bi] as number) + along, side };
}

/**
 * The hero ground mesh (approach-parts.ts) carries the track with its ruts and puddles at a
 * finer grain than the 2 m terrain grid. The terrain is cut this far below it there, so the
 * mesh is the surface and its edges run down into the terrain.
 */
export const TRENCH = Object.freeze({ depth: 0.45, inner: 4.9, outer: 6.6, lead: 9 });
export function trackTrench(near: TrackNear): number {
  if (near.side > 1e8) return 0;
  const along = smooth(STAND_S - TRENCH.lead - 3, STAND_S - TRENCH.lead, near.s) * (1 - smooth(TRACK_LENGTH - 5, TRACK_LENGTH - 2, near.s));
  return TRENCH.depth * along * (1 - smooth(TRENCH.inner, TRENCH.outer, Math.abs(near.side)));
}

// ---- the shot ----------------------------------------------------------------------------

/** Arc length of the track where the eye stands over it. */
export const STAND_S = trackNear(CAMERA[0], CAMERA[1]).s;
/** Height of the track at arc length `s`. */
export const trackY = (s: number): number => benchY(trackPoint(s)[0]);
/**
 * The capture camera stands a little behind and above the layout eye (`CAMERA`), which
 * every camera-frame place above is written in, and turns a degree left: the station sits
 * whole inside the left edge and the dam a little further right (round 30; the concept has
 * the station whole at 0.03 to 0.24 of the width). Moving the layout eye itself would move
 * the track, station and terrain carving with it.
 */
const SHOT_OFFSET = Object.freeze({ back: 1, up: 1.3, pitch: (-6.7 * Math.PI) / 180, turn: 0 });
const SHOT_AZIMUTH = VIEW.azimuth + SHOT_OFFSET.turn;
const EYE = [
  CAMERA[0] - SHOT_OFFSET.back * AHEAD[0],
  trackY(STAND_S) + EYE_HEIGHT + SHOT_OFFSET.up,
  CAMERA[1] - SHOT_OFFSET.back * AHEAD[1],
] as const;
/** Shot 1: an elevated three-quarter view, eye 4.7 m above the track. See `VIEW` and `SHOT_OFFSET`. */
export const SHOT1 = Object.freeze({
  position: EYE,
  target: [
    EYE[0] + 10 * Math.cos(SHOT_AZIMUTH) * Math.cos(SHOT_OFFSET.pitch),
    EYE[1] + 10 * Math.sin(SHOT_OFFSET.pitch),
    EYE[2] + 10 * Math.sin(SHOT_AZIMUTH) * Math.cos(SHOT_OFFSET.pitch),
  ] as const,
  fov: VIEW.fov,
});

// ---- rim, valley wall and river ----------------------------------------------------------

/**
 * The fence stands on the valley side of the track, `side` metres right of its centre line.
 * Beyond it the ground is a shoulder that falls to the rim.
 */
export const FENCE = Object.freeze({ side: 2.35, height: 1.15, post: 2.6 });
export const SHOULDER = Object.freeze({ from: FENCE.side + 0.3, slope: 0.8 });
/**
 * Distance from the centre line to the rim. Beside the eye the bank is a little wider and carries the
 * lower right of the picture; further on the rim closes in, and past the station it keeps
 * as close as the fence allows, because the eye looks along it to the dam's near end.
 */
export const rimSide = (s: number): number => 5.6 + 2.8 * (1 - smooth(11, 24, s - STAND_S)) - 2.4 * smooth(26, 38, s - STAND_S);
/** How far the shoulder has fallen `side` metres right of the centre line: gentler beside the eye, steep beyond. */
export function shoulderDrop(s: number, side: number): number {
  const over = Math.max(0, side - SHOULDER.from);
  const slope = mix(0.33, SHOULDER.slope, smooth(12, 30, s - STAND_S)) + 0.8 * smooth(26, 38, s - STAND_S);
  return slope * over;
}

/** The rim as a table by world X (the track runs upstream all the way, so X is monotonic). */
const RIM = (() => {
  const x: number[] = [];
  const z: number[] = [];
  for (let s = 0; s <= TRACK_LENGTH; s += 1) {
    const p = trackPoint(s, rimSide(s));
    if (x.length > 0 && p[0] <= (x[x.length - 1] as number) + 0.05) continue;
    x.push(p[0]);
    z.push(p[1]);
  }
  return { x, z, count: x.length };
})();
/** Z of the rim of the valley on the lower-Z bank: the fence stands inside it. */
export function rimZ(x: number): number {
  const R = RIM;
  // The corner where the dam's face meets the bank.
  const x1 = DAM.x - DAM.crestWidth / 2;
  const z1 = DAM.z0 + 1;
  const first = R.x[0] as number;
  const last = R.x[R.count - 1] as number;
  let z: number;
  if (x <= first) z = (R.z[0] as number) + ((x - first) * ((R.z[1] as number) - (R.z[0] as number))) / ((R.x[1] as number) - first);
  else if (x >= last) z = mix(R.z[R.count - 1] as number, z1, clamp01((x - last) / Math.max(0.01, x1 - last)));
  else {
    let lo = 0;
    let hi = R.count - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if ((R.x[mid] as number) <= x) lo = mid;
      else hi = mid;
    }
    z = mix(R.z[lo] as number, R.z[hi] as number, (x - (R.x[lo] as number)) / ((R.x[hi] as number) - (R.x[lo] as number)));
  }
  // Close on the corner over the last stretch, and wander a little on the way.
  const end = smooth(x1 - 26, x1 - 2, x);
  const line = (R.z[R.count - 1] as number) + ((z1 - (R.z[R.count - 1] as number)) * (x - last)) / Math.max(0.01, x1 - last);
  const wander = 1.0 * Math.sin((x - CAMERA[0]) / 11) * smooth(30, 46, x - CAMERA[0]) * smooth(0, 14, x1 - x);
  z = mix(z + wander, Math.min(z, line), end);
  // Far downstream the valley closes back to the old gorge.
  return mix(gorgeZ(x) - 40, z, smooth(-350, -240, x));
}

/** Height of the ground at the rim by world X, where the shoulder ends and the rock wall starts. */
const RIM_TOP = (() => {
  const x0 = -360;
  const n = 450;
  const y = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const x = x0 + i;
    const near = trackNear(x, rimZ(x), 40);
    y[i] = near.side > 1e8 ? benchY(x) : trackY(near.s) - shoulderDrop(near.s, near.side);
  }
  return (x: number) => {
    const f = Math.max(0, Math.min(n - 1.001, x - x0));
    const i = Math.floor(f);
    return mix(y[i] as number, y[i + 1] as number, f - i);
  };
})();

/**
 * The river after the stilling basin: centre line (x, z) and half width, going downstream.
 * Round 35: from the basin it crosses to the higher-Z side and runs under the far wall of
 * the gorge, so from the eye it leaves the foot of the dam's far section and runs out of the
 * frame at the lower right as white water (concept x 1450 to 1750, y 770 to 930: from about
 * (67, -43) to (4, -41) in world metres). It used to swing across under the old eye.
 */
const RIVER_COURSE: readonly (readonly [number, number, number])[] = [
  [DAM.x - 22, DAM.z, 25],
  [42, -54, 12],
  [16, -43, 9],
  [-20, -41, 8.5],
  [-60, -45, 8],
  [-110, -53, 8],
  [-165, gorgeZ(-165) - 6, 8],
];
/** Distance to the river centre line minus its half width there: negative inside the channel. */
export function riverDistance(x: number, z: number): number {
  let best = 1e9;
  for (let i = 0; i + 1 < RIVER_COURSE.length; i++) {
    const a = RIVER_COURSE[i] as readonly [number, number, number];
    const b = RIVER_COURSE[i + 1] as readonly [number, number, number];
    const dx = b[0] - a[0];
    const dz = b[1] - a[1];
    const t = clamp01(((x - a[0]) * dx + (z - a[1]) * dz) / (dx * dx + dz * dz));
    const d = Math.hypot(x - a[0] - dx * t, z - a[1] - dz * t) - mix(a[2], b[2], t);
    if (d < best) best = d;
  }
  return best;
}
export const RIVER_POINTS = RIVER_COURSE;

/** The sheer lip of the rim in the sightline to the dam: metres it drops, over what width past the rim, and the stretch (metres ahead of the eye). */
const LIP = Object.freeze({ depth: 9, width: 1.5, ahead: [24, 32, 78, 92] as const });

/** Where the reshaped bank applies along X; outside it the old gorge is kept. */
const reach = (x: number) => smooth(-350, -260, x);

/**
 * Ground on the lower-Z side of the old gorge line, downstream of the dam: the valley wall
 * below the rim, the gravel bar and the river bed. `h` is the height the old carve gives.
 */
export function approachValley(x: number, z: number, h: number): number {
  const w = reach(x);
  if (w <= 0) return h;
  const s = TERRAIN.seed;
  const rim = rimZ(x);
  const d = z - rim;
  if (d < 0) return h;
  const top = RIM_TOP(x);
  // Below the toe the bars are awash: gravel islands in white water, not a dry brown shelf
  // (round 31). Further down they stand clear and carry the young spruce.
  const bar = RIVER.waterY + mix(0.75, -0.3, smooth(-40, -5, x)) + fbm2(x / 8, z / 8, 3, s + 83) * 0.7;
  // Rock wall: sheer at the rim, easing out at the foot, with ledges.
  const ragged = fbm2(x / 15, z / 15, 3, s + 81) * 4 * smooth(3, 14, d);
  // The wall runs on down to the river (round 35): a fixed 31 m run left a broad flat bar
  // between its foot and the water, which the new eye looks straight down onto.
  const rd0 = riverDistance(x, z);
  const run = Math.max(31, d + rd0 - 3) + 5 * fbm2(x / 40, 7.3, 2, s + 82);
  const t = clamp01((d + ragged) / run);
  const ledges = fbm2(x / 9, z / 9, 3, s + 84) * 2.4 * Math.sin(Math.PI * t);
  let y = bar + (top - bar) * (1 - t) ** 1.7 + ledges;
  // Where the eye looks along the fence to the dam's near end, the rim breaks off in a
  // sheer lip at once: a gentle wall top stood in that sightline as a smooth tan mound
  // over the abutment (round 30). Crags dress the face (approach-scatter.ts).
  const ahead = toCamera(x, z)[0];
  const lip = LIP.depth * smooth(LIP.ahead[0], LIP.ahead[1], ahead) * (1 - smooth(LIP.ahead[2], LIP.ahead[3], ahead));
  y = Math.max(bar, y - lip * smooth(0, LIP.width, d));
  // The river bed, a little below the water, with banks that shelve.
  const rd = riverDistance(x, z);
  const bed = RIVER.waterY - 1.5 + fbm2(x / 5, z / 5, 2, s + 85) * 0.5;
  y = mix(bed, y, smooth(-3, 3.5, rd));
  // Join the old gorge floor at its centre line so the two halves meet.
  const join = smooth(0, 7, gorgeZ(x) - z);
  y = mix(Math.min(h, y), y, join);
  return mix(h, y, w);
}

// ---- station building and rover ----------------------------------------------------------

/**
 * The station: a two-storey block left of the track. Its near end, with the door, faces
 * the eye; its windowed front looks across the track and shows as the receding flank.
 */
export const STATION = (() => {
  const length = 13;
  const depth = 8.5;
  // The long side runs a little left of the view; the door stands where the picture has it.
  const heading = VIEW.azimuth - (6 * Math.PI) / 180;
  const tx = Math.cos(heading);
  const tz = Math.sin(heading);
  // Further out on the same bearing than in round 29 (34.6, 16.0): the station read too big
  // and cropped at the left edge; the concept has it whole and smaller.
  const door = fromCamera(42, 19.4);
  // The door is in the near end, 1 m toward the front from the middle (approach-models.ts).
  const centre = [door[0] + tx * (length / 2) + tz * 1.0, door[1] + tz * (length / 2) - tx * 1.0] as const;
  return Object.freeze({
    centre,
    /** Unit vector along the long side (away from the eye) and the yaw that turns local +X to it. */
    along: [tx, tz] as const,
    yaw: Math.atan2(-tz, tx),
    length,
    depth,
    height: 5.7,
    floorY: benchY(door[0]) + 0.05,
  });
})();

/**
 * The rover stands on the track ahead of the eye, left of the crown and turned further
 * left than the track, so the eye sees its rear and its right side: station along the
 * track, side, and the turn off the track's line.
 */
// The hero of the picture: drawn 1.45 times its modelled size at (12.5, 3.0) in the layout frame,
// so it spans about 0.22 to 0.38 of the frame width as in the concept (round 30: 1x at (11, 3.25)
// read small, low and in shadow). `at` is that place in the layout frame.
const ROVER_PLACE = [12.5, 3.0] as const;
export const ROVER = Object.freeze({ at: ROVER_PLACE, s: trackNear(...fromCamera(...ROVER_PLACE)).s, side: trackNear(...fromCamera(...ROVER_PLACE)).side, turn: 0.22, scale: 1.45 });

/** Signed distance to the station's footprint (negative inside). */
export function stationDistance(x: number, z: number): number {
  const dx = x - STATION.centre[0];
  const dz = z - STATION.centre[1];
  const a = Math.abs(dx * STATION.along[0] + dz * STATION.along[1]) - STATION.length / 2;
  const b = Math.abs(-dx * STATION.along[1] + dz * STATION.along[0]) - STATION.depth / 2;
  return Math.max(a, b);
}

/**
 * Ground on the bank behind the rim: the bench the track runs on, the station's pad and
 * the slope that rises behind them. `natural` is the uncarved landscape.
 */
export function approachBank(x: number, z: number, natural: number): number {
  const w = reach(x) * (1 - smooth(DAM.x + 4, DAM.x + 18, x));
  if (w <= 0) return natural;
  const d = z - rimZ(Math.min(x, DAM.x - DAM.crestWidth / 2));
  if (d >= 0) return natural;
  const s = TERRAIN.seed;
  const near = trackNear(x, z, 80);
  if (near.side > 1e8) return natural;
  const bench = trackY(near.s);
  // Left of the track the bank rises at once near the camera and after a verge elsewhere.
  const left = Math.max(0, -near.side - TRACK.halfWidth);
  // A meadow left of the track that widens to take the station, then a wooded spur.
  const ds = near.s - STAND_S;
  const verge = 3 + 2 * smooth(-15, 5, ds) + 19 * smooth(8, 34, ds) - 10 * smooth(52, 75, ds);
  const lumpy = fbm2(x / 6, z / 6, 3, s + 91);
  const rise = Math.max(0, left - verge);
  const most = 22;
  // Beside the camera a low bouldery bank stands at the edge of the track.
  const mound = 1.3 * smooth(0.5, 3, left) * (1 - smooth(9, 22, ds)) * (0.8 + 0.4 * lumpy);
  const slope = most * (1 - Math.exp((-rise * 0.44 * (1 + 0.4 * lumpy)) / most)) + mound;
  const hill = bench + slope;
  // Beyond the cut the slope hands over to the landscape, which is kept above the bench.
  const beyond = mix(Math.max(natural, bench + 3), natural, smooth(60, 78, left));
  let y = mix(hill, Math.max(beyond, Math.min(hill, natural)), smooth(25, 70, left));
  if (near.side >= -TRACK.halfWidth) y = bench - shoulderDrop(near.s, near.side);
  // The station stands on a level pad cut into that slope.
  const pad = stationDistance(x, z);
  y = mix(STATION.floorY - 0.05, y, smooth(1.5, 6.5, pad));
  // Upstream of the dam's end the bench runs out into the lake shore.
  if (x > DAM.x + DAM.crestWidth / 2) y = mix(y, natural, smooth(-16, -1, d));
  return mix(natural, y - trackTrench(near), w);
}

/** True where the generic scatter must stay out: valley, track, station pad. */
export function approachKeepsClear(x: number, z: number, margin = 0): boolean {
  if (x < -350 || x > DAM.x + 14) return false;
  if (x <= DAM.x + 2 && z > rimZ(x) - 2.5 - margin && z <= gorgeZ(x)) return true;
  if (stationDistance(x, z) < 4 + margin) return true;
  const near = trackNear(x, z, 30);
  return near.side < 1e8 && near.side > -TRACK.halfWidth - 2.2 - margin;
}

/**
 * True where a tree would stand between the eye and the picture: over the eye itself, and
 * on the bank from the track out to the left edge of the frame as far as the station.
 */
export function approachSightLine(x: number, z: number): boolean {
  const [ahead, left] = toCamera(x, z);
  if (Math.hypot(ahead, left) < 9) return true;
  return ahead > -6 && ahead < 52 && left > -30 && left < 0.62 * ahead + 3.5;
}

/** How far the valley floor (bar and bed) replaces the painted surface with gravel: 0 to 1. */
export function approachGravel(x: number, z: number, height: number): number {
  if (x > DAM.x + 2 || z > gorgeZ(x) || z < rimZ(x)) return 0;
  return reach(x) * (1 - smooth(RIVER.waterY + 2.5, RIVER.waterY + 6, height));
}

/** The mountain scale shot 2 was composed against: a wedge about (-30, -204.5) heading 31.5 degrees. */
function earlierSkyline(x: number, z: number): number {
  const dx = x + 30;
  const dz = z + 204.5;
  const u = Math.hypot(dx, dz);
  if (u < 1) return 1;
  let a = Math.atan2(dz, dx) - (31.5 * Math.PI) / 180;
  a = Math.atan2(Math.sin(a), Math.cos(a));
  const wedge = 1 - smooth(0.85, 1.25, Math.abs(a));
  return mix(1, 0.1 + 0.95 * smooth(330, 580, u), wedge * smooth(60, 140, u));
}
/** The wedge of the view (radians off its axis), and the mountain scale near and far with the range it rises over. */
// Round 37: far 0.09 (was 0.16), with the lower backdrop.
export const SKYLINE = Object.freeze({ wedge: [0.62, 0.9] as const, near: 0.08, far: 0.09, rise: [420, 620] as const });
/**
 * Scale on the mountain term inside the view of shot 1. The terrain is under a kilometre
 * across, so its ring of peaks stands a few hundred metres behind the lake and would fill
 * the sky; in the picture the peaks are a far skyline (range.ts) over low forested spurs.
 */
export function approachSkyline(x: number, z: number): number {
  const [ahead, left] = toCamera(x, z);
  const u = Math.hypot(ahead, left);
  if (u < 1) return 1;
  const angle = Math.atan2(left, ahead);
  const wedge = 1 - smooth(SKYLINE.wedge[0], SKYLINE.wedge[1], Math.abs(angle));
  const scale = mix(1, SKYLINE.near + (SKYLINE.far - SKYLINE.near) * smooth(SKYLINE.rise[0], SKYLINE.rise[1], u), wedge * smooth(60, 140, u));
  // Left of the frame stands the range shot 2 sees behind the gantry. It keeps the scale it
  // was composed with: a wider, lower wedge about the earlier station of this shot.
  const keep = smooth(0.5, 0.62, angle);
  return keep > 0 ? mix(scale, earlierSkyline(x, z), keep) : scale;
}

/**
 * Height added behind the lake inside the view of shot 1: the low forested ridges at the
 * terrain's far edge. The skyline itself is the far range kilometres beyond (range.ts);
 * these ridges carry trees and hide the range's foot. `ridge` is a ridged noise in [0, 1].
 */
export function approachBackdrop(x: number, z: number, ridge: number): number {
  const [ahead, left] = toCamera(x, z);
  const u = Math.hypot(ahead, left);
  if (u < BACKDROP.knolls[0]) return 0;
  const a = Math.atan2(left, ahead);
  const wedge = 1 - smooth(SKYLINE.wedge[0], SKYLINE.wedge[1], Math.abs(a));
  // Round 37: knolls and headlands along the far shore, so the land beyond the water is
  // broken into rounded forested humps (the lake basin flattens them where it is water)
  // rather than one even slope up to the ridge (reviews: "a flat plateau").
  const hump = Math.max(0, fbm2(x / 55, z / 38, 3, TERRAIN.seed + 67) + 0.15);
  const knolls = smooth(BACKDROP.knolls[0], BACKDROP.knolls[1], u) * BACKDROP.knollHeight * hump * hump * 2.2;
  if (u < BACKDROP.rise[0]) return wedge * knolls;
  // Highest behind the dam, lower toward both edges of the frame.
  const crown = 0.72 + 0.28 * Math.cos(Math.min(Math.PI, Math.abs(a + 0.08) * 3.4));
  return wedge * (knolls + smooth(BACKDROP.rise[0], BACKDROP.rise[1], u) * crown * (BACKDROP.base + BACKDROP.peaks * ridge));
}
// Round 35: the eye moved 90 m downstream, so the terrain's far edge is about 650 m ahead.
// Round 37: a low forested far shore (was 15 + 17 m), so the far range's hills and middle
// ridge (range-field.ts) stand over its treetops as layers stepping back, each hazier than
// the last; at full height its forest stood as one even hedge in front of them.
export const BACKDROP = Object.freeze({ rise: [545, 640] as const, base: 2, peaks: 10, knolls: [470, 560] as const, knollHeight: 9 });

/**
 * The reservoir as shot 1 frames it: a wide calm sheet from behind the crest to the foot of
 * the far ridges, from a third of the frame's width to its right edge. In the camera's
 * frame: the far shore `ahead` metres out, the left shore as a ratio of left over ahead,
 * the right shore likewise, and the dam's upstream face as the near limit. Terrain carving
 * (terrain-field.ts), the lake plane and the mist bank over its far shore read it.
 * Round 42, morning cook: the water runs out past the terrain's far edge to the far range's
 * foot (range-field.ts `SHORE`), so the lake reads from the crest back to the mountains
 * (concept: a long bright reach mirroring the far shore and sky); a forested far shore at
 * 540 m stood 120 px tall over it and the water mirrored only that. The left shore closes in
 * toward the view axis as the forested slopes come down to it (`leftShore`).
 */
const MORNING = TIME_OF_DAY === 'morning';
export const RESERVOIR = Object.freeze({ far: MORNING ? 5000 : 540, left: 0.21, right: -0.52, shelf: 95 });
/** Metres left of the view axis where the left shore stands, `ahead` metres out. */
export function leftShore(ahead: number): number {
  const open = RESERVOIR.left * ahead + 8;
  return MORNING ? mix(open, 6, smooth(280, 610, ahead)) : open;
}
/**
 * Signed distance in metres (negative inside) from the reservoir of shot 1. Shores wander
 * with a low noise so no edge is a ruled line.
 */
export function reservoirDistance(x: number, z: number): number {
  const [ahead, left] = toCamera(x, z);
  const wander = fbm2(x / 70, z / 70, 3, TERRAIN.seed + 61) * 22;
  const far = ahead - RESERVOIR.far - wander * 1.5;
  const l = (left - leftShore(ahead) + wander) / Math.hypot(1, RESERVOIR.left);
  const r = (RESERVOIR.right * ahead - 10 - left + wander) / Math.hypot(1, RESERVOIR.right);
  const dam = DAM.x + 4 - x;
  return Math.max(far, l, r, dam, 140 - ahead);
}
/** World rectangle the lake plane covers: the dam's upstream face to past the far shore. */
export const LAKE_PLANE = Object.freeze({ x: [DAM.x + 3, 484] as const, z: [-215, 405] as const });
/** Round 42, morning: the reach beyond the terrain's far edge out to the far range's foot. */
export const LAKE_FAR_PLANE = Object.freeze({ x: [484, 1180] as const, z: [-460, 700] as const });

/**
 * Round 42, morning cook: the forested slopes left of the lake (concept: stepped forest and
 * granite outcrops climbing from the water to the mountains on the left, instead of a level
 * forest band). Benches a dozen metres high with steep risers, rising away from the left
 * shore and higher the farther out; only raises the ground, and the lake basin carves its
 * shore afterwards. `h` is the natural height.
 */
export function leftSlopes(x: number, z: number, h: number): number {
  if (!MORNING) return h;
  const [ahead, left] = toCamera(x, z);
  if (ahead < 200) return h;
  const a = Math.atan2(left, ahead);
  const w = smooth(200, 320, ahead) * (1 - smooth(0.6, 0.78, a));
  if (w <= 0) return h;
  const dl = left - leftShore(ahead);
  if (dl < -30) return h;
  const s = TERRAIN.seed;
  const top = 32 + 58 * smooth(300, 640, ahead);
  const rise = top * (1 - Math.exp(-Math.max(0, dl + 6 * fbm2(x / 40, z / 40, 2, s + 205)) / 80));
  // Benches: a step a dozen metres high, risers steep enough to bare the granite.
  const step = 12 + 4 * fbm2(x / 90, z / 90, 2, s + 201);
  const q = rise / step;
  const stepped = step * (Math.floor(q) + smooth(0.45, 0.9, q - Math.floor(q)));
  const ragged = fbm2(x / 28, z / 28, 4, s + 202) * 5;
  const crag = ridged2(x / 46, z / 46, 4, s + 203) ** 2 * 9;
  const inland = smooth(4, 40, dl);
  const y = TERRAIN.waterLevel + mix(rise, stepped, 0.75) + (ragged + crag) * inland;
  return Math.max(h, mix(h, y, w));
}

