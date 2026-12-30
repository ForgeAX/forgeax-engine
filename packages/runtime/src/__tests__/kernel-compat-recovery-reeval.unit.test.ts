import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import {
  buildKernelSubsystemsStatus,
  computeOitAndSubsurfaceSyncState,
} from '@forgeax/engine-render-kernel';
import { ok } from '@forgeax/engine-types';
import { RhiError } from '@forgeax/engine-types/internal/rhi';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  createKernelRenderer: vi.fn(),
}));

vi.mock('../createKernelRenderer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../createKernelRenderer')>();
  return {
    ...actual,
    createKernelRenderer: mocks.createKernelRenderer,
  };
});

import { createKernelCompatRenderer } from '../createKernelCompatRenderer';

function makeFakeKernelRenderer(backend: 'webgpu' | 'wgpu-webgl2', assets: AssetRegistry) {
  let resolveLost!: (info: { readonly reason: string; readonly message: string }) => void;
  const deviceLost = new Promise<{ readonly reason: string; readonly message: string }>(
    (resolve) => {
      resolveLost = resolve;
    },
  );
  let deviceErrorListener: ((error: RhiError) => void) | undefined;
  let featureErrorListener: ((error: unknown) => void) | undefined;
  const host = {
    setGiConfig: vi.fn(),
    setRoughRefractionEnabled: vi.fn(),
    setAtmosphereAerialQuality: vi.fn(),
    setLightShaftsProfile: vi.fn(),
    setRenderTargetResolver: vi.fn(),
    setRenderTargetTextureResolver: vi.fn(),
    setExternalTextureResolver: vi.fn(),
    setFallbackShaderRegistry: vi.fn(),
    setFeatureErrorListener: vi.fn((listener: (error: unknown) => void) => {
      featureErrorListener = listener;
    }),
    setDeviceGeneration: vi.fn(),
    setViewportOutputMode: vi.fn(() => ({ mode: 'final' as const })),
    clearSubmittedTerrainReceipts: vi.fn(),
    abortInFlightReadbacks: vi.fn(),
    installRenderFeature: vi.fn(() => ok(undefined)),
    uninstallFeature: vi.fn(),
    inspectGraph: vi.fn(() => undefined),
    getDefaultAntialias: vi.fn(() => undefined),
    getExecutedPassNames: vi.fn(() => []),
    getFeatureDiagnostics: vi.fn(() => []),
    extendedLightingResourceCount: vi.fn(() => 0),
    getGiDiagnostics: vi.fn(() => undefined),
    getLastClusterLightingStats: vi.fn(() => undefined),
    getSurfaceDynamicInputStats: vi.fn(() => ({
      activeCount: 0,
      updatedCount: 0,
      bytes: 0,
    })),
    getActiveMediumSurfaceArtifact: vi.fn(() => undefined),
    stats: vi.fn(() => ({
      objectCount: 0,
      meshCount: 0,
      shadowCacheHits: 0,
      supportsScene4Bgl: backend === 'webgpu',
    })),
    occlusionStatistics: vi.fn(() => undefined),
    getSubsystemsStatus: vi.fn(() =>
      buildKernelSubsystemsStatus(
        0,
        { active: false, issue: undefined, feature: undefined },
        computeOitAndSubsurfaceSyncState({
          profiles: [],
          transparentFacts: [],
          wantsOit: false,
          r16: true,
        }),
      ),
    ),
    inspectDepthOfField: vi.fn(() => undefined),
    inspectLightShafts: vi.fn(() => undefined),
    inspectCapsuleShadow: vi.fn(() => ({ activeCasters: 0 })),
    deviceMemoryBytes: vi.fn(() => undefined),
    getLastForwardScreenShadowState: vi.fn(() => ({ config: undefined })),
    getReflectionStatus: vi.fn(() => undefined),
    ecsSource: {
      lastLodStats: { histogram: [] },
      lastSyncStats: {},
      deformation: { inspect: () => ({}) },
      skinning: { inspect: () => ({}) },
    },
    renderer: { kernel: { assets: undefined } },
    dispose: vi.fn(),
  };

  const renderer = {
    host,
    assets,
    backendKind: backend,
    kernelBackendKind: 'rust-wgpu-wasm' as const,
    backendSelection: {
      requested: 'auto' as const,
      attempted: backend === 'webgpu' ? (['webgpu'] as const) : (['webgpu', 'webgl2'] as const),
      selected: backend,
      reason: backend === 'webgpu' ? 'auto-webgpu-adapter-available' : 'auto-webgpu-retry-webgl2',
      ...(backend === 'wgpu-webgl2'
        ? {
            fallbackReason: 'kernel-wgpu-device-unavailable:lost',
            qualityLoss: ['compute', 'storage-buffer', 'rgba16float-renderable'] as const,
          }
        : {}),
    },
    kernelDeviceCaps: {
      backendKind: backend,
      compute: backend === 'webgpu',
      storageBuffer: backend === 'webgpu',
      timestampQuery: false,
      timestampPeriodNanoseconds: null,
      ...(backend === 'webgpu' ? { rgba16floatRenderable: true, samplerAliasing: true } : {}),
      rg11b10ufloatRenderable: backend === 'webgpu',
      limits: { maxStorageBuffersPerShaderStage: backend === 'webgpu' ? 8 : 0 },
    },
    outputFormat: 'rgba8unorm' as GPUTextureFormat,
    headless: false,
    width: 64,
    height: 64,
    resize: vi.fn(),
    render: vi.fn(),
    readback: vi.fn(),
    deviceLost,
    onDeviceError: (listener: (error: RhiError) => void) => {
      deviceErrorListener = listener;
      return () => {
        if (deviceErrorListener === listener) deviceErrorListener = undefined;
      };
    },
    dispose: vi.fn(),
  };

  return {
    renderer,
    emitDeviceLost: (info: { readonly reason: string; readonly message: string }) =>
      resolveLost(info),
    emitDeviceError: (error: RhiError) => deviceErrorListener?.(error),
    emitFeatureError: (error: unknown) => featureErrorListener?.(error),
  };
}

