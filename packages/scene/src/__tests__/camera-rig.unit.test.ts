import { describe, expect, it, vi } from 'vitest';
import {
  cameraRelativeMove,
  createOrbitFollow,
  facingYaw,
  followAmount,
  integratePointerLook,
  orbitClearDistance,
  orbitPosition,
  stepOrbitFollow,
} from '../camera-rig';

const DEGREES = Math.PI / 180;
// Written as the template writes it: 12 * (Math.PI / 180) differs in the last bit.
const TEMPLATE_PITCH = (12 * Math.PI) / 180;
const LOOK = {
  sensitivity: 0.0022,
  minPitch: (-10 * Math.PI) / 180,
  maxPitch: (65 * Math.PI) / 180,
};
const TUNING = { distance: 6.5, eyeRate: 10, lookRate: 14 };
const CLEARANCE = { distance: 6.5, rayStart: 0.6, wallMargin: 0.3, minDistance: 1.2 };

describe('third-person conventions', () => {
  it('looks toward -Z at yaw 0, with camera-right on +X', () => {
    expect(cameraRelativeMove(0, 0, 1)).toEqual({ x: 0, z: -1, length: 1 });
    expect(cameraRelativeMove(0, 1, 0)).toEqual({ x: 1, z: 0, length: 1 });
    // The camera sits behind the target, on +Z, and a positive pitch raises it.
    expect(orbitPosition([0, 0, 0], 0, 0, 5)).toEqual([0, 0, 5]);
    expect(orbitPosition([0, 0, 0], 0, 30 * DEGREES, 2)[1]).toBeCloseTo(1, 12);
    // Authored forward is -Z, so moving toward -Z needs no turn.
    expect(facingYaw(0, -1)).toBeCloseTo(0, 15);
    expect(facingYaw(-1, 0)).toBeCloseTo(Math.PI / 2, 12);
  });

  // The values the game-3d template's own helper produced before it moved here.
  it('keeps the game-3d template numbers', () => {
    expect(cameraRelativeMove(0.7, 1, 1)).toEqual({
      x: 0.9963557923724989,
      z: -0.0852944019603275,
      length: 1,
    });
    expect(cameraRelativeMove(-2.1, 0.3, -0.4)).toEqual({
      x: 0.19382991527959226,
      z: -0.4609012518346051,
      length: 0.5,
    });
    expect(cameraRelativeMove(0, 0, 0)).toEqual({ x: 0, z: 0, length: 0 });
    expect(facingYaw(0.6, 0.8)).toBe(-2.498091544796509);
    expect(integratePointerLook(0.5, 0.2, 120, -40, LOOK)).toEqual({ yaw: 0.764, pitch: 0.112 });
    expect(integratePointerLook(0, 1.1, 10, 400, LOOK)).toEqual({
      yaw: 0.022000000000000002,
      pitch: 1.1344640137963142,
    });
    expect(integratePointerLook(0, 0, -3, -900, LOOK)).toEqual({
      yaw: -0.0066,
      pitch: -0.17453292519943295,
    });
    expect(orbitPosition([1, 2, 3], 0.7, TEMPLATE_PITCH, 6.5)).toEqual([
      -3.0959099032918864, 3.3514259903154358, 7.8628355778100705,
    ]);
    expect(orbitPosition([0, 0.7, 7.4], 0, TEMPLATE_PITCH, 6.5)).toEqual([
      0, 2.0514259903154355, 13.757959404769737,
    ]);
  });

  it('writes into the caller storage when given one', () => {
    const move = { x: 9, z: 9, length: 9 };
    expect(cameraRelativeMove(0, 0, 1, move)).toBe(move);
    const angles = { yaw: 9, pitch: 9 };
    expect(integratePointerLook(0, 0, 1, 1, LOOK, angles)).toBe(angles);
    const point = new Float32Array(3);
    expect(orbitPosition([0, 0, 0], 0, 0, 5, point)).toBe(point);
    expect([...point]).toEqual([0, 0, 5]);
  });
});

