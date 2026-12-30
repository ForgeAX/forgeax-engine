import { World } from '@forgeax/engine-ecs';
import {
  DEFAULT_STANDARD_PROFILE,
  DYNAMIC_GI_FEATURE_IDENTITY,
  FrameRecorder,
  freezeRenderProfile,
  isViewportOutputMode,
  type KernelAssetApi,
  type KernelCullSummary,
  type KernelOwnedAssetApi,
  type KernelRtCullConfig,
  kernelErr,
  ok,
  type RenderKernelExecutionTarget,
  renderProfileForQuality,
  renderProfileForRequirements,
  resolveRenderQualityBudgets,
  type ShaderProgramId,
  type StandardGiProfile,
  type TextureId,
  validateRenderProfile,
} from '@forgeax/engine-render-kernel';
import { standard3dPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d';
import { Transform } from '@forgeax/engine-scene';
import { describe, expect, it, vi } from 'vitest';
import { EcsAutowireSync, resolveKernelHwrtCapability } from '../../bridge/feature-syncers';
import { Camera, perspective } from '../../components/camera';
import { Atmosphere, DirectionalLight, Skylight } from '../../components/index';
import { createViewportOutputExtension } from '../../debug-view';
import { createKernelRenderHost } from '../kernel-render-host';

interface MockKernelTracker {
  readonly registeredShaders: string[];
  failDynamicGiShader: boolean;
}

function createMockKernel(options: {
  readonly backendKind: RenderKernelExecutionTarget['backendKind'];
  readonly supportsSceneAccel?: boolean | undefined;
}): { readonly kernel: RenderKernelExecutionTarget; readonly tracker: MockKernelTracker } {
  const tracker: MockKernelTracker = {
    registeredShaders: [],
    failDynamicGiShader: false,
  };
  let nextId = 1;
  const assets: KernelAssetApi & KernelOwnedAssetApi = {
    createMesh: () => ok(nextId++ as never),
    destroyMesh: () => ok(undefined),
    createTexture: () => ok(nextId++ as TextureId),
    destroyTexture: () => ok(undefined),
    createDynamicTexture: () => ok(nextId++ as never),
    uploadDynamicTexture: () => ok(undefined),
    destroyDynamicTexture: () => ok(undefined),
    createBuffer: () => ok(nextId++ as never),
    writeBuffer: () => ok(undefined),
    destroyBuffer: () => ok(undefined),
    createSampler: () => ok(nextId++ as never),
    destroySampler: () => ok(undefined),
    registerShaderProgram(desc) {
      tracker.registeredShaders.push(desc.label ?? '');
      if (
        tracker.failDynamicGiShader &&
        (desc.label?.includes('dynamic-gi') || desc.code.includes('wgpu_ray_query'))
      ) {
        return kernelErr(
          'kernel-shader-compile-failed',
          'registerShaderProgram',
          'valid WGSL shader',
          'simulated shader compile failure',
        );
      }
      return ok(nextId++ as ShaderProgramId);
    },
    destroyShaderProgram: () => ok(undefined),
    createMaterial: () => ok(nextId++ as never),
    destroyMaterial: () => ok(undefined),
  };

  const recorder = new FrameRecorder();
  let nextCullId = 1;
  const kernel: RenderKernelExecutionTarget = {
    backendKind: options.backendKind,
    supportsScene4Bgl: true,
    ...(options.supportsSceneAccel === undefined
      ? {}
      : { supportsSceneAccel: options.supportsSceneAccel }),
    assets,
    beginFrame: (_frameId, _w, _h) => {
      recorder.reset();
      nextCullId = 1;
      return ok(recorder);
    },
    cull: () =>
      ok({
        cullId: nextCullId++ as KernelCullSummary['cullId'],
        candidateCount: 0,
        visibleOpaqueCount: 0,
        visibleMaskedCount: 0,
        visibleTransparentCount: 0,
        visibleShadowCasterCount: 0,
        visibleBoundsMin: [0, 0, 0],
        visibleBoundsMax: [0, 0, 0],
        visibleLights: [],
      } satisfies KernelCullSummary),
    submitFrame: () => ok({ frameId: 1, status: 'submitted' as const, submittedCommands: 0 }),
  };

  return { kernel, tracker };
}

function createBasicWorld(): World {
  const world = new World();
  world
    .spawn({
      component: Camera,
      data: perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 100 }),
    })
    .unwrap();
  world
    .spawn({
      component: DirectionalLight,
      data: {
        direction: new Float32Array([0, -1, 0]),
        color: new Float32Array([1, 1, 1]),
        intensity: 2,
      },
    })
    .unwrap();
  world
    .spawn({
      component: Skylight,
      data: { color: new Float32Array([0.5, 0.65, 0.85]), intensity: 1 },
    })
    .unwrap();
  return world;
}

