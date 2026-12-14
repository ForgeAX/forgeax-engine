import type { MaterialKey, MeshKey } from './asset-refs.ts';
import { ROSE_WINDOW_LAYOUT, type Vec3 } from './hall-layout.ts';

/**
 * Single Source of Truth (SSOT) for the 12-petal radial rose window geometry,
 * stained-glass color assignment, shattered gap sectors, and linear RGB transmittance palette.
 *
 * Consumed by BOTH:
 * - `assets/meshes/focal-landmarks.pack.ts` (3D stone tracery + 4 stained-glass meshes)
 * - `assets/shaders/lf/rose-window-lf.wgsl` (RGB `domain: 'light-function'` projection)
 *
 * Angle convention (front view looking from inside the hall toward -Z, +X right, +Y up):
 * - 0 deg   = +X (3 o'clock, East / right)
 * - 90 deg  = +Y (12 o'clock, top)
 * - 180 deg = -X (9 o'clock, West / left)
 * - 270 deg = -Y (6 o'clock, bottom)
 */

export const ROSE_PETAL_COUNT = 12;
export const ROSE_SPOKE_STEP_DEG = 30;
export const ROSE_RADIUS_M = ROSE_WINDOW_LAYOUT.radius; // 8.0 m

/** Normalized radii. The inner and middle boundaries still divide the legacy glass colors. */
export const ROSE_RINGS_NORM = Object.freeze({
  hubOuter: 0.145,
  innerRingOuter: 0.42,
  midRingOuter: 0.76,
  hasMidStoneRing: false as const,
  outerRingOuter: 0.93,
  stoneRimOuter: 1.0,
  spokeHalfWidth: 0.008,
  ringHalfWidth: 0.0085,
  leadHalfWidth: 0.0032,
});

/** Radial ring radii in meters (`ROSE_RINGS_NORM * 8.0 m`). */
export const ROSE_RINGS_M = Object.freeze({
  hubOuter: Number((ROSE_RINGS_NORM.hubOuter * ROSE_RADIUS_M).toFixed(4)),
  innerRingOuter: Number((ROSE_RINGS_NORM.innerRingOuter * ROSE_RADIUS_M).toFixed(4)),
  midRingOuter: Number((ROSE_RINGS_NORM.midRingOuter * ROSE_RADIUS_M).toFixed(4)),
  outerRingOuter: Number((ROSE_RINGS_NORM.outerRingOuter * ROSE_RADIUS_M).toFixed(4)),
  stoneRimOuter: ROSE_RADIUS_M,
  spokeHalfWidth: Number((ROSE_RINGS_NORM.spokeHalfWidth * ROSE_RADIUS_M).toFixed(4)),
  ringHalfWidth: Number((ROSE_RINGS_NORM.ringHalfWidth * ROSE_RADIUS_M).toFixed(4)),
});

/** 12 main radial spoke angles in degrees: `[0, 30, 60, ..., 330]`. */
export const ROSE_SPOKE_ANGLES_DEG: readonly number[] = Object.freeze(
  Array.from({ length: ROSE_PETAL_COUNT }, (_, i) => i * ROSE_SPOKE_STEP_DEG),
);

export type RoseGlassColor = 'red' | 'blue' | 'amber' | 'violet';

export interface RoseGlassColorSpec {
  readonly color: RoseGlassColor;
  readonly materialKey: Extract<
    MaterialKey,
    'glassRed' | 'glassBlue' | 'glassAmber' | 'glassViolet'
  >;
  readonly meshKey: Extract<
    MeshKey,
    | 'roseWindowGlassRed'
    | 'roseWindowGlassBlue'
    | 'roseWindowGlassAmber'
    | 'roseWindowGlassViolet'
  >;
  /** Full-saturation (1.0) linear RGB transmittance matching `06_rose_window` & `16_rgb_window_projection`. */
  readonly linearTransmittance: Vec3;
  /** Restrained backlit emissive tint for the 3D glass mesh (`01_master_scene` aesthetic). */
  readonly emissiveTint: Vec3;
}

/**
 * Default RGB saturation multiplier matching `01_master_scene.png` cold-grey restraint.
 * Debug drawer / `?lfSat=1.0` can raise saturation to 1.0 to match `16_rgb_window_projection.png`.
 */
