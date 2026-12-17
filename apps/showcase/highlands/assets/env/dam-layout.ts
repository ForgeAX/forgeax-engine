// One authority for the dam, the gorge below it and the bank road. Terrain carving, the dam
// mesh, water surfaces, props and capture cameras all read it. World metres; +X is upstream.
import { ACTIVE_SHOT } from '../shared/active-shot.ts';
import { TERRAIN } from './terrain-constants.ts';

export const DAM = Object.freeze({
  /** X of the dam axis; the dam runs along Z. */
  x: 74,
  /** Z of the middle of the dam and of the gorge where it leaves the dam. */
  z: -70,
  length: 116,
  /**
   * The ends along Z. The lower-Z wing runs 25 m past the symmetric length, into the bank
   * the approach track comes down: shot 1 sees that wing obliquely, shot 2 never sees it.
   */
  z0: -70 - 58 - 25.4,
  z1: -70 + 58,
  crestY: TERRAIN.waterLevel + 3,
  crestWidth: 7,
  /** Height of the downstream toe. */
  toeY: TERRAIN.waterLevel - 36,
  /** Horizontal run of the sloped downstream face per metre of height. */
  batter: 0.55,
});

/**
 * The dam curves in plan, bowing upstream (+X) like a curved gravity dam (concept: the crest
 * reads as an arc, not a ruled line). Metres the axis stands upstream of `DAM.x` at dam-local
 * Z (world Z - DAM.z): `DAM_ARCH` over the spillway, 0 at both abutments, so the ends keep
 * their seats in the banks and the track still meets the near end.
 */
export const DAM_ARCH = 8;
export function damBend(zLocal: number): number {
  const t = zLocal / (zLocal < 0 ? DAM.z - DAM.z0 : DAM.z1 - DAM.z);
  return DAM_ARCH * Math.max(0, 1 - t * t);
}
/** d(damBend)/dz: the plan slope of the axis, for normals. */
export function damBendSlope(zLocal: number): number {
  const l = zLocal < 0 ? DAM.z - DAM.z0 : DAM.z1 - DAM.z;
  return Math.abs(zLocal) >= l ? 0 : (-2 * DAM_ARCH * zLocal) / (l * l);
}

/** Z of the gorge centre line at world X: a slow bend so the river is not a ruler line. */
export const gorgeZ = (x: number) => DAM.z + 14 * Math.sin((DAM.x - x) / 90);
/** Height of the gorge floor: it falls away from the dam. */
export const gorgeFloorY = (x: number) => DAM.toeY - 0.04 * Math.max(0, DAM.x - x);
/** The river below the dam: its water surface. The approach track (approach-layout.ts) replaced the old road. */
export const RIVER = Object.freeze({ waterY: DAM.toeY + 1.4 });
/**
 * Round 45, morning cook: the whitewater channel shot 1 sees leaving the plunge pool toward the
 * lower right of its frame: [x, z, half width] in world metres. The terrain raises the gorge
 * floor round it (terrain-field.ts `morningGorge`) and the tail foam runs down it (dam.pack.ts).
 */
export const MORNING_CHANNEL: readonly (readonly [number, number, number])[] = [
  [DAM.x - 22, -62, 10],
  [36, -52, 9],
  [16, -44, 8],
  [-20, -41, 7.5],
  [-40, -43, 8],
];

/** True where scattered trees, rocks and grass must stay out: gorge, dam and reservoir. See also `approachKeepsClear`. */
export function damSiteKeepsClear(x: number, z: number, margin = 0): boolean {
  // The bay below the dam on the higher-Z bank (see threshold-layout.ts).
  if (x > -55 && x < DAM.x + 2 && z > gorgeZ(x) && z < 70) return true;
  if (x > DAM.x + 14) return false;
  if (x > DAM.x - 30 && z > DAM.z0 - 6 - margin && z < DAM.z1 + 6 + margin) return true;
  return Math.abs(z - gorgeZ(x)) < 30 + margin;
}

/**
 * The bottom outlet: a valve house at the toe of the pier between the middle and the
 * lower-Z spillway bays, its mouth `drop` metres above the river, discharging a jet
 * downstream (-X) that lands in the gorge. Shot 2 sees it falling left of its wall.
 */
/**
 * Round 40: shot 2 (dawn cook) sees the outlet as its concept's big waterfall, a broad white
 * fall plunging about 20 m from a wide mouth into mist (concept x 240 to 390, y 550 to 700);
 * the 3 m mouth 11 m up read as a tiny jet from 330 m. Shot 1 keeps the small outlet.
 */
const DAWN_FALL = ACTIVE_SHOT === 'threshold';
export const OUTLET = Object.freeze({
  /** X of the dam toe (the downstream face meets the bed). */
  toeX: DAM.x + damBend(-7.5) - DAM.crestWidth / 2 - (DAM.crestY - (DAM.toeY - 4)) * DAM.batter,
  z: DAM.z - 7.5,
  /** The valve house: how far it stands out from the toe, its width along Z. */
  reach: 4.2,
  width: DAWN_FALL ? 13 : 6,
  /** Mouth: height above the river, opening size, exit speed (m/s). */
  drop: DAWN_FALL ? 19 : 11,
  // Round 44: a wider, thicker mouth (round 43 reviews: a ghostly fan, concept a strong white fall).
  mouth: DAWN_FALL ? ([10, 4.2] as const) : ([3.0, 2.2] as const),
  // Round 36: 4.5 (was 9.5): the outlet falls as a waterfall from its mouth (shot 2's
  // concept), not a jet thrown across the gorge, which read from shot 2 as a long blade.
  speed: DAWN_FALL ? 3.6 : 4.5,
});
/** Centre of the outlet mouth in world space. */
export const outletMouth = (): readonly [number, number, number] => [OUTLET.toeX - OUTLET.reach, RIVER.waterY + OUTLET.drop, OUTLET.z];
/** Where the jet meets the river: its fall time and landing point. */
export const outletLanding = () => {
  const m = outletMouth();
  const t = Math.sqrt((2 * OUTLET.drop) / 9.81);
  return { t, at: [m[0] - OUTLET.speed * t, RIVER.waterY, m[2]] as const };
};

/**
 * Round 40, shot 2 (dawn cook only): metres the higher-Z section runs on past `DAM.z1` into
 * the bank. From shot 2's eye the battered end face stood in the frame between the toe
 * (x 514) and the crest (x 655), and the abutment slope beyond it rose in front of the face as
 * a blurry green-grey slab (round 39 reviews: "a rendering error"). Run on, the end stands
 * behind the portal wall's corner and the concept's bays continue up to it. The terrain under
 * the run-on face is capped to it (terrain-field.ts `dawnAbutment`).
 */
export const DAWN_HIGH_EXTENSION = 24;
