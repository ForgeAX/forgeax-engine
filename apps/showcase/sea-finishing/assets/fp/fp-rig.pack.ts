import { definePack } from '@forgeax/engine/pack/source';
import { defineSystem, Time, Update } from '@forgeax/engine/ecs';
import { InputFrameStartScan, INPUT_SNAPSHOT_RESOURCE_KEY, type InputSnapshot } from '@forgeax/engine/input';
import type { Plugin } from '@forgeax/engine/plugin';
import { sceneEntity, Transform, TransformSet, worldResolveSceneEntity } from '@forgeax/engine/scene';
import { Camera } from '@forgeax/engine/render';
import { ok } from '@forgeax/engine/types';

import { GameConfig, HarborReference, type FishingSpotRow } from '../shared/game-config.ts';
import { inRect, moveOnHarbor, setDoorBlockers, standBaseY } from '../shared/harbor-navigation.ts';
import { prepareMooredBoatMotion } from '../shared/ocean-waves.ts';
import { currentWeatherId, weatherWaveScale } from '../shared/weather.ts';
import type { HarborLayout } from '../world/harbor-layout.ts';
import type { GuideSync, SeaMessage } from '../shared/fishing-channel.ts';
import { tackleDoorSpec, tackleDoorEntityKey, TACKLE_DOOR_LEAF_MATERIALS } from '../shared/tackle-door.ts';
import { npcInteractionSpots, type NpcInteractSpot } from '../shared/npc-interact.ts';
import { PACKAGE_IDS } from '../shared/package-ids.ts';
import { sampleOpening } from '../shared/opening-cinematic.ts';
import { idleMovement, MovementInbox, NativeMovementKeys } from '../shared/movement-input.ts';
import { bakeReefPatrols } from '../shared/reef-fish.ts';

type SeaScene = {
  readonly root: import('@forgeax/engine/ecs').EntityHandle;
  readonly sceneSourceKey: string;
};

export type SeaCameraController = {
  setSpot: (spotId: string) => void;
  setBoatSwayScale: (scale: number) => void;
  triggerShake: (intensity: number) => void;
  setFishingActivity: (lineActive: boolean, observing: boolean) => void;
  faceFishingTarget: (target: readonly [number, number, number]) => void;
  readonly currentSpot: FishingSpotRow;
  readonly isOffshore: boolean;
};

declare module '@forgeax/engine/plugin' {
  interface EngineContextServices {
    seaScene: SeaScene;
    seaCameraSystem: import('@forgeax/engine/ecs').SystemToken;
    seaCameraController: SeaCameraController;
  }
}

