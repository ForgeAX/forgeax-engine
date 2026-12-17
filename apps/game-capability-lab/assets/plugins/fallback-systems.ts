import { defineSystem } from "@forgeax/engine-ecs";
import { Update, type EntityHandle, type World } from '@forgeax/engine-ecs';
import { Transform } from '@forgeax/engine-scene';
import { GameplayInput, PlayerMotion } from './components/gameplay';
import { isPlaying } from './gameplay-state';
import { ORBIT_INITIAL_PITCH, ORBIT_INITIAL_YAW, ORBIT_RADIUS, orbitPose } from './camera-orbit';
import type { VideoTexturePanel } from './video-texture-panel';

type FallbackSystemsArgs = {
  readonly world: World;
  readonly camera: EntityHandle;
  readonly player: EntityHandle | undefined;
  readonly initX: number;
  readonly initZ: number;
  readonly getMode: () => 'topdown' | 'orbit' | 'fps' | 'pan';
  readonly videoTexturePanel: VideoTexturePanel | undefined;
};

/** Keep camera/asset overlays inspectable when a host scene omits the Player node. */
export function installFallbackSystems(args: FallbackSystemsArgs): void {
  if (args.player !== undefined) return;
  const systemToken1 = defineSystem({
    name: 'game-camera-fallback',
    runIf: isPlaying,
    queries: [],
    fn: () => {
      if (args.getMode() !== 'orbit') return;
      const transform = args.player === undefined ? undefined : args.world.get(args.player, Transform);
      const motion = args.player === undefined ? undefined : args.world.get(args.player, PlayerMotion);
      if (transform?.ok !== true || motion?.ok !== true) return;
      const input = args.player === undefined ? undefined : args.world.get(args.player, GameplayInput);
      if (input?.ok !== true) return;
      const pose = orbitPose([transform.value.pos[0] ?? args.initX, motion.value.jumpY + 0.8, transform.value.pos[2] ?? args.initZ], ORBIT_INITIAL_YAW + input.value.lookYaw, ORBIT_INITIAL_PITCH + input.value.lookPitch, ORBIT_RADIUS);
      args.world.set(args.camera, Transform, { pos: pose.pos, quat: pose.quat });
    },
  });
args.world.addSystem(Update, systemToken1).unwrap();
  const systemToken2 = defineSystem({
    name: 'game-video-panel-fallback',
    runIf: isPlaying,
    queries: [],
    after: [systemToken1],
    fn: () => {
      args.videoTexturePanel?.step(args.camera);
    },
  });
args.world.addSystem(Update, systemToken2).unwrap();
}
