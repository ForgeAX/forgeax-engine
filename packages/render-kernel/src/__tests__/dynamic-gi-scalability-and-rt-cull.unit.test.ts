import {
  CMD_PREPARE_SURFACE_CACHE,
  FrameRecorder,
  type ShaderProgramId,
} from '@forgeax/engine-shader/kernel-frame';
import { describe, expect, it, vi } from 'vitest';
import { createSparseRcState } from '../../../shader/src/kernel-frame/features/dynamic-gi-sparse-rc-passes.js';
import { deriveTranslucencyVolumeExtent } from '../../../shader/src/kernel-frame/features/dynamic-gi-translucency-volume-passes.js';
import {
  commitDynamicGiViewStateSubmitted,
  DEFAULT_DYNAMIC_GI_VIEW_KEY,
  DYNAMIC_GI_MAX_VIEWS,
  DynamicGiViewStateRegistry,
  discardDynamicGiViewStatePrepared,
  dynamicGiViewHistoryKey,
  resetDynamicGiViewStateHistory,
  resolveDynamicGiViewKey,
  shouldSkipDynamicGiForView,
} from '../../../shader/src/kernel-frame/features/dynamic-gi-view-state.js';
import {
  type NativeAddonHandle,
  type NativeAddonModule,
  NativeRenderKernel,
} from '../desktop/core.js';
import {
  applyDynamicGiScalabilityToOptions,
  DEFAULT_KERNEL_RT_CULL_MAX_DISTANCE,
  DEFAULT_KERNEL_RT_CULL_MIN_SOLID_ANGLE_RAD,
  DEFAULT_KERNEL_RT_FAR_FIELD_MAX_DISTANCE,
  encodeRtCullConfigPairs,
  freezeRenderProfile,
  KernelRenderHostBase,
  type KernelRtCullConfig,
  RT_CULL_TAG_EXTRA_VIEW_BASE,
  RT_CULL_TAG_FAR_FIELD_MAX_DISTANCE,
  RT_CULL_TAG_FLAGS,
  RT_CULL_TAG_MAX_DISTANCE,
  RT_CULL_TAG_MIN_SOLID_ANGLE_RAD,
  RT_CULL_TAG_SC_CLIP_SPHERE_RADIUS,
  RT_CULL_TAG_SC_MIN_MAX_RES,
  RT_CULL_TAG_SC_TEXEL_DENSITY_SCALE,
  RT_CULL_TAG_VIEW_DIR_X,
  RT_CULL_TAG_VIEW_DIR_Y,
  RT_CULL_TAG_VIEW_DIR_Z,
  renderProfileForQuality,
  renderProfileForRequirements,
  resolveDynamicGiScalabilityBudgets,
  resolveGiQuality,
  resolveRenderQualityBudgets,
  validateRenderProfile,
  validateRenderQualityBudgets,
} from '../index.js';

function bitsToF32(bits: number): number {
  const buf = new ArrayBuffer(4);
  new Uint32Array(buf)[0] = bits >>> 0;
  return new Float32Array(buf)[0] ?? 0;
}

function createMockNativeKernel(options: {
  readonly rayQuery: boolean;
  readonly directSetRtCull?: boolean;
}) {
  const submittedCmds: Uint32Array[] = [];
  const directCullCalls: (KernelRtCullConfig | undefined)[] = [];
  const handle = {
    supportsScene4Bgl: () => true,
    supportsCompute: () => true,
    supportsForwardExtras: () => true,
    supportsExtendedLighting: () => false,
    stats: () => ({ rayQuery: options.rayQuery }),
    beginFrame: () => {},
    submitFrameSync: (cmds: Uint32Array) => {
      submittedCmds.push(new Uint32Array(cmds));
      return {
        frameId: 1,
        sceneRevision: 1,
        submittedPassCount: 0,
        mergedPassCount: 0,
        submittedDrawCount: 0,
        submittedSceneDrawCount: 0,
        submittedTriangleCount: 0,
        submittedIndirectCount: 0,
        pendingPipelineCount: 0,
        firstMissingObjectId: 0,
        firstMissingSubmesh: 0,
        poolTextureCount: 0,
        poolAllocations: 0,
        poolReuses: 0,
        executedPasses: 0,
        planUs: 0,
        encodeSubmitUs: 0,
        resolvedPhysicalCommands: new Uint32Array(0),
        submittedBitmap: new Uint8Array(0),
      };
    },
    submitPipelinedFrameAsync: (
      _frameId: number,
      _w: number,
      _h: number,
      _delta: Uint8Array | null,
      _culls: Uint8Array | string,
      cmds: Uint32Array,
    ) => {
      submittedCmds.push(new Uint32Array(cmds));
      return 1;
    },
    dispose: () => {},
    ...(options.directSetRtCull
      ? {
          setRtCullConfig: (cfg: KernelRtCullConfig | undefined) => {
            directCullCalls.push(cfg);
          },
        }
      : {}),
  } as unknown as NativeAddonHandle;

  const addon = {
    nativeKernelVersion: () => 'test-1.0',
    NativeRenderKernelHandle: vi.fn(),
  } as unknown as NativeAddonModule;

  const kernel = new NativeRenderKernel(addon, 2, undefined, handle);
  return { kernel, submittedCmds, directCullCalls };
}