export const ROSE_DEFAULT_SATURATION = 0.72;
export const ROSE_TEST_SATURATION = 1.0;

/** Linear RGB for V2 glass: 70% cool panes, 30% crimson and antique-gold accents. */
export const ROSE_KALEIDOSCOPE_PALETTE = Object.freeze({
  iceBlue: Object.freeze([0.46, 0.70, 0.96] as const),
  cobalt: Object.freeze([0.08, 0.20, 0.62] as const),
  indigoViolet: Object.freeze([0.22, 0.13, 0.52] as const),
  smokedTeal: Object.freeze([0.10, 0.34, 0.32] as const),
  crimson: Object.freeze([0.50, 0.055, 0.09] as const),
  antiqueGold: Object.freeze([0.76, 0.48, 0.16] as const),
  shatteredMoonlight: Object.freeze([0.88, 0.94, 1.0] as const),
} satisfies Record<string, Vec3>);

/** Cold moonlight passing through missing glass, without a pane tint or saturation adjustment. */
export const ROSE_SHATTERED_TRANSMITTANCE: Vec3 = ROSE_KALEIDOSCOPE_PALETTE.shatteredMoonlight;

/** Opaque stone tracery & lead came occlusion transmittance (zero transmission). */
export const ROSE_STONE_TRANSMITTANCE: Vec3 = Object.freeze([0.0, 0.0, 0.0] as const);

/** Linear RGB transmittance palette shared across 3D stained glass materials and `rose-window-lf.wgsl`. */
export const ROSE_GLASS_PALETTE: Readonly<Record<RoseGlassColor, RoseGlassColorSpec>> =
  Object.freeze({
    red: Object.freeze({
      color: 'red',
      materialKey: 'glassRed',
      meshKey: 'roseWindowGlassRed',
      linearTransmittance: [0.82, 0.14, 0.16] as const,
      emissiveTint: [0.46, 0.1, 0.11] as const,
    }),
    blue: Object.freeze({
      color: 'blue',
      materialKey: 'glassBlue',
      meshKey: 'roseWindowGlassBlue',
      linearTransmittance: [0.16, 0.36, 0.86] as const,
      emissiveTint: [0.12, 0.24, 0.54] as const,
    }),
    amber: Object.freeze({
      color: 'amber',
      materialKey: 'glassAmber',
      meshKey: 'roseWindowGlassAmber',
      linearTransmittance: [0.88, 0.54, 0.16] as const,
      emissiveTint: [0.5, 0.32, 0.11] as const,
    }),
    violet: Object.freeze({
      color: 'violet',
      materialKey: 'glassViolet',
      meshKey: 'roseWindowGlassViolet',
      linearTransmittance: [0.36, 0.24, 0.64] as const,
      emissiveTint: [0.24, 0.18, 0.4] as const,
    }),
  });

export interface RosePetalSpec {
  readonly index: number;
  readonly startAngleDeg: number;
  readonly endAngleDeg: number;
  readonly centerAngleDeg: number;
  readonly innerColor: RoseGlassColor;
  readonly midColor: RoseGlassColor;
  readonly outerColor: RoseGlassColor;
}

/**
 * Deterministic 12-petal color arrangement alternating crimson red, cobalt blue,
 * warm amber, and muted violet/teal accents across inner/mid/outer rings.
 */
const PETAL_MID_CYCLE: readonly RoseGlassColor[] = [
  'blue',
  'red',
  'amber',
  'blue',
  'red',
  'violet',
  'blue',
  'red',
  'amber',
  'blue',
  'red',
  'violet',
];

const PETAL_INNER_CYCLE: readonly RoseGlassColor[] = [
  'amber',
  'blue',
  'red',
  'amber',
  'blue',
  'red',
  'amber',
  'blue',
  'red',
  'amber',
  'blue',
  'red',
];

const PETAL_OUTER_CYCLE: readonly RoseGlassColor[] = [
  'red',
  'violet',
  'blue',
  'red',
  'amber',
  'blue',
  'red',
  'violet',
  'blue',
  'red',
  'amber',
  'blue',
];