describe('StandardProfile.gi validation, freezing, and quality scaling', () => {
  it('accepts valid off and dynamic-gi profiles and rejects malformed GI fields', () => {
    expect(
      validateRenderProfile({ ...DEFAULT_STANDARD_PROFILE, gi: { mode: 'off' } }),
    ).toBeUndefined();
    expect(
      validateRenderProfile({
        ...DEFAULT_STANDARD_PROFILE,
        gi: {
          mode: 'dynamic-gi',
          gather: 'screen-probe',
          reflectionsEnabled: true,
          giIntensity: 1.5,
          raysPerProbe: 2,
          maxDistance: 48,
          skyColor: [0.4, 0.6, 0.9],
        },
      }),
    ).toBeUndefined();
    expect(
      validateRenderProfile({
        ...DEFAULT_STANDARD_PROFILE,
        gi: { mode: 'dynamic-gi', gather: 'irradiance-field' },
      }),
    ).toBeUndefined();

    // Rejects unknown mode, extra fields on off, invalid tuning ranges, and legacy diffuseGi
    expect(
      validateRenderProfile({
        ...DEFAULT_STANDARD_PROFILE,
        gi: { mode: 'screen-probe' as never },
      }),
    ).toContain("RenderProfile.gi.mode must be 'off' or 'dynamic-gi'");
    expect(
      validateRenderProfile({
        ...DEFAULT_STANDARD_PROFILE,
        gi: { mode: 'off', gather: 'screen-probe' } as unknown as StandardGiProfile,
      }),
    ).toContain("mode 'off' does not accept");
    expect(
      validateRenderProfile({
        ...DEFAULT_STANDARD_PROFILE,
        gi: { mode: 'dynamic-gi', raysPerProbe: 8 as never },
      }),
    ).toContain('RenderProfile.gi.raysPerProbe is invalid');
    expect(
      validateRenderProfile({
        ...DEFAULT_STANDARD_PROFILE,
        diffuseGi: { gather: 'screen-probe' },
      } as never),
    ).toContain("unsupported field 'diffuseGi'");
  });

  it('freezes StandardProfile.gi and applies DynamicGi HWRT scalability tiers', () => {
    const profile = renderProfileForRequirements({
      gi: {
        mode: 'dynamic-gi',
        gather: 'screen-probe',
        lightingMode: 'hit-lighting-for-reflections',
        surfaceCacheAtlasSize: 4096,
        surfaceCacheMaxLightsPerTile: 8,
        surfaceCacheMaxCapturesPerFrame: 300,
        rcTraceBudget: 150,
        maxReflectionRoughness: 0.4,
        maxReflectionBounces: 2,
        skyColor: [0.3, 0.5, 0.8],
      },
    });
    const frozen = freezeRenderProfile(profile);
    expect(Object.isFrozen(frozen.gi)).toBe(true);
    if (frozen.gi?.mode === 'dynamic-gi') {
      expect(Object.isFrozen(frozen.gi.skyColor)).toBe(true);
    }

    const low = renderProfileForQuality(profile, {
      resolution: 'high',
      shadows: 'high',
      ambientOcclusion: 'high',
      reflections: 'low',
      globalIllumination: 'low',
      volumetrics: 'high',
      textures: 'high',
      shading: 'high',
    });
    expect(validateRenderProfile(low)).toBeUndefined();
    expect(low.gi).toEqual({ mode: 'off' });

    const medium = renderProfileForQuality(profile, {
      resolution: 'high',
      shadows: 'high',
      ambientOcclusion: 'high',
      reflections: 'medium',
      globalIllumination: 'medium',
      volumetrics: 'high',
      textures: 'high',
      shading: 'high',
    });
    expect(validateRenderProfile(medium)).toBeUndefined();
    expect(medium.gi).toMatchObject({
      mode: 'dynamic-gi',
      gather: 'irradiance-field',
      surfaceCacheAtlasSize: 2048,
      surfaceCacheMaxLightsPerTile: 4,
      surfaceCacheMaxCapturesPerFrame: 100,
      radiosityEnabled: true,
      radiosityUpdateFactor: 128,
      rcTraceBudget: 64,
      reflectionsEnabled: false,
      maxReflectionRoughness: 0.25,
      maxReflectionBounces: 1,
      lightingMode: 'surface-cache',
      secondaryReflectionsAllowed: false,
      rtSkinningEnabled: false,
      maxDynamicBlasUpdatesPerFrame: 1000,
    });

    const high = renderProfileForQuality(profile, {
      resolution: 'high',
      shadows: 'high',
      ambientOcclusion: 'high',
      reflections: 'high',
      globalIllumination: 'high',
      volumetrics: 'high',
      textures: 'high',
      shading: 'high',
    });
    expect(validateRenderProfile(high)).toBeUndefined();
    expect(high.gi).toMatchObject({
      mode: 'dynamic-gi',
      gather: 'screen-probe',
      surfaceCacheAtlasSize: 3584,
      surfaceCacheMaxLightsPerTile: 4,
      surfaceCacheMaxCapturesPerFrame: 200,
      radiosityUpdateFactor: 128,
      rcTraceBudget: 100,
      reflectionsEnabled: true,
      maxReflectionRoughness: 0.25,
      maxReflectionBounces: 1,
      lightingMode: 'surface-cache',
      // High (@2) allows Single-Layer Water reflections (while keeping Front-Layer disabled).
      secondaryReflectionsAllowed: true,
      reflFrontLayerEnable: false,
      rtSkinningEnabled: true,
      maxDynamicBlasUpdatesPerFrame: 0,
    });

    const off = renderProfileForQuality(profile, {
      resolution: 'high',
      shadows: 'high',
      ambientOcclusion: 'high',
      reflections: 'high',
      globalIllumination: 'off',
      volumetrics: 'high',
      textures: 'high',
      shading: 'high',
    });
    expect(off.gi).toEqual({ mode: 'off' });

    const restored = renderProfileForQuality(profile, {
      resolution: 'epic',
      shadows: 'epic',
      ambientOcclusion: 'epic',
      reflections: 'epic',
      globalIllumination: 'epic',
      volumetrics: 'epic',
      textures: 'epic',
      shading: 'epic',
    });
    expect(validateRenderProfile(restored)).toBeUndefined();
    expect(restored.gi).toMatchObject({
      mode: 'dynamic-gi',
      gather: 'screen-probe',
      lightingMode: 'hit-lighting-for-reflections',
      surfaceCacheAtlasSize: 4096,
      surfaceCacheMaxLightsPerTile: 8,
      surfaceCacheMaxCapturesPerFrame: 300,
      radiosityUpdateFactor: 64,
      rcTraceBudget: 150,
      reflectionsEnabled: true,
      maxReflectionRoughness: 0.4,
      maxReflectionBounces: 2,
      secondaryReflectionsAllowed: true,
      rtSkinningEnabled: true,
      maxDynamicBlasUpdatesPerFrame: 0,
    });
  });
});

