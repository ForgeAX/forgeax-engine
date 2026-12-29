import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import {
  buildDirectionalLightKernelInput,
  DEFAULT_STANDARD_PROFILE,
  type KernelAssetApi,
  type KernelOwnedAssetApi,
  type KernelStandardSceneRenderer,
  kernelMat4Perspective,
  type LightShaftBloomRuntimeParams,
  type LightShaftOcclusionRuntimeParams,
  mountRenderPluginsSync,
  ok,
  RenderPluginSlotRegistry,
  resolveDirectionalLightShafts,
  resolveLightShaftsProfile,
  type TextureId,
  validateDirectionalLightShafts,
  validateLightShaftsProfile,
  validateRenderProfile,
} from '@forgeax/engine-render-kernel';
import { lightShaftsPlugin } from '@forgeax/engine-render-kernel/plugins/light-shafts';
import {
  DEFAULT_LIGHT_SHAFTS_PROFILE,
  projectLightShaftOrigin,
} from '@forgeax/engine-shader/srp-light-shafts';
import { describe, expect, it, vi } from 'vitest';
import { EcsAutowireSync } from '../bridge/feature-syncers';
import { DirectionalLight, Fog, FogModeValue } from '../components/index';
import { KernelRenderHost } from '../kernel/kernel-render-host';

type ShaftHost = Parameters<EcsAutowireSync['syncLightShafts']>[1];
type ShaftContext = Parameters<EcsAutowireSync['syncLightShafts']>[2];

function defaults() {
  const world = new World();
  const sun = world.spawn({ component: DirectionalLight, data: { direction: [0, 0, 1] } }).unwrap();
  return world.get(sun, DirectionalLight).unwrap();
}

function makeTestHost(supportsCompute = true): KernelRenderHost {
  let id = 0;
  const assets = {
    createTexture: () => ok(++id as TextureId),
    destroyTexture: () => ok(undefined),
    createBuffer: () => ok(++id),
    createSampler: () => ok(++id),
    destroySampler() {},
    destroyBuffer() {},
    registerShaderProgram: () => ok(++id),
    destroyShaderProgram() {},
  } as unknown as KernelAssetApi & KernelOwnedAssetApi;
  const slots = new RenderPluginSlotRegistry();
  mountRenderPluginsSync(slots, [lightShaftsPlugin], ['webgpu']);
  const renderer = {
    slots,
    supportsCompute,
    kernel: { assets },
    createSceneSource: () =>
      ok({ syncIncremental: () => ok({ upserted: 0, removed: 0 }), dispose() {} }),
    renderCompositeFrame: () => ok({ frameId: 1, status: 'submitted' }),
    listFeatures: () => [],
    prepareShadowAtlas() {},
    getExecutedPassNames: () => [],
    setMotionBlurVelocityViewProvider() {},
    resetVisibleSurfaceHzb() {},
    setTrimHook() {},
    registerFeature: () => ok(undefined),
    unregisterFeature: () => true,
    setFeatureEnabled: () => true,
    invalidateFeatureGraph() {},
    dispose() {},
  } as unknown as KernelStandardSceneRenderer;
  return KernelRenderHost.fromRenderer(renderer).unwrap();
}