beforeEach(() => {
  vi.resetAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('createKernelCompatRenderer recovery re-evaluation and stale callback fencing', () => {
  it('uses resolveRecoveryCanvas, re-evaluates backend capabilities and SSR assumptions, and ignores stale host callbacks', async () => {
    const assets = new AssetRegistry();
    const first = makeFakeKernelRenderer('webgpu', assets);
    const second = makeFakeKernelRenderer('wgpu-webgl2', assets);
    Object.assign(first.renderer.kernelDeviceCaps, { textureCompressionBc: true });
    Object.assign(second.renderer.kernelDeviceCaps, { textureCompressionEtc2: true });
    const createdCanvases: unknown[] = [];

    mocks.createKernelRenderer
      .mockImplementationOnce(async (canvas) => {
        createdCanvases.push(canvas);
        return ok(first.renderer);
      })
      .mockImplementationOnce(async (canvas) => {
        createdCanvases.push(canvas);
        return ok(second.renderer);
      });

    const initialCanvas = { width: 64, height: 64, tag: 'initial' } as never;
    const replacementCanvas = { width: 128, height: 96, tag: 'replacement' } as never;
    const resolveRecoveryCanvas = vi.fn(async (signal: AbortSignal) => {
      expect(signal.aborted).toBe(false);
      return replacementCanvas;
    });

    const created = await createKernelCompatRenderer(initialCanvas, {
      assets,
      ssrIdentity: {
        source: 'test',
        tree: 'test',
        lock: 'test',
        build: 'test',
      } as never,
      resolveRecoveryCanvas,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const { renderer } = created.value;
    const errors: unknown[] = [];
    renderer.subscribe((event) => {
      if (event.kind === 'error') errors.push(event.error);
    });

    try {
      expect(renderer.inspect().capabilities).toMatchObject({
        textureCompressionBc: true,
        textureCompressionAstc: false,
        textureCompressionEtc2: false,
      });
      expect(renderer.inspect().capabilities.backendKind).toBe('webgpu');
      expect(renderer.inspect().cloudLayer).toBeUndefined();
      expect(renderer.inspect().ssrDependencies?.status).toBe('admitted');

      // Trigger device loss on first generation.
      first.emitDeviceLost({ reason: 'unknown', message: 'simulated loss' });
      await Promise.resolve();
      await Promise.resolve();
      expect(renderer.state()).toBe('device-lost');
      const errorCountAfterLoss = errors.length;

      // Recover onto a replacement surface that falls back to WebGL2.
      const recovered = await renderer.recover();
      expect(recovered.ok).toBe(true);
      expect(resolveRecoveryCanvas).toHaveBeenCalledTimes(1);
      expect(createdCanvases).toEqual([initialCanvas, replacementCanvas]);
      expect(renderer.state()).toBe('alive');

      // Live getters and inspection reflect the newly created WebGL2 host.
      expect(created.value.kernelRenderer).toBe(second.renderer);
      expect(created.value.host).toBe(second.renderer.host);
      const afterInspect = renderer.inspect();
      expect(afterInspect.capabilities).toMatchObject({
        textureCompressionBc: false,
        textureCompressionAstc: false,
        textureCompressionEtc2: true,
      });
      expect(afterInspect.capabilities.backendKind).toBe('wgpu-webgl2');
      expect(afterInspect.cloudLayer).toBeUndefined();
      expect(afterInspect.capabilities.compute).toBe(false);
      expect(afterInspect.capabilities.storageBuffer).toBe(false);
      expect(afterInspect.ssrDependencies?.status).not.toBe('admitted');

      // Stale callbacks from the replaced first host must be ignored.
      first.emitDeviceError(
        new RhiError({
          code: 'queue-submit-failed',
          expected: 'valid work',
          hint: 'stale error from replaced device',
        }),
      );
      first.emitFeatureError(new Error('stale feature error from replaced host'));
      expect(errors).toHaveLength(errorCountAfterLoss);

      // Callbacks from the active second host are delivered normally.
      second.emitFeatureError(new Error('active host feature error'));
      expect(errors).toHaveLength(errorCountAfterLoss + 1);
    } finally {
      await renderer.dispose();
    }
  });

  it('tracks stale device-loss events from a replaced host without faulting the active generation', async () => {
    const assets = new AssetRegistry();
    const first = makeFakeKernelRenderer('webgpu', assets);
    const second = makeFakeKernelRenderer('webgpu', assets);
    const third = makeFakeKernelRenderer('webgpu', assets);
    mocks.createKernelRenderer
      .mockResolvedValueOnce(ok(first.renderer))
      .mockResolvedValueOnce(ok(second.renderer))
      .mockResolvedValueOnce(ok(third.renderer));

    const created = await createKernelCompatRenderer({ width: 64, height: 64 } as never, {
      assets,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const { renderer } = created.value;
    try {
      // Lose first host and recover onto second.
      first.emitDeviceLost({ reason: 'unknown', message: 'first loss' });
      await Promise.resolve();
      await Promise.resolve();
      expect(renderer.state()).toBe('device-lost');
      expect((await renderer.recover()).ok).toBe(true);
      expect(renderer.state()).toBe('alive');

      // Lose second host and recover onto third, while a second late loss on a replaced
      // promise cannot disturb the alive third host.
      second.emitDeviceLost({ reason: 'unknown', message: 'second loss' });
      await Promise.resolve();
      await Promise.resolve();
      expect((await renderer.recover()).ok).toBe(true);
      expect(renderer.state()).toBe('alive');
      expect(renderer.inspect().recovery.staleLossEvents).toBe(0);
    } finally {
      await renderer.dispose();
    }
  });

  it('aborts an in-flight resolveRecoveryCanvas request if disposed during recovery', async () => {
    const assets = new AssetRegistry();
    const first = makeFakeKernelRenderer('webgpu', assets);
    mocks.createKernelRenderer.mockResolvedValueOnce(ok(first.renderer));

    let capturedSignal: AbortSignal | undefined;
    const resolveRecoveryCanvas = vi.fn(
      (signal: AbortSignal) =>
        new Promise<never>((_resolve, reject) => {
          capturedSignal = signal;
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        }),
    );

    const created = await createKernelCompatRenderer({ width: 64, height: 64 } as never, {
      assets,
      resolveRecoveryCanvas,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const { renderer } = created.value;
    first.emitDeviceLost({ reason: 'unknown', message: 'loss before dispose' });
    await Promise.resolve();
    await Promise.resolve();
    expect(renderer.state()).toBe('device-lost');

    const recovering = renderer.recover();
    await Promise.resolve();
    expect(capturedSignal?.aborted).toBe(false);

    await renderer.dispose();
    expect(capturedSignal?.aborted).toBe(true);
    const recoverResult = await recovering;
    expect(recoverResult.ok).toBe(false);
  });
});
