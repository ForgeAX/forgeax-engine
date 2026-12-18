import { PhysicsWorldResource } from '@forgeax/engine/physics';
import { Game3dPlayerInputOrder } from '../shared/system-order.ts';
import { AdvanceAnimationPlayer } from "@forgeax/engine/animation";
import { InputFrameStartScan } from "@forgeax/engine/input";
import { AUDIO_ENGINE_RESOURCE_KEY } from "@forgeax/engine/audio";
import { defineSystem } from "@forgeax/engine/ecs";
import { AnimatedBy, AnimationPlayer, AnimationTargetId, bindAnimationTargets, defineAnimationMask, deriveAnimationTargetId } from '@forgeax/engine/animation';
import {
  defineComponent,
  FixedTime,
  Time,
  FixedUpdate,
  Update,
  type EntityHandle,
  type World,
} from '@forgeax/engine/ecs';
import { INPUT_SNAPSHOT_RESOURCE_KEY } from '@forgeax/engine/input';
import { quat, vec3 } from '@forgeax/engine/math';
import { CharacterController } from '@forgeax/engine/physics';
import type { Plugin } from '@forgeax/engine/plugin';
import { resetTransformInterpolation, Transform } from '@forgeax/engine/scene';
import { cameraRelativeMove, facingYaw, INITIAL_CAMERA_PITCH } from '../shared/third-person.ts';
import { resolveGameEntity, type GameScene } from '../shared/scene-refs.ts';
import {
  CONVOY_WHEELS, PLAYER_JOINT_NAMES, PLAYER_RIG, PLAYER_TRANSFORM_SECONDS, PLAYER_WALK_SECONDS,
  PLAYER_WHEEL_RADIUS, playerTargetPath,
} from '../shared/player-rig.ts';
import {
  PlayerHud, type Game3dPlayerService, type PlayerInput,
} from '../shared/player-protocol.ts';
import { installCheckpoint } from './checkpoint.ts';
import { createGroundSounds, installPlayerSounds, type PlayerSounds } from './player-sounds.ts';
import { createPlayerInput } from './player-input.ts';

const GRAVITY = 17;
const JUMP_SPEED = 6.25;
const GROUND_STICK_VELOCITY = -0.5;

export const ThirdPersonRig = defineComponent(
  'Game3dThirdPersonRig',
  {
    vehicleSpeed: { type: 'f32', default: 0 },
    yaw: { type: 'f32', default: 0 },
    pitch: { type: 'f32', default: INITIAL_CAMERA_PITCH },
    facingX: { type: 'f32', default: 0 },
    facingZ: { type: 'f32', default: -1 },
  },
  { transient: true },
);

type SceneHost = NonNullable<import('@forgeax/engine/app').GameHost>;

