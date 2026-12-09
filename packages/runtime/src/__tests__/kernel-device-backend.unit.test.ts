import { afterEach, describe, expect, it, vi } from 'vitest';
import { mayRetryKernelOnWebGl2, selectKernelDeviceBackend } from '../kernel-device-backend';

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
