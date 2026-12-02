import {
  type BindGroupLayout,
  type Buffer,
  type ComputePipelineDescriptor,
  type RenderPipelineDescriptor,
  type RhiDevice,
  RhiError,
  type ShaderModule,
} from '@forgeax/engine-rhi';

export function inspectRhiError(
  error: RhiError,
): Pick<RhiError, 'code' | 'expected' | 'hint' | 'detail'> {
  return {
    code: error.code,
    expected: error.expected,
    hint: error.hint,
    detail: error.detail,
  };
}

export function rayPreparationError(
  expected: string,
  hint: string,
  code: string,
  cause: unknown,
  preserveRhiError = false,
): RhiError {
  if (preserveRhiError && cause instanceof RhiError) return cause;
  return RhiError.unavailable(expected, hint, {
    error: {
      code,
      message: cause instanceof Error ? cause.message : JSON.stringify(cause),
      ...(typeof cause === 'object' && cause !== null ? { detail: cause } : {}),
    },
  });
}

export function createOwnedBuffers(device: RhiDevice, prefix: string, defaultUsage = 128 | 12) {
  const owned: Buffer[] = [];
  return {
    owned,
    make(label: string, size: number, usage = defaultUsage): Buffer {
      const fullLabel = prefix === '' ? label : `${prefix}.${label}`;
      const buffer = device.createBuffer({ label: fullLabel, size, usage }).unwrap();
      owned.push(buffer);
      return buffer;
    },
    destroy(): void {
      for (const buffer of owned) device.destroyBuffer(buffer);
    },
  };
}

/** An optional backend completion API is authoritative when advertised. */
export function prepareComputePipeline(device: RhiDevice, descriptor: ComputePipelineDescriptor) {
  const create = device.createComputePipelineAsync;
  return create === undefined
    ? device.createComputePipeline(descriptor)
    : create.call(device, descriptor);
}

export function prepareRenderPipeline(device: RhiDevice, descriptor: RenderPipelineDescriptor) {
  const create = device.createRenderPipelineAsync;
  return create === undefined
    ? device.createRenderPipeline(descriptor)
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