interface PlayerConfig {
  readonly speed: number;
  readonly music: string;
  readonly walk: string;
  readonly transform: string;
  readonly wheels: string;
}
const playerPlugin: Plugin.Object<PlayerConfig> = {
  name: 'game-3d/player',
  provide: 'game3dPlayer',
  inject: ['world', 'physics', 'gameHost', 'gameScene'],
  async apply(ctx, config) {
    const world = ctx.world;
    const host = ctx.gameHost;
    if (host === undefined) throw new Error('game-3d/player requires the App-owned GameHost');
    const player = resolveGameEntity(world, ctx.gameScene, 'player');
    await ctx.effect(async function* () {
      const sampleInput = createPlayerInput();
      let frameInput: PlayerInput = { horizontal: 0, vertical: 0, lookX: 0, lookY: 0, run: false };
      const hud = host.port === undefined ? undefined : PlayerHud.publish(host.port);
      yield () => hud?.dispose();
      const releaseTouch = hud?.onCommand((command) => sampleInput.applyTouchCommand(command));
      yield () => releaseTouch?.();
      const motion = { planarSpeed: 0, verticalVelocity: 0 };
      let checkpointStatus = '';
      const lease = world.components.register(ThirdPersonRig).unwrap();
      yield () => lease.dispose().unwrap();
      world
        .addComponent(player, { component: ThirdPersonRig, data: {} })
        .unwrap();
      yield () => world.removeComponent(player, ThirdPersonRig).unwrap();
      const teleportListeners = new Set<() => void>();
      const playerService: Game3dPlayerService = {
        entity: player,
        readInput: () => frameInput,
        readLook: () => {
          const rig = world.get(player, ThirdPersonRig).unwrap();
          return { yaw: rig.yaw, pitch: rig.pitch };
        },
        setLook: (look) => {
          world.set(player, ThirdPersonRig, { yaw: look.yaw, pitch: look.pitch }).unwrap();
        },
        teleport: (position) => {
          const physics = world.getResource(PhysicsWorldResource);
          physics.teleport(player, vec3.create(position[0], position[1], position[2]));
          motion.verticalVelocity = 0;
          resetTransformInterpolation(world, player);
          for (const listener of teleportListeners) listener();
        },
        onTeleport: (listener) => {
          teleportListeners.add(listener);
          return () => teleportListeners.delete(listener);
        },
      };
      let vehicle = false, transformProgress = 0, wheelTime = 0;
      yield* installCharacterAnimation(world, host, ctx.gameScene, player, [config.walk, config.transform, config.wheels]);
      const systemToken1 = defineSystem({ sets: [Game3dPlayerInputOrder],
        name: 'game-3d-player-input',
        after: [InputFrameStartScan],
        before: [FixedUpdate, AdvanceAnimationPlayer],
        queries: [],
        fn: () => {
          const dt = world.getResource(Time).delta;
          frameInput = sampleInput.sample(world.getResource(INPUT_SNAPSHOT_RESOURCE_KEY), dt);
          // Visual playback consumes this frame's input even when no fixed
          // step runs. Physics alone consumes the fixed-step movement delta.
          if (sampleInput.takeTransform()) vehicle = !vehicle;
          const previousProgress = transformProgress;
          transformProgress = Math.max(0, Math.min(1, transformProgress + (vehicle ? 1 : -1) * dt / PLAYER_TRANSFORM_SECONDS));
          const moving = Math.hypot(frameInput.horizontal, frameInput.vertical) > 0.001;
          const walkWeight = moving && transformProgress === 0 && previousProgress === 0 ? 1 : 0;
          const animation = world.get(player, AnimationPlayer).unwrap();
          wheelTime = (wheelTime + dt * world.get(player, ThirdPersonRig).unwrap().vehicleSpeed / (2 * Math.PI * PLAYER_WHEEL_RADIUS)) % 1;
          if (wheelTime < 0) wheelTime += 1;
          world.set(player, AnimationPlayer, {
            weights: [walkWeight, 1 - walkWeight, 1],
            times: [((animation.times[0] ?? 0) + dt) % PLAYER_WALK_SECONDS, transformProgress * PLAYER_TRANSFORM_SECONDS, wheelTime],
          }).unwrap();
        },
      });
world.addSystem(Update, systemToken1).unwrap();
      yield () => world.removeSystem(Update, systemToken1).unwrap();
      // World -> UI: a small rounded snapshot; the channel posts it only when a field changes.
      // Speed comes from the displacement physics actually applied in the last fixed step,
      // so it is stable regardless of render frame rate and fixed-step count per frame.
      const sounds = yield* installPlayerSounds(world, host);
      const resumeCheckpoint = yield* installCheckpoint(
        world, host, playerService, config.music, sounds?.confirm, hud,
        (status) => { checkpointStatus = status; },
      );
      const systemToken2 = defineSystem({
        name: 'game-3d-player-hud',
        after: [FixedUpdate, systemToken1],
        queries: [],
        fn: () => {
          resumeCheckpoint();
          const pos = world.get(player, Transform).unwrap().pos;
          const controller = world.get(player, CharacterController);
          hud?.set({
            height: Math.round((pos[1] ?? 0) * 10) / 10,
            speed: Math.round(motion.planarSpeed * 10) / 10,
            grounded: controller.ok ? controller.value.grounded : true,
            running: frameInput.run,
            checkpoint: checkpointStatus,
          });
        },
      });
world.addSystem(Update, systemToken2).unwrap();
      yield () => world.removeSystem(Update, systemToken2).unwrap();
      yield installMovement(world, player, config, playerService.readInput, sampleInput.takeJump, () => transformProgress, motion, sounds);
      const unregisterRead = host.gameProjection?.registerRead({
        id: 'game-3d.player',
        title: 'Third-person player state',
        description: 'Resolved physics position, camera angles, facing, and grounded state.',
        read: () => {
          const transform = world.get(player, Transform).unwrap();
          const rig = world.get(player, ThirdPersonRig).unwrap();
          const controller = world.get(player, CharacterController).unwrap();
          const animation = world.get(player, AnimationPlayer).unwrap();
          const input = world.getResource(INPUT_SNAPSHOT_RESOURCE_KEY);
          return {
            position: Array.from(transform.pos),
            facing: [rig.facingX, rig.facingZ],
            camera: { yaw: rig.yaw, pitch: rig.pitch, pointerLocked: input.mouse.pointerLocked },
            grounded: controller.grounded, vehicleSpeed: rig.vehicleSpeed,
            mode: transformProgress === 0 ? 'robot' : transformProgress === 1 ? 'truck' : 'transforming',
            transformProgress, transformSeconds: PLAYER_TRANSFORM_SECONDS, vehicleRequested: vehicle, wheelTime,
            pose: {
              headRetraction: ['HeadSlideBase', 'HeadSlide'].reduce((sum, joint) => sum - world.get(resolveGameEntity(world, ctx.gameScene, `player/joint/${joint}`), Transform).unwrap().pos[1]!, 0),
              thighRotationX: world.get(resolveGameEntity(world, ctx.gameScene, 'player/joint/Thigh.L'), Transform).unwrap().quat[0]!,
            },
            controls: { horizontal: frameInput.horizontal, vertical: frameInput.vertical, run: frameInput.run },
            simulation: { fixedTick: world.getResource(FixedTime).tick },
            animation: { walkWeight: animation.weights[0] ?? 0, walkTime: animation.times[0] ?? 0 },
            // Sources the Host is playing (music plus cue voices); null until the Host reports.
            audioSources: world.hasResource(AUDIO_ENGINE_RESOURCE_KEY)
              ? world.getResource(AUDIO_ENGINE_RESOURCE_KEY).getActiveSourceCount() : null,
          };
        },
      });
      if (unregisterRead !== undefined) yield unregisterRead;
      ctx.provide('game3dPlayer', playerService);
    }, 'game-3d/player');
  },
};

