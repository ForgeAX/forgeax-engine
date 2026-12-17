/**
 * Round 44: the spillway seen through the gallery openings is a background card (a matte), as
 * games paint their vistas, not modelled geometry: three rounds of a modelled dam 60 m out read
 * as smeared or tiled texture at that distance.
 *
 * The card is a vertical plane well outside the window wall. Its picture is painted by tracing
 * each texel's ray from the shot camera into a virtual stepped spillway (training-wall ribs
 * raking down a battered face, white water skimming the steps of some bays, thin streaks on
 * others, daylight haze and toe mist). From the shot the openings frame that dam exactly; from
 * anywhere else the card parallaxes as a plane some 30 m beyond the wall, which across the
 * openings is plausible for a structure that far off.
 */
import { HALL } from './layout.ts';
import { SHOT3 } from './placement.ts';
import { clamp01, fbm2, hash2, mix, smoothstep } from './noise.ts';

type V3 = readonly [number, number, number];
type Rgb = [number, number, number];

const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const mul = (a: V3, k: number): V3 => [a[0] * k, a[1] * k, a[2] * k];
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a: V3): V3 => mul(a, 1 / Math.hypot(a[0], a[1], a[2]));

/** The shot camera's basis and the frame it paints for (1920 x 1080 pixels). */
const EYE: V3 = SHOT3.position;
const FWD = norm(sub(SHOT3.target, SHOT3.position));
const RIGHT = norm(cross(FWD, [0, 1, 0]));
const UP = cross(RIGHT, FWD);
const TAN = Math.tan(SHOT3.fov / 2);
const ASPECT = 16 / 9;
/** World direction through frame pixel (px, py). */
const rayAt = (px: number, py: number): V3 =>
  norm(add(FWD, add(mul(RIGHT, ((px - 960) / 960) * TAN * ASPECT), mul(UP, ((540 - py) / 540) * TAN))));

/** The outer face of the window wall. */
const WALL_X = -HALL.width / 2 - HALL.wall;

/**
 * The card: vertical, facing the shot camera across the frame's window region (centred on frame
 * pixel 520, 200), its centre 32 m outside the wall, sized to cover the openings the shot sees
 * (frame x 60 to 960, y -60 to 470) with margin.
 */
export const VISTA = (() => {
  const centreRay = rayAt(520, 200);
  const flat = norm([centreRay[0], 0, centreRay[2]]);
  // The card's normal points back toward the camera.
  const n: V3 = [-flat[0], 0, -flat[2]];
  const t = (WALL_X - 32 - EYE[0]) / centreRay[0];
  const centre = add(EYE, mul(centreRay, t));
  const across: V3 = norm(cross([0, 1, 0], n));
  let uMin = 0;
  let uMax = 0;
  let yMin = 0;
  let yMax = 0;
  for (const [px, py] of [[60, -60], [960, -60], [60, 470], [960, 470], [520, -60], [520, 470]] as const) {
    const d = rayAt(px, py);
    const s = dot(sub(centre, EYE), n) / dot(d, n);
    const p = sub(add(EYE, mul(d, s)), centre);
    uMin = Math.min(uMin, dot(p, across));
    uMax = Math.max(uMax, dot(p, across));
    yMin = Math.min(yMin, p[1]);
    yMax = Math.max(yMax, p[1]);
  }
  const width = (uMax - uMin) * 1.06;
  const height = (yMax - yMin) * 1.06;
  const mid = add(centre, add(mul(across, (uMin + uMax) / 2), [0, (yMin + yMax) / 2, 0]));
  // A rotation about Y that turns the pane's +Z face to the camera.
  const yaw = Math.atan2(n[0], n[2]);
  return Object.freeze({
    position: mid,
    quat: [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)] as const,
    width,
    height,
    across,
  });
})();

/** The virtual dam the card shows, in hall coordinates. */
const DAM = Object.freeze({
  /** The face's toe: 60 m out from the wall (round 45, was 40), 10 m below the hall floor. */
  toeX: WALL_X - 60,
  toeY: -10,
  /** Batter: the face sets back 0.45 m for every metre it rises. */
  batter: 0.45,
  /** Step height of the stepped chute. */
  step: 2.6,
  /** Round 45: training-wall ribs every 10 m (was 14), 1.6 m thick, 2.2 m proud; 2.6 m steps (was 3). */
  ribPitch: 10,
  ribHalf: 0.8,
  ribProud: 2.2,
});

