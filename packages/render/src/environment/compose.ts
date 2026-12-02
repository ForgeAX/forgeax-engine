import type {
  GraphTextureView,
  RenderGraphBuilder,
  RenderGraphError,
} from '@forgeax/engine-render-graph';
import type { BindGroupLayout, RenderPipeline, Sampler } from '@forgeax/engine-rhi';
import { ok, type Result, shaderSourceDescriptor } from '@forgeax/engine-types';
import { createFullscreenRenderPipeline } from '../assembly/bgl-helpers';
import { type GraphPassBinding, GraphPassBindings } from '../compute-graph-state';
import { samplerDescriptor } from '../gpu-resource';
import { SkyPass } from '../record/gpu-pass-timing/sky-pass-names';
import { VIEW_UNIFORM_BYTES } from '../record/view-ubo';
import type { RenderPipelineFrame, RenderPipelineTarget } from '../render-pipeline';
import { type GraphAtmosphere, importAtmosphereViewUniform, requireAtmosphereShader } from './luts';
import {
  atmosphereVisibilityAccesses,
  atmosphereVisibilityLayout,
  bindAtmosphereVisibility,
} from './visibility';

export function addAtmosphereComposition(
  graph: RenderGraphBuilder<RenderPipelineFrame>,
  color: RenderPipelineTarget,
  depth: GraphTextureView,
  atmosphere: GraphAtmosphere,
): Result<void, RenderGraphError> {
  const view = importAtmosphereViewUniform(graph, 'atmosphere-composition-view');
  if (!view.ok) return view;
  const fast = atmosphere.fastAerialPerspective === true;
  const packed = atmosphere.execution === 'fragment-cluster';
  const needsSampler = !packed || !fast;
  const tex2d = (
    binding: number,
    v: GraphTextureView,
    sampleType: 'depth' | 'float' | 'uint' = 'float',
  ): GraphPassBinding => ({ binding, view: v, sampleType });
  const tex3d = (binding: number, v: GraphTextureView): GraphPassBinding => ({
    binding,
    view: v,
    sampleType: 'float',
    dimension: '3d',
  });
  const bindings = new GraphPassBindings([
    {
      binding: 0,
      buffer: view.value,
      size: VIEW_UNIFORM_BYTES,
      minBindingSize: VIEW_UNIFORM_BYTES,
    },
    tex2d(1, depth, 'depth'),
    ...(!fast ? [tex2d(2, atmosphere.transmittance), tex2d(3, atmosphere.multipleScattering)] : []),
    tex2d(6, atmosphere.distantSkyLight),
    ...(packed
      ? [tex2d(8, atmosphere.packed, 'uint')]
      : [
          tex3d(4, atmosphere.aerialPerspective),
          ...(atmosphere.aerialTransmittance === undefined
            ? []
            : [tex3d(5, atmosphere.aerialTransmittance)]),
        ]),
    ...(needsSampler ? [{ binding: 7, sampler: true as const }] : []),
  ]);
  let state: { layout: BindGroupLayout; pipelines: RenderPipeline[]; sampler: Sampler } | undefined;
  const added = graph.addRasterPass(SkyPass.atmosphereComposition, {
    accesses: [
      ...(!fast ? atmosphereVisibilityAccesses(atmosphere.visibility) : []),
      ...bindings.accesses(),
      { resource: color.view, usage: 'color-attachment' },
    ],
    colorAttachments: [{ view: color.view, loadOp: 'load', storeOp: 'store' }],
    encodeDirect: (pass, frame, resources) => {
      const device = frame.runtime.device;
      if (state === undefined) {
        const { source, factory } = requireAtmosphereShader(
          frame.runtime,
          frame.atmosphereShaders?.compose,
          'atmosphere composition program',
          'rebuild the shader manifest',
        );
        const module = factory
          .createShaderModule(shaderSourceDescriptor(source, 'atmosphere_compose'))
          .unwrap();
        const layout = device.createBindGroupLayout({ entries: bindings.layout(2) }).unwrap();
        const pipelineLayout = device
          .createPipelineLayout({
            bindGroupLayouts: fast ? [layout] : [layout, atmosphereVisibilityLayout(device)],
          })
          .unwrap();
        const pipelines = (fast ? ['fast'] : ['extinction', 'inscatter']).map((stage) =>
          createFullscreenRenderPipeline(device, {
            label: `atmosphere-${stage}`,
            layout: pipelineLayout,
            module,
            vertexEntry: 'atmosphere_compose_vs',
            fragmentEntry: `atmosphere_${packed ? 'packed_' : ''}${stage}_fs`,
            targets: [
              {
                format: color.format,
                blend: {
                  color: {
                    operation: 'add',
                    srcFactor: stage === 'extinction' ? 'zero' : 'one',
                    dstFactor: fast ? 'src-alpha' : stage === 'extinction' ? 'src' : 'one',
                  },
                  alpha: { operation: 'add', srcFactor: 'zero', dstFactor: 'one' },
                },
              },
            ],
          }).unwrap(),
        );
        state = {
          layout,
          pipelines,
          sampler: device.createSampler(samplerDescriptor(undefined, 'linear')).unwrap(),
        };
      }
      const group = device
        .createBindGroup({
          layout: state.layout,
          entries: bindings.entries(resources, 'atmosphere-composition', state.sampler),
        })
        .unwrap();
      for (const pipeline of state.pipelines) {
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, group);
        if (!fast)
          bindAtmosphereVisibility(pass, frame, resources, view.value, atmosphere.visibility);
        pass.draw(3);
      }
    },
  });
  return added.ok ? ok(undefined) : added;
}