describe('DynamicGi HWRT Scalability Matrix (quality.ts)', () => {
  it('resolves complete GI + Reflections scalability tiers across off/low/medium/high/epic/cinematic/ultra', () => {
    const off = resolveDynamicGiScalabilityBudgets('off', 'high');
    expect(off).toMatchObject({
      gather: 'off',
      radiosityEnabled: false,
      reflectionsEnabled: false,
      secondaryReflectionsAllowed: false,
      hitLightingAllowed: false,
      rtSkinningEnabled: false,
      reflFrontLayerEnable: false,
      tlasBuildMode: 'fast-build',
      skeletalMeshCards: false,
    });

    const low = resolveDynamicGiScalabilityBudgets('low', 'low');
    expect(low).toMatchObject({
      gather: 'off',
      radiosityEnabled: false,
      reflectionsEnabled: false,
      secondaryReflectionsAllowed: false,
      hitLightingAllowed: false,
      rtSkinningEnabled: false,
      reflFrontLayerEnable: false,
      tlasBuildMode: 'fast-build',
      skeletalMeshCards: false,
    });

    const medium = resolveDynamicGiScalabilityBudgets('medium', 'medium');
    expect(medium).toEqual({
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
      hitLightingAllowed: false,
      lightingMode: 'surface-cache',
      waterReflectionsAllowed: false,
      frontLayerReflectionsAllowed: false,
      secondaryReflectionsAllowed: false,
      rtSkinningEnabled: false,
      maxDynamicBlasUpdatesPerFrame: 1000,
      reflectionsDownsampleFactor: 2,
      spDownsampleFactor: 32,
      spTracingOctahedronResolution: 8,
      spNumAdaptiveProbes: 16,
      rcProbeResolution: 16,
      cardTexelDensityScale: 50,
      cardMinResolution: 2,
      cardMaxResolution: 256,
      cardClipSphereRadius: 25,
      directLightingUpdateFactor: 128,
      radiosityProbeSpacing: 4,
      radiosityHemisphereProbeResolution: 3,
      shortRangeAoDownsampleFactor: 1,
      shortRangeAoSliceCount: 1,
      shortRangeAoBentNormal: false,
      shortRangeAoHardwareRayTracing: false,
      tvGridPixelSize: 128,
      tvSpatialFilter: false,
      tvTraceFromVolume: false,
      tvRcGridRes: 12,
      tvRcProbeResolution: 8,
      tvRcTraceBudget: 30,
      tvTracingOctRes: 3,
      reflMaxRoughnessForFoliage: 0.2,
      reflFrontLayerEnable: false,
      tlasBuildMode: 'fast-build',
      skeletalMeshCards: false,
    });

    const high = resolveDynamicGiScalabilityBudgets('high', 'high');
    expect(high).toEqual({
      gather: 'screen-probe',
      surfaceCacheAtlasSize: 3584,
      surfaceCacheMaxLightsPerTile: 4,
      surfaceCacheMaxCapturesPerFrame: 200,
      radiosityEnabled: true,
      radiosityUpdateFactor: 128,
      rcTraceBudget: 100,
      reflectionsEnabled: true,
      maxReflectionRoughness: 0.25,
      maxReflectionBounces: 1,
      hitLightingAllowed: false,
      lightingMode: 'surface-cache',
      waterReflectionsAllowed: true,
      frontLayerReflectionsAllowed: false,
      secondaryReflectionsAllowed: true,
      rtSkinningEnabled: true,
      maxDynamicBlasUpdatesPerFrame: 0,
      reflectionsDownsampleFactor: 2,
      spDownsampleFactor: 32,
      spTracingOctahedronResolution: 8,
      spNumAdaptiveProbes: 16,
      rcProbeResolution: 16,
      cardTexelDensityScale: 100,
      cardMinResolution: 4,
      cardMaxResolution: 512,
      cardClipSphereRadius: 0,
      directLightingUpdateFactor: 64,
      radiosityProbeSpacing: 8,
      radiosityHemisphereProbeResolution: 3,
      shortRangeAoDownsampleFactor: 2,
      shortRangeAoSliceCount: 2,
      shortRangeAoBentNormal: false,
      shortRangeAoHardwareRayTracing: false,
      tvGridPixelSize: 64,
      tvSpatialFilter: true,
      tvTraceFromVolume: false,
      tvRcGridRes: 24,
      tvRcProbeResolution: 8,
      tvRcTraceBudget: 70,
      tvTracingOctRes: 3,
      reflMaxRoughnessForFoliage: 0.2,
      reflFrontLayerEnable: false,
      tlasBuildMode: 'fast-build',
      skeletalMeshCards: true,
    });

    const epic = resolveDynamicGiScalabilityBudgets('epic', 'epic');
    expect(epic).toEqual({
      gather: 'screen-probe',
      surfaceCacheAtlasSize: 4096,
      surfaceCacheMaxLightsPerTile: 8,
      surfaceCacheMaxCapturesPerFrame: 300,
      radiosityEnabled: true,
      radiosityUpdateFactor: 64,
      rcTraceBudget: 150,
      reflectionsEnabled: true,
      maxReflectionRoughness: 0.4,
      maxReflectionBounces: 2,
      hitLightingAllowed: true,
      lightingMode: 'surface-cache',
      waterReflectionsAllowed: true,
      frontLayerReflectionsAllowed: true,
      secondaryReflectionsAllowed: true,
      rtSkinningEnabled: true,
      maxDynamicBlasUpdatesPerFrame: 0,
      reflectionsDownsampleFactor: 1,
      spDownsampleFactor: 16,
      spTracingOctahedronResolution: 8,
      spNumAdaptiveProbes: 8,
      rcProbeResolution: 32,
      cardTexelDensityScale: 100,
      cardMinResolution: 2,
      cardMaxResolution: 512,
      cardClipSphereRadius: 0,
      directLightingUpdateFactor: 32,
      radiosityProbeSpacing: 4,
      radiosityHemisphereProbeResolution: 4,
      shortRangeAoDownsampleFactor: 1,
      shortRangeAoSliceCount: 2,
      shortRangeAoBentNormal: true,
      shortRangeAoHardwareRayTracing: false,
      tvGridPixelSize: 32,
      tvSpatialFilter: true,
      tvTraceFromVolume: true,
      tvRcGridRes: 24,
      tvRcProbeResolution: 8,
      tvRcTraceBudget: 100,
      tvTracingOctRes: 3,
      reflMaxRoughnessForFoliage: 0.4,
      reflFrontLayerEnable: false,
      tlasBuildMode: 'fast-trace',
      skeletalMeshCards: true,
    });

    const cinematic = resolveDynamicGiScalabilityBudgets('cinematic', 'cinematic');
    const ultra = resolveDynamicGiScalabilityBudgets('ultra', 'ultra');
    expect(cinematic).toEqual(ultra);
    expect(ultra).toEqual({
      gather: 'screen-probe',
      surfaceCacheAtlasSize: 4096,
      surfaceCacheMaxLightsPerTile: 8,
      surfaceCacheMaxCapturesPerFrame: 300,
      radiosityEnabled: true,
      radiosityUpdateFactor: 64,
      rcTraceBudget: 350,
      reflectionsEnabled: true,
      maxReflectionRoughness: 0.4,
      maxReflectionBounces: 2,
      hitLightingAllowed: true,
      lightingMode: 'hit-lighting-for-reflections',
      waterReflectionsAllowed: true,
      frontLayerReflectionsAllowed: true,
      secondaryReflectionsAllowed: true,
      rtSkinningEnabled: true,
      maxDynamicBlasUpdatesPerFrame: 0,
      reflectionsDownsampleFactor: 1,
      spDownsampleFactor: 8,
      spTracingOctahedronResolution: 16,
      spNumAdaptiveProbes: 4,
      rcProbeResolution: 32,
      cardTexelDensityScale: 100,
      cardMinResolution: 2,
      cardMaxResolution: 512,
      cardClipSphereRadius: 0,
      directLightingUpdateFactor: 32,
      radiosityProbeSpacing: 4,
      radiosityHemisphereProbeResolution: 4,
      shortRangeAoDownsampleFactor: 1,
      shortRangeAoSliceCount: 2,
      shortRangeAoBentNormal: true,
      shortRangeAoHardwareRayTracing: false,
      tvGridPixelSize: 32,
      tvSpatialFilter: true,
      tvTraceFromVolume: true,
      tvRcGridRes: 24,
      tvRcProbeResolution: 16,
      tvRcTraceBudget: 350,
      tvTracingOctRes: 4,
      reflMaxRoughnessForFoliage: 0.4,
      reflFrontLayerEnable: true,
      tlasBuildMode: 'fast-trace',
      skeletalMeshCards: true,
    });
  });

  it('embeds validated & frozen DynamicGi budgets inside RenderQualityBudgets and RenderProfile', () => {
    for (const tier of ['low', 'medium', 'high', 'epic', 'cinematic'] as const) {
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
      const budgets = resolveRenderQualityBudgets(groups);
      expect(validateRenderQualityBudgets(budgets)).toBeUndefined();
      expect(budgets.dynamicGi).toEqual(resolveDynamicGiScalabilityBudgets(tier, tier));

      const authored = renderProfileForRequirements({
        gi: { mode: 'dynamic-gi', lightingMode: 'hit-lighting' },
      });
      const resolved = renderProfileForQuality(authored, groups);
      expect(validateRenderProfile(resolved)).toBeUndefined();
      const frozen = freezeRenderProfile(resolved);
      expect(Object.isFrozen(frozen.quality?.dynamicGi)).toBe(true);
      if (tier === 'low') {
        expect(frozen.gi?.mode).toBe('off');
      } else if (frozen.gi?.mode === 'dynamic-gi') {
        expect(frozen.gi.lightingMode).toBe(
          tier === 'epic' || tier === 'cinematic' ? 'hit-lighting' : 'surface-cache',
        );
      }
    }

    const ultraGi = resolveGiQuality({ mode: 'dynamic-gi' }, 'ultra', 'ultra');
    expect(ultraGi).toMatchObject({
      mode: 'dynamic-gi',
      rcTraceBudget: 350,
      lightingMode: 'hit-lighting-for-reflections',
      secondaryReflectionsAllowed: true,
    });
  });

  it('gives explicit user overrides on enableDynamicGi strict precedence over scalability defaults', () => {
    const mediumBudget = resolveDynamicGiScalabilityBudgets('medium', 'medium');
    const merged = applyDynamicGiScalabilityToOptions(
      {
        mode: 'screen-probe',
        surfaceCacheAtlasSize: 4096,
        reflectionsEnabled: true,
        maxReflectionBounces: 2,
        rtSkinningEnabled: true,
        radiosityUpdateFactor: undefined,
      },
      mediumBudget,
    );
    expect(merged).toMatchObject({
      mode: 'screen-probe',
      surfaceCacheAtlasSize: 4096,
      reflectionsEnabled: true,
      maxReflectionBounces: 2,
      rtSkinningEnabled: true,
      // Unspecified fields inherit tier defaults:
      surfaceCacheMaxLightsPerTile: 4,
      surfaceCacheMaxCapturesPerFrame: 100,
      radiosityUpdateFactor: 128,
      rcTraceBudget: 64,
      secondaryReflectionsAllowed: false,
      maxDynamicBlasUpdatesPerFrame: 1000,
    });
  });
});

