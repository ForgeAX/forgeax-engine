import { defineSystem, Time, Update, type EntityHandle, type World } from '@forgeax/engine/ecs';
import { quat } from '@forgeax/engine/math';
import { PropagateTransforms, Transform } from '@forgeax/engine/scene';

const RAD_TO_DEG = 180 / Math.PI;
const OUTER_YAW_SPEED = 0.72; // rad/s
const OUTER_PRECESSION_SPEED = 0.34;
const OUTER_PRECESSION_AMP = 0.24;
const INNER_PITCH_SPEED = -1.28; // rad/s counter-rotation
const INNER_ROLL_SPEED = 0.86;
const CORE_SPIN_SPEED = 1.65;

export interface GyroAnimationHandle {
  readonly isPaused: () => boolean;
  readonly setPaused: (paused: boolean) => void;
  readonly togglePaused: () => boolean;
  readonly getOuterAngleDeg: () => number;
  readonly getInnerAngleDeg: () => number;
  readonly dispose: () => void;
}

/**
 * Smooth continuous dual-axis gimbal animation for the Zone B mechanical gyro sculpture:
 * - Outer brass ring rotates steadily around Y with a gentle tilt precession
 * - Inner titanium ring counter-rotates smoothly on pitch & roll axes
 * - Core hub spins gently inside the gimbal pivot
 */
export function installGyroAnimation(
  world: World,
  outerRing: EntityHandle | undefined,
  innerRing: EntityHandle | undefined,
  coreHub: EntityHandle | undefined,
): GyroAnimationHandle {
  let paused = false;
  let elapsed = 0;

  const outerQuat = quat.create();
  const innerQuat = quat.create();
  const coreQuat = quat.create();

  const applyPose = () => {
    const outerYaw = elapsed * OUTER_YAW_SPEED;
    const outerTilt = Math.sin(elapsed * OUTER_PRECESSION_SPEED) * OUTER_PRECESSION_AMP;
    quat.fromEuler(outerQuat, outerTilt, outerYaw, 0.16, 'YXZ');

    const innerPitch = elapsed * INNER_PITCH_SPEED;
    const innerRoll = elapsed * INNER_ROLL_SPEED;
    quat.fromEuler(innerQuat, innerPitch, 0.42 + elapsed * 0.28, innerRoll, 'YXZ');

    quat.fromEuler(coreQuat, elapsed * 0.55, elapsed * CORE_SPIN_SPEED, 0, 'YXZ');

    if (outerRing !== undefined) {
      world
        .set(outerRing, Transform, {
          quat: [outerQuat[0] ?? 0, outerQuat[1] ?? 0, outerQuat[2] ?? 0, outerQuat[3] ?? 1],
        })
        .unwrap();
    }
    if (innerRing !== undefined) {
      world
        .set(innerRing, Transform, {
          quat: [innerQuat[0] ?? 0, innerQuat[1] ?? 0, innerQuat[2] ?? 0, innerQuat[3] ?? 1],
        })
        .unwrap();
    }
    if (coreHub !== undefined) {
      world
        .set(coreHub, Transform, {
          quat: [coreQuat[0] ?? 0, coreQuat[1] ?? 0, coreQuat[2] ?? 0, coreQuat[3] ?? 1],
        })
        .unwrap();
    }
  };

  applyPose();

  const systemToken = defineSystem({
    name: 'courtyard-gyro-animation',
    before: [PropagateTransforms],
    queries: [],
    fn: () => {
      if (paused) return;
      const dt = Math.min(0.1, Math.max(0, world.getResource(Time).delta));
      elapsed += dt;
      applyPose();
    },
  });

  world.addSystem(Update, systemToken).unwrap();

  return {
    isPaused: () => paused,
    setPaused: (value: boolean) => {
      paused = value;
    },
    togglePaused: () => {
      paused = !paused;
      return paused;
    },
    getOuterAngleDeg: () => Math.round(((elapsed * OUTER_YAW_SPEED * RAD_TO_DEG) % 360) * 10) / 10,
    getInnerAngleDeg: () =>
      Math.round(((((elapsed * INNER_PITCH_SPEED * RAD_TO_DEG) % 360) + 360) % 360) * 10) / 10,
    dispose: () => {
      world.removeSystem(Update, systemToken).unwrap();
    },
  };
}