describe('resolveKernelHwrtCapability', () => {
  it('reports exact closed fallback reasons across WebGPU, WebGL2, native no-feature and HWRT-capable kernels', () => {
    const webgpu = createMockKernel({
      backendKind: 'rust-wgpu-wasm',
      supportsSceneAccel: false,
    });
    expect(resolveKernelHwrtCapability(webgpu.kernel)).toEqual({
      supported: false,
      reason: 'backend-has-no-ray-query',
    });

    const webgl2 = createMockKernel({
      backendKind: 'rust-wgpu-wasm',
      supportsSceneAccel: false,
    });
    expect(resolveKernelHwrtCapability(webgl2.kernel)).toEqual({
      supported: false,
      reason: 'backend-has-no-ray-query',
    });

    const nativeNoFeature = createMockKernel({
      backendKind: 'rust-wgpu-native',
      supportsSceneAccel: false,
    });
    expect(resolveKernelHwrtCapability(nativeNoFeature.kernel)).toEqual({
      supported: false,
      reason: 'adapter-lacks-feature',
    });

    const nativeHwrt = createMockKernel({
      backendKind: 'rust-wgpu-native',
      supportsSceneAccel: true,
    });
    expect(resolveKernelHwrtCapability(nativeHwrt.kernel)).toEqual({ supported: true });
  });
});