describe('Runtime TLAS Culling transport (contract.ts + NativeRenderKernel)', () => {
  it('encodes RT cull config tags bit-identically for Rust executor_rt', () => {
    const pairs = encodeRtCullConfigPairs({
      cameraPos: [10, 20, 30],
      maxDistance: 250,
      minSolidAngleRad: 0.02,
      farFieldMaxDistance: 8000,
      useDistanceToBox: false,
      perInstanceCulling: true,
      cullingMode: 2,
      viewDir: [0, 0, -1],
      rtSkinningEnabled: false,
      maxDynamicBlasUpdatesPerFrame: 1000,
    });
    const byTag = new Map<number, number>(pairs.map((p) => [p.queue, p.shaderId as number]));
    expect(bitsToF32(byTag.get(RT_CULL_TAG_MAX_DISTANCE) ?? 0)).toBeCloseTo(250, 5);
    expect(bitsToF32(byTag.get(RT_CULL_TAG_MIN_SOLID_ANGLE_RAD) ?? 0)).toBeCloseTo(0.02, 5);
    expect(bitsToF32(byTag.get(RT_CULL_TAG_FAR_FIELD_MAX_DISTANCE) ?? 0)).toBeCloseTo(8000, 5);
    expect(byTag.get(RT_CULL_TAG_FLAGS)).toBe((2 | (1 << 3) | (1000 << 8)) >>> 0);
    expect(bitsToF32(byTag.get(RT_CULL_TAG_VIEW_DIR_X) ?? 0)).toBe(0);
    expect(bitsToF32(byTag.get(RT_CULL_TAG_VIEW_DIR_Y) ?? 0)).toBe(0);
    expect(bitsToF32(byTag.get(RT_CULL_TAG_VIEW_DIR_Z) ?? 0)).toBe(-1);

    // Defaults match config parameter = 3.
    const defPairs = encodeRtCullConfigPairs({ cameraPos: [0, 0, 0] });
    const defMap = new Map<number, number>(defPairs.map((p) => [p.queue, p.shaderId as number]));
    expect(bitsToF32(defMap.get(RT_CULL_TAG_MAX_DISTANCE) ?? 0)).toBe(
      DEFAULT_KERNEL_RT_CULL_MAX_DISTANCE,
    );
    expect(bitsToF32(defMap.get(RT_CULL_TAG_MIN_SOLID_ANGLE_RAD) ?? 0)).toBeCloseTo(
      DEFAULT_KERNEL_RT_CULL_MIN_SOLID_ANGLE_RAD,
      6,
    );
    expect(bitsToF32(defMap.get(RT_CULL_TAG_FAR_FIELD_MAX_DISTANCE) ?? 0)).toBe(
      DEFAULT_KERNEL_RT_FAR_FIELD_MAX_DISTANCE,
    );
    expect(defMap.get(RT_CULL_TAG_FLAGS)).toBe((3 | (1 << 2) | (1 << 3) | (1 << 4)) >>> 0);
  });

  it('appends zero-ABI carrier on HWRT-capable NativeRenderKernel and pays zero overhead when inactive', () => {
    const { kernel, submittedCmds } = createMockNativeKernel({ rayQuery: true });
    const rec = new FrameRecorder();

    // No cull config -> zero commands appended.
    kernel.submitFrame(rec).unwrap();
    expect(submittedCmds[0]?.length).toBe(0);

    // Active cull config -> appends atlasSize=0 carrier with tagged RT cull pairs.
    kernel.setRtCullConfig({ cameraPos: [4, 5, 6], maxDistance: 300 });
    rec.reset();
    kernel.submitFrame(rec).unwrap();
    const cmds = submittedCmds[1];
    expect(cmds).toBeDefined();
    if (!cmds) throw new Error('expected submitted RT cull carrier commands');
    expect(cmds.length).toBeGreaterThan(8);
    expect((cmds[0] ?? 0) & 0xffff).toBe(CMD_PREPARE_SURFACE_CACHE);
    expect(cmds[1]).toBe(0); // atlasSize == 0 (carrier-only, never allocates Surface Cache)
    expect(bitsToF32(cmds[3] ?? 0)).toBe(4);
    expect(bitsToF32(cmds[4] ?? 0)).toBe(5);
    expect(bitsToF32(cmds[5] ?? 0)).toBe(6);

    // Clearing cull config returns to zero overhead.
    kernel.setRtCullConfig(undefined);
    rec.reset();
    kernel.submitPipelinedFrameAsync(rec).unwrap();
    expect(submittedCmds[2]?.length).toBe(0);

    // Non-HWRT kernel never emits carrier even if setRtCullConfig is called.
    const noRt = createMockNativeKernel({ rayQuery: false });
    noRt.kernel.setRtCullConfig({ cameraPos: [1, 2, 3] });
    rec.reset();
    noRt.kernel.submitFrame(rec).unwrap();
    expect(noRt.submittedCmds[0]?.length).toBe(0);

    // Native addon with direct setRtCullConfig forwards directly without carrier injection.
    const direct = createMockNativeKernel({ rayQuery: true, directSetRtCull: true });
    direct.kernel.setRtCullConfig({ cameraPos: [7, 8, 9] });
    expect(direct.directCullCalls).toEqual([{ cameraPos: [7, 8, 9] }]);
    rec.reset();
    direct.kernel.submitFrame(rec).unwrap();
    expect(direct.submittedCmds[0]?.length).toBe(0);
    void (0 as ShaderProgramId);
  });

  it('encodes tlasBuildMode, Surface Cache scalability, and up to 3 extra multi-view origins', () => {
    const pairs = encodeRtCullConfigPairs({
      cameraPos: [1, 2, 3],
      tlasBuildMode: 'fast-trace',
      skeletalMeshCards: false,
      maxDynamicBlasUpdatesPerFrame: 500,
      cardTexelDensityScale: 50,
      cardMinResolution: 2,
      cardMaxResolution: 256,
      cardClipSphereRadius: 25,
      extraCameraPositions: [
        [10, 20, 30],
        [40, 50, 60],
        [70, 80, 90],
        [100, 110, 120], // 4th extra exceeds DYNAMIC_GI_MAX_VIEWS (4 total) -> ignored
      ],
    });
    const byTag = new Map<number, number>(pairs.map((p) => [p.queue, p.shaderId as number]));
    expect(byTag.get(RT_CULL_TAG_FLAGS)).toBe(
      (3 | (1 << 2) | (1 << 3) | (1 << 4) | (1 << 5) | (1 << 6) | (500 << 8)) >>> 0,
    );
    expect(bitsToF32(byTag.get(RT_CULL_TAG_SC_TEXEL_DENSITY_SCALE) ?? 0)).toBeCloseTo(50, 5);
    expect(byTag.get(RT_CULL_TAG_SC_MIN_MAX_RES)).toBe((2 | (256 << 16)) >>> 0);
    expect(bitsToF32(byTag.get(RT_CULL_TAG_SC_CLIP_SPHERE_RADIUS) ?? 0)).toBeCloseTo(25, 5);
    expect(bitsToF32(byTag.get(RT_CULL_TAG_EXTRA_VIEW_BASE) ?? 0)).toBe(10);
    expect(bitsToF32(byTag.get(RT_CULL_TAG_EXTRA_VIEW_BASE + 1) ?? 0)).toBe(20);
    expect(bitsToF32(byTag.get(RT_CULL_TAG_EXTRA_VIEW_BASE + 2) ?? 0)).toBe(30);
    expect(bitsToF32(byTag.get(RT_CULL_TAG_EXTRA_VIEW_BASE + 8) ?? 0)).toBe(90);
    expect(byTag.has(RT_CULL_TAG_EXTRA_VIEW_BASE + 9)).toBe(false);
  });
});

