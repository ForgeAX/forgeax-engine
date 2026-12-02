import type {
  BindGroupLayout,
  RenderPipeline,
  RhiDevice,
  RhiRenderPassEncoder,
  Sampler,
  TextureFormat,
  TextureView,
} from '@forgeax/engine-rhi';
import { shaderSourceDescriptor } from '@forgeax/engine-types';
import { createFullscreenRenderPipeline, getOrInit } from '../assembly/bgl-helpers';
import { samplerDescriptor } from '../gpu-resource';
import type { RenderPipelineFrame } from '../render-pipeline';
import { createAtmosphereBackgroundGroup, createAtmosphereBackgroundLayout } from './background';
import { requireAtmosphereShader } from './luts';
import { atmosphereVisibilityGroup, atmosphereVisibilityLayout } from './visibility';

interface State {
  readonly layout: BindGroupLayout;
  readonly pipeline: RenderPipeline;
  readonly sampler: Sampler;
}
const states = new WeakMap<RhiDevice, Map<TextureFormat, State>>();
/** Captures evaluate the shared kernel at the frozen capture origin and sun. */
export function recordAtmosphereCaptureBackground(
  frame: RenderPipelineFrame,
  pass: RhiRenderPassEncoder,
  format: TextureFormat,
  viewOffset: number,
  sky: TextureView,
  transmittance: TextureView,
  multiple: TextureView,
  directional?: TextureView,
): void {
  const device = frame.runtime.device;
  const formats = getOrInit(states, device, () => new Map());
  let state = formats.get(format);
  if (state === undefined) {
    const { source, factory } = requireAtmosphereShader(
      frame.runtime,
      frame.atmosphereShaders?.background,
      'atmosphere capture background',
    );
    const module = factory
      .createShaderModule(shaderSourceDescriptor(source, 'atmosphere_background'))
      .unwrap();
    const layout = createAtmosphereBackgroundLayout(device);
    const pipeline = createFullscreenRenderPipeline(device, {
      label: 'atmosphere-capture-background',
      layout: device
        .createPipelineLayout({ bindGroupLayouts: [layout, atmosphereVisibilityLayout(device)] })
        .unwrap(),
      module,
      vertexEntry: 'atmosphere_background_vs',
      fragmentEntry: 'atmosphere_background_fs',
      targets: [{ format }],
      depthStencil: {
        format: 'depth32float-stencil8',
        depthWriteEnabled: false,
        depthCompare: 'always',
      },
    }).unwrap();
    state = {
      layout,
      pipeline,
      sampler: device.createSampler(samplerDescriptor(undefined, 'linear')).unwrap(),
    };
    formats.set(format, state);
  }
  const group = createAtmosphereBackgroundGroup(device, state.layout, {
    sky,
    sampler: state.sampler,
    viewBuffer: frame.pipelineState.viewUniformBuffer,
    viewOffset,
    transmittance,
    multiple,
  });
  pass.setPipeline(state.pipeline);
  pass.setBindGroup(0, group);
  pass.setBindGroup(
    1,
    atmosphereVisibilityGroup(
      frame,
      frame.pipelineState.viewUniformBuffer,
      viewOffset,
      directional,
    ),
  );
  pass.draw(3);
}
