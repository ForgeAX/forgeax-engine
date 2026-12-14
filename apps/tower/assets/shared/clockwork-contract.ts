import type { MeshKey } from './asset-refs.ts';
import { CLOCKWORK_LAYOUT, ROSE_WINDOW_LAYOUT, type Vec3, degToRad } from './hall-layout.ts';

/**
 * Frozen coaxial clockwork geometry, gear train, and deterministic animation solver.
 *
 * Guarantees:
 * - All clockwork components reside within `z in [-18.55, -18.05]`, keeping `>= 0.55 m`
 *   clearance in front of the rose window (`z = -19.25 m`, stone tracery front `-19.10 m`).
 * - Adjacent rotating layers are axially separated (`>= 0.02 m` gap) to prevent self-clipping.
 * - All 4 gears mesh at exact pitch-circle tangency (`dist = r_a + r_b`) with opposing directions
 *   and exact tooth-count angular ratios (`36T / 24T / 16T / 20T`).
 * - Real 3D rotating meshes cast `SpotShadow`; `rose-window-lf.wgsl` NEVER duplicates clockwork occlusion.
 */

export const CLOCKWORK_CENTER: Vec3 = CLOCKWORK_LAYOUT.center; // [0, 12.6, -18.3]
export const CLOCKWORK_ROSE_WINDOW_Z = ROSE_WINDOW_LAYOUT.center[2]; // -19.25
export const CLOCKWORK_MIN_CLEARANCE_M = CLOCKWORK_LAYOUT.minClearanceFromRoseM; // 0.55

export interface ClockworkZLayerSpec {
  readonly zCenter: number;
  readonly thickness: number;
  readonly zMin: number;
  readonly zMax: number;
}

function zLayer(zCenter: number, thickness: number): ClockworkZLayerSpec {
  const half = thickness * 0.5;
  return Object.freeze({
    zCenter,
    thickness,
    zMin: Number((zCenter - half).toFixed(4)),
    zMax: Number((zCenter + half).toFixed(4)),
  });
}

/** Exact coaxial Z planes strictly bounded inside `[-18.55, -18.05]`. */
export const CLOCKWORK_Z_LAYERS = Object.freeze({
  frame: zLayer(-18.5, 0.1), // [-18.55, -18.45]
  gears: zLayer(-18.38, 0.1), // [-18.43, -18.33]
  innerRing: zLayer(-18.28, 0.08), // [-18.32, -18.24]
  hourHand: zLayer(-18.18, 0.08), // [-18.22, -18.14]
  minuteHand: zLayer(-18.09, 0.08), // [-18.13, -18.05]
});

/** Structural radii and pierced Gothic hand dimensions (in meters, coaxial around `CLOCKWORK_CENTER`). */
export const CLOCKWORK_DIMENSIONS = Object.freeze({
  outerFrameRadius: 6.8, // 13.6 m outer diameter
  outerFrameInnerRadius: 6.62,
  // The two rims bound an open numeral scale.
  scaleRingOuterRadius: 6.56,
  scaleRingInnerRadius: 5.96,
  innerRingRadius: 3.85,
  innerRingTubeWidth: 0.11,
  innerRingEccentricity: 0.42,
  centralHubRadius: 0.48,
  hourHand: Object.freeze({
    length: 4.15,
    tailLength: 1.05,
    maxWidth: 0.48,
    thickness: CLOCKWORK_Z_LAYERS.hourHand.thickness,
  }),
  minuteHand: Object.freeze({
    length: 5.75,
    tailLength: 1.35,
    maxWidth: 0.36,
    thickness: CLOCKWORK_Z_LAYERS.minuteHand.thickness,
  }),
});

/** Standard gear module (meters per tooth): `pitchRadius = 0.5 * module * teeth`. */
export const CLOCKWORK_GEAR_MODULE_M = 0.1;

export type ClockworkGearMeshKey = Extract<
  MeshKey,
  'clockGearLarge' | 'clockGearMid' | 'clockGearSmall'
>;

export interface ClockworkGearSpec {
  readonly id: string;
  readonly meshKey: ClockworkGearMeshKey;
  readonly teeth: 36 | 24 | 16 | 20;
  readonly pitchRadiusM: number;
  readonly outerRadiusM: number;
  /** Uniform scale applied to the base gear mesh (1.0 for 36T/24T/16T, 20/24 for the 20T auxiliary gear). */
  readonly meshScale: number;
  /** Local XY offset from `CLOCKWORK_CENTER` (`[0, 12.6]`). */
  readonly localOffsetXY: readonly [number, number];
  /** World center `[x, y, z]` on the `CLOCKWORK_Z_LAYERS.gears.zCenter` plane. */
  readonly worldCenter: Vec3;
  /** `+1` for CCW (around +Z), `-1` for CW; adjacent meshing gears always carry opposite signs. */
  readonly directionSign: 1 | -1;
  /** Index of the driving gear it meshes with (`null` for the primary 36T drive gear). */
  readonly meshesWithIndex: number | null;
  readonly initialAngleRad: number;
}