describe('P0-9 Per-View DynamicGiViewState Isolation & P0-10 RC/TV Scalability Helpers', () => {
  it('isolates per-view temporal state, shares scene lighting tracker, and evicts idle views', () => {
    const registry = new DynamicGiViewStateRegistry();
    expect(registry.size).toBe(0);

    // Single-view scene allocates exactly 1 state with legacy history key format.
    const main = registry.acquire(DEFAULT_DYNAMIC_GI_VIEW_KEY, 1);
    expect(registry.size).toBe(1);
    expect(dynamicGiViewHistoryKey('dynamic-gi', main.viewKey, 'gi-history')).toBe(
      'dynamic-gi.gi-history',
    );
    expect(registry.collectExtraCameraOrigins(main.viewKey)).toEqual([]);

    // Secondary view gets isolated temporal matrices, frameIndex, and history keys while
    // sharing the scene-level DynamicGiGlobalLightingTracker (DynamicGiSceneData semantics).
    const rightEye = registry.acquire('eye-right', 1);
    expect(registry.size).toBe(2);
    expect(rightEye.lightingTracker).toBe(main.lightingTracker);
    expect(dynamicGiViewHistoryKey('dynamic-gi', rightEye.viewKey, 'gi-history')).toBe(
      'dynamic-gi.view.eye-right.gi-history',
    );

    main.pendingPrevCamPos[0] = 5;
    main.hasPendingFrame = true;
    expect(commitDynamicGiViewStateSubmitted(main)).toBe(true);
    expect(main.frameIndex).toBe(1);
    expect(main.prevCamPos).toEqual([5, 0, 0]);
    expect(rightEye.frameIndex).toBe(0);

    rightEye.pendingPrevCamPos[0] = 6;
    rightEye.hasPendingFrame = true;
    commitDynamicGiViewStateSubmitted(rightEye);
    expect(registry.collectExtraCameraOrigins(main.viewKey, DYNAMIC_GI_MAX_VIEWS)).toEqual([
      [6, 0, 0],
    ]);

    // Discarding prepared state does not advance frameIndex.
    rightEye.hasPendingFrame = true;
    discardDynamicGiViewStatePrepared(rightEye);
    expect(commitDynamicGiViewStateSubmitted(rightEye)).toBe(false);
    expect(rightEye.frameIndex).toBe(1);

    // Resetting one view leaves the other view's history untouched.
    resetDynamicGiViewStateHistory(rightEye);
    expect(rightEye.hasPrevVp).toBe(false);
    expect(main.hasPrevVp).toBe(true);

    // Evicting unused views after maxIdleFrames = 8 reclaims rightEye while keeping active main.
    registry.acquire(DEFAULT_DYNAMIC_GI_VIEW_KEY, 10);
    const evictedKeys: string[] = [];
    const count = registry.evictUnused(10, 8, (st) => evictedKeys.push(st.viewKey));
    expect(count).toBe(1);
    expect(evictedKeys).toEqual(['eye-right']);
    expect(registry.size).toBe(1);

    registry.disposeAll();
    expect(registry.size).toBe(0);
  });

  it('skips PlanarReflection and ReflectionCapture views per', () => {
    expect(shouldSkipDynamicGiForView(undefined)).toBe(false);
    expect(shouldSkipDynamicGiForView({ viewKey: 'main' })).toBe(false);
    expect(shouldSkipDynamicGiForView({ isPlanarReflection: true })).toBe(true);
    expect(shouldSkipDynamicGiForView({ isReflectionCapture: true })).toBe(true);
    expect(shouldSkipDynamicGiForView({ camera: { planarPrefilter: {} } })).toBe(true);
    expect(shouldSkipDynamicGiForView({ viewRole: 'planar-reflection' })).toBe(true);
    expect(shouldSkipDynamicGiForView({ camera: { viewRole: 'reflection-capture' } })).toBe(true);
    expect(resolveDynamicGiViewKey({ camera: { viewKey: 'split-1' } })).toBe('split-1');
    expect(resolveDynamicGiViewKey({})).toBe(DEFAULT_DYNAMIC_GI_VIEW_KEY);
  });

  it('wires rcProbeResolution 16 and 32 cleanly and scales Translucency Volume extent by tvGridPixelSize', () => {
    const rc16 = createSparseRcState(2048, 100, 16);
    expect(rc16.requestedProbeResolution).toBe(16);
    expect(rc16.effectiveProbeResolution).toBe(16);
    const rc32 = createSparseRcState(2048, 150, 32);
    expect(rc32.requestedProbeResolution).toBe(32);
    expect(rc32.effectiveProbeResolution).toBe(32);

    const tv64 = deriveTranslucencyVolumeExtent(1920, 1080, 64);
    expect(tv64).toEqual({ gridW: 30, gridH: 17, gridZ: 32 });
    const tv32 = deriveTranslucencyVolumeExtent(1920, 1080, 32);
    expect(tv32).toEqual({ gridW: 60, gridH: 34, gridZ: 32 });
  });

  it('resolveGiQuality preserves all 19 scalability fields on RenderProfile["gi"]', () => {
    const high = resolveGiQuality({ mode: 'dynamic-gi' }, 'high', 'high');
    expect(high.mode).toBe('dynamic-gi');
    if (high.mode === 'dynamic-gi') {
      expect(high.spDownsampleFactor).toBe(32);
      expect(high.spTracingOctahedronResolution).toBe(8);
      expect(high.spNumAdaptiveProbes).toBe(16);
      expect(high.rcProbeResolution).toBe(16);
      expect(high.radiosityProbeSpacing).toBe(8);
      expect(high.radiosityHemisphereProbeResolution).toBe(3);
      expect(high.shortRangeAoDownsampleFactor).toBe(2);
      expect(high.shortRangeAoSliceCount).toBe(2);
      expect(high.shortRangeAoBentNormal).toBe(false);
      expect(high.directLightingUpdateFactor).toBe(64);
      expect(high.reflectionsDownsampleFactor).toBe(2);
      expect(high.reflMaxRoughnessForFoliage).toBe(0.2);
      expect(high.reflFrontLayerEnable).toBe(false);
      expect(high.tlasBuildMode).toBe('fast-build');
      expect(high.skeletalMeshCards).toBe(true);
      expect(high.secondaryReflectionsAllowed).toBe(true);
    }
    // P0-08: High tier allows SLW water reflections while blocking authored reflFrontLayerEnable=true
    // (quality tier table FrontLayer.Allow=0 at High, Allow=1 at Epic).
    const highWithFrontLayer = resolveGiQuality(
      { mode: 'dynamic-gi', reflFrontLayerEnable: true },
      'high',
      'high',
    );
    expect(highWithFrontLayer.mode).toBe('dynamic-gi');
    if (highWithFrontLayer.mode === 'dynamic-gi') {
      expect(highWithFrontLayer.secondaryReflectionsAllowed).toBe(true);
      expect(highWithFrontLayer.reflFrontLayerEnable).toBe(false);
    }
    const epicWithFrontLayer = resolveGiQuality(
      { mode: 'dynamic-gi', reflFrontLayerEnable: true },
      'epic',
      'epic',
    );
    expect(epicWithFrontLayer.mode).toBe('dynamic-gi');
    if (epicWithFrontLayer.mode === 'dynamic-gi') {
      expect(epicWithFrontLayer.secondaryReflectionsAllowed).toBe(true);
      expect(epicWithFrontLayer.reflFrontLayerEnable).toBe(true);
    }
    const ultra = resolveGiQuality({ mode: 'dynamic-gi' }, 'ultra', 'ultra');
    expect(ultra.mode).toBe('dynamic-gi');
    if (ultra.mode === 'dynamic-gi') {
      expect(ultra.spDownsampleFactor).toBe(8);
      expect(ultra.spTracingOctahedronResolution).toBe(16);
      expect(ultra.spNumAdaptiveProbes).toBe(4);
      expect(ultra.rcProbeResolution).toBe(32);
      expect(ultra.radiosityProbeSpacing).toBe(4);
      expect(ultra.radiosityHemisphereProbeResolution).toBe(4);
      expect(ultra.shortRangeAoDownsampleFactor).toBe(1);
      expect(ultra.shortRangeAoBentNormal).toBe(true);
      expect(ultra.reflFrontLayerEnable).toBe(true);
      expect(ultra.tlasBuildMode).toBe('fast-trace');
    }
  });

  it('P0-02: hot-switches active DynamicGi parameters, RT cull config, and graph invalidation in setQualityBudgets', () => {
    const setParamsCalls: Record<string, unknown>[] = [];
    const invalidateGraph = vi.fn();
    let rtCullConfig: KernelRtCullConfig | undefined;
    const setRtCullConfig = vi.fn((cfg: KernelRtCullConfig | undefined) => {
      rtCullConfig = cfg;
    });

    class TestHost extends KernelRenderHostBase {
      constructor(renderer: unknown, kernel: unknown, assets: unknown, fakeDynamicGi: unknown) {
        super(
          renderer as never,
          kernel as never,
          assets as never,
          'rgba16float',
          'bgra8unorm',
          'dynamic-gi',
        );
        this.featureSuite.dynamicGi = fakeDynamicGi as never;
      }
    }

    let latestSnap = {
      maxDistance: 200,
      farFieldMaxDistance: 1000,
      rtSkinningEnabled: true,
      maxDynamicBlasUpdatesPerFrame: 0,
      tlasBuildMode: 'fast-build' as const,
      skeletalMeshCards: true,
      cardTexelDensityScale: 100,
      cardMinResolution: 4 as const,
      cardMaxResolution: 512 as const,
      cardClipSphereRadius: 0,
    };
    let latestParams: Record<string, unknown> = {
      mode: 'screen-probe',
      giEnabled: true,
      reflectionsEnabled: true,
      spDownsampleFactor: 16,
    };
    const setFeatureEnabled = vi.fn(() => true);
    const fakeDynamicGi = {
      feature: { name: 'dynamic-gi' },
      setParams: (p: Record<string, unknown>) => {
        setParamsCalls.push(p);
        latestParams = { ...latestParams, ...p };
        latestSnap = {
          ...latestSnap,
          ...(p.rtSkinningEnabled !== undefined
            ? { rtSkinningEnabled: p.rtSkinningEnabled as boolean }
            : {}),
          ...(p.maxDynamicBlasUpdatesPerFrame !== undefined
            ? { maxDynamicBlasUpdatesPerFrame: p.maxDynamicBlasUpdatesPerFrame as number }
            : {}),
          ...(p.tlasBuildMode !== undefined
            ? { tlasBuildMode: p.tlasBuildMode as 'fast-build' | 'fast-trace' }
            : {}),
          ...(p.skeletalMeshCards !== undefined
            ? { skeletalMeshCards: p.skeletalMeshCards as boolean }
            : {}),
          ...(p.cardTexelDensityScale !== undefined
            ? { cardTexelDensityScale: p.cardTexelDensityScale as number }
            : {}),
          ...(p.cardMinResolution !== undefined
            ? { cardMinResolution: p.cardMinResolution as 2 | 4 }
            : {}),
          ...(p.cardMaxResolution !== undefined
            ? { cardMaxResolution: p.cardMaxResolution as 256 | 512 }
            : {}),
          ...(p.cardClipSphereRadius !== undefined
            ? { cardClipSphereRadius: p.cardClipSphereRadius as number }
            : {}),
        };
      },
      getParams: () => latestParams,
      getRtCullParams: () => latestSnap,
    };
    const fakeRenderer = {
      invalidateFeatureGraph: invalidateGraph,
      setDefaultShadowMapSize: vi.fn(),
      setFeatureEnabled,
      getExecutedPassNames: () => [] as string[],
      setMotionBlurVelocityViewProvider: vi.fn(),
    };
    const fakeKernel = {
      getRtCullConfig: () => rtCullConfig,
      setRtCullConfig,
    };
    const host = new TestHost(fakeRenderer, fakeKernel, {}, fakeDynamicGi);

    const tierGroups = (tier: 'low' | 'medium' | 'high' | 'epic' | 'cinematic') => ({
      resolution: tier,
      shadows: tier,
      ambientOcclusion: tier,
      reflections: tier,
      globalIllumination: tier,
      volumetrics: tier,
      textures: tier,
      shading: tier,
    });

    // 1. Before any camera RT cull config exists, setQualityBudgets must NOT invent a fake cameraPos.
    host.setQualityBudgets(resolveRenderQualityBudgets(tierGroups('high')));
    expect(setParamsCalls).toHaveLength(1);
    expect(setParamsCalls[0]).toMatchObject({
      mode: 'screen-probe',
      rcTraceBudget: 100,
      spDownsampleFactor: 32,
      tlasBuildMode: 'fast-build',
      secondaryReflectionsAllowed: true,
      frontLayerReflectionsAllowed: false,
    });
    expect(setRtCullConfig).not.toHaveBeenCalled();
    expect(invalidateGraph).toHaveBeenCalledTimes(1);

    // 2. Once RT cull config is active, hot-switching High -> Epic refreshes RT cull + TLAS BuildMode live
    //    AND invalidates the graph because reflectionsDownsampleFactor changed (2 -> 1).
    rtCullConfig = { cameraPos: [12, 3, -8], maxDistance: 200 };
    host.setQualityBudgets(resolveRenderQualityBudgets(tierGroups('epic')));
    expect(setParamsCalls).toHaveLength(2);
    expect(setParamsCalls[1]).toMatchObject({
      mode: 'screen-probe',
      rcTraceBudget: 150,
      spDownsampleFactor: 16,
      tlasBuildMode: 'fast-trace',
      reflectionsDownsampleFactor: 1,
      frontLayerReflectionsAllowed: true,
    });
    expect(setRtCullConfig).toHaveBeenCalledTimes(1);
    expect(rtCullConfig).toMatchObject({
      cameraPos: [12, 3, -8],
      tlasBuildMode: 'fast-trace',
      cardMinResolution: 2,
    });
    expect(invalidateGraph).toHaveBeenCalledTimes(2);

    // 2b. Epic -> Cinematic keeps gather, reflectionsEnabled, and reflectionsDownsampleFactor identical
    //     -> zero unnecessary graph invalidation.
    host.setQualityBudgets(resolveRenderQualityBudgets(tierGroups('cinematic')));
    expect(invalidateGraph).toHaveBeenCalledTimes(2);

    // 3. Hot-switching Cinematic -> Medium changes gather & reflectionsEnabled -> invalidates graph & updates RT cull.
    host.setQualityBudgets(resolveRenderQualityBudgets(tierGroups('medium')));
    expect(setParamsCalls[3]).toMatchObject({
      mode: 'irradiance-field',
      rcTraceBudget: 64,
      reflectionsEnabled: false,
      rtSkinningEnabled: false,
      cardClipSphereRadius: 25,
    });
    expect(rtCullConfig).toMatchObject({
      cameraPos: [12, 3, -8],
      rtSkinningEnabled: false,
      maxDynamicBlasUpdatesPerFrame: 1000,
      cardClipSphereRadius: 25,
      skeletalMeshCards: false,
    });
    expect(invalidateGraph).toHaveBeenCalledTimes(3);

    // 4. H06: Hot-switching Medium -> Low disables DynamicGi, syncs dynamicGiActive=false, calls setFeatureEnabled(false),
    //    clears RT cull config, and reports inactive GI diagnostics.
    host.setQualityBudgets(resolveRenderQualityBudgets(tierGroups('low')));
    expect(setParamsCalls[4]).toMatchObject({ mode: 'off', reflectionsEnabled: false });
    expect(
      (host as unknown as { featureSuite: { dynamicGiActive: boolean } }).featureSuite
        .dynamicGiActive,
    ).toBe(false);
    expect(setFeatureEnabled).toHaveBeenLastCalledWith('dynamic-gi', false);
    expect(rtCullConfig).toBeUndefined();
    expect(host.getGiDiagnostics().active).toBe(false);
    expect(invalidateGraph).toHaveBeenCalledTimes(4);

    // 5. H06: Partial enableDynamicGi({ giIntensity }) while mode === 'off' must NOT falsely flip dynamicGiActive=true.
    host.enableDynamicGi({ giIntensity: 1.5 });
    expect(
      (host as unknown as { featureSuite: { dynamicGiActive: boolean } }).featureSuite
        .dynamicGiActive,
    ).toBe(false);

    // 6. H06: Re-enabling via High tier turns dynamicGiActive back on, and direct setParams({ mode: 'off' }) syncs immediately.
    host.setQualityBudgets(resolveRenderQualityBudgets(tierGroups('high')));
    expect(
      (host as unknown as { featureSuite: { dynamicGiActive: boolean } }).featureSuite
        .dynamicGiActive,
    ).toBe(true);
    expect(setFeatureEnabled).toHaveBeenLastCalledWith('dynamic-gi', true);
    fakeDynamicGi.setParams({ mode: 'off' });
    expect(
      (host as unknown as { featureSuite: { dynamicGiActive: boolean } }).featureSuite
        .dynamicGiActive,
    ).toBe(false);
    expect(host.getGiDiagnostics().active).toBe(false);

    // 7. H07: DynamicGi active enables shouldRecordSceneVelocity and 3D depth velocity (rg32uint) without TemporalUpscaler.
    fakeDynamicGi.setParams({ mode: 'screen-probe', giEnabled: true });
    const hostView = host as unknown as {
      featureSuite: {
        dynamicGiActive: boolean;
        temporalUpscalerFeatureActive: boolean;
        sceneVelocity: unknown;
        syncVelocityDraws: (active: boolean, drs: boolean, getDraws: () => unknown[]) => void;
      };
      shouldRecordSceneVelocity: (
        isComp: boolean,
        visActive: boolean,
        cam: Record<string, unknown>,
      ) => boolean;
    };
    expect(hostView.featureSuite.dynamicGiActive).toBe(true);
    expect(hostView.featureSuite.temporalUpscalerFeatureActive).toBe(false);
    expect(hostView.shouldRecordSceneVelocity(false, false, { sampleCount: 1 })).toBe(true);
    const setEmitDepthVelocity = vi.fn(() => true);
    hostView.featureSuite.sceneVelocity = {
      feature: { name: 'kernel.scene-velocity' },
      setActive: () => false,
      setEmitCoverage: () => false,
      setEmitDepthVelocity,
      setEmitMaterialClassification: () => false,
      hasReactiveDraws: () => false,
      setDraws: () => {},
      isActive: () => true,
      getVelocityViewBytes: () => undefined,
    };
    hostView.featureSuite.syncVelocityDraws(true, false, () => []);
    expect(setEmitDepthVelocity).toHaveBeenCalledWith(true);

    // 8. H06: Authored StandardGiProfile overrides survive setQualityBudgets switches while Low still disables DynamicGi.
    (host as unknown as { authoredGiProfile: unknown }).authoredGiProfile = {
      mode: 'dynamic-gi',
      giIntensity: 1.75,
      maxDistance: 260,
      reflectionsEnabled: false,
    };
    host.setQualityBudgets(resolveRenderQualityBudgets(tierGroups('epic')));
    expect(setParamsCalls[setParamsCalls.length - 1]).toMatchObject({
      mode: 'screen-probe',
      giIntensity: 1.75,
      maxDistance: 260,
      reflectionsEnabled: false,
      rcTraceBudget: 150,
    });
    host.setQualityBudgets(resolveRenderQualityBudgets(tierGroups('low')));
    expect(setParamsCalls[setParamsCalls.length - 1]).toMatchObject({
      mode: 'off',
      giEnabled: false,
      reflectionsEnabled: false,
    });
    expect(hostView.featureSuite.dynamicGiActive).toBe(false);
  });
});
