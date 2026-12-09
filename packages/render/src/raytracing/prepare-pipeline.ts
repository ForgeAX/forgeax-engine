import type {
  BindGroupLayout,
  ComputePipelineDescriptor,
  RhiDevice,
  ShaderModule,
} from '@forgeax/engine-rhi';

/** An optional backend completion API is authoritative when advertised. */
export function prepareComputePipeline(device: RhiDevice, descriptor: ComputePipelineDescriptor) {
  const create = device.createComputePipelineAsync;
  return create === undefined
    ? device.createComputePipeline(descriptor)
    : create.call(device, descriptor);
}

/** Prepare a kernel and its optional field-sampling layout using the backend's advertised completion API. */
export async function prepareRayKernel(
  device: RhiDevice,
  module: ShaderModule,
  layout: BindGroupLayout,
  label: string,
  entryPoint: string,
  sampleLayout?: BindGroupLayout,
) {
  const pipelineLayout = device.createPipelineLayout({
    bindGroupLayouts: sampleLayout === undefined ? [layout] : [layout, sampleLayout],
  });
  if (!pipelineLayout.ok) return pipelineLayout;
  return prepareComputePipeline(device, {
    label,
    layout: pipelineLayout.value,
    compute: { module, entryPoint },
  });
}
