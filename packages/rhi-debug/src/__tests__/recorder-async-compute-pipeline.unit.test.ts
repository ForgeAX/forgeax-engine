import { expect, it, vi } from 'vitest';
import { instrumentGpuDevice } from '../recorder';
import { createStubGpuDevice } from './helpers/stub-gpu-device';

it('retains actual compute completion and records only its call-time descriptor', async () => {
  const device = createStubGpuDevice();
  const shader = device.createShaderModule({
    code: '@compute @workgroup_size(1) fn actual() {}',
  });
  const desc: GPUComputePipelineDescriptor = {
    layout: 'auto',
    compute: { module: shader, entryPoint: 'actual' },
  };
  const pipeline = device.createComputePipeline(desc);
  let finish: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const native = vi.fn(async () => {
    await gate;
    return pipeline;
  });
  device.createComputePipelineAsync = native;
  const debug = instrumentGpuDevice(device);
  const recordedShader = device.createShaderModule({
    code: '@compute @workgroup_size(1) fn actual() {}',
  });
  (desc as { compute: { module: GPUShaderModule } }).compute.module = recordedShader;

  const result = device.createComputePipelineAsync(desc);
  const observed = vi.fn();
  void result.then(observed);
  await Promise.resolve();
  expect(observed).not.toHaveBeenCalled();
  expect(debug.bootstrapEvents().filter((e) => e.kind === 'createComputePipeline')).toHaveLength(0);
  (desc.compute as { entryPoint?: string }).entryPoint = 'mutated-after-call';
  if (finish === undefined) throw new Error('missing completion');
  finish();
  expect(await result).toBe(pipeline);
  const events = debug.bootstrapEvents().filter((e) => e.kind === 'createComputePipeline');
  expect(events).toHaveLength(1);
  expect(events[0]?.desc.compute.entryPoint).toBe('actual');
  expect(native).toHaveBeenCalledTimes(1);
});

it('records completed async compute pipeline into bootstrap events', async () => {
  const device = createStubGpuDevice();
  const debug = instrumentGpuDevice(device);
  const shader = device.createShaderModule({
    code: '@compute @workgroup_size(1) fn actual() {}',
  });
  const desc: GPUComputePipelineDescriptor = {
    layout: 'auto',
    compute: { module: shader, entryPoint: 'actual' },
  };
  const pipeline = await device.createComputePipelineAsync(desc);
  expect(pipeline).toBeDefined();
  expect(debug.bootstrapEvents().filter((e) => e.kind === 'createComputePipeline')).toHaveLength(1);
});
