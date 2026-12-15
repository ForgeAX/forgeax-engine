import type { EntityHandle } from '@forgeax/engine/ecs';
import { describe, expect, it } from 'vitest';
import type { DamageRequest } from '../contracts/combat-contract.ts';
import {
  ACTION_FRAME_DATA,
  COMBAT_CONSTANTS,
  EMPTY_RAW_PLAYER_INPUT,
  FIXED_DT,
  type ActionCombatState,
  type FsmStepContext,
  GUARD_IMPACT_BY_TIER,
  MOVEMENT_CONSTANTS,
  PlayerCombatFsm,
  createRawPlayerInput,
  shortestAngleDeltaRad,
} from '../core/index.ts';

const MOCK_ATTACKER = 101 as unknown as EntityHandle;
const MOCK_PLAYER = 1 as unknown as EntityHandle;

function makeCtx(overrides: Partial<FsmStepContext> = {}): FsmStepContext {
  return {
    worldPos: overrides.worldPos ?? [0, 0, 0],
    // Camera looking toward -Z (forward = [0, -1], right = [1, 0])
    cameraForwardXZ: overrides.cameraForwardXZ ?? [0, -1],
    cameraRightXZ: overrides.cameraRightXZ ?? [1, 0],
    lockOnActive: overrides.lockOnActive ?? false,
    lockTargetPosXZ: overrides.lockTargetPosXZ,
    grounded: overrides.grounded ?? true,
  };
}

function makeDamage(overrides: Partial<DamageRequest> = {}): DamageRequest {
  return {
    attacker: MOCK_ATTACKER,
    target: MOCK_PLAYER,
    attackId: overrides.attackId ?? 'test_slash',
    physicalDamage: overrides.physicalDamage ?? 180,
    poiseDamage: overrides.poiseDamage ?? 24,
    staminaDamage: overrides.staminaDamage ?? 95,
    hitWorldPos: overrides.hitWorldPos ?? [0, 1.1, 0],
    // Player faces -Z by default; attacker in front at -Z strikes toward +Z => hitDirXZ = [0, 0, 1]
    hitDirXZ: overrides.hitDirXZ ?? [0, 0, 1],
    impactTier: overrides.impactTier ?? 'medium',
  };
}

describe('ACTION_FRAME_DATA frozen 60fps DS3 tables', () => {
  it('freezes exact DS3 frame counts, windows, and discrete lunge displacement integrals', () => {
    expect(ACTION_FRAME_DATA.roll.totalFrames).toBe(38);
    expect(ACTION_FRAME_DATA.roll.iFrameWindow).toEqual({ start: 1, end: 13 });
    expect(ACTION_FRAME_DATA.backstep.totalFrames).toBe(24);
    expect(ACTION_FRAME_DATA.backstep.iFrameWindow).toBeNull();
    expect(ACTION_FRAME_DATA.r1_1.totalFrames).toBe(50);
    expect(ACTION_FRAME_DATA.r1_2.totalFrames).toBe(48);
    expect(ACTION_FRAME_DATA.r1_3.totalFrames).toBe(52);
    expect(ACTION_FRAME_DATA.r2_1_tap.totalFrames).toBe(62);
    expect(ACTION_FRAME_DATA.r2_1_full.totalFrames).toBe(42);
    expect(ACTION_FRAME_DATA.r2_2.totalFrames).toBe(64);
    expect(ACTION_FRAME_DATA.r2_2.comboCancelWindow).toEqual({ start: 38, end: 56 });
    expect(ACTION_FRAME_DATA.r2_3).toMatchObject({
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
    });
    expect(ACTION_FRAME_DATA.roll_r1.totalFrames).toBe(44);
    expect(ACTION_FRAME_DATA.run_r1.totalFrames).toBe(52);
    expect(ACTION_FRAME_DATA.backstep_r1.totalFrames).toBe(46);
    expect(ACTION_FRAME_DATA.estus_drink.totalFrames).toBe(96);
    expect(ACTION_FRAME_DATA.estus_drink.rollCancelFrame).toBe(68);
    expect(ACTION_FRAME_DATA.guard_break.totalFrames).toBe(70);
    expect(GUARD_IMPACT_BY_TIER.light.totalFrames).toBe(16);
    expect(GUARD_IMPACT_BY_TIER.medium.totalFrames).toBe(20);
    expect(GUARD_IMPACT_BY_TIER.heavy.totalFrames).toBe(24);

    for (const data of Object.values(ACTION_FRAME_DATA)) {
      let integrated = 0;
      for (let f = 1; f <= data.totalFrames; f++) {
        integrated += data.lungeVelocityCurveMps[f] * FIXED_DT;
      }
      expect(integrated).toBeCloseTo(data.lungeDistanceM, 3);
    }
  });
});

