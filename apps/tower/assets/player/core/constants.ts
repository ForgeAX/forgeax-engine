import type { ImpactTier, PlayerActionState } from '../contracts/combat-contract.ts';
import { degToRad } from '../contracts/package-guids.ts';

/** Canonical fixed simulation tick rate for DS3 60fps frame tables. */
export const FIXED_FPS = 60;
export const FIXED_DT = 1 / FIXED_FPS;

/** Input disambiguation and action pre-input buffer timing constants. */
export const INPUT_CONSTANTS = Object.freeze({
  /** Hold threshold separating Space tap (roll/backstep) from sprint. */
  spaceSprintHoldSec: 0.18,
  /** Hold threshold separating R2 tap from R2 charge entry. */
  r2ChargeHoldSec: 0.22,
  /** Total hold duration at which R2 charge auto-releases at full power. */
  r2FullChargeSec: 0.7,
  /** Single-slot DS3 action pre-input buffer lifetime (~19 frames @ 60Hz). */
  actionBufferTtlSec: 0.32,
  /** Minimum move axis magnitude considered non-neutral input. */
  moveDeadzone: 0.05,
  /** Floating-point guard for threshold comparisons across 60Hz steps. */
  thresholdEpsilonSec: 1e-6,
} as const);

/** Locomotion speeds, acceleration, turn rates, and surface feedback metrics. */
export const MOVEMENT_CONSTANTS = Object.freeze({
  walkSpeedMps: 1.55,
  jogSpeedMps: 4.1,
  sprintSpeedMps: 6.75,
  guardWalkSpeedMps: 2.15,
  estusWalkSpeedMps: 1.35,
  /** Locked-on backpedal speed multiplier applied to jog (4.10 * 0.85 = 3.485 m/s). */
  lockedBackpedalMultiplier: 0.85,
  /** Dot-product cutoff below which locked movement counts as backpedaling. */
  lockedBackpedalDotThreshold: -0.35,

  accelMps2: 26.0,
  decelMps2: 32.0,

  walkTurnRateRadPerSec: 10.0,
  jogTurnRateRadPerSec: 12.0,
  sprintTurnRateRadPerSec: 9.5,
  guardTurnRateRadPerSec: 8.0,
  estusTurnRateRadPerSec: 4.5,
  attackTrackTurnRateRadPerSec: 8.5,
  /** Fraction of an attack's startup window during which facing can still track. */
  attackTrackingStartupRatio: 0.6,

  sprintPivotThresholdRad: degToRad(135),
  sprintPivotDurationSec: 0.18,

  walkStepIntervalSec: 0.55,
  jogStepIntervalSec: 0.34,
  sprintStepIntervalSec: 0.24,

  walkRippleRadiusM: 0.45,
  walkRippleStrength: 0.2,
  jogRippleRadiusM: 0.65,
  jogRippleStrength: 0.38,
  sprintRippleRadiusM: 0.85,
  sprintRippleStrength: 0.58,
  rollLandRippleRadiusM: 1.45,
  rollLandRippleStrength: 0.9,
  heavySlamRippleRadiusM: 1.65,
  heavySlamRippleStrength: 0.95,
} as const);

/** Combat stats, stamina rules, guard geometry, Estus timing, and hitstop durations. */
export const COMBAT_CONSTANTS = Object.freeze({
  defaultMaxHp: 1000,
  defaultMaxStamina: 130,
  defaultStaminaRegenPerSec: 45,
  sprintStaminaDrainPerSec: 14,
  staminaRegenDelaySec: 0.45,
  exhaustedRegenDelaySec: 0.95,
  /** Minimum allowed negative stamina debt when initiating an action with stamina > 0. */
  minStaminaDebt: -20,
  /** Guarding reduces natural stamina regeneration to 20% (+9/s at default 45/s). */
  guardStaminaRegenMultiplier: 0.2,

  /** Front 150-degree guard cone = +/- 75 degrees from character forward. */
  guardConeHalfAngleDeg: 75,
  guardConeCosThreshold: Math.cos(degToRad(75)),
  defaultWeaponAr: 320,
  defaultHyperArmorPoise: 36,
  defaultGuardPhysicalBlock: 0.7,
  defaultGuardStability: 48,
  guardBreakVulnMultiplier: 1.2,

  defaultEstusMax: 5,
  defaultEstusHealAmount: 480,
  estusHealDurationSec: 0.55,
  estusHealTriggerFrame: 39,

  rollLandFrame: 25,

  hitstopLightSec: 0.045,
  hitstopMediumSec: 0.055,
  hitstopHeavySec: 0.075,
  hitstopFullChargeSec: 0.11,
  hitstopGuardSec: 0.04,
  hitstopGuardBreakSec: 0.095,
  hitstopHyperArmorLightSec: 0.04,
  hitstopHyperArmorHeavySec: 0.06,
} as const);

