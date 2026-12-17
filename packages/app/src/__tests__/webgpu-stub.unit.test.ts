import { describe, expect, it } from 'vitest';
import {
  captureWebGpuStubProfile,
  DEFAULT_WEBGPU_STUB_PROFILE,
  installedWebGpuStub,
  installWebGpuStub,
} from '../execution/webgpu-stub';

// Node provides `navigator` but no canvas; give the realm a minimal canvas class
// before installing so the stub patches its 'webgpu' context like a browser's.
class TestCanvas {
  constructor(
    readonly width: number,
    readonly height: number,
  ) {}
  getContext(_type: string): unknown {
    return null;
  }
}
Object.assign(globalThis, { OffscreenCanvas: TestCanvas });
installWebGpuStub(DEFAULT_WEBGPU_STUB_PROFILE);

describe('WebGPU stub', () => {
  it('serves the ambient WebGPU entry with the profiled features and no GPU work', async () => {
    expect(installedWebGpuStub()).toBe(DEFAULT_WEBGPU_STUB_PROFILE.name);
    const adapter = await navigator.gpu.requestAdapter();
    if (adapter === null) throw new Error('the stub offered no adapter');
    const device = await adapter.requestDevice({
      requiredFeatures: ['timestamp-query', 'texture-compression-astc'],
    });
    expect(device.features.has('timestamp-query')).toBe(true);
    expect(device.features.has('texture-compression-astc')).toBe(true);
    // Spec: a device exposes only requested features.
    expect(device.features.has('texture-compression-bc')).toBe(false);

    const buffer = device.createBuffer({
      size: 16,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });
    const encoder = device.createCommandEncoder();
    encoder.beginComputePass().end();
    device.queue.submit([encoder.finish()]);
    await buffer.mapAsync(GPUMapMode.READ);
    expect([...new Uint8Array(buffer.getMappedRange())]).toEqual(new Array(16).fill(0));
  });

  it('serves canvas contexts and preserves adapter feature admission', async () => {
    const canvas = new TestCanvas(4, 2);
    expect(canvas.getContext('2d')).toBeNull();
    const raw = canvas.getContext('webgpu') as GPUCanvasContext;
    expect(raw).toBe(canvas.getContext('webgpu'));
    const texture = raw.getCurrentTexture();
    expect([texture.width, texture.height, texture.format]).toEqual([4, 2, 'bgra8unorm']);
    const adapter = await navigator.gpu.requestAdapter();
    await expect(
      adapter?.requestDevice({ requiredFeatures: ['unsupported-feature' as GPUFeatureName] }),
    ).rejects.toThrow(/unsupported-feature/);
  });

  it('captures the profile it reports', async () => {
    const captured = await captureWebGpuStubProfile(
      navigator.gpu,
      DEFAULT_WEBGPU_STUB_PROFILE.name,
    );
    expect(captured).toEqual({
      ...DEFAULT_WEBGPU_STUB_PROFILE,
      wgslLanguageFeatures: [...DEFAULT_WEBGPU_STUB_PROFILE.wgslLanguageFeatures].sort(),
      features: [...DEFAULT_WEBGPU_STUB_PROFILE.features].sort(),
    });
  });
});