describe('directional light shafts', () => {
  it('defaults to zero work and keeps UE5-aligned physical properties and stylized darkness intact', () => {
    const light = defaults();
    expect(light).toMatchObject({
      lightShaftOcclusion: false,
      lightShaftBloom: false,
      occlusionDepthRange: 1000,
      bloomThreshold: 0,
      bloomMaxBrightness: 100,
    });
    expect(light.bloomScale).toBeCloseTo(0.2);
    expect(light.occlusionMaskDarkness).toBeCloseTo(0.05);
    expect([...light.bloomTint]).toEqual([1, 1, 1]);
    expect([...light.lightShaftOverrideDirection]).toEqual([0, 0, 0]);
    for (const input of [
      {},
      { lightShaftOcclusion: true, occlusionMaskDarkness: 1 },
      { lightShaftBloom: true, bloomScale: 0 },
      { lightShaftBloom: true, bloomMaxBrightness: 0 },
      { lightShaftBloom: true, bloomTint: [0, 0, 0] },
    ])
      expect(resolveDirectionalLightShafts(input).unwrap()).toBeUndefined();
    for (const darkness of [0, 0.25, 0.99])
      expect(
        resolveDirectionalLightShafts({
          ...light,
          lightShaftOcclusion: true,
          occlusionMaskDarkness: darkness,
        }).unwrap()?.occlusionMaskDarkness,
      ).toBe(darkness);
    expect(validateDirectionalLightShafts({ ...light, occlusionDepthRange: 1e7 }).ok).toBe(true);
  });

  it('rejects invalid scalars and vector channels with field bounds', () => {
    const light = defaults();
    for (const [field, input, value] of [
      ['occlusionDepthRange', 0, 0],
      ['occlusionDepthRange', 1e7 + 1, 1e7 + 1],
      ['occlusionMaskDarkness', -0.01, -0.01],
      ['occlusionMaskDarkness', 1.01, 1.01],
      ['bloomScale', -1, -1],
      ['bloomThreshold', Number.NaN, Number.NaN],
      ['bloomMaxBrightness', 65505, 65505],
      ['bloomTint', [1, -1, 0], -1],
      ['lightShaftOverrideDirection', [0, 0, Infinity], Infinity],
    ] as const) {
      const result = validateDirectionalLightShafts({ ...light, [field]: input });
      expect(result).toMatchObject({
        ok: false,
        error: {
          code: 'light-shafts-invalid-parameter',
          detail: { field, value, minimum: expect.any(Number), maximum: expect.any(Number) },
        },
      });
    }
  });

  it('merges partial profiles without allowTaa and validates the five settings at admission', () => {
    expect(DEFAULT_LIGHT_SHAFTS_PROFILE).not.toHaveProperty('allowTaa');
    expect('allowTaa' in DEFAULT_LIGHT_SHAFTS_PROFILE).toBe(false);
    expect(resolveLightShaftsProfile()).toEqual({
      enabled: true,
      downSampleFactor: 2,
      blurPasses: 3,
      numSamples: 12,
      firstPassDistance: 0.1,
    });
    expect(resolveLightShaftsProfile({ blurPasses: 0 })).toMatchObject({
      blurPasses: 0,
      numSamples: 12,
    });
    expect(
      validateRenderProfile({
        ...DEFAULT_STANDARD_PROFILE,
        lightShafts: {
          downSampleFactor: 8,
          blurPasses: 0,
          numSamples: 32,
          firstPassDistance: 0.01,
        },
      }),
    ).toBeUndefined();
    expect(
      validateLightShaftsProfile({ allowTaa: true } as unknown as Parameters<
        typeof validateLightShaftsProfile
      >[0]),
    ).toBe('Unknown lightShafts.allowTaa');
    for (const [field, value] of [
      ['enabled', 1],
      ['allowTaa', false],
      ['downSampleFactor', 9],
      ['blurPasses', -1],
      ['numSamples', 4.5],
      ['firstPassDistance', Infinity],
      ['unused', 1],
    ] as const)
      expect(
        validateRenderProfile({
          ...DEFAULT_STANDARD_PROFILE,
          lightShafts: { [field]: value } as never,
        }),
      ).toContain(field);
  });

  it('keeps precomputed stepUv, bloom origin early-out and fused occlusion finish equivalent to UE5 math', () => {
    const vp = kernelMat4Perspective((60 * Math.PI) / 180, 16 / 9, 0.1, 2000, new Float32Array(16));
    const origin = new Float32Array(6);
    expect(projectLightShaftOrigin(vp, [0.35, -0.3, 0.89], 321, 181, origin)).toBe(true);
    const ox = Math.fround(origin[0] ?? 0);
    const oy = Math.fround(origin[1] ?? 0);
    const ax = Math.fround(origin[2] ?? 1);
    const ay = Math.fround(origin[3] ?? 1);
    const iax = Math.fround(origin[4] ?? 1);
    const iay = Math.fround(origin[5] ?? 1);

    let maxStepErr = 0;
    let maxMaskErr = 0;
    let earlyOutCount = 0;
    for (let gy = 0; gy <= 8; gy++) {
      for (let gx = 0; gx <= 8; gx++) {
        const u = Math.fround(gx / 8);
        const v = Math.fround(gy / 8);
        const aspectU = Math.fround(u * iax);
        const aspectV = Math.fround(v * iay);
        const dx = Math.fround(ox - aspectU);
        const dy = Math.fround(oy - aspectV);

        // E2: distSq >= 0.25 early-out equivalence
        const distSq = Math.fround(dx * dx + dy * dy);
        const satRef = Math.min(1, Math.max(0, Math.hypot(dx, dy) * 2));
        const refOriginMask = 1 - satRef;
        const optOriginMask = distSq >= 0.25 ? 0 : 1 - 2 * Math.sqrt(distSq);
        if (distSq >= 0.25) {
          earlyOutCount++;
          expect(refOriginMask).toBe(0);
        }
        maxMaskErr = Math.max(maxMaskErr, Math.abs(optOriginMask - refOriginMask));

        // E1: precomputed baseUv + stepUv * i vs per-tap division
        const frac = Math.fround(0.48);
        const bvx = Math.fround(dx * frac);
        const bvy = Math.fround(dy * frac);
        const inv12 = Math.fround(1 / 12);
        const baseU = Math.fround(aspectU * ax);
        const baseV = Math.fround(aspectV * ay);
        const stepU = Math.fround(Math.fround(bvx * inv12) * ax);
        const stepV = Math.fround(Math.fround(bvy * inv12) * ay);
        for (let i = 0; i < 12; i++) {
          const refU = Math.fround(
            Math.fround(aspectU + Math.fround(bvx * Math.fround(i / 12))) * ax,
          );
          const refV = Math.fround(
            Math.fround(aspectV + Math.fround(bvy * Math.fround(i / 12))) * ay,
          );
          const optU = Math.fround(baseU + Math.fround(stepU * i));
          const optV = Math.fround(baseV + Math.fround(stepV * i));
          maxStepErr = Math.max(maxStepErr, Math.abs(optU - refU), Math.abs(optV - refV));
        }

        // E3: fused BLUR_OCCLUSION_FINISH uses identical deltaOrigin and darkness curve
        const blurred = 0.42;
        const darkness = 0.05;
        const o1 = darkness + (1 - darkness) * (blurred * blurred);
        const distMask = Math.min(1, Math.max(0, Math.hypot(dx, dy) * 0.2));
        const fusedOcc = o1 + (1 - o1) * distMask;
        const separateDistMask = Math.min(
          1,
          Math.max(0, Math.hypot(ox - u * iax, oy - v * iay) * 0.2),
        );
        const separateOcc = o1 + (1 - o1) * separateDistMask;
        expect(Math.abs(fusedOcc - separateOcc)).toBeLessThan(1e-6);
      }
    }
    expect(earlyOutCount).toBeGreaterThan(20);
    expect(maxMaskErr).toBeLessThan(1e-6);
    expect(maxStepErr).toBeLessThan(1e-6);
  });

  it('syncs UE5-aligned physical shaft parameters without private TAA or dynamic velocity fields', () => {
    const world = new World({ assets: new AssetRegistry() });
    const sun = world
      .spawn({
        component: DirectionalLight,
        data: {
          direction: [0, -0.2, 0.98],
          lightShaftOcclusion: true,
          occlusionMaskDarkness: 0.12,
          occlusionDepthRange: 750,
          lightShaftBloom: true,
          bloomScale: 0.35,
          bloomThreshold: 0.15,
          bloomMaxBrightness: 80,
          bloomTint: [1, 0.9, 0.75],
          lightShaftOverrideDirection: [0.1, -0.25, 0.96],
        },
      })
      .unwrap();

    const sync = new EcsAutowireSync();
    let lastOcc: LightShaftOcclusionRuntimeParams | undefined;
    let lastBloom: LightShaftBloomRuntimeParams | undefined;
    const dummyFeature = (name: string) => ({
      name,
      stage: 'after-opaque' as const,
      install: () => ok(undefined),
    });
    const host: ShaftHost = {
      enableLightShaftOcclusion: () =>
        ok({
          feature: dummyFeature('kernel.light-shaft-occlusion'),
          getTopologyKey: () => 0,
          prepareView: () => 0,
          setParams(p) {
            lastOcc = p;
          },
          inspect: () => ({}) as never,
          dispose() {},
        }),
      enableLightShaftBloom: () =>
        ok({
          feature: dummyFeature('kernel.light-shaft-bloom'),
          getTopologyKey: () => 0,
          prepareView: () => 0,
          setParams(p) {
            lastBloom = p;
          },
          setEyeAdaptationSource() {},
          inspect: () => ({}) as never,
          dispose() {},
        }),
      setFeatureEnabled: () => true,
    };

    const viewProj = kernelMat4Perspective(Math.PI / 3, 16 / 9, 0.1, 1000, new Float32Array(16));
    const light = world.get(sun, DirectionalLight).unwrap();
    const extracted = buildDirectionalLightKernelInput(1, light, undefined, Number(sun));
    sync.syncLightShafts(world, host, {
      fullAtmosphereActive: true,
      camera: {
        viewProj,
        position: [0, 0, 5],
        clearColor: [0, 0, 0, 1],
      },
      lights: [extracted],
    });

    expect(lastOcc?.lightEntityId).toEqual(Number(sun));

    expect(lastOcc).toBeDefined();
    expect(lastOcc?.occlusionMaskDarkness).toBeCloseTo(0.12);
    expect(lastOcc?.occlusionDepthRange).toBeCloseTo(750);
    expect(lastOcc?.overrideDirection?.[0]).toBeCloseTo(0.1);
    expect(lastOcc?.overrideDirection?.[1]).toBeCloseTo(-0.25);
    expect(lastOcc?.overrideDirection?.[2]).toBeCloseTo(0.96);

    expect(lastBloom).toBeDefined();
    expect(lastBloom?.lights).toHaveLength(1);
    const bloomLight = lastBloom?.lights[0];
    expect(bloomLight?.occlusionDepthRange).toBeCloseTo(750);
    expect(bloomLight?.bloomScale).toBeCloseTo(0.35);
    expect(bloomLight?.bloomThreshold).toBeCloseTo(0.15);
    expect(bloomLight?.bloomMaxBrightness).toBeCloseTo(80);
    expect(bloomLight?.bloomTint[0]).toBeCloseTo(1);
    expect(bloomLight?.bloomTint[1]).toBeCloseTo(0.9);
    expect(bloomLight?.bloomTint[2]).toBeCloseTo(0.75);
    expect(bloomLight?.overrideDirection?.[0]).toBeCloseTo(0.1);

    const previousOcc = lastOcc;
    const previousBloom = lastBloom;
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      sync.syncLightShafts(world, host, {
        camera: { viewProj, position: [0, 0, 5], clearColor: [0, 0, 0, 1] },
        lights: [
          { ...extracted, occlusionMaskDarkness: 0.5 },
          { ...extracted, id: 2, lightEntityId: 999, bloomScale: -1 },
        ],
      });
      expect(log).toHaveBeenCalledWith(
        '[KernelRenderHost.light-shafts]',
        expect.objectContaining({ code: 'light-shafts-invalid-parameter' }),
      );
      expect(lastOcc).toBe(previousOcc);
      expect(lastBloom).toBe(previousBloom);
    } finally {
      log.mockRestore();
    }

    for (const retiredField of [
      'allowTaa',
      'taaAllowedByCamera',
      'hasDynamicVelocity',
      'cameraCut',
      'viewKey',
      'renderPath',
    ]) {
      expect(lastOcc).not.toHaveProperty(retiredField);
      expect(lastBloom).not.toHaveProperty(retiredField);
    }

    let invalidations = 0;
    const trackingHost: ShaftHost = {
      ...host,
      enableLightShaftBloom: () =>
        ok({
          feature: dummyFeature('kernel.light-shaft-bloom'),
          getTopologyKey: () => lastBloom?.lights.length ?? 0,
          prepareView: () => lastBloom?.lights.length ?? 0,
          setParams(p) {
            lastBloom = p;
          },
          setEyeAdaptationSource() {},
          inspect: () => ({}) as never,
          dispose() {},
        }),
      invalidateFeatureGraph() {
        invalidations += 1;
      },
    };
    const sync2 = new EcsAutowireSync();
    const baseLight = { ...extracted, lightShaftOcclusion: false };
    const baseCtx: ShaftContext = {
      camera: { viewProj, position: [0, 0, 5], clearColor: [0, 0, 0, 1] },
      lights: [baseLight],
    };
    sync2.syncLightShafts(world, trackingHost, baseCtx);
    expect(invalidations).toBe(0);
    // Steady state with 1 light -> zero invalidations
    sync2.syncLightShafts(world, trackingHost, baseCtx);
    expect(invalidations).toBe(0);
    // Adding a second bloom light while feature remains enabled invalidates topology memo once
    sync2.syncLightShafts(world, trackingHost, {
      ...baseCtx,
      lights: [baseLight, { ...baseLight, id: 999, lightEntityId: 999 }],
    });
    expect(invalidations).toBe(1);

    // Explicit manual mode on camera.autoExposure keeps autoExposureActive false and reads camera.exposure.
    sync2.syncLightShafts(world, trackingHost, {
      ...baseCtx,
      camera: {
        ...baseCtx.camera,
        exposure: 0.25,
        autoExposure: { mode: 'manual', fallback: 1.5 },
      },
    });
    expect(lastBloom?.autoExposureActive).toBe(false);
    expect(lastBloom?.manualExposure).toBeCloseTo(0.25, 6);

    sync2.syncLightShafts(world, trackingHost, { ...baseCtx, lights: [] });
    expect(lastBloom).toBeUndefined();
    expect(sync2.getSubsystemsAutowireFlags().lightShaftsActive).toBe(false);
    sync2.syncLightShafts(world, trackingHost, baseCtx);
    expect(sync2.getSubsystemsAutowireFlags().lightShaftsActive).toBe(true);
    sync2.detachLightShaftFeature('kernel.light-shaft-bloom');
    expect(sync2.getSubsystemsAutowireFlags().lightShaftsActive).toBe(false);
  });

  it('omits taaActive and historyPoolSlots from KernelRenderHost.inspectLightShafts() across idle and active states', () => {
    const host = makeTestHost(true);
    const world = new World({ assets: new AssetRegistry() });
    try {
      const idle = host.inspectLightShafts(1);
      expect(idle.profile).not.toHaveProperty('allowTaa');
      expect(idle).not.toHaveProperty('historyPoolSlots');
      expect(idle.occlusion).not.toHaveProperty('taaActive');
      expect(idle.occlusion).not.toHaveProperty('historyPoolSlots');
      expect(idle.bloom).not.toHaveProperty('taaActive');
      expect(idle.bloom).not.toHaveProperty('historyPoolSlots');

      world
        .spawn({
          component: DirectionalLight,
          data: {
            direction: [0, 0, 1],
            lightShaftOcclusion: true,
            lightShaftBloom: true,
          },
        })
        .unwrap();
      world
        .spawn({
          component: Fog,
          data: { mode: FogModeValue.linear, near: 0, far: 20 },
        })
        .unwrap();

      host.renderWorld(world, { width: 128, height: 64 }).unwrap();
      const active = host.inspectLightShafts(2);
      expect(active).toMatchObject({
        occlusion: { status: 'active' },
        bloom: { status: 'active', activeLightCount: 1 },
        graphGeneration: 2,
      });
      expect(active.profile).not.toHaveProperty('allowTaa');
      expect(active).not.toHaveProperty('historyPoolSlots');
      expect(active.occlusion).not.toHaveProperty('taaActive');
      expect(active.occlusion).not.toHaveProperty('historyPoolSlots');
      expect(active.bloom).not.toHaveProperty('taaActive');
      expect(active.bloom).not.toHaveProperty('historyPoolSlots');
    } finally {
      host.dispose();
    }
  });
});