/** Inclusive 1-based 60fps frame window. */
export interface FrameWindow {
  readonly start: number;
  readonly end: number;
}

/** Locomotion states (continuous movement/guarding without fixed frame duration). */
export type LocomotionState = 'idle' | 'walk' | 'jog' | 'sprint' | 'guard_idle' | 'guard_walk';

/** Action states governed by the 60fps DS3 frame table. */
export type ActionCombatState = Exclude<PlayerActionState, LocomotionState>;

export interface GuardImpactTierData {
  readonly totalFrames: number;
  readonly rollCancelFrame: number;
  readonly knockbackDistanceM: number;
  readonly knockbackEndFrame: number;
}

/** Guard impact stun & pushback parameters keyed by incoming ImpactTier. */
export const GUARD_IMPACT_BY_TIER: Readonly<Record<ImpactTier, GuardImpactTierData>> =
  Object.freeze({
    light: Object.freeze({
      totalFrames: 16,
      rollCancelFrame: 14,
      knockbackDistanceM: -0.4,
      knockbackEndFrame: 12,
    }),
    medium: Object.freeze({
      totalFrames: 20,
      rollCancelFrame: 17,
      knockbackDistanceM: -0.65,
      knockbackEndFrame: 15,
    }),
    heavy: Object.freeze({
      totalFrames: 24,
      rollCancelFrame: 20,
      knockbackDistanceM: -0.9,
      knockbackEndFrame: 18,
    }),
  });

/** Frozen 60fps frame data record for a single combat/evasion/recovery state. */
export interface ActionFrameData {
  readonly state: ActionCombatState;
  readonly totalFrames: number;
  readonly startupEndFrame: number;
  readonly activeWindow: FrameWindow | null;
  readonly iFrameWindow: FrameWindow | null;
  readonly hyperArmorWindow: FrameWindow | null;
  readonly comboCancelWindow: FrameWindow | null;
  readonly rollCancelFrame: number | null;
  readonly staminaCost: number;
  readonly motionValue: number;
  readonly poiseDamage: number;
  readonly staminaDamage: number;
  readonly lungeDistanceM: number;
  readonly lungeStartFrame: number;
  readonly lungeEndFrame: number;
  readonly lungePeakNormalized: number;
  readonly lungeExponent: number;
  /** Precomputed 1-indexed velocity curve in m/s (index = frame; sum(v * FIXED_DT) === lungeDistanceM). */
  readonly lungeVelocityCurveMps: Float32Array;
  readonly impactTier: ImpactTier;
  readonly hitstopSec: number;
  readonly isAttack: boolean;
  readonly isHeavySlam: boolean;
  readonly nextR1State: ActionCombatState | null;
  readonly nextR2State: ActionCombatState | null;
}

/**
 * Builds a deterministic, smooth per-frame lunge velocity table whose discrete integral
 * at 60Hz (`sum(v[f] * FIXED_DT)`) equals `distanceM` exactly.
 */
export function buildLungeVelocityCurve(
  totalFrames: number,
  distanceM: number,
  startFrame: number,
  endFrame: number,
  peakNormalized: number,
  exponent = 0.75,
): Float32Array {
  const curve = new Float32Array(totalFrames + 1);
  if (distanceM === 0 || endFrame < startFrame || startFrame < 1) {
    return curve;
  }

  const clampedStart = Math.max(1, startFrame);
  const clampedEnd = Math.min(totalFrames, endFrame);
  const span = clampedEnd - clampedStart + 1;
  if (span <= 0) {
    return curve;
  }

  const peak = Math.min(0.92, Math.max(0.08, peakNormalized));
  let weightSum = 0;
  for (let i = 0; i < span; i++) {
    const u = (i + 0.5) / span;
    const tent = u < peak ? u / peak : (1 - u) / (1 - peak);
    const shaped = Math.pow(Math.max(0, Math.min(1, tent)), exponent);
    curve[clampedStart + i] = shaped;
    weightSum += shaped;
  }

  if (weightSum <= 0) {
    return curve;
  }

  const scale = distanceM / (weightSum * FIXED_DT);
  for (let i = 0; i < span; i++) {
    curve[clampedStart + i] *= scale;
  }
  return curve;
}

