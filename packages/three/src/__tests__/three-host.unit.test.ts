import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { requestAdapterFrom } from '../../../../scripts/test/webgpu-test-harness';
import { getGpuAdapterInfo } from '../host';
import { formatRhiAdapterInfo, THREE_HOST_ADAPTER_INFO } from '../host/internal';
import { getGpuAdapterInfo as getThreeGpuAdapterInfo } from '../host/three';

describe('thin Three Host abstraction (@forgeax/engine/three/host)', () => {
  it('host/three reads unmasked WebGL2 renderer and vendor via WEBGL_debug_renderer_info', async () => {
    const renderer = {
      getContext() {
        return {
          VENDOR: 0x1f00,
          RENDERER: 0x1f01,
          getExtension(name: string) {
            return name === 'WEBGL_debug_renderer_info'
              ? { UNMASKED_VENDOR_WEBGL: 0x9245, UNMASKED_RENDERER_WEBGL: 0x9246 }
              : null;
          },
          getParameter(pname: number) {
            if (pname === 0x9245) return 'Google Inc. (Apple)';
            if (pname === 0x9246) {
              return 'ANGLE (Apple, ANGLE Metal Renderer: Apple M4 Pro, Unspecified Version)';
            }
            return 'WebKit WebGL';
          },
        };
      },
    };
    const info = await getThreeGpuAdapterInfo(renderer);
    expect(info).toEqual({
      backend: 'webgl2',
      vendor: 'Google Inc. (Apple)',
      renderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M4 Pro, Unspecified Version)',
      architecture: '',
      isFallback: false,
    });
  });

  it('host/three falls back to VENDOR/RENDERER and classifies software rasterizers as fallback', async () => {
    const renderer = {
      getContext() {
        return {
          VENDOR: 0x1f00,
          RENDERER: 0x1f01,
          getExtension: () => null,
          getParameter(pname: number) {
            return pname === 0x1f00 ? 'Google Inc.' : 'Google SwiftShader';
          },
        };
      },
    };
    const info = await getThreeGpuAdapterInfo(renderer);
    expect(info).toEqual({
      backend: 'webgl2',
      vendor: 'Google Inc.',
      renderer: 'Google SwiftShader',
      architecture: '',
      isFallback: true,
    });
  });

  it('host/three never throws when getContext is missing or rejects', async () => {
    const throwingRenderer = {
      getContext() {
        throw new Error('no webgl context');
      },
    };
    expect(await getThreeGpuAdapterInfo(throwingRenderer)).toEqual({
      backend: 'unknown',
      vendor: '',
      renderer: '',
      architecture: '',
      isFallback: false,
    });
    expect(await getThreeGpuAdapterInfo(null)).toEqual({
      backend: 'unknown',
      vendor: '',
      renderer: '',
      architecture: '',
      isFallback: false,
    });
  });

  it('host/index reads ForgeAX renderer RHI adapter info without calling getContext()', async () => {
    let contextCalled = false;
    const forgeaxRenderer = {
      getContext() {
        contextCalled = true;
        throw new Error('WebGLRenderer.getContext is unsupported on ForgeAX');
      },
      async [THREE_HOST_ADAPTER_INFO]() {
        return formatRhiAdapterInfo('webgpu', {
          vendor: 'apple',
          architecture: 'metal-3',
          device: '',
          description: '',
          isFallbackAdapter: false,
        });
      },
    };
    const info = await getGpuAdapterInfo(forgeaxRenderer);
    expect(contextCalled).toBe(false);
    expect(info).toEqual({
      backend: 'webgpu',
      vendor: 'apple',
      renderer: 'apple metal-3',
      architecture: 'metal-3',
      isFallback: false,
    });
  });

  it('host/index falls back to WebGL2 path for vanilla Three.js renderers', async () => {
    const vanillaRenderer = {
      getContext() {
        return {
          VENDOR: 0x1f00,
          RENDERER: 0x1f01,
          getExtension: () => null,
          getParameter(pname: number) {
            return pname === 0x1f00 ? 'NVIDIA' : 'NVIDIA GeForce RTX 4090';
          },
        };
      },
    };
    const info = await getGpuAdapterInfo(vanillaRenderer);
    expect(info).toEqual({
      backend: 'webgl2',
      vendor: 'NVIDIA',
      renderer: 'NVIDIA GeForce RTX 4090',
      architecture: '',
      isFallback: false,
    });
  });

  it('formats RHI adapter info across discrete description, vendor+device, and fallback adapters', () => {
    expect(
      formatRhiAdapterInfo('wgpu-native', {
        vendor: 'nvidia',
        architecture: 'ada-lovelace',
        device: '0x2684',
        description: 'NVIDIA GeForce RTX 4090',
        isFallbackAdapter: false,
      }),
    ).toEqual({
      backend: 'wgpu-native',
      vendor: 'nvidia',
      renderer: 'NVIDIA GeForce RTX 4090',
      architecture: 'ada-lovelace',
      isFallback: false,
    });

    expect(
      formatRhiAdapterInfo('webgpu', {
        vendor: 'google',
        architecture: '',
        device: 'swiftshader',
        description: '',
        isFallbackAdapter: true,
      }),
    ).toEqual({
      backend: 'webgpu',
      vendor: 'google',
      renderer: 'google swiftshader',
      architecture: '',
      isFallback: true,
    });
  });

  it('rhi-webgpu projects GPUAdapter.info onto RhiAdapter.info and RhiDevice.adapterInfo', async () => {
    const adapterRes = await requestAdapterFrom({
      async requestAdapter() {
        return {
          features: new Set<GPUFeatureName>(),
          limits: {} as GPUSupportedLimits,
          info: {
            vendor: 'apple',
            architecture: 'metal-3',
            device: '',
            description: 'Apple M4 Pro',
          },
          isFallbackAdapter: false,
          async requestDevice() {
            return {
              features: new Set<GPUFeatureName>(),
              limits: {} as GPUSupportedLimits,
              lost: new Promise(() => {}),
              queue: {},
              createBuffer: () => ({}),
              createTexture: () => ({}),
              createSampler: () => ({}),
              createBindGroupLayout: () => ({}),
              createBindGroup: () => ({}),
              createPipelineLayout: () => ({}),
              createRenderPipeline: () => ({}),
              createShaderModule: () => ({}),
            };
          },
        };
      },
    });
    expect(adapterRes.ok).toBe(true);
    if (!adapterRes.ok) return;
    expect(adapterRes.value.info).toEqual({
      vendor: 'apple',
      architecture: 'metal-3',
      device: '',
      description: 'Apple M4 Pro',
      isFallbackAdapter: false,
    });
    const deviceRes = await adapterRes.value.requestDevice();
    expect(deviceRes.ok).toBe(true);
    if (!deviceRes.ok) return;
    expect(deviceRes.value.adapterInfo).toEqual(adapterRes.value.info);
  });

  it('built dist/host/three.mjs carries zero ForgeAX or Three.js runtime imports', () => {
    const builtPath = resolve(import.meta.dirname, '../../dist/host/three.mjs');
    const source = readFileSync(builtPath, 'utf8');
    expect(source).not.toMatch(/from\s+['"]@forgeax\//);
    expect(source).not.toMatch(/from\s+['"]three(?:\/|['"])/);
    expect(source).not.toMatch(/import\s*\(/);
  });
});
