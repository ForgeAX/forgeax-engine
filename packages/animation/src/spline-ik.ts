import type { EntityHandle } from '@forgeax/engine-ecs';
import { type DescribedPlugin, definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import type { SplineIKError } from './errors';
import { splineIKPlugin } from './spline-ik-plugin';

export { SplineIKError, type SplineIKErrorCode } from './errors';
export { SplineIK, SplineIKLength, splineIKPlugin } from './spline-ik-plugin';
export * from './spline-ik-solver';

export { SplineIKRestore, SplineIKSolve } from './system-order';

/** Options controlling Spline IK error reporting. */
export interface SplineIkPluginOptions {
  readonly onError?: (controller: EntityHandle, failure: SplineIKError) => void;
}

/** Fine-grained described Cordis plugin for the Spline IK solver. */
export const splineIkPlugin: DescribedPlugin<Plugin.Object<SplineIkPluginOptions | undefined>> =
  /*#__PURE__*/ definePlugin(
    {
      id: 'forgeax.animation.spline-ik',
      displayName: 'Spline IK Solver',
      realm: 'world',
      dependsOn: ['forgeax.animation.skeletal'],
      origin: 'engine',
      summary: 'Path-constrained Spline IK solver systems and components.',
    },
    {
      name: 'forgeax.animation.spline-ik',
      inject: ['world'],
      async apply(ctx, options) {
        await ctx.plugin(splineIKPlugin(options));
      },
    },
  );