export const fpRig: Plugin = {
  name: 'sea-finishing/fp-rig',
  inject: ['world', 'gameHost', 'seaScene'],
  apply(ctx) {
    const world = ctx.world;
    const host = ctx.gameHost;
    if (host === undefined) throw new Error('sea-finishing/fp-rig requires GameHost');
    const scene = ctx.seaScene as SeaScene | undefined;
    if (scene === undefined) throw new Error('sea-finishing/fp-rig requires seaScene');
    const resolve = (key: string) => worldResolveSceneEntity(world, scene.root, sceneEntity(scene.sceneSourceKey, key)).unwrap();
    const camera = resolve('fp_camera');
    const doorSpec = tackleDoorSpec();
    const npcSpots = npcInteractionSpots();
    const doorLeafEntities = {
      a: TACKLE_DOOR_LEAF_MATERIALS.a.map((material) => resolve(tackleDoorEntityKey('a', material))),
      b: TACKLE_DOOR_LEAF_MATERIALS.b.map((material) => resolve(tackleDoorEntityKey('b', material))),
    };
    const port = host.port;
    const movementInbox = new MovementInbox(Boolean(port));
    const nativeMovement = new NativeMovementKeys();
    let storyGuide: GuideSync | null = null;
    let openingElapsed: number | null = null;
    let openingSkipRequested = false;
    let openingPaused = false;
    let lastOpeningFrame = '';

    const onMovementMessage = (event: MessageEvent<SeaMessage>): void => {
      const message = event.data;
      if (message?.type === 'sea/opening') {
        if (currentSpot.is_offshore) return;
        if (message.action === 'prepare' || message.action === 'start') {
          if (openingElapsed === null || openingPaused) {
            openingElapsed = 0;
            openingPaused = message.action === 'prepare';
            openingSkipRequested = false;
            lastOpeningFrame = '';
            standX = pierStartX;
            standZ = pierStartZ;
            yaw = defaultYaw;
            pitch = 0;
          }
        } else if (message.action === 'skip') {
          openingSkipRequested = true;
          openingElapsed ??= 0;
        }
        return;
      }
      if (message?.type === 'sea/guide') {
        storyGuide = message.guide.storyNpc ? message.guide : null;
        return;
      }
      if (message?.type === 'sea/tutorial-talk-request') {
        if (storyGuide?.storyNpc?.id !== message.npcId || storyGuide.stepId !== message.stepId ||
          currentSpot.is_offshore || host.uiRoot?.dataset.uiModal || host.uiRoot?.dataset.environmentDebug) return;
        const [x, , z] = storyGuide.targetPos;
        if (Math.hypot(standX - x, standZ - z) > storyGuide.arriveRadiusM) return;
        faceStoryNpc(x, z);
        port?.postMessage({ type: 'sea/tutorial-talk', stepId: message.stepId, npcId: message.npcId } satisfies SeaMessage);
        return;
      }
      if (message?.type !== 'sea/movement') return;
      if (message.source === 'browser') movementInbox.receive(message.frame, Date.now());
      else if (movementInbox.source === 'waiting') movementInbox.source = 'engine';
    };
    let doorOpen = false;
    let doorT = 0;
    let doorBlockedState: boolean | null = null;
    let interactPromptSent: string | null | undefined = undefined;
    let interactAnchorSent = '';
    const applyDoorPose = (): void => {
      const ease = doorT * doorT * (3 - 2 * doorT);
      const angle = (ease * doorSpec.interaction.open_angle_deg * Math.PI) / 180;
      const setLeaf = (
        entities: typeof doorLeafEntities.a,
        hinge: readonly [number, number, number],
        yaw: number,
      ): void => {
        const quat: [number, number, number, number] = [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)];
        for (const entity of entities) {
          world.set(entity, Transform, { pos: [hinge[0], hinge[1], hinge[2]], quat, scale: [1, 1, 1] }).unwrap();
        }
      };
      // 门扇 a 沿 +X、门扇 b 沿 -X，向店内（+Z）内开。
      setLeaf(doorLeafEntities.a, doorSpec.hingeA, -angle);
      setLeaf(doorLeafEntities.b, doorSpec.hingeB, angle);
    };
    const forwardOf = (q: ArrayLike<number>): [number, number, number] => {
      const x = q[0] ?? 0, y = q[1] ?? 0, z = q[2] ?? 0, w = q[3] ?? 1;
      return [-2 * (x * z + w * y), -2 * (y * z - w * x), -(1 - 2 * (x * x + y * y))];
    };

    const buildLook = (yaw: number, pitch: number, roll = 0): [number, number, number, number] => {
      const cy = Math.cos(yaw / 2), sy = Math.sin(yaw / 2);
      const cx = Math.cos(pitch / 2), sx = Math.sin(pitch / 2);
      const cz = Math.cos(roll / 2), sz = Math.sin(roll / 2);
      // q = qYaw ⊗ qPitch ⊗ qRoll
      const qx = cy * sx, qy = sy * cx, qz = -sy * sx, qw = cy * cx;
      return [
        qx * cz + qy * sz,
        qy * cz - qx * sz,
        qw * sz + qz * cz,
        qw * cz - qz * sz,
      ];
    };

    const initialForward = forwardOf(world.get(camera, Transform).unwrap().quat);
    const defaultYaw = Math.atan2(-initialForward[0], -initialForward[2]);
    let yaw = defaultYaw;
    let pitch = 0;
    const faceStoryNpc = (x: number, z: number) => {
      yaw = Math.atan2(standX - x, standZ - z);
      pitch = (storyGuide?.storyNpc?.lookPitchDeg ?? 0) * Math.PI / 180;
    };
    const pitchLimit = (GameConfig.fp.pitch_limit_deg * Math.PI) / 180;
    const LOOK_SENSITIVITY = 0.0026;
    let skipFrames = 0;
    let wasLocked = false;
    const MAX_STEP_PX = 140;

    const layout = GameConfig.harborLayout as unknown as HarborLayout;
    const islandC = layout.island.center;
    const camCfg = layout.camera;
    const pierStartX = islandC[0] + (camCfg.stand_x_offset_m ?? 0);
    const pierStartZ = camCfg.stand_z;
    let standX = pierStartX;
    let standZ = pierStartZ;
    const WALK_SPEED = GameConfig.fp.walk_speed_mps;

    // 出海钓点与船摇控制状态
    let currentSpot: FishingSpotRow = GameConfig.fishingSpots['spot_pier']!;
    let boatSwayScale = 1.0;
    let offshoreMotion: ReturnType<typeof prepareMooredBoatMotion> | undefined;
    let shakeEnergy = 0;
    let fishingLineActive = false;
    let fishingObservation = false;

    const controller: SeaCameraController = {
      setSpot(spotId: string) {
        const next = GameConfig.fishingSpots[spotId];
        if (!next) return;
        const changed = next.id !== currentSpot.id;
        currentSpot = next;
        if (next.is_offshore) {
          standX = next.world_pos[0];
          standZ = next.world_pos[2];
          if (changed) {
            const life = GameConfig.harborLife;
            offshoreMotion = prepareMooredBoatMotion({
              x: standX, z: standZ, yawRad: defaultYaw,
              halfLengthM: 3.1, halfBeamM: 1.05,
              heaveGain: life.boat_heave_m * 0.92,
              pitchGain: life.boat_pitch_rad * 0.68,
              rollGain: life.boat_roll_rad * 0.74,
              chopGain: 1.35, maxPitchRad: 0.16, maxRollRad: 0.19,
            });
            yaw = defaultYaw;
            pitch = -0.08;
          }
        } else if (changed) {
          offshoreMotion = undefined;
          standX = pierStartX;
          standZ = pierStartZ;
          yaw = defaultYaw;
          pitch = 0;
        }
      },
      setBoatSwayScale(scale: number) {
        boatSwayScale = Math.max(0.3, Math.min(1.5, scale));
      },
      triggerShake(intensity: number) {
        shakeEnergy = Math.max(shakeEnergy, Math.min(1, intensity));
      },
      setFishingActivity(lineActive, observing) {
        fishingLineActive = lineActive;
        fishingObservation = observing;
      },
      faceFishingTarget(target) {
        const eye = world.get(camera, Transform).unwrap().pos[1]!;
        const dx = target[0] - standX, dz = target[2] - standZ;
        yaw = Math.atan2(-dx, -dz);
        pitch = Math.max(-pitchLimit, Math.min(pitchLimit, Math.atan2(target[1] - eye, Math.hypot(dx, dz))));
      },
      get currentSpot() {
        return currentSpot;
      },
      get isOffshore() {
        return currentSpot.is_offshore;
      },
    };

    const fixAspect = (): void => {
      let w = 0;
      let h = 0;
      const doc = host.uiRoot?.ownerDocument;
      const domCanvas = doc?.querySelector('canvas') as HTMLCanvasElement | null | undefined;
      if (domCanvas && domCanvas.width > 0 && domCanvas.height > 0) {
        w = domCanvas.width;
        h = domCanvas.height;
      } else if (host.canvas && host.canvas.width > 0) {
        w = host.canvas.width;
        h = host.canvas.height;
      }
      let real = w > 0 && h > 0 ? w / h : 0;
      if (real <= 0) {
        const buf = host.drawingBufferSize?.();
        if (buf && buf.width > 0 && buf.height > 0) real = buf.width / buf.height;
      }
      if (real <= 0) return;
      const cam = world.get(camera, Camera).unwrap();
      if (Math.abs(cam.aspect - real) > 0.002) {
        world.set(camera, Camera, { aspect: real }).unwrap();
      }
    };

    ctx.effect(() => {
      port?.addEventListener('message', onMovementMessage);
      port?.start();
      const stopMovementProjection = host.gameProjection?.registerRead({
        id: 'sea-movement', title: 'Player movement',
        read: () => ({ x: standX, z: standZ, source: movementInbox.source }),
      });
      host.setPointerLockAllowed?.(true);
      setDoorBlockers([doorSpec.blocker]);
      doorBlockedState = true;
      applyDoorPose();
      const lookSystem = defineSystem({
        name: 'sea-fp-look',
        after: [InputFrameStartScan],
        before: [TransformSet],
        queries: [],
        fn: () => {
          const input = world.getResource<InputSnapshot>(INPUT_SNAPSHOT_RESOURCE_KEY);
          const locked = input.mouse.pointerLocked;
          const lockChanged = locked !== wasLocked;
          if (locked && !wasLocked) skipFrames = 2;
          wasLocked = locked;
          const uiModal = host.uiRoot?.dataset.environmentDebug ? 'environment-debug' : host.uiRoot?.dataset.uiModal ?? '';
          const controlsActive = locked && input.focused && !input.focusReset && uiModal === '';
          if (!controlsActive || lockChanged) nativeMovement.reset();
          if (input.focusReset || lockChanged) movementInbox.reset(Date.now());
          if (controlsActive && !fishingObservation && skipFrames === 0) {
            const rawX = input.mouse.movementDelta.x;
            const rawY = input.mouse.movementDelta.y;
            const dx = Math.max(-MAX_STEP_PX, Math.min(MAX_STEP_PX, rawX));
            const dy = Math.max(-MAX_STEP_PX, Math.min(MAX_STEP_PX, rawY));
            yaw -= dx * LOOK_SENSITIVITY;
            pitch -= dy * LOOK_SENSITIVITY;
            pitch = Math.max(-pitchLimit, Math.min(pitchLimit, pitch));
          }
          if (skipFrames > 0) skipFrames -= 1;
          fixAspect();

          const weatherKey = currentWeatherId() as keyof typeof GameConfig.weather;
          const w = GameConfig.weather[weatherKey] ?? GameConfig.weather[GameConfig.session.default_weather_id as keyof typeof GameConfig.weather];
          const waveH = w?.wave_height ?? 0.3;
          const t = world.getResource(Time).elapsed;
          const dt = Math.min(0.1, world.getResource(Time).delta);

          // A configured opening timeline temporarily owns the camera; the player remains at the harbor spawn.
          if (openingElapsed !== null) {
            const frame = openingSkipRequested ? null : sampleOpening(openingElapsed);
            if (frame) {
              const dx = frame.lookAt[0] - frame.position[0];
              const dy = frame.lookAt[1] - frame.position[1];
              const dz = frame.lookAt[2] - frame.position[2];
              const shotYaw = Math.atan2(-dx, -dz);
              const shotPitch = Math.atan2(dy, Math.hypot(dx, dz));
              world.set(camera, Transform, { pos: frame.position, quat: buildLook(shotYaw, shotPitch) }).unwrap();
              const fade = openingPaused ? 0 : Math.round(frame.fade * 100) / 100;
              const signature = frame.shotId + ':' + fade;
              if (signature !== lastOpeningFrame) {
                lastOpeningFrame = signature;
                port?.postMessage({ type: 'sea/opening-frame', shotId: frame.shotId, fade } satisfies SeaMessage);
              }
              if (!openingPaused) openingElapsed += dt;
            } else {
              openingElapsed = null;
              openingSkipRequested = false;
              openingPaused = false;
              standX = pierStartX;
              standZ = pierStartZ;
              yaw = defaultYaw;
              pitch = 0;
              const eye = standBaseY(standX, standZ, HarborReference.plaza.height_m) + HarborReference.walk.eye_height_m;
              world.set(camera, Transform, { pos: [standX, eye, standZ], quat: buildLook(yaw, pitch) }).unwrap();
              port?.postMessage({ type: 'sea/opening-ended' } satisfies SeaMessage);
            }
            return;
          }

          if (!currentSpot.is_offshore) {
            const movement = !controlsActive || lockChanged || fishingObservation ? idleMovement
              : movementInbox.source === 'engine' ? nativeMovement.read(input.keyboard)
              : movementInbox.read(Date.now());
            let moveF = movement.forward;
            let moveR = movement.right;
            if (moveF !== 0 || moveR !== 0) {
              const len = Math.hypot(moveF, moveR);
              moveF /= len;
              moveR /= len;
              const speed = WALK_SPEED * (movement.sprint ? HarborReference.walk.sprint : 1);
              const sinY = Math.sin(yaw);
              const cosY = Math.cos(yaw);
              [standX, standZ] = moveOnHarbor(
                standX,
                standZ,
                (-sinY * moveF + cosY * moveR) * speed * dt,
                (-cosY * moveF - sinY * moveR) * speed * dt,
              );
            }
          }

          // 渔具店：靠近门按 E 开关门（门扇绕铰链旋转，关闭时门洞不可通行）；入店靠近老板按 E 打开商店面板。
          const doorTarget = doorOpen ? 1 : 0;
          if (doorT !== doorTarget) {
            const swing = Math.max(0.05, doorSpec.interaction.swing_seconds);
            const step = dt / swing;
            doorT = doorTarget > doorT ? Math.min(doorTarget, doorT + step) : Math.max(doorTarget, doorT - step);
            applyDoorPose();
          }
          const doorBlocked = doorT < 0.82;
          if (doorBlocked !== doorBlockedState) {
            doorBlockedState = doorBlocked;
            setDoorBlockers(doorBlocked ? [doorSpec.blocker] : []);
          }
          let nextPrompt: string | null = null;
          let promptAnchor: readonly [number, number] | undefined;
          if (!currentSpot.is_offshore) {
            let nearestNpc: NpcInteractSpot | {
              shop: 'story';
              x: number;
              z: number;
              promptKey: string;
              stepId: string;
              npcId: string;
            } | null = null;
            let bestNpcDist = Infinity;
            for (const spot of npcSpots) {
              // 渔具店关门时，门外玩家必须先通过门廊进入店内，才可与老板交互。
              if (spot.shop === 'tackle' && !inRect(standX, standZ, doorSpec.interior)) continue;
              const d = Math.hypot(standX - spot.x, standZ - spot.z);
              if (d <= spot.radiusM && d < bestNpcDist) {
                bestNpcDist = d;
                nearestNpc = spot;
              }
            }
            if (storyGuide?.storyNpc && storyGuide.stepId) {
              const [x, , z] = storyGuide.targetPos;
              const distance = Math.hypot(standX - x, standZ - z);
              if (distance <= storyGuide.arriveRadiusM) {
                nearestNpc = {
                  shop: 'story', x, z, promptKey: storyGuide.storyNpc.promptKey,
                  stepId: storyGuide.stepId, npcId: storyGuide.storyNpc.id,
                };
              }
            }
            const canDoor =
              Math.hypot(standX - doorSpec.doorCenter[0], standZ - doorSpec.doorCenter[1]) <=
              doorSpec.interaction.radius_m;
            const inDoorBlock =
              standX >= doorSpec.blocker[0] &&
              standX <= doorSpec.blocker[1] &&
              standZ >= doorSpec.blocker[2] &&
              standZ <= doorSpec.blocker[3];
            if (uiModal === '' && !fishingLineActive) {
              if (nearestNpc) {
                const eye = standBaseY(standX, standZ, HarborReference.plaza.height_m) + HarborReference.walk.eye_height_m;
                const head = standBaseY(nearestNpc.x, nearestNpc.z, HarborReference.plaza.height_m) + HarborReference.walk.eye_height_m;
                const q = buildLook(yaw, pitch);
                const [qx, qy, qz, qw] = q;
                const right = [1 - 2 * (qy * qy + qz * qz), 2 * (qx * qy + qw * qz), 2 * (qx * qz - qw * qy)];
                const up = [2 * (qx * qy - qw * qz), 1 - 2 * (qx * qx + qz * qz), 2 * (qy * qz + qw * qx)];
                const forward = forwardOf(q);
                const delta = [nearestNpc.x - standX, head - eye, nearestNpc.z - standZ];
                const dot = (v: readonly number[]) => v[0]! * delta[0]! + v[1]! * delta[1]! + v[2]! * delta[2]!;
                const depth = dot(forward);
                const halfFov = Math.tan(GameConfig.fp.fov_deg * Math.PI / 360);
                const aspect = world.get(camera, Camera).unwrap().aspect;
                const x = 0.5 + dot(right) / (2 * depth * halfFov * aspect);
                const y = 0.5 - dot(up) / (2 * depth * halfFov);
                if (depth > 0 && x >= 0 && x <= 1 && y >= 0 && y <= 1) {
                  nextPrompt = nearestNpc.promptKey;
                  promptAnchor = [Math.round(x * 1000) / 1000, Math.round(y * 1000) / 1000];
                }
              }
              else if (canDoor) {
                nextPrompt = doorOpen
                  ? doorSpec.interaction.prompt_door_close_key
                  : doorSpec.interaction.prompt_door_open_key;
              }
              if (input.keyboard.justPressedCode('KeyE')) {
                if (nearestNpc?.shop === 'story') {
                  faceStoryNpc(nearestNpc.x, nearestNpc.z);
                  port?.postMessage({
                    type: 'sea/tutorial-talk', stepId: nearestNpc.stepId, npcId: nearestNpc.npcId,
                  } satisfies SeaMessage);
                } else if (nearestNpc) {
                  port?.postMessage({
                    type: 'sea/interact',
                    action: 'talk',
                    panelKind: nearestNpc.panelKind,
                    subTab: nearestNpc.subTab,
                  } satisfies SeaMessage);
                } else if (canDoor && !(doorOpen && inDoorBlock)) {
                  doorOpen = !doorOpen;
                }
              }
            }
          }
          const anchorKey = promptAnchor?.join(',') ?? '';
          if (nextPrompt !== interactPromptSent || anchorKey !== interactAnchorSent) {
            interactPromptSent = nextPrompt;
            interactAnchorSent = anchorKey;
            port?.postMessage({ type: 'sea/interact-prompt', promptKey: nextPrompt, anchor: promptAnchor } satisfies SeaMessage);
          }

          // 咬钩 / 刺鱼镜头短促微抖衰减
          shakeEnergy = Math.max(0, shakeEnergy - dt * 3.8);
          const shakePitch = shakeEnergy > 0 ? Math.sin(t * 52) * 0.018 * shakeEnergy : 0;
          const shakeRoll = shakeEnergy > 0 ? Math.cos(t * 47) * 0.015 * shakeEnergy : 0;

          // 将 3D 高密度海面网格中心对齐到玩家所在 2m 格点（无论码头还是 1.8km 远海，脚下 25m 永远是超高密 3D 波浪）

          if (offshoreMotion) {
            // 出海船位：用真实 3D 波面四点浮筒物理驱动垂荡、纵摇、横摇与拍浪抖动
            const motion = offshoreMotion(t, weatherWaveScale(), boatSwayScale);
            const boatCfg = layout.docked_boat;
            const deckY = -(boatCfg.draft_m ?? 0.32) + (boatCfg.scale ?? 1.3) * 0.46;
            const eye = deckY + GameConfig.fp.eye_height_m + motion.heaveY;

            world
              .set(camera, Transform, {
                pos: [standX, eye, standZ],
                quat: buildLook(
                  yaw,
                  Math.max(-pitchLimit, Math.min(pitchLimit, pitch + motion.pitchRad + shakePitch)),
                  motion.rollRad + shakeRoll,
                ),
              })
              .unwrap();

          } else {
            const amp = waveH * 0.035;
            // 站立面高度跟随地形：广场/码头固定平台，后山草甸与山坡取实时地形高度。
            const baseY = standBaseY(standX, standZ, HarborReference.plaza.height_m);
            const eye = baseY + HarborReference.walk.eye_height_m + Math.sin(t * 0.9) * amp;
            world
              .set(camera, Transform, {
                pos: [standX, eye, standZ],
                quat: buildLook(yaw, Math.max(-pitchLimit, Math.min(pitchLimit, pitch + shakePitch)), shakeRoll),
              })
              .unwrap();
          }
        },
      });
      world.addSystem(Update, lookSystem).unwrap();
      const unprovideSys = ctx.provide('seaCameraSystem', lookSystem);
      const unprovideCtrl = ctx.provide('seaCameraController', controller);
      return () => {
        port?.removeEventListener('message', onMovementMessage);
        stopMovementProjection?.();
        unprovideCtrl();
        unprovideSys();
        setDoorBlockers([]);
        host.setPointerLockAllowed?.(false);
        world.removeSystem(Update, lookSystem).unwrap();
      };
    }, 'sea-fp-rig');
  },
};

export default definePack({
  schemaVersion: '2.0.0',
  plugins: true,
  packageId: PACKAGE_IDS.fp,
  build: () =>
    ok({
      'plugin/fp': {
        kind: 'plugin',
        module: { specifier: './fp-rig.pack.ts', export: 'fpRig' },
      },
      'plugin/fishing': {
        kind: 'plugin',
        module: { specifier: './fishing-runtime.ts', export: 'fishingRuntime' },
        config: { reefPatrols: bakeReefPatrols() },
      },
    }),
});
