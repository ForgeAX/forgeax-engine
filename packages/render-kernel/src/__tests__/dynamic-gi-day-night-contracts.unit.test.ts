import { DynamicGiGlobalLightingTracker } from '@forgeax/engine-shader/feature-dynamic-gi';
import {
  iblPrefilterPmremWgsl,
  prefilterEnvironmentCubemapRgb32f,
} from '@forgeax/engine-shader/feature-ibl-pmrem';
import {
  groundSolarTransmittance,
  KERNEL_VIEW_DYNAMIC_GI_OPAQUE_GI_BIT,
  KERNEL_VIEW_DYNAMIC_GI_OPAQUE_REFL_BIT,
  KERNEL_VIEW_DYNAMIC_GI_TRANSLUCENCY_GI_BIT,
  KERNEL_VIEW_DYNAMIC_GI_TRANSLUCENCY_SSR_BIT,
  KERNEL_VIEW_FLAG_SOLAR_TRANSMITTANCE,
  packStandardViewTailUniforms,
  resolveAtmosphereSunLightIndex,
  resolveFrameGroundSolarTransmittance,
  VIEW_UNIFORM_SUBSURFACE_PROFILE_META_U32_OFFSET,
} from '@forgeax/engine-shader/kernel-frame';
import { describe, expect, it } from 'vitest';
import { KernelEnvSync, KernelRenderFeatureSuite } from '../index.js';
import type {
  KernelStandardAtmosphereAerialInput,
  KernelStandardFrameInput,
  KernelStandardLightInput,
  KernelStandardPipelineFrame,
} from '../pipeline/types.js';

const DEFAULT_ATMO: KernelStandardAtmosphereAerialInput = {
  sunDirection: [0, Math.sin((6 * Math.PI) / 180), -Math.cos((6 * Math.PI) / 180)],
  sunColor: [1, 1, 1],
  sunIntensity: 8,
  mieAnisotropy: 0.8,
  planetRadius: 6_360_000,
  atmosphereHeight: 60_000,
  rayleighScattering: [5.802e-6, 13.558e-6, 33.1e-6],
  rayleighScaleHeight: 8_000,
  mieScattering: 3.996e-6,
  mieAbsorption: 0.444e-6,
  mieScaleHeight: 1_200,
  absorption: [0.65e-6, 1.881e-6, 0.085e-6],
  absorptionPeakHeight: 25_000,
  absorptionHalfWidth: 15_000,
  multipleScattering: 1,
  exposureScale: 1,
  aerialPerspectiveDistanceScale: 1,
};

function dirForElev(deg: number): readonly [number, number, number] {
  const rad = (deg * Math.PI) / 180;
  return [0, -Math.sin(rad), Math.cos(rad)];
}

function makeLight(overrides: Partial<KernelStandardLightInput> = {}): KernelStandardLightInput {
  return {
    kind: 'directional',
    color: [1, 1, 1],
    intensity: 8,
    direction: dirForElev(6),
    castShadow: true,
    ...overrides,
  };
}

function makePipelineFrame(
  lights: readonly KernelStandardLightInput[],
  opts: {
    readonly atmosphereAerial?: KernelStandardAtmosphereAerialInput | undefined;
    readonly envCubeTextureId?: number | undefined;
    readonly envCubeSource?: 'physical-atmosphere' | 'specified-equirect' | undefined;
    readonly envCubeIntensity?: number | undefined;
    readonly fallbackAmbient?: readonly [number, number, number, number] | undefined;
  } = {},
): KernelStandardPipelineFrame {
  return {
    lights,
    atmosphereAerial: opts.atmosphereAerial,
    envCubeTextureId: opts.envCubeTextureId as never,
    envCubeSource: opts.envCubeSource,
    envCubeIntensity: opts.envCubeIntensity,
    fallbackAmbient: opts.fallbackAmbient ?? [0, 0, 0, 0],
  } as unknown as KernelStandardPipelineFrame;
}