/**
 * Round 45: the dam does not run parallel to the hall: its axis is turned so its face looks back
 * toward the windows. Rays are traced in the dam frame (x out of the face, z along it). At the
 * hall's own orientation the openings met the face at a grazing angle, and two or three ribs
 * filled them as broad diagonal bands.
 */
const DAM_TURN = (20 * Math.PI) / 180;
const PIVOT: V3 = [WALL_X, 0, 12];
const toDam = (v: V3): V3 => [
  v[0] * Math.cos(DAM_TURN) + v[2] * Math.sin(DAM_TURN),
  v[1],
  -v[0] * Math.sin(DAM_TURN) + v[2] * Math.cos(DAM_TURN),
];
const ED: V3 = add(toDam(sub(EYE, PIVOT)), PIVOT);

/** Intersection distance of the ray with the battered plane `offset` metres proud of the face. */
function batterHit(d: V3, offset: number): number {
  const den = d[0] + DAM.batter * d[1];
  if (den >= -1e-4) return Infinity;
  const t = (DAM.toeX + offset - DAM.batter * (ED[1] - DAM.toeY) - ED[0]) / den;
  return t > 0 ? t : Infinity;
}

/** Flow of bay k (between rib k and k + 1): 1 a full white chute, near 0 only thin streaks. */
function bayFlow(k: number): number {
  const h = hash2(k, 7, 911);
  // Round 45: most bays run full (was 0.45 thin): the concept's falls are wide and white.
  return h < 0.25 ? 0.2 + 0.2 * hash2(k, 9, 913) : 0.82 + 0.18 * hash2(k, 11, 917);
}

// Round 45: greyer haze (was [0.7, 0.76, 0.8]).
const HAZE: Rgb = [0.72, 0.75, 0.77];
const SKY: Rgb = [0.8, 0.82, 0.84];

