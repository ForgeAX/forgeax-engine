import type { TextureFormat } from '@forgeax/engine-types';

/** Render-owned logical targets exposed to producer-owned RenderFeatures. */
export type RenderFeatureTargetKind = 'scene-color' | 'scene-depth' | 'graph-texture';

export interface RenderFeatureTargetInput {
  /** Stable alias when a pipeline exposes more than one color role. */
  readonly name?: string;
  readonly kind: RenderFeatureTargetKind;
  readonly format: TextureFormat;
  readonly sampleCount: 1 | 4;
}

interface GraphTextureAllocation {
  readonly allocationKey: string;
  readonly materialSource?: boolean;
  readonly retainWhileUnused?: true;
  readonly producerIdentity?: string;
  /** @internal Overrides execution-scope allocation for shared feature resources. */
  readonly allocationScope?: string;
  readonly descriptor: import('../graph-types').GraphTextureDescriptor & {
    readonly size: {
      readonly width: number;
      readonly height: number;
      readonly depthOrArrayLayers: number;
    };
  };
  readonly view?: import('../graph-types').GraphTextureViewDescriptor;
}

/**
 * A logical attachment supplied by the active RenderPipeline.
 *
 * The semantic kind plus attachment facts identify the target. The active
 * pipeline supplies the graph resource, so feature authors never name an
 * internal graph key.
 */
export interface RenderFeatureTargetHandle
  extends RenderFeatureTargetInput,
    Partial<GraphTextureAllocation> {
  readonly __renderFeatureTarget: unique symbol;
}

export interface RenderFeatureGraphTextureTargetInput
  extends RenderFeatureTargetInput,
    GraphTextureAllocation {
  readonly name: string;
  readonly kind: 'graph-texture';
}
