import { World } from '@forgeax/engine/ecs';
import { describe, expect, it } from 'vitest';
import {
  SOULS_CAMERA_DEFAULTS,
  SoulsCameraSolver,
  SoulsLockOnSolver,
  projectWorldToScreenNorm,
  wrapAngleRad,
} from '../camera/index.ts';
import type { LockOnCameraContext, LockOnCandidate } from '../camera/index.ts';
import { type ArenaCameraBounds, resolveHostAdapterDefaults } from '../contracts/host-adapter.ts';
import type { Vec3 } from '../contracts/package-guids.ts';
import { degToRad } from '../contracts/package-guids.ts';
import { PracticeDummyController } from '../runtime/practice-dummy.ts';

describe('PracticeDummyController lock-on sockets', () => {
  it('exposes only a torso socket at [0, 1.35, 0] for both dummies', () => {
    const controller = new PracticeDummyController({
      world: new World(),
      config: { initialEnabled: true, spawnPos: [0, 0, -4], secondarySpawnPos: [-3, 0, -4] },
    });
    const sockets = [{ socketId: 'torso', localOffset: [0, 1.35, 0], enabled: true }];
    expect(controller.getLockableTargets().map((target) => target.targetId)).toEqual([
      'practice_dummy_primary',
      'practice_dummy_secondary',
    ]);
    for (const target of controller.getLockableTargets()) {
      expect(target.sockets).toEqual(sockets);
    }
    for (const instance of controller.getInstances()) {
      expect(instance.sockets).toEqual(sockets);
    }
  });
});

function stepCameraFrames(
  solver: SoulsCameraSolver,
  frames: number,
  dt: number,
  buildInput: (frame: number) => Omit<Parameters<SoulsCameraSolver['step']>[0], 'dt'>,
) {
  let out = solver.state;
  for (let i = 0; i < frames; i++) {
    out = solver.step({ dt, ...buildInput(i) });
  }
  return out;
}

const arenaBounds: ArenaCameraBounds = {
  minX: -5, maxX: 5, minY: 0.5, maxY: 8, minZ: -6, maxZ: 6,
};

function expectInsideArena([x, y, z]: Vec3): void {
  expect(x).toBeGreaterThanOrEqual(arenaBounds.minX);
  expect(x).toBeLessThanOrEqual(arenaBounds.maxX);
  expect(y).toBeGreaterThanOrEqual(arenaBounds.minY);
  expect(y).toBeLessThanOrEqual(arenaBounds.maxY);
  expect(z).toBeGreaterThanOrEqual(arenaBounds.minZ);
  expect(z).toBeLessThanOrEqual(arenaBounds.maxZ);
}

function orbitDirection(yaw: number, pitch: number): Vec3 {
  const cosPitch = Math.cos(pitch);
  return [Math.sin(yaw) * cosPitch, Math.sin(pitch), Math.cos(yaw) * cosPitch];
}

