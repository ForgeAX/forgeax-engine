import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import {
  Camera,
  CapsuleShadow,
  DEFAULT_STANDARD_PROFILE,
  DirectionalLight,
  Instances,
  PointLightShadow,
  perspective,
  SpotLight,
  setRenderAblation,
  TONEMAP_ACES_FILMIC,
  Visibility,
  VisibilityStateValue,
} from '@forgeax/engine-render';
import type { RhiDevice, RhiInstance } from '@forgeax/engine-rhi';
import { rhi as nullRhi } from '@forgeax/engine-rhi-null';
import { registerPropagateTransforms, Transform } from '@forgeax/engine-scene';
import { ok } from '@forgeax/engine-types';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';
import { createKernelRenderer } from '../createKernelRenderer';

function makeSceneWorld(assets?: AssetRegistry): World {
  const world = new World(assets === undefined ? undefined : { assets });
  registerPropagateTransforms(world);
  world.spawn(
    { component: Transform, data: { pos: [0, 1, 5] } },
    {
      component: Camera,
      data: {
        ...perspective({ fov: Math.PI / 4, aspect: 1 }),
        tonemap: TONEMAP_ACES_FILMIC,
        antialias: 1, // fxaa
      },
    },
  );
  world.spawn({
    component: DirectionalLight,
    data: { direction: [-0.4, -0.7, -0.5], color: [1, 1, 1], intensity: 1.5, castShadow: true },
  });
  world.spawn(
    { component: Transform, data: { pos: [2, 3, 2] } },
    { component: SpotLight, data: { color: [1, 1, 1], intensity: 2, castShadow: true } },
  );
  world.spawn(
    { component: Transform, data: { pos: [-2, 2, 1] } },
    { component: PointLightShadow, data: {} },
  );
  world.spawn(
    { component: Transform, data: { pos: [0, 0, 0] } },
    { component: CapsuleShadow, data: {} },
  );
  world.spawn(
    { component: Transform, data: { pos: [1, 0, 0] } },
    { component: Visibility, data: { state: VisibilityStateValue.hidden } },
  );
  world.update(1 / 60);
  return world;
}

function wrapRhiWithProbeSpy(base: RhiInstance): {
  readonly rhi: RhiInstance;
  readonly probeSpy: ReturnType<typeof vi.fn>;
} {
  const probeSpy = vi.fn(async (format: string) =>
    ok({
      format,
      sampleable: true,
      filterable: true,
      renderable: true,
      storageWrite: format === 'rgba16float',
    }),
  );
  const rhi: RhiInstance = {
    ...base,
    async requestAdapter(opts) {
      const adapterRes = await base.requestAdapter(opts);
      if (!adapterRes.ok) return adapterRes;
      const baseAdapter = adapterRes.value;
      return ok({
        ...baseAdapter,
        async requestDevice(desc) {
          const devRes = await baseAdapter.requestDevice(desc);
          if (!devRes.ok) return devRes;
          const baseDev = devRes.value;
          const wrappedDevice = new Proxy(baseDev, {
            get(target, prop) {
              if (prop === 'probeTextureFormatCapability') return probeSpy;
              const value = Reflect.get(target, prop, target);
              return typeof value === 'function' ? value.bind(target) : value;
            },
          });
          return ok(wrappedDevice);
        },
      });
    },
  };
  return { rhi, probeSpy };
}

afterEach(() => {
  setRenderAblation(undefined);
});

