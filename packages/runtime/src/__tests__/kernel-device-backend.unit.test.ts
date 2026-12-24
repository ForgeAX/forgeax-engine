import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  mayRetryKernelOnWebGl2,
  resolveKernelDeviceBackend,
  resolveWebGl2ObserverTwinAllowed,
  selectKernelDeviceBackend,
} from '../kernel-device-backend';

function stubNavigator(navigator: unknown): void {
  vi.stubGlobal('navigator', navigator);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('selectKernelDeviceBackend', () => {
  it('returns an explicit preference without probing the host', async () => {
    const requestAdapter = vi.fn();
    stubNavigator({ userAgent: 'Mozilla/5.0 (Macintosh)', gpu: { requestAdapter } });
    expect(await selectKernelDeviceBackend({ renderBackend: 'webgl2' })).toBe('webgl2');
    expect(await selectKernelDeviceBackend({ renderBackend: 'webgpu' })).toBe('webgpu');
    expect(requestAdapter).not.toHaveBeenCalled();
  });

  it('takes WebGPU on a desktop host that grants an adapter', async () => {
    stubNavigator({
      userAgent: 'Mozilla/5.0 (Macintosh)',
      gpu: { requestAdapter: async () => ({}) },
    });
    expect(await selectKernelDeviceBackend()).toBe('webgpu');
  });

  it('takes WebGL2 without navigator.gpu or without an adapter', async () => {
    stubNavigator({ userAgent: 'Mozilla/5.0 (Macintosh)' });
    expect(await selectKernelDeviceBackend()).toBe('webgl2');
    stubNavigator({
      userAgent: 'Mozilla/5.0 (Macintosh)',
      gpu: { requestAdapter: async () => null },
    });
    expect(await selectKernelDeviceBackend()).toBe('webgl2');
  });

  it('applies the Android policy: a host whose adapter probe fails gets WebGL2', async () => {
    stubNavigator({
      userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome/126.0 Mobile',
      gpu: { requestAdapter: async () => null },
    });
    expect(await selectKernelDeviceBackend({ androidBackendPolicy: 'conservative' })).toBe(
      'webgl2',
    );
  });
});

describe('resolveKernelDeviceBackend and resolveWebGl2ObserverTwinAllowed', () => {
  it('reuses primary auto adapter evidence without a second requestAdapter call', async () => {
    const requestAdapter = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({});
    stubNavigator({
      userAgent: 'Mozilla/5.0 (Macintosh)',
      gpu: { requestAdapter },
    });

    const decision = await resolveKernelDeviceBackend({ renderBackend: 'auto' });
    expect(decision).toEqual({
      requested: 'auto',
      backend: 'webgl2',
      reason: 'auto-webgpu-adapter-unavailable',
      isAndroidHost: false,
      webgpuAdapterProbed: false,
    });
    expect(await resolveWebGl2ObserverTwinAllowed(decision, 'webgl2', false)).toBe(false);
    expect(requestAdapter).toHaveBeenCalledTimes(1);
  });

  it('probes once for a diagnostic twin only on explicit non-Android WebGL2 and never after WebGPU failure', async () => {
    const requestAdapter = vi.fn(async () => ({}));
    stubNavigator({
      userAgent: 'Mozilla/5.0 (Macintosh)',
      gpu: { requestAdapter },
    });

    const explicitWebGl2 = await resolveKernelDeviceBackend({ renderBackend: 'webgl2' });
    expect(requestAdapter).not.toHaveBeenCalled();
    expect(await resolveWebGl2ObserverTwinAllowed(explicitWebGl2, 'webgl2', false)).toBe(true);
    expect(requestAdapter).toHaveBeenCalledTimes(1);

    requestAdapter.mockClear();
    const autoWebGpu = await resolveKernelDeviceBackend({ renderBackend: 'auto' });
    expect(autoWebGpu.backend).toBe('webgpu');
    expect(requestAdapter).toHaveBeenCalledTimes(1);
    // After a failed WebGPU creation retries on WebGL2, twin probing is disallowed.
    expect(await resolveWebGl2ObserverTwinAllowed(autoWebGpu, 'webgl2', true)).toBe(false);
    expect(requestAdapter).toHaveBeenCalledTimes(1);
  });

  it('never enables or probes a diagnostic twin on Android', async () => {
    const requestAdapter = vi.fn(async () => ({}));
    stubNavigator({
      userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome/126.0 Mobile',
      gpu: { requestAdapter },
    });

    const explicitWebGl2 = await resolveKernelDeviceBackend({ renderBackend: 'webgl2' });
    expect(await resolveWebGl2ObserverTwinAllowed(explicitWebGl2, 'webgl2', false)).toBe(false);
    expect(requestAdapter).not.toHaveBeenCalled();
  });
});

describe('mayRetryKernelOnWebGl2', () => {
  it('retries only an automatic WebGPU attempt that failed before binding the canvas', () => {
    const device = 'kernel-wgpu-device-unavailable:limits';
    expect(mayRetryKernelOnWebGl2(undefined, 'webgpu', device)).toBe(true);
    expect(mayRetryKernelOnWebGl2('auto', 'webgpu', 'kernel-wgpu-adapter-unavailable:none')).toBe(
      true,
    );
    expect(mayRetryKernelOnWebGl2('webgpu', 'webgpu', device)).toBe(false);
    expect(mayRetryKernelOnWebGl2('auto', 'webgl2', device)).toBe(false);
    expect(mayRetryKernelOnWebGl2('auto', 'webgpu', 'kernel-wgpu-surface-unavailable:x')).toBe(
      false,
    );
  });
});