export default playerPlugin;

async function* installCharacterAnimation(
  world: World,
  host: SceneHost,
  scene: GameScene,
  player: EntityHandle,
  clips: readonly string[],
): AsyncGenerator<() => void, void, void> {
  const loadedClips = (await host.assets.loadMany(clips, 'animation-clip')).unwrap();
  yield () => {
    const releases = loadedClips.map((clip) => host.assets.release(clip));
    for (const release of releases) release.unwrap();
  };
  const wheelNames = new Set(CONVOY_WHEELS.map(wheel => wheel.name));
  const maskFor = (wheels: boolean) => world.allocSharedRef('AnimationMask', defineAnimationMask(
    PLAYER_RIG.flatMap((joint, index) => wheelNames.has(joint.name) === wheels ? [{ targetId: deriveAnimationTargetId(playerTargetPath(index)), weight: 1 }] : []),
  ).unwrap());
  const bodyMask = maskFor(false);
  yield () => { world.sharedRefs.release(bodyMask).unwrap(); };
  const wheelMask = maskFor(true);
  yield () => { world.sharedRefs.release(wheelMask).unwrap(); };
  world
    .addComponent(player, {
      component: AnimationPlayer,
      data: { clips: loadedClips, times: [0, 0, 0], weights: [0, 1, 1], speeds: [0, 0, 0], looping: false, masks: [bodyMask, bodyMask, wheelMask] },
    })
    .unwrap();
  yield () => {
    world.removeComponent(player, AnimationPlayer).unwrap();
  };
  const targets = PLAYER_JOINT_NAMES.map((name) =>
    resolveGameEntity(world, scene, `player/joint/${name}`),
  );
  // Binding can add IDs and relationships to borrowed scene entities. Only
  // remove the contributions introduced here, including a partial bind.
  const newIds = targets.filter((target) => !world.get(target, AnimationTargetId).ok);
  const newBindings = targets.filter((target) => !world.get(target, AnimatedBy).ok);
  yield () => {
    for (const target of newBindings) {
      if (world.get(target, AnimatedBy).ok) world.removeComponent(target, AnimatedBy).unwrap();
    }
    for (const target of newIds) {
      if (world.get(target, AnimationTargetId).ok)
        world.removeComponent(target, AnimationTargetId).unwrap();
    }
  };
  const bound = bindAnimationTargets(world, player, targets);
  if (!bound.ok) throw bound.error;
}

