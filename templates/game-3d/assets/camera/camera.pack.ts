import { PhysicsWorldResource } from '@forgeax/engine/physics';
import { Game3dPlayerInputOrder } from '../shared/system-order.ts';
import { PropagateTransforms } from '@forgeax/engine/scene';
import { defineSystem } from '@forgeax/engine/ecs';
import { definePack, definePackageId } from '@forgeax/engine/pack/source';
import { ok } from '@forgeax/engine/types';
import { FixedUpdate, Time, Update } from '@forgeax/engine/ecs';
import { vec3 } from '@forgeax/engine/math';

import type { Plugin } from '@forgeax/engine/plugin';
import { readPresentationWorldMatrix, setTransformLookAt } from '@forgeax/engine/scene';
import type { Game3dPlayerService } from '../shared/player-protocol.ts';
import {
  CAMERA_DISTANCE,
  CAMERA_TARGET_HEIGHT,
  integratePointerLook,
  orbitPosition,
} from '../shared/third-person.ts';
import { resolveGameEntity } from '../shared/scene-refs.ts';

/** Exponential follow rates (1/s) for the eye and the look point. */
const EYE_RATE = 10;
const LOOK_RATE = 14;
/** The occlusion ray starts this far out, past the player's own capsule. */
const RAY_START = 0.6;
/** Gap kept between the camera and a collider that would block the view. */
const WALL_MARGIN = 0.3;
const MIN_DISTANCE = 1.2;

function lerpPoint(
  current: [number, number, number],
  goal: readonly [number, number, number],
  alpha: number,
): void {
  current[0] += (goal[0] - current[0]) * alpha;
  current[1] += (goal[1] - current[1]) * alpha;
  current[2] += (goal[2] - current[2]) * alpha;
}

/**
 * Third-person follow camera: `eye` (camera position) and `look` (aim point)
 * ease toward their goals every frame, then write through `setTransformLookAt`.
 * A teleport snaps both immediately.
 */
export const camera: Plugin = {
  name: 'game-3d/camera',
  inject: ['world', 'gameHost', 'game3dPlayer', 'gameScene'],
  apply(ctx) {
    const world = ctx.world;
    const host = ctx.gameHost;
    if (host === undefined) throw new Error('game-3d/camera requires the App-owned GameHost');
    const playerService = ctx.game3dPlayer as Game3dPlayerService | undefined;
    if (playerService === undefined)
      throw new Error('game-3d/camera requires the game-3d/player service');
    const player = playerService.entity;
    const camera = resolveGameEntity(world, ctx.gameScene, 'camera');
    const eye: [number, number, number] = [0, 0, 0];
    const look: [number, number, number] = [0, 0, 0];
    const target: [number, number, number] = [0, 0, 0];
    const rayOrigin = vec3.create(0, 0, 0);
    const rayDir = vec3.create(0, 0, 0);
    let snap = true;
    let currentDistance = CAMERA_DISTANCE;

    ctx.effect(function* () {
      // Mouse look: lock the pointer on click. A cursor-aimed game passes false instead.
      host.setPointerLockAllowed?.(true);
      yield () => host.setPointerLockAllowed?.(false);
      yield playerService.onTeleport(() => {
        snap = true;
      });
      const systemToken1 = defineSystem({
        name: 'game-3d-camera',
        after: [FixedUpdate, Game3dPlayerInputOrder],
        before: [PropagateTransforms],
        queries: [],
        fn: () => {
          const input = playerService.readInput();
          const dt = world.getResource(Time).delta;
          const previous = playerService.readLook();
          const { yaw, pitch } = integratePointerLook(previous.yaw, previous.pitch, input.lookX, input.lookY);
          playerService.setLook({ yaw, pitch });
          const playerMatrix = readPresentationWorldMatrix(world, player);
          if (playerMatrix === undefined) throw new Error('game-3d/camera requires the player presentation pose');
          target[0] = playerMatrix[12] ?? 0;
          target[1] = (playerMatrix[13] ?? 0) + CAMERA_TARGET_HEIGHT;
          target[2] = playerMatrix[14] ?? 0;

          let clearDistance = CAMERA_DISTANCE;
          if (world.hasResource(PhysicsWorldResource)) {
            const cosPitch = Math.cos(pitch);
            const dx = -Math.sin(yaw) * cosPitch;
            const dy = Math.sin(pitch);
            const dz = Math.cos(yaw) * cosPitch;
            vec3.set(rayOrigin, target[0] + dx * RAY_START, target[1] + dy * RAY_START, target[2] + dz * RAY_START);
            vec3.set(rayDir, dx, dy, dz);
            const hit = world
              .getResource(PhysicsWorldResource)
              .raycast(rayOrigin, rayDir, CAMERA_DISTANCE - RAY_START);
            if (hit != null) {
              clearDistance = Math.max(MIN_DISTANCE, RAY_START + hit.timeOfImpact - WALL_MARGIN);
            }
          }

          if (snap) {
            currentDistance = clearDistance;
            const goalEye = orbitPosition(target, yaw, pitch, currentDistance);
            eye[0] = goalEye[0]; eye[1] = goalEye[1]; eye[2] = goalEye[2];
            look[0] = target[0]; look[1] = target[1]; look[2] = target[2];
            snap = false;
          } else {
            const eyeAlpha = 1 - Math.exp(-EYE_RATE * dt);
            const lookAlpha = 1 - Math.exp(-LOOK_RATE * dt);
            // Pull in immediately on wall hit; ease back out when the view clears.
            currentDistance =
              clearDistance < currentDistance
                ? clearDistance
                : currentDistance + (clearDistance - currentDistance) * eyeAlpha;
            const goalEye = orbitPosition(target, yaw, pitch, currentDistance);
            lerpPoint(eye, goalEye, eyeAlpha);
            lerpPoint(look, target, lookAlpha);
          }
          setTransformLookAt(world, camera, eye, look).unwrap();
        },
      });
      world.addSystem(Update, systemToken1).unwrap();
      yield () => world.removeSystem(Update, systemToken1).unwrap();
    }, 'game-3d/camera');
  },
};

export default definePack({
  schemaVersion: '2.0.0', plugins: true,
  packageId: definePackageId('019fb7ce-3c00-7000-8000-000000000000'),
  build: () => ok({
    'plugin/camera': {
      kind: 'plugin',
      module: { specifier: './camera.pack.ts', export: 'camera' },
    },
  }),
});