describe('stamina costs', () => {
  it.each([
    ['r1_1', 10], ['r1_2', 10], ['r1_3', 10], ['roll_r1', 10], ['run_r1', 10], ['backstep_r1', 10],
    ['r2_charge', 0], ['r2_1_tap', 20], ['r2_2', 20], ['r2_3', 20], ['r2_1_full', 25],
    ['roll', 16], ['backstep', 12],
  ] as const)('%s costs %i stamina', (action, cost) => {
    expect(ACTION_FRAME_DATA[action].staminaCost).toBe(cost);
  });

  it('starts with 130 stamina and drains 14 per second while sprinting', () => {
    const fsm = new PlayerCombatFsm();
    const ctx = makeCtx();
    expect(fsm.getStamina()).toBe(130);
    expect(COMBAT_CONSTANTS.defaultMaxStamina).toBe(130);
    expect(COMBAT_CONSTANTS.sprintStaminaDrainPerSec).toBe(14);

    const sprint = createRawPlayerInput({ moveForward: 1, spaceHeld: true });
    for (let i = 0; i < 15; i++) fsm.step(sprint, ctx);
    expect(fsm.getState()).toBe('sprint');
    const before = fsm.getStamina();
    for (let i = 0; i < 60; i++) fsm.step(sprint, ctx);
    expect(fsm.getStamina()).toBeCloseTo(before - 14, 8);
  });
});

describe('PlayerCombatFsm locomotion & lock-on', () => {
  it('reaches exact target speeds for walk, jog, sprint, guard walk, and locked backpedal (0.85x)', () => {
    const fsm = new PlayerCombatFsm({ initialYawRad: Math.PI });
    const ctx = makeCtx();

    // Walk (Alt + W)
    let out = fsm.step(createRawPlayerInput({ moveForward: 1, walkHeld: true }), ctx);
    for (let i = 0; i < 30; i++) {
      out = fsm.step(createRawPlayerInput({ moveForward: 1, walkHeld: true }), ctx);
    }
    expect(out.state).toBe('walk');
    expect(Math.hypot(out.desiredVelocityXZ[0], out.desiredVelocityXZ[1])).toBeCloseTo(
      MOVEMENT_CONSTANTS.walkSpeedMps,
      2,
    );

    // Jog (W)
    for (let i = 0; i < 30; i++) {
      out = fsm.step(createRawPlayerInput({ moveForward: 1 }), ctx);
    }
    expect(out.state).toBe('jog');
    expect(Math.hypot(out.desiredVelocityXZ[0], out.desiredVelocityXZ[1])).toBeCloseTo(
      MOVEMENT_CONSTANTS.jogSpeedMps,
      2,
    );

    // Guard Walk (RMB + W)
    for (let i = 0; i < 30; i++) {
      out = fsm.step(createRawPlayerInput({ moveForward: 1, rmbHeld: true }), ctx);
    }
    expect(out.state).toBe('guard_walk');
    expect(Math.hypot(out.desiredVelocityXZ[0], out.desiredVelocityXZ[1])).toBeCloseTo(
      MOVEMENT_CONSTANTS.guardWalkSpeedMps,
      2,
    );

    // Locked-on Backpedal (S while locked on target at [0, -10]) -> 4.10 * 0.85 = 3.485 m/s
    const lockCtx = makeCtx({ lockOnActive: true, lockTargetPosXZ: [0, -10] });
    for (let i = 0; i < 40; i++) {
      out = fsm.step(createRawPlayerInput({ moveForward: -1 }), lockCtx);
    }
    expect(out.state).toBe('jog');
    expect(Math.hypot(out.desiredVelocityXZ[0], out.desiredVelocityXZ[1])).toBeCloseTo(
      MOVEMENT_CONSTANTS.jogSpeedMps * MOVEMENT_CONSTANTS.lockedBackpedalMultiplier,
      2,
    );

    // Sprint (Space held >=180ms + move) -> 6.75 m/s and faces movement direction even when locked on
    for (let i = 0; i < 40; i++) {
      out = fsm.step(createRawPlayerInput({ moveRight: 1, spaceHeld: true }), lockCtx);
    }
    expect(out.state).toBe('sprint');
    expect(Math.hypot(out.desiredVelocityXZ[0], out.desiredVelocityXZ[1])).toBeCloseTo(
      MOVEMENT_CONSTANTS.sprintSpeedMps,
      2,
    );
    // Moving right (+X) while sprinting rotates character toward +X (yaw ~ +PI/2), breaking lock facing
    expect(Math.abs(shortestAngleDeltaRad(out.yawRad, Math.PI / 2))).toBeLessThan(0.15);
  });

  it('supports omnidirectional lock-on roll with exact 3.85m displacement and F1-F13 i-frames', () => {
    const fsm = new PlayerCombatFsm({ initialYawRad: Math.PI });
    const lockCtx = makeCtx({ lockOnActive: true, lockTargetPosXZ: [0, -10] });

    // Tap Space while holding right (+X)
    fsm.step(createRawPlayerInput({ spaceHeld: true, moveRight: 1 }), lockCtx);
    let out = fsm.step(createRawPlayerInput({ spaceHeld: false, moveRight: 1 }), lockCtx);

    expect(out.state).toBe('roll');
    expect(out.stateFrame).toBe(1);
    expect(out.iFramesActive).toBe(true);
    // Rolled strictly along +X even though lock target is at -Z
    expect(out.yawRad).toBeCloseTo(Math.PI / 2, 4);

    let totalDx = out.desiredDeltaXZ[0];
    let sawRollLandEvent = false;
    let iFrameCount = out.iFramesActive ? 1 : 0;

    for (let f = 2; f <= 38; f++) {
      out = fsm.step(EMPTY_RAW_PLAYER_INPUT, lockCtx);
      expect(out.state).toBe('roll');
      expect(out.stateFrame).toBe(f);
      totalDx += out.desiredDeltaXZ[0];
      if (out.iFramesActive) iFrameCount++;
      if (f === 13) expect(out.iFramesActive).toBe(true);
      if (f === 14) expect(out.iFramesActive).toBe(false);
      if (fsm.surfaceEvents.some((e) => e.kind === 'roll_land')) {
        sawRollLandEvent = true;
      }
    }

    expect(iFrameCount).toBe(13);
    expect(totalDx).toBeCloseTo(3.85, 2);
    expect(sawRollLandEvent).toBe(true);

    // Frame 39 returns to locomotion
    out = fsm.step(EMPTY_RAW_PLAYER_INPUT, lockCtx);
    expect(out.state).toBe('idle');
  });

  it('tracks attack facing during first 60% of startup at 8.5 rad/s and locks facing afterwards', () => {
    const fsm = new PlayerCombatFsm({ initialYawRad: Math.PI });
    // Target is 90 deg to the right (+X)
    const lockCtx = makeCtx({ lockOnActive: true, lockTargetPosXZ: [10, 0] });

    // Trigger R1-1 (startup = 16f, first 60% = F1..F9)
    let out = fsm.step(createRawPlayerInput({ lmbHeld: true }), lockCtx);
    expect(out.state).toBe('r1_1');
    expect(out.trackingActive).toBe(true);

    const yawAfterF1 = out.yawRad;
    expect(Math.abs(shortestAngleDeltaRad(Math.PI, yawAfterF1))).toBeCloseTo(
      MOVEMENT_CONSTANTS.attackTrackTurnRateRadPerSec * FIXED_DT,
      4,
    );

    // Advance through F9 (last tracking frame)
    for (let f = 2; f <= 9; f++) {
      out = fsm.step(EMPTY_RAW_PLAYER_INPUT, lockCtx);
      expect(out.trackingActive).toBe(true);
    }
    const lockedYaw = out.yawRad;

    // Move target behind the player; F10..F25 MUST NOT change yaw
    const movedTargetCtx = makeCtx({ lockOnActive: true, lockTargetPosXZ: [-10, 10] });
    for (let f = 10; f <= 25; f++) {
      out = fsm.step(EMPTY_RAW_PLAYER_INPUT, movedTargetCtx);
      expect(out.trackingActive).toBe(false);
      expect(out.yawRad).toBeCloseTo(lockedYaw, 6);
    }
  });
});