/** Samples a precomputed lunge velocity curve at 1-based `frame` (returns 0 outside range). */
export function sampleLungeVelocityMps(curve: Float32Array, frame: number): number {
  if (frame < 1 || frame >= curve.length) {
    return 0;
  }
  return curve[frame];
}

/** Checks whether a 1-based frame lies inclusively within an optional FrameWindow. */
export function isFrameInWindow(frame: number, window: FrameWindow | null): boolean {
  return window !== null && frame >= window.start && frame <= window.end;
}

/** Returns true when `state` is a locomotion state rather than a timed combat action. */
export function isLocomotionState(state: PlayerActionState): state is LocomotionState {
  return (
    state === 'idle' ||
    state === 'walk' ||
    state === 'jog' ||
    state === 'sprint' ||
    state === 'guard_idle' ||
    state === 'guard_walk'
  );
}

interface ActionFrameDataInput {
  readonly state: ActionCombatState;
  readonly totalFrames: number;
  readonly startupEndFrame: number;
  readonly activeWindow: FrameWindow | null;
  readonly iFrameWindow: FrameWindow | null;
  readonly hyperArmorWindow: FrameWindow | null;
  readonly comboCancelWindow: FrameWindow | null;
  readonly rollCancelFrame: number | null;
  readonly staminaCost: number;
  readonly motionValue: number;
  readonly poiseDamage: number;
  readonly staminaDamage: number;
  readonly lungeDistanceM: number;
  readonly lungeStartFrame: number;
  readonly lungeEndFrame: number;
  readonly lungePeakNormalized: number;
  readonly lungeExponent?: number;
  readonly impactTier: ImpactTier;
  readonly hitstopSec: number;
  readonly isAttack: boolean;
  readonly isHeavySlam?: boolean;
  readonly nextR1State: ActionCombatState | null;
  readonly nextR2State: ActionCombatState | null;
}

function freezeWindow(w: FrameWindow | null): FrameWindow | null {
  return w === null ? null : Object.freeze({ start: w.start, end: w.end });
}

function defineActionFrameData(spec: ActionFrameDataInput): ActionFrameData {
  const exponent = spec.lungeExponent ?? 0.75;
  const lungeVelocityCurveMps = buildLungeVelocityCurve(
    spec.totalFrames,
    spec.lungeDistanceM,
    spec.lungeStartFrame,
    spec.lungeEndFrame,
    spec.lungePeakNormalized,
    exponent,
  );
  return Object.freeze({
    state: spec.state,
    totalFrames: spec.totalFrames,
    startupEndFrame: spec.startupEndFrame,
    activeWindow: freezeWindow(spec.activeWindow),
    iFrameWindow: freezeWindow(spec.iFrameWindow),
    hyperArmorWindow: freezeWindow(spec.hyperArmorWindow),
    comboCancelWindow: freezeWindow(spec.comboCancelWindow),
    rollCancelFrame: spec.rollCancelFrame,
    staminaCost: spec.staminaCost,
    motionValue: spec.motionValue,
    poiseDamage: spec.poiseDamage,
    staminaDamage: spec.staminaDamage,
    lungeDistanceM: spec.lungeDistanceM,
    lungeStartFrame: spec.lungeStartFrame,
    lungeEndFrame: spec.lungeEndFrame,
    lungePeakNormalized: spec.lungePeakNormalized,
    lungeExponent: exponent,
    lungeVelocityCurveMps,
    impactTier: spec.impactTier,
    hitstopSec: spec.hitstopSec,
    isAttack: spec.isAttack,
    isHeavySlam: spec.isHeavySlam ?? false,
    nextR1State: spec.nextR1State,
    nextR2State: spec.nextR2State,
  });
}

/**
 * Frozen DS3 60fps Two-Handed Greatsword (Claymore 2H) frame data table.
 * All frame indices are 1-based and inclusive.
 */
