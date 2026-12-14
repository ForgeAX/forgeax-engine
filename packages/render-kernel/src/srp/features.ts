import type { SrpFrameContext, SrpGraphSink, SrpRenderFeature } from './index.js';
import { SRP_ORDER } from './index.js';

export interface CustomFullscreenPassOptions<TGraph extends SrpGraphSink = SrpGraphSink> {
  readonly id: string;
  readonly order?: number | undefined;
  readonly wgsl: string;
  readonly reads: readonly string[];
  readonly writes: readonly string[];
  readonly isEnabled?: ((ctx: Readonly<SrpFrameContext<TGraph>>) => boolean) | undefined;
  readonly onExecute?: ((ctx: SrpFrameContext<TGraph>, wgsl: string) => void) | undefined;
}

/**
 * Creates a standard pluggable fullscreen WGSL SRP RenderFeature.
 * Consumed identically by built-in post-processing and Three.js `PostFeatureAdapter`.
 */
export function createCustomFullscreenFeature<TGraph extends SrpGraphSink = SrpGraphSink>(
  options: CustomFullscreenPassOptions<TGraph>,
): SrpRenderFeature<TGraph> {
  return {
    id: options.id,
    order: options.order ?? SRP_ORDER.POST,
    isEnabled: options.isEnabled,
    setup(ctx) {
      ctx.graph.addPass({
        id: options.id,
        featureId: options.id,
        reads: options.reads,
        writes: options.writes,
        execute: options.onExecute ? () => options.onExecute?.(ctx, options.wgsl) : undefined,
      });
    },
  };
}

/**
 * Helper for opt-in built-in features (Sky, GTAO, SSR, Fog, TSR, Bloom, Water, Cloud).
 * When `isActive(ctx)` returns false, `setup` is never invoked (0 per-frame work).
 */
export function createOptInFeature<TGraph extends SrpGraphSink = SrpGraphSink>(
  id: string,
  order: number,
  isActive: (ctx: Readonly<SrpFrameContext<TGraph>>) => boolean,
  setup: (ctx: SrpFrameContext<TGraph>) => void,
  dispose?: () => void,
): SrpRenderFeature<TGraph> {
  return {
    id,
    order,
    isEnabled: isActive,
    setup,
    dispose,
  };
}
