import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { runtimeAssetRegistry } from '@forgeax/engine-assets-runtime/internal';
// Regression test: AdvanceAnimationPlayer must honor the World's real Time.delta
// at 30Hz / 60Hz / 120Hz rather than a hardcoded 1/60 step.

import type { EntityHandle } from '@forgeax/engine-ecs';
import { createWorldContext, defineSystem, FixedUpdate, Update, World } from '@forgeax/engine-ecs';
import type { AnimationClip } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { AnimationPlayer } from '../animation-player';
import { animationPlugin } from '../plugin';
import { AdvanceAnimationPlayer } from '../systems/advance-animation-player';

function registerClip(world: World, duration: number) {
  const clip: AnimationClip = { kind: 'animation-clip', duration, channels: [] };
  return runtimeAssetRegistry(world.assets).create(clip).unwrap();
}

const FRAME_RATES_HZ = [30, 60, 120] as const;

describe('animation systems honor real Time.delta (regression: hardcoded 1/60)', () => {
  it.each(
    FRAME_RATES_HZ,
  )('advanceAnimationPlayer advances times[0] by the real dt at %iHz, not a fixed 1/60', async (hz) => {
    const dt = 1 / hz;
    const world = new World({ assets: new AssetRegistry() });
    await createWorldContext(world, [animationPlugin()]);

    const clip = registerClip(world, 10);
    const e = world
      .spawn({
        component: AnimationPlayer,
        data: { clips: [clip], times: [0], weights: [1], speeds: [1] },
      })
      .unwrap() as EntityHandle;

    world.update(dt);

    const ap = world.get(e, AnimationPlayer).unwrap() as unknown as { times: Float64Array };
    expect(ap.times[0]).toBeCloseTo(dt, 5);
  });
});

it.each([
  ['update', Update],
  ['fixed', FixedUpdate],
] as const)('keeps the exported playback system identity through %s cadence replacement and disposal', async (cadence, schedule) => {
  const world = new World({ assets: new AssetRegistry() });
  const trace: string[] = [];
  const probe = defineSystem({
    name: 'after-playback-probe',
    queries: [],
    after: [AdvanceAnimationPlayer],
    fn: () => {
      trace.push('probe');
    },
  });
  world.addSystem(schedule, probe).unwrap();
  const ctx = await createWorldContext(world, [animationPlugin({ cadence })]);
  try {
    expect(world.hasSystem(schedule, AdvanceAnimationPlayer)).toBe(true);
    world
      .replaceSystem(schedule, AdvanceAnimationPlayer, {
        ...AdvanceAnimationPlayer,
        fn: () => {
          trace.push('advance');
        },
      })
      .unwrap();
    world.update(1 / 60).unwrap();
    expect(trace).toEqual(['advance', 'probe']);
  } finally {
    await ctx.fiber.dispose();
    world.removeSystem(schedule, probe).unwrap();
  }
  expect(world.hasSystem(schedule, AdvanceAnimationPlayer)).toBe(false);
});
