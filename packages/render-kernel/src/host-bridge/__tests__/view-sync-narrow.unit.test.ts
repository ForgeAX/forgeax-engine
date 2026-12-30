import { describe, expect, it, vi } from 'vitest';
import { ok } from '../../core-index.js';
import {
  type KernelAutowireComponents,
  type KernelAutowireHostAdapter,
  KernelAutowireSync,
} from '../autowire-sync.js';
import { selectKernelSkylight } from '../env-sync.js';
import { adaptRenderFeatureToKernel } from '../feature-bridge/adapter.js';
import { createKernelFeatureBridgeWorldHooks } from '../feature-bridge/world-hooks.js';
import { KernelCapsuleShadowTracker } from '../feature-suite.js';

type RowData = Record<string, Record<string, unknown>>;

function createStrictNarrowWorld(entities: Map<number, RowData>) {
  const byComp = (comp: unknown): number[] => {
    const out: number[] = [];
    for (const [id, data] of entities) {
      if (data[(comp as { name: string }).name] !== undefined) out.push(id);
    }
    return out;
  };
  const read = {
    getFieldValue(entity: unknown, comp: unknown, field: string): number | undefined {
      const val = entities.get(Number(entity))?.[(comp as { name: string }).name]?.[field];
      if (typeof val === 'boolean') return val ? 1 : 0;
      return typeof val === 'number' ? val : undefined;
    },
    getArrayLength(entity: unknown, comp: unknown, field: string): number | undefined {
      const val = entities.get(Number(entity))?.[(comp as { name: string }).name]?.[field];
      return val !== undefined && typeof val === 'object' && val !== null && 'length' in val
        ? (val as ArrayLike<number>).length
        : undefined;
    },
    getArrayElement(
      entity: unknown,
      comp: unknown,
      field: string,
      index: number,
    ): number | undefined {
      const val = entities.get(Number(entity))?.[(comp as { name: string }).name]?.[field];
      if (val === undefined || typeof val !== 'object' || val === null || !('length' in val)) {
        return undefined;
      }
      return (val as ArrayLike<number>)[index];
    },
    copyArray(
      entity: unknown,
      comp: unknown,
      field: string,
      target: Float32Array,
    ): number | undefined {
      const val = entities.get(Number(entity))?.[(comp as { name: string }).name]?.[field];
      if (val === undefined || typeof val !== 'object' || val === null || !('length' in val)) {
        return undefined;
      }
      const arr = val as ArrayLike<number>;
      const len = Math.min(arr.length, target.length);
      for (let i = 0; i < len; i += 1) target[i] = arr[i] ?? 0;
      return arr.length;
    },
  };
  return {
    read,
    world: {
      components: { resolve: () => undefined },
      get() {
        throw new Error('unexpected world.get() on narrow path');
      },
      query(spec: { readonly read: readonly unknown[] }) {
        const comp = spec.read[0];
        const ids = byComp(comp);
        return {
          ok: true,
          value: {
            forEach(fn: (row: { readonly entity: number; get(c: unknown): never }) => void) {
              for (const id of ids) {
                fn({
                  entity: id,
                  get() {
                    throw new Error(`unexpected row.get() for ${(comp as { name: string }).name}`);
                  },
                });
              }
            },
          },
        };
      },
    },
  };
}

const tok = (name: string) => ({ name });
const CameraTok = tok('Camera');
const DirTok = tok('DirectionalLight');
const AtmoTok = tok('Atmosphere');
const SkylightTok = tok('Skylight');
const AoTok = tok('AmbientOcclusion');
const SsrTok = tok('ScreenSpaceReflection');
const FogTok = tok('Fog');
const PointTok = tok('PointLight');
const SpotTok = tok('SpotLight');
const VolFogTok = tok('VolumetricFog');
const TransformTok = tok('Transform');
const GlobalTransformTok = tok('GlobalTransform');