describe('Module 1 Wave M1-B: diagnostics, textureGeneration, SSR, reflection, shadows, ablation, and readback budgets', () => {
  it('tracks live texture-generator assets in inspect().textureGeneration', async () => {
    const assets = new AssetRegistry();
    assets.installDecoder({ kind: 'texture-generator' } as never, {
      async decode() {
        return ok({} as never);
      },
      prepare(value: unknown) {
        return ok(value as never);
      },
    });
    const created = await createKernelCompatRenderer(null, {
      rhi: nullRhi,
      assets,
      width: 64,
      height: 64,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const { renderer } = created.value;
    try {
      const world = makeSceneWorld(assets);
      renderer.attach(world).unwrap();

      const before = renderer.inspect().textureGeneration;
      expect(before?.groups).toEqual([]);
      expect(before?.reservedBytes).toBe(0);

      const genHandle = assets
        .create({
          kind: 'texture-generator',
          guid: '01950000-0000-7000-8000-000000000001',
          outputs: {
            albedo: {
              shape: { viewDimension: '2d', extent: { width: 64, height: 64 } },
              format: 'rgba8unorm-srgb',
              colorSpace: 'srgb',
              mips: { kind: 'none' },
            },
          },
        } as never)
        .unwrap();

      const afterCreate = renderer.inspect().textureGeneration;
      expect(afterCreate?.groups.length).toBe(1);
      expect(afterCreate?.groups[0]).toMatchObject({
        guid: '01950000-0000-7000-8000-000000000001',
        world: String(world.identity),
        status: 'ready',
        hasAccepted: true,
      });
      expect(afterCreate?.reservedBytes).toBe(64 * 64 * 4);

      assets.release(genHandle).unwrap();
      const afterRelease = renderer.inspect().textureGeneration;
      expect(afterRelease?.groups).toEqual([]);
      expect(afterRelease?.reservedBytes).toBe(0);
    } finally {
      await renderer.dispose();
    }
  });

  it('gates SSR format probing strictly on ssrIdentity during initialization and never re-probes on inspect()', async () => {
    // 1. Omitting ssrIdentity triggers zero probes.
    const noSsr = wrapRhiWithProbeSpy(nullRhi);
    const hostNoSsr = (
      await createKernelCompatRenderer(null, { rhi: noSsr.rhi, width: 32, height: 32 })
    ).unwrap();
    await hostNoSsr.initialization;
    expect(noSsr.probeSpy).toHaveBeenCalledTimes(0);
    const noSsrDeps = hostNoSsr.renderer.inspect().ssrDependencies;
    expect(noSsrDeps?.status).toBe('fallback-only');
    expect(noSsrDeps?.budget.probeExecutions).toBe(0);
    expect(noSsrDeps?.work.temporalDemand).toBe(0);
    await hostNoSsr.renderer.dispose();

    // 2. Providing ssrIdentity probes once before initialization settles and never on inspect().
    const withSsr = wrapRhiWithProbeSpy(nullRhi);
    const ssrIdentity = { hostId: 'unit-host', buildId: 'unit-build' } as never;
    const hostWithSsr = (
      await createKernelCompatRenderer(null, {
        rhi: withSsr.rhi,
        width: 32,
        height: 32,
        ssrIdentity,
      })
    ).unwrap();
    await hostWithSsr.initialization;
    expect(withSsr.probeSpy).toHaveBeenCalledTimes(1);

    const firstInspect = hostWithSsr.renderer.inspect();
    const secondInspect = hostWithSsr.renderer.inspect();
    expect(withSsr.probeSpy).toHaveBeenCalledTimes(1);
    expect(firstInspect.ssrDependencies).toBeDefined();
    expect(firstInspect.ssrDependencies?.work.temporalDemand).toBe(0);
    expect(secondInspect.ssrDependencies?.work.temporalDemand).toBe(0);
    await hostWithSsr.renderer.dispose();
  });

  it('enforces featureTextureReadbackBudgetBytes fail-closed and exposes captureReflectionFallbackReadback', async () => {
    await expect(
      createKernelCompatRenderer(null, {
        rhi: nullRhi,
        width: 32,
        height: 32,
        featureTextureReadbackBudgetBytes: -1,
      }),
    ).rejects.toThrow(RangeError);

    const world = makeSceneWorld();

    // Missing budget fails closed on feature-texture observe.
    const noBudgetHost = (
      await createKernelCompatRenderer(null, { rhi: nullRhi, width: 32, height: 32 })
    ).unwrap();
    const noBudgetLease = noBudgetHost.renderer.attach(world).unwrap();
    noBudgetHost.renderer.requestObservation?.(['feature-texture']).unwrap();
    const noBudgetReceipt = noBudgetHost.renderer
      .draw({ source: noBudgetLease, sampleTimeSeconds: 0.016 })
      .unwrap();
    const missingBudgetRes = await noBudgetHost.renderer.observe(noBudgetReceipt, {
      include: ['feature-texture'],
    });
    expect(missingBudgetRes.ok).toBe(false);
    if (!missingBudgetRes.ok) {
      expect(missingBudgetRes.error.code).toBe('feature-texture-readback-budget-exceeded');
    }
    expect(
      noBudgetHost.renderer.inspect().reflectionProbes?.reflectionFallbackReadback,
    ).toBeUndefined();
    await noBudgetHost.renderer.dispose();

    // Too-small budget fails closed with aggregate-profile-cap.
    const smallBudgetHost = (
      await createKernelCompatRenderer(null, {
        rhi: nullRhi,
        width: 32,
        height: 32,
        featureTextureReadbackBudgetBytes: 64,
      })
    ).unwrap();
    const smallLease = smallBudgetHost.renderer.attach(world).unwrap();
    smallBudgetHost.renderer.requestObservation?.(['feature-texture']).unwrap();
    const smallReceipt = smallBudgetHost.renderer
      .draw({ source: smallLease, sampleTimeSeconds: 0.016 })
      .unwrap();
    const exceededRes = await smallBudgetHost.renderer.observe(smallReceipt, {
      include: ['feature-texture'],
    });
    expect(exceededRes.ok).toBe(false);
    await smallBudgetHost.renderer.dispose();

    // Sufficient budget succeeds AND captureReflectionFallbackReadback populates readback receipt.
    const okHost = (
      await createKernelCompatRenderer(null, {
        rhi: nullRhi,
        width: 32,
        height: 32,
        featureTextureReadbackBudgetBytes: 64 * 1024,
        captureReflectionFallbackReadback: true,
      })
    ).unwrap();
    const okLease = okHost.renderer.attach(world).unwrap();
    okHost.renderer.requestObservation?.(['feature-texture']).unwrap();
    const okReceipt = okHost.renderer.draw({ source: okLease, sampleTimeSeconds: 0.016 }).unwrap();
    const okObs = await okHost.renderer.observe(okReceipt, {
      include: ['feature-texture', 'draws'],
    });
    expect(okObs.ok).toBe(true);
    if (okObs.ok) {
      const feat = okObs.value.observations?.find((o) => o.domain === 'feature-texture');
      expect(feat).toBeDefined();
      expect(feat?.metadata.frameId).toBe(okReceipt.frameId);
      expect(okObs.value.draws).toEqual({
        status: 'unavailable',
        reason: 'unsupported-lane',
        draws: [],
      });
    }
    const refl = okHost.renderer.inspect().reflectionProbes;
    expect(refl?.reflectionFallbackReadback).toBeDefined();
    expect(refl?.reflectionFallbackReadback?.readbackStatus).toBe('complete');
    expect(refl?.reflectionFallbackReadback?.readbackHash).toMatch(/^[0-9a-f]+$/);
    await okHost.renderer.dispose();
  });

  it('supports staticShadowBudgetBytes, shadowWorkload, renderAblation, renderScene, output, observation.antialias, and visibilityStats', async () => {
    await expect(
      createKernelCompatRenderer(null, {
        rhi: nullRhi,
        width: 64,
        height: 64,
        staticShadowBudgetBytes: -10,
      }),
    ).rejects.toThrow(RangeError);

    const created = await createKernelCompatRenderer(null, {
      rhi: nullRhi,
      width: 100,
      height: 80,
      staticShadowBudgetBytes: 16 * 1024 * 1024,
      shadowWorkload: true,
      renderAblation: { renderScale: 0.5 } as never,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const { renderer } = created.value;
    try {
      const world = makeSceneWorld();
      const lease = renderer.attach(world).unwrap();
      const receipt = renderer.draw({ source: lease, sampleTimeSeconds: 0.016 }).unwrap();

      expect(receipt.shadowWorkload).toBeDefined();
      expect(receipt.shadowWorkload?.frameId).toBe(receipt.frameId);

      const info = renderer.inspect();
      expect(info.ablation?.renderScale).toBe(0.5);
      expect(info.shadowRaster?.passCount).toBe(
        info.shadowRaster?.views.filter((v) => v.cache === 'miss').length,
      );
      expect(info.shadowRaster?.views.some((v) => v.identity.layer === 'static')).toBe(true);
      expect(info.directionalShadow?.status).toBe('accepted');
      expect(info.directionalShadow?.cascadeCount).toBe(3);
      expect(info.directionalShadow?.writerPasses).toBe(3);
      expect(info.directionalShadow?.forwardReceiver?.status).toBe('accepted');
      expect(info.pointShadow).toEqual({
        status: 'ready',
        requested: 1,
        admitted: 1,
        shadowed: 1,
        shadowAtlasOccupancy: 1,
        shadowAtlasCapacity: 4,
      });
      expect(info.capsuleShadow?.capsuleCount).toBe(1);
      expect(info.frustumStats).toEqual({ total: 0, culled: 0 });
      expect(info.renderScene?.gpuDriven.submitted).toBe(true);
      expect(info.renderScene?.gpuDriven.cpuFallbackDrawItems).toBe(0);
      expect(info.renderScene?.frameCaches).toBeDefined();
      expect(info.output?.surfaceStorage).toBe('rgba8unorm');
      expect(info.output?.colorSpace).toEqual({
        status: 'applied',
        requested: 'srgb',
        effective: 'srgb',
      });
      expect(info.output?.displayEncoded).toBe(true);
      expect(info.observation?.antialias).toBe('fxaa');
      expect(info.visibilityStats?.explicitlyHidden).toBe(1);
    } finally {
      await renderer.dispose();
    }
  });

  it('resolves canvas context and resolveSurfaceDevice for injected rhi callers in createKernelRenderer', async () => {
    const configureSpy = vi.fn(() => ok(undefined));
    const acquireCanvasContext = vi.fn(() =>
      ok({
        configure: configureSpy,
        unconfigure: () => ok(undefined),
        getCurrentTexture: () =>
          ok({
            id: 1,
            width: 64,
            height: 64,
            format: 'rgba8unorm',
            usage: 0x10,
            destroy() {},
          }),
      }),
    );
    const resolveSurfaceDevice = vi.fn((device: RhiDevice) => ok(device));
    const injectedRhi = {
      ...nullRhi,
      acquireCanvasContext,
    } as unknown as RhiInstance;
    const mockCanvas = { width: 64, height: 64 } as unknown as HTMLCanvasElement;

    const res = await createKernelRenderer(mockCanvas, {
      rhi: injectedRhi,
      rhiInstrumentation: {
        resolveSurfaceDevice,
      },
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    try {
      expect(acquireCanvasContext).toHaveBeenCalledTimes(1);
      expect(resolveSurfaceDevice).toHaveBeenCalledTimes(1);
      expect(configureSpy).toHaveBeenCalledTimes(1);
      expect(res.value.headless).toBe(false);
    } finally {
      res.value.dispose();
    }
  });

  it('reports deferred gpuOcclusion cameraCulled shadow instances while keeping forward and gpuOcclusion=false at zero', async () => {
    const world = makeSceneWorld();
    // Spawn 2 instances: one in front of camera (0, 1, 0) and one behind camera (0, 1, 20).
    const transforms = new Float32Array(32);
    transforms[0] = 1;
    transforms[5] = 1;
    transforms[10] = 1;
    transforms[15] = 1;
    transforms[13] = 1;
    transforms[16] = 1;
    transforms[21] = 1;
    transforms[26] = 1;
    transforms[31] = 1;
    transforms[29] = 1;
    transforms[30] = 20;
    world.spawn({ component: Instances, data: { transforms } }).unwrap();
    world.update(1 / 60).unwrap();

    const checkMode = async (renderPath: 'forward' | 'deferred', gpuOcclusion: boolean) => {
      const host = (
        await createKernelCompatRenderer(null, {
          rhi: nullRhi,
          width: 64,
          height: 64,
          standardProfile: { ...DEFAULT_STANDARD_PROFILE, renderPath, gpuOcclusion },
        })
      ).unwrap();
      try {
        const lease = host.renderer.attach(world).unwrap();
        host.renderer.draw({ source: lease, sampleTimeSeconds: 0.016 }).unwrap();
        const views = host.renderer.inspect().shadowRaster?.views ?? [];
        return views.reduce((sum, view) => sum + (view.cameraCulled ?? 0), 0);
      } finally {
        await host.renderer.dispose();
      }
    };

    expect(await checkMode('deferred', true)).toBeGreaterThan(0);
    expect(await checkMode('deferred', false)).toBe(0);
    expect(await checkMode('forward', true)).toBe(0);
  });

  it('deduplicates concurrent dispose() promises and exposes ssr, meshMaterialBindings, and recoveryEvidence', async () => {
    const host = (
      await createKernelCompatRenderer(null, {
        rhi: nullRhi,
        width: 64,
        height: 64,
      })
    ).unwrap();
    const inspection = host.renderer.inspect();
    expect(inspection).toHaveProperty('ssr');
    expect(inspection).toHaveProperty('meshMaterialBindings');
    expect(inspection).toHaveProperty('recoveryEvidence');
    expect(inspection.dynamicGeometry).toMatchObject({ maxMeshBytes: 64 * 1024 * 1024 });

    const firstDisposal = host.renderer.dispose();
    expect(host.renderer.dispose()).toBe(firstDisposal);
    expect(host.renderer.inspect().state).toBe('disposed');
    expect((await firstDisposal).ok).toBe(true);
    expect((await host.renderer.dispose()).ok).toBe(true);
  });
});
