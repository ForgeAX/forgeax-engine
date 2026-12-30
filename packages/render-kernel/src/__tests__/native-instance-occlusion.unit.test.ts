import { createDepthPyramidKernelFeature } from '@forgeax/engine-shader/feature-hzb';
import { createOcclusionCullKernelFeature } from '@forgeax/engine-shader/feature-occlusion-cull';
import { expect, it, vi } from 'vitest';
import { NativeRenderKernel } from '../desktop/index.js';

function fixture(port: object) {
  let id = 0;
  const handle = {
    stats: () => ({ backendName: 'Vulkan' }),
    registerShaderProgram: () => ++id,
    createTexture: () => ++id,
    destroyShaderProgram: vi.fn(),
    destroyTexture: vi.fn(),
    recoverDevice: () => 2,
    dispose: vi.fn(),
    ...port,
  };
  return new NativeRenderKernel(
    { nativeKernelVersion: () => 'test' } as ConstructorParameters<typeof NativeRenderKernel>[0],
    2,
    undefined,
    handle as unknown as ConstructorParameters<typeof NativeRenderKernel>[3],
  );
}

it.each([
  {},
  { supportsOcclusionDraws: () => true },
])('rejects older or partial native occlusion ports', (port) => {
  const kernel = fixture(port);
  const pyramid = createDepthPyramidKernelFeature(kernel.assets).unwrap();
  try {
    expect(kernel.assets.sceneCulling).toBeUndefined();
    const result = createOcclusionCullKernelFeature(kernel.assets, pyramid, { draw: true });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('kernel-capability-unsupported');
  } finally {
    pyramid.dispose();
    kernel.dispose();
  }
});

it('owns native instance buffers only while enabled and rechecks support after recovery', () => {
  const calls: string[] = [];
  const support = vi.fn(() => true);
  const kernel = fixture({
    supportsOcclusionDraws: support,
    setSceneBoundsEnabled: (v: boolean) => calls.push(`bounds ${v}`),
    sceneBoundsBytes: () => 128,
    setSceneOcclusionDrawsEnabled: (v: boolean) => calls.push(`draw ${v}`),
    sceneOcclusionDrawsBytes: () => 512,
  });
  expect(support).not.toHaveBeenCalled();
  const port = kernel.assets.sceneCulling;
  const pyramid = createDepthPyramidKernelFeature(kernel.assets).unwrap();
  const feature = createOcclusionCullKernelFeature(kernel.assets, pyramid, {
    draw: true,
    capacity: 256,
  }).unwrap();
  expect(feature.inspect().bytes).toBe(256 * 4 + 128 + 512);
  expect(port?.supportsIndirectDraws()).toBe(true);
  expect(support).toHaveBeenCalledTimes(1);
  feature.dispose();
  pyramid.dispose();
  expect(calls).toEqual(['bounds true', 'draw true', 'draw false', 'bounds false']);
  support.mockReturnValue(false);
  kernel.recoverDevice().unwrap();
  const next = createDepthPyramidKernelFeature(kernel.assets).unwrap();
  expect(createOcclusionCullKernelFeature(kernel.assets, next, { draw: true }).ok).toBe(false);
  expect(support).toHaveBeenCalledTimes(2);
  next.dispose();
  kernel.dispose();
  expect(port?.boundsBytes()).toBe(0);
  expect(port?.indirectDrawsBytes()).toBe(0);
  expect(port?.supportsIndirectDraws()).toBe(false);
  port?.setBoundsEnabled(true);
  expect(calls).toHaveLength(4);
});