export const ROSE_PETALS: readonly RosePetalSpec[] = Object.freeze(
  Array.from({ length: ROSE_PETAL_COUNT }, (_, index) => {
    const startAngleDeg = index * ROSE_SPOKE_STEP_DEG;
    const endAngleDeg = startAngleDeg + ROSE_SPOKE_STEP_DEG;
    const centerAngleDeg = startAngleDeg + ROSE_SPOKE_STEP_DEG * 0.5;
    return Object.freeze({
      index,
      startAngleDeg,
      endAngleDeg,
      centerAngleDeg,
      innerColor: PETAL_INNER_CYCLE[index]!,
      midColor: PETAL_MID_CYCLE[index]!,
      outerColor: PETAL_OUTER_CYCLE[index]!,
    });
  }),
);

export interface ShatteredGapSector {
  readonly id: string;
  /** Start angle in `[0, 360)`. May exceed `endAngleDeg` when wrapping across `0 deg`. */
  readonly startAngleDeg: number;
  readonly endAngleDeg: number;
  readonly minRadiusNorm: number;
  readonly maxRadiusNorm: number;
  /** Deterministic sinusoidal jaggedness amplitude in normalized radius units. */
  readonly jaggedAmpNorm: number;
  readonly jaggedFreq: number;
}

/**
 * Right (`320°–15°`) and lower/lower-right (`230°–255°`) shattered glass gaps matching
 * `IMPLEMENTATION_PLAN.md` §3 and `06_rose_window.png`.
 * The outer stone rim remains intact; missing panes transmit unfiltered moonlight.
 */
export const ROSE_SHATTERED_GAPS: readonly ShatteredGapSector[] = Object.freeze([
  Object.freeze({
    id: 'gap-right-primary',
    startAngleDeg: 320,
    endAngleDeg: 15,
    minRadiusNorm: 0.34,
    maxRadiusNorm: 0.92,
    jaggedAmpNorm: 0.045,
    jaggedFreq: 7.0,
  }),
  Object.freeze({
    id: 'gap-lower-right-secondary',
    startAngleDeg: 230,
    endAngleDeg: 255,
    minRadiusNorm: 0.46,
    maxRadiusNorm: 0.88,
    jaggedAmpNorm: 0.035,
    jaggedFreq: 9.0,
  }),
]);

/** Normalizes any angle in degrees into `[0, 360)`. */
export function normalizeAngleDeg(angleDeg: number): number {
  const m = angleDeg % 360;
  return m < 0 ? m + 360 : m;
}

/** Returns true if `angleDeg` falls inside `[startAngleDeg, endAngleDeg]` (supports wrap across 0 deg). */
export function isAngleInSector(
  angleDeg: number,
  startAngleDeg: number,
  endAngleDeg: number,
): boolean {
  const a = normalizeAngleDeg(angleDeg);
  const s = normalizeAngleDeg(startAngleDeg);
  const e = normalizeAngleDeg(endAngleDeg);
  if (s <= e) {
    return a >= s && a <= e;
  }
  return a >= s || a <= e;
}

/** Returns true if polar point `(radiusNorm, angleDeg)` lies inside a shattered missing-glass gap. */
export function isInShatteredGap(radiusNorm: number, angleDeg: number): boolean {
  const a = normalizeAngleDeg(angleDeg);
  const rad = (a * Math.PI) / 180;
  for (const gap of ROSE_SHATTERED_GAPS) {
    if (!isAngleInSector(a, gap.startAngleDeg, gap.endAngleDeg)) continue;
    const jag = Math.sin(rad * gap.jaggedFreq) * gap.jaggedAmpNorm;
    if (radiusNorm >= gap.minRadiusNorm + jag && radiusNorm <= gap.maxRadiusNorm - jag * 0.5) {
      return true;
    }
  }
  return false;
}

/** Applies linear saturation scaling around Rec.709 luminance (`saturation = 0.72` default for `01_master`). */
export function applyLinearSaturation(rgb: Vec3, saturation = ROSE_DEFAULT_SATURATION): Vec3 {
  const luma = rgb[0] * 0.2126 + rgb[1] * 0.7152 + rgb[2] * 0.0722;
  const s = Math.max(0, saturation);
  return [
    Math.max(0, luma + (rgb[0] - luma) * s),
    Math.max(0, luma + (rgb[1] - luma) * s),
    Math.max(0, luma + (rgb[2] - luma) * s),
  ];
}

