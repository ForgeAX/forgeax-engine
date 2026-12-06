import { RAY_QUERY_FEATURE } from '@forgeax/engine-rhi';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NativeBinding, NativeDevice, NativeWindowBinding } from '../binding';
import { NativeGPU, NativeGPUDevice } from '../gpu';
import { bindNativeWindow } from '../index';
import { NativeGPUTexture } from '../objects';

const ADDON_ENV = 'FORGEAX_RHI_WGPU_NATIVE_ADDON';

describe('rhi-wgpu-native without a built addon', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('reports adapter-unavailable from every entry, never a throw', async () => {
    vi.stubEnv(ADDON_ENV, '/nonexistent/forgeax-rhi-wgpu-native.node');
    vi.resetModules();
    const native = await import('../index');

    const gpu = native.createGpu();
    expect(gpu.ok).toBe(false);
    if (!gpu.ok) expect(gpu.error.code).toBe('adapter-unavailable');

    const window = native.createNativeWindow({ width: 320, height: 180 });
    expect(window.ok).toBe(false);
    if (!window.ok) expect(window.error.code).toBe('adapter-unavailable');

    const installed = native.installNavigatorGpu();
    expect(installed.ok).toBe(false);
    if (!installed.ok) expect(installed.error.code).toBe('adapter-unavailable');

    const adapter = await native.rhi.requestAdapter();
    expect(adapter.ok).toBe(false);
    if (!adapter.ok) expect(adapter.error.code).toBe('adapter-unavailable');

    expect(native.nativeWgpuVersion()).toBeNull();
  });
});

describe('NativeGPU hidden features', () => {
  const adapterFeatures = ['timestamp-query', RAY_QUERY_FEATURE];
  const binding = {
    wgpuVersion: () => '30.0.1',
    requestAdapter: () => ({
      features: () => adapterFeatures,
      limits: () => '{}',
      info: () => JSON.stringify({ vendor: 'test', architecture: '', device: '', description: '' }),
      requestDevice: () => {
        throw new Error('not exercised');
      },
    }),
  } as unknown as NativeBinding;

  it('withholds a hidden feature from the adapter feature set', async () => {
    const open = await new NativeGPU(binding).requestAdapter();
    expect(open?.features.has(RAY_QUERY_FEATURE)).toBe(true);

    const hidden = await new NativeGPU(binding, new Set([RAY_QUERY_FEATURE])).requestAdapter();
    expect(hidden?.features.has(RAY_QUERY_FEATURE)).toBe(false);
    expect(hidden?.features.has('timestamp-query')).toBe(true);
  });
});

describe('NativeGPU objects in descriptor snapshots', () => {
  it('expose no enumerable device graph, like W3C GPU objects', async () => {
    let nextId = 1;
    const nativeDevice = new Proxy(
      { features: () => [], limits: () => '{}', drainErrors: () => '[]', lostInfo: () => null },
      {
        get: (target, name) =>
          name in target ? target[name as keyof typeof target] : () => nextId++,
      },
    );
    const binding = {
      wgpuVersion: () => '30.0.1',
      requestAdapter: () => ({
        features: () => [],
        limits: () => '{}',
        info: () => JSON.stringify({ vendor: '', architecture: '', device: '', description: '' }),
        requestDevice: () => nativeDevice,
      }),
    } as unknown as NativeBinding;
    const adapter = await new NativeGPU(binding).requestAdapter();
    const device = await adapter?.requestDevice();
    if (device === undefined) throw new Error('mock adapter yields a device');
    const module = device.createShaderModule({ code: '' });
    const snapshot = JSON.stringify({ compute: { module, entryPoint: 'main' }, device });
    expect(JSON.parse(snapshot)).toEqual({
      compute: { module: {}, entryPoint: 'main' },
      device: {},
    });

    // RHI Debug collects handle ids with an Object.values walk over recorded events.
    const texture = device.createTexture({ size: [1, 1], format: 'rgba8unorm', usage: 0x10 });
    const event = { desc: { colorAttachments: [{ view: texture.createView() }] }, device };
    const visited = new Set<object>();
    const walk = (value: unknown): void => {
      if (value === null || typeof value !== 'object') return;
      expect(visited.has(value)).toBe(false);
      visited.add(value);
      for (const entry of Object.values(value)) walk(entry);
    };
    walk(event);
  });
});

it('retires native views with their presented texture even while JavaScript retains them', () => {
  let nextViewId = 2;
  const release = vi.fn();
  const native = {
    features: () => [],
    limits: () => '{}',
    createView: () => nextViewId++,
    textureDestroy: vi.fn(),
    drainErrors: () => '[]',
    lostInfo: () => null,
    release,
  } as unknown as NativeDevice;
  const device = new NativeGPUDevice(native, {} as GPUAdapterInfo, undefined);
  const texture = new NativeGPUTexture(
    device,
    { size: [1, 1], format: 'bgra8unorm', usage: 0x10 },
    1,
  );
  const views = [texture.createView(), texture.createView({ label: 'second view' })];

  expect(release).not.toHaveBeenCalled();
  texture.expire();
  texture.expire();
  expect(release.mock.calls).toEqual([...views.map((view) => [view.nativeId]), [texture.nativeId]]);
  expect(() => texture.createView()).toThrow(/expired/);
});