describe('orbit follow', () => {
  const run = (hertz: number, seconds: number) => {
    const follow = createOrbitFollow();
    stepOrbitFollow(follow, [0, 0, 0], 0, 0, TUNING.distance, 1 / hertz, TUNING);
    for (let frame = 0; frame < hertz * seconds; frame++)
      stepOrbitFollow(follow, [4, 1, -3], 0.9, 0.3, TUNING.distance, 1 / hertz, TUNING);
    return follow;
  };

  it('places both points at once on the first step and after a snap', () => {
    const follow = createOrbitFollow();
    stepOrbitFollow(follow, [1, 2, 3], 0.7, 12 * DEGREES, 6.5, 1 / 60, TUNING);
    expect(follow.look).toEqual([1, 2, 3]);
    expect(follow.eye).toEqual(orbitPosition([1, 2, 3], 0.7, 12 * DEGREES, 6.5));
    expect(follow.snap).toBe(false);
    stepOrbitFollow(follow, [50, 0, 0], 0, 0, 6.5, 1 / 60, TUNING);
    expect(follow.look[0]).toBeLessThan(50);
    follow.snap = true;
    stepOrbitFollow(follow, [50, 0, 0], 0, 0, 6.5, 1 / 60, TUNING);
    expect(follow.look).toEqual([50, 0, 0]);
    expect(follow.eye).toEqual([50, 0, 6.5]);
  });

  it('reaches the same pose after the same time at 30, 60 and 144 Hz', () => {
    const [slow, normal, fast] = [run(30, 0.5), run(60, 0.5), run(144, 0.5)];
    for (const axis of [0, 1, 2]) {
      expect(slow.eye[axis]).toBeCloseTo(normal.eye[axis] ?? 0, 9);
      expect(fast.eye[axis]).toBeCloseTo(normal.eye[axis] ?? 0, 9);
      expect(slow.look[axis]).toBeCloseTo(normal.look[axis] ?? 0, 9);
      expect(fast.look[axis]).toBeCloseTo(normal.look[axis] ?? 0, 9);
    }
    // Half a second at rate 10 leaves e^-5 of the distance.
    const goal = orbitPosition([4, 1, -3], 0.9, 0.3, TUNING.distance);
    const start = orbitPosition([0, 0, 0], 0, 0, TUNING.distance);
    expect(normal.eye[0]).toBeCloseTo(
      (goal[0] ?? 0) + ((start[0] ?? 0) - (goal[0] ?? 0)) * Math.exp(-5),
      9,
    );
    expect(followAmount(10, 0.1)).toBeCloseTo(1 - Math.exp(-1), 15);
  });

  it('moves the eye in front of an obstacle at once and eases back out', () => {
    const follow = createOrbitFollow();
    stepOrbitFollow(follow, [0, 0, 0], 0, 0, 6.5, 1 / 60, TUNING);
    stepOrbitFollow(follow, [0, 0, 0], 0, 0, 2, 1 / 60, TUNING);
    expect(follow.eye).toEqual([0, 0, 2]);
    stepOrbitFollow(follow, [0, 0, 0], 0, 0, 6.5, 1 / 60, TUNING);
    expect(follow.eye[2]).toBeCloseTo(2 + 4.5 * followAmount(10, 1 / 60), 12);
  });
});

describe('orbit clearance', () => {
  it('casts from past the followed body along the orbit and keeps the margin', () => {
    const cast = vi.fn<(origin: Float32Array, direction: Float32Array, max: number) => number>();
    cast.mockReturnValue(3);
    expect(orbitClearDistance(cast, [10, 1, 0], 0, 0, CLEARANCE)).toBeCloseTo(0.6 + 3 - 0.3, 12);
    const [origin, direction, max] = cast.mock.calls[0] ?? [];
    expect([...(origin ?? [])]).toEqual([10, 1, Math.fround(0.6)]);
    expect([...(direction ?? [])]).toEqual([0, 0, 1]);
    expect(max).toBeCloseTo(5.9, 12);
  });

  it('returns the full distance without a hit and never less than the minimum', () => {
    expect(orbitClearDistance(() => undefined, [0, 0, 0], 1, 0.4, CLEARANCE)).toBe(6.5);
    expect(orbitClearDistance(() => 0.1, [0, 0, 0], 1, 0.4, CLEARANCE)).toBe(1.2);
  });

  it('casts a unit direction far from the origin', () => {
    let length = 0;
    orbitClearDistance(
      (_origin, direction) => {
        length = Math.hypot(...direction);
        return undefined;
      },
      [4000, 300, -9000],
      2.3,
      0.5,
      CLEARANCE,
    );
    expect(length).toBeCloseTo(1, 6);
  });
});
