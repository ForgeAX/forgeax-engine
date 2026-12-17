import { PhysicsWorldResource } from '@forgeax/engine/physics';
import { Game3dPlayerInputOrder } from '../shared/system-order.ts';
import { PropagateTransforms } from "@forgeax/engine/scene";
import { defineSystem } from "@forgeax/engine/ecs";
import { definePack, definePackageId } from '@forgeax/engine/pack/source';
import { ok } from '@forgeax/engine/types';
import { FixedUpdate, Time, Update } from '@forgeax/engine/ecs';
import type { Vec3 } from '@forgeax/engine/math';

import type { Plugin } from '@forgeax/engine/plugin';
import {
  createOrbitFollow,
  integratePointerLook,
  orbitClearDistance,
  readPresentationWorldMatrix,
  setTransformLookAt,
  stepOrbitFollow,
} from '@forgeax/engine/scene';
import type { Game3dPlayerService } from '../shared/player-protocol.ts';
import { CAMERA_DISTANCE, CAMERA_TARGET_HEIGHT, POINTER_LOOK } from '../shared/third-person.ts';
import { resolveGameEntity } from '../shared/scene-refs.ts';
import { SHOT3 } from '../hall/placement.ts';

/** Exponential follow rates (1/s) for the eye and the look point, like three's `lerp(target, 1 - exp(-k dt))`. */
const FOLLOW = { distance: CAMERA_DISTANCE, eyeRate: 10, lookRate: 14 };
const CLEARANCE = {
  distance: CAMERA_DISTANCE,
  /** The occlusion ray starts this far out, past the player's own capsule. */
  rayStart: 0.6,
  /** Gap kept between the camera and the collider that would block the view. */
  wallMargin: 0.3,
  minDistance: 1.2,
};

/**
 * Third-person follow camera in the three.js style: `eye` (camera position) and
 * `look` (the point it aims at) are two plain points, each eased toward its goal
 * every frame, then written with `setTransformLookAt`. A game changes the camera
 * by changing how those two points move (e.g. hold `eye` and keep `look` on the
 * player while falling); a teleport snaps both.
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
    const follow = createOrbitFollow();
    const target = [0, 0, 0];
    const castPhysics = (origin: Vec3, direction: Vec3, maxDistance: number) =>
      world.getResource(PhysicsWorldResource).raycast(origin, direction, maxDistance)?.timeOfImpact;
    // Photo mode: the camera opens on shot 3 and holds it until the player first moves or looks.
    let holdShot = true;
    ctx.effect(function* () {
      // Mouse look: lock the pointer on click. A cursor-aimed game passes false instead.
      host.setPointerLockAllowed?.(true);
      yield () => host.setPointerLockAllowed?.(false);
      yield playerService.onTeleport(() => {
        follow.snap = true;
      });
      const systemToken1 = defineSystem({
          name: 'game-3d-camera',
          after: [FixedUpdate, Game3dPlayerInputOrder],
          before: [PropagateTransforms],
          queries: [],
          fn: () => {
            const input = playerService.readInput();
            if (holdShot) {
              if (input.horizontal === 0 && input.vertical === 0 && input.lookX === 0 && input.lookY === 0) {
                setTransformLookAt(world, camera, [...SHOT3.position], [...SHOT3.target]).unwrap();
                return;
              }
              holdShot = false;
              follow.snap = true;
            }
            const dt = world.getResource(Time).delta;
            const previous = playerService.readLook();
            const { yaw, pitch } = integratePointerLook(previous.yaw, previous.pitch, input.lookX, input.lookY, POINTER_LOOK);
            playerService.setLook({ yaw, pitch });
            const playerMatrix = readPresentationWorldMatrix(world, player);
            if (playerMatrix === undefined) throw new Error('game-3d/camera requires the player presentation pose');
            target[0] = playerMatrix[12] ?? 0;
            target[1] = (playerMatrix[13] ?? 0) + CAMERA_TARGET_HEIGHT;
            target[2] = playerMatrix[14] ?? 0;
            // A collider between the player and the orbit (ground, rock, trunk) puts the eye in
            // front of it at once; it eases back out when the view clears. Meshes without a
            // collider do not block.
            const distance = world.hasResource(PhysicsWorldResource)
              ? orbitClearDistance(castPhysics, target, yaw, pitch, CLEARANCE)
              : CAMERA_DISTANCE;
            stepOrbitFollow(follow, target, yaw, pitch, distance, dt, FOLLOW);
            setTransformLookAt(world, camera, follow.eye, follow.look).unwrap();
          },
        });
world
        .addSystem(Update, systemToken1)
        .unwrap();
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