describe('SoulsCameraSolver', () => {
  it('maintains centered symmetrical pivot and DS3 defaults across free, sprint, and locked modes', () => {
    const solver = new SoulsCameraSolver({}, [0, 0, 10], Math.PI);
    expect(solver.state.pivot[0]).toBeCloseTo(0, 6);
    expect(solver.state.pivot[1]).toBeCloseTo(1.52, 6);
    expect(solver.state.pivot[2]).toBeCloseTo(10, 6);
    expect(solver.state.armLength).toBeCloseTo(3.55, 6);
    expect(solver.state.fovDeg).toBeCloseTo(50, 6);
    // Centered behind player facing -Z: camera at +Z with zero lateral X offset.
    expect(solver.state.pos[0]).toBeCloseTo(0, 6);
    expect(solver.state.pos[2]).toBeGreaterThan(10);
    expect(solver.state.forwardXZ[0]).toBeCloseTo(0, 6);
    expect(solver.state.forwardXZ[2]).toBeCloseTo(-1, 6);

    // Sprinting expands armLength to 3.80m and FOV to 53 deg.
    const sprintOut = stepCameraFrames(solver, 90, 1 / 60, () => ({
      playerPos: [0, 0, 10],
      sprinting: true,
    }));
    expect(sprintOut.armLength).toBeCloseTo(3.8, 2);
    expect(sprintOut.fovDeg).toBeCloseTo(53, 2);
    expect(sprintOut.pivot[1]).toBeCloseTo(1.52, 2);

    // Locked mode lifts pivotHeight to 1.58m, extends armLength to 3.85m, and returns FOV to 50 deg.
    const lockOut = stepCameraFrames(solver, 90, 1 / 60, () => ({
      playerPos: [0, 0, 10],
      lockTargetPos: [0, 1.4, 2],
    }));
    expect(lockOut.armLength).toBeCloseTo(3.85, 2);
    expect(lockOut.fovDeg).toBeCloseTo(50, 2);
    expect(lockOut.pivot[1]).toBeCloseTo(1.58, 2);
  });

  it('clamps free pitch to [-48, +62] deg and locked pitch to [-32, +42] deg', () => {
    const solver = new SoulsCameraSolver({}, [0, 0, 0], Math.PI);

    // Massive upward mouse drag -> -48 deg clamp
    solver.step({ dt: 1 / 60, playerPos: [0, 0, 0], mouseDeltaY: -10000 });
    expect(solver.state.pitchRad).toBeCloseTo(degToRad(-48), 5);

    // Massive downward mouse drag -> +62 deg clamp
    solver.step({ dt: 1 / 60, playerPos: [0, 0, 0], mouseDeltaY: 10000 });
    expect(solver.state.pitchRad).toBeCloseTo(degToRad(62), 5);

    // Locked onto very high boss head -> clamped at -32 deg
    const highOut = stepCameraFrames(solver, 120, 1 / 60, () => ({
      playerPos: [0, 0, 0],
      lockTargetPos: [0, 25, -2],
    }));
    expect(highOut.pitchRad).toBeCloseTo(degToRad(-32), 2);

    // Locked onto very low target -> clamped at +42 deg
    const lowOut = stepCameraFrames(solver, 120, 1 / 60, () => ({
      playerPos: [0, 0, 0],
      lockTargetPos: [0, -20, -2],
    }));
    expect(lowOut.pitchRad).toBeCloseTo(degToRad(42), 2);
  });

  it('follows player pivot with critically-damped half-lives (0.045s XZ, 0.065s Y) and zero overshoot', () => {
    const solver = new SoulsCameraSolver({}, [0, 0, 0], Math.PI);

    // Step 1 half-life in XZ (0.045s): should reach ~50% of 2.0m step without overshoot.
    solver.step({ dt: 0.045, playerPos: [2.0, 0, 0] });
    expect(solver.state.pivot[0]).toBeCloseTo(1.0, 2);

    // Step further and verify monotonic convergence with no overshoot beyond 2.0.
    let maxPivotX = solver.state.pivot[0];
    for (let i = 0; i < 60; i++) {
      solver.step({ dt: 1 / 60, playerPos: [2.0, 0, 0] });
      maxPivotX = Math.max(maxPivotX, solver.state.pivot[0]);
    }
    expect(maxPivotX).toBeLessThanOrEqual(2.0 + 1e-6);
    expect(solver.state.pivot[0]).toBeCloseTo(2.0, 3);

    // Reset and test Y half-life (0.065s) for a 1.0m vertical step.
    solver.snapBehindPlayer([0, 0, 0], Math.PI);
    solver.step({ dt: 0.065, playerPos: [0, 1.0, 0] });
    expect(solver.state.pivot[1] - 1.52).toBeCloseTo(0.5, 2);
  });

  it('applies soft auto-follow on sideways/diagonal run, respects 0.75s mouse cooldown, and gates backward walking', () => {
    const solver = new SoulsCameraSolver({}, [0, 0, 0], Math.PI);
    const startYaw = solver.state.yawRad; // 0 (camera forward = -Z)

    // Sideways right run (+X at jog speed 4.1 m/s) -> camera should turn right (yaw decreases).
    solver.step({ dt: 0.1, playerPos: [0.41, 0, 0], playerVelXZ: [4.1, 0] });
    const expectedDelta = -SOULS_CAMERA_DEFAULTS.autoFollowGainRadPerSec * 0.1;
    expect(wrapAngleRad(solver.state.yawRad - startYaw)).toBeCloseTo(expectedDelta, 3);

    // Mouse movement sets 0.75s manual override cooldown, suspending auto-follow.
    solver.snapBehindPlayer([0, 0, 0], Math.PI);
    solver.step({ dt: 1 / 60, playerPos: [0, 0, 0], mouseDeltaX: 10 });
    const yawAfterMouse = solver.state.yawRad;
    expect(solver.manualOverrideTimer).toBeCloseTo(0.75, 5);

    // Run sideways for 0.60s (< 0.75s cooldown): yaw must stay completely frozen.
    stepCameraFrames(solver, 36, 1 / 60, () => ({
      playerPos: [0, 0, 0],
      playerVelXZ: [4.1, 0],
    }));
    expect(solver.state.yawRad).toBeCloseTo(yawAfterMouse, 6);

    // Wait remaining cooldown (> 0.75s total) and run sideways: auto-follow resumes.
    stepCameraFrames(solver, 20, 1 / 60, () => ({
      playerPos: [0, 0, 0],
      playerVelXZ: [4.1, 0],
    }));
    expect(Math.abs(wrapAngleRad(solver.state.yawRad - yawAfterMouse))).toBeGreaterThan(0.05);

    // Pure backward walk (+Z toward camera when camera forward is -Z): cos(delta) = -1 <= -0.65 -> gated off!
    solver.snapBehindPlayer([0, 0, 0], Math.PI);
    const yawBeforeBack = solver.state.yawRad;
    stepCameraFrames(solver, 60, 1 / 60, () => ({
      playerPos: [0, 0, 0],
      playerVelXZ: [0, 4.1],
    }));
    expect(solver.state.yawRad).toBeCloseTo(yawBeforeBack, 6);

    // Backward-diagonal walk (+0.5, +4.0) with cos(delta) < -0.65 -> still gated off!
    stepCameraFrames(solver, 60, 1 / 60, () => ({
      playerPos: [0, 0, 0],
      playerVelXZ: [1.5, 3.8],
    }));
    expect(solver.state.yawRad).toBeCloseTo(yawBeforeBack, 6);
  });

  it('recenters behind player over 0.24s ease-out cubic and cancels immediately on mouse input', () => {
    const solver = new SoulsCameraSolver({}, [0, 0, 0], Math.PI);
    // Offset camera away from player facing (-Z => target yaw 0) and tilt pitch to +40 deg.
    solver.setOrbitAngles(degToRad(110), degToRad(40));

    solver.triggerRecenter(Math.PI);
    expect(solver.state.yawRad).toBeCloseTo(degToRad(110), 5);

    // Halfway through 0.24s (u = 0.5): ease-out cubic = 1 - 0.5^3 = 0.875.
    solver.step({ dt: 0.12, playerPos: [0, 0, 0] });
    expect(solver.state.recentering).toBe(true);
    expect(solver.state.yawRad).toBeCloseTo(degToRad(110 * (1 - 0.875)), 3);
    expect(solver.state.pitchRad).toBeCloseTo(degToRad(40 + (12 - 40) * 0.875), 3);

    // Finish recenter at t = 0.24s -> exactly behind player (yaw = 0, pitch = +12 deg).
    solver.step({ dt: 0.12, playerPos: [0, 0, 0] });
    expect(solver.state.recentering).toBe(false);
    expect(solver.state.yawRad).toBeCloseTo(0, 5);
    expect(solver.state.pitchRad).toBeCloseTo(degToRad(12), 5);

    // Verify immediate cancellation on manual mouse input.
    solver.setOrbitAngles(degToRad(-90), degToRad(-20));
    solver.triggerRecenter(Math.PI);
    solver.step({ dt: 0.05, playerPos: [0, 0, 0] });
    expect(solver.state.recentering).toBe(true);

    const yawBeforeMouse = solver.state.yawRad;
    solver.step({ dt: 1 / 60, playerPos: [0, 0, 0], mouseDeltaX: 25 });
    expect(solver.state.recentering).toBe(false);
    expect(solver.state.yawRad).toBeCloseTo(
      wrapAngleRad(yawBeforeMouse - 25 * SOULS_CAMERA_DEFAULTS.mouseSensYaw),
      5,
    );
  });

  it('uses 9 whiskers with instant pull-in, damped ease-out, opacity fade, and wall recovery', () => {
    const solver = new SoulsCameraSolver({}, [0, 0, 0], Math.PI);
    const castOrigins: [number, number, number][] = [];
    expect(SOULS_CAMERA_DEFAULTS.whiskerOffsetM).toBe(0.30);
    expect(SOULS_CAMERA_DEFAULTS.safetyMarginM).toBe(0.34);

    // A 1.09m hit pulls the arm in to 0.75m immediately.
    const occludedOut = solver.step({
      dt: 1 / 60,
      playerPos: [0, 0, 0],
      raycastEnv: (origin) => {
        castOrigins.push([origin[0], origin[1], origin[2]]);
        return 1.09;
      },
    });
    expect(castOrigins).toHaveLength(9);
    expect(occludedOut.occluded).toBe(true);
    expect(occludedOut.armLength).toBeCloseTo(0.75, 5);
    // Near-camera opacity at 0.75m (midpoint of [0.45, 1.05]): 0.18 + 0.5 * (1.0 - 0.18) = 0.59.
    expect(occludedOut.playerOpacity).toBeCloseTo(0.59, 3);

    // Very close wall (0.30m) -> clamped to minArm = 0.45m, opacity = 0.18.
    const minOut = solver.step({
      dt: 1 / 60,
      playerPos: [0, 0, 0],
      raycastEnv: () => 0.3,
    });
    expect(minOut.armLength).toBeCloseTo(0.45, 5);
    expect(minOut.playerOpacity).toBeCloseTo(0.18, 4);

    // 2. Clear occlusion -> damped ease-out with 0.16s half-life (does NOT snap back instantly!).
    const easeOutStep = solver.step({
      dt: 0.16,
      playerPos: [0, 0, 0],
      raycastEnv: () => null,
    });
    expect(easeOutStep.occluded).toBe(false);
    // Halfway from 0.45m to 3.55m => 2.00m.
    expect(easeOutStep.armLength).toBeCloseTo(0.45 + (3.55 - 0.45) * 0.5, 2);
    expect(easeOutStep.playerOpacity).toBeCloseTo(1.0, 5);

    // 3. Asymmetric wall on camera right whisker (+X offset > 0) while moving -> soft yaw recovery away from wall.
    solver.snapBehindPlayer([0, 0, 0], Math.PI);
    const yawBeforeWall = solver.state.yawRad;
    solver.step({
      dt: 0.25,
      playerPos: [0, 0, 0],
      playerVelXZ: [0, -3.5], // Moving forward along -Z (no auto-follow trigger)
      raycastEnv: (origin) => (origin[0] > 0.1 ? 1.2 : null),
    });
    expect(solver.state.occluded).toBe(true);
    // Wall on right (+camRight) nudges camera orbit left (-yaw).
    expect(solver.state.yawRad).toBeLessThan(yawBeforeWall - 0.05);
  });

  it.each([
    { corner: 'right/up', side: 1, vertical: 1 },
    { corner: 'right/down', side: 1, vertical: -1 },
    { corner: 'left/up', side: -1, vertical: 1 },
    { corner: 'left/down', side: -1, vertical: -1 },
  ])('pulls in and steers away from a hit on only the $corner whisker', ({ side, vertical }) => {
    const solver = new SoulsCameraSolver({ recenterTargetPitchDeg: 0 });
    const pivotY = solver.state.pivot[1];
    let hits = 0;
    const out = solver.step({
      dt: 0.25,
      playerPos: [0, 0, 0],
      playerVelXZ: [0, -3.5],
      raycastEnv: (origin) => {
        if (origin[0] * side < 0.29 || (origin[1] - pivotY) * vertical < 0.29) return null;
        hits++;
        return 1.2;
      },
    });
    expect(hits).toBe(1);
    expect(out.occluded).toBe(true);
    expect(out.armLength).toBeCloseTo(0.86, 10);
    expect(side * out.yawRad).toBeLessThan(-0.05);
  });

  it.each([
    { face: 'maxX', player: [4.4, 0, 0], yawDeg: 60, pitchDeg: 12, axis: 0 },
    { face: 'minX', player: [-4.4, 0, 0], yawDeg: -60, pitchDeg: 12, axis: 0 },
    { face: 'maxZ', player: [0, 0, 5.8], yawDeg: 20, pitchDeg: 12, axis: 2 },
    { face: 'minZ', player: [0, 0, -5.8], yawDeg: 160, pitchDeg: 12, axis: 2 },
    { face: 'minY', player: [0, 0, 0], yawDeg: 20, pitchDeg: -30, axis: 1 },
    { face: 'maxY', player: [0, 6.25, 0], yawDeg: 20, pitchDeg: 30, axis: 1 },
  ] as const)('limits the free arm at $face along the sightline without raycasts', ({ face, player, yawDeg, pitchDeg, axis }) => {
    const solver = new SoulsCameraSolver({
      arenaBounds,
      pivotFollowHalfLifeXZFree: 0,
      pivotFollowHalfLifeYFree: 0,
    }, [0, 2, 0]);
    const yaw = degToRad(yawDeg);
    const pitch = degToRad(pitchDeg);
    solver.setOrbitAngles(yaw, pitch);
    expect(solver.state.armLength).toBe(solver.config.armLengthFree);
    const input = { dt: 1 / 60, playerPos: player };
    const out = solver.step(input);
    const dir = orbitDirection(yaw, pitch);
    const expectedArm = (arenaBounds[face] - out.pivot[axis]) / dir[axis];

    expect(out.yawRad).toBeCloseTo(yaw, 12);
    expect(out.pitchRad).toBeCloseTo(pitch, 12);
    expect(out.armLength).toBeCloseTo(expectedArm, 12);
    expect(out.pos[axis]).toBeCloseTo(arenaBounds[face], 12);
    expect(out.occluded).toBe(true);
    expectInsideArena(out.pos);
    for (let i = 0; i < 3; i++) {
      expect(out.pos[i]).toBeCloseTo(out.pivot[i] + expectedArm * dir[i], 12);
      expect(out.target[i]).toBeCloseTo(out.pivot[i], 12);
    }
    if (expectedArm < solver.config.fadeMinDistM) {
      expect(out.armLength).toBeLessThan(solver.config.minArmLengthM);
      expect(out.playerOpacity).toBe(solver.config.fadeMinOpacity);
    } else if (expectedArm < solver.config.fadeStartDistM) {
      expect(out.playerOpacity).toBeGreaterThan(solver.config.fadeMinOpacity);
      expect(out.playerOpacity).toBeLessThan(1);
    } else {
      expect(out.playerOpacity).toBe(1);
    }

    const restPos = [...out.pos];
    solver.addTrauma(1);
    const shaken = solver.step(input);
    expect(shaken.trauma).toBeGreaterThan(0);
    expect(shaken.pos).not.toEqual(restPos);
    if (face === 'maxX') expect(shaken.pos[0]).toBe(arenaBounds.maxX);
    expectInsideArena(shaken.pos);
    for (let i = 0; i < 12; i++) expectInsideArena(solver.step(input).pos);
  });

  it('limits the locked arm along the original orbit while keeping the target framing', () => {
    const config = { pivotFollowHalfLifeLocked: 0, armTargetHalfLifeSec: 0 };
    const solver = new SoulsCameraSolver({ ...config, arenaBounds });
    const unbounded = new SoulsCameraSolver(config);
    const input = {
      dt: 1 / 60,
      playerPos: [0, 0, 5.8] as const,
      lockTargetPos: [0, 1.6, 3] as const,
      raycastEnv: () => null,
    };
    const out = solver.step(input);
    const reference = unbounded.step(input);
    const dir = orbitDirection(reference.yawRad, reference.pitchRad);
    const expectedArm = (arenaBounds.maxZ - reference.pivot[2]) / dir[2];

    expect(out.yawRad).toBe(reference.yawRad);
    expect(out.pitchRad).toBe(reference.pitchRad);
    expect(out.target).toEqual(reference.target);
    expect(out.armLength).toBeCloseTo(expectedArm, 12);
    expect(out.occluded).toBe(true);
    expect(out.playerOpacity).toBe(solver.config.fadeMinOpacity);
    for (let i = 0; i < 3; i++) {
      expect(out.pos[i]).toBeCloseTo(out.pivot[i] + expectedArm * dir[i], 12);
    }
    expectInsideArena(out.pos);

    solver.addTrauma(1);
    for (let i = 0; i < 12; i++) expectInsideArena(solver.step(input).pos);
  });

  it('rechecks the arena exit after a wall-recovery yaw nudge', () => {
    const playerPos = [-4.95, 0, 0] as const;
    const solver = new SoulsCameraSolver({ arenaBounds, recenterTargetPitchDeg: 0 }, playerPos);
    const out = solver.step({
      dt: 0.5,
      playerPos,
      playerVelXZ: [0, -3.5],
      raycastEnv: (origin) => (origin[0] > playerPos[0] + 0.1 ? 2.5 : null),
    });
    expect(out.yawRad).toBeLessThan(0);
    const dir = orbitDirection(out.yawRad, out.pitchRad);
    expect(out.armLength).toBeCloseTo((arenaBounds.minX - playerPos[0]) / dir[0], 12);
    expect(out.armLength).toBeLessThan(2.5 - solver.config.safetyMarginM);
    expect(out.pos[0]).toBeCloseTo(arenaBounds.minX, 12);
    expectInsideArena(out.pos);
  });

  it('limits snap and direct-orbit poses, with a valid inward target at zero arm', () => {
    const solver = new SoulsCameraSolver({ arenaBounds });
    const snapped = solver.snapBehindPlayer([0, 0, 5.75], Math.PI, 0);
    expect(snapped.armLength).toBeCloseTo(0.25, 12);
    expect(snapped.playerOpacity).toBe(solver.config.fadeMinOpacity);
    expectInsideArena(snapped.pos);

    solver.snapBehindPlayer([4.8, 0, 0], Math.PI, 0);
    solver.setOrbitAngles(Math.PI / 2, 0);
    expect(solver.state.armLength).toBeCloseTo(0.2, 12);
    expectInsideArena(solver.state.pos);

    // A pivot right on the boundary collapses the arm and would leave target equal to position.
    const flush = solver.snapBehindPlayer([0, 0, 6], Math.PI, 0);
    expect(flush.armLength).toBe(0);
    expect(flush.target).toEqual([0, flush.pos[1], 5]);

    // A pivot outside the boundary would make the camera look back toward the wall.
    const overhang = solver.snapBehindPlayer([0, 0, 6.5], Math.PI, 0);
    expect(overhang.armLength).toBe(0);
    expect(overhang.pos[2]).toBe(arenaBounds.maxZ);
    expect(overhang.target).toEqual([0, overhang.pos[1], 5]);
    expectInsideArena(overhang.pos);
  });

  it('keeps arena bounds optional in the host adapter and reuses bounded pose buffers', () => {
    expect(resolveHostAdapterDefaults().arenaCameraBounds).toBeUndefined();
    const adapter = resolveHostAdapterDefaults({ arenaCameraBounds: arenaBounds });
    expect(adapter.arenaCameraBounds).toBe(arenaBounds);
    const playerPos = [0, 0, 5.8] as const;
    const solver = new SoulsCameraSolver({ arenaBounds: adapter.arenaCameraBounds }, playerPos);
    const input = { dt: 1 / 60, playerPos, raycastEnv: () => null };
    const first = solver.step(input);
    const { pos, target, pivot } = first;
    const next = solver.step(input);
    expect(next).toBe(first);
    expect(next.pos).toBe(pos);
    expect(next.target).toBe(target);
    expect(next.pivot).toBe(pivot);
    expect(next.occluded).toBe(true);
  });

  it('prevents 180-degree spin at close range (d <= 0.65m) and applies dynamic pitch lift and adaptive look-at', () => {
    const solver = new SoulsCameraSolver({}, [0, 0, 0], Math.PI);

    // Lock onto a target directly ahead at 5m so yaw stabilizes at 0.
    stepCameraFrames(solver, 60, 1 / 60, () => ({
      playerPos: [0, 0, 0],
      lockTargetPos: [0, 1.5, -5.0],
    }));
    const stabilizedYaw = solver.state.yawRad;
    expect(Math.abs(stabilizedYaw)).toBeLessThan(0.05);

    // Target crosses directly over/behind player at ultra-close horizontal distance d = 0.20m (<= 0.25m):
    // smoothstep(0.25, 0.85, 0.20) === 0 -> ZERO yaw spin!
    solver.step({
      dt: 1 / 60,
      playerPos: [0, 0, 0],
      lockTargetPos: [0.05, 1.5, 0.19],
    });
    expect(Math.abs(wrapAngleRad(solver.state.yawRad - stabilizedYaw))).toBeLessThan(1e-5);

    // At d = 0.45m (< 0.65m), yaw change is strongly damped compared to full tracking at d = 3.0m.
    const solverClose = new SoulsCameraSolver({}, [0, 0, 0], Math.PI);
    const solverFar = new SoulsCameraSolver({}, [0, 0, 0], Math.PI);
    solverClose.step({ dt: 1 / 60, playerPos: [0, 0, 0], lockTargetPos: [0.45, 1.5, 0] });
    solverFar.step({ dt: 1 / 60, playerPos: [0, 0, 0], lockTargetPos: [3.0, 1.5, 0] });
    expect(Math.abs(solverClose.state.yawRad)).toBeLessThan(Math.abs(solverFar.state.yawRad) * 0.4);

    // Dynamic pitch lift: close target (d = 2m) gets +16 deg lift; far target (d = 10m) gets +6 deg lift.
    const closeSolver = new SoulsCameraSolver({}, [0, 0, 0], Math.PI);
    const farSolver = new SoulsCameraSolver({}, [0, 0, 0], Math.PI);
    const closeOut = stepCameraFrames(closeSolver, 120, 1 / 60, () => ({
      playerPos: [0, 0, 0],
      lockTargetPos: [0, 1.58, -2.0],
    }));
    const farOut = stepCameraFrames(farSolver, 120, 1 / 60, () => ({
      playerPos: [0, 0, 0],
      lockTargetPos: [0, 1.58, -10.0],
    }));
    expect(closeOut.pitchRad).toBeCloseTo(degToRad(16), 2);
    expect(farOut.pitchRad).toBeCloseTo(degToRad(6), 2);
    expect(closeOut.pitchRad).toBeGreaterThan(farOut.pitchRad);

    // Adaptive look-at interpolation:
    // At d = 2m: t = clamp(0.38 + 0.06, 0.42, 0.72) = 0.44 => z = lerp(0, -2, 0.44) = -0.88
    expect(closeOut.target[2]).toBeCloseTo(-0.88, 2);
    // At d = 10m: t = clamp(0.38 + 0.30, 0.42, 0.72) = 0.68 => z = lerp(0, -10, 0.68) = -6.80
    expect(farOut.target[2]).toBeCloseTo(-6.8, 2);
  });

  it('applies deterministic damped trauma shake that decays to zero in ~0.18s and reuses output object', () => {
    const solver = new SoulsCameraSolver({}, [0, 0, 0], Math.PI);
    const baseline = solver.step({ dt: 1 / 60, playerPos: [0, 0, 0] });
    const baseX = baseline.pos[0];
    const baseY = baseline.pos[1];

    solver.addTrauma(0.9);
    const shaken = solver.step({ dt: 1 / 60, playerPos: [0, 0, 0] });
    // Same output object instance (zero per-tick allocation).
    expect(shaken).toBe(baseline);
    expect(shaken.trauma).toBeGreaterThan(0.7);
    expect(Math.hypot(shaken.pos[0] - baseX, shaken.pos[1] - baseY)).toBeGreaterThan(0.01);

    // Step past 0.18s -> trauma fully decays to 0 and camera returns cleanly to rest pose.
    stepCameraFrames(solver, 12, 1 / 60, () => ({ playerPos: [0, 0, 0] }));
    expect(solver.state.trauma).toBe(0);
    expect(solver.state.pos[0]).toBeCloseTo(baseX, 5);
    expect(solver.state.pos[1]).toBeCloseTo(baseY, 5);
  });

  it('projects world positions to viewport-normalized screen coordinates accurately', () => {
    const camPos = [0, 2, 5] as const;
    const camTarget = [0, 2, 0] as const;

    const center = projectWorldToScreenNorm([0, 2, -5], camPos, camTarget, 50, 16 / 9);
    expect(center.visible).toBe(true);
    expect(center.x).toBeCloseTo(0.5, 5);
    expect(center.y).toBeCloseTo(0.5, 5);

    // Right (+X) -> x > 0.5; Up (+Y) -> y < 0.5 (DOM top-left origin).
    const topRight = projectWorldToScreenNorm([2, 3, -5], camPos, camTarget, 50, 16 / 9);
    expect(topRight.visible).toBe(true);
    expect(topRight.x).toBeGreaterThan(0.5);
    expect(topRight.y).toBeLessThan(0.5);

    // Behind camera (+Z > camPos.z) -> not visible.
    const behind = projectWorldToScreenNorm([0, 2, 10], camPos, camTarget, 50, 16 / 9);
    expect(behind.visible).toBe(false);

    // Zero-allocation `out` target overload.
    const reused = { x: 0, y: 0, visible: false };
    const returned = projectWorldToScreenNorm([0, 2, -5], camPos, camTarget, 50, 16 / 9, reused);
    expect(returned).toBe(reused);
    expect(reused.visible).toBe(true);
    expect(reused.x).toBeCloseTo(0.5, 5);
  });
});