describe('NativeGPUDevice async waiter dispatch', () => {
  it('resolves work-done and map waiters through setPollWake and aborts on unmap or destroy', async () => {
    let wake: (() => void) | undefined;
    let nextWaiterId = 1;
    let drained: Array<{ id: number; error: string | null }> = [];
    const bufferUnmap = vi.fn();
    const native = {
      features: () => [],
      limits: () => '{}',
      drainErrors: () => '[]',
      lostInfo: () => null,
      release: vi.fn(),
      destroy: vi.fn(),
      createBuffer: () => 7,
      bufferUnmap,
      setPollWake: (cb: () => void) => {
        wake = cb;
      },
      queueWorkDoneAsync: () => nextWaiterId++,
      bufferMapAsync: () => nextWaiterId++,
      drainCompletedWaiters: () => {
        const out = drained;
        drained = [];
        return out;
      },
    } as unknown as NativeDevice;

    const device = new NativeGPUDevice(native, {} as GPUAdapterInfo, undefined);
    const triggerWake = wake as (() => void) | undefined;
    expect(triggerWake).toBeDefined();

    const w1 = device.queue.onSubmittedWorkDone();
    const buf = device.createBuffer({ size: 16, usage: 0x0001 | 0x0008 });
    const m1 = buf.mapAsync(0x0001);
    const w2 = device.queue.onSubmittedWorkDone();

    drained = [
      { id: 1, error: null },
      { id: 2, error: null },
    ];
    triggerWake?.();
    await expect(w1).resolves.toBeUndefined();
    await expect(m1).resolves.toBeUndefined();
    expect(buf.mapState).toBe('mapped');
    buf.unmap();
    expect(bufferUnmap).toHaveBeenCalledWith(7);

    // Unmapping while a mapAsync is still pending rejects the waiter immediately.
    const m2 = buf.mapAsync(0x0001);
    buf.unmap();
    await expect(m2).rejects.toThrow(/unmapped/i);

    // Destroying the device resolves remaining work-done waiters cleanly.
    device.destroy();
    await expect(w2).resolves.toBeUndefined();
  });
});

describe('NativeWindow fullscreen control', () => {
  it('toggles fullscreen through the native binding and reflects fullscreen facts', () => {
    let fullscreen = false;
    const binding = {
      requestAdapter: () => null,
      preferredFormat: () => 'bgra8unorm',
      supportedAlphaModes: () => ['opaque'],
      configure: vi.fn(),
      acquireTexture: vi.fn(),
      present: vi.fn(),
      unconfigure: vi.fn(),
      facts: () =>
        JSON.stringify({ width: 1920, height: 1080, scaleFactor: 1, visible: true, fullscreen }),
      resize: vi.fn(),
      requestRedraw: vi.fn(),
      setPointerLock: () => false,
      setFullscreen: (next: boolean) => {
        fullscreen = next;
        return fullscreen;
      },
      gamepads: () => 'null',
      setImeArea: () => 0,
      pollEvents: () => '[]',
      close: vi.fn(),
    } as unknown as NativeWindowBinding;

    const win = bindNativeWindow(binding);
    expect(win.facts().unwrap().fullscreen).toBe(false);
    expect(win.setFullscreen(true).unwrap()).toBe(true);
    expect(win.facts().unwrap().fullscreen).toBe(true);
    expect(win.setFullscreen(false).unwrap()).toBe(false);
    expect(win.facts().unwrap().fullscreen).toBe(false);
  });

  it('returns an explicit unavailable Result when an older addon lacks setFullscreen', () => {
    const binding = {
      requestAdapter: () => null,
      preferredFormat: () => 'bgra8unorm',
      supportedAlphaModes: () => ['opaque'],
      configure: vi.fn(),
      acquireTexture: vi.fn(),
      present: vi.fn(),
      unconfigure: vi.fn(),
      facts: () => JSON.stringify({ width: 1280, height: 720, scaleFactor: 1, visible: true }),
      resize: vi.fn(),
      requestRedraw: vi.fn(),
      setPointerLock: () => false,
      gamepads: () => 'null',
      setImeArea: () => 0,
      pollEvents: () => '[]',
      close: vi.fn(),
    } as unknown as NativeWindowBinding;

    const win = bindNativeWindow(binding);
    const result = win.setFullscreen(true);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('rhi-not-available');
  });
});