type ComboInput = 'light' | 'tap' | 'hold';

/** Press the next input so it resolves at the opening frame of the cancel window. */
function chainAttack(
  fsm: PlayerCombatFsm,
  ctx: FsmStepContext,
  start: number,
  input: ComboInput,
  expected: ActionCombatState,
): void {
  const previous = fsm.getState();
  const pressFrame = input === 'hold' ? start - 13 : start - 1;
  while (fsm.getStateFrame() < pressFrame - 1) {
    expect(fsm.step(EMPTY_RAW_PLAYER_INPUT, ctx).state).toBe(previous);
  }
  for (let frame = pressFrame; frame <= start; frame++) {
    const raw = createRawPlayerInput({
      lmbHeld: input === 'light' && frame === pressFrame,
      r2KeyHeld: input === 'hold' || (input === 'tap' && frame === pressFrame),
    });
    const out = fsm.step(raw, ctx);
    expect(out.state).toBe(frame < start ? previous : expected);
    expect(out.stateFrame).toBe(frame < start ? frame : 1);
  }
}

function startHeavy(fsm: PlayerCombatFsm, ctx: FsmStepContext, full = false): void {
  const held = createRawPlayerInput({ r2KeyHeld: true });
  if (full) {
    for (let i = 0; i < 42; i++) fsm.step(held, ctx);
  } else {
    fsm.step(held, ctx);
    fsm.step(EMPTY_RAW_PLAYER_INPUT, ctx);
  }
  expect(fsm.getState()).toBe(full ? 'r2_1_full' : 'r2_1_tap');
  expect(fsm.getStateFrame()).toBe(1);
}