export const ACTION_FRAME_DATA: Readonly<Record<ActionCombatState, ActionFrameData>> =
  Object.freeze({
    roll: defineActionFrameData({
      state: 'roll',
      totalFrames: 38,
      startupEndFrame: 1,
      activeWindow: null,
      iFrameWindow: { start: 1, end: 13 },
      hyperArmorWindow: null,
      comboCancelWindow: { start: 22, end: 38 },
      rollCancelFrame: 28,
      staminaCost: 16,
      motionValue: 0,
      poiseDamage: 0,
      staminaDamage: 0,
      lungeDistanceM: 3.85,
      lungeStartFrame: 1,
      lungeEndFrame: 35,
      lungePeakNormalized: 0.3,
      lungeExponent: 0.4,
      impactTier: 'light',
      hitstopSec: 0,
      isAttack: false,
      nextR1State: 'roll_r1',
      nextR2State: null,
    }),

    backstep: defineActionFrameData({
      state: 'backstep',
      totalFrames: 24,
      startupEndFrame: 1,
      activeWindow: null,
      iFrameWindow: null,
      hyperArmorWindow: null,
      comboCancelWindow: { start: 14, end: 24 },
      rollCancelFrame: 17,
      staminaCost: 12,
      motionValue: 0,
      poiseDamage: 0,
      staminaDamage: 0,
      lungeDistanceM: -2.15,
      lungeStartFrame: 1,
      lungeEndFrame: 22,
      lungePeakNormalized: 0.25,
      lungeExponent: 0.28,
      impactTier: 'light',
      hitstopSec: 0,
      isAttack: false,
      nextR1State: 'backstep_r1',
      nextR2State: null,
    }),

    r1_1: defineActionFrameData({
      state: 'r1_1',
      totalFrames: 50,
      startupEndFrame: 16,
      activeWindow: { start: 17, end: 22 },
      iFrameWindow: null,
      hyperArmorWindow: { start: 12, end: 25 },
      comboCancelWindow: { start: 29, end: 44 },
      rollCancelFrame: 33,
      staminaCost: 10,
      motionValue: 1.0,
      poiseDamage: 28,
      staminaDamage: 52,
      lungeDistanceM: 1.15,
      lungeStartFrame: 8,
      lungeEndFrame: 22,
      lungePeakNormalized: 0.55,
      impactTier: 'light',
      hitstopSec: COMBAT_CONSTANTS.hitstopLightSec,
      isAttack: true,
      nextR1State: 'r1_2',
      nextR2State: 'r2_charge',
    }),

    r1_2: defineActionFrameData({
      state: 'r1_2',
      totalFrames: 48,
      startupEndFrame: 14,
      activeWindow: { start: 15, end: 20 },
      iFrameWindow: null,
      hyperArmorWindow: { start: 10, end: 23 },
      comboCancelWindow: { start: 27, end: 42 },
      rollCancelFrame: 31,
      staminaCost: 10,
      motionValue: 1.05,
      poiseDamage: 28,
      staminaDamage: 55,
      lungeDistanceM: 1.05,
      lungeStartFrame: 7,
      lungeEndFrame: 20,
      lungePeakNormalized: 0.55,
      impactTier: 'light',
      hitstopSec: COMBAT_CONSTANTS.hitstopLightSec,
      isAttack: true,
      nextR1State: 'r1_3',
      nextR2State: 'r2_2',
    }),

    r1_3: defineActionFrameData({
      state: 'r1_3',
      totalFrames: 52,
      startupEndFrame: 16,
      activeWindow: { start: 17, end: 22 },
      iFrameWindow: null,
      hyperArmorWindow: { start: 12, end: 25 },
      comboCancelWindow: { start: 30, end: 45 },
      rollCancelFrame: 35,
      staminaCost: 10,
      motionValue: 1.12,
      poiseDamage: 32,
      staminaDamage: 60,
      lungeDistanceM: 1.25,
      lungeStartFrame: 8,
      lungeEndFrame: 22,
      lungePeakNormalized: 0.55,
      impactTier: 'medium',
      hitstopSec: COMBAT_CONSTANTS.hitstopMediumSec,
      isAttack: true,
      nextR1State: 'r1_2',
      nextR2State: 'r2_3',
    }),

    r2_charge: defineActionFrameData({
      state: 'r2_charge',
      totalFrames: 29,
      startupEndFrame: 29,
      activeWindow: null,
      iFrameWindow: null,
      hyperArmorWindow: { start: 17, end: 29 },
      comboCancelWindow: null,
      rollCancelFrame: null,
      staminaCost: 0,
      motionValue: 0,
      poiseDamage: 0,
      staminaDamage: 0,
      lungeDistanceM: 0,
      lungeStartFrame: 0,
      lungeEndFrame: 0,
      lungePeakNormalized: 0.5,
      impactTier: 'heavy',
      hitstopSec: 0,
      isAttack: false,
      nextR1State: null,
      nextR2State: null,
    }),

    r2_1_tap: defineActionFrameData({
      state: 'r2_1_tap',
      totalFrames: 62,
      startupEndFrame: 24,
      activeWindow: { start: 25, end: 30 },
      iFrameWindow: null,
      hyperArmorWindow: { start: 18, end: 33 },
      comboCancelWindow: { start: 38, end: 54 },
      rollCancelFrame: 42,
      staminaCost: 20,
      motionValue: 1.38,
      poiseDamage: 42,
      staminaDamage: 80,
      lungeDistanceM: 1.85,
      lungeStartFrame: 14,
      lungeEndFrame: 30,
      lungePeakNormalized: 0.6,
      impactTier: 'heavy',
      hitstopSec: COMBAT_CONSTANTS.hitstopHeavySec,
      isAttack: true,
      isHeavySlam: true,
      nextR1State: 'r1_2',
      nextR2State: 'r2_2',
    }),

    r2_1_full: defineActionFrameData({
      state: 'r2_1_full',
      totalFrames: 42,
      startupEndFrame: 10,
      activeWindow: { start: 11, end: 17 },
      iFrameWindow: null,
      hyperArmorWindow: { start: 1, end: 20 },
      comboCancelWindow: { start: 26, end: 38 },
      rollCancelFrame: 30,
      staminaCost: 25,
      motionValue: 1.85,
      poiseDamage: 62,
      staminaDamage: 115,
      lungeDistanceM: 2.45,
      lungeStartFrame: 1,
      lungeEndFrame: 17,
      lungePeakNormalized: 0.55,
      impactTier: 'heavy',
      hitstopSec: COMBAT_CONSTANTS.hitstopFullChargeSec,
      isAttack: true,
      isHeavySlam: true,
      nextR1State: 'r1_2',
      nextR2State: 'r2_2',
    }),

    r2_2: defineActionFrameData({
      state: 'r2_2',
      totalFrames: 64,
      startupEndFrame: 25,
      activeWindow: { start: 26, end: 32 },
      iFrameWindow: null,
      hyperArmorWindow: { start: 19, end: 35 },
      comboCancelWindow: { start: 38, end: 56 },
      rollCancelFrame: 44,
      staminaCost: 20,
      motionValue: 1.48,
      poiseDamage: 46,
      staminaDamage: 90,
      lungeDistanceM: 1.4,
      lungeStartFrame: 15,
      lungeEndFrame: 32,
      lungePeakNormalized: 0.55,
      impactTier: 'heavy',
      hitstopSec: COMBAT_CONSTANTS.hitstopHeavySec,
      isAttack: true,
      isHeavySlam: true,
      nextR1State: 'r1_3',
      nextR2State: 'r2_3',
    }),

    r2_3: defineActionFrameData({
      state: 'r2_3',
      totalFrames: 67,
      startupEndFrame: 26,
      activeWindow: { start: 27, end: 33 },
      iFrameWindow: null,
      hyperArmorWindow: { start: 18, end: 36 },
      comboCancelWindow: { start: 42, end: 60 },
      rollCancelFrame: 46,
      staminaCost: 20,
      motionValue: 1.62,
      poiseDamage: 54,
      staminaDamage: 100,
      lungeDistanceM: 1.55,
      lungeStartFrame: 12,
      lungeEndFrame: 32,
      lungePeakNormalized: 0.6,
      impactTier: 'heavy',
      hitstopSec: COMBAT_CONSTANTS.hitstopHeavySec,
      isAttack: true,
      isHeavySlam: true,
      nextR1State: 'r1_2',
      nextR2State: 'r2_1_tap',
    }),

    roll_r1: defineActionFrameData({
      state: 'roll_r1',
      totalFrames: 44,
      startupEndFrame: 12,
      activeWindow: { start: 13, end: 18 },
      iFrameWindow: null,
      hyperArmorWindow: { start: 10, end: 19 },
      comboCancelWindow: { start: 25, end: 38 },
      rollCancelFrame: 28,
      staminaCost: 10,
      motionValue: 0.95,
      poiseDamage: 24,
      staminaDamage: 48,
      lungeDistanceM: 1.35,
      lungeStartFrame: 4,
      lungeEndFrame: 18,
      lungePeakNormalized: 0.5,
      impactTier: 'light',
      hitstopSec: COMBAT_CONSTANTS.hitstopLightSec,
      isAttack: true,
      nextR1State: 'r1_2',
      nextR2State: 'r2_charge',
    }),

    run_r1: defineActionFrameData({
      state: 'run_r1',
      totalFrames: 52,
      startupEndFrame: 15,
      activeWindow: { start: 16, end: 22 },
      iFrameWindow: null,
      hyperArmorWindow: { start: 12, end: 24 },
      comboCancelWindow: { start: 29, end: 44 },
      rollCancelFrame: 34,
      staminaCost: 10,
      motionValue: 1.08,
      poiseDamage: 30,
      staminaDamage: 58,
      lungeDistanceM: 2.1,
      lungeStartFrame: 4,
      lungeEndFrame: 22,
      lungePeakNormalized: 0.45,
      impactTier: 'medium',
      hitstopSec: COMBAT_CONSTANTS.hitstopMediumSec,
      isAttack: true,
      nextR1State: 'r1_2',
      nextR2State: 'r2_charge',
    }),

    backstep_r1: defineActionFrameData({
      state: 'backstep_r1',
      totalFrames: 46,
      startupEndFrame: 14,
      activeWindow: { start: 15, end: 20 },
      iFrameWindow: null,
      hyperArmorWindow: { start: 11, end: 21 },
      comboCancelWindow: { start: 27, end: 40 },
      rollCancelFrame: 31,
      staminaCost: 10,
      motionValue: 1.02,
      poiseDamage: 26,
      staminaDamage: 52,
      lungeDistanceM: 1.95,
      lungeStartFrame: 4,
      lungeEndFrame: 20,
      lungePeakNormalized: 0.5,
      impactTier: 'light',
      hitstopSec: COMBAT_CONSTANTS.hitstopLightSec,
      isAttack: true,
      nextR1State: 'r1_2',
      nextR2State: 'r2_charge',
    }),

    estus_drink: defineActionFrameData({
      state: 'estus_drink',
      totalFrames: 96,
      startupEndFrame: 38,
      activeWindow: { start: 39, end: 39 },
      iFrameWindow: null,
      hyperArmorWindow: null,
      comboCancelWindow: null,
      rollCancelFrame: 68,
      staminaCost: 0,
      motionValue: 0,
      poiseDamage: 0,
      staminaDamage: 0,
      lungeDistanceM: 0,
      lungeStartFrame: 0,
      lungeEndFrame: 0,
      lungePeakNormalized: 0.5,
      impactTier: 'light',
      hitstopSec: 0,
      isAttack: false,
      nextR1State: null,
      nextR2State: null,
    }),

    guard_impact: defineActionFrameData({
      state: 'guard_impact',
      totalFrames: GUARD_IMPACT_BY_TIER.medium.totalFrames,
      startupEndFrame: 0,
      activeWindow: null,
      iFrameWindow: null,
      hyperArmorWindow: null,
      comboCancelWindow: null,
      rollCancelFrame: GUARD_IMPACT_BY_TIER.medium.rollCancelFrame,
      staminaCost: 0,
      motionValue: 0,
      poiseDamage: 0,
      staminaDamage: 0,
      lungeDistanceM: GUARD_IMPACT_BY_TIER.medium.knockbackDistanceM,
      lungeStartFrame: 1,
      lungeEndFrame: GUARD_IMPACT_BY_TIER.medium.knockbackEndFrame,
      lungePeakNormalized: 0.2,
      lungeExponent: 0.6,
      impactTier: 'medium',
      hitstopSec: COMBAT_CONSTANTS.hitstopGuardSec,
      isAttack: false,
      nextR1State: null,
      nextR2State: null,
    }),

    guard_break: defineActionFrameData({
      state: 'guard_break',
      totalFrames: 70,
      startupEndFrame: 0,
      activeWindow: null,
      iFrameWindow: null,
      hyperArmorWindow: null,
      comboCancelWindow: null,
      rollCancelFrame: 62,
      staminaCost: 0,
      motionValue: 0,
      poiseDamage: 0,
      staminaDamage: 0,
      lungeDistanceM: -1.1,
      lungeStartFrame: 1,
      lungeEndFrame: 22,
      lungePeakNormalized: 0.2,
      lungeExponent: 0.6,
      impactTier: 'heavy',
      hitstopSec: COMBAT_CONSTANTS.hitstopGuardBreakSec,
      isAttack: false,
      nextR1State: null,
      nextR2State: null,
    }),

    stagger_light: defineActionFrameData({
      state: 'stagger_light',
      totalFrames: 26,
      startupEndFrame: 0,
      activeWindow: null,
      iFrameWindow: null,
      hyperArmorWindow: null,
      comboCancelWindow: null,
      rollCancelFrame: 20,
      staminaCost: 0,
      motionValue: 0,
      poiseDamage: 0,
      staminaDamage: 0,
      lungeDistanceM: -0.55,
      lungeStartFrame: 1,
      lungeEndFrame: 12,
      lungePeakNormalized: 0.2,
      lungeExponent: 0.6,
      impactTier: 'light',
      hitstopSec: COMBAT_CONSTANTS.hitstopLightSec,
      isAttack: false,
      nextR1State: null,
      nextR2State: null,
    }),

    stagger_heavy: defineActionFrameData({
      state: 'stagger_heavy',
      totalFrames: 42,
      startupEndFrame: 0,
      activeWindow: null,
      iFrameWindow: null,
      hyperArmorWindow: null,
      comboCancelWindow: null,
      rollCancelFrame: 34,
      staminaCost: 0,
      motionValue: 0,
      poiseDamage: 0,
      staminaDamage: 0,
      lungeDistanceM: -1.05,
      lungeStartFrame: 1,
      lungeEndFrame: 18,
      lungePeakNormalized: 0.2,
      lungeExponent: 0.6,
      impactTier: 'heavy',
      hitstopSec: COMBAT_CONSTANTS.hitstopHeavySec,
      isAttack: false,
      nextR1State: null,
      nextR2State: null,
    }),

    death: defineActionFrameData({
      state: 'death',
      totalFrames: 120,
      startupEndFrame: 0,
      activeWindow: null,
      iFrameWindow: null,
      hyperArmorWindow: null,
      comboCancelWindow: null,
      rollCancelFrame: null,
      staminaCost: 0,
      motionValue: 0,
      poiseDamage: 0,
      staminaDamage: 0,
      lungeDistanceM: -0.6,
      lungeStartFrame: 1,
      lungeEndFrame: 24,
      lungePeakNormalized: 0.2,
      lungeExponent: 0.6,
      impactTier: 'heavy',
      hitstopSec: COMBAT_CONSTANTS.hitstopGuardBreakSec,
      isAttack: false,
      nextR1State: null,
      nextR2State: null,
    }),
  });

/** Precomputed guard impact knockback curves for all three impact tiers. */
export const GUARD_IMPACT_CURVES: Readonly<Record<ImpactTier, Float32Array>> = Object.freeze({
  light: buildLungeVelocityCurve(
    GUARD_IMPACT_BY_TIER.light.totalFrames,
    GUARD_IMPACT_BY_TIER.light.knockbackDistanceM,
    1,
    GUARD_IMPACT_BY_TIER.light.knockbackEndFrame,
    0.2,
    0.6,
  ),
  medium: ACTION_FRAME_DATA.guard_impact.lungeVelocityCurveMps,
  heavy: buildLungeVelocityCurve(
    GUARD_IMPACT_BY_TIER.heavy.totalFrames,
    GUARD_IMPACT_BY_TIER.heavy.knockbackDistanceM,
    1,
    GUARD_IMPACT_BY_TIER.heavy.knockbackEndFrame,
    0.2,
    0.6,
  ),
});