describe('SoulsLockOnSolver', () => {
  const baseCtx = {
    camPos: [0, 1.8, 3.5] as const,
    camTarget: [0, 1.5, -5.0] as const,
    playerPos: [0, 0, 0] as const,
    fovDeg: 50,
    aspect: 16 / 9,
  };

  function makeCandidate(
    targetId: string,
    socketId: string,
    worldPos: readonly [number, number, number],
    overrides: Partial<LockOnCandidate> = {},
  ): LockOnCandidate {
    return {
      targetId,
      socketId,
      worldPos,
      priorityBias: 0,
      maxAcquireRangeM: 18,
      maxMaintainRangeM: 24,
      enabled: true,
      targetEnabled: true,
      hpRatio: 1.0,
      ...overrides,
    };
  }

  it('acquires center-weighted candidate within 55-deg cone, range, and LOS, respecting priorityBias', () => {
    const solver = new SoulsLockOnSolver();
    const candidates: LockOnCandidate[] = [
      // Close but strongly off-center (~45 deg off axis): high angular penalty
      makeCandidate('offcenter_near', 'torso', [5.5, 1.5, -2.5]),
      // Slightly further but dead-center: low angle score -> should beat off-center
      makeCandidate('centered_mid', 'torso', [0.1, 1.5, -8.5]),
      // Outside 55-deg cone (~80 deg right)
      makeCandidate('out_of_cone', 'torso', [10.0, 1.5, 2.0]),
      // Out of acquire range (22m > 18m)
      makeCandidate('too_far', 'torso', [0, 1.5, -22.0]),
    ];

    const res = solver.toggleLock(candidates, baseCtx);
    expect(res).toEqual({
      action: 'acquired',
      targetId: 'centered_mid',
      socketId: 'torso',
    });

    // Toggle again releases lock.
    expect(solver.toggleLock(candidates, baseCtx)).toEqual({ action: 'released' });
    expect(solver.state.active).toBe(false);
    expect(solver.state.lastBreakReason).toBe('manual');

    // Boss priorityBias (+0.20) wins over a similarly positioned mob.
    const withBoss: LockOnCandidate[] = [
      makeCandidate('mob', 'torso', [0.0, 1.5, -7.0], { priorityBias: 0 }),
      makeCandidate('boss', 'chest', [0.4, 1.8, -8.0], { priorityBias: 0.2 }),
    ];
    expect(solver.acquire(withBoss, baseCtx)).toBe(true);
    expect(solver.state.targetId).toBe('boss');
    expect(solver.state.socketId).toBe('chest');

    // LOS rejection: if centered target is blocked, falls back to visible target.
    solver.release();
    expect(
      solver.acquire(withBoss, {
        ...baseCtx,
        hasLineOfSight: (_cam, sock) => sock[0] < 0.2,
      }),
    ).toBe(true);
    expect(solver.state.targetId).toBe('mob');

    // No valid targets -> toggleLock signals camera recenter.
    solver.release();
    expect(
      solver.toggleLock(withBoss, {
        ...baseCtx,
        hasLineOfSight: () => false,
      }),
    ).toEqual({ action: 'recenter' });
    expect(solver.state.active).toBe(false);
  });

  it('acquires the best MMB target, then cycles in target/socket ID order and wraps', () => {
    const solver = new SoulsLockOnSolver();
    const candidates = [
      makeCandidate('zeta', 'torso', [2, 1.5, -8]),
      makeCandidate('beta', 'torso', [0, 1.5, -6], { priorityBias: 0.2 }),
      makeCandidate('alpha', 'torso', [1, 1.5, -8]),
      makeCandidate('beta', 'head', [0, 1.9, -6]),
    ];

    expect(solver.acquireOrCycle([], baseCtx)).toEqual({ action: 'recenter' });
    expect(solver.state.active).toBe(false);
    expect(solver.acquireOrCycle(candidates, baseCtx)).toEqual({
      action: 'acquired', targetId: 'beta', socketId: 'torso',
    });

    const order = [
      ['zeta', 'torso'],
      ['alpha', 'torso'],
      ['beta', 'head'],
      ['beta', 'torso'],
      ['zeta', 'torso'],
    ];
    for (const [targetId, socketId] of order) {
      expect(solver.acquireOrCycle(candidates, baseCtx)).toEqual({ action: 'cycled', targetId, socketId });
      expect(solver.state.active).toBe(true);
    }
    expect(solver.state.switchPulseSeq).toBe(order.length);

    expect(solver.cycleTarget(candidates, baseCtx, false)).toBe(false);
    expect(solver.state.targetId).toBe('zeta');
    expect(solver.cycleTarget(candidates, baseCtx)).toBe(true);
    expect(solver.state.targetId).toBe('alpha');
  });

  it('keeps the only valid MMB target and releases only after every target is invalid', () => {
    const solver = new SoulsLockOnSolver();
    const ctx: LockOnCameraContext = {
      ...baseCtx,
      hasLineOfSight: (_cam, sock) => sock[0] !== 1,
    };
    const primary = makeCandidate('primary', 'torso', [0, 1.5, -6]);
    const invalidCandidates = [
      makeCandidate('disabled_socket', 'torso', [0, 1.5, -7], { enabled: false }),
      makeCandidate('disabled_target', 'torso', [0, 1.5, -7], { targetEnabled: false }),
      makeCandidate('too_far_to_acquire', 'torso', [0, 1.5, -19]),
      makeCandidate('too_far_to_maintain', 'torso', [0, 1.5, -8], { maxMaintainRangeM: 7 }),
      makeCandidate('behind_camera', 'torso', [0, 1.5, 5]),
      makeCandidate('beyond_horizontal_bound', 'torso', [9, 1.5, -4]),
      makeCandidate('beyond_vertical_bound', 'torso', [0, 9, -4]),
      makeCandidate('occluded', 'torso', [1, 1.5, -7]),
    ];

    expect(solver.acquireOrCycle([primary], ctx)).toEqual({
      action: 'acquired', targetId: 'primary', socketId: 'torso',
    });
    expect(solver.cycleTarget([primary], ctx)).toBe(false);
    const beyondAcquireRange = makeCandidate('primary', 'torso', [0, 1.5, -20]);
    expect(solver.acquireOrCycle([...invalidCandidates, beyondAcquireRange], ctx)).toEqual({
      action: 'kept', targetId: 'primary', socketId: 'torso',
    });
    expect(solver.state).toMatchObject({ active: true, switchPulseSeq: 0, lastBreakReason: 'none' });

    const deadPrimary = { ...primary, targetEnabled: false };
    const replacement = makeCandidate('replacement', 'torso', [2, 1.5, -7]);
    expect(solver.acquireOrCycle([...invalidCandidates, deadPrimary, replacement], ctx)).toEqual({
      action: 'cycled', targetId: 'replacement', socketId: 'torso',
    });
    expect(solver.acquireOrCycle([...invalidCandidates, deadPrimary], ctx)).toEqual({ action: 'released' });
    expect(solver.state).toMatchObject({ active: false, lastBreakReason: 'target_disabled' });
  });

  it('switches locked target on wheel input (including wrap) while ignoring raw mouse flick by default', () => {
    const solver = new SoulsLockOnSolver();
    expect(solver.config.enableWheelSwitch).toBe(true);
    expect(solver.config.enableMouseFlickSwitch).toBe(false);

    const primary = makeCandidate('primary', 'torso', [0, 1.5, -6]);
    const secondary = makeCandidate('secondary', 'torso', [-2.5, 1.5, -7]);
    const targets = [primary, secondary];
    expect(solver.acquire(targets, baseCtx)).toBe(true);
    expect(solver.state).toMatchObject({ active: true, targetId: 'primary', socketId: 'torso', switchPulseSeq: 0 });

    // Horizontal mouse flicks MUST NOT switch target by default.
    for (const mouseDeltaX of [80, -80, 120, -120]) {
      expect(solver.step(targets, { ...baseCtx, dt: 1 / 60, mouseDeltaX })).toMatchObject({
        active: true, targetId: 'primary', socketId: 'torso', switchPulseSeq: 0,
      });
    }

    // Wheel up/left (-120) switches left to secondary.
    expect(solver.step(targets, { ...baseCtx, dt: 1 / 60, wheelDelta: -120 })).toMatchObject({
      active: true, targetId: 'secondary', socketId: 'torso', switchPulseSeq: 1,
    });

    // Wait past 220ms cooldown -> wheel down/right (+120) switches back to primary.
    solver.step(targets, { ...baseCtx, dt: 0.25 });
    expect(solver.step(targets, { ...baseCtx, dt: 1 / 60, wheelDelta: 120 })).toMatchObject({
      active: true, targetId: 'primary', socketId: 'torso', switchPulseSeq: 2,
    });

    // Wait past 220ms cooldown -> wheel right (+120) from rightmost primary wraps horizontally to secondary.
    solver.step(targets, { ...baseCtx, dt: 0.25 });
    expect(solver.step(targets, { ...baseCtx, dt: 1 / 60, wheelDelta: 120 })).toMatchObject({
      active: true, targetId: 'secondary', socketId: 'torso', switchPulseSeq: 3,
    });
  });

  it('supports opt-in mouse switches with NDC scoring and 220ms refractory cooldown', () => {
    const solver = new SoulsLockOnSolver({ enableMouseFlickSwitch: true, enableWheelSwitch: true });
    const candidates: LockOnCandidate[] = [
      makeCandidate('left_enemy', 'torso', [-4.5, 1.5, -8.0]),
      makeCandidate('boss', 'left_wing', [-1.8, 2.0, -8.0], { priorityBias: 0.1 }),
      makeCandidate('boss', 'chest', [0.0, 1.8, -8.0], { priorityBias: 0.2 }),
      makeCandidate('boss', 'right_wing', [1.8, 2.0, -8.0], { priorityBias: 0.1 }),
      makeCandidate('right_enemy', 'torso', [4.5, 1.5, -8.0]),
    ];

    expect(solver.acquire(candidates, baseCtx)).toBe(true);
    expect(solver.state.targetId).toBe('boss');
    expect(solver.state.socketId).toBe('chest');
    expect(solver.state.switchPulseSeq).toBe(0);

    // Switch right (+1) via wheel -> boss:right_wing (nearest right socket in NDC).
    solver.step(candidates, { ...baseCtx, dt: 1 / 60, wheelDelta: 1 });
    expect(solver.state.targetId).toBe('boss');
    expect(solver.state.socketId).toBe('right_wing');
    expect(solver.state.switchPulseSeq).toBe(1);
    expect(solver.state.switchCooldownSec).toBeCloseTo(0.22, 4);

    // Attempt immediate second switch within 220ms cooldown (e.g. after 0.10s) -> BLOCKED.
    solver.step(candidates, { ...baseCtx, dt: 0.1, wheelDelta: 1 });
    expect(solver.state.targetId).toBe('boss');
    expect(solver.state.socketId).toBe('right_wing');
    expect(solver.state.switchPulseSeq).toBe(1);

    // Advance past 220ms total (another 0.13s) and flick mouse right (> 48px within 60ms) -> switches to right_enemy!
    solver.step(candidates, { ...baseCtx, dt: 0.13, mouseDeltaX: 0 });
    expect(solver.state.switchCooldownSec).toBe(0);

    // 3 frames x 20px = 60px within 50ms (< 60ms window) triggers right switch.
    solver.step(candidates, { ...baseCtx, dt: 1 / 60, mouseDeltaX: 20 });
    solver.step(candidates, { ...baseCtx, dt: 1 / 60, mouseDeltaX: 20 });
    solver.step(candidates, { ...baseCtx, dt: 1 / 60, mouseDeltaX: 20 });
    expect(solver.state.targetId).toBe('right_enemy');
    expect(solver.state.socketId).toBe('torso');
    expect(solver.state.switchPulseSeq).toBe(2);

    // Wait out cooldown and verify slow mouse drift (20px every 45ms -> never > 48px in 60ms) does NOT switch.
    solver.step(candidates, { ...baseCtx, dt: 0.25, mouseDeltaX: 0 });
    solver.step(candidates, { ...baseCtx, dt: 0.045, mouseDeltaX: -20 });
    solver.step(candidates, { ...baseCtx, dt: 0.045, mouseDeltaX: -20 });
    solver.step(candidates, { ...baseCtx, dt: 0.045, mouseDeltaX: -20 });
    expect(solver.state.targetId).toBe('right_enemy');

    // Rapid left flick (-55px in one step) switches left back to boss:right_wing.
    solver.step(candidates, { ...baseCtx, dt: 1 / 60, mouseDeltaX: -55 });
    expect(solver.state.targetId).toBe('boss');
    expect(solver.state.socketId).toBe('right_wing');
    expect(solver.state.switchPulseSeq).toBe(3);
  });

  it('maintains lock at 1.19s LOS occlusion, resets on clear LOS, and breaks lock at 1.21s occluded', () => {
    const solver = new SoulsLockOnSolver();
    const candidates = [makeCandidate('knight', 'torso', [0, 1.5, -8.0])];
    expect(solver.acquire(candidates, baseCtx)).toBe(true);

    // Occlude continuously for 1.19s -> MUST stay locked!
    const occluded = { ...baseCtx, hasLineOfSight: () => false };
    solver.step(candidates, { ...occluded, dt: 0.6 });
    solver.step(candidates, { ...occluded, dt: 0.59 });
    expect(solver.state.active).toBe(true);
    expect(solver.state.losBlockedSec).toBeCloseTo(1.19, 5);

    // One clear-LOS frame resets losBlockedSec to 0 immediately.
    solver.step(candidates, { ...baseCtx, dt: 1 / 60, hasLineOfSight: () => true });
    expect(solver.state.active).toBe(true);
    expect(solver.state.losBlockedSec).toBe(0);

    // Occlude continuously for 1.19s then +0.02s (= 1.21s >= 1.20s) -> MUST break lock!
    solver.step(candidates, { ...occluded, dt: 1.19 });
    expect(solver.state.active).toBe(true);
    solver.step(candidates, { ...occluded, dt: 0.02 });
    expect(solver.state.active).toBe(false);
    expect(solver.state.lastBreakReason).toBe('los_blocked');
  });

  it('breaks on maxMaintainRangeM, falls back to sibling socket, and auto-switches within 10m on target death', () => {
    // 1. Out of maintain range breaks immediately.
    const rangeSolver = new SoulsLockOnSolver();
    const nearTarget = [makeCandidate('foe', 'torso', [0, 1.5, -10.0])];
    expect(rangeSolver.acquire(nearTarget, baseCtx)).toBe(true);
    const farTarget = [makeCandidate('foe', 'torso', [0, 1.5, -24.5])];
    rangeSolver.step(farTarget, { ...baseCtx, dt: 1 / 60 });
    expect(rangeSolver.state.active).toBe(false);
    expect(rangeSolver.state.lastBreakReason).toBe('out_of_range');

    // 2. Sibling socket fallback when one socket on a living boss is disabled.
    const socketSolver = new SoulsLockOnSolver();
    const bossSockets = [
      makeCandidate('boss', 'head', [0, 3.0, -8.0], { priorityBias: 0.2 }),
      makeCandidate('boss', 'chest', [0, 1.6, -8.0], { priorityBias: 0 }),
    ];
    expect(socketSolver.acquire(bossSockets, baseCtx)).toBe(true);
    expect(socketSolver.state.socketId).toBe('head');

    const headDisabled = [
      makeCandidate('boss', 'head', [0, 3.0, -8.0], { enabled: false, targetEnabled: true }),
      makeCandidate('boss', 'chest', [0, 1.6, -8.0], { enabled: true, targetEnabled: true }),
    ];
    socketSolver.step(headDisabled, { ...baseCtx, dt: 1 / 60 });
    expect(socketSolver.state.active).toBe(true);
    expect(socketSolver.state.targetId).toBe('boss');
    expect(socketSolver.state.socketId).toBe('chest');

    // 3. Auto-switch on death to nearest valid target within 10m.
    const autoSolver = new SoulsLockOnSolver({ autoSwitchOnDeath: true });
    const squad = [
      makeCandidate('enemy_a', 'torso', [0, 1.5, -6.0]),
      makeCandidate('enemy_b', 'torso', [3.0, 1.5, -8.0]), // dist ~8.54m <= 10m
      makeCandidate('enemy_c', 'torso', [-5.0, 1.5, -11.0]), // dist ~12.08m > 10m
    ];
    expect(autoSolver.acquire(squad, baseCtx)).toBe(true);
    expect(autoSolver.state.targetId).toBe('enemy_a');

    const squadAfterDeath = [
      makeCandidate('enemy_a', 'torso', [0, 1.5, -6.0], { targetEnabled: false, enabled: false }),
      squad[1],
      squad[2],
    ];
    autoSolver.step(squadAfterDeath, { ...baseCtx, dt: 1 / 60 });
    expect(autoSolver.state.active).toBe(true);
    expect(autoSolver.state.targetId).toBe('enemy_b');

    // When enemy_b also dies, enemy_c is > 10m away -> releases lock.
    const squadOnlyFarLeft = [squad[2]];
    autoSolver.step(squadOnlyFarLeft, { ...baseCtx, dt: 1 / 60 });
    expect(autoSolver.state.active).toBe(false);
    expect(autoSolver.state.lastBreakReason).toBe('target_disabled');

    // 4. With autoSwitchOnDeath disabled, target death always releases immediately.
    const manualSolver = new SoulsLockOnSolver({ autoSwitchOnDeath: false });
    expect(manualSolver.acquire(squad, baseCtx)).toBe(true);
    manualSolver.step(squadAfterDeath, { ...baseCtx, dt: 1 / 60 });
    expect(manualSolver.state.active).toBe(false);
    expect(manualSolver.state.lastBreakReason).toBe('target_disabled');
  });

  it('falls back to vertically stacked same-target sockets (torso <-> head) when horizontal NDC delta is zero', () => {
    const solver = new SoulsLockOnSolver();
    // Single practice dummy with torso (y=1.35) and head (y=1.75) sharing identical XZ (du === 0).
    const dummySockets: LockOnCandidate[] = [
      makeCandidate('dummy', 'torso', [0, 1.35, -6.0], { priorityBias: 0.05 }),
      makeCandidate('dummy', 'head', [0, 1.75, -6.0], { priorityBias: 0 }),
    ];

    expect(solver.acquire(dummySockets, baseCtx)).toBe(true);
    expect(solver.state.targetId).toBe('dummy');
    expect(solver.state.socketId).toBe('torso');

    // Scroll up (+1): no horizontal candidate exists, so vertical sibling fallback selects `head`.
    expect(solver.switchTarget(1, dummySockets, baseCtx)).toBe(true);
    expect(solver.state.socketId).toBe('head');
    expect(solver.state.switchPulseSeq).toBe(1);

    // Wait out 220ms cooldown and scroll down (-1) -> selects `torso`.
    solver.step(dummySockets, { ...baseCtx, dt: 0.25 });
    expect(solver.switchTarget(-1, dummySockets, baseCtx)).toBe(true);
    expect(solver.state.socketId).toBe('torso');
    expect(solver.state.switchPulseSeq).toBe(2);

    // Wait out 220ms cooldown and scroll down (-1) again from bottom socket -> wraps to `head`.
    solver.step(dummySockets, { ...baseCtx, dt: 0.25 });
    expect(solver.switchTarget(-1, dummySockets, baseCtx)).toBe(true);
    expect(solver.state.socketId).toBe('head');
    expect(solver.state.switchPulseSeq).toBe(3);

    // LOS gate still applies on vertical fallback: if `torso` is blocked, switch returns false.
    solver.step(dummySockets, { ...baseCtx, dt: 0.25 });
    expect(
      solver.switchTarget(1, dummySockets, {
        ...baseCtx,
        hasLineOfSight: (_cam, sock) => sock[1] > 1.5,
      }),
    ).toBe(false);
    expect(solver.state.socketId).toBe('head');
  });
});