describe('KernelRenderHost GI lifecycle, fallback, and diagnostics', () => {
  it('exposes one constant sky color and honors physical sky intensity edits', () => {
    const { kernel } = createMockKernel({ backendKind: 'rust-wgpu-wasm' });
    const host = createKernelRenderHost(kernel, {
      renderPlugins: [standard3dPlugin()],
      targetCapabilities: ['webgpu', 'ray-query'],
      headless: true,
      autoSyncEcsFeatures: false,
    }).unwrap();
    const world = createBasicWorld();
    const [first] = Array.from(world.query({ read: [Skylight] }).unwrap());
    if (!first) throw new Error('Missing Skylight fixture');
    const sky = first.entity;
    const render = () => host.renderWorld(world, { width: 64, height: 64 });
    try {
      world.spawn({ component: Atmosphere, data: { aerialPerspectiveDistanceScale: 0 } }).unwrap();
      expect(render().ok).toBe(true);
      expect(Skylight.fields).not.toHaveProperty('ambientIrradiance');
      expect(Skylight.fields).not.toHaveProperty('groundColor');
      for (const intensity of [0, 1, 0]) {
        world.set(sky, Skylight, { color: [0.02, 0.04, 0.08], intensity }).unwrap();
        expect(render().ok).toBe(true);
        expect(host.getSkylightDiagnostics()?.source).toBe('physical-atmosphere');
        if (intensity === 0) expect(host.getSkylightDiagnostics()?.status).toBe('disabled');
      }
    } finally {
      host.dispose();
    }
  });

  it('reads the selected Skylight once for extraction, feature sync and resource binding', () => {
    const { kernel } = createMockKernel({ backendKind: 'rust-wgpu-wasm' });
    const host = createKernelRenderHost(kernel, {
      renderPlugins: [standard3dPlugin()],
      targetCapabilities: ['webgpu', 'ray-query'],
      headless: true,
    }).unwrap();
    const world = createBasicWorld();
    const queries = vi.spyOn(world, 'query');
    try {
      expect(host.renderWorld(world, { width: 64, height: 64 }).ok).toBe(true);
      expect(queries.mock.calls.filter(([q]) => q.read?.includes(Skylight))).toHaveLength(1);
      expect(host.getSkylightDiagnostics()?.source).toBe('legacy-hemisphere');
    } finally {
      queries.mockRestore();
      host.dispose();
    }
  });

  it('falls back honestly to off on no-HWRT backends without compiling ray-query shaders', () => {
    const { kernel, tracker } = createMockKernel({
      backendKind: 'rust-wgpu-wasm',
      supportsSceneAccel: false,
    });
    const host = createKernelRenderHost(kernel, {
      renderPlugins: [standard3dPlugin()],
      targetCapabilities: ['webgpu', 'ray-query'],
      headless: true,
      gi: { mode: 'dynamic-gi', gather: 'screen-probe' },
    }).unwrap();
    const world = createBasicWorld();

    try {
      // Zero DynamicGi shaders were registered before or during fallback.
      expect(tracker.registeredShaders.some((label) => label.includes('dynamic-gi'))).toBe(false);

      const expectedFallback = {
        requestedMode: 'dynamic-gi',
        effectiveMode: 'off',
        gather: 'screen-probe',
        fallbackReason: 'backend-has-no-ray-query',
        active: false,
        activePasses: [],
      };
      expect(host.getGiDiagnostics()).toEqual(expectedFallback);
      expect(host.getFeatureDiagnostics().gi).toEqual(expectedFallback);
      const entry = host
        .getFeatureDiagnostics()
        .find((d) => d.identity === DYNAMIC_GI_FEATURE_IDENTITY);
      expect(entry?.status).toBe('disabled');
      expect(entry?.inspection).toEqual(expectedFallback);

      // Same scene renders frames cleanly under fallback.
      expect(host.renderWorld(world, { width: 64, height: 64 }).ok).toBe(true);

      // Toggling to off on the same scene updates diagnostics cleanly.
      expect(host.setGiConfig({ mode: 'off' }).ok).toBe(true);
      expect(host.getGiDiagnostics()).toEqual({
        requestedMode: 'off',
        effectiveMode: 'off',
        gather: null,
        fallbackReason: 'disabled-by-config',
        active: false,
        activePasses: [],
      });
      expect(host.getFeatureDiagnostics().gi).toEqual(host.getGiDiagnostics());
    } finally {
      host.dispose();
    }
  });

  it('toggles dynamic-gi -> off -> dynamic-gi cleanly on the same scene when HWRT is supported', () => {
    const { kernel, tracker } = createMockKernel({
      backendKind: 'rust-wgpu-native',
      supportsSceneAccel: true,
    });
    const host = createKernelRenderHost(kernel, {
      renderPlugins: [standard3dPlugin()],
      targetCapabilities: ['webgpu', 'ray-query'],
      headless: true,
      gi: { mode: 'dynamic-gi', gather: 'screen-probe' },
    }).unwrap();
    const world = createBasicWorld();

    try {
      expect(tracker.registeredShaders.some((label) => label.includes('dynamic-gi'))).toBe(true);
      expect(host.getGiDiagnostics()).toMatchObject({
        requestedMode: 'dynamic-gi',
        effectiveMode: 'dynamic-gi',
        gather: 'screen-probe',
        fallbackReason: null,
        active: true,
      });

      expect(host.renderWorld(world, { width: 64, height: 64 }).ok).toBe(true);
      const activeDiag = host.getGiDiagnostics();
      expect(activeDiag.active).toBe(true);
      expect(activeDiag.activePasses.length).toBeGreaterThan(0);
      expect(activeDiag.activePasses.every((p) => p.startsWith('kernel.dynamic-gi.'))).toBe(true);
      expect(host.getFeatureDiagnostics().gi).toEqual(activeDiag);

      // Turn OFF on the same scene
      expect(host.setGiConfig({ mode: 'off' }).ok).toBe(true);
      const offDiag = host.getGiDiagnostics();
      expect(offDiag).toEqual({
        requestedMode: 'off',
        effectiveMode: 'off',
        gather: null,
        fallbackReason: 'disabled-by-config',
        active: false,
        activePasses: [],
      });
      expect(host.renderWorld(world, { width: 64, height: 64 }).ok).toBe(true);

      // Turn ON again with irradiance-field gather without re-registering shaders
      const shaderCountBefore = tracker.registeredShaders.length;
      expect(
        host.setGiConfig({
          mode: 'dynamic-gi',
          gather: 'irradiance-field',
          reflectionsEnabled: false,
        }).ok,
      ).toBe(true);
      expect(tracker.registeredShaders.length).toBe(shaderCountBefore);
      expect(host.renderWorld(world, { width: 64, height: 64 }).ok).toBe(true);
      const ifDiag = host.getGiDiagnostics();
      expect(ifDiag).toMatchObject({
        requestedMode: 'dynamic-gi',
        effectiveMode: 'dynamic-gi',
        gather: 'irradiance-field',
        fallbackReason: null,
        active: true,
      });
      // Re-configuring an existing DynamicGi feature must forward setParams() so screen-probe and
      // reflection passes are genuinely skipped rather than staying stuck on the first config.
      expect(ifDiag.activePasses.some((p) => p.includes('.sp-'))).toBe(false);
      expect(ifDiag.activePasses.some((p) => p.includes('.refl-'))).toBe(false);
    } finally {
      host.dispose();
    }
  });

  it('records feature-init-failed instead of swallowing DynamicGi shader init errors', () => {
    const { kernel, tracker } = createMockKernel({
      backendKind: 'rust-wgpu-native',
      supportsSceneAccel: true,
    });
    tracker.failDynamicGiShader = true;
    const host = createKernelRenderHost(kernel, {
      renderPlugins: [standard3dPlugin()],
      targetCapabilities: ['webgpu', 'ray-query'],
      headless: true,
    }).unwrap();

    try {
      const res = host.setGiConfig({ mode: 'dynamic-gi', gather: 'screen-probe' });
      expect(res.ok).toBe(false);
      const diag = host.getGiDiagnostics();
      expect(diag.requestedMode).toBe('dynamic-gi');
      expect(diag.effectiveMode).toBe('off');
      expect(diag.fallbackReason).toBe('feature-init-failed');
      expect(diag.active).toBe(false);
      expect(diag.activePasses).toEqual([]);
      expect(diag.error).toContain('simulated shader compile failure');
      const entry = host
        .getFeatureDiagnostics()
        .find((d) => d.identity === DYNAMIC_GI_FEATURE_IDENTITY);
      expect(entry?.status).toBe('failed');
    } finally {
      host.dispose();
    }
  });

  it('records structured fallback diagnostics in EcsAutowireSync without swallowing errors', () => {
    const world = createBasicWorld();
    const sync = new EcsAutowireSync({ mode: 'screen-probe' });
    sync.sync(world, {
      outputFormat: 'rgba8unorm',
      enableAtmosphereSky: () =>
        ok({
          feature: { name: 'a', stage: 'pre-opaque', install: () => ok(undefined) },
          setSunDirection: () => {},
          setParams: () => {},
          setCloudShadowSource: () => {},
          dispose: () => {},
        }),
      enableGtao: () =>
        ok({
          feature: { name: 'g', stage: 'post-opaque', install: () => ok(undefined) },
          setParams: () => {},
          dispose: () => {},
        }),
      enableSsr: () =>
        ok({
          feature: { name: 's', stage: 'post-opaque', install: () => ok(undefined) },
          dispose: () => {},
        }),
      enableTaa: () =>
        ok({
          feature: { name: 't', stage: 'post-process', install: () => ok(undefined) },
          resetHistory: () => {},
          setBlendFactor: () => {},
          setSceneVelocityProvider: () => {},
          getLastResetReason: () => undefined,
          dispose: () => {},
        }),
      enableVolumetricFog: () =>
        ok({
          feature: { name: 'v', stage: 'post-opaque', install: () => ok(undefined) },
          featureName: 'v',
          setMedia: () => false,
          setGlobalFog: () => false,
          setLightFunctionAtlas: () => {},
          setQuality: () => false,
          configureExtent: () => false,
          resetHistory: () => {},
          trimHistory: () => {},
          inspect: () => ({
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
          }),
          dispose: () => {},
        }),
      enableDynamicGi: () =>
        kernelErr(
          'kernel-capability-unsupported',
          'enableDynamicGi',
          'native Rust wgpu backend',
          'native-tlas-unavailable',
        ),
      setFeatureEnabled: () => true,
    });
    const diag = sync.getDynamicGiDiagnostics();
    expect(diag.requestedMode).toBe('dynamic-gi');
    expect(diag.effectiveMode).toBe('off');
    expect(diag.fallbackReason).toBe('native-tlas-unavailable');
    expect(diag.active).toBe(false);
    expect(diag.error).toContain('native-tlas-unavailable');
  });

  it('validates maxReflectionBounces as integer 1..64 in StandardDynamicGi profiles', () => {
    expect(
      validateRenderProfile({
        ...DEFAULT_STANDARD_PROFILE,
        gi: { mode: 'dynamic-gi', maxReflectionBounces: 1 },
      }),
    ).toBeUndefined();
    expect(
      validateRenderProfile({
        ...DEFAULT_STANDARD_PROFILE,
        gi: { mode: 'dynamic-gi', maxReflectionBounces: 2 },
      }),
    ).toBeUndefined();
    expect(
      validateRenderProfile({
        ...DEFAULT_STANDARD_PROFILE,
        gi: { mode: 'dynamic-gi', maxReflectionBounces: 8 },
      }),
    ).toBeUndefined();
    expect(
      validateRenderProfile({
        ...DEFAULT_STANDARD_PROFILE,
        gi: { mode: 'dynamic-gi', maxReflectionBounces: 64 },
      }),
    ).toBeUndefined();
    expect(
      validateRenderProfile({
        ...DEFAULT_STANDARD_PROFILE,
        gi: { mode: 'dynamic-gi', maxReflectionBounces: 0 },
      }),
    ).toContain('maxReflectionBounces');
    expect(
      validateRenderProfile({
        ...DEFAULT_STANDARD_PROFILE,
        gi: { mode: 'dynamic-gi', maxReflectionBounces: 65 },
      }),
    ).toContain('maxReflectionBounces');
  });

  it('exposes surface-cache and dynamicGi overview viewport output modes', () => {
    expect(isViewportOutputMode('surface-cache-card-placement')).toBe(true);
    expect(isViewportOutputMode('surface-cache-cards-3d')).toBe(true);
    expect(isViewportOutputMode('dynamic-gi-overview')).toBe(true);
    expect(isViewportOutputMode('dynamic-gi-performance-overview')).toBe(true);
    const ext = createViewportOutputExtension('surface-cache-card-placement');
    expect(ext.getMode()).toBe('surface-cache-card-placement');
    ext.setMode('surface-cache-cards-3d');
    expect(ext.getMode()).toBe('surface-cache-cards-3d');
    ext.setMode('dynamic-gi-overview');
    expect(ext.getMode()).toBe('dynamic-gi-overview');
    ext.setMode('dynamic-gi-performance-overview');
    expect(ext.getMode()).toBe('dynamic-gi-performance-overview');
    ext.setMode('surface-cache-cards-3d');
    expect(ext.getMode()).toBe('surface-cache-cards-3d');
    const resolved = ext.resolveView({
      deviceCaps: { storageBuffer: true, maxColorAttachments: 4, backendKind: 'native-wgpu' },
      deviceLimits: { maxColorAttachmentBytesPerSample: 64 },
      profile: DEFAULT_STANDARD_PROFILE,
      ambientOcclusionEnabled: true,
      compactGbuffer: false,
      hasReceiverGeometry: true,
    });
    expect(resolved.effectiveMode).toBe('surface-cache-cards-3d');
    expect(resolved.topologyBucket).toBe('lighting-only');
  });

  it('admits Deferred G-Buffer unpack and reports pipeline-missing-gbuffer when a path omits GBuffer', () => {
    const { kernel } = createMockKernel({
      backendKind: 'rust-wgpu-native',
      supportsSceneAccel: true,
    });
    const host = createKernelRenderHost(kernel, {
      renderPlugins: [standard3dPlugin()],
      targetCapabilities: ['webgpu', 'ray-query'],
      headless: true,
      gi: { mode: 'dynamic-gi', gather: 'screen-probe' },
    }).unwrap();
    const world = createBasicWorld();

    try {
      // Deferred full path must admit DynamicGi via deferred-gbuf-unpack and composite.
      expect(
        host.renderWorld(world, {
          width: 64,
          height: 64,
          renderPath: 'deferred',
        }).ok,
      ).toBe(true);
      const defDiag = host.getGiDiagnostics();
      expect(defDiag.active).toBe(true);
      expect(defDiag.effectiveMode).toBe('dynamic-gi');
      expect(defDiag.fallbackReason).toBeNull();
      expect(defDiag.activePasses).toContain('kernel.dynamic-gi.deferred-gbuf-unpack');
      expect(defDiag.activePasses).toContain('kernel.dynamic-gi.composite');

      // Deferred compact path (r32uint) must also admit DynamicGi cleanly.
      expect(
        host.renderWorld(world, {
          width: 64,
          height: 64,
          renderPath: 'deferred',
          compactGbuffer: true,
        }).ok,
      ).toBe(true);
      const compactDiag = host.getGiDiagnostics();
      expect(compactDiag.active).toBe(true);
      expect(compactDiag.effectiveMode).toBe('dynamic-gi');
      expect(compactDiag.fallbackReason).toBeNull();
      expect(compactDiag.activePasses).toContain('kernel.dynamic-gi.deferred-gbuf-unpack');

      // Forward without MRT GBuffer does not admit DynamicGi: diagnostics must honestly report fallback.
      expect(
        host.renderWorld(world, {
          width: 64,
          height: 64,
          renderPath: 'forward',
          mrtGBuffer: false,
        }).ok,
      ).toBe(true);
      const skippedDiag = host.getGiDiagnostics();
      expect(skippedDiag).toEqual({
        requestedMode: 'dynamic-gi',
        effectiveMode: 'off',
        gather: 'screen-probe',
        fallbackReason: 'pipeline-missing-gbuffer',
        active: false,
        activePasses: [],
      });
      const featureEntry = host
        .getFeatureDiagnostics()
        .find((d) => d.identity === DYNAMIC_GI_FEATURE_IDENTITY);
      expect(featureEntry?.status).toBe('disabled');

      // Switching back to Deferred immediately recovers active DynamicGi diagnostics.
      expect(
        host.renderWorld(world, {
          width: 64,
          height: 64,
          renderPath: 'deferred',
        }).ok,
      ).toBe(true);
      const recoveredDiag = host.getGiDiagnostics();
      expect(recoveredDiag.active).toBe(true);
      expect(recoveredDiag.effectiveMode).toBe('dynamic-gi');
      expect(recoveredDiag.fallbackReason).toBeNull();
      expect(recoveredDiag.activePasses).toContain('kernel.dynamic-gi.composite');
    } finally {
      host.dispose();
    }
  });

  it('wires KernelRenderHost per-frame camera + DynamicGi RT cull config with zero inactive overhead', () => {
    const rtCullCalls: (KernelRtCullConfig | undefined)[] = [];
    const { kernel } = createMockKernel({
      backendKind: 'rust-wgpu-native',
      supportsSceneAccel: true,
    });
    const kernelWithCull: RenderKernelExecutionTarget = {
      ...kernel,
      setRtCullConfig(cfg) {
        rtCullCalls.push(cfg);
      },
    };
    const host = createKernelRenderHost(kernelWithCull, {
      renderPlugins: [standard3dPlugin()],
      targetCapabilities: ['webgpu', 'ray-query'],
      headless: true,
      autoSyncEcsFeatures: false,
    }).unwrap();
    const world = new World();
    const camEntity = world
      .spawn(
        { component: Transform, data: { pos: [12, 3, -8] } },
        {
          component: Camera,
          data: perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 100 }),
        },
      )
      .unwrap();
    world
      .spawn({
        component: DirectionalLight,
        data: {
          direction: new Float32Array([0, -1, 0]),
          color: new Float32Array([1, 1, 1]),
          intensity: 2,
        },
      })
      .unwrap();
    try {
      // Non-RT frame: zero setRtCullConfig calls.
      expect(host.renderWorld(world, { width: 64, height: 64, renderPath: 'deferred' }).ok).toBe(
        true,
      );
      expect(rtCullCalls).toHaveLength(0);

      // Apply medium quality budgets (@1 irradiance-field), then enable DynamicGi with explicit radius override.
      host.setQualityBudgets(
        resolveRenderQualityBudgets({
          resolution: 'medium',
          shadows: 'medium',
          ambientOcclusion: 'medium',
          reflections: 'medium',
          globalIllumination: 'medium',
          volumetrics: 'medium',
          textures: 'medium',
          shading: 'medium',
        }),
      );
      const handle = host
        .enableDynamicGi({
          nearFieldSceneRadius: 240,
          farFieldMaxTraceDistance: 7500,
          rtSkinningEnabled: true, // Explicit override wins over medium-tier default (false)
        })
        .unwrap();
      expect(handle.getRtCullParams()).toEqual({
        maxDistance: 240,
        farFieldMaxDistance: 7500,
        rtSkinningEnabled: true,
        maxDynamicBlasUpdatesPerFrame: 1000, // Inherited from medium-tier scalability default
        tlasBuildMode: 'fast-build',
        cardMinResolution: 2,
        cardMaxResolution: 256,
        cardTexelDensityScale: 50,
        cardClipSphereRadius: 25,
        skeletalMeshCards: false,
      });

      host
        .setGiConfig({
          mode: 'dynamic-gi',
          gather: 'screen-probe',
          nearFieldSceneRadius: 240,
          farFieldMaxTraceDistance: 7500,
          rtSkinningEnabled: true,
          maxDynamicBlasUpdatesPerFrame: 1000,
        })
        .unwrap();
      expect(host.renderWorld(world, { width: 64, height: 64, renderPath: 'deferred' }).ok).toBe(
        true,
      );
      expect(rtCullCalls).toHaveLength(1);
      expect(rtCullCalls[0]).toMatchObject({
        cameraPos: [12, 3, -8],
        maxDistance: 240,
        farFieldMaxDistance: 7500,
        useDistanceToBox: true,
        perInstanceCulling: true,
        cullingMode: 3,
        rtSkinningEnabled: true,
        maxDynamicBlasUpdatesPerFrame: 1000,
      });

      // Move camera -> next frame immediately receives updated camera position (no stale culling).
      world.set(camEntity, Transform, { pos: [50, 10, 25] }).unwrap();
      expect(host.renderWorld(world, { width: 64, height: 64, renderPath: 'deferred' }).ok).toBe(
        true,
      );
      expect(rtCullCalls).toHaveLength(2);
      expect(rtCullCalls[1]?.cameraPos).toEqual([50, 10, 25]);

      // Disable GI -> clears RT cull config once, then zero calls on subsequent inactive frames.
      host.setGiConfig({ mode: 'off' }).unwrap();
      expect(host.renderWorld(world, { width: 64, height: 64, renderPath: 'deferred' }).ok).toBe(
        true,
      );
      expect(rtCullCalls).toHaveLength(3);
      expect(rtCullCalls[2]).toBeUndefined();
      expect(host.renderWorld(world, { width: 64, height: 64, renderPath: 'deferred' }).ok).toBe(
        true,
      );
      expect(rtCullCalls).toHaveLength(3);
    } finally {
      host.dispose();
    }
  });
});
