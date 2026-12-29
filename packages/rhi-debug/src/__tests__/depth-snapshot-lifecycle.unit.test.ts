import { expect, it, vi } from 'vitest';
import { readbackDepthTexture } from '../readback-depth';
import { instrumentGpuDevice } from '../recorder';
import { createStubGpuDevice } from './helpers/stub-gpu-device';

it.each([
  'drain',
  'map',
] as const)('releases depth output and staging when %s is cancelled', async (stage) => {
  const device = createStubGpuDevice();
  const source = device.createTexture({ size: [4, 4], format: 'depth32float', usage: 0x14 });
  const destroyedBuffers: GPUBuffer[] = [];
  const destroyedTextures: GPUTexture[] = [];
  let cancelled = false;

  const origCreateTexture = device.createTexture.bind(device);
  vi.spyOn(device, 'createTexture').mockImplementation((desc) => {
    const tex = origCreateTexture(desc);
    const origDestroy = tex.destroy.bind(tex);
    tex.destroy = () => {
      destroyedTextures.push(tex);
      origDestroy();
      return undefined;
    };
    return tex;
  });

  const origCreateBuffer = device.createBuffer.bind(device);
  vi.spyOn(device, 'createBuffer').mockImplementation((desc) => {
    const buf = origCreateBuffer(desc);
    const origDestroy = buf.destroy.bind(buf);
    buf.destroy = () => {
      destroyedBuffers.push(buf);
      origDestroy();
      return undefined;
    };
    if (stage === 'map') {
      buf.mapAsync = async () => {
        cancelled = true;
        return new Promise<undefined>(() => {});
      };
    }
    return buf;
  });

  vi.spyOn(device.queue, 'onSubmittedWorkDone').mockImplementation(() => {
    if (stage === 'drain') {
      cancelled = true;
      return new Promise<undefined>(() => {});
    }
    return Promise.resolve(undefined);
  });

  const result = await readbackDepthTexture(
    device,
    source,
    4,
    4,
    0,
    0,
    false,
    () => cancelled,
    false,
  );
  expect(result.ok).toBe(false);
  expect(destroyedBuffers).toHaveLength(1);
  expect(destroyedTextures).toHaveLength(1);
  expect(destroyedTextures).not.toContain(source);
});

it.each(['shader', 'drain'] as const)('does not seed depth retired during %s', async (stage) => {
  const device = createStubGpuDevice();
  let retire = () => {};
  const origCreateShaderModule = device.createShaderModule.bind(device);
  device.createShaderModule = (desc) => {
    const mod = origCreateShaderModule(desc);
    if (stage === 'shader') {
      mod.getCompilationInfo = async () => {
        retire();
        return { __brand: 'GPUCompilationInfo', messages: [] };
      };
    }
    return mod;
  };
  const submit = vi.spyOn(device.queue, 'submit');
  let drains = 0;
  vi.spyOn(device.queue, 'onSubmittedWorkDone').mockImplementation(async () => {
    if (++drains === 2 && stage === 'drain') retire();
    return undefined;
  });

  const recorder = instrumentGpuDevice(device);
  const source = device.createTexture({ size: [4, 4], format: 'depth32float', usage: 0x14 });
  for (const entry of recorder.descriptorTable().values()) {
    (entry as { usage: number }).usage = 0x14;
  }
  retire = () => {
    source.destroy();
  };
  recorder.arm(1).unwrap();
  const result = await recorder.snapshotAllLiveResources();
  expect(result.ok).toBe(true);
  expect(recorder.getEvents().filter((event) => event.kind === 'initialData')).toEqual([]);
  expect(recorder.getBlobPool().size).toBe(0);
  if (stage === 'shader') expect(submit).not.toHaveBeenCalled();
});

it('retains application bind groups created while a snapshot waits for the queue', async () => {
  const device = createStubGpuDevice();
  let resume!: () => void;
  const drain = new Promise<undefined>((resolve) => {
    resume = () => resolve(undefined);
  });
  vi.spyOn(device.queue, 'onSubmittedWorkDone').mockReturnValueOnce(drain);
  const recorder = instrumentGpuDevice(device);
  device.createBuffer({ size: 16, usage: 0x40 });
  const layout = device.createBindGroupLayout({ entries: [] });
  recorder.arm(1).unwrap();
  const snapshot = recorder.snapshotAllLiveResources();
  const group = device.createBindGroup({ layout, entries: [] });
  resume();
  (await snapshot).unwrap();
  const encoder = device.createCommandEncoder();
  const pass = encoder.beginComputePass();
  pass.setBindGroup(0, group);
  pass.end();
  device.queue.submit([encoder.finish()]);
  expect(recorder.bootstrapEvents().filter((e) => e.kind === 'createBindGroup')).toHaveLength(1);
  expect(recorder.readFrame()).not.toHaveProperty('code');
});
