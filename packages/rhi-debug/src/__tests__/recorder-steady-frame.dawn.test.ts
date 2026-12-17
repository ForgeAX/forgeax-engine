/// <reference types="@webgpu/types" />

import { describe, expect, it, vi } from 'vitest';
import { decodeTape } from '../protocol/codec';
import { attachGpuDeviceRecorder } from '../recorder/gpu-device';
import { requestRealGpuDevice } from './helpers/real-gpu-device';

describe('RecorderSession steady-frame Dawn contract', () => {
  it('skips graph textures retired while an earlier snapshot batch is awaiting its fence', async () => {
    const device = await requestRealGpuDevice();
    const copy = vi.fn();
    const origCreateEncoder = device.createCommandEncoder.bind(device);
    device.createCommandEncoder = (descriptor) => {
      const encoder = origCreateEncoder(descriptor);
      const encodeCopy = encoder.copyTextureToBuffer.bind(encoder);
      encoder.copyTextureToBuffer = (...args) => {
        copy(args[0].texture);
        encodeCopy(...args);
      };
      return encoder;
    };
    const origDone = device.queue.onSubmittedWorkDone.bind(device.queue);
    let textureToRetire: GPUTexture | undefined;
    let fenceCalls = 0;
    device.queue.onSubmittedWorkDone = async () => {
      fenceCalls++;
      if (fenceCalls === 2) textureToRetire?.destroy();
      return origDone();
    };
    const attachment = (await attachGpuDeviceRecorder(device)).unwrap();
    const buffer = device.createBuffer({ size: 16, usage: 0x28 });
    const texture = device.createTexture({
      label: 'retiring-spot-shadow-depth',
      size: { width: 2, height: 2 },
      format: 'depth32float',
      usage: 0x14,
    });
    textureToRetire = texture;
    try {
      const capture = attachment.captureFrame();
      (await attachment.frameBoundary()).unwrap();
      (await attachment.frameBoundary()).unwrap();
      expect(copy).not.toHaveBeenCalledWith(texture);
      expect((await capture).ok).toBe(true);
    } finally {
      buffer.destroy();
      (await attachment.dispose()).unwrap();
      device.destroy();
    }
  });

  it('captures a resource created and uploaded before the requested frame', async () => {
    const device = await requestRealGpuDevice();
    const attached = await attachGpuDeviceRecorder(device);
    expect(attached.ok).toBe(true);
    if (!attached.ok) return;

    const buffer = device.createBuffer({ size: 16, usage: 0x28 });
    device.queue.writeBuffer(buffer, 0, new Uint8Array(16));

    const capture = attached.value.captureFrame();
    expect((await attached.value.frameBoundary()).ok).toBe(true);
    const encoder = device.createCommandEncoder({});
    encoder.clearBuffer(buffer, 0, 16);
    device.queue.submit([encoder.finish()]);
    expect((await attached.value.frameBoundary()).ok).toBe(true);

    const result = await capture;
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const decoded = decodeTape(result.value.bytes);
    if (!decoded.ok)
      throw new Error(`${decoded.error.code}: ${JSON.stringify(decoded.error.detail)}`);
    expect(decoded.value.bootstrap.some((resource) => resource.kind === 'buffer')).toBe(true);
    expect(decoded.value.events.some((event) => event.kind === 'clearBuffer')).toBe(true);
    buffer.destroy();
    (await attached.value.dispose()).unwrap();
    device.destroy();
  });
});
