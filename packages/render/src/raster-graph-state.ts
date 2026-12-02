import type {
  GraphTextureView,
  RenderGraphBuilder,
  RenderGraphFrame,
} from '@forgeax/engine-render-graph';
import type { RenderPipeline, Sampler } from '@forgeax/engine-rhi';
import { type ShaderSource, shaderSourceDescriptor } from '@forgeax/engine-types';
import {
  type ComputeState,
  computePipelineError,
  type GraphPassBindings,
} from './compute-graph-state';
import type { RenderPipelineFrame } from './render-pipeline';

/** Graph-owned fullscreen program; resource bindings share the ordinary cache. */
export interface RasterState extends Pick<ComputeState, 'label' | 'layout' | 'bindGroups'> {
  readonly pipeline: RenderPipeline;
}

export function createRasterState(
  frame: RenderGraphFrame,
  source: string | ShaderSource,
  label: string,
  entries: readonly unknown[],
  vertex: string,
  fragment: string,
  formats: readonly GPUTextureFormat[],
  constants?: Readonly<Record<string, number>>,
): RasterState {
  const runtime = (frame as RenderPipelineFrame).runtime;
  const factory = runtime.immediateShaderModuleFactory ?? runtime.shaderModuleFactory;
  if (factory === undefined) throw computePipelineError(`${label} shader module`);
  const module = factory.createShaderModule(shaderSourceDescriptor(source, label)).unwrap();
  const device = runtime.device;
  const layout = device.createBindGroupLayout({ label, entries: entries as never }).unwrap();
  const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] }).unwrap();
  const pipeline = device
    .createRenderPipeline({
      label,
      layout: pipelineLayout,
      vertex: { module, entryPoint: vertex, buffers: [] },
      fragment: {
        module,
        entryPoint: fragment,
        ...(constants === undefined ? {} : { constants }),
        targets: formats.map((format) => ({ format })),
      },
      primitive: { topology: 'triangle-list' },
    })
    .unwrap();
  return { label, layout, pipeline, bindGroups: new WeakMap() };
}

/** A graph-owned fullscreen draw with one binding group and cleared color targets. */
export function addFullscreenRasterStage<Frame extends RenderGraphFrame>(
  graph: RenderGraphBuilder<Frame>,
  name: string,
  bindings: GraphPassBindings,
  outputs: readonly GraphTextureView[],
  prepare: (frame: Frame) => RasterState & { readonly sampler?: Sampler },
) {
  return graph.addRasterPass(name, {
    accesses: [
      ...bindings.accesses(),
      ...outputs.map((resource) => ({ resource, usage: 'color-attachment' as const })),
    ],
    colorAttachments: outputs.map((view) => ({ view, loadOp: 'clear', storeOp: 'store' })),
    encodeDirect(pass, frame, resources) {
      const state = prepare(frame);
      pass.setPipeline(state.pipeline);
      pass.setBindGroup(0, bindings.bind(frame, resources, state, state.sampler));
      pass.draw(3);
    },
  });
}