describe('PlayerCombatFsm combos, R2 charge, and stamina debt', () => {
  it('chains R1-1 -> R1-2 -> R1-3 -> R1-2, Roll-R1, Backstep-R1, Run-R1, and R2-charge -> R2-2', () => {
    const fsm = new PlayerCombatFsm({ initialYawRad: Math.PI });
    const ctx = makeCtx();

    // R1-1
    let out = fsm.step(createRawPlayerInput({ lmbHeld: true }), ctx);
    expect(out.state).toBe('r1_1');
    expect(out.stamina).toBe(120);
    // Advance to F27, buffer LMB (within 320ms of F29 combo window)
    for (let f = 2; f <= 27; f++) out = fsm.step(EMPTY_RAW_PLAYER_INPUT, ctx);
    fsm.step(createRawPlayerInput({ lmbHeld: true }), ctx); // F28
    out = fsm.step(EMPTY_RAW_PLAYER_INPUT, ctx); // F29 -> transitions to r1_2
    expect(out.state).toBe('r1_2');
    expect(out.stamina).toBe(110);

    // Buffer R1 during r1_2 -> transitions at F27 to r1_3
    for (let f = 2; f <= 25; f++) fsm.step(EMPTY_RAW_PLAYER_INPUT, ctx);
    fsm.step(createRawPlayerInput({ lmbHeld: true }), ctx); // F26
    out = fsm.step(EMPTY_RAW_PLAYER_INPUT, ctx); // F27
    expect(out.state).toBe('r1_3');
    expect(out.stamina).toBe(100);

    // Buffer R1 during r1_3 -> loops back to r1_2 at F30
    for (let f = 2; f <= 28; f++) fsm.step(EMPTY_RAW_PLAYER_INPUT, ctx);
    fsm.step(createRawPlayerInput({ lmbHeld: true }), ctx); // F29
    out = fsm.step(EMPTY_RAW_PLAYER_INPUT, ctx); // F30
    expect(out.state).toBe('r1_2');
    expect(out.stamina).toBe(90);

    // Sprint -> Run-R1
    fsm.reset([0, 0, 0], Math.PI);
    for (let i = 0; i < 15; i++) {
      out = fsm.step(createRawPlayerInput({ moveForward: 1, spaceHeld: true }), ctx);
    }
    expect(out.state).toBe('sprint');
    const beforeRunAttack = out.stamina;
    out = fsm.step(createRawPlayerInput({ moveForward: 1, spaceHeld: true, lmbHeld: true }), ctx);
    expect(out.state).toBe('run_r1');
    expect(out.stamina).toBeCloseTo(beforeRunAttack - 10, 8);

    // Backstep -> Backstep-R1 at F14 (verify -2.15m displacement on standalone backstep first)
    fsm.reset([0, 0, 0], Math.PI);
    fsm.step(createRawPlayerInput({ spaceHeld: true }), ctx);
    out = fsm.step(EMPTY_RAW_PLAYER_INPUT, ctx);
    expect(out.state).toBe('backstep');
    expect(out.stamina).toBe(118);
    for (let f = 2; f <= 12; f++) fsm.step(EMPTY_RAW_PLAYER_INPUT, ctx);
    fsm.step(createRawPlayerInput({ lmbHeld: true }), ctx); // F13
    out = fsm.step(EMPTY_RAW_PLAYER_INPUT, ctx); // F14 -> backstep_r1
    expect(out.state).toBe('backstep_r1');
    expect(out.stamina).toBe(108);

    // Roll -> Roll-R1 at F22
    fsm.reset([0, 0, 0], Math.PI);
    fsm.step(createRawPlayerInput({ spaceHeld: true, moveForward: 1 }), ctx);
    out = fsm.step(createRawPlayerInput({ spaceHeld: false, moveForward: 1 }), ctx);
    expect(out.state).toBe('roll');
    expect(out.stamina).toBe(114);
    for (let f = 2; f <= 20; f++) fsm.step(EMPTY_RAW_PLAYER_INPUT, ctx);
    fsm.step(createRawPlayerInput({ lmbHeld: true }), ctx); // F21
    out = fsm.step(EMPTY_RAW_PLAYER_INPUT, ctx); // F22 -> roll_r1
    expect(out.state).toBe('roll_r1');
    expect(out.stamina).toBe(104);

    // Full R2 charge (hold F >= 700ms) -> auto-releases r2_1_full + charge_flash VFX -> chain to r2_2
    fsm.reset([0, 0, 0], Math.PI);
    let sawChargeFlash = false;
    for (let i = 0; i < 45; i++) {
      out = fsm.step(createRawPlayerInput({ r2KeyHeld: true }), ctx);
      if (fsm.vfxEvents.some((e) => e.kind === 'charge_flash')) {
        sawChargeFlash = true;
      }
      if (out.state === 'r2_1_full') break;
    }
    expect(out.state).toBe('r2_1_full');
    expect(sawChargeFlash).toBe(true);
    expect(out.r2ChargeRatio).toBe(1);
    expect(out.stamina).toBe(105);

    // Advance to active frame F11 of r2_1_full -> verify full 1.85 MV (592 damage) & heavy_slam surface event
    let sawHeavySlam = false;
    for (let f = 2; f <= 11; f++) {
      out = fsm.step(EMPTY_RAW_PLAYER_INPUT, ctx);
      if (fsm.surfaceEvents.some((e) => e.kind === 'heavy_slam')) sawHeavySlam = true;
    }
    expect(out.attackActive).toBe(true);
    expect(out.activeAttack?.physicalDamage).toBe(Math.round(320 * 1.85));
    expect(out.activeAttack?.poiseDamage).toBe(62);
    expect(out.activeAttack?.isFullCharge).toBe(true);
    expect(sawHeavySlam).toBe(true);

    // Chain R2-1-Full -> R2-2 at F26
    for (let f = 12; f <= 23; f++) fsm.step(EMPTY_RAW_PLAYER_INPUT, ctx);
    fsm.step(createRawPlayerInput({ r2KeyHeld: true }), ctx); // F24
    fsm.step(EMPTY_RAW_PLAYER_INPUT, ctx); // F25 releases tap (<220ms) -> buffers r2_tap
    out = fsm.step(EMPTY_RAW_PLAYER_INPUT, ctx); // F26 -> transitions to r2_2
    expect(out.state).toBe('r2_2');
  });

  it.each(['tap', 'hold'] as const)('chains R2-1 -> R2-2 -> R2-3 -> R2-1 with R2 %s', (input) => {
    const fsm = new PlayerCombatFsm();
    const ctx = makeCtx();
    startHeavy(fsm, ctx);
    expect(fsm.getStamina()).toBe(110);
    chainAttack(fsm, ctx, 38, input, 'r2_2');
    expect(fsm.getStamina()).toBe(90);
    chainAttack(fsm, ctx, 38, input, 'r2_3');
    expect(fsm.getStamina()).toBe(70);

    for (let f = 2; f < 27; f++) {
      expect(fsm.step(EMPTY_RAW_PLAYER_INPUT, ctx).attackActive).toBe(false);
      expect(fsm.surfaceEvents.some((e) => e.kind === 'heavy_slam')).toBe(false);
      expect(fsm.audioEvents.some((e) => e.kind === 'sword_swing_heavy')).toBe(false);
    }
    const slam = fsm.step(EMPTY_RAW_PLAYER_INPUT, ctx);
    expect(slam.attackActive).toBe(true);
    expect(slam.activeAttack).toMatchObject({ poiseDamage: 54, staminaDamage: 100, impactTier: 'heavy' });
    expect(fsm.surfaceEvents.some((e) => e.kind === 'heavy_slam')).toBe(true);
    expect(fsm.audioEvents.some((e) => e.kind === 'sword_swing_heavy')).toBe(true);

    chainAttack(fsm, ctx, 42, input, 'r2_1_tap');
    expect(fsm.getStamina()).toBe(50);
  });

  it.each(['tap', 'hold'] as const)('branches from each R1 into R2 with R2 %s', (input) => {
    const fsm = new PlayerCombatFsm();
    const ctx = makeCtx();
    const light = createRawPlayerInput({ lmbHeld: true });

    expect(fsm.step(light, ctx).state).toBe('r1_1');
    chainAttack(fsm, ctx, 29, input, input === 'tap' ? 'r2_1_tap' : 'r2_charge');
    expect(fsm.getStamina()).toBe(input === 'tap' ? 100 : 120);
    if (input === 'hold') {
      for (let i = 14; i < 42; i++) fsm.step(createRawPlayerInput({ r2KeyHeld: true }), ctx);
      expect(fsm.getState()).toBe('r2_1_full');
      expect(fsm.getStamina()).toBe(95);
    }

    fsm.reset([0, 0, 0], Math.PI);
    fsm.step(light, ctx);
    chainAttack(fsm, ctx, 29, 'light', 'r1_2');
    chainAttack(fsm, ctx, 27, input, 'r2_2');

    fsm.reset([0, 0, 0], Math.PI);
    fsm.step(light, ctx);
    chainAttack(fsm, ctx, 29, 'light', 'r1_2');
    chainAttack(fsm, ctx, 27, 'light', 'r1_3');
    chainAttack(fsm, ctx, 30, input, 'r2_3');
  });

  it('branches from tap and charged R2-1, R2-2, and R2-3 back into R1', () => {
    const fsm = new PlayerCombatFsm();
    const ctx = makeCtx();

    startHeavy(fsm, ctx);
    chainAttack(fsm, ctx, 38, 'light', 'r1_2');

    fsm.reset([0, 0, 0], Math.PI);
    startHeavy(fsm, ctx, true);
    chainAttack(fsm, ctx, 26, 'light', 'r1_2');

    fsm.reset([0, 0, 0], Math.PI);
    startHeavy(fsm, ctx);
    chainAttack(fsm, ctx, 38, 'tap', 'r2_2');
    chainAttack(fsm, ctx, 38, 'light', 'r1_3');

    fsm.reset([0, 0, 0], Math.PI);
    startHeavy(fsm, ctx);
    chainAttack(fsm, ctx, 38, 'tap', 'r2_2');
    chainAttack(fsm, ctx, 38, 'tap', 'r2_3');
    chainAttack(fsm, ctx, 42, 'light', 'r1_2');
  });

  it('enforces negative stamina debt down to -20, 0.95s exhausted delay, and 20% guard regen', () => {
    const fsm = new PlayerCombatFsm({ initialYawRad: Math.PI });
    const ctx = makeCtx();

    // Set stamina to 5 (> 0): can still trigger R1 (cost 10) -> drops to -5 and sets exhausted
    fsm.setStamina(5);
    let out = fsm.step(createRawPlayerInput({ lmbHeld: true }), ctx);
    expect(out.state).toBe('r1_1');
    expect(out.stamina).toBe(-5);
    expect(out.exhausted).toBe(true);

    // Finish R1-1 (50 frames)
    for (let f = 2; f <= 51; f++) out = fsm.step(EMPTY_RAW_PLAYER_INPUT, ctx);
    expect(out.state).toBe('idle');

    // Set stamina after charge entry so idle regeneration during the initial hold cannot mask the clamp.
    fsm.reset([0, 0, 0], Math.PI);
    const charge = createRawPlayerInput({ r2KeyHeld: true });
    for (let i = 0; i < 14; i++) out = fsm.step(charge, ctx);
    expect(out.state).toBe('r2_charge');
    fsm.setStamina(2);
    for (let i = 14; i < 42; i++) out = fsm.step(charge, ctx);
    // Full R2 costs 25. The raw debt of -23 clamps to -20.
    expect(out.state).toBe('r2_1_full');
    expect(out.stamina).toBe(COMBAT_CONSTANTS.minStaminaDebt);
    expect(out.exhausted).toBe(true);

    // Finish R2-1-full (42f) -> now idle with stamina = -20, exhausted = true, delay = 0.95s
    for (let f = 2; f <= 43; f++) out = fsm.step(EMPTY_RAW_PLAYER_INPUT, ctx);
    expect(out.state).toBe('idle');
    expect(out.stamina).toBe(-20);
    expect(out.exhausted).toBe(true);

    // Attempting R1 while exhausted is blocked
    out = fsm.step(createRawPlayerInput({ lmbHeld: true }), ctx);
    expect(out.state).toBe('idle');

    // Advance 0.90s (< 0.95s delay): stamina has NOT started regenerating yet
    for (let i = 0; i < 53; i++) out = fsm.step(EMPTY_RAW_PLAYER_INPUT, ctx);
    expect(out.stamina).toBe(-20);

    // Advance past 0.95s delay -> stamina regenerates at 45/s until > 0 clears exhausted
    for (let i = 0; i < 35; i++) out = fsm.step(EMPTY_RAW_PLAYER_INPUT, ctx);
    expect(out.stamina).toBeGreaterThan(0);
    expect(out.exhausted).toBe(false);

    // Guarding reduces stamina regen to 20% (9/s vs 45/s)
    fsm.reset([0, 0, 0], Math.PI);
    fsm.setStamina(50);
    // Trigger normal delay = 0.45s by rolling once (-16 -> 34 stamina)
    fsm.step(createRawPlayerInput({ spaceHeld: true, moveForward: 1 }), ctx);
    fsm.step(createRawPlayerInput({ spaceHeld: false, moveForward: 1 }), ctx);
    for (let f = 2; f <= 39; f++) fsm.step(EMPTY_RAW_PLAYER_INPUT, ctx);
    // Hold guard through 0.45s delay + 1.0s regen
    for (let i = 0; i < 27; i++) fsm.step(createRawPlayerInput({ rmbHeld: true }), ctx);
    const beforeGuardRegen = fsm.getStamina();
    for (let i = 0; i < 60; i++) fsm.step(createRawPlayerInput({ rmbHeld: true }), ctx);
    const guardRegenDelta = fsm.getStamina() - beforeGuardRegen;
    expect(guardRegenDelta).toBeCloseTo(
      COMBAT_CONSTANTS.defaultStaminaRegenPerSec * COMBAT_CONSTANTS.guardStaminaRegenMultiplier,
      0,
    );
  });
});

