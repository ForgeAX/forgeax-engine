import { err, ok } from '@forgeax/engine-types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  ensureKernelModuleReady: vi.fn(),
  createKernelRenderHostForCanvas: vi.fn(),
  createKernelRenderHost: vi.fn(),
  installDefaultAssetDecoders: vi.fn(),
}));

vi.mock('@forgeax/engine-render-kernel', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@forgeax/engine-render-kernel')>();
  return {
    ...actual,
    ensureKernelModuleReady: mocks.ensureKernelModuleReady,
  };
});

vi.mock('@forgeax/engine-render/kernel', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@forgeax/engine-render/kernel')>();
  return {
    ...actual,
    createKernelRenderHost: mocks.createKernelRenderHost,
  };
});

vi.mock('../kernel-canvas-host', () => ({
  createKernelRenderHostForCanvas: mocks.createKernelRenderHostForCanvas,
}));

vi.mock('../asset-contributions', () => ({
  installDefaultAssetDecoders: mocks.installDefaultAssetDecoders,
}));

import { createKernelRenderer } from '../createKernelRenderer';

function makeOwnedHost(backend: 'webgpu' | 'webgl2') {
  return {
    host: {
      renderWorld: vi.fn(),
      readbackTicket: vi.fn(),
      dispose: vi.fn(),
    },
    kernel: {
      backendKind: 'rust-wgpu-wasm' as const,
      supportsRg11b10ufloatRenderable: () => backend === 'webgpu',
      onSubmittedWorkDone: async () => {},
    },
    surfaceFormat: 'rgba8unorm' as GPUTextureFormat,
    deviceLost: new Promise(() => {}),
    onDeviceError: () => () => {},
    setSurfaceColorSpace: () => ok(true),
    enablePassTiming: () => false,
    deviceLimits: { maxStorageBuffersPerShaderStage: backend === 'webgpu' ? 8 : 0 },
    timestampPeriodNanoseconds: undefined,
    takeFrameTiming: undefined,
    captureKernelJournal: undefined,
    dispose: vi.fn(),
  };
}

