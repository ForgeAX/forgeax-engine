import { expect, it, vi } from 'vitest';
import { instrumentGpuDevice } from '../recorder';
import { createStubGpuDevice } from './helpers/stub-gpu-device';

it('preserves native async completion and records the call-time descriptor once', async () => {
  const device = createStubGpuDevice();
  const shader = device.createShaderModule({
    code: '@vertex fn v() -> @builtin(position) vec4f { return vec4f(0); }',
  });
  const desc: GPURenderPipelineDescriptor = {
    layout: 'auto',
    vertex: { module: shader, entryPoint: 'v', buffers: [] },
    primitive: { topology: 'triangle-list', cullMode: 'none' },
  };
  const pipeline = device.createRenderPipeline(desc);
  let finish: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const createRenderPipelineAsync = vi.fn(async () => {
    await gate;
    return pipeline;
  });
  device.createRenderPipelineAsync = createRenderPipelineAsync;
  const debug = instrumentGpuDevice(device);
  const recordedShader = device.createShaderModule({
    code: '@vertex fn v() -> @builtin(position) vec4f { return vec4f(0); }',
  });
  (desc as { vertex: { module: GPUShaderModule } }).vertex.module = recordedShader;

  const promise = device.createRenderPipelineAsync(desc);
  const completed = vi.fn();
  void promise.then(completed);
  await Promise.resolve();
  expect(completed).not.toHaveBeenCalled();
  expect(debug.bootstrapEvents().filter((e) => e.kind === 'createRenderPipeline')).toHaveLength(0);
  if (desc.primitive !== undefined) {
    (desc.primitive as { cullMode?: GPUCullMode }).cullMode = 'front';
  }
  if (finish === undefined) throw new Error('missing controlled completion');
  finish();
  expect(await promise).toBe(pipeline);
  const events = debug.bootstrapEvents().filter((e) => e.kind === 'createRenderPipeline');
  expect(events).toHaveLength(1);
  expect(events[0]?.desc.primitive?.cullMode).toBe('none');
  expect(createRenderPipelineAsync).toHaveBeenCalledTimes(1);
  expect(debug.lookupPipeline(device, pipeline)).toBe(events[0]?.handleId);
});

it('keeps a custom backend throw on the rejected-completion boundary', async () => {
  const device = createStubGpuDevice();
  const cause = new Error('custom backend failed before returning completion');
  device.createRenderPipelineAsync = () => {
    throw cause;
  };
  instrumentGpuDevice(device);
  await expect(
    device.createRenderPipelineAsync({
      layout: 'auto',
      vertex: { module: {} as GPUShaderModule, buffers: [] },
    }),
  ).rejects.toBe(cause);
});