describe('DynamicGi 04 day-night contracts (T15 solar transmittance & global lighting state)', () => {
  it('matches 15-step groundSolarTransmittance reference values and minElevation clamp', () => {
    const t60 = groundSolarTransmittance(DEFAULT_ATMO, dirForElev(60), true);
    expect(t60[0]).toBeCloseTo(0.914927, 5);
    expect(t60[1]).toBeCloseTo(0.822467, 5);
    expect(t60[2]).toBeCloseTo(0.684397, 5);

    const t6 = groundSolarTransmittance(DEFAULT_ATMO, dirForElev(6), true);
    expect(t6[0]).toBeCloseTo(0.534078, 5);
    expect(t6[1]).toBeCloseTo(0.250584, 5);
    expect(t6[2]).toBeCloseTo(0.064177, 5);

    const tNeg1 = groundSolarTransmittance(DEFAULT_ATMO, dirForElev(-1), true);
    expect(tNeg1[0]).toBeCloseTo(0.017337, 5);
    expect(tNeg1[1]).toBeCloseTo(0.000451, 5);
    expect(tNeg1[2]).toBeCloseTo(0, 5);

    const tNeg6 = groundSolarTransmittance(DEFAULT_ATMO, dirForElev(-6), true);
    expect(tNeg6[0]).toBeLessThan(1e-6);
    expect(tNeg6[1]).toBeLessThan(1e-6);
    expect(tNeg6[2]).toBeLessThan(1e-6);

    const tNeg6Clamped = groundSolarTransmittance(
      { ...DEFAULT_ATMO, transmittanceMinLightElevationDegrees: 5 },
      dirForElev(-6),
      true,
    );
    const t5 = groundSolarTransmittance(DEFAULT_ATMO, dirForElev(5), true);
    expect(tNeg6Clamped[0]).toBeCloseTo(t5[0], 6);
    expect(tNeg6Clamped[1]).toBeCloseTo(t5[1], 6);
    expect(tNeg6Clamped[2]).toBeCloseTo(t5[2], 6);
  });

  it('resolves atmosphere sun light index with shadow-caster precedence and identity fallback', () => {
    const point = makeLight({ kind: 'point', castShadow: true });
    const dirNoShadow = makeLight({ kind: 'directional', castShadow: false });
    const dirShadow = makeLight({ kind: 'directional', castShadow: true });

    expect(resolveAtmosphereSunLightIndex([point, dirNoShadow, dirShadow])).toBe(2);
    expect(resolveAtmosphereSunLightIndex([point, dirNoShadow])).toBe(1);
    expect(resolveAtmosphereSunLightIndex([point])).toBe(-1);
    expect(resolveAtmosphereSunLightIndex([])).toBe(-1);
    expect(resolveAtmosphereSunLightIndex([dirNoShadow, dirShadow], 0)).toBe(0);

    const noAtmo = resolveFrameGroundSolarTransmittance(undefined, [dirShadow]);
    expect(noAtmo.sunLightIndex).toBe(-1);
    expect(noAtmo.transmittance).toEqual([1, 1, 1]);

    const full = resolveFrameGroundSolarTransmittance(DEFAULT_ATMO, [
      point,
      dirNoShadow,
      dirShadow,
    ]);
    expect(full.sunLightIndex).toBe(2);
    expect(full.transmittance[0]).toBeCloseTo(0.534078, 5);
  });

  it('packs KERNEL_VIEW_FLAG_SOLAR_TRANSMITTANCE and atmosphere sun index into standard view UBO', () => {
    const f = new Float32Array(512);
    const u = new Uint32Array(f.buffer);
    const id = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    const lights: KernelStandardLightInput[] = [
      makeLight({ kind: 'directional', castShadow: false, color: [0, 0, 1], intensity: 4 }),
      makeLight({ kind: 'directional', castShadow: true, color: [1, 1, 1], intensity: 8 }),
    ];
    const baseInput = {
      width: 1280,
      height: 720,
      camera: { position: [0, 1, 0] as const, view: id, proj: id, viewProj: id },
      lights,
      atmosphereAerial: DEFAULT_ATMO,
    } as unknown as Omit<KernelStandardFrameInput, 'objects'>;

    packStandardViewTailUniforms(
      f,
      baseInput,
      undefined,
      0.01,
      lights[1],
      false,
      false,
      undefined,
      undefined,
      1,
      1,
      false,
      0,
      0,
      false,
      undefined,
      { solarTransmittance: true },
    );
    // viewMatOffset = 140 + 4*4 = 156; view_flags.x at 180; shadow_pcss_params at 476..479.
    expect((u[180] & KERNEL_VIEW_FLAG_SOLAR_TRANSMITTANCE) !== 0).toBe(true);
    expect(f[479]).toBe(1);

    // Without atmosphereAerial (backgroundOnly or no atmosphere), flag is off and sun index is -1.
    f.fill(0);
    packStandardViewTailUniforms(
      f,
      { ...baseInput, atmosphereAerial: undefined },
      undefined,
      0.01,
      lights[1],
      false,
      false,
      undefined,
      undefined,
      1,
      1,
      false,
      0,
      0,
      false,
      undefined,
      { solarTransmittance: false },
    );
    expect((u[180] & KERNEL_VIEW_FLAG_SOLAR_TRANSMITTANCE) !== 0).toBe(false);
    expect(f[479]).toBe(-1);
  });

  it('implements UpdateGlobalLightingState 4x threshold, monotonic reset, and commit/discard', () => {
    const tracker = new DynamicGiGlobalLightingTracker();

    // Frame 0: initial steady frame establishes baseline without firing jump.
    const s0 = tracker.prepareFrame(
      makePipelineFrame([makeLight({ intensity: 8 })]),
      undefined,
      undefined,
    );
    expect(s0.globalLightingJustChanged).toBe(false);
    const epoch0 = s0.globalLightingEpoch;
    tracker.commitSubmitted();

    // 8 -> 2 is exact ratio 4.0 (not strictly > 4.0) -> no global jump.
    const sBoundary = tracker.prepareFrame(
      makePipelineFrame([makeLight({ intensity: 2 })]),
      undefined,
      undefined,
    );
    expect(sBoundary.globalLightingJustChanged).toBe(false);
    expect(sBoundary.globalLightingEpoch).toBe(epoch0);
    tracker.discardPrepared();

    // Equal-peak color swap [8, 0, 0] -> [0, 8, 0] -> ratio 1.0, no global jump.
    const sSwap = tracker.prepareFrame(
      makePipelineFrame([makeLight({ color: [0, 1, 0], intensity: 8 })]),
      undefined,
      undefined,
    );
    expect(sSwap.globalLightingJustChanged).toBe(false);
    tracker.discardPrepared();

    // 8 -> 1 (ratio 8 > 4) triggers jump; discarding preserves pending jump for next retry!
    const sDrop1 = tracker.prepareFrame(
      makePipelineFrame([makeLight({ intensity: 1 })]),
      undefined,
      undefined,
    );
    expect(sDrop1.globalLightingJustChanged).toBe(true);
    expect(sDrop1.globalLightingEpoch).toBe(epoch0 + 1);
    tracker.discardPrepared();

    // Retry after failed submit MUST STILL fire globalLightingJustChanged!
    const sDropRetry = tracker.prepareFrame(
      makePipelineFrame([makeLight({ intensity: 1 })]),
      undefined,
      undefined,
    );
    expect(sDropRetry.globalLightingJustChanged).toBe(true);
    expect(sDropRetry.globalLightingEpoch).toBe(epoch0 + 1);
    tracker.commitSubmitted();

    // Following steady frames run delayed RC catch-up ticks at T+2 and T+5 and an 8-frame
    // fast-update tail before returning to steady-state zero overhead.
    const rcEp0 = sDropRetry.rcLightingEpoch;
    expect(sDropRetry.globalFastUpdateAmount).toBe(1.0);
    for (let k = 1; k <= 10; k++) {
      const sk = tracker.prepareFrame(
        makePipelineFrame([makeLight({ intensity: 1 })]),
        undefined,
        undefined,
      );
      expect(sk.globalLightingJustChanged).toBe(false);
      expect(sk.globalLightingEpoch).toBe(epoch0 + 1);
      if (k === 1) expect(sk.rcLightingEpoch).toBe(rcEp0);
      else if (k >= 2 && k < 5) expect(sk.rcLightingEpoch).toBe(rcEp0 + 1);
      else expect(sk.rcLightingEpoch).toBe(rcEp0 + 2);
      expect(sk.globalFastUpdateAmount).toBe(k <= 8 ? 0.9 : 0.0);
      if (k === 2) {
        // Discarding T+2 must preserve the delayed RC catch-up bump for the next retry!
        tracker.discardPrepared();
        const skRetry = tracker.prepareFrame(
          makePipelineFrame([makeLight({ intensity: 1 })]),
          undefined,
          undefined,
        );
        expect(skRetry.rcLightingEpoch).toBe(rcEp0 + 1);
      }
      tracker.commitSubmitted();
    }

    // reset() monotonically increments epoch so GPU pages/probes never collide with stale state.
    tracker.reset();
    const sAfterReset = tracker.prepareFrame(
      makePipelineFrame([makeLight({ intensity: 1 })]),
      undefined,
      undefined,
    );
    expect(sAfterReset.globalLightingEpoch).toBe(epoch0 + 2);
  });

  it('triggers global lighting jump across sunset horizon crossing but not on small daytime rotation', () => {
    const tracker = new DynamicGiGlobalLightingTracker();
    const day60 = tracker.prepareFrame(
      makePipelineFrame([makeLight({ direction: dirForElev(60), intensity: 8 })], {
        atmosphereAerial: DEFAULT_ATMO,
      }),
      undefined,
      undefined,
    );
    expect(day60.globalLightingJustChanged).toBe(false);
    tracker.commitSubmitted();

    // Small daytime rotation (60 -> 59.9 deg) must NOT trigger global reset.
    const day599 = tracker.prepareFrame(
      makePipelineFrame([makeLight({ direction: dirForElev(59.9), intensity: 8 })], {
        atmosphereAerial: DEFAULT_ATMO,
      }),
      undefined,
      undefined,
    );
    expect(day599.globalLightingJustChanged).toBe(false);
    tracker.commitSubmitted();

    // Crossing below horizon (+60 -> -6 deg) drops effective sun >4x -> triggers global reset.
    const nightNeg6 = tracker.prepareFrame(
      makePipelineFrame([makeLight({ direction: dirForElev(-6), intensity: 8 })], {
        atmosphereAerial: DEFAULT_ATMO,
      }),
      undefined,
      undefined,
    );
    expect(nightNeg6.globalLightingJustChanged).toBe(true);
    expect(nightNeg6.solar.transmittance[0]).toBeLessThan(1e-6);
  });

  it('tracks continuous slow sunset/twilight/dawn against last-epoch anchor including physical atmosphere sky', () => {
    const tracker = new DynamicGiGlobalLightingTracker();
    const withAtmoAt = (elevDeg: number): KernelStandardPipelineFrame => {
      const er = (elevDeg * Math.PI) / 180;
      const atmo: KernelStandardAtmosphereAerialInput = {
        ...DEFAULT_ATMO,
        sunDirection: [0, Math.sin(er), -Math.cos(er)],
      };
      return makePipelineFrame([makeLight({ direction: dirForElev(elevDeg), intensity: 4 })], {
        atmosphereAerial: atmo,
        envCubeTextureId: 77,
        envCubeIntensity: 1.0,
      });
    };

    // Establish daytime anchor at +45 deg.
    const init = tracker.prepareFrame(withAtmoAt(45), undefined, undefined);
    expect(init.globalLightingJustChanged).toBe(false);
    const startEpoch = init.globalLightingEpoch;
    tracker.commitSubmitted();

    // Small daytime sweep (+45 -> +20 deg in 1-deg steps) stays within 4x -> zero false resets.
    for (let deg = 44; deg >= 20; deg -= 1) {
      const s = tracker.prepareFrame(withAtmoAt(deg), undefined, undefined);
      expect(s.globalLightingJustChanged).toBe(false);
      tracker.commitSubmitted();
    }

    // Continuous slow sunset + twilight (+19 -> -10 deg in 0.5-deg steps) MUST advance epoch
    // across both direct solar drop and physical atmosphere sky dimming.
    let sunsetJumps = 0;
    let twilightSkyJumps = 0;
    for (let deg = 19.5; deg >= -10; deg -= 0.5) {
      const s = tracker.prepareFrame(withAtmoAt(deg), undefined, undefined);
      if (s.globalLightingJustChanged) {
        sunsetJumps++;
        if (deg < -1.5) twilightSkyJumps++;
      }
      tracker.commitSubmitted();
    }
    expect(sunsetJumps).toBeGreaterThanOrEqual(3);
    expect(twilightSkyJumps).toBeGreaterThanOrEqual(1);
    expect(tracker.getLastSnapshot().globalLightingEpoch).toBe(startEpoch + sunsetJumps);

    // Continuous slow sunrise (-9.5 -> +5 deg) MUST also fire epoch jumps waking caches from night.
    let dawnJumps = 0;
    for (let deg = -9.5; deg <= 5; deg += 0.5) {
      const s = tracker.prepareFrame(withAtmoAt(deg), undefined, undefined);
      if (s.globalLightingJustChanged) dawnJumps++;
      tracker.commitSubmitted();
    }
    expect(dawnJumps).toBeGreaterThanOrEqual(2);
  });

  it('packs opaque DynamicGi GI/Reflections ownership bits into view subsurface_profile_meta.w', () => {
    const buf = new ArrayBuffer(512 * 4);
    const f = new Float32Array(buf);
    const u = new Uint32Array(buf);
    const baseInput = {
      camera: {
        viewProj: new Float32Array(16),
        position: [0, 1, 0],
        near: 0.1,
        far: 100,
      },
      width: 1280,
      height: 720,
      lights: [],
    } as unknown as Omit<KernelStandardFrameInput, 'objects'>;
    const expectedFlags =
      KERNEL_VIEW_DYNAMIC_GI_TRANSLUCENCY_GI_BIT |
      KERNEL_VIEW_DYNAMIC_GI_TRANSLUCENCY_SSR_BIT |
      KERNEL_VIEW_DYNAMIC_GI_OPAQUE_GI_BIT |
      KERNEL_VIEW_DYNAMIC_GI_OPAQUE_REFL_BIT;
    packStandardViewTailUniforms(
      f,
      baseInput,
      undefined,
      0.01,
      undefined,
      false,
      false,
      undefined,
      undefined,
      1,
      1,
      false,
      0,
      0,
      false,
      undefined,
      { dynamicGiTranslucencyFlags: expectedFlags },
    );
    expect(u[VIEW_UNIFORM_SUBSURFACE_PROFILE_META_U32_OFFSET + 3]).toBe(expectedFlags);
  });

  it('separates specified-equirect source selection from asset readiness and prevents fallback to physical capture or duplicate-entity mixing', () => {
    const Skylight = { name: 'Skylight' };
    const SkyboxBackground = { name: 'SkyboxBackground' };
    const Atmosphere = { name: 'Atmosphere' };
    const envSync = new KernelEnvSync({ Skylight, SkyboxBackground, Atmosphere });

    let revOk = true;
    let revVal = 1;
    let snapOk = false;
    let nextTexId = 100;
    const eqAsset = {
      kind: 'equirect',
      width: 4,
      height: 2,
      format: 'rgba32float',
      data: new Float32Array(4 * 2 * 4).fill(0.5),
    };
    const registry = {
      revision: () => (revOk ? { ok: true as const, value: revVal } : { ok: false as const }),
      snapshot: () =>
        snapOk
          ? {
              ok: true as const,
              value: {
                read: () => ({ ok: true as const, value: eqAsset }),
                dispose: () => {},
              },
            }
          : { ok: false as const },
    };
    const assets = {
      createTexture: () => ({ ok: true as const, value: nextTexId++ }),
      destroyTexture: () => {},
    } as never;
    const hostAdapter = {
      rgba16floatRenderable: false,
      getIblPmrem: () => ({
        prefilterEnvironmentCubemapRgb32f,
        iblPrefilterPmremWgsl,
      }),
      installKernelFeature: () => ({ ok: true as const, value: undefined }),
      setFeatureEnabled: () => true,
    } as never;

    const makeWorld = (skylights: readonly Record<string, unknown>[], withAtmo = true) => ({
      assets: registry,
      query: (spec: { readonly read: readonly unknown[] }) => ({
        ok: true as const,
        value: {
          forEach: (
            fn: (row: {
              readonly entity: number;
              get(c: unknown): Record<string, unknown>;
            }) => void,
          ) => {
            if (spec.read[0] === Skylight) {
              for (let idx = 0; idx < skylights.length; idx++) {
                const s = skylights[idx];
                if (s !== undefined) fn({ entity: idx + 1, get: () => s });
              }
            } else if (spec.read[0] === Atmosphere && withAtmo) {
              fn({ entity: 99, get: () => ({}) });
            }
          },
        },
      }),
    });

    const syncIblCalls: boolean[] = [];
    const fakeSuite = Object.create(
      KernelRenderFeatureSuite.prototype,
    ) as KernelRenderFeatureSuite & {
      atmosphere: {
        syncIbl: (
          active: boolean,
          sig?: string,
        ) => {
          binding?: { textureId: number; mipCount: number };
          needsEnable: boolean;
        };
      };
      dynamicGiActive: boolean;
      renderer: { setFeatureEnabled: () => void };
    };
    fakeSuite.dynamicGiActive = true;
    fakeSuite.renderer = { setFeatureEnabled: () => {} } as never;
    fakeSuite.atmosphere = {
      syncIbl: (active: boolean) => {
        syncIblCalls.push(active);
        return active
          ? { binding: { textureId: 999, mipCount: 5 }, needsEnable: false }
          : { binding: undefined, needsEnable: false };
      },
    };
    for (const active of [false, true]) {
      fakeSuite.dynamicGiActive = active;
      const noLight = envSync.sync(makeWorld([]), assets, hostAdapter);
      expect(fakeSuite.syncPhysicalSkyIbl(noLight, true, 'sky').envCubeTextureId).toBeUndefined();
      expect(syncIblCalls.at(-1)).toBe(false);
    }
    const physical = envSync.sync(
      makeWorld([{ intensity: 0.25, color: [0.2, 0.5, 1] }]),
      assets,
      hostAdapter,
    );
    expect(fakeSuite.syncPhysicalSkyIbl(physical, true, 'sky')).toMatchObject({
      envCubeSource: 'physical-atmosphere',
      envCubeTextureId: 999,
      envCubeIntensity: 0.25,
      envCubeTint: [0.2, 0.5, 1],
    });
    expect(fakeSuite.syncPhysicalSkyIbl(physical, false, 'sky').envCubeTextureId).toBeUndefined();
    const solid = (data: Record<string, unknown>) =>
      envSync.selectSkylight(makeWorld([data], false));
    const color = [0.005, 0.01, 0.022];
    expect(solid({}).skylight).toMatchObject({ skyColor: [1, 1, 1], intensity: 1 });
    // Unrecognized values from a pre-migration row cannot add light or re-enable intensity zero.
    const old = { color, ambientIrradiance: [1, 1, 1] };
    expect(solid({ ...old, intensity: 0 }).skylight.intensity).toBe(0);
    expect(solid({ ...old, intensity: 1 }).skylight.skyColor).toEqual(color);
    expect(solid({ color, intensity: 0.25 }).skylight).toEqual({
      skyColor: color,
      groundColor: color,
      intensity: 0.25,
    });
    expect(envSync.selectSkylight(makeWorld([], false)).skylight.intensity).toBe(0);
    for (const withAtmosphere of [false, true]) {
      const image = envSync.selectSkylight(makeWorld([{ equirect: 7, ...old }], withAtmosphere));
      expect(image.diagnostics.source).toBe('specified-equirect');
      expect(image.skylight.intensity).toBe(0);
    }
    expect(envSync.selectSkylight(makeWorld([old])).skylight.intensity).toBe(0);

    // 1) Cold load failure: source remains specified-equirect, status=pending, NEVER requests physical capture!
    const coldRaw = envSync.sync(makeWorld([{ equirect: 7, intensity: 1 }]), assets, hostAdapter);
    expect(coldRaw.envCubeSource).toBe('specified-equirect');
    expect(coldRaw.envCubeTextureId).toBeUndefined();
    expect(coldRaw.skylightDiagnostics?.status).toBe('pending');
    const coldBound = fakeSuite.syncPhysicalSkyIbl(coldRaw, true, 'atmo-sig');
    expect(syncIblCalls.at(-1)).toBe(false);
    expect(coldBound.envCubeTextureId).toBeUndefined();

    // 2) Asset ready: binds specified equirect cubemap, status=ready, preserves Skylight.color tint, NEVER requests physical capture.
    snapOk = true;
    const readyRaw = envSync.sync(
      makeWorld([{ equirect: 7, intensity: 1, color: [1.1, 0.9, 0.7] }]),
      assets,
      hostAdapter,
    );
    expect(readyRaw.envCubeSource).toBe('specified-equirect');
    expect(readyRaw.envCubeTextureId).toBeDefined();
    expect(readyRaw.envCubeTint).toEqual([1.1, 0.9, 0.7]);
    expect(readyRaw.skylightDiagnostics?.status).toBe('ready');
    const readyTex = readyRaw.envCubeTextureId;

    // 2b) Generated equirect (GPU studio environment): preserves default 128x128 cubemap with 6 mips and carries envCubeTint.
    const createdDescs: {
      width: number;
      height: number;
      mipLevelCount?: number;
      label?: string;
    }[] = [];
    const genAssets = {
      createTexture: (desc: {
        width: number;
        height: number;
        mipLevelCount?: number;
        label?: string;
      }) => {
        createdDescs.push(desc);
        return { ok: true as const, value: nextTexId++ };
      },
      destroyTexture: () => {},
    } as never;
    const genHost = {
      rgba16floatRenderable: true,
      resolveGeneratedTexture: () => ({ textureId: 777, revision: 3, width: 512, height: 256 }),
      installKernelFeature: () => ({ ok: true as const, value: undefined }),
      setFeatureEnabled: () => true,
    } as never;
    const genRegistry = {
      revision: () => ({ ok: true as const, value: 3 }),
      snapshot: () => ({ ok: false as const }),
    };
    const genWorld = {
      ...makeWorld([{ generatedEquirect: 9, intensity: 1.5, color: [0.85, 0.95, 1.05] }]),
      assets: genRegistry,
    };
    const genEnvSync = new KernelEnvSync({ Skylight, SkyboxBackground, Atmosphere });
    const genBinding = genEnvSync.sync(genWorld, genAssets, genHost);
    expect(genBinding.envCubeSource).toBe('specified-equirect');
    expect(genBinding.envCubeMipCount).toBe(6);
    expect(genBinding.envCubeTint).toEqual([0.85, 0.95, 1.05]);
    const cubeDesc = createdDescs.find((d) => d.label === 'ecs.env-gen-pmrem.9');
    expect(cubeDesc).toMatchObject({ width: 128, height: 128, mipLevelCount: 6 });

    // 3) Hot update read failure on rev=2: retains last valid cached cube (status=stale-fallback).
    revVal = 2;
    snapOk = false;
    const staleRaw = envSync.sync(makeWorld([{ equirect: 7, intensity: 1 }]), assets, hostAdapter);
    expect(staleRaw.envCubeSource).toBe('specified-equirect');
    expect(staleRaw.envCubeTextureId).toBe(readyTex);
    expect(staleRaw.skylightDiagnostics?.status).toBe('stale-fallback');

    // The same numeric handle is unrelated after switching asset registries.
    const nextWorld = { ...makeWorld([{ equirect: 7, intensity: 1 }]), assets: { ...registry } };
    const other = envSync.sync(nextWorld, assets, hostAdapter);
    expect(other.envCubeTextureId).toBeUndefined();
    expect(other.skylightDiagnostics?.status).toBe('pending');

    // 4) Revision query failure: returns zero (status=failed), NEVER falls back to physical capture!
    revOk = false;
    const failRaw = envSync.sync(makeWorld([{ equirect: 7, intensity: 1 }]), assets, hostAdapter);
    expect(failRaw.envCubeSource).toBe('specified-equirect');
    expect(failRaw.envCubeTextureId).toBeUndefined();
    expect(failRaw.skylightDiagnostics?.status).toBe('failed');
    const failBound = fakeSuite.syncPhysicalSkyIbl(failRaw, true, 'atmo-sig');
    expect(syncIblCalls.at(-1)).toBe(false);
    expect(failBound.envCubeTextureId).toBeUndefined();

    // 5) Two Skylight entities (#1 intensity 0.25 no-map, #2 intensity 3 with-map): selects ONLY #1 and flags duplicate!
    revOk = true;
    snapOk = true;
    const dupRaw = envSync.sync(
      makeWorld([{ intensity: 0.25 }, { equirect: 7, intensity: 3 }]),
      assets,
      hostAdapter,
    );
    expect(dupRaw.envCubeSource).toBe('physical-atmosphere');
    expect(dupRaw.envCubeTextureId).toBeUndefined();
    expect(dupRaw.skylightDiagnostics?.entityKey).toBe(1);
    expect(dupRaw.skylightDiagnostics?.duplicateEntityCount).toBe(1);
  });

  it('keeps fixed specified-equirect history independent of background sun rotation', () => {
    // Fixed specified equirect with rotating background sun (no directional light): NEVER triggers skylight jump!
    const tracker = new DynamicGiGlobalLightingTracker();
    const eqAtmo = (elevDeg: number): KernelStandardPipelineFrame => {
      const er = (elevDeg * Math.PI) / 180;
      return makePipelineFrame([], {
        atmosphereAerial: { ...DEFAULT_ATMO, sunDirection: [0, Math.sin(er), -Math.cos(er)] },
        envCubeTextureId: 20,
        envCubeSource: 'specified-equirect',
        envCubeIntensity: 1.0,
      });
    };
    const f0 = tracker.prepareFrame(eqAtmo(90), undefined, undefined);
    expect(f0.globalLightingJustChanged).toBe(false);
    tracker.commitSubmitted();
    const f1 = tracker.prepareFrame(eqAtmo(-90), undefined, undefined);
    expect(f1.globalLightingJustChanged).toBe(false);
    expect(f1.globalLightingEpoch).toBe(f0.globalLightingEpoch);
  });
  it('shares the scene decision between DynamicGi ray misses and history with a profile override', () => {
    const tracker = new DynamicGiGlobalLightingTracker();
    const direct = makePipelineFrame([]);
    const disabled = { ...direct, skylight: { skyColor: [0, 0, 0] as const, intensity: 0 } };
    const profile = [0.9, 0.3, 0.1] as const;
    tracker.prepareFrame(disabled, undefined, undefined);
    tracker.commitSubmitted();
    const off = tracker.prepareFrame(disabled, profile, 1);
    expect(off.globalLightingJustChanged).toBe(false);
    expect(off.missSky).toEqual([0, 0, 0, 0]);
    tracker.commitSubmitted();
    for (const envCubeSource of ['specified-equirect', 'physical-atmosphere'] as const) {
      const unbound = tracker.prepareFrame({ ...direct, envCubeSource }, profile, 1);
      expect(unbound.missSky).toEqual([0, 0, 0, 0]);
      expect(unbound.globalLightingJustChanged).toBe(false);
      tracker.commitSubmitted();
    }
    const legacy = {
      ...direct,
      skylight: { skyColor: [0.1, 0.2, 0.3] as const, intensity: 2 },
    };
    expect(tracker.prepareFrame(legacy, profile, 1).missSky).toEqual([0.1, 0.2, 0.3, 2]);
    tracker.discardPrepared();
    const custom = tracker.prepareFrame(direct, profile, 1);
    expect(custom.missSky).toEqual([...profile, 1]);
    expect(custom.globalLightingJustChanged).toBe(true);
  });

  it('detects a large physical color change at unchanged peak only on submitted samples', () => {
    const tracker = new DynamicGiGlobalLightingTracker();
    const sample = (r: number, g: number) => {
      const frame = {
        ...makePipelineFrame([], {
          envCubeTextureId: 9,
          envCubeSource: 'physical-atmosphere',
          envCubeIntensity: 1,
        }),
        envCubeTint: [r, g, 1] as const,
      };
      return tracker.prepareFrame(frame, undefined, undefined);
    };
    const initial = sample(1, 1);
    tracker.commitSubmitted();
    expect(sample(0.99, 0.98).globalLightingJustChanged).toBe(false);
    tracker.commitSubmitted();
    expect(sample(0.1, 0.5).globalLightingJustChanged).toBe(true);
    tracker.discardPrepared();
    expect(sample(0.1, 0.5).globalLightingEpoch).toBe(initial.globalLightingEpoch + 1);
    tracker.commitSubmitted();
    expect(sample(0.1, 0.5).globalLightingJustChanged).toBe(false);
    tracker.commitSubmitted();
    expect(sample(1, 1).globalLightingJustChanged).toBe(true);
  });

  it('tracks spatially scoped local-light dirty spheres, sweep milestones, and commit/discard without static triggers', () => {
    const tracker = new DynamicGiGlobalLightingTracker();
    const pointAt = (x: number, intensity = 30) =>
      makePipelineFrame([
        makeLight({
          id: 7,
          kind: 'point',
          position: [x, 2, -2],
          color: [1, 0.7, 0.4],
          intensity,
          range: 6,
          castShadow: true,
        }),
      ]);

    // Frame 0: initial steady point light establishes baseline with zero local dirty sphere.
    const s0 = tracker.prepareFrame(pointAt(-2), undefined, undefined, 0, 1);
    expect(s0.localLightJustChanged).toBe(false);
    expect(s0.localChangeScFrame).toBe(0);
    expect(s0.localDirtySphere[3]).toBe(0);
    tracker.commitSubmitted();

    // Frame 1: unchanged static point light produces zero local trigger.
    const sStatic = tracker.prepareFrame(pointAt(-2), undefined, undefined, 1, 2);
    expect(sStatic.localLightJustChanged).toBe(false);
    expect(sStatic.localDirtySphere[3]).toBe(0);
    tracker.commitSubmitted();

    // Move point light (-2 -> +2): discard must NOT lose the pending change on retry!
    const sMoveDiscard = tracker.prepareFrame(pointAt(2), undefined, undefined, 2, 3);
    expect(sMoveDiscard.localLightJustChanged).toBe(true);
    expect(sMoveDiscard.localChangeScFrame).toBe(3);
    expect(sMoveDiscard.localRadSweepScFrame).toBe(3);
    expect(sMoveDiscard.localFastUpdateAmount).toBeGreaterThan(0);
    // Bounding sphere covers both old (-2,2,-2) and new (+2,2,-2) positions plus bounce margin.
    expect(sMoveDiscard.localDirtySphere[0]).toBeCloseTo(0, 3);
    expect(sMoveDiscard.localDirtySphere[3]).toBeGreaterThan(8.5);
    tracker.discardPrepared();

    const sMoveCommit = tracker.prepareFrame(pointAt(2), undefined, undefined, 2, 3);
    expect(sMoveCommit.localLightJustChanged).toBe(true);
    expect(sMoveCommit.localChangeScFrame).toBe(3);
    tracker.commitSubmitted();

    // Subsequent steady frames advance Radiosity sweep milestones at T+6, T+16, T+28 and decay fast update tail.
    let radMilestones = 0;
    let prevRad = sMoveCommit.localRadSweepScFrame;
    for (let step = 1; step <= 32; step++) {
      const snap = tracker.prepareFrame(pointAt(2), undefined, undefined, 2 + step, 3 + step);
      expect(snap.localLightJustChanged).toBe(false);
      if (snap.localRadSweepScFrame > prevRad) {
        radMilestones++;
        prevRad = snap.localRadSweepScFrame;
      }
      if (step === 32) {
        expect(snap.localFastUpdateAmount).toBe(0);
      }
      tracker.commitSubmitted();
    }
    expect(radMilestones).toBe(3);

    // Deleting the point light triggers a scoped dirty sphere centered on its removed position.
    const sDelete = tracker.prepareFrame(makePipelineFrame([]), undefined, undefined, 40, 41);
    expect(sDelete.localLightJustChanged).toBe(true);
    expect(sDelete.localDirtySphere[0]).toBeCloseTo(2, 3);
    expect(sDelete.localDirtySphere[3]).toBeGreaterThan(6);
  });

  it('preserves temporal accumulation during smooth local-light motion while triggering decaying fast-update on discontinuous jumps', () => {
    const tracker = new DynamicGiGlobalLightingTracker();
    const pointFrame = (
      x: number,
      color: [number, number, number] = [1.0, 0.52, 0.16],
      intensity = 95,
    ) =>
      makePipelineFrame([
        makeLight({
          id: 11,
          kind: 'point',
          position: [x, 2, 0],
          color,
          intensity,
          range: 14,
          castShadow: true,
        }),
      ]);

    tracker.prepareFrame(pointFrame(-4.0), undefined, undefined, 0, 1);
    tracker.commitSubmitted();

    // Smooth continuous glide (5 cm/frame): prioritizes SC & RC inside dirty sphere
    // WITHOUT clamping Screen Probe GI temporal history or resetting Radiosity EMA.
    for (let step = 1; step <= 10; step++) {
      const snap = tracker.prepareFrame(
        pointFrame(-4.0 + step * 0.05),
        undefined,
        undefined,
        step,
        step + 1,
      );
      expect(snap.localLightJustChanged).toBe(true);
      expect(snap.localChangeScFrame).toBe(step + 1);
      expect(snap.localChangeRcFrame).toBe(step + 1);
      expect(snap.localRadSweepScFrame).toBe(0);
      expect(snap.localFastUpdateAmount).toBe(0);
      expect(snap.localDirtySphere[3]).toBeGreaterThan(14);
      tracker.commitSubmitted();
    }

    // Discontinuous instant color swap (warm -> cyan): triggers decaying localFastUpdateAmount + Radiosity sweep.
    const sSwap = tracker.prepareFrame(
      pointFrame(-3.5, [0.18, 0.72, 1.0]),
      undefined,
      undefined,
      11,
      12,
    );
    expect(sSwap.localLightJustChanged).toBe(true);
    expect(sSwap.localRadSweepScFrame).toBe(12);
    expect(sSwap.localFastUpdateAmount).toBeCloseTo(0.85, 5);
    tracker.commitSubmitted();

    // Fast-update tail holds peak responsiveness across the 6-frame SC Direct + RC + Radiosity
    // landing plateau (T+0..T+6), then decays smoothly to 0 across T+7..T+18.
    let prevFast = sSwap.localFastUpdateAmount;
    for (let step = 1; step <= 20; step++) {
      const snap = tracker.prepareFrame(
        pointFrame(-3.5, [0.18, 0.72, 1.0]),
        undefined,
        undefined,
        11 + step,
        12 + step,
      );
      expect(snap.localFastUpdateAmount).toBeLessThanOrEqual(prevFast);
      if (step <= 6) {
        expect(snap.localFastUpdateAmount).toBeCloseTo(0.85, 5);
      } else if (step <= 18) {
        expect(snap.localFastUpdateAmount).toBeLessThan(prevFast);
        expect(snap.localFastUpdateAmount).toBeGreaterThan(0);
      } else {
        expect(snap.localFastUpdateAmount).toBe(0);
      }
      prevFast = snap.localFastUpdateAmount;
      tracker.commitSubmitted();
    }

    // Deleting a point light triggers a discontinuous jump that keeps full fast-update plateau
    // through T+6 while SC Direct/Radiosity and Sparse RC purge stale light.
    const sDel0 = tracker.prepareFrame(makePipelineFrame([]), undefined, undefined, 40, 41);
    expect(sDel0.localLightJustChanged).toBe(true);
    expect(sDel0.localRadSweepScFrame).toBe(41);
    expect(sDel0.localFastUpdateAmount).toBeCloseTo(0.85, 5);
    tracker.commitSubmitted();
    for (let step = 1; step <= 6; step++) {
      const snap = tracker.prepareFrame(
        makePipelineFrame([]),
        undefined,
        undefined,
        40 + step,
        41 + step,
      );
      expect(snap.localFastUpdateAmount).toBeCloseTo(0.85, 5);
      tracker.commitSubmitted();
    }
  });
});