describe('PlayerCombatFsm applyIncomingDamage, Estus boundary, and hitstop', () => {
  it('evades hits during roll i-frames (F1-F13) and takes damage at F14 or during backstep', () => {
    const fsm = new PlayerCombatFsm({ initialYawRad: Math.PI });
    const ctx = makeCtx();

    fsm.step(createRawPlayerInput({ spaceHeld: true, moveForward: 1 }), ctx);
    fsm.step(createRawPlayerInput({ spaceHeld: false, moveForward: 1 }), ctx); // roll F1
    const resF1 = fsm.applyIncomingDamage(makeDamage());
    expect(resF1.outcome).toBe('evaded_iframes');
    expect(resF1.hpDamageApplied).toBe(0);
    expect(fsm.getHp()).toBe(1000);

    // Advance to F13 -> still i-frames
    for (let f = 2; f <= 13; f++) fsm.step(EMPTY_RAW_PLAYER_INPUT, ctx);
    expect(fsm.applyIncomingDamage(makeDamage()).outcome).toBe('evaded_iframes');

    // F14 -> i-frames ended -> staggered
    fsm.step(EMPTY_RAW_PLAYER_INPUT, ctx);
    const resF14 = fsm.applyIncomingDamage(makeDamage({ physicalDamage: 100 }));
    expect(resF14.outcome).toBe('staggered');
    expect(resF14.hpDamageApplied).toBe(100);
    expect(fsm.getHp()).toBe(900);

    // Backstep has zero i-frames -> hit immediately on F1
    fsm.reset([0, 0, 0], Math.PI);
    fsm.step(createRawPlayerInput({ spaceHeld: true }), ctx);
    fsm.step(EMPTY_RAW_PLAYER_INPUT, ctx);
    expect(fsm.getState()).toBe('backstep');
    expect(fsm.applyIncomingDamage(makeDamage({ physicalDamage: 100 })).outcome).toBe('staggered');
  });

  it('enforces front 150-degree guard cone, 70% block, stability stamina drain, guard impact, and 70f guard break + 1.2x vuln', () => {
    const fsm = new PlayerCombatFsm({ initialYawRad: Math.PI });
    const ctx = makeCtx();

    // Enter guard_idle
    fsm.step(createRawPlayerInput({ rmbHeld: true }), ctx);
    expect(fsm.getState()).toBe('guard_idle');

    // Hit at 70 deg off front (inside <=75 deg cone) -> GUARDED
    const rad70 = (70 * Math.PI) / 180;
    // Player faces (0, 0, -1); attacker at (sin70, 0, -cos70) => hitDirXZ = (-sin70, 0, +cos70)
    const guardedRes = fsm.applyIncomingDamage(
      makeDamage({
        physicalDamage: 200,
        staminaDamage: 100,
        hitDirXZ: [-Math.sin(rad70), 0, Math.cos(rad70)],
        impactTier: 'heavy',
      }),
    );
    expect(guardedRes.outcome).toBe('guarded');
    expect(guardedRes.hpDamageApplied).toBeCloseTo(60, 4); // 30% of 200
    expect(guardedRes.staminaDamageApplied).toBeCloseTo(52, 4); // 100 * (1 - 0.48)
    expect(fsm.getState()).toBe('guard_impact');
    expect(fsm.audioEvents.some((e) => e.kind === 'guard_clang')).toBe(true);
    expect(fsm.vfxEvents.some((e) => e.kind === 'guard_sparks')).toBe(true);

    // Hit at 80 deg off front (outside 150 deg cone) -> UNBLOCKED
    fsm.reset([0, 0, 0], Math.PI);
    fsm.step(createRawPlayerInput({ rmbHeld: true }), ctx);
    const rad80 = (80 * Math.PI) / 180;
    const flankRes = fsm.applyIncomingDamage(
      makeDamage({
        physicalDamage: 150,
        hitDirXZ: [-Math.sin(rad80), 0, Math.cos(rad80)],
      }),
    );
    expect(flankRes.outcome).toBe('staggered');
    expect(flankRes.hpDamageApplied).toBe(150);

    // Guard Break when stamina drops <= 0 -> 70f guard_break + 1.2x vulnerability multiplier
    fsm.reset([0, 0, 0], Math.PI);
    fsm.setStamina(40);
    fsm.step(createRawPlayerInput({ rmbHeld: true }), ctx);
    const gbRes = fsm.applyIncomingDamage(
      makeDamage({ physicalDamage: 100, staminaDamage: 100 }),
    );
    expect(gbRes.outcome).toBe('guard_broken');
    expect(fsm.getState()).toBe('guard_break');
    expect(fsm.getStamina()).toBe(0);
    expect(fsm.isExhausted()).toBe(true);
    expect(fsm.audioEvents.some((e) => e.kind === 'guard_break')).toBe(true);
    expect(fsm.vfxEvents.some((e) => e.kind === 'guard_break_ring')).toBe(true);

    // Follow-up hit during guard_break deals 1.2x physical damage
    const punishRes = fsm.applyIncomingDamage(makeDamage({ physicalDamage: 200 }));
    expect(punishRes.outcome).toBe('staggered');
    expect(punishRes.hpDamageApplied).toBeCloseTo(240, 4);
  });

  it('resolves hyper-armor poise trade vs poise break and death at HP <= 0', () => {
    const fsm = new PlayerCombatFsm({ initialYawRad: Math.PI });
    const ctx = makeCtx();

    // Enter r1_1 and advance to F12 (hyper-armor active, poise = 36)
    fsm.step(createRawPlayerInput({ lmbHeld: true }), ctx);
    for (let f = 2; f <= 12; f++) fsm.step(EMPTY_RAW_PLAYER_INPUT, ctx);
    expect(fsm.isHyperArmorActive()).toBe(true);

    // First hit: 20 poise damage -> survives trade (16 poise left), attack NOT interrupted
    const trade1 = fsm.applyIncomingDamage(makeDamage({ physicalDamage: 100, poiseDamage: 20 }));
    expect(trade1.outcome).toBe('hyper_armored');
    expect(fsm.getState()).toBe('r1_1');
    expect(fsm.getCurrentHyperArmorPoise()).toBe(16);

    // Second hit: 20 poise damage -> poise drops to -4 <= 0 -> staggered!
    const trade2 = fsm.applyIncomingDamage(makeDamage({ physicalDamage: 100, poiseDamage: 20 }));
    expect(trade2.outcome).toBe('staggered');
    expect(fsm.getState()).toBe('stagger_light');

    // Lethal damage -> killed + death state
    const lethal = fsm.applyIncomingDamage(makeDamage({ physicalDamage: 2000 }));
    expect(lethal.outcome).toBe('killed');
    expect(fsm.getState()).toBe('death');
    expect(fsm.getHp()).toBe(0);
    expect(fsm.audioEvents.some((e) => e.kind === 'player_death')).toBe(true);
  });

  it('enforces Estus F39 interrupt boundary, 0.55s heal-over-time completion, and F68 roll cancel', () => {
    const fsm = new PlayerCombatFsm({ initialYawRad: Math.PI });
    const ctx = makeCtx();

    // Case 1: Interrupted at F38 (before F39) -> charge NOT consumed, 0 heal
    fsm.setHp(400);
    fsm.step(createRawPlayerInput({ estusHeld: true }), ctx);
    expect(fsm.getState()).toBe('estus_drink');
    for (let f = 2; f <= 38; f++) {
      const out = fsm.step(createRawPlayerInput({ moveForward: 1 }), ctx);
      // Verify slow walk during Estus drink
      if (f === 30) {
        expect(Math.hypot(out.desiredVelocityXZ[0], out.desiredVelocityXZ[1])).toBeCloseTo(
          MOVEMENT_CONSTANTS.estusWalkSpeedMps,
          2,
        );
      }
    }
    expect(fsm.getEstusCount()).toBe(5);
    const earlyInterrupt = fsm.applyIncomingDamage(makeDamage({ physicalDamage: 50 }));
    expect(earlyInterrupt.outcome).toBe('staggered');
    expect(fsm.getEstusCount()).toBe(5);
    expect(fsm.getHp()).toBe(350);

    // Case 2: Reaches F39 -> consumes 1 charge, interrupted at F40, yet HoT still heals full 480 HP over 0.55s
    fsm.reset([0, 0, 0], Math.PI);
    fsm.setHp(300);
    fsm.step(createRawPlayerInput({ estusHeld: true }), ctx);
    let sawEstusAudio = false;
    for (let f = 2; f <= 39; f++) {
      fsm.step(EMPTY_RAW_PLAYER_INPUT, ctx);
      if (fsm.audioEvents.some((e) => e.kind === 'estus_drink')) sawEstusAudio = true;
    }
    expect(sawEstusAudio).toBe(true);
    expect(fsm.getEstusCount()).toBe(4);

    // Hit at F40 (after F39 trigger)
    fsm.step(EMPTY_RAW_PLAYER_INPUT, ctx);
    const lateInterrupt = fsm.applyIncomingDamage(makeDamage({ physicalDamage: 50 }));
    expect(lateInterrupt.outcome).toBe('staggered');
    expect(fsm.getEstusCount()).toBe(4);

    // Tick 45 frames (> 0.55s + hitstop) -> HoT finishes all 480 HP (300 - 50 + 480 = 730)
    for (let i = 0; i < 45; i++) {
      fsm.step(EMPTY_RAW_PLAYER_INPUT, ctx);
    }
    expect(fsm.getHp()).toBeCloseTo(730, 1);

    // Case 3: Roll cancel at F68
    fsm.reset([0, 0, 0], Math.PI);
    fsm.step(createRawPlayerInput({ estusHeld: true }), ctx);
    for (let f = 2; f <= 66; f++) fsm.step(EMPTY_RAW_PLAYER_INPUT, ctx);
    fsm.step(createRawPlayerInput({ spaceHeld: true, moveForward: 1 }), ctx); // F67
    const canceled = fsm.step(createRawPlayerInput({ spaceHeld: false, moveForward: 1 }), ctx); // F68
    expect(canceled.state).toBe('roll');
  });

  it('pauses action progression during hitstop without dropping buffered inputs', () => {
    const fsm = new PlayerCombatFsm({ initialYawRad: Math.PI });
    const ctx = makeCtx();

    // Start R1-1 and advance to F31 (2 frames before roll cancel at F33)
    fsm.step(createRawPlayerInput({ lmbHeld: true }), ctx);
    for (let f = 2; f <= 31; f++) fsm.step(EMPTY_RAW_PLAYER_INPUT, ctx);
    expect(fsm.getStateFrame()).toBe(31);

    // Trigger 45ms hitstop (~3 frames @ 60Hz)
    fsm.triggerHitstop(0.045);

    // Frame 1 of hitstop: press Space + moveForward
    let out = fsm.step(createRawPlayerInput({ spaceHeld: true, moveForward: 1 }), ctx);
    expect(out.hitstopActive).toBe(true);
    expect(out.stateFrame).toBe(31);
    expect(out.desiredDeltaXZ[0]).toBe(0);
    expect(out.desiredDeltaXZ[1]).toBe(0);

    // Frame 2 of hitstop: release Space -> ROLL is buffered even while frozen in hitstop!
    out = fsm.step(createRawPlayerInput({ spaceHeld: false, moveForward: 1 }), ctx);
    expect(out.hitstopActive).toBe(true);
    expect(out.stateFrame).toBe(31);
    expect(fsm.inputBuffer.peekKind()).toBe('roll');

    // Frame 3 of hitstop: final frozen tick
    out = fsm.step(createRawPlayerInput({ moveForward: 1 }), ctx);
    expect(out.stateFrame).toBe(31);

    // Hitstop over: F32 advances normally, F33 consumes buffered ROLL immediately!
    out = fsm.step(createRawPlayerInput({ moveForward: 1 }), ctx);
    expect(out.state).toBe('r1_1');
    expect(out.stateFrame).toBe(32);

    out = fsm.step(createRawPlayerInput({ moveForward: 1 }), ctx);
    expect(out.state).toBe('roll');
    expect(out.stateFrame).toBe(1);
  });
});