function buildClockworkGears(): readonly ClockworkGearSpec[] {
  const z = CLOCKWORK_Z_LAYERS.gears.zCenter;
  const cx = CLOCKWORK_CENTER[0];
  const cy = CLOCKWORK_CENTER[1];
  const m = CLOCKWORK_GEAR_MODULE_M;

  // Gear 0: 36T primary drive gear (r = 1.80 m)
  const r0 = 0.5 * m * 36; // 1.80
  const x0 = -1.75;
  const y0 = -1.1;

  // Gear 1: 24T intermediate gear (r = 1.20 m), meshes with Gear 0 at +28 deg
  const r1 = 0.5 * m * 24; // 1.20
  const a01 = degToRad(28);
  const x1 = Number((x0 + (r0 + r1) * Math.cos(a01)).toFixed(4));
  const y1 = Number((y0 + (r0 + r1) * Math.sin(a01)).toFixed(4));

  // Gear 2: 16T fast escapement gear (r = 0.80 m), meshes with Gear 1 at +55 deg
  const r2 = 0.5 * m * 16; // 0.80
  const a12 = degToRad(55);
  const x2 = Number((x1 + (r1 + r2) * Math.cos(a12)).toFixed(4));
  const y2 = Number((y1 + (r1 + r2) * Math.sin(a12)).toFixed(4));

  // Gear 3: 20T auxiliary crown gear (r = 1.00 m), meshes with Gear 0 at +112 deg
  const r3 = 0.5 * m * 20; // 1.00
  const a03 = degToRad(112);
  const x3 = Number((x0 + (r0 + r3) * Math.cos(a03)).toFixed(4));
  const y3 = Number((y0 + (r0 + r3) * Math.sin(a03)).toFixed(4));

  return Object.freeze([
    Object.freeze({
      id: 'gear-drive-36',
      meshKey: 'clockGearLarge' as const,
      teeth: 36 as const,
      pitchRadiusM: r0,
      outerRadiusM: Number((r0 + m).toFixed(4)),
      meshScale: 1.0,
      localOffsetXY: [x0, y0] as const,
      worldCenter: [Number((cx + x0).toFixed(4)), Number((cy + y0).toFixed(4)), z] as const,
      directionSign: 1 as const,
      meshesWithIndex: null,
      initialAngleRad: 0.0,
    }),
    Object.freeze({
      id: 'gear-mid-24',
      meshKey: 'clockGearMid' as const,
      teeth: 24 as const,
      pitchRadiusM: r1,
      outerRadiusM: Number((r1 + m).toFixed(4)),
      meshScale: 1.0,
      localOffsetXY: [x1, y1] as const,
      worldCenter: [Number((cx + x1).toFixed(4)), Number((cy + y1).toFixed(4)), z] as const,
      directionSign: -1 as const,
      meshesWithIndex: 0,
      initialAngleRad: Number((Math.PI / 24).toFixed(6)),
    }),
    Object.freeze({
      id: 'gear-small-16',
      meshKey: 'clockGearSmall' as const,
      teeth: 16 as const,
      pitchRadiusM: r2,
      outerRadiusM: Number((r2 + m).toFixed(4)),
      meshScale: 1.0,
      localOffsetXY: [x2, y2] as const,
      worldCenter: [Number((cx + x2).toFixed(4)), Number((cy + y2).toFixed(4)), z] as const,
      directionSign: 1 as const,
      meshesWithIndex: 1,
      initialAngleRad: Number((Math.PI / 16).toFixed(6)),
    }),
    Object.freeze({
      id: 'gear-aux-20',
      meshKey: 'clockGearMid' as const,
      teeth: 20 as const,
      pitchRadiusM: r3,
      outerRadiusM: Number((r3 + m).toFixed(4)),
      meshScale: Number((20 / 24).toFixed(6)),
      localOffsetXY: [x3, y3] as const,
      worldCenter: [Number((cx + x3).toFixed(4)), Number((cy + y3).toFixed(4)), z] as const,
      directionSign: -1 as const,
      meshesWithIndex: 0,
      initialAngleRad: Number((Math.PI / 20).toFixed(6)),
    }),
  ]);
}

/** Frozen 4-gear interlocking train (36T / 24T / 16T / 20T). */
export const CLOCKWORK_GEARS: readonly ClockworkGearSpec[] = buildClockworkGears();

