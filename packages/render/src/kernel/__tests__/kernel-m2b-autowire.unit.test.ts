// Wave M2B-1 unit & NativeRenderKernel Metal GPU parity tests for ECS feature auto-wiring
// (`EcsAutowireSync` + `KernelRenderHost`):
//   - Atmosphere + DirectionalLight sun sync + groundColor propagation
//   - AmbientOcclusion -> GTAO
//   - ScreenSpaceReflection -> SSR
//   - Camera.antialias -> TAA, TSR (with dynamic blendFactor/resetHistory), SMAA (with outputFormat)
//   - VolumetricFog bounded AABB -> BoundedVolumetricMedia (directional/point/spot light resolution)
//   - VolumetricFog unbounded -> Froxel VolumetricFog (density/far/albedo/anisotropy)
//   - LumenHwrt declarative auto-wire + dynamic Skylight parameter sync

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import {
  type AtmosphereSkyKernelFeatureOptions,
  type FroxelVolumetricFogFeatureOptions,
  type FroxelVolumetricMediumInput,
  type GtaoKernelFeatureOptions,
  kernelErr,
  type LumenHwrtKernelFeatureOptions,
  type LumenHwrtRuntimeParams,
  ok,
  type SmaaKernelFeatureOptions,
  type SsrKernelFeatureOptions,
  type TaaKernelFeatureOptions,
} from '@forgeax/engine-render-kernel';
import {
  createNativeRenderKernel,
  isNativeRenderKernelAvailable,
} from '@forgeax/engine-render-kernel/native';
import { Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { AmbientOcclusion } from '../../components/ambient-occlusion';
import { Atmosphere } from '../../components/atmosphere';
import {
  ANTIALIAS_NONE,
  ANTIALIAS_SMAA,
  ANTIALIAS_TAA,
  ANTIALIAS_TSR,
  Camera,
  perspective,
} from '../../components/camera';
import { DirectionalLight } from '../../components/directional-light';
import { MeshFilter } from '../../components/mesh-filter';
import { MeshRenderer } from '../../components/mesh-renderer';
import { PointLight } from '../../components/point-light';
import { ScreenSpaceReflection } from '../../components/screen-space-reflection';
import { Skylight } from '../../components/skylight';
import { SpotLight } from '../../components/spot-light';
import { Materials } from '../../materials';
import { VolumetricFog } from '../../volume/component';
import { type EcsAutowireHostAdapter, EcsAutowireSync } from '../ecs-autowire-sync';
import { createKernelRenderHost } from '../kernel-render-host';

interface MockHostState {
  atmosphereOpts: AtmosphereSkyKernelFeatureOptions | undefined;
  sunDirections: (readonly [number, number, number])[];
  gtaoOpts: GtaoKernelFeatureOptions | undefined;
  ssrOpts: SsrKernelFeatureOptions | undefined;
  taaOpts: TaaKernelFeatureOptions | undefined;
  taaBlends: number[];
  taaResets: number;
  smaaOpts: SmaaKernelFeatureOptions | undefined;
  volFogOpts: FroxelVolumetricFogFeatureOptions | undefined;
  boundedMediaCalls: (readonly FroxelVolumetricMediumInput[] | undefined)[];
  lumenOpts: Omit<LumenHwrtKernelFeatureOptions, 'historyPool'> | undefined;
  lumenParams: LumenHwrtRuntimeParams[];
  lumenFails: boolean;
  toggles: { name: string; enabled: boolean }[];
}

function createMockHost(outputFormat: GPUTextureFormat = 'rgba8unorm'): {
  readonly host: EcsAutowireHostAdapter;
  readonly state: MockHostState;
} {
  const state: MockHostState = {
    atmosphereOpts: undefined,
    sunDirections: [],
    gtaoOpts: undefined,
    ssrOpts: undefined,
    taaOpts: undefined,
    taaBlends: [],
    taaResets: 0,
    smaaOpts: undefined,
    volFogOpts: undefined,
    boundedMediaCalls: [],
    lumenOpts: undefined,
    lumenParams: [],
    lumenFails: false,
    toggles: [],
  };
  const dummyFeature = (name: string) => ({
    name,
    stage: 'post-process' as const,
    enabled: true,
    install: () => ok(undefined),
  });
  const host: EcsAutowireHostAdapter = {
    outputFormat,
    enableAtmosphereSky(options) {
      state.atmosphereOpts = options;
      return ok({
        feature: dummyFeature('kernel.atmosphere-sky'),
        setSunDirection(dir) {
          state.sunDirections.push(dir);
        },
        setParams(params) {
          if (params.sunDirection !== undefined) {
            state.sunDirections.push(params.sunDirection);
          }
        },
        setCloudShadowSource() {},
        dispose() {},
      });
    },
    enableGtao(options) {
      state.gtaoOpts = options;
      return ok({
        feature: dummyFeature('kernel.gtao'),
        setParams() {},
        dispose() {},
      });
    },
    enableSsr(options) {
      state.ssrOpts = options;
      return ok({ feature: dummyFeature('kernel.ssr'), dispose() {} });
    },
    enableTaa(options) {
      state.taaOpts = options;
      return ok({
        feature: dummyFeature('kernel.taa'),
        resetHistory() {
          state.taaResets += 1;
        },
        setBlendFactor(blend) {
          state.taaBlends.push(blend);
        },
        setSceneVelocityProvider() {},
        getLastResetReason: () => undefined,
        dispose() {},
      });
    },
    enableSmaa(options) {
      state.smaaOpts = options;
      return ok({ feature: dummyFeature('kernel.smaa'), dispose() {} });
    },
    enableVolumetricFog(options) {
      state.volFogOpts = options;
      return ok({
        feature: dummyFeature('kernel.volumetric-fog'),
        featureName: 'kernel.volumetric-fog',
        setMedia(media) {
          state.boundedMediaCalls.push(media ? [...media] : undefined);
          return (media?.length ?? 0) > 0;
        },
        setGlobalFog() {
          return false;
        },
        setLightFunctionAtlas() {},
        setQuality() {
          return false;
        },
        configureExtent() {
          return false;
        },
        resetHistory() {},
        trimHistory() {},
        inspect() {
          return {
            enabled: false,
            ownerCount: 0,
            passCount: 0,
            froxelExtent: { width: 1, height: 1, depth: 64 },
            resolvedExtent: { width: 1, height: 1, depth: 1 },
            quality: 'high' as const,
            compositeNeighbors: 8 as const,
            frustumCulled: false,
            scissorRect: undefined,
            historyValid: false,
            resourceFacts: {
              generation: 0,
              liveResourceCount: 0,
              currentBytes: 0,
              historyBytes: 0,
              scratchBytes: 0,
              bufferBytes: 0,
              totalBytes: 0,
              physicalResourceCount: 0,
              sampleCount: 0,
              resolvedPixelCount: 0,
            },
          };
        },
        dispose() {},
      });
    },
    enableLumenHwrt(options) {
      if (state.lumenFails) {
        return kernelErr(
          'kernel-capability-unsupported',
          'enableLumenHwrt',
          'wgpu_ray_query',
          'unsupported on mock backend',
        );
      }
      state.lumenOpts = options;
      return ok({
        feature: dummyFeature('kernel.lumen-hwrt'),
        setParams(params) {
          state.lumenParams.push(params);
        },
        resetHistory() {},
        dispose() {},
      });
    },
    setFeatureEnabled(name, enabled) {
      state.toggles.push({ name, enabled });
      return true;
    },
  };
  return { host, state };
}

describe('EcsAutowireSync (Wave M2B-1)', () => {
  it('wires Atmosphere with groundColor and tracks DirectionalLight sun direction dynamically', () => {
    const world = new World();
    const sync = new EcsAutowireSync();
    const { host, state } = createMockHost();

    const sunEntity = world
      .spawn({
        component: DirectionalLight,
        data: {
          direction: new Float32Array([0, -1, 0]),
          color: new Float32Array([1, 0.9, 0.8]),
          intensity: 3.5,
          castShadow: true,
        },
      })
      .unwrap();
    const atmoEntity = world
      .spawn({
        component: Atmosphere,
        data: {
          mieAnisotropy: 0.82,
          groundAlbedo: new Float32Array([0.2, 0.35, 0.15]),
        },
      })
      .unwrap();

    sync.sync(world, host);
    expect(state.atmosphereOpts).toBeDefined();
    expect(state.atmosphereOpts?.mieAnisotropy).toBeCloseTo(0.82, 4);
    expect(state.atmosphereOpts?.groundColor).toEqual([
      expect.closeTo(0.2, 4),
      expect.closeTo(0.35, 4),
      expect.closeTo(0.15, 4),
    ]);
    expect(state.atmosphereOpts?.sunDirection).toEqual([0, 1, 0]);
    expect(state.atmosphereOpts?.sunIntensity).toBeCloseTo(3.5, 4);

    // Rotating the sun pushes updated toward-sun vector dynamically.
    const prevSun = world.get(sunEntity, DirectionalLight).unwrap();
    world
      .set(sunEntity, DirectionalLight, {
        ...prevSun,
        direction: new Float32Array([-1, 0, 0]),
      })
      .unwrap();
    sync.sync(world, host);
    expect(state.sunDirections.length).toBe(1);
    expect(state.sunDirections[0]?.[0]).toBeCloseTo(1, 5);
    expect(state.sunDirections[0]?.[1]).toBeCloseTo(0, 5);

    // Removing Atmosphere disables the feature cleanly.
    world.despawn(atmoEntity).unwrap();
    sync.sync(world, host);
    expect(state.toggles).toContainEqual({ name: 'kernel.atmosphere-sky', enabled: false });
  });

  it('wires Camera.antialias across TAA, TSR, SMAA, and postProcessing disable/re-enable', () => {
    const world = new World();
    const sync = new EcsAutowireSync();
    const { host, state } = createMockHost('bgra8unorm');

    const camEntity = world
      .spawn({
        component: Camera,
        data: {
          ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 100 }),
          antialias: ANTIALIAS_TAA,
        },
      })
      .unwrap();

    sync.sync(world, host);
    expect(state.taaOpts?.blendFactor).toBeCloseTo(0.85, 4);

    // Switch TAA -> TSR updates blendFactor without reinstalling.
    const setCam = (patch: Partial<ReturnType<typeof perspective> & { antialias: number }>) => {
      const cur = world.get(camEntity, Camera).unwrap();
      world.set(camEntity, Camera, { ...cur, ...patch }).unwrap();
    };
    setCam({ antialias: ANTIALIAS_TSR });
    sync.sync(world, host);
    expect(state.taaBlends).toEqual([0.9]);

    // Switch TSR -> SMAA disables TAA and installs SMAA with host outputFormat.
    setCam({ antialias: ANTIALIAS_SMAA });
    sync.sync(world, host);
    expect(state.smaaOpts?.outputFormat).toBe('bgra8unorm');
    expect(state.toggles).toContainEqual({ name: 'kernel.taa', enabled: false });

    // Re-enabling TAA resets history and disables SMAA.
    setCam({ antialias: ANTIALIAS_TAA });
    sync.sync(world, host);
    expect(state.taaResets).toBe(1);
    expect(state.toggles).toContainEqual({ name: 'kernel.taa', enabled: true });
    expect(state.toggles).toContainEqual({ name: 'kernel.smaa', enabled: false });

    // postProcessing = false turns off temporal AA cleanly.
    setCam({ postProcessing: false });
    sync.sync(world, host);
    expect(state.toggles[state.toggles.length - 1]).toEqual({ name: 'kernel.taa', enabled: false });

    setCam({ postProcessing: true, antialias: ANTIALIAS_NONE });
    sync.sync(world, host);
    expect(state.taaResets).toBe(1);
  });

  it('routes both bounded and global VolumetricFog into the single canonical froxel fog feature', () => {
    const world = new World();
    const sync = new EcsAutowireSync();
    const { host, state } = createMockHost();

    const ptLight = world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([2, 4, -3]) } },
        {
          component: PointLight,
          data: {
            color: new Float32Array([1, 0.6, 0.2]),
            intensity: 12,
            range: 25,
            decay: 2,
          },
        },
      )
      .unwrap();
    const spotLight = world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([0, 6, 0]) } },
        {
          component: SpotLight,
          data: {
            direction: new Float32Array([0, -1, 0]),
            color: new Float32Array([0.3, 0.7, 1]),
            intensity: 8,
            range: 30,
            decay: 2,
            innerConeDeg: 15,
            outerConeDeg: 35,
          },
        },
      )
      .unwrap();

    const boundedEntity = world
      .spawn({
        component: VolumetricFog,
        data: {
          light: ptLight,
          boundsMin: new Float32Array([-4, 0, -4]),
          boundsMax: new Float32Array([4, 6, 4]),
          extinction: new Float32Array([0.12, 0.12, 0.12]),
          albedo: new Float32Array([0.9, 0.85, 0.8]),
          emission: new Float32Array([0.05, 0.02, 0.0]),
          anisotropy: 0.65,
          maxDistance: 80,
        },
      })
      .unwrap();
    const spotBoundedEntity = world
      .spawn({
        component: VolumetricFog,
        data: {
          light: ptLight,
          spotLight,
          boundsMin: new Float32Array([-2, 0, -2]),
          boundsMax: new Float32Array([2, 5, 2]),
          extinction: new Float32Array([0.2, 0.2, 0.2]),
          albedo: new Float32Array([0.8, 0.9, 1.0]),
          emission: new Float32Array([0, 0, 0]),
          anisotropy: 0.4,
          maxDistance: 60,
        },
      })
      .unwrap();
    const globalEntity = world
      .spawn({
        component: VolumetricFog,
        data: {
          boundsMin: new Float32Array([0, 0, 0]),
          boundsMax: new Float32Array([0, 0, 0]),
          extinction: new Float32Array([0.06, 0.06, 0.06]),
          albedo: new Float32Array([0.7, 0.8, 0.9]),
          anisotropy: 0.55,
          maxDistance: 120,
        },
      })
      .unwrap();

    sync.sync(world, host);
    expect(state.boundedMediaCalls.length).toBe(1);
    const media = state.boundedMediaCalls[0];
    expect(media?.length).toBe(3);
    expect(media?.[0]?.lightKind).toBe('point');
    expect(media?.[0]?.lightPosition).toEqual([2, 4, -3]);
    expect(media?.[0]?.lightIntensity).toBe(12);
    expect(media?.[1]?.lightKind).toBe('point-spot');
    expect(media?.[1]?.spotLight?.position).toEqual([0, 6, 0]);
    expect(media?.[2]?.boundsMin).toBeUndefined();
    expect(media?.[2]?.extinction[0]).toBeCloseTo(0.06, 4);
    expect(media?.[2]?.maxDistance).toBeCloseTo(120, 4);
    expect(media?.[2]?.anisotropy).toBeCloseTo(0.55, 4);
    expect(media?.[2]?.albedo).toEqual([
      expect.closeTo(0.7, 4),
      expect.closeTo(0.8, 4),
      expect.closeTo(0.9, 4),
    ]);

    // Despawning all bounded and global volumes disables the canonical volumetric fog feature cleanly.
    world.despawn(boundedEntity).unwrap();
    world.despawn(spotBoundedEntity).unwrap();
    world.despawn(globalEntity).unwrap();
    sync.sync(world, host);
    expect(state.boundedMediaCalls[1]).toEqual([]);
    expect(state.toggles).toContainEqual({ name: 'kernel.volumetric-fog', enabled: false });
  });

  it('wires GTAO, SSR, and LumenHwrt with Skylight dynamic updates and graceful fallback', () => {
    const world = new World();
    const sync = new EcsAutowireSync({ giIntensity: 1.4, raysPerProbe: 2 });
    const { host, state } = createMockHost();

    world
      .spawn({
        component: AmbientOcclusion,
        data: { enabled: true, radius: 1.2, intensity: 1.6 },
      })
      .unwrap();
    world
      .spawn({
        component: ScreenSpaceReflection,
        data: { maxDistance: 32, thickness: 0.2, maxRoughness: 0.45 },
      })
      .unwrap();
    const skyEntity = world
      .spawn({
        component: Skylight,
        data: { color: new Float32Array([0.4, 0.6, 0.9]), intensity: 1.3 },
      })
      .unwrap();

    sync.sync(world, host);
    expect(state.gtaoOpts).toEqual({
      radius: expect.closeTo(1.2, 4),
      intensity: expect.closeTo(1.6, 4),
    });
    expect(state.ssrOpts).toEqual({
      maxDistance: expect.closeTo(32, 4),
      thickness: expect.closeTo(0.2, 4),
      maxRoughness: expect.closeTo(0.45, 4),
    });
    expect(state.lumenOpts?.giIntensity).toBe(1.4);
    expect(state.lumenOpts?.skyIntensity).toBeCloseTo(1.3, 4);
    expect(state.lumenParams.length).toBe(1);

    // Updating Skylight pushes updated params to LumenHwrt.
    const sky = world.get(skyEntity, Skylight).unwrap();
    world.set(skyEntity, Skylight, { ...sky, intensity: 2.2 }).unwrap();
    sync.sync(world, host);
    expect(state.lumenParams[1]?.skyIntensity).toBeCloseTo(2.2, 4);

    // Graceful failure without retry storm when backend lacks ray queries.
    const fallbackSync = new EcsAutowireSync(true);
    const { host: noRtHost, state: noRtState } = createMockHost();
    noRtState.lumenFails = true;
    fallbackSync.sync(world, noRtHost);
    fallbackSync.sync(world, noRtHost);
    expect(noRtState.lumenOpts).toBeUndefined();
  });
});

