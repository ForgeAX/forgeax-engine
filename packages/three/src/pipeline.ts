import type { RenderPipeline } from '@forgeax/engine-render/authoring';

const PREMULTIPLIED_FORWARD_DESCRIPTOR = Symbol.for(
  'forgeax.render.premultiplied-forward-pipeline',
);

/**
 * r187 WebGPU blends premultiplied linear color and encodes unassociated color once.
 * Returns a lightweight descriptor hydrated by `@forgeax/engine-render` when mounted,
 * avoiding a static bundle dependency on the full ECS render package for direct-kernel apps.
 */
export function createThreePipeline(
  format: 'rgba16float' | 'rgba8unorm' = 'rgba16float',
): RenderPipeline {
  return Object.freeze({
    identity: 'standard',
    [PREMULTIPLIED_FORWARD_DESCRIPTOR]: Object.freeze({
      format,
      targetName: 'three-output',
    }),
    build() {
      throw new Error(
        'createThreePipeline descriptor must be consumed through @forgeax/engine-render createRenderer().',
      );
    },
  }) as unknown as RenderPipeline;
}
