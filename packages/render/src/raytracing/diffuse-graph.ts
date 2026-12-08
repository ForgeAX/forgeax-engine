import {
  type GraphBuffer,
  type GraphTextureView,
  type RenderGraphBuilder,
  RenderGraphError,
} from '@forgeax/engine-render-graph';
import { err, type Result } from '@forgeax/engine-types';
import { VIEW_UNIFORM_BYTES } from '../record/view-ubo';
import type { RenderPipelineFrame, RenderPipelineTarget } from '../render-pipeline';
import {
  addRayDiffuseCompositePass,
  addRayExactTransportLane,
  addRayReflectionCompositePass,
  importRayMaterialTextures,
} from './ray-graph-shared';
import type { PreparedRayDiffuse } from './renderer-diffuse';

/** The exact lane's targets, after it admitted the visible-surface identity. */
export type ExactRayDiffuseTargets = RayDiffuseTargets & {
  readonly identity: RenderPipelineTarget;
};

export interface RayDiffuseTargets {
  readonly scene: RenderPipelineTarget;
  /** The deferred raster produces this only for an admitted GI consumer. */
  readonly diffuseGiBaseline: GraphBuffer;
  readonly subsurfaceDiffuse?: RenderPipelineTarget;
  readonly depth: GraphTextureView;
  readonly normal: RenderPipelineTarget;
  readonly albedo: RenderPipelineTarget;
  readonly f0: RenderPipelineTarget;
  readonly compactGbuffer?: true;
  /** Same-frame identity for exact gather and canonical software Screen receivers. */
  readonly identity?: RenderPipelineTarget;
  readonly motion: RenderPipelineTarget;
  /** Compact velocity carries previous device Z beside the legacy XY word. */
  readonly motionWithDepth?: RenderPipelineTarget;
  /** The view HZB used by short-range AO. */
  readonly sceneHzb?: () => Result<GraphTextureView, RenderGraphError>;
  /** The closest HZB used only by hierarchical screen tracing. */
  readonly closestHzb?: () => Result<GraphTextureView, RenderGraphError>;
  /** Optional GPU auto-exposure state buffer (f32 linear PreExposure at offset 0). */
  readonly autoExposureState?: GraphBuffer;
  /** Deferred split-sum response and the SSR-replaceable fallback; present when any
   * reflection consumer is admitted. Lite reflections add world specular into both. */
  readonly reflection?: {
    readonly fallback: RenderPipelineTarget;
    readonly composeReflection?: true;
    readonly response: RenderPipelineTarget;
  };
}

/** Declare the actual G-buffer -> receiver -> raw D -> additive HDR dependency chain. */
export function addRayDiffusePasses(
  graph: RenderGraphBuilder<RenderPipelineFrame>,
  prepared: PreparedRayDiffuse,
  input: RayDiffuseTargets,
) {
  const identity = input.identity;
  if (identity === undefined) {
    return err(
      new RenderGraphError({
        code: 'resource-descriptor-invalid',
        expected: 'exact diffuse GI reads the visible-surface identity target',
        hint: "the exact gather requires visibleSurface (primitive-index); use gather 'irradiance-field', 'screen-probe' or 'baked' on devices without it",
        detail: {
          resourceLabel: 'ray-diffuse.generate',
          field: 'identity',
          expected: 'visible-surface',
          actual: 'missing',
        },
      }),
    );
  }
  const target: ExactRayDiffuseTargets = { ...input, identity };
  const records = graph
    .importBuffer(
      'ray-diffuse.records',
      { size: prepared.recordBytes, usage: 128 | 8 },
      () => prepared.records,
    )
    .unwrap();
  const view = graph
    .importBuffer(
      'ray-diffuse.view',
      { size: VIEW_UNIFORM_BYTES, usage: 64 | 8 },
      (frame) => frame.pipelineState.viewUniformBuffer,
    )
    .unwrap();
  const textures = importRayMaterialTextures(graph, prepared.textures);
  const shared = {
    records,
    recordBytes: prepared.recordBytes,
    view,
    pixelCount: prepared.pixelCount,
    textures,
    fence: prepared.fence,
    generation: prepared.generation,
  };
  const diffuse = addRayExactTransportLane(
    graph,
    'ray-diffuse',
    prepared,
    { ...shared, staleMessage: 'stale diffuse GI graph; prepare the current scene' },
    target,
  );
  if (!diffuse.ok) return diffuse;
  const composited = addRayDiffuseCompositePass(
    graph,
    'ray-diffuse.composite',
    () => prepared.composite,
    target,
    diffuse.value.reconstructed ?? diffuse.value.raw,
    prepared.pixelCount,
  );
  if (!composited.ok || prepared.reflections === undefined || target.reflection === undefined)
    return composited;
  const reflections = prepared.reflections;
  const specular = addRayExactTransportLane(
    graph,
    'ray-reflection',
    reflections,
    { ...shared, staleMessage: 'stale Lite reflections graph; prepare the current scene' },
    target,
  );
  if (!specular.ok) return specular;
  return addRayReflectionCompositePass(
    graph,
    'ray-reflection',
    () => reflections.composite,
    target,
    target.reflection,
    { accumulation: specular.value.raw, reconstructed: specular.value.reconstructed },
    prepared.pixelCount,
  );
}
