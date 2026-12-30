import { Disabled, World } from '@forgeax/engine-ecs';
import {
  compileKernelRenderPipeline,
  createKernelStandardPipeline,
  type KernelAssetApi,
  type KernelRenderFeature,
  type KernelStandardCompositeFrameInput,
  type KernelStandardPipelineFrame,
  type KernelStandardSceneRenderer,
  mountRenderPluginsSync,
  ok,
  type RenderKernelExecutionTarget,
  RenderPluginSlotRegistry,
  renderProfileForQuality,
  renderProfileForRequirements,
  resolveRenderQualityBudgets,
  type SamplerId,
  type ShaderProgramId,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import { sssPlugin } from '@forgeax/engine-render-kernel/plugins/sss';
import { Transform } from '@forgeax/engine-scene';
import {
  buildStandardTopologyKey,
  normalizeSceneScale,
  resolveRenderScaledExtent,
} from '@forgeax/engine-shader/kernel-frame';
import { describe, expect, it, vi } from 'vitest';
import { Camera, DirectionalLight, DynamicResolution, perspective } from '../../index';
import { ACTIVE_CAMERA_KEY, setActiveCamera } from '../../systems/active-camera';
import { KernelRenderHost } from '../kernel-render-host';

function createMockHostEnvironment() {
  let nextId = 1;
  const registeredFeatures = new Map<string, KernelRenderFeature<KernelStandardPipelineFrame>>();
  const featureEnabled = new Map<string, boolean>();
  const compositeCalls: KernelStandardCompositeFrameInput[] = [];
  const defaultShadowSizes: number[] = [];

  const assets = {
    registerShaderProgram: vi.fn(() => ok(nextId++ as ShaderProgramId)),
    registerComputeProgram: vi.fn(() => ok(nextId++ as ShaderProgramId)),
    destroyShaderProgram: vi.fn(() => ok(undefined)),
    createSampler: vi.fn(() => ok(nextId++ as SamplerId)),
    destroySampler: vi.fn(() => ok(undefined)),
    createBuffer: vi.fn(() => ok(nextId++)),
    writeBuffer: vi.fn(() => ok(undefined)),
    destroyBuffer: vi.fn(() => ok(undefined)),
    createTexture: vi.fn(() => ok(nextId++ as TextureId)),
    writeTexture: vi.fn(() => ok(undefined)),
    destroyTexture: vi.fn(() => ok(undefined)),
    createDynamicTexture: vi.fn(() => ok(nextId++)),
    uploadDynamicTexture: vi.fn(() => ok(undefined)),
    destroyDynamicTexture: vi.fn(() => ok(undefined)),
    createBindingSet: vi.fn(() => ok(nextId++)),
    destroyBindingSet: vi.fn(() => ok(undefined)),
  } as unknown as KernelAssetApi;

  const kernel = {
    assets,
    backendKind: 'wgpu-webgpu',
    supportsCompute: () => true,
    supportsHdrColorTargets: () => true,
    supportsDepth32FloatStencil8: () => true,
    supportsRg11b10ufloatRenderable: () => true,
    supportsIndirectFirstInstance: () => false,
    supportsSceneAccel: () => false,
    rg16floatRenderable: () => true,
    rgba16floatRenderable: () => true,
    rgba32floatRenderable: () => true,
    deviceLimits: () => ({
      maxStorageBuffersPerShaderStage: 8,
      maxStorageTexturesPerShaderStage: 4,
      maxColorAttachments: 8,
    }),
    beginFrame: vi.fn(),
    submitFrame: vi.fn(() => ok({ frameId: 1, status: 'submitted' })),
  } as unknown as RenderKernelExecutionTarget & { readonly assets: KernelAssetApi };

  const slots = new RenderPluginSlotRegistry();
  mountRenderPluginsSync(slots, [sssPlugin]);
  const renderer = {
    slots,
    kernel,
    hdrFormat: 'rgba16float',
    outputFormat: 'rgba8unorm',
    supportsScene4Bgl: true,
    supportsCompute: true,
    supportsForwardExtras: true,
    supportsExtendedLighting: true,
    createSceneSource: () =>
      ok({
        namespace: 'ecs',
        hasMesh: () => false,
        ensureMesh: () => ok(1),
        removeMesh: () => {},
        hasMaterial: () => false,
        ensureMaterial: () => ok(1),
        removeMaterial: () => {},
        hasTexture: () => false,
        ensureTexture: () => ok(1),
        removeTexture: () => {},
        syncIncremental: () => ok({ upserted: 0, removed: 0, dirtyTransforms: 0, skipped: false }),
        dispose: () => {},
      }),
    registerFeature: vi.fn((f: KernelRenderFeature<KernelStandardPipelineFrame>) => {
      registeredFeatures.set(f.name, f);
      featureEnabled.set(f.name, f.enabled !== false);
      return ok(undefined);
    }),
    unregisterFeature: vi.fn((name: string) => {
      featureEnabled.delete(name);
      return registeredFeatures.delete(name);
    }),
    setFeatureEnabled: vi.fn((name: string, enabled: boolean) => {
      if (!registeredFeatures.has(name)) return false;
      featureEnabled.set(name, enabled);
      return true;
    }),
    listFeatures: vi.fn(() =>
      Array.from(registeredFeatures.keys()).map((name) => ({
        name,
        enabled: featureEnabled.get(name) ?? false,
      })),
    ),
    setDefaultShadowMapSize: vi.fn((size: number) => {
      defaultShadowSizes.push(size);
    }),
    prepareShadowAtlas: vi.fn(),
    renderCompositeFrame: vi.fn((input: KernelStandardCompositeFrameInput) => {
      compositeCalls.push(input);
      return ok({ frameId: compositeCalls.length, status: 'submitted' });
    }),
    getExecutedPassNames: vi.fn(() => []),
    setTrimHook: vi.fn(),
    invalidateFeatureGraph: vi.fn(),
    registerExternalTexture: vi.fn(),
    unregisterExternalTexture: vi.fn(() => true),
    resetVisibleSurfaceHzb: vi.fn(),
    setMotionBlurVelocityViewProvider: vi.fn(),
    dispose: vi.fn(),
  } as unknown as KernelStandardSceneRenderer;

  const host = KernelRenderHost.fromRenderer(renderer, { autoSyncEcsFeatures: false }).unwrap();
  return { host, compositeCalls, defaultShadowSizes, registeredFeatures, featureEnabled };
}

function createTestWorldWithSun() {
  const world = new World();
  world
    .spawn(
      { component: Transform, data: { pos: [0, 3, 6] } },
      { component: Camera, data: perspective({ fov: Math.PI / 3, near: 0.1, far: 100 }) },
    )
    .unwrap();
  world
    .spawn(
      { component: Transform, data: { pos: [0, 10, 0] } },
      {
        component: DirectionalLight,
        data: { intensity: 3, castShadow: true, mapSize: 2048, cascadeCount: 4 },
      },
    )
    .unwrap();
  return world;
}

describe('KernelRenderHost quality budget propagation & active GBuffer gating', () => {
  it.each([
    'low',
    'medium',
    'high',
  ] as const)('uses the same mobile fast aerial volume at %s, preserving author overrides', (tier) => {
    const groups = {
      resolution: tier,
      shadows: tier,
      ambientOcclusion: tier,
      reflections: tier,
      globalIllumination: tier,
      volumetrics: tier,
      textures: tier,
      shading: tier,
    };
    const mobile = renderProfileForQuality(undefined, groups, undefined, undefined, true);
    expect(mobile.atmosphere).toMatchObject({
      aerialPerspectiveQuality: 'fast',
      sampleCountMaxPerSlice: 1,
    });
    expect(mobile.quality?.fastAerialDepth).toBe(4);
    const authored = renderProfileForRequirements({
      atmosphere: { aerialPerspectiveQuality: 'rgb', sampleCountMaxPerSlice: 7 },
    });
    expect(
      renderProfileForQuality(authored, groups, undefined, undefined, true).atmosphere,
    ).toEqual(authored.atmosphere);
    expect(renderProfileForQuality(undefined, groups).atmosphere).toBeUndefined();
    const desktop = renderProfileForRequirements({ atmosphereLutModel: 'desktop-lut' });
    expect(renderProfileForQuality(desktop, groups, undefined, undefined, true).atmosphere).toEqual(
      desktop.atmosphere,
    );
  });

  it('propagates low / medium / high quality budgets to renderScale, shadowMapSize, cascadeCount, and shadow refresh', () => {
    const { host, compositeCalls, defaultShadowSizes } = createMockHostEnvironment();
    const world = createTestWorldWithSun();

    // 1. Medium quality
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
    expect(host.renderWorld(world, { width: 720, height: 1358, renderPath: 'forward' }).ok).toBe(
      true,
    );
    const mediumCall = compositeCalls.at(-1);
    expect(mediumCall?.renderScale).toBe(0.75);
    expect(mediumCall?.lights?.[0]?.shadowMapSize).toBe(1024);
    expect(mediumCall?.lights?.[0]?.cascadeCount).toBe(2);
    expect(mediumCall?.shadowCastersRevision).toBeDefined();
    expect(defaultShadowSizes).toContain(1024);

    // 2. Low quality (with directOutput)
    host.setQualityBudgets(
      resolveRenderQualityBudgets({
        resolution: 'low',
        shadows: 'low',
        ambientOcclusion: 'low',
        reflections: 'low',
        globalIllumination: 'low',
        volumetrics: 'low',
        textures: 'low',
        shading: 'low',
      }),
    );
    expect(
      host.renderWorld(world, {
        width: 720,
        height: 1358,
        renderPath: 'forward',
        directOutput: true,
        forwardPrepass: false,
      }).ok,
    ).toBe(true);
    const lowCall = compositeCalls.at(-1);
    expect(lowCall?.renderScale).toBe(0.5);
    expect(lowCall?.directOutput).toBe(true);
    expect(lowCall?.lights?.[0]?.shadowMapSize).toBe(512);
    expect(lowCall?.lights?.[0]?.cascadeCount).toBe(1);
    expect(defaultShadowSizes).toContain(512);

    // 3. High quality restores full 1.0x scale, 2048 shadowMapSize, and 4 cascades
    host.setQualityBudgets(
      resolveRenderQualityBudgets({
        resolution: 'high',
        shadows: 'high',
        ambientOcclusion: 'high',
        reflections: 'high',
        globalIllumination: 'high',
        volumetrics: 'high',
        textures: 'high',
        shading: 'high',
      }),
    );
    expect(host.renderWorld(world, { width: 720, height: 1358, renderPath: 'forward' }).ok).toBe(
      true,
    );
    const highCall = compositeCalls.at(-1);
    expect(highCall?.renderScale).toBeUndefined();
    expect(highCall?.lights?.[0]?.shadowMapSize).toBe(2048);
    expect(highCall?.lights?.[0]?.cascadeCount).toBe(4);
    expect(defaultShadowSizes).toContain(2048);

    // 4. High quality honors an explicitly authored 4096 shadow map while keeping default at 2048
    const world4k = new World();
    world4k
      .spawn(
        { component: Transform, data: { pos: [0, 3, 6] } },
        { component: Camera, data: perspective({ fov: Math.PI / 3, near: 0.1, far: 100 }) },
      )
      .unwrap();
    world4k
      .spawn(
        { component: Transform, data: { pos: [0, 10, 0] } },
        {
          component: DirectionalLight,
          data: { intensity: 3, castShadow: true, mapSize: 4096, cascadeCount: 4 },
        },
      )
      .unwrap();
    expect(host.renderWorld(world4k, { width: 720, height: 1358, renderPath: 'forward' }).ok).toBe(
      true,
    );
    expect(compositeCalls.at(-1)?.lights?.[0]?.shadowMapSize).toBe(4096);
  });

  it('omits dead standard-gbuffer pass in Forward mode when registered GBuffer features are disabled, and restores it when active', () => {
    const { host, compositeCalls, registeredFeatures, featureEnabled } =
      createMockHostEnvironment();
    const world = createTestWorldWithSun();

    // Register SSS (which passes needsGBuffer = true)
    const sssRes = host.enableSubsurfaceScatter({ enabled: true });
    expect(sssRes.ok).toBe(true);
    if (!sssRes.ok) return;
    const sssName = sssRes.value.feature.name;

    // While SSS is enabled, Forward mode legitimately requests mrtGBuffer: true
    expect(host.renderWorld(world, { width: 800, height: 600, renderPath: 'forward' }).ok).toBe(
      true,
    );
    expect(compositeCalls.at(-1)?.mrtGBuffer).toBe(true);

    // When SSS is disabled (0 active consumers), Forward mode MUST NOT request mrtGBuffer: true
    host.setFeatureEnabled(sssName, false);
    expect(host.renderWorld(world, { width: 800, height: 600, renderPath: 'forward' }).ok).toBe(
      true,
    );
    const disabledCall = compositeCalls.at(-1);
    expect(disabledCall?.mrtGBuffer).toBe(false);

    // Compile the real RenderPath Forward graph from that call and verify 0 standard-gbuffer pass
    const activeFeatures = Array.from(registeredFeatures.values()).map((f) => ({
      ...f,
      enabled: featureEnabled.get(f.name) ?? false,
    }));
    const built = buildStandardTopologyKey(
      {
        width: 800,
        height: 600,
        camera: disabledCall.camera,
        lights: disabledCall.lights,
        mrtGBuffer: disabledCall.mrtGBuffer,
      },
      {
        hdrFormat: 'rgba16float',
        outputFormat: 'rgba8unorm',
        bloomFormat: 'rgba16float',
        headless: false,
        supportsScene4Bgl: true,
        supportsCompute: true,
        compositeOnly: false,
        supportsHzbOcclusion: false,
        hasShadowLight: true,
        hasStaticShadowLayer: false,
        shadowAtlasDim: 2048,
        shadowAtlasHeight: 2048,
        primaryShadowTileDim: 2048,
        hasTransparent: false,
        hasDebugLines: false,
        hasUiOverlay: false,
        directTargetOutput: false,
        outputColorFormats: ['rgba8unorm'],
        hasExternalOutputTarget: false,
        hasExternalDepthTarget: false,
        hasBackgroundTexture: false,
        hasStencil: false,
        supportsDepth32FloatStencil8: true,
        hasTransmission: false,
        hasContactShadow: false,
        hasForwardOnlyDeferred: false,
        hasFullDeferredContextY: false,
        hasOpaqueDepthSnapshot: false,
        hasOpaqueColorSnapshot: false,
        hasSingleLayerMedium: false,
        waterUnderwater: false,
        hasTypedShadowArrays: true,
        csmArrayLayers: 4,
        spotArrayLayers: 0,
        pointCubeArrayLayers: 0,
      },
      activeFeatures,
    );
    const graph = compileKernelRenderPipeline(
      createKernelStandardPipeline(built.topology),
      activeFeatures,
      { surfaceSize: { width: 800, height: 600 } },
    );
    expect(graph.ok).toBe(true);
    if (graph.ok) {
      const passNames = graph.value.inspect().passes.map((p) => p.name);
      expect(passNames).not.toContain('standard-gbuffer');
    }

    // Re-enabling SSS immediately restores mrtGBuffer: true
    host.setFeatureEnabled(sssName, true);
    expect(host.renderWorld(world, { width: 800, height: 600, renderPath: 'forward' }).ok).toBe(
      true,
    );
    expect(compositeCalls.at(-1)?.mrtGBuffer).toBe(true);
  });

  it('excludes Disabled cameras from DynamicResolution reads while another camera coexists and recovers on re-enable', () => {
    const { host, compositeCalls } = createMockHostEnvironment();
    const world = new World();
    const camA = world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 5] } },
        { component: Camera, data: perspective({ fov: 1, aspect: 16 / 9, near: 0.1, far: 100 }) },
        { component: DynamicResolution, data: { minScale: 0.5, maxScale: 0.6 } },
      )
      .unwrap();
    const camB = world
      .spawn(
        { component: Transform, data: { pos: [2, 0, 5] } },
        { component: Camera, data: perspective({ fov: 1, aspect: 16 / 9, near: 0.1, far: 100 }) },
        { component: DynamicResolution, data: { minScale: 0.5, maxScale: 0.8 } },
      )
      .unwrap();
    setActiveCamera(world, camA);

    // Enabled camA uses its own scale.
    expect(host.renderWorld(world, { width: 640, height: 360, renderPath: 'forward' }).ok).toBe(
      true,
    );
    expect(compositeCalls.at(-1)?.renderScale).toBeCloseTo(0.6, 5);

    // Disabling camA must not read camA's DynamicResolution or steal camB's scale.
    world.addComponent(camA, { component: Disabled, data: {} }).unwrap();
    expect(
      host.renderWorld(world, {
        width: 640,
        height: 360,
        renderPath: 'forward',
        cameraEntity: camA,
      }).ok,
    ).toBe(true);
    expect(compositeCalls.at(-1)?.renderScale).toBeUndefined();
    expect(host.renderWorld(world, { width: 640, height: 360, renderPath: 'forward' }).ok).toBe(
      true,
    );
    expect(compositeCalls.at(-1)?.renderScale).toBeUndefined();

    // Coexisting enabled camB retains its own scale explicitly and via fallback query when ActiveCamera is absent.
    expect(
      host.renderWorld(world, {
        width: 640,
        height: 360,
        renderPath: 'forward',
        cameraEntity: camB,
      }).ok,
    ).toBe(true);
    expect(compositeCalls.at(-1)?.renderScale).toBeCloseTo(0.8, 5);
    world.removeResource(ACTIVE_CAMERA_KEY);
    expect(host.renderWorld(world, { width: 640, height: 360, renderPath: 'forward' }).ok).toBe(
      true,
    );
    expect(compositeCalls.at(-1)?.renderScale).toBeCloseTo(0.8, 5);

    // Re-enabling camA immediately restores camA's DynamicResolution scale.
    world.removeComponent(camA, Disabled).unwrap();
    setActiveCamera(world, camA);
    expect(
      host.renderWorld(world, {
        width: 640,
        height: 360,
        renderPath: 'forward',
        cameraEntity: camA,
      }).ok,
    ).toBe(true);
    expect(compositeCalls.at(-1)?.renderScale).toBeCloseTo(0.6, 5);

    // Removing DynamicResolution from camA does not fall back to camB.
    world.removeComponent(camA, DynamicResolution).unwrap();
    expect(
      host.renderWorld(world, {
        width: 640,
        height: 360,
        renderPath: 'forward',
        cameraEntity: camA,
      }).ok,
    ).toBe(true);
    expect(compositeCalls.at(-1)?.renderScale).toBeUndefined();
  });
});

describe('fixed mobile scene extent', () => {
  it.each([
    [2253, 1080, 540],
    [1080, 2253, 720],
    [1440, 3200, 540],
    [720, 1438, 540],
    [480, 960, 720],
  ])('keeps the requested short side of %i x %i at %i without upscaling', (w, h, cap) => {
    const scale = normalizeSceneScale(Math.min(1, cap / Math.min(w, h)), true);
    const size = resolveRenderScaledExtent(w, h, scale, true);
    expect(Math.min(size.width, size.height)).toBe(Math.min(w, h, cap));
    expect(Math.abs(size.width - w * scale)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(size.height - h * scale)).toBeLessThanOrEqual(0.5);
  });
  it('keeps the adaptive lattice independent of fixed pixel budgets', () => {
    expect(resolveRenderScaledExtent(2253, 1080, 0.5)).toEqual({ width: 1120, height: 536 });
  });
});