/** The painted colour (display-referred, 0..1) seen along world direction d from the shot eye. */
function shade(dWorld: V3): Rgb {
  const d = toDam(dWorld);
  const tFace = batterHit(d, 0);
  const tFront = batterHit(d, DAM.ribProud);
  let t = tFace;
  let kind: 'face' | 'rib-front' | 'rib-side' = 'face';
  // Rib fronts: the proud plane, where it lies on a rib.
  if (tFront < Infinity) {
    const z = ED[2] + d[2] * tFront;
    const r = z / DAM.ribPitch;
    if (Math.abs(r - Math.round(r)) * DAM.ribPitch < DAM.ribHalf) {
      t = tFront;
      kind = 'rib-front';
    }
  }
  // Rib sides facing the entrance (+Z): the ray runs toward -Z, so it meets them first.
  if (kind === 'face' && tFace < Infinity && d[2] < 0) {
    const zHit = ED[2] + d[2] * tFace;
    for (let k = Math.floor(zHit / DAM.ribPitch); k <= Math.floor(zHit / DAM.ribPitch) + 4; k++) {
      const zs = k * DAM.ribPitch + DAM.ribHalf;
      const ts = (zs - ED[2]) / d[2];
      if (ts <= 0 || ts >= t) continue;
      const x = ED[0] + d[0] * ts;
      const y = ED[1] + d[1] * ts;
      const xf = DAM.toeX - DAM.batter * (y - DAM.toeY);
      if (x >= xf && x <= xf + DAM.ribProud) {
        t = ts;
        kind = 'rib-side';
      }
    }
  }
  if (t === Infinity) return [...SKY];
  const y = ED[1] + d[1] * t;
  const z = ED[2] + d[2] * t;
  const h = y - DAM.toeY;
  const bay = Math.floor(z / DAM.ribPitch);
  const inBay = (z / DAM.ribPitch - bay) * DAM.ribPitch;
  // Concrete: pale weathered grey, poured in lifts, with dark wet runs and pale lime.
  const stain = fbm2(z * 0.08, h * 0.05, 4, 931) * 0.5 + 0.5;
  const runs = smoothstep(0.5, 0.78, fbm2(z * 0.7, h * 0.03, 3, 933) * 0.5 + 0.5);
  const sf = (h / DAM.step) % 1;
  let c: number;
  // Round 45: neutral grey concrete, a little darker (face 0.2 -> 0.17, rib fronts 0.42 -> 0.36) so the
  // white falls stand out; the card's tint is neutral now, so the concrete reads grey, not blue.
  if (kind === 'rib-side') c = 0.1 + 0.1 * stain;
  else if (kind === 'rib-front') c = 0.36 + 0.12 * stain;
  else c = 0.17 + 0.13 * stain;
  c *= 1 - 0.5 * runs;
  // Long dark seep streaks down the face and ribs, a few metres wide, through many lifts.
  const seep = smoothstep(0.58, 0.85, fbm2(z * 0.35, h * 0.012, 3, 945) * 0.5 + 0.5);
  c *= 1 - 0.45 * seep;
  // Moss and wet dark at the foot of the dam where the spray keeps it soaked.
  const soak = smoothstep(14, 2, h);
  let col: Rgb = [c * 0.99, c, c * 1.01];
  col = [mix(col[0], 0.18, soak * 0.6), mix(col[1], 0.24, soak * 0.6), mix(col[2], 0.2, soak * 0.6)];
  if (kind === 'face') {
    // Each step nose throws a dark line of shadow under it; the riser above is lit.
    const nose = smoothstep(0.12, 0.0, sf) * 0.4;
    col = [col[0] * (1 - nose), col[1] * (1 - nose), col[2] * (1 - nose)];
    // Water: a chute between the ribs, wide and white in the running bays, thin streaks elsewhere.
    const flow = bayFlow(bay);
    const halfWidth = (DAM.ribPitch / 2 - DAM.ribHalf) * mix(0.4, 0.82, flow);
    const centre = DAM.ribPitch / 2 + (hash2(bay, 13, 919) - 0.5) * 2;
    const edge = (fbm2(z * 0.6, h * 0.12, 3, 937) * 0.5 + 0.5) * 2.2;
    const sheet = smoothstep(halfWidth, halfWidth - 1.8 - edge, Math.abs(inBay - centre));
    const strands = smoothstep(0.3, 0.75, fbm2(z * 1.6, h * 0.07, 3, 939) * 0.5 + 0.5);
    const threads = smoothstep(0.52, 0.8, fbm2(z * 1.1, h * 0.04, 2, 941) * 0.5 + 0.5);
    // White water breaks over every step nose: brightest just below it, a little greyer on the riser.
    const lip = smoothstep(0.0, 0.08, sf) * smoothstep(0.55, 0.12, sf);
    // Round 45: denser white in the sheets (0.35 -> 0.55 floor) and a whiter foam colour.
    const foam = flow * sheet * (0.55 + 0.45 * strands + 0.2 * lip);
    const film = (1 - sheet * flow) * threads * 0.95;
    const water = clamp01(Math.max(foam, film));
    col = [mix(col[0], 0.97, water), mix(col[1], 0.98, water), mix(col[2], 0.99, water)];
  }
  // Daylight haze over distance, and the spray mist that hangs over the toe.
  const haze = 1 - Math.exp(-t / 320);
  const mist = smoothstep(26, 0, h) * (0.55 + 0.3 * (fbm2(z * 0.05, h * 0.1, 3, 943) * 0.5 + 0.5));
  // Round 45: a lighter veil (0.5 / 0.8 -> 0.35 / 0.6): the falls must stand out from the concrete.
  const veil = clamp01(haze * 0.35 + mist * 0.6);
  return [mix(col[0], HAZE[0], veil), mix(col[1], HAZE[1], veil), mix(col[2], HAZE[2], veil)];
}

/** Painted colour at frame pixel (px, py), for previews outside the engine. */
export const vistaAtPixel = (px: number, py: number): Rgb => shade(rayAt(px, py));

/**
 * The card's texel at (u, v) in [0, 1]: u runs along `VISTA.across`, v from the card's top
 * (`flipU` / `flipV` when the pane's planar projection runs the other way).
 */
export function vistaTexel(u: number, v: number, flipU = false, flipV = false): Rgb {
  const up = flipV ? v - 0.5 : 0.5 - v;
  const along = flipU ? 0.5 - u : u - 0.5;
  const p = add(VISTA.position, add(mul(VISTA.across, along * VISTA.width), [0, up * VISTA.height, 0]));
  return shade(norm(sub(p, EYE)));
}
