import { RenderGraphBuilder } from '@forgeax/engine-render-graph';
import { expect, it } from 'vitest';
import { deriveRenderExtent } from '../../pipeline/render-extent';
import {
  buildPipelineForMaterialShader,
  type PipelineBuilderContext,
} from '../../pipeline-builder';
import { geometryRenderStateForPass } from '../../record/geometry-pipeline-requests';
import { scenePipelinePreparations } from '../../record/scene-pipeline-preparation';
import type { RenderPipelineFrame } from '../../render-pipeline';
import {
  addTargetCoveragePass,
  createTargetCoverageAttachment,
} from '../target-coverage-attachment';

it('declares depth-writing temporal coverage pipelines for its cleared depth target', () => {
  const graph = new RenderGraphBuilder<RenderPipelineFrame>();
  const extent = deriveRenderExtent({
    outputWidth: 160,
    outputHeight: 90,
    requestedScale: 0.5,
    minScale: 0.5,
    maxScale: 0.5,
    generation: 0,
  });
  const target = createTargetCoverageAttachment(graph, extent).unwrap();
  addTargetCoveragePass(graph, target).unwrap();
  const demand = scenePipelinePreparations(graph)
    .map((entry) => entry.demand)
    .find((entry) => entry?.pass.passKind === 'temporal' && entry.formats[0] === 'rgba16float');
  expect(demand).toBeDefined();
  expect(demand?.fragmentEntryPoint).toBe('fs_temporal_depth');
  expect(demand?.pass.recordMode).toBe('opaque-depth');
  const state = geometryRenderStateForPass(
    undefined,
    'temporal',
    false,
    undefined,
    demand?.fragmentEntryPoint,
  );
  expect(state?.depthWriteEnabled).toBe(true);
  expect(state?.depthCompare).toBe('less');
});

it('falls back to fs_temporal when a custom temporal shader omits fs_temporal_depth', () => {
  let capturedDescriptor:
    | { fragment?: { entryPoint?: string }; depthStencil?: { depthWriteEnabled?: boolean } }
    | undefined;
  const source = `
    struct VsIn { @location(0) position: vec3<f32> }
    @vertex fn vs_temporal(input: VsIn) -> @builtin(position) vec4<f32> { return vec4<f32>(input.position, 1.0); }
    @fragment fn fs_temporal() -> @location(0) vec4<f32> { return vec4<f32>(0.0, 0.0, 1.0, 0.0); }
  `;
  const ctx = {
    device: {
      createRenderPipeline: (descriptor: typeof capturedDescriptor) => {
        capturedDescriptor = descriptor;
        return { ok: true, value: {} };
      },
    },
    shaderModuleFactory: { createShaderModule: () => ({ ok: true, value: {} }) },
    pipelineLayout: {},
    colorFormat: 'rgba16float',
    depthFormat: 'depth32float-stencil8',
    capabilities: { storageBuffer: false, rgba16floatRenderable: true },
    vertexBuffers: [
      { arrayStride: 12, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }] },
    ],
  } as unknown as PipelineBuilderContext;
  const renderState = geometryRenderStateForPass(
    undefined,
    'temporal',
    false,
    undefined,
    'fs_temporal_depth',
  );
  const built = buildPipelineForMaterialShader(
    'custom-temporal-depth-fallback',
    { source, paramSchema: [] },
    ctx,
    renderState,
    undefined,
    undefined,
    'fs_temporal_depth',
    undefined,
    'temporal',
  );
  expect(built.ok).toBe(true);
  expect(capturedDescriptor?.fragment?.entryPoint).toBe('fs_temporal');
  expect(capturedDescriptor?.depthStencil?.depthWriteEnabled).toBe(true);
});