function vehicleMotion(dt: number, speed: number, horizontal: number, vertical: number,
  rig: { readonly vehicleSpeed: number; readonly facingX: number; readonly facingZ: number }) {
  const targetSpeed = vertical * speed * (vertical < 0 ? 0.45 : 1);
  const acceleration = (vertical === 0 ? 12 : 8) * dt;
  const vehicleSpeed = rig.vehicleSpeed + Math.max(-acceleration, Math.min(acceleration, targetSpeed - rig.vehicleSpeed));
  const yaw = facingYaw(rig.facingX, rig.facingZ) - horizontal * dt * 1.5 * Math.min(1, Math.abs(vehicleSpeed) / 3) * Math.sign(vehicleSpeed);
  const move = { x: -Math.sin(yaw), z: -Math.cos(yaw), length: Math.abs(vehicleSpeed) > 0.001 ? 1 : 0 };
  return { move, vehicleSpeed, distance: vehicleSpeed * dt };
}

function planarSpeed(applied: ArrayLike<number>, dt: number): number {
  return Math.hypot(applied[0] ?? 0, applied[2] ?? 0) / dt;
}

function installMovement(
  world: World, player: EntityHandle, config: PlayerConfig,
  readInput: () => PlayerInput, takeJump: () => boolean, readTransform: () => number,
  motion: { planarSpeed: number; verticalVelocity: number },
  sounds: PlayerSounds | undefined,
): () => void {
  const groundSounds = createGroundSounds(sounds);
  const desired = vec3.create(0, 0, 0);
  const systemToken3 = defineSystem({
      name: 'game-3d-player-movement',
      queries: [],
      fn: () => {
        if (!world.hasResource(PhysicsWorldResource)) return;
        const physics = world.getResource(PhysicsWorldResource);
        if (!physics.hasBody(player)) return;
        const dt = world.getResource(FixedTime).delta;
        const rig = world.get(player, ThirdPersonRig).unwrap();
        const { horizontal, vertical, run } = readInput();
        const jump = takeJump();
        const progress = readTransform();
        const speed = config.speed * (run ? 1.7 : 1) * (1 + progress * 1.25);
        let move = cameraRelativeMove(rig.yaw, horizontal, vertical);
        let vehicleSpeed = 0;
        let distance = speed * dt;
        if (progress > 0 && progress < 1) { move = { x: 0, z: 0, length: 0 }; distance = 0; }
        if (progress === 1) {
          ({ move, vehicleSpeed, distance } = vehicleMotion(dt, speed, horizontal, vertical, rig));
        }
        const wasGrounded = world.get(player, CharacterController).unwrap().grounded;
        if (jump && progress === 0 && wasGrounded) {
          motion.verticalVelocity = JUMP_SPEED;
        } else if (wasGrounded && motion.verticalVelocity < 0) {
          motion.verticalVelocity = GROUND_STICK_VELOCITY;
        }
        motion.verticalVelocity -= GRAVITY * dt;
        vec3.set(desired, move.x * distance, motion.verticalVelocity * dt, move.z * distance);
        const applied = physics.moveAndSlide(player, desired, { deltaTime: dt });
        const grounded = world.get(player, CharacterController).unwrap().grounded;
        if (grounded && motion.verticalVelocity < 0) {
          motion.verticalVelocity = 0;
        } else if (!grounded && motion.verticalVelocity > 0 && (applied[1] ?? 0) <= 1e-4) {
          motion.verticalVelocity = 0;
        }
        motion.planarSpeed = planarSpeed(applied, dt);
        groundSounds(grounded, motion.verticalVelocity > 0);
        if (move.length > 0.001) {
          const rotation = quat.eulerY(facingYaw(move.x, move.z));
          world
            .set(player, Transform, {
              quat: [rotation[0] ?? 0, rotation[1] ?? 0, rotation[2] ?? 0, rotation[3] ?? 1],
            })
            .unwrap();
        }
        world
          .set(player, ThirdPersonRig, {
            vehicleSpeed,
            ...(move.length > 0.001 ? { facingX: move.x, facingZ: move.z } : {}),
          })
          .unwrap();
      },
    });
world
    .addSystem(FixedUpdate, systemToken3)
    .unwrap();
  return () => world.removeSystem(FixedUpdate, systemToken3).unwrap();
}
