import { GameInputActionsOrder } from "../../../src/system-order";
import { defineSystem } from "@forgeax/engine-ecs";
import { Update } from '@forgeax/engine-ecs';
import type { InputSnapshot } from '@forgeax/engine-input';
import type { GameplayAudio } from '../gameplay-audio';
import type { CustomProjectileMesh } from '../custom-projectile-mesh';
import { isPlaying } from '../gameplay-state';
import { applyAssetLabAction, type AssetLabActionContext, type AssetLabActionResult } from '../asset-lab-actions';
import type { LightingModeHandle } from '../lighting-mode';
import { isGameActionJustPressed } from '../resources/input';

export type InputActionsSystemContext = AssetLabActionContext & {
  readonly readInput: () => InputSnapshot;
  readonly gameplayAudio: GameplayAudio | undefined;
  readonly customProjectile: CustomProjectileMesh | undefined;
  readonly toggleCustomProjectileMesh: (state: CustomProjectileMesh) => void;
  readonly onAssetLabResult?: (result: AssetLabActionResult) => void;
  readonly lightingMode: LightingModeHandle;
};

/** Maps the frozen InputSnapshot to named feature/plugin actions. */
export function installInputActionsSystem(ctx: InputActionsSystemContext): void {
  const systemToken1 = defineSystem({ sets: [GameInputActionsOrder],
    name: 'game-input-actions',
    runIf: isPlaying,
    queries: [],
    fn: () => {
      const snap = ctx.readInput();
      ctx.gameplayAudio?.setMusicPlaying(true);
      ctx.gameplayAudio?.rearm();
      if (isGameActionJustPressed(snap, 'lightingMode')) ctx.lightingMode.toggle();
      if (ctx.customProjectile !== undefined && isGameActionJustPressed(snap, 'meshUv')) ctx.toggleCustomProjectileMesh(ctx.customProjectile);
      const applyAssetLab = (action: Parameters<typeof applyAssetLabAction>[1]): void => {
        ctx.onAssetLabResult?.(applyAssetLabAction(ctx, action));
      };
      if (isGameActionJustPressed(snap, 'jpegTexture')) applyAssetLab('jpeg-texture');
      if (isGameActionJustPressed(snap, 'videoTexture')) applyAssetLab('video-texture');
      if (isGameActionJustPressed(snap, 'targetProfile')) applyAssetLab('target-profile');
      if (isGameActionJustPressed(snap, 'spriteAtlas')) applyAssetLab('sprite-atlas');
      if (isGameActionJustPressed(snap, 'fontSource')) applyAssetLab('font-source');
    },
  });
ctx.world.addSystem(Update, systemToken1).unwrap();
}
