import type { World } from '@forgeax/engine-ecs';
import {
  type KernelError,
  type KernelStandardLightInput,
  ok,
  type Result,
} from '@forgeax/engine-render-kernel';
import {
  publishLightFunctionAtlasStats,
  readLightFunctionAtlasSettings,
} from '../components/light-function';
import type { LightFunctionAtlasCandidate } from '../prepare/light-function-atlas/types';
import { LightFunctionAtlasFrame } from './light-function-atlas-frame';

/**
 * Light functions on a kernel that offers no scene lighting API: nothing is baked, the frame's
 * statistics are still published, and each light with a function takes its fallback brightness.
 */
export class KernelLightFunctionAtlas extends LightFunctionAtlasFrame {
  prepare(
    world: World,
    lights: readonly KernelStandardLightInput[],
    candidates: readonly LightFunctionAtlasCandidate[] | undefined,
    cameraPosition: readonly [number, number, number],
    _frame: number,
    _time: number,
    cameraPositions: readonly (readonly [number, number, number])[] | undefined,
  ): Result<readonly KernelStandardLightInput[], KernelError> {
    if (candidates === undefined) return ok(lights);
    this.selectEligibleLights(lights, candidates);
    const plan = this.allocator.planFrame({
      settings: readLightFunctionAtlasSettings(world),
      cameraPosition,
      cameraPositions,
      candidates: this.selected,
      extendedLightingAvailable: false,
    });
    publishLightFunctionAtlasStats(world, plan.stats);
    return ok(this.applyFallback(lights, plan.fallbackBrightnessByEntity));
  }

  submitted(): void {}

  invalidateBaked(): void {}

  dispose(): void {}
}
