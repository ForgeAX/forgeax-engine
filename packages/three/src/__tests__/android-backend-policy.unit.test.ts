import type { RenderKernelExecutionTarget } from '@forgeax/engine-render-kernel';
import { describe, expect, it } from 'vitest';
import { WebGPURenderer } from '../renderer';
import { WebGLRenderer } from '../webgl-renderer';

function headlessCanvas(): HTMLCanvasElement {
  return { width: 320, height: 180 } as unknown as HTMLCanvasElement;
}

function createMockNativeKernel(backendName: string): RenderKernelExecutionTarget {
  let nextId = 1;
  const okId = () => ({ ok: true as const, value: nextId++ });
  const okVoid = () => ({ ok: true as const, value: undefined });
  const assets = new Proxy(
    {},
    {
      get(_target, prop) {
        if (typeof prop !== 'string') return undefined;
        if (prop.startsWith('destroy') || prop.startsWith('update') || prop.startsWith('release')) {
          return okVoid;
        }
        return okId;
      },
    },
  );
  return {
    assets,
    supportsScene4Bgl: backendName !== 'Gl',
    compileGraph: () => ({ ok: true as const, value: { id: 1, handle: 1 } }),
    execute: okVoid,
    getThreadStats: () => ({
      ok: true as const,
      value: {
        backendName,
        surfaceFormat: 'rgba8unorm',
        textureCompressionBc: false,
        textureCompressionEtc2: false,
        textureCompressionAstc: false,
        maxTextureArrayLayers: 2048,
      },
    }),
    dispose: okVoid,
  } as unknown as RenderKernelExecutionTarget;
}

describe('Three Android dual-policy defaults', () => {
  it('defaults WebGLRenderer to conservative and WebGPURenderer to permissive', () => {
    const webgl = new WebGLRenderer({
      canvas: headlessCanvas(),
      forgeax: { mode: 'direct-kernel', headless: true },
    });
    const webgpu = new WebGPURenderer({
      canvas: headlessCanvas(),
      forgeax: { mode: 'direct-kernel', headless: true },
    });

    expect(webgl.androidBackendPolicy).toBe('conservative');
    expect(webgpu.androidBackendPolicy).toBe('permissive');

    void webgl.dispose();
    void webgpu.dispose();
  });

  it('allows explicit androidBackendPolicy override on either renderer', () => {
    const webgl = new WebGLRenderer({
      canvas: headlessCanvas(),
      forgeax: { mode: 'direct-kernel', headless: true, androidBackendPolicy: 'permissive' },
    });
    const webgpu = new WebGPURenderer({
      canvas: headlessCanvas(),
      forgeax: { mode: 'direct-kernel', headless: true, androidBackendPolicy: 'conservative' },
    });

    expect(webgl.androidBackendPolicy).toBe('permissive');
    expect(webgpu.androidBackendPolicy).toBe('conservative');

    void webgl.dispose();
    void webgpu.dispose();
  });

  it('syncs backend.isWebGPUBackend, isWebGLBackend, and graphicsApi from native kernel stats', async () => {
    const cases: readonly {
      readonly backendName: string;
      readonly expectedWebGPU: boolean;
      readonly expectedApi: string;
    }[] = [
      { backendName: 'Vulkan', expectedWebGPU: true, expectedApi: 'Vulkan' },
      { backendName: 'Metal', expectedWebGPU: true, expectedApi: 'Metal' },
      { backendName: 'Dx12', expectedWebGPU: true, expectedApi: 'DX12' },
      { backendName: 'Gl', expectedWebGPU: false, expectedApi: 'OpenGL' },
    ];
    for (const entry of cases) {
      const renderer = new WebGPURenderer({
        canvas: headlessCanvas(),
        forgeax: {
          mode: 'direct-kernel',
          headless: true,
          kernel: createMockNativeKernel(entry.backendName),
        },
      });
      await renderer.init();
      expect(renderer.backend.isWebGPUBackend).toBe(entry.expectedWebGPU);
      expect(renderer.backend.isWebGLBackend).toBe(!entry.expectedWebGPU);
      expect(renderer.backend.graphicsApi).toBe(entry.expectedApi);
      expect(renderer.backend.device?.limits.maxTextureArrayLayers).toBe(2048);
      await expect(renderer.backend.device?.queue.onSubmittedWorkDone()).resolves.toBeUndefined();
      await renderer.dispose();
    }
  });
});