const describeNative = isNativeRenderKernelAvailable() ? describe : describe.skip;

describeNative('KernelRenderHost M2B-1 auto-wiring on NativeRenderKernel (Metal GPU)', () => {
  it('auto-wires Atmosphere + GTAO + SSR + BoundedVolumetricMedia + TSR cleanly from ECS components', async () => {
    const kernel = createNativeRenderKernel({ width: 96, height: 96, headless: true }).unwrap();
    const host = createKernelRenderHost(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    const assets = new AssetRegistry();
    const world = new World({ assets });

    try {
      const box = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
      const mat = assets
        .create(Materials.standard({ baseColor: [0.8, 0.25, 0.2, 1], roughness: 0.2 }))
        .unwrap();
      const sunEntity = world
        .spawn({
          component: DirectionalLight,
          data: {
            direction: new Float32Array([-0.4, -0.7, -0.5]),
            color: new Float32Array([1, 0.96, 0.9]),
            intensity: 2.8,
            castShadow: true,
          },
        })
        .unwrap();
      world
        .spawn({
          component: Atmosphere,
          data: { mieAnisotropy: 0.78, groundAlbedo: new Float32Array([0.25, 0.25, 0.25]) },
        })
        .unwrap();
      world
        .spawn({
          component: AmbientOcclusion,
          data: { enabled: true, radius: 0.7, intensity: 1.1 },
        })
        .unwrap();
      world
        .spawn({
          component: ScreenSpaceReflection,
          data: { maxDistance: 16, thickness: 0.15, maxRoughness: 0.5 },
        })
        .unwrap();
      world
        .spawn({
          component: VolumetricFog,
          data: {
            light: sunEntity,
            boundsMin: new Float32Array([-3, -1, -3]),
            boundsMax: new Float32Array([3, 3, 3]),
            extinction: new Float32Array([0.08, 0.08, 0.08]),
            albedo: new Float32Array([0.9, 0.85, 0.75]),
            emission: new Float32Array([0.04, 0.03, 0.02]),
            anisotropy: 0.5,
            maxDistance: 50,
          },
        })
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0.6, 0]) } },
          { component: MeshFilter, data: { assetHandle: box } },
          { component: MeshRenderer, data: { materials: [mat] } },
        )
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 1.5, 4.5]) } },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 100 }),
              antialias: ANTIALIAS_TSR,
            },
          },
        )
        .unwrap();

      for (let f = 0; f < 3; f++) {
        host
          .renderWorld(world, {
            width: 96,
            height: 96,
            deltaSeconds: 1 / 60,
            elapsedSeconds: f / 60,
            ...(f === 2 ? { readbackTicketId: 2101 } : {}),
          })
          .unwrap();
      }
      const info = host.inspectGraph();
      const featureNames = info?.installedFeatures.map((f) => f.name) ?? [];
      expect(featureNames).toContain('kernel.atmosphere-sky');
      expect(featureNames).toContain('kernel.gtao');
      expect(featureNames).toContain('kernel.ssr');
      expect(featureNames).toContain('kernel.taa');
      expect(featureNames).toContain('kernel.volumetric-fog');
      const rb = (await host.readbackTicket(2101)).unwrap();
      let litPixels = 0;
      for (let i = 0; i < rb.pixels.length; i += 4) {
        if ((rb.pixels[i] ?? 0) + (rb.pixels[i + 1] ?? 0) + (rb.pixels[i + 2] ?? 0) > 20) {
          litPixels += 1;
        }
      }
      expect(litPixels).toBeGreaterThan(96 * 96 * 0.6);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });
});
