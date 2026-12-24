import {
  CMD_PREPARE_SURFACE_CACHE,
  FrameRecorder,
  type ShaderProgramId,
} from '@forgeax/engine-shader/kernel-srp';
import { describe, expect, it, vi } from 'vitest';
import {
  type NativeAddonHandle,
  type NativeAddonModule,
  NativeRenderKernel,
} from '../desktop/core.js';
import {
  applyLumenScalabilityToOptions,
  DEFAULT_KERNEL_RT_CULL_MAX_DISTANCE,
  DEFAULT_KERNEL_RT_CULL_MIN_SOLID_ANGLE_RAD,
  DEFAULT_KERNEL_RT_FAR_FIELD_MAX_DISTANCE,
  encodeRtCullConfigPairs,
  freezeRenderProfile,
  type KernelRtCullConfig,
  RT_CULL_TAG_FAR_FIELD_MAX_DISTANCE,
  RT_CULL_TAG_FLAGS,
  RT_CULL_TAG_MAX_DISTANCE,
  RT_CULL_TAG_MIN_SOLID_ANGLE_RAD,
  RT_CULL_TAG_VIEW_DIR_X,
  RT_CULL_TAG_VIEW_DIR_Y,
  RT_CULL_TAG_VIEW_DIR_Z,
  renderProfileForQuality,
  renderProfileForRequirements,
  resolveGiQuality,
  resolveLumenScalabilityBudgets,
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

describe('UE 5.9.0 Lumen HWRT Scalability Matrix (quality.ts)', () => {
  it('resolves complete UE 5.9.0 GI + Reflections scalability tiers across off/low/medium/high/ultra', () => {
    const off = resolveLumenScalabilityBudgets('off', 'high');
    expect(off).toMatchObject({
      gather: 'off',
      radiosityEnabled: false,
      reflectionsEnabled: false,
      secondaryReflectionsAllowed: false,
      hitLightingAllowed: false,
      rtSkinningEnabled: false,
    });

    const low = resolveLumenScalabilityBudgets('low', 'low');
    expect(low).toEqual({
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
      secondaryReflectionsAllowed: false,
      rtSkinningEnabled: false,
      maxDynamicBlasUpdatesPerFrame: 1000,
    });

    const medium = resolveLumenScalabilityBudgets('medium', 'medium');
    expect(medium).toEqual({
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
      secondaryReflectionsAllowed: false,
      rtSkinningEnabled: true,
      maxDynamicBlasUpdatesPerFrame: 0,
    });

    const high = resolveLumenScalabilityBudgets('high', 'high');
    expect(high).toEqual({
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
      secondaryReflectionsAllowed: true,
      rtSkinningEnabled: true,
      maxDynamicBlasUpdatesPerFrame: 0,
    });

    const ultra = resolveLumenScalabilityBudgets('ultra', 'ultra');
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
      secondaryReflectionsAllowed: true,
      rtSkinningEnabled: true,
      maxDynamicBlasUpdatesPerFrame: 0,
    });
  });

  it('embeds validated & frozen Lumen budgets inside RenderQualityBudgets and RenderProfile', () => {
    for (const tier of ['low', 'medium', 'high'] as const) {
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
      expect(budgets.lumen).toEqual(resolveLumenScalabilityBudgets(tier, tier));

      const authored = renderProfileForRequirements({
        gi: { mode: 'lumen-hwrt', lightingMode: 'hit-lighting' },
      });
      const resolved = renderProfileForQuality(authored, groups);
      expect(validateRenderProfile(resolved)).toBeUndefined();
      const frozen = freezeRenderProfile(resolved);
      expect(Object.isFrozen(frozen.quality?.lumen)).toBe(true);
      if (frozen.gi?.mode === 'lumen-hwrt') {
        expect(frozen.gi.lightingMode).toBe(tier === 'high' ? 'hit-lighting' : 'surface-cache');
      }
    }

    const ultraGi = resolveGiQuality({ mode: 'lumen-hwrt' }, 'ultra', 'ultra');
    expect(ultraGi).toMatchObject({
      mode: 'lumen-hwrt',
      rcTraceBudget: 350,
      lightingMode: 'hit-lighting-for-reflections',
      secondaryReflectionsAllowed: true,
    });
  });

  it('gives explicit user overrides on enableLumenHwrt strict precedence over scalability defaults', () => {
    const lowBudget = resolveLumenScalabilityBudgets('low', 'low');
    const merged = applyLumenScalabilityToOptions(
      {
        mode: 'screen-probe',
        surfaceCacheAtlasSize: 4096,
        reflectionsEnabled: true,
        maxReflectionBounces: 2,
        rtSkinningEnabled: true,
        radiosityUpdateFactor: undefined,
      },
      lowBudget,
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
  it('encodes UE 5.9.0 RT cull config tags bit-identically for Rust executor_rt', () => {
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

    // Defaults match UE 5.9.0 r.RayTracing.Culling = 3.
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
});