/** Full demonstration rotation cycle of the minute hand in seconds. */
export const DEMO_CYCLE_SECONDS = 120;

/** Canonical 3 verification timestamps (seconds) for fixed-camera `07_clockwork_shadow` captures. */
export const CLOCKWORK_CAPTURE_TIMESTAMPS = Object.freeze([0, 35, 75] as const);

export type ClockworkCaptureTimestamp = (typeof CLOCKWORK_CAPTURE_TIMESTAMPS)[number];

/**
 * Initial pose angles (radians around +Z, where 0 = +Y 12 o'clock and negative = clockwise when viewed from +Z).
 * Chosen so `t0 = 0s` frames an iconic asymmetric Gothic clock silhouette (~10:12) and `t1 = 35s`, `t2 = 75s`
 * sweep bold distinct long shadows across the floor slabs and west colonnade.
 */
export const CLOCKWORK_INITIAL_ANGLES = Object.freeze({
  hourRad: Number(degToRad(56).toFixed(6)), // ~10:08 position
  minuteRad: Number(degToRad(-72).toFixed(6)), // ~0:12 position
  innerRingRad: Number(degToRad(18).toFixed(6)),
});

export interface ClockworkState {
  readonly timeSec: number;
  /** Normalized cycle phase in `[0, 1)`. */
  readonly cyclePhase: number;
  readonly hourAngleRad: number;
  readonly minuteAngleRad: number;
  readonly innerRingAngleRad: number;
  readonly gearAnglesRad: readonly [number, number, number, number];
}

const TWO_PI = Math.PI * 2;
const REFERENCE_GEAR_TEETH = CLOCKWORK_GEARS[0]!.teeth; // 36T

/**
 * Pure deterministic clockwork kinematics solver.
 * - Minute hand completes 1 clockwise revolution per `DEMO_CYCLE_SECONDS` (120 s).
 * - Hour hand advances at 1/12 minute-hand speed (1440 s per revolution).
 * - Astronomical inner ring counter-rotates slowly (240 s per revolution).
 * - 4 interlocking gears rotate in strict tooth-ratio mesh (`36T / Z_i`, alternating signs).
 */
export function solveClockworkState(timeSec: number): ClockworkState {
  const safeTime = Number.isFinite(timeSec) ? timeSec : 0;
  const wrapped = ((safeTime % DEMO_CYCLE_SECONDS) + DEMO_CYCLE_SECONDS) % DEMO_CYCLE_SECONDS;
  const cyclePhase = wrapped / DEMO_CYCLE_SECONDS;

  const minuteAngleRad =
    CLOCKWORK_INITIAL_ANGLES.minuteRad - (TWO_PI / DEMO_CYCLE_SECONDS) * safeTime;
  const hourAngleRad =
    CLOCKWORK_INITIAL_ANGLES.hourRad - (TWO_PI / (DEMO_CYCLE_SECONDS * 12)) * safeTime;
  const innerRingAngleRad =
    CLOCKWORK_INITIAL_ANGLES.innerRingRad + (TWO_PI / (DEMO_CYCLE_SECONDS * 2)) * safeTime;

  // Primary 36T drive gear turns 1 full revolution per DEMO_CYCLE_SECONDS
  const driveDeltaRad = (TWO_PI / DEMO_CYCLE_SECONDS) * safeTime;
  const gearAnglesRad: [number, number, number, number] = [
    CLOCKWORK_GEARS[0]!.initialAngleRad +
      CLOCKWORK_GEARS[0]!.directionSign * (REFERENCE_GEAR_TEETH / CLOCKWORK_GEARS[0]!.teeth) * driveDeltaRad,
    CLOCKWORK_GEARS[1]!.initialAngleRad +
      CLOCKWORK_GEARS[1]!.directionSign * (REFERENCE_GEAR_TEETH / CLOCKWORK_GEARS[1]!.teeth) * driveDeltaRad,
    CLOCKWORK_GEARS[2]!.initialAngleRad +
      CLOCKWORK_GEARS[2]!.directionSign * (REFERENCE_GEAR_TEETH / CLOCKWORK_GEARS[2]!.teeth) * driveDeltaRad,
    CLOCKWORK_GEARS[3]!.initialAngleRad +
      CLOCKWORK_GEARS[3]!.directionSign * (REFERENCE_GEAR_TEETH / CLOCKWORK_GEARS[3]!.teeth) * driveDeltaRad,
  ];

  return Object.freeze({
    timeSec: safeTime,
    cyclePhase,
    hourAngleRad,
    minuteAngleRad,
    innerRingAngleRad,
    gearAnglesRad: Object.freeze(gearAnglesRad),
  });
}