describe('view sync narrow reads and zero-work guards', () => {
  it('selects skylight variants and skips Atmosphere query when equirect is set', () => {
    const entities = new Map<number, RowData>();
    const { world, read } = createStrictNarrowWorld(entities);
    const comps = {
      Skylight: SkylightTok,
      Atmosphere: AtmoTok,
      getWorldRead: () => read,
    };
    const origQuery = world.query.bind(world);
    const queried: string[] = [];
    world.query = (spec) => {
      queried.push((spec.read[0] as { name: string }).name);
      return origQuery(spec);
    };

    expect(selectKernelSkylight(world, comps).diagnostics.source).toBe('off');
    expect(queried).toEqual(['Skylight']);

    queried.length = 0;
    entities.set(1, { Skylight: { equirect: 0, color: [0.5, 0.7, 0.9], intensity: 2 } });
    expect(selectKernelSkylight(world, comps).diagnostics.source).toBe('legacy-hemisphere');
    expect(queried).toEqual(['Skylight', 'Atmosphere']);

    queried.length = 0;
    entities.set(2, { Atmosphere: {} });
    expect(selectKernelSkylight(world, comps).diagnostics.source).toBe('physical-atmosphere');

    queried.length = 0;
    entities.set(1, { Skylight: { equirect: 7, intensity: 1, sourceCubemapAngle: 60 } });
    const eq = selectKernelSkylight(world, comps);
    expect(eq.diagnostics.source).toBe('specified-equirect');
    expect(eq.diagnostics.assetHandle).toBe(7);
    expect(eq.rotation?.[0]).toBe(0);
    expect(eq.rotation?.[1]).toBeCloseTo(0.5, 6);
    expect(eq.rotation?.[2]).toBe(0);
    expect(eq.rotation?.[3]).toBeCloseTo(Math.sqrt(3) / 2, 6);
    expect(queried).toEqual(['Skylight']);

    const sky = { equirect: 0, generatedEquirect: 11, intensity: 2, sourceCubemapAngle: 60 };
    entities.set(1, { Skylight: sky });
    queried.length = 0;
    const generated = selectKernelSkylight(world, comps);
    expect(generated.diagnostics).toMatchObject({
      source: 'specified-equirect',
      assetHandle: 11,
    });
    expect(generated.rotation?.[0]).toBe(0);
    expect(generated.rotation?.[1]).toBeCloseTo(0.5, 6);
    expect(generated.rotation?.[2]).toBe(0);
    expect(generated.rotation?.[3]).toBeCloseTo(Math.sqrt(3) / 2, 6);
    expect(queried).toEqual(['Skylight']);
    sky.equirect = 7;
    expect(selectKernelSkylight(world, comps).diagnostics.assetHandle).toBe(7);
    sky.equirect = 0;
    sky.generatedEquirect = 0;
    expect(selectKernelSkylight(world, comps).diagnostics.source).toBe('physical-atmosphere');
    entities.delete(2);
    expect(selectKernelSkylight(world, comps).diagnostics.source).toBe('legacy-hemisphere');

    entities.set(3, { Skylight: { equirect: 0, intensity: 1 } });
    expect(selectKernelSkylight(world, comps).diagnostics.duplicateEntityCount).toBe(1);

    // Skylight.cubemapResolution narrow read: 0 -> default 128, explicit clamped pow2 [64..512].
    entities.delete(3);
    entities.set(1, { Skylight: { equirect: 7, intensity: 1, cubemapResolution: 0 } });
    expect(selectKernelSkylight(world, comps).cubemapResolution).toBe(128);
    entities.set(1, { Skylight: { equirect: 7, intensity: 1, cubemapResolution: 256 } });
    expect(selectKernelSkylight(world, comps).cubemapResolution).toBe(256);
    entities.set(1, { Skylight: { equirect: 7, intensity: 1, cubemapResolution: 32 } });
    expect(selectKernelSkylight(world, comps).cubemapResolution).toBe(64);
    entities.set(1, { Skylight: { equirect: 7, intensity: 1, cubemapResolution: 1024 } });
    expect(selectKernelSkylight(world, comps).cubemapResolution).toBe(512);
    entities.set(1, { Skylight: { equirect: 7, intensity: 1, cubemapResolution: 200 } });
    expect(selectKernelSkylight(world, comps).cubemapResolution).toBe(256);
    entities.set(2, { Atmosphere: {} });
    entities.set(1, { Skylight: { equirect: 0, intensity: 1, cubemapResolution: 256 } });
    expect(selectKernelSkylight(world, comps).capture?.cubemapResolution).toBe(256);

    entities.set(1, { Skylight: { equirect: 7, intensity: 1, sourceCubemapAngle: 0 } });
    expect(selectKernelSkylight(world, comps).rotation).toEqual([0, 0, 0, 1]);
    entities.set(1, { Skylight: { equirect: 7, intensity: 1, sourceCubemapAngle: 180 } });
    const rot180 = selectKernelSkylight(world, comps).rotation;
    expect(rot180?.[1]).toBeCloseTo(1, 6);
    expect(rot180?.[3]).toBeCloseTo(0, 6);
    entities.set(1, { Skylight: { equirect: 7, intensity: 1, sourceCubemapAngle: -90 } });
    const rotNeg90 = selectKernelSkylight(world, comps).rotation;
    expect(rotNeg90?.[1]).toBeCloseTo(-Math.SQRT1_2, 6);
    expect(rotNeg90?.[3]).toBeCloseTo(Math.SQRT1_2, 6);
    entities.set(1, { Skylight: { equirect: 7, intensity: 1, sourceCubemapAngle: Number.NaN } });
    expect(selectKernelSkylight(world, comps).rotation).toEqual([0, 0, 0, 1]);
  });

  it('tracks atmosphere signature edits, AO inherit/explicit/disabled, SSR guard, and same-count camera replacement without row.get', () => {
    const entities = new Map<number, RowData>([
      [1, { Camera: { postProcessing: true, antialias: 0, exposureMode: 0, target: 0 } }],
      [
        2,
        {
          DirectionalLight: {
            direction: [0, -1, 0],
            color: [1, 1, 1],
            useTemperature: false,
            intensity: 2,
            castShadow: true,
            shadowFilter: 0,
          },
        },
      ],
      [
        3,
        {
          Atmosphere: { planetRadius: 6_360_000, atmosphereHeight: 60_000 },
        },
      ],
      [4, { AmbientOcclusion: { enabled: true, bias: 0.25, radius: -1, intensity: -1 } }],
      [5, { ScreenSpaceReflection: { maxDistance: 2 } }],
    ]);
    const { world, read } = createStrictNarrowWorld(entities);
    const released: string[] = [];
    const setFeatureEnabled = vi.fn(() => true);
    const setPreOpaqueAoConfig = vi.fn();
    const host: KernelAutowireHostAdapter<unknown> = {
      supportsCompute: true,
      enableAtmosphereSky: () => ok({ setParams: vi.fn() } as never),
      enableGtao: () => ok({} as never),
      enableSsr: () => ok({} as never),
      enableTaa: () => ok({ setBlendFactor: vi.fn(), resetHistory: vi.fn() } as never),
      enableVolumetricFog: () =>
        ok({
          featureName: 'vf',
          setMedia: () => false,
          configureExtent: () => false,
          setLightFunctionAtlas: vi.fn(),
        } as never),
      setPreOpaqueAoConfig,
      setFeatureEnabled,
      releaseRetiredCameraHistory: (k) => released.push(k),
    };
    const comps: KernelAutowireComponents = {
      AmbientOcclusion: AoTok,
      Atmosphere: AtmoTok,
      Camera: CameraTok,
      DirectionalLight: DirTok,
      PointLight: PointTok,
      SpotLight: SpotTok,
      Skylight: SkylightTok,
      ScreenSpaceReflection: SsrTok,
      VolumetricFog: VolFogTok,
      Transform: TransformTok,
      GlobalTransform: GlobalTransformTok,
      antialiasTaa: 2,
      antialiasTemporalUpscaler: 5,
      exposureAuto: 1,
      aoInherit: -1,
      getActiveCameraEntity: () => undefined,
      onLightShaftError: vi.fn(),
      getWorldRead: () => read,
    };
    const sync = new KernelAutowireSync<unknown>(comps);

    sync.sync(world, host);
    const sig1 = sync.getAtmosphereIblSignature();
    expect(sig1).toBeTruthy();
    expect(setPreOpaqueAoConfig).toHaveBeenLastCalledWith(
      expect.objectContaining({ enabled: true, bias: 0.25 }),
    );
    expect(setFeatureEnabled).toHaveBeenCalledWith('kernel.ssr', true);

    (entities.get(2)?.DirectionalLight as Record<string, unknown>).intensity = 5;
    sync.sync(world, host);
    expect(sync.getAtmosphereIblSignature()).not.toBe(sig1);

    const sig2 = sync.getAtmosphereIblSignature();
    (entities.get(3)?.Atmosphere as Record<string, unknown>).atmosphereHeight = 80_000;
    sync.sync(world, host, undefined, { disableSsr: true, disableGtao: true });
    expect(sync.getAtmosphereIblSignature()).not.toBe(sig2);
    expect(setPreOpaqueAoConfig).toHaveBeenLastCalledWith(undefined);
    expect(setFeatureEnabled).toHaveBeenCalledWith('kernel.ssr', false);

    (entities.get(4)?.AmbientOcclusion as Record<string, unknown>).enabled = false;
    sync.sync(world, host);
    expect(setPreOpaqueAoConfig).toHaveBeenLastCalledWith(undefined);

    // Replace camera 1 with camera 10 (same count 1 -> 1): camera 1 must be retired.
    entities.delete(1);
    entities.set(10, {
      Camera: { postProcessing: true, antialias: 0, exposureMode: 0, target: 0 },
    });
    sync.sync(world, host);
    expect(released).toEqual(['camera:1']);
  });

  it('reads world fog and lighting via narrow world-hooks without row.get', () => {
    const entities = new Map<number, RowData>([
      [1, { Fog: { color: [0.2, 0.4, 0.6], density: 0.01, heightFalloff: 0.02, maxOpacity: 0.8 } }],
      [2, { DirectionalLight: { direction: [0, -1, 0], color: [1, 0.9, 0.8], intensity: 3 } }],
      [
        3,
        {
          Skylight: { color: [0.5, 0.6, 0.7], intensity: 1.5, equirect: 9, sourceCubemapAngle: 0 },
        },
      ],
    ]);
    const { world, read } = createStrictNarrowWorld(entities);
    const hooks = createKernelFeatureBridgeWorldHooks({
      PostProcessParams: tok('PostProcessParams'),
      Fog: FogTok,
      DirectionalLight: DirTok,
      Skylight: SkylightTok,
      MeshFilter: tok('MeshFilter'),
      MeshRenderer: tok('MeshRenderer'),
      Transform: TransformTok,
      GlobalTransform: GlobalTransformTok,
      Visibility: tok('Visibility'),
      Instances: tok('Instances'),
      hiddenVisibilityValue: 1,
      getWorldRead: () => read,
      meshPositionWindow: () => undefined,
    });
    expect(hooks.readWorldFog?.(world)).toEqual({
      color: [0.2, 0.4, 0.6],
      density: 0.01,
      heightFalloff: 0.02,
      maxOpacity: 0.8,
    });
    expect(hooks.readWorldLighting?.(world)).toEqual({
      directional: {
        direction: [0, -1, 0],
        color: [1, 0.9, 0.8],
        intensity: 3,
        lightingChannels: 0xffff_ffff,
      },
      skylight: {
        color: [0.5, 0.6, 0.7],
        intensity: 1.5,
        rotation: [0, 0, 0, 1],
        hasEquirect: true,
      },
    });
    entities.set(3, {
      Skylight: { color: [1, 1, 1], intensity: 1, equirect: 0, generatedEquirect: 12 },
    });
    expect(hooks.readWorldLighting?.(world)?.skylight?.hasEquirect).toBe(true);
    entities.delete(3);
    expect(hooks.readWorldLighting?.(world)?.skylight).toBeUndefined();
  });

  it('skips unused world hooks in adapted features, preserves held view scopes, and keeps lazy asset versions', () => {
    const readWorldParams = vi.fn(() => undefined);
    const readWorldFog = vi.fn(() => undefined);
    const readWorldLighting = vi.fn(() => undefined);
    const assets = {
      createBuffer: () => ok(1 as never),
      writeBuffer: () => ok(undefined),
      destroyBuffer: () => ok(undefined),
      createTexture: () => ok(1 as never),
      destroyTexture: () => ok(undefined),
      createSampler: () => ok(1 as never),
      destroySampler: () => ok(undefined),
      registerShaderProgram: () => ok(1 as never),
      destroyShaderProgram: () => ok(undefined),
    };
    let nextWork: unknown[] = [];
    const adapted = adaptRenderFeatureToKernel(
      {
        identity: 'test.hook-gate',
        extract: (ctx: {
          referenceAssetVersion(e: { handle: number; revision: number; value: unknown }): void;
        }) => {
          ctx.referenceAssetVersion({ handle: 3, revision: 1, value: { kind: 'material' } });
          return ok({ tick: 1 });
        },
        plan: (_data: unknown, ctx: { resolveAsset(h: number, rev?: number): { ok: boolean } }) => {
          expect(ctx.resolveAsset(3, 1).ok).toBe(true);
          return ok({ work: nextWork });
        },
      },
      assets as never,
      'rgba16float',
      { worldHooks: { readWorldParams, readWorldFog, readWorldLighting } },
    );
    adapted.prepareForFrame({}, 1, 64, 64);
    expect(readWorldParams).not.toHaveBeenCalled();
    expect(readWorldFog).not.toHaveBeenCalled();
    expect(readWorldLighting).not.toHaveBeenCalled();

    nextWork = [{ scope: 'frame', resources: [], passes: [] }];
    adapted.prepareForFrame({}, 2, 64, 64);
    expect(readWorldParams).not.toHaveBeenCalled();
    expect(readWorldFog).not.toHaveBeenCalled();
    expect(readWorldLighting).not.toHaveBeenCalled();

    nextWork = [{ scope: { view: 'main' }, resources: [], passes: [] }];
    adapted.prepareForBatch?.({}, 3, [{ identity: 'main', render: true, width: 64, height: 64 }]);
    nextWork = [];
    adapted.prepareForBatch?.({}, 4, [{ identity: 'main', render: false, width: 64, height: 64 }]);
    expect(adapted.getSourceFeedback?.()?.submission.works.length).toBe(1);
    adapted.prepareForBatch?.({}, 5, [{ identity: 'main', render: true, width: 64, height: 64 }]);
    expect(adapted.getSourceFeedback?.()?.submission.works.length).toBe(0);

    adapted.dispose();
  });

  it('returns empty frozen diagnostics when CapsuleShadowTracker has zero candidates', () => {
    const tracker = new KernelCapsuleShadowTracker();
    const { world } = createStrictNarrowWorld(new Map());
    const changed = tracker.sync({
      world,
      comps: {
        CapsuleShadow: PointTok,
        MeshFilter: SpotTok,
        MeshRenderer: CameraTok,
        ShadowParticipation: SsrTok,
      },
      isExcluded: () => false,
      hasDirectionalShadow: true,
      forwardPrepassDisabled: false,
      hasActiveSkin: () => false,
      getCapsules: () => undefined,
    });
    expect(changed).toEqual([]);
    expect(tracker.state.requested).toBe(0);
    expect(tracker.state.fallbacks).toEqual({});
  });

  it('tracks single-to-multi camera growth, removal, swap and despawn without losing prior key', () => {
    const entities = new Map<number, RowData>([
      [1, { Camera: { postProcessing: true, antialias: 0, exposureMode: 0, target: 0 } }],
    ]);
    const { world, read } = createStrictNarrowWorld(entities);
    const released: string[] = [];
    const host: KernelAutowireHostAdapter<unknown> = {
      supportsCompute: true,
      enableAtmosphereSky: () => ok({ setParams: vi.fn() } as never),
      enableGtao: () => ok({} as never),
      enableSsr: () => ok({} as never),
      enableTaa: () => ok({ setBlendFactor: vi.fn(), resetHistory: vi.fn() } as never),
      enableVolumetricFog: () =>
        ok({
          featureName: 'vf',
          setMedia: () => false,
          configureExtent: () => false,
          setLightFunctionAtlas: vi.fn(),
        } as never),
      setFeatureEnabled: vi.fn(),
      releaseRetiredCameraHistory: (k) => released.push(k),
    };
    const sync = new KernelAutowireSync<unknown>({
      AmbientOcclusion: AoTok,
      Atmosphere: AtmoTok,
      Camera: CameraTok,
      DirectionalLight: DirTok,
      PointLight: PointTok,
      SpotLight: SpotTok,
      Skylight: SkylightTok,
      ScreenSpaceReflection: SsrTok,
      VolumetricFog: VolFogTok,
      Transform: TransformTok,
      GlobalTransform: GlobalTransformTok,
      antialiasTaa: 2,
      antialiasTemporalUpscaler: 5,
      exposureAuto: 1,
      aoInherit: -1,
      getActiveCameraEntity: () => undefined,
      onLightShaftError: vi.fn(),
      getWorldRead: () => read,
    });

    sync.sync(world, host);
    // Steady single camera: nothing retired.
    sync.sync(world, host);
    expect(released).toEqual([]);

    // Grow 1 -> [1, 2]: camera 1 must remain tracked (not mistakenly retired on next tick).
    entities.set(2, { Camera: { postProcessing: true, antialias: 0, exposureMode: 0, target: 0 } });
    sync.sync(world, host);
    expect(released).toEqual([]);

    // Remove camera 2 -> [1]: only camera 2 retires.
    entities.delete(2);
    sync.sync(world, host);
    expect(released).toEqual(['camera:2']);

    // Grow again with new camera before old camera, then remove old camera 1.
    entities.delete(1);
    entities.set(3, { Camera: { postProcessing: true, antialias: 0, exposureMode: 0, target: 0 } });
    entities.set(1, { Camera: { postProcessing: true, antialias: 0, exposureMode: 0, target: 0 } });
    sync.sync(world, host);
    expect(released).toEqual(['camera:2']);
    entities.delete(1);
    sync.sync(world, host);
    expect(released).toEqual(['camera:2', 'camera:1']);

    // Despawn final camera 3.
    entities.delete(3);
    sync.sync(world, host);
    expect(released).toEqual(['camera:2', 'camera:1', 'camera:3']);
  });

  it('skips Transform/GlobalTransform reads when DirectionalLight has explicit direction', () => {
    const entities = new Map<number, RowData>([
      [
        1,
        {
          DirectionalLight: {
            direction: [0, -1, 0],
            color: [1, 1, 1],
            intensity: 2,
            castShadow: true,
            shadowFilter: 1,
          },
          Transform: { pos: [0, 5, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] },
        },
      ],
      [2, { Atmosphere: { planetRadius: 6_360_000 } }],
    ]);
    const { world, read } = createStrictNarrowWorld(entities);
    const readSpy = vi.spyOn(read, 'getArrayLength');
    const host: KernelAutowireHostAdapter<unknown> = {
      supportsCompute: true,
      enableAtmosphereSky: () => ok({ setParams: vi.fn() } as never),
      enableGtao: () => ok({} as never),
      enableSsr: () => ok({} as never),
      enableTaa: () => ok({ setBlendFactor: vi.fn(), resetHistory: vi.fn() } as never),
      enableVolumetricFog: () =>
        ok({
          featureName: 'vf',
          setMedia: () => false,
          configureExtent: () => false,
          setLightFunctionAtlas: vi.fn(),
        } as never),
      setFeatureEnabled: vi.fn(),
    };
    const sync = new KernelAutowireSync<unknown>({
      AmbientOcclusion: AoTok,
      Atmosphere: AtmoTok,
      Camera: CameraTok,
      DirectionalLight: DirTok,
      PointLight: PointTok,
      SpotLight: SpotTok,
      Skylight: SkylightTok,
      ScreenSpaceReflection: SsrTok,
      VolumetricFog: VolFogTok,
      Transform: TransformTok,
      GlobalTransform: GlobalTransformTok,
      antialiasTaa: 2,
      antialiasTemporalUpscaler: 5,
      exposureAuto: 1,
      aoInherit: -1,
      getActiveCameraEntity: () => undefined,
      onLightShaftError: vi.fn(),
      getWorldRead: () => read,
    });
    sync.sync(world, host);
    const touchedTransform = readSpy.mock.calls.some((call) => call[1] === TransformTok);
    expect(touchedTransform).toBe(false);

    // Counterexample: zero direction must fall back to Transform.
    readSpy.mockClear();
    (entities.get(1)?.DirectionalLight as Record<string, unknown>).direction = [0, 0, 0];
    sync.sync(world, host);
    expect(readSpy.mock.calls.some((call) => call[1] === TransformTok)).toBe(true);
  });

  it('tracks compute/copy/raster structural signatures, output-depth, and empty->active->empty pruning', () => {
    const destroyedBuffers: number[] = [];
    let nextId = 1;
    const assets = {
      createBuffer: () => ok(nextId++),
      writeBuffer: () => {},
      destroyBuffer: (id: number) => destroyedBuffers.push(id),
      createTexture: () => ok(nextId++),
      destroyTexture: () => {},
      createSampler: () => ok(nextId++),
      destroySampler: () => {},
      registerShaderProgram: () => ok(nextId++),
      destroyShaderProgram: () => {},
    };
    let work: unknown[] = [];
    const adapted = adaptRenderFeatureToKernel(
      {
        identity: 'test.sig-and-prune',
        extract: () => ok({}),
        plan: () => ok({ work }),
      },
      assets as never,
      'rgba16float',
      { outputFormat: 'bgra8unorm' },
    );

    // Empty steady state.
    expect(adapted.prepareForFrame({}, 1, 64, 64)).toBe(false);
    expect(adapted.kernelFeature.needsOutputDepth).toBe(false);

    // Active compute+copy+raster with unsorted duplicate extra bindings and indirect resources.
    work = [
      {
        scope: { view: 'main' },
        resources: [{ kind: 'buffer', name: 'b0', size: 16, usage: ['storage'] }],
        passes: [
          {
            kind: 'compute',
            name: 'cp',
            program: 'p',
            bindings: 'b',
            dispatches: [
              { kind: 'direct', entryPoint: 'e', workgroups: [1, 1, 1], bindings: 'zb' },
              { kind: 'direct', entryPoint: 'e', workgroups: [1, 1, 1], bindings: 'ab' },
              { kind: 'direct', entryPoint: 'e', workgroups: [1, 1, 1], bindings: 'ab' },
              { kind: 'indirect', entryPoint: 'e', resource: 'iz' },
              { kind: 'indirect', entryPoint: 'e', resource: 'ia' },
            ],
          },
          {
            kind: 'copy',
            name: 'c1',
            copies: [
              { source: 's1', destination: 'd1' },
              { source: 's2', destination: 'd2' },
            ],
            textureReadbacks: [{ name: 'r1', target: 'd1' }],
          },
          {
            kind: 'raster',
            name: 'r0',
            colorAttachments: [{ target: 'color', loadOp: 'load', storeOp: 'store' }],
            sampledTargets: ['output-depth'],
            draws: [],
          },
        ],
      },
    ];
    expect(adapted.prepareForFrame({}, 2, 64, 64)).toBe(true);
    expect(adapted.kernelFeature.needsOutputDepth).toBe(true);

    // Reordering unique bindings/indirects produces the identical sorted signature.
    work = [
      {
        scope: { view: 'main' },
        resources: [{ kind: 'buffer', name: 'b0', size: 16, usage: ['storage'] }],
        passes: [
          {
            kind: 'compute',
            name: 'cp',
            program: 'p',
            bindings: 'b',
            dispatches: [
              { kind: 'direct', entryPoint: 'e', workgroups: [1, 1, 1], bindings: 'ab' },
              { kind: 'direct', entryPoint: 'e', workgroups: [1, 1, 1], bindings: 'zb' },
              { kind: 'indirect', entryPoint: 'e', resource: 'ia' },
              { kind: 'indirect', entryPoint: 'e', resource: 'iz' },
            ],
          },
          {
            kind: 'copy',
            name: 'c1',
            copies: [
              { source: 's1', destination: 'd1' },
              { source: 's2', destination: 'd2' },
            ],
            textureReadbacks: [{ name: 'r1', target: 'd1' }],
          },
          {
            kind: 'raster',
            name: 'r0',
            colorAttachments: [{ target: 'color', loadOp: 'load', storeOp: 'store' }],
            sampledTargets: ['output-depth'],
            draws: [],
          },
        ],
      },
    ];
    expect(adapted.prepareForFrame({}, 3, 64, 64)).toBe(false);

    // Adding a new indirect buffer must invalidate topology.
    ((work[0] as { passes: { dispatches: unknown[] }[] }).passes[0]?.dispatches as unknown[]).push({
      kind: 'indirect',
      entryPoint: 'e',
      resource: 'ib',
    });
    expect(adapted.prepareForFrame({}, 4, 64, 64)).toBe(true);

    // Removing work prunes buffer b0 and clears needsOutputDepth.
    work = [];
    expect(adapted.prepareForFrame({}, 5, 64, 64)).toBe(true);
    expect(destroyedBuffers.length).toBe(1);
    expect(adapted.kernelFeature.needsOutputDepth).toBe(false);
    expect(adapted.prepareForFrame({}, 6, 64, 64)).toBe(false);
    adapted.dispose();
  });

  it('clears stale pass keys when sparse array holes shift pass indices under equal topology signature', () => {
    let nextId = 1;
    const assets = {
      createBuffer: () => ok(nextId++),
      writeBuffer: () => {},
      destroyBuffer: () => {},
      createTexture: () => ok(nextId++),
      destroyTexture: () => {},
      createSampler: () => ok(nextId++),
      destroySampler: () => {},
      registerShaderProgram: () => ok(nextId++),
      destroyShaderProgram: () => {},
    };
    const dispatchPass = {
      name: 'dispatch',
      kind: 'compute',
      program: 'a',
      bindings: 'b',
      dispatches: [],
    };
    let passes: unknown[] = [dispatchPass];
    const adapted = adaptRenderFeatureToKernel(
      {
        identity: 'test.sparse-hole',
        extract: () => ok({}),
        plan: () => ok({ work: [{ scope: 'frame', resources: [], passes }] }),
      },
      assets as never,
      'rgba16float',
      { outputFormat: 'bgra8unorm' },
    );

    const installAndCaptureWhen = () => {
      const whens: (() => boolean)[] = [];
      const res = adapted.kernelFeature.install(
        {
          addComputePass: (_name: string, opts: { readonly when: () => boolean }) => {
            whens.push(opts.when);
            return ok(undefined);
          },
        } as never,
        {
          color: 1,
          depth: 2,
          swapchain: 3,
        } as never,
      );
      expect(res.ok).toBe(true);
      return whens;
    };

    adapted.prepareForFrame({}, 1, 64, 64);
    const firstWhens = installAndCaptureWhen();
    expect(firstWhens).toHaveLength(1);
    expect(firstWhens[0]?.()).toBe(true);

    // Shift [id] -> [, id]: same topology signature and pass count, different passScopeKey.
    // biome-ignore lint/suspicious/noSparseArray: explicitly tests sparse hole index shift
    passes = [, dispatchPass];
    adapted.prepareForFrame({}, 2, 64, 64);
    expect(firstWhens[0]?.()).toBe(false);
    const secondWhens = installAndCaptureWhen();
    expect(secondWhens).toHaveLength(1);
    expect(secondWhens[0]?.()).toBe(true);

    // Shift back [, id] -> [id].
    passes = [dispatchPass];
    adapted.prepareForFrame({}, 3, 64, 64);
    expect(secondWhens[0]?.()).toBe(false);
    expect(firstWhens[0]?.()).toBe(true);

    adapted.dispose();
  });

  it('reads first skylight position inside forEach before row borrow expires or Atmosphere query runs (no worldRead)', () => {
    const entities = new Map<number, RowData>([
      [
        10,
        {
          Skylight: { equirect: 0, color: [0.8, 0.9, 1], intensity: 1.5 },
          GlobalTransform: {
            world: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 11, 22, 33, 1],
          },
          Transform: { pos: [1, 2, 3] },
        },
      ],
      [
        20,
        {
          Skylight: { equirect: 0, color: [1, 0, 0], intensity: 9 },
          GlobalTransform: {
            world: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 99, 88, 77, 1],
          },
          Transform: { pos: [4, 5, 6] },
        },
      ],
      [30, { Atmosphere: {} }],
    ]);
    const queried: string[] = [];
    const readCalls: string[] = [];
    let querySerial = 0;
    const compatWorld = {
      query(spec: { readonly read: readonly unknown[] }) {
        const comp = spec.read[0] as { name: string };
        queried.push(comp.name);
        const mySerial = ++querySerial;
        const ids = [...entities.entries()]
          .filter(([, data]) => data[comp.name] !== undefined)
          .map(([id]) => id);
        return {
          ok: true,
          value: {
            forEach(fn: (row: { readonly entity: number; get(c: unknown): unknown }) => void) {
              for (const id of ids) {
                let alive = true;
                const row = {
                  entity: id,
                  get(c: unknown) {
                    if (!alive || querySerial !== mySerial) {
                      throw new Error(`row borrow expired for ${comp.name}#${id}`);
                    }
                    const name = (c as { name: string }).name;
                    readCalls.push(`${comp.name}#${id}.${name}`);
                    return entities.get(id)?.[name];
                  },
                };
                try {
                  fn(row);
                } finally {
                  alive = false;
                }
              }
            },
          },
        };
      },
    };
    const comps = {
      Skylight: SkylightTok,
      Atmosphere: AtmoTok,
      GlobalTransform: GlobalTransformTok,
      Transform: TransformTok,
    };

    const sel = selectKernelSkylight(compatWorld, comps);
    expect(queried).toEqual(['Skylight', 'Atmosphere']);
    expect(sel.diagnostics).toMatchObject({
      source: 'physical-atmosphere',
      entityKey: 10,
      duplicateEntityCount: 1,
      status: 'unbound',
    });
    expect(sel.capture?.position).toEqual([11, 22, 33]);
    expect(sel.tint).toEqual([0.8, 0.9, 1]);
    expect(sel.intensity).toBe(1.5);
    expect(readCalls).toEqual([
      'Skylight#10.Skylight',
      'Skylight#10.GlobalTransform',
      'Skylight#10.Transform',
    ]);

    // Transform fallback without GlobalTransform.
    queried.length = 0;
    readCalls.length = 0;
    delete (entities.get(10) as RowData).GlobalTransform;
    const selPos = selectKernelSkylight(compatWorld, comps);
    expect(selPos.capture?.position).toEqual([1, 2, 3]);

    // When equirect is specified, Atmosphere query and transform reads are skipped.
    queried.length = 0;
    readCalls.length = 0;
    (entities.get(10)?.Skylight as Record<string, unknown>).equirect = 7;
    const selEq = selectKernelSkylight(compatWorld, comps);
    expect(selEq.diagnostics).toMatchObject({
      source: 'specified-equirect',
      entityKey: 10,
      assetHandle: 7,
      duplicateEntityCount: 1,
    });
    expect(queried).toEqual(['Skylight']);
    expect(readCalls).toEqual(['Skylight#10.Skylight']);
  });

  it('matches narrow and full Atmosphere reads and refreshes signatures on single-field edits', () => {
    const initialAtmo: Record<string, unknown> = {
      planetRadius: 6_400_000,
      atmosphereHeight: 65_000,
      rayleighScattering: [5.1e-6, 12.9e-6, 31.5e-6],
      rayleighScaleHeight: 8_200,
      mieScattering: 3.1e-6,
      mieAbsorption: 0.35e-6,
      mieScaleHeight: 1_100,
      mieAnisotropy: 0.76,
      absorption: [0.6e-6, 1.8e-6, 0.09e-6],
      absorptionPeakHeight: 24_000,
      absorptionHalfWidth: 14_000,
      groundAlbedo: [0.22, 0.25, 0.28],
      multipleScattering: 1.05,
      transmittanceMinLightElevationDegrees: -15,
      skyLuminanceFactor: [1, 1, 1],
      heightFogContribution: 0.65,
      skyViewSampleCountMin: 6,
      skyViewSampleCountMax: 40,
      rayMarchSampleCountMin: 3,
      rayMarchSampleCountMax: 28,
      rayMarchDistanceToMaxSamplesMeters: 120_000,
      transmittanceSmallFormat: true,
      aerialPerspectiveDepth: 8,
      aerialPerspectiveStart: 60,
      aerialPerspectiveDistanceScale: 1.15,
    };
    const makeHarness = (useNarrow: boolean) => {
      const cloned: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(initialAtmo)) {
        cloned[k] = Array.isArray(v) ? [...v] : v;
      }
      const entities = new Map<number, RowData>([
        [1, { Camera: { postProcessing: true, antialias: 0, exposureMode: 0, target: 0 } }],
        [
          2,
          {
            DirectionalLight: {
              direction: [0, -0.7, -0.7],
              color: [1, 1, 1],
              useTemperature: false,
              intensity: 10,
              castShadow: false,
              shadowFilter: 0,
            },
          },
        ],
        [3, { Atmosphere: cloned }],
      ]);
      const { world, read } = createStrictNarrowWorld(entities);
      const rowWorld = {
        components: { resolve: () => undefined },
        get: () => ({ ok: false }),
        query(spec: { readonly read: readonly unknown[] }) {
          const comp = spec.read[0] as { name: string };
          const ids = [...entities.entries()]
            .filter(([, data]) => data[comp.name] !== undefined)
            .map(([id]) => id);
          return {
            ok: true,
            value: {
              forEach(fn: (row: { readonly entity: number; get(c: unknown): unknown }) => void) {
                for (const id of ids) {
                  fn({
                    entity: id,
                    get: (c: unknown) => entities.get(id)?.[(c as { name: string }).name],
                  });
                }
              },
            },
          };
        },
      };
      const calls: Record<string, unknown>[] = [];
      const host: KernelAutowireHostAdapter<unknown> = {
        supportsCompute: true,
        enableAtmosphereSky: (opts) => {
          calls.push({ ...(opts as Record<string, unknown>) });
          return ok({
            setParams: (next: Record<string, unknown>) => calls.push({ ...next }),
          } as never);
        },
        enableGtao: () => ok({} as never),
        enableSsr: () => ok({} as never),
        enableTaa: () => ok({ setBlendFactor: vi.fn(), resetHistory: vi.fn() } as never),
        enableVolumetricFog: () =>
          ok({
            featureName: 'vf',
            setMedia: () => false,
            configureExtent: () => false,
            setLightFunctionAtlas: vi.fn(),
          } as never),
        setFeatureEnabled: vi.fn(() => true),
      };
      const sync = new KernelAutowireSync<unknown>({
        AmbientOcclusion: AoTok,
        Atmosphere: AtmoTok,
        Camera: CameraTok,
        DirectionalLight: DirTok,
        PointLight: PointTok,
        SpotLight: SpotTok,
        Skylight: SkylightTok,
        ScreenSpaceReflection: SsrTok,
        VolumetricFog: VolFogTok,
        Transform: TransformTok,
        GlobalTransform: GlobalTransformTok,
        antialiasTaa: 2,
        antialiasTsr: 5,
        exposureAuto: 1,
        aoInherit: -1,
        getActiveCameraEntity: () => undefined,
        onLightShaftError: vi.fn(),
        ...(useNarrow ? { getWorldRead: () => read } : {}),
      });
      return { world: useNarrow ? world : rowWorld, host, sync, calls, atmo: cloned };
    };

    const narrow = makeHarness(true);
    const full = makeHarness(false);
    narrow.sync.sync(narrow.world, narrow.host);
    full.sync.sync(full.world, full.host);
    expect(narrow.calls.at(-1)).toEqual(full.calls.at(-1));
    expect(narrow.sync.getAtmosphereAerialInput()).toEqual(full.sync.getAtmosphereAerialInput());
    expect(narrow.sync.getAtmosphereIblSignature()).toBe(full.sync.getAtmosphereIblSignature());

    const baseSig = narrow.sync.getAtmosphereIblSignature();
    // Single-field skyLuminanceFactor: white -> non-white -> restored white
    narrow.atmo.skyLuminanceFactor = [0.74, 1.1, 1.62];
    narrow.sync.sync(narrow.world, narrow.host);
    const tintedSig = narrow.sync.getAtmosphereIblSignature();
    expect(tintedSig).not.toBe(baseSig);
    expect(narrow.calls.at(-1)?.skyLuminanceFactor).toEqual([0.74, 1.1, 1.62]);
    expect(narrow.sync.getAtmosphereAerialInput()?.skyLuminanceFactor).toEqual([0.74, 1.1, 1.62]);

    narrow.atmo.skyLuminanceFactor = [1, 1, 1];
    narrow.sync.sync(narrow.world, narrow.host);
    expect(narrow.sync.getAtmosphereIblSignature()).toBe(baseSig);
    expect(narrow.calls.at(-1)?.skyLuminanceFactor).toEqual([1, 1, 1]);

    // Single-field aerialPerspectiveStart: 0 / 60 / 85 / 100 / 500 m
    const startSigs = new Set<string | undefined>();
    for (const startM of [0, 60, 85, 100, 500]) {
      narrow.atmo.aerialPerspectiveStart = startM;
      narrow.sync.sync(narrow.world, narrow.host);
      expect(narrow.calls.at(-1)?.aerialPerspectiveStartDepth).toBe(startM);
      expect(narrow.sync.getAtmosphereAerialInput()?.aerialPerspectiveStartDepth).toBe(startM);
      startSigs.add(narrow.sync.getAtmosphereIblSignature());
    }
    expect(startSigs.size).toBe(5);

    // Single-field heightFogContribution
    narrow.atmo.heightFogContribution = 0;
    narrow.sync.sync(narrow.world, narrow.host);
    expect(narrow.calls.at(-1)?.heightFogContribution).toBe(0);
    expect(narrow.sync.getAtmosphereAerialInput()?.heightFogContribution).toBe(0);
    const zeroFogContribSig = narrow.sync.getAtmosphereIblSignature();
    expect(zeroFogContribSig).not.toBe(baseSig);

    // Single-field skyViewSampleCountMin/Max, transmittanceSmallFormat, aerialPerspectiveDepth
    narrow.atmo.skyViewSampleCountMin = 8;
    narrow.sync.sync(narrow.world, narrow.host);
    const svMinSig = narrow.sync.getAtmosphereIblSignature();
    expect(svMinSig).not.toBe(zeroFogContribSig);
    expect(narrow.calls.at(-1)?.skyViewSampleCountMin).toBe(8);

    narrow.atmo.transmittanceSmallFormat = false;
    narrow.sync.sync(narrow.world, narrow.host);
    const transSig = narrow.sync.getAtmosphereIblSignature();
    expect(transSig).not.toBe(svMinSig);
    expect(narrow.calls.at(-1)?.transmittanceSmallFormat).toBe(false);

    narrow.atmo.aerialPerspectiveDepth = 4;
    narrow.sync.sync(narrow.world, narrow.host);
    expect(narrow.sync.getAtmosphereIblSignature()).not.toBe(transSig);
    expect(narrow.calls.at(-1)?.fastAerialDepth).toBe(4);
  });
});