function stubNavigator(navigator: unknown): void {
  vi.stubGlobal('navigator', navigator);
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.ensureKernelModuleReady.mockResolvedValue({
    createWasmWgpuKernelForCanvas: vi.fn(),
    kernelWasmMemory: vi.fn(),
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('createKernelRenderer single device decision per creation attempt', () => {
  it('makes one adapter probe on auto even with an observer when adapter responses change across calls', async () => {
    const responses: Array<object | null> = [null, { label: 'late-adapter' }];
    const requestAdapter = vi.fn(async () => responses.shift() ?? null);
    stubNavigator({
      userAgent: 'Mozilla/5.0 (Macintosh)',
      gpu: { requestAdapter },
    });

    const attempts: Array<{ backend: string; captureTwin?: boolean }> = [];
    mocks.createKernelRenderHostForCanvas.mockImplementation(async (_canvas, opts) => {
      attempts.push({ backend: opts.backend, captureTwin: opts.captureTwin });
      return ok(makeOwnedHost(opts.backend));
    });

    const withoutObserver = await createKernelRenderer(null, { renderBackend: 'auto' });
    expect(withoutObserver.ok).toBe(true);
    expect(requestAdapter).toHaveBeenCalledTimes(1);
    expect(attempts).toEqual([{ backend: 'webgl2', captureTwin: false }]);
    if (withoutObserver.ok) {
      expect(withoutObserver.value.backendKind).toBe('wgpu-webgl2');
      withoutObserver.value.dispose();
    }

    // Reset changing adapter sequence: call 1 returns null, call 2 would return an adapter.
    // Attaching an observer must NOT re-run primary selection or probe a second time.
    responses.splice(0, responses.length, null, { label: 'late-adapter' });
    requestAdapter.mockClear();
    attempts.length = 0;

    const deviceCreated = vi.fn();
    const withObserver = await createKernelRenderer(null, {
      renderBackend: 'auto',
      gpuDeviceObserver: { deviceCreated },
    });
    expect(withObserver.ok).toBe(true);
    expect(requestAdapter).toHaveBeenCalledTimes(1);
    expect(attempts).toEqual([{ backend: 'webgl2', captureTwin: false }]);
    if (withObserver.ok) {
      expect(withObserver.value.backendKind).toBe('wgpu-webgl2');
      expect(withObserver.value.ownedGpuDevice).toBeUndefined();
      expect(withObserver.value.kernelDeviceCaps).toMatchObject({
        backendKind: 'wgpu-webgl2',
        compute: false,
        storageBuffer: false,
      });
      expect(withObserver.value.backendSelection).toEqual({
        requested: 'auto',
        attempted: ['webgl2'],
        selected: 'wgpu-webgl2',
        reason: 'auto-webgpu-adapter-unavailable',
        fallbackReason: 'auto-webgpu-adapter-unavailable',
        qualityLoss: ['compute', 'storage-buffer', 'rgba16float-renderable'],
      });
      withObserver.value.dispose();
    }
  });

  it('keeps one adapter probe on auto WebGPU with an observer when a second call would return null', async () => {
    const responses: Array<object | null> = [{ label: 'primary-adapter' }, null];
    const requestAdapter = vi.fn(async () => responses.shift() ?? null);
    stubNavigator({
      userAgent: 'Mozilla/5.0 (Macintosh)',
      gpu: { requestAdapter },
    });

    const fakeDevice = { label: 'owned-webgpu' } as unknown as GPUDevice;
    const attempts: Array<{ backend: string; captureTwin?: boolean }> = [];
    mocks.createKernelRenderHostForCanvas.mockImplementation(async (_canvas, opts) => {
      attempts.push({ backend: opts.backend, captureTwin: opts.captureTwin });
      await opts.gpuDeviceObserver?.deviceCreated(fakeDevice);
      return ok(makeOwnedHost(opts.backend));
    });

    const observed: GPUDevice[] = [];
    const created = await createKernelRenderer(null, {
      renderBackend: 'auto',
      gpuDeviceObserver: {
        deviceCreated(device) {
          observed.push(device);
        },
      },
    });
    expect(created.ok).toBe(true);
    expect(requestAdapter).toHaveBeenCalledTimes(1);
    expect(attempts).toEqual([{ backend: 'webgpu', captureTwin: false }]);
    expect(observed).toEqual([fakeDevice]);
    if (created.ok) {
      expect(created.value.backendKind).toBe('webgpu');
      expect(created.value.ownedGpuDevice).toBe(fakeDevice);
      expect(created.value.backendSelection).toEqual({
        requested: 'auto',
        attempted: ['webgpu'],
        selected: 'webgpu',
        reason: 'auto-webgpu-adapter-available',
      });
      created.value.dispose();
    }
  });

  it('separates explicit WebGL2 diagnostic twin probing from backend selection and never promotes the backend', async () => {
    const requestAdapter = vi.fn(async () => ({ label: 'twin-adapter' }));
    stubNavigator({
      userAgent: 'Mozilla/5.0 (Macintosh)',
      gpu: { requestAdapter },
    });

    const attempts: Array<{ backend: string; captureTwin?: boolean }> = [];
    const twinDevice = { label: 'diagnostic-twin-gpu' } as unknown as GPUDevice;
    mocks.createKernelRenderHostForCanvas.mockImplementation(async (_canvas, opts) => {
      attempts.push({ backend: opts.backend, captureTwin: opts.captureTwin });
      if (opts.backend === 'webgl2' && opts.captureTwin) {
        await opts.gpuDeviceObserver?.deviceCreated(twinDevice);
      }
      return ok(makeOwnedHost(opts.backend));
    });

    const noObserver = await createKernelRenderer(null, { renderBackend: 'webgl2' });
    expect(noObserver.ok).toBe(true);
    expect(requestAdapter).not.toHaveBeenCalled();
    expect(attempts).toEqual([{ backend: 'webgl2', captureTwin: false }]);
    if (noObserver.ok) noObserver.value.dispose();

    attempts.length = 0;
    const observed: GPUDevice[] = [];
    const withObserver = await createKernelRenderer(null, {
      renderBackend: 'webgl2',
      gpuDeviceObserver: {
        deviceCreated(device) {
          observed.push(device);
        },
      },
    });
    expect(withObserver.ok).toBe(true);
    // Explicit WebGL2 did 0 primary probes and 1 separate diagnostic twin probe.
    expect(requestAdapter).toHaveBeenCalledTimes(1);
    expect(attempts).toEqual([{ backend: 'webgl2', captureTwin: true }]);
    expect(observed).toEqual([twinDevice]);
    if (withObserver.ok) {
      // Diagnostic twin MUST NOT promote rendering backend or expose ownedGpuDevice.
      expect(withObserver.value.backendKind).toBe('wgpu-webgl2');
      expect(withObserver.value.ownedGpuDevice).toBeUndefined();
      expect(withObserver.value.kernelDeviceCaps).toMatchObject({
        backendKind: 'wgpu-webgl2',
        compute: false,
        storageBuffer: false,
      });
      expect(withObserver.value.backendSelection).toEqual({
        requested: 'webgl2',
        attempted: ['webgl2'],
        selected: 'wgpu-webgl2',
        reason: 'explicit-webgl2',
        qualityLoss: ['compute', 'storage-buffer', 'rgba16float-renderable'],
      });
      withObserver.value.dispose();
    }
  });

  it('enforces Android policy rejection with one adapter probe and never spawns a twin on Android', async () => {
    const requestAdapter = vi.fn(async () => ({
      isFallbackAdapter: false,
      info: {
        vendor: 'qualcomm',
        architecture: 'adreno',
        device: 'Adreno 610',
        description: 'Adreno 610',
      },
    }));
    stubNavigator({
      userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome/126.0 Mobile',
      gpu: { requestAdapter },
    });

    const attempts: Array<{ backend: string; captureTwin?: boolean }> = [];
    mocks.createKernelRenderHostForCanvas.mockImplementation(async (_canvas, opts) => {
      attempts.push({ backend: opts.backend, captureTwin: opts.captureTwin });
      return ok(makeOwnedHost(opts.backend));
    });

    const autoAndroid = await createKernelRenderer(null, {
      renderBackend: 'auto',
      androidBackendPolicy: 'conservative',
      gpuDeviceObserver: { deviceCreated: vi.fn() },
    });
    expect(autoAndroid.ok).toBe(true);
    expect(requestAdapter).toHaveBeenCalledTimes(1);
    expect(attempts).toEqual([{ backend: 'webgl2', captureTwin: false }]);
    if (autoAndroid.ok) {
      expect(autoAndroid.value.backendKind).toBe('wgpu-webgl2');
      expect(autoAndroid.value.backendSelection).toEqual({
        requested: 'auto',
        attempted: ['webgl2'],
        selected: 'wgpu-webgl2',
        reason: 'auto-android-webgl2:gpu-known-broken-vulkan',
        fallbackReason: 'auto-android-webgl2:gpu-known-broken-vulkan',
        qualityLoss: ['compute', 'storage-buffer', 'rgba16float-renderable'],
      });
      autoAndroid.value.dispose();
    }

    // Explicit WebGL2 on Android with observer: 0 adapter probes, no twin.
    requestAdapter.mockClear();
    attempts.length = 0;
    const explicitAndroid = await createKernelRenderer(null, {
      renderBackend: 'webgl2',
      gpuDeviceObserver: { deviceCreated: vi.fn() },
    });
    expect(explicitAndroid.ok).toBe(true);
    expect(requestAdapter).not.toHaveBeenCalled();
    expect(attempts).toEqual([{ backend: 'webgl2', captureTwin: false }]);
    if (explicitAndroid.ok) explicitAndroid.value.dispose();
  });

  it('selects WebGL2 without probing when navigator.gpu is absent', async () => {
    stubNavigator({ userAgent: 'Mozilla/5.0 (Macintosh)' });
    const attempts: Array<{ backend: string; captureTwin?: boolean }> = [];
    mocks.createKernelRenderHostForCanvas.mockImplementation(async (_canvas, opts) => {
      attempts.push({ backend: opts.backend, captureTwin: opts.captureTwin });
      return ok(makeOwnedHost(opts.backend));
    });

    const created = await createKernelRenderer(null, {
      renderBackend: 'auto',
      gpuDeviceObserver: { deviceCreated: vi.fn() },
    });
    expect(created.ok).toBe(true);
    expect(attempts).toEqual([{ backend: 'webgl2', captureTwin: false }]);
    if (created.ok) {
      expect(created.value.backendSelection).toEqual({
        requested: 'auto',
        attempted: ['webgl2'],
        selected: 'wgpu-webgl2',
        reason: 'auto-webgpu-unavailable',
        fallbackReason: 'auto-webgpu-unavailable',
        qualityLoss: ['compute', 'storage-buffer', 'rgba16float-renderable'],
      });
      created.value.dispose();
    }
  });

  it('preserves explicit failure for renderBackend: webgpu without falling back to WebGL2', async () => {
    const requestAdapter = vi.fn();
    stubNavigator({
      userAgent: 'Mozilla/5.0 (Macintosh)',
      gpu: { requestAdapter },
    });

    const attempts: string[] = [];
    mocks.createKernelRenderHostForCanvas.mockImplementation(async (_canvas, opts) => {
      attempts.push(opts.backend);
      return err({
        code: 'kernel-surface-unavailable',
        message: 'WebGPU adapter unavailable',
        hint: 'kernel-wgpu-adapter-unavailable:none',
      });
    });

    const created = await createKernelRenderer(null, {
      renderBackend: 'webgpu',
      gpuDeviceObserver: { deviceCreated: vi.fn() },
    });
    expect(created.ok).toBe(false);
    expect(requestAdapter).not.toHaveBeenCalled();
    expect(attempts).toEqual(['webgpu']);
    if (!created.ok) {
      expect(created.error.message).toContain('WebGPU adapter unavailable');
    }
  });

  it('retries on WebGL2 only before canvas binding, without probing a twin, and reports actual fallback facts', async () => {
    const requestAdapter = vi.fn(async () => ({ label: 'primary-adapter' }));
    stubNavigator({
      userAgent: 'Mozilla/5.0 (Macintosh)',
      gpu: { requestAdapter },
    });

    const attempts: Array<{ backend: string; captureTwin?: boolean }> = [];
    mocks.createKernelRenderHostForCanvas.mockImplementation(async (_canvas, opts) => {
      attempts.push({ backend: opts.backend, captureTwin: opts.captureTwin });
      if (opts.backend === 'webgpu') {
        return err({
          code: 'kernel-surface-unavailable',
          message: 'device request rejected',
          hint: 'kernel-wgpu-device-unavailable:limits',
        });
      }
      return ok(makeOwnedHost('webgl2'));
    });

    const retried = await createKernelRenderer(null, {
      renderBackend: 'auto',
      gpuDeviceObserver: { deviceCreated: vi.fn() },
    });
    expect(retried.ok).toBe(true);
    expect(requestAdapter).toHaveBeenCalledTimes(1);
    expect(attempts).toEqual([
      { backend: 'webgpu', captureTwin: false },
      { backend: 'webgl2', captureTwin: false },
    ]);
    if (retried.ok) {
      expect(retried.value.backendKind).toBe('wgpu-webgl2');
      expect(retried.value.ownedGpuDevice).toBeUndefined();
      expect(retried.value.backendSelection).toEqual({
        requested: 'auto',
        attempted: ['webgpu', 'webgl2'],
        selected: 'wgpu-webgl2',
        reason: 'auto-webgpu-retry-webgl2',
        fallbackReason: 'kernel-wgpu-device-unavailable:limits',
        qualityLoss: ['compute', 'storage-buffer', 'rgba16float-renderable'],
      });
      retried.value.dispose();
    }

    // Past the canvas-binding boundary: surface error must NOT fall back to WebGL2.
    requestAdapter.mockClear();
    attempts.length = 0;
    mocks.createKernelRenderHostForCanvas.mockImplementation(async (_canvas, opts) => {
      attempts.push({ backend: opts.backend, captureTwin: opts.captureTwin });
      return err({
        code: 'kernel-surface-unavailable',
        message: 'surface configure failed',
        hint: 'kernel-wgpu-surface-unavailable:already-bound',
      });
    });

    const postBindFailure = await createKernelRenderer(null, {
      renderBackend: 'auto',
      gpuDeviceObserver: { deviceCreated: vi.fn() },
    });
    expect(postBindFailure.ok).toBe(false);
    expect(requestAdapter).toHaveBeenCalledTimes(1);
    expect(attempts).toEqual([{ backend: 'webgpu', captureTwin: false }]);
  });
  it('presents to native swapchain (headless: false) when explicit kernel has a canvas and stays headless when canvas is null', async () => {
    const observedHeadless: boolean[] = [];
    mocks.createKernelRenderHost.mockImplementation((_kernel, opts) => {
      observedHeadless.push(Boolean(opts?.headless));
      return ok({
        renderWorld: vi.fn(),
        readbackTicket: vi.fn(),
        dispose: vi.fn(),
      });
    });
    const stubKernel = {
      backendKind: 'native-cabi' as const,
      supportsRg11b10ufloatRenderable: () => true,
      onSubmittedWorkDone: async () => {},
    } as unknown as NonNullable<Parameters<typeof createKernelRenderer>[1]>['kernel'];

    const headlessRes = await createKernelRenderer(null, {
      kernel: stubKernel,
      outputFormat: 'rgba8unorm',
    });
    expect(headlessRes.ok).toBe(true);
    if (headlessRes.ok) {
      expect(headlessRes.value.headless).toBe(true);
      headlessRes.value.dispose();
    }

    const windowedRes = await createKernelRenderer(
      { width: 2316, height: 1032 } as unknown as Parameters<typeof createKernelRenderer>[0],
      {
        kernel: stubKernel,
        outputFormat: 'rgba8unorm',
      },
    );
    expect(windowedRes.ok).toBe(true);
    if (windowedRes.ok) {
      expect(windowedRes.value.headless).toBe(false);
      expect(windowedRes.value.width).toBe(2316);
      expect(windowedRes.value.height).toBe(1032);
      windowedRes.value.dispose();
    }
    expect(observedHeadless).toEqual([true, false]);
  });
});