export interface RosePatternSample {
  readonly region: 'outside' | 'stone' | 'lead' | 'shattered' | 'glass';
  readonly petalIndex: number;
  readonly glassColor?: RoseGlassColor;
  readonly linearRgb: Vec3;
}

/**
 * Samples the shared tracery and gaps in normalized window coordinates, using the legacy
 * pane colors for intact glass. Radius 1 is the outer edge of the 8 m window.
 */
export function sampleRoseWindowPattern(
  nx: number,
  ny: number,
  saturation = ROSE_DEFAULT_SATURATION,
): RosePatternSample {
  const r = Math.hypot(nx, ny);
  const angleDeg = normalizeAngleDeg((Math.atan2(ny, nx) * 180) / Math.PI);
  const petalIndex = Math.floor(angleDeg / ROSE_SPOKE_STEP_DEG) % ROSE_PETAL_COUNT;

  if (r > ROSE_RINGS_NORM.stoneRimOuter) {
    return { region: 'outside', petalIndex, linearRgb: ROSE_STONE_TRANSMITTANCE };
  }

  // Only the rim, hub ring, and radial spokes are stone in V2.
  const onOuterRim = r >= ROSE_RINGS_NORM.outerRingOuter;
  const onHubRing = Math.abs(r - ROSE_RINGS_NORM.hubOuter) <= ROSE_RINGS_NORM.ringHalfWidth;
  const onMidRing =
    ROSE_RINGS_NORM.hasMidStoneRing &&
    Math.abs(r - ROSE_RINGS_NORM.midRingOuter) <= ROSE_RINGS_NORM.ringHalfWidth;

  // Radial stone mullions along the 12 spoke angles
  const localDeg = angleDeg - petalIndex * ROSE_SPOKE_STEP_DEG;
  const distToSpokeDeg = Math.min(localDeg, ROSE_SPOKE_STEP_DEG - localDeg);
  const spokeArcHalfDeg =
    r > 0.05 ? ((ROSE_RINGS_NORM.spokeHalfWidth / r) * 180) / Math.PI : 180;
  const onSpoke = r > ROSE_RINGS_NORM.hubOuter && distToSpokeDeg <= spokeArcHalfDeg;

  if (onOuterRim || onHubRing || onMidRing || onSpoke) {
    return { region: 'stone', petalIndex, linearRgb: ROSE_STONE_TRANSMITTANCE };
  }

  // Shattered gaps transmit moonlight even where an intact pane would have lead.
  if (isInShatteredGap(r, angleDeg)) {
    return { region: 'shattered', petalIndex, linearRgb: ROSE_SHATTERED_TRANSMITTANCE };
  }

  // Thin lead cames bisecting each petal and subtle concentric lead divisions
  const distToMidPetalDeg = Math.abs(localDeg - ROSE_SPOKE_STEP_DEG * 0.5);
  const leadArcHalfDeg = r > 0.08 ? ((ROSE_RINGS_NORM.leadHalfWidth / r) * 180) / Math.PI : 0;
  if (
    r > ROSE_RINGS_NORM.innerRingOuter &&
    (distToMidPetalDeg <= leadArcHalfDeg ||
      Math.abs(r - 0.59) <= ROSE_RINGS_NORM.leadHalfWidth)
  ) {
    return { region: 'lead', petalIndex, linearRgb: [0.02, 0.02, 0.02] as const };
  }

  const petal = ROSE_PETALS[petalIndex]!;
  let glassColor: RoseGlassColor;
  if (r < ROSE_RINGS_NORM.hubOuter) {
    glassColor = 'amber';
  } else if (r < ROSE_RINGS_NORM.innerRingOuter) {
    glassColor = petal.innerColor;
  } else if (r < ROSE_RINGS_NORM.midRingOuter) {
    glassColor = petal.midColor;
  } else {
    glassColor = petal.outerColor;
  }

  const baseRgb = ROSE_GLASS_PALETTE[glassColor].linearTransmittance;
  return {
    region: 'glass',
    petalIndex,
    glassColor,
    linearRgb: applyLinearSaturation(baseRgb, saturation),
  };
}
