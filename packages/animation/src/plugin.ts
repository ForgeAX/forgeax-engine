import {
  type Component,
  FixedUpdate,
  type ScheduleToken,
  Update,
  type World,
} from '@forgeax/engine-ecs';
import type { Plugin } from '@forgeax/engine-plugin';
import { definePlugin } from '@forgeax/engine-plugin/core';
import { TransformInterpolation } from '@forgeax/engine-scene';
import { AnimationLod } from './animation-lod';
import { AnimationPlayer } from './animation-player';
import { AnimatedBy, AnimationTargetId, AnimationTargets } from './animation-target';
import { animationClipContribution } from './assets/animation-decoder';
import { AnimationBindingError } from './errors';
import { clearRigs } from './rig';
import { AnimationRootMotion } from './root-motion';
import { registerAdvanceAnimationPlayer } from './systems/advance-animation-player';
import { clearAnimationEvents } from './timeline';

/** Serializable assembly choice; World remains the sole clock. */
export interface AnimationPlaybackOptions {
  readonly cadence?: 'update' | 'fixed';
}

function playbackSchedule(options: AnimationPlaybackOptions): ScheduleToken {
  if (options.cadence !== undefined && options.cadence !== 'update' && options.cadence !== 'fixed')
    throw new AnimationBindingError('animation-solver-options-invalid', {
      reason: 'animation cadence must be update or fixed',
    });
  return options.cadence === 'fixed' ? FixedUpdate : Update;
}

const ANIMATION_COMPONENTS: readonly Component[] = [
  TransformInterpolation,
  AnimationPlayer,
  AnimationLod,
  AnimationRootMotion,
  AnimatedBy,
  AnimationTargetId,
  AnimationTargets,
];

function registerAnimationComponents(world: World): () => void {
  const leases = ANIMATION_COMPONENTS.map((component) =>
    world.components.register(component).unwrap(),
  );
  return () => {
    clearRigs(world);
    clearAnimationEvents(world);
    for (let index = leases.length - 1; index >= 0; index -= 1) leases[index]?.dispose();
  };
}

/** Install animation against the World's native asset owner and schedule. */
export function animationPlugin(options: AnimationPlaybackOptions = {}): Plugin {
  const schedule = playbackSchedule(options);
  return definePlugin(
    {
      id: 'forgeax:animation',
      displayName: 'Animation',
      realm: 'world',
      origin: 'engine',
      summary: 'Registers animation ECS components and clip playback advancement.',
    },
    {
      name: 'animation',
      inject: ['world'],
      apply(ctx) {
        ctx.effect(() => registerAnimationComponents(ctx.world), 'animation/components');
        ctx.effect(
          () => registerAdvanceAnimationPlayer(ctx.world, schedule),
          'animation/advance-player',
        );
      },
    },
  );
}

/** Register the animation-clip asset decoder contribution on AssetRegistry. */
export function animationClipsPlugin(): Plugin {
  return definePlugin(
    {
      id: 'forgeax:animation-clips',
      displayName: 'Animation Clips Decoder',
      realm: 'shared',
      origin: 'engine',
      summary: 'Installs the animation-clip asset decoder contribution on AssetRegistry.',
    },
    {
      name: 'animation-clips',
      inject: ['assets'],
      apply(ctx) {
        const assets = ctx.get('assets', false) as
          | {
              installDecoder(kind: unknown, decoder: unknown): { dispose(): void } | void;
            }
          | undefined;
        if (!assets) return;
        const lease = assets.installDecoder(
          animationClipContribution.kind,
          animationClipContribution.decoder,
        );
        if (lease && typeof lease.dispose === 'function') {
          ctx.effect(() => () => lease.dispose(), 'animation/clip-decoder');
        }
      },
    },
  );
}
