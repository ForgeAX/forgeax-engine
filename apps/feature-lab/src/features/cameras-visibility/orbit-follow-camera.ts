import {
  cameraRelativeMove,
  createOrbitFollow,
  facingYaw,
  integratePointerLook,
  orbitClearDistance,
  orbitPosition,
  stepOrbitFollow,
} from '@forgeax/engine/scene';
import { defineFeature } from '../../lab/feature';

const LOOK = { sensitivity: 0.002, minPitch: -0.2, maxPitch: 1.1 };
const TUNING = { distance: 6, eyeRate: 10, lookRate: 14 };
const CLEARANCE = { distance: 6, rayStart: 0.5, wallMargin: 0.25, minDistance: 1 };

/** Follow a target that moves along +X for one second, at a given frame rate. */
function followFor(hz: number): readonly number[] {
  const follow = createOrbitFollow();
  const target: [number, number, number] = [0, 1, 0];
  stepOrbitFollow(follow, target, 0, 0.3, TUNING.distance, 1 / hz, TUNING);
  for (let frame = 0; frame < hz; frame++) {
    target[0] += 4 / hz;
    stepOrbitFollow(follow, target, 0, 0.3, TUNING.distance, 1 / hz, TUNING);
  }
  return [...follow.eye, ...follow.look];
}

export default defineFeature({
  title: 'Orbit follow camera rig',
  catalog: 'Orbit follow camera rig',
  kind: 'headless',
  summary:
    'Scene owns the math of a pointer-look third-person camera as pure functions: orbit angles from pointer movement, camera-relative movement, an eye and a look point eased toward their goals, and a pull-in distance from a ray the game supplies. They hold no World state; the game writes the result with setTransformLookAt.',
  expect:
    'All checks pass: yaw 0 puts the eye behind the target on +Z, pitch stays inside its limits, forward input follows the camera yaw, the follow reaches the same pose at 30, 60 and 144 Hz, a blocked view moves the eye in front of the obstacle in one step, and a snap places both points at once.',
  run(checks) {
    const eye = orbitPosition([1, 2, 3], 0, 0, 5);
    checks.near('yaw 0 orbit sits behind the target on +Z', eye[2], 8, 1e-9);
    checks.near('zero pitch keeps the target height', eye[1], 2, 1e-9);

    const angles = integratePointerLook(0, 0, 100, 10_000, LOOK);
    checks.near('pointer X turns the yaw by sensitivity', angles.yaw, 0.2, 1e-9);
    checks.near('pitch stops at its upper limit', angles.pitch, LOOK.maxPitch, 1e-9);

    const forward = cameraRelativeMove(Math.PI / 2, 0, 1);
    checks.near('forward at yaw 90 degrees is world +X', forward.x, 1, 1e-9);
    checks.near('forward at yaw 90 degrees has no Z part', forward.z, 0, 1e-9);
    checks.near(
      'diagonal input is clamped to unit length',
      cameraRelativeMove(0, 1, 1).length,
      1,
      1e-9,
    );
    checks.near('facing yaw turns authored -Z onto +X', facingYaw(1, 0), -Math.PI / 2, 1e-9);

    const at60 = followFor(60);
    const worst = (other: readonly number[]) =>
      Math.max(...other.map((value, index) => Math.abs(value - (at60[index] ?? 0))));
    checks.ok('follow pose at 30 Hz matches 60 Hz within 5 cm', worst(followFor(30)) < 0.05);
    checks.ok('follow pose at 144 Hz matches 60 Hz within 5 cm', worst(followFor(144)) < 0.05);

    let asked = 0;
    const wallAt2 = (_origin: unknown, _direction: unknown, maxDistance: number) => {
      asked = maxDistance;
      return 2;
    };
    const clear = orbitClearDistance(wallAt2, [0, 1, 0], 0, 0.3, CLEARANCE);
    checks.near('the ray covers the orbit beyond its start', asked, 5.5, 1e-9);
    checks.near('a wall 2 m along the ray pulls the orbit in', clear, 2.25, 1e-9);
    checks.near(
      'an open view keeps the tuned distance',
      orbitClearDistance(() => undefined, [0, 1, 0], 0, 0.3, CLEARANCE),
      6,
      1e-9,
    );

    const follow = createOrbitFollow();
    stepOrbitFollow(follow, [0, 1, 0], 0, 0.3, TUNING.distance, 1 / 60, TUNING);
    stepOrbitFollow(follow, [0, 1, 0], 0, 0.3, clear, 1 / 60, TUNING);
    const blocked = orbitPosition([0, 1, 0], 0, 0.3, clear);
    checks.near('a blocked view moves the eye in one step', follow.eye[2], blocked[2], 1e-9);
    follow.snap = true;
    stepOrbitFollow(follow, [50, 1, 0], 0, 0.3, TUNING.distance, 1 / 60, TUNING);
    checks.near('snap places the look point on the target at once', follow.look[0], 50, 1e-9);
    checks.near('snap places the eye on the orbit at once', follow.eye[0], 50, 1e-9);
  },
});
