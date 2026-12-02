import type { RenderGraphBuilder } from '@forgeax/engine-render-graph';
import { BLOOM_PREFILTER_WGSL, POST_SCENE_COLOR_HALF_WGSL } from '@forgeax/engine-shader';
import {
  createRenderPipelineTarget,
  type RenderPipelineFrame,
  type RenderPipelineTarget,
} from '../render-pipeline';
import { addTypedFullscreenPass } from '../typed-render-graph-primitives';

export const POST_SCENE_COLOR_HALF_PROGRAM = {
  name: 'forgeax.post-scene-color-half',
  kind: 'fullscreen' as const,
  reads: ['input'] as const,
  source: POST_SCENE_COLOR_HALF_WGSL,
};

export const BLOOM_PREFILTER_PROGRAM = {
  name: 'forgeax.bloom-prefilter',
  kind: 'fullscreen' as const,
  reads: ['input'] as const,
  params: { byteSize: 16, defaultValue: new Uint8Array(16) },
  source: BLOOM_PREFILTER_WGSL,
};

type Extent = { readonly width: number; readonly height: number };

export function declarePostSceneColorHalf(
  graph: RenderGraphBuilder<RenderPipelineFrame>,
  extent: Extent,
  label: string,
) {
  return createRenderPipelineTarget(graph, label, {
    size: { width: Math.ceil(extent.width / 2), height: Math.ceil(extent.height / 2) },
    format: 'rgba16float',
    domain: 'linear-hdr',
  });
}

export function addPostSceneColorHalf(
  graph: RenderGraphBuilder<RenderPipelineFrame>,
  extent: Extent,
  input: RenderPipelineTarget,
  label: string,
  filter: 'box' | 'bloom-threshold' = 'box',
) {
  const target = declarePostSceneColorHalf(graph, extent, label);
  if (!target.ok) return target;
  const values = filter === 'bloom-threshold' ? new Float32Array(4) : undefined;
  const bytes = values === undefined ? undefined : new Uint8Array(values.buffer);
  const added = addTypedFullscreenPass(graph, {
    name: label,
    shader:
      filter === 'bloom-threshold'
        ? BLOOM_PREFILTER_PROGRAM.name
        : POST_SCENE_COLOR_HALF_PROGRAM.name,
    input,
    outputs: [target.value],
    paramsTransform:
      values === undefined
        ? undefined
        : (_previous, frame) => {
            values[0] = frame.camera.bloomThreshold;
            values[1] = frame.camera.bloomSmoothWidth;
            return bytes;
          },
  });
  return added.ok ? target : added;
}
