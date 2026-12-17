/// <reference types="@webgpu/types" />

import { describe, expect, it } from 'vitest';
import { instrumentGpuDevice } from '../recorder';
import { requestRealGpuDevice } from './helpers/real-gpu-device';

const SKIP_DAWN = process.env.FORGEAX_SKIP_DAWN === '1';
const BUFFER_COPY_SRC = 0x04;
const TEXTURE_COPY_SRC = 0x01;
const VERTEX = 0x20;
const TEXTURE_BINDING = 0x04;

describe.skipIf(SKIP_DAWN)('COPY_SRC usage-validity (w17, dawn)', () => {
  it('createBuffer with COPY_SRC succeeds', async () => {
    const device = await requestRealGpuDevice();
    instrumentGpuDevice(device);
    const buf = device.createBuffer({ size: 256, usage: VERTEX | BUFFER_COPY_SRC });
    expect(buf).not.toBeNull();
    buf.destroy();
    device.destroy();
  });

  it('createTexture (2D) with COPY_SRC succeeds', async () => {
    const device = await requestRealGpuDevice();
    instrumentGpuDevice(device);
    const tex = device.createTexture({
      size: { width: 16, height: 16, depthOrArrayLayers: 1 },
      format: 'rgba8unorm',
      usage: TEXTURE_BINDING | TEXTURE_COPY_SRC,
    });
    expect(tex).not.toBeNull();
    tex.destroy();
    device.destroy();
  });

  it('createTexture (3D, depthOrArrayLayers > 1) with COPY_SRC succeeds', async () => {
    const device = await requestRealGpuDevice();
    instrumentGpuDevice(device);
    const tex = device.createTexture({
      size: { width: 8, height: 8, depthOrArrayLayers: 4 },
      dimension: '3d',
      format: 'rgba8unorm',
      usage: TEXTURE_BINDING | TEXTURE_COPY_SRC,
    });
    expect(tex).not.toBeNull();
    tex.destroy();
    device.destroy();
  });

  it('the recorder promotes COPY_SRC even when the caller omits it', async () => {
    const device = await requestRealGpuDevice();
    const debugInst = instrumentGpuDevice(device);
    const buf = device.createBuffer({ size: 128, usage: VERTEX });

    const table = debugInst.descriptorTable();
    const entry = [...table.values()][0];
    if (entry === undefined) throw new Error('descriptor entry missing');
    expect((entry.usage & BUFFER_COPY_SRC) !== 0).toBe(true);
    buf.destroy();
    device.destroy();
  });
});
