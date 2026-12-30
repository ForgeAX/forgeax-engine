import { describe, expect, it } from 'vitest';
import {
  ANTIALIAS_FXAA,
  ANTIALIAS_MSAA,
  ANTIALIAS_MSAA_FXAA,
  ANTIALIAS_NONE,
  ANTIALIAS_SMAA,
  ANTIALIAS_TAA,
  ANTIALIAS_TEMPORAL_UPSCALER,
  KernelAutowireSync,
  ok,
} from '../index.js';
import {
  packSmaaParams,
  resolveSmaaPreset,
  SMAA_DEFAULT_EDGE_MODE,
  SMAA_DEFAULT_QUALITY,
  SMAA_PARAMS_UBO_FLOATS,
} from '../pipeline/features/smaa-feature.js';
import {
  buildSmaaLookupData,
  computeSmaaDiagArea,
  computeSmaaOrthoArea,
  SMAA_AREA_HEIGHT,
  SMAA_AREA_WIDTH,
  SMAA_SEARCH_HEIGHT,
  SMAA_SEARCH_WIDTH,
} from '../pipeline/features/smaa-lut.js';

function readAreaRg(area: Uint8Array, tx: number, ty: number): readonly [number, number] {
  const idx = (ty * SMAA_AREA_WIDTH + tx) * 2;
  return [area[idx] ?? 0, area[idx + 1] ?? 0];
}

function lookupSearchLength(
  search: Uint8Array,
  ex32: number,
  ey32: number,
  rightHalf: boolean,
): number {
  const tx = (rightHalf ? 33 : 0) + ex32;
  const ty = 32 - ey32;
  if (tx < 0 || tx >= SMAA_SEARCH_WIDTH || ty < 0 || ty >= SMAA_SEARCH_HEIGHT) return 0;
  const raw = search[ty * SMAA_SEARCH_WIDTH + tx] ?? 0;
  return (raw / 255) * (255 / 127);
}

describe('SMAA LUTs, presets, and enum alignment', () => {
  it('aligns ANTIALIAS_* constants 1:1 with EAntiAliasingMethod', () => {
    expect(ANTIALIAS_NONE).toBe(0);
    expect(ANTIALIAS_FXAA).toBe(1);
    expect(ANTIALIAS_TAA).toBe(2);
    expect(ANTIALIAS_MSAA).toBe(3);
    expect(ANTIALIAS_TEMPORAL_UPSCALER).toBe(4);
    expect(ANTIALIAS_SMAA).toBe(5);
    expect(ANTIALIAS_MSAA_FXAA).toBe(6);
  });

  it('builds exact 160x560 RG8 AreaTex and 64x16 R8 SearchTex', () => {
    const lut = buildSmaaLookupData();
    expect(lut.area.byteLength).toBe(SMAA_AREA_WIDTH * SMAA_AREA_HEIGHT * 2);
    expect(lut.search.byteLength).toBe(SMAA_SEARCH_WIDTH * SMAA_SEARCH_HEIGHT);

    // Orthogonal AreaTex left half (x in [0..79], subpixel row 0 = offset 0.0):
    // Matches Jimenez SMAA v2.8 exact byte values:
    //   tile (0,1) at (ix=0,1,2,3, iy=0) -> (0,31), (0,63), (0,102), (0,114)
    expect(readAreaRg(lut.area, 0 * 16 + 0, 1 * 16 + 0)).toEqual([0, 31]);
    expect(readAreaRg(lut.area, 0 * 16 + 1, 1 * 16 + 0)).toEqual([0, 63]);
    expect(readAreaRg(lut.area, 0 * 16 + 2, 1 * 16 + 0)).toEqual([0, 102]);
    expect(readAreaRg(lut.area, 0 * 16 + 3, 1 * 16 + 0)).toEqual([0, 114]);

    //   tile (0,3) symmetric bottom channel: (31,0), (63,0), (102,0), (114,0)
    expect(readAreaRg(lut.area, 0 * 16 + 0, 3 * 16 + 0)).toEqual([31, 0]);
    expect(readAreaRg(lut.area, 0 * 16 + 2, 3 * 16 + 0)).toEqual([102, 0]);

    //   tile (1,3) diagonal Z-crossing: (31,31), (10,10), (3,3), (1,1)
    expect(readAreaRg(lut.area, 1 * 16 + 0, 3 * 16 + 0)).toEqual([31, 31]);
    expect(readAreaRg(lut.area, 1 * 16 + 1, 3 * 16 + 1)).toEqual([10, 10]);
    expect(readAreaRg(lut.area, 1 * 16 + 2, 3 * 16 + 2)).toEqual([3, 3]);
    expect(readAreaRg(lut.area, 1 * 16 + 3, 3 * 16 + 3)).toEqual([1, 1]);

    //   tile (4,4) U-crossing -> (0,0)
    expect(readAreaRg(lut.area, 4 * 16 + 0, 4 * 16 + 0)).toEqual([0, 0]);

    // Subpixel offset row 1 (offset = -0.25) differs from row 0 on active orthogonal tiles
    expect(readAreaRg(lut.area, 0 * 16 + 1, 80 + 1 * 16 + 0)).not.toEqual(
      readAreaRg(lut.area, 0 * 16 + 1, 1 * 16 + 0),
    );

    // Diagonal AreaTex right half (x in [80..159], 4x4 tiles of 20x20, subpixel row 0):
    //   (e1=0, e2=0) pure 45-degree diagonal -> symmetric ~0.125 (31/255) on both channels
    expect(readAreaRg(lut.area, 80 + 0 * 20 + 3, 0 * 20 + 3)).toEqual([31, 31]);
    //   (e1=1, e2=2) lower diagonal v = u - 1 -> R = 0.5 (127), G = 0
    expect(readAreaRg(lut.area, 80 + 1 * 20 + 4, 2 * 20 + 4)).toEqual([127, 0]);
    //   (e1=2, e2=1) upper diagonal v = u -> R = 0, G = 0.5 (127)
    expect(readAreaRg(lut.area, 80 + 2 * 20 + 4, 1 * 20 + 4)).toEqual([0, 127]);
    //   (e1=1, e2=1) ramp from R-dominant at left=0 to G-dominant at right=0
    const rampLeft = readAreaRg(lut.area, 80 + 1 * 20 + 0, 1 * 20 + 5);
    const rampRight = readAreaRg(lut.area, 80 + 1 * 20 + 5, 1 * 20 + 0);
    expect(rampLeft[0]).toBeGreaterThan(rampLeft[1]);
    expect(rampRight[1]).toBeGreaterThan(rampRight[0]);

    // Direct math check on computeSmaaOrthoArea & computeSmaaDiagArea
    expect(computeSmaaOrthoArea(0, 1, 4, 0, 0)[1]).toBeCloseTo(0.4, 6);
    expect(computeSmaaDiagArea(0, 0, 2, 2, 0, 0)).toEqual([0.125, 0.125]);
    expect(computeSmaaDiagArea(1, 2, 2, 2, 0, 0)).toEqual([0.5, 0]);
    expect(computeSmaaDiagArea(2, 1, 2, 2, 0, 0)).toEqual([0, 0.5]);

    // SearchTex 64x16 exact 0 / 1 / 2 step adjustment recovery via (255/127):
    // Both near & far pixels active (ey = 21 + 7 = 28 or 32), zero crossing edges (ex = 0):
    expect(lookupSearchLength(lut.search, 0, 28, false)).toBeCloseTo(2.0, 5);
    expect(lookupSearchLength(lut.search, 0, 32, false)).toBeCloseTo(2.0, 5);
    expect(lookupSearchLength(lut.search, 0, 28, true)).toBeCloseTo(2.0, 5);
    // Near pixel active only (ey = 21), zero crossing edges -> 1 for both left and right
    expect(lookupSearchLength(lut.search, 0, 21, false)).toBeCloseTo(1.0, 5);
    expect(lookupSearchLength(lut.search, 0, 21, true)).toBeCloseTo(1.0, 5);
    // Crossing edge at near pixel (ex = 21): left stops at near pixel (1), right stops before near pixel (0)
    expect(lookupSearchLength(lut.search, 21, 28, false)).toBeCloseTo(1.0, 5);
    expect(lookupSearchLength(lut.search, 21, 28, true)).toBeCloseTo(0.0, 5);
    // Near pixel inactive (ey = 7 -> ty = 25 out of 16-row packed height) -> 0
    expect(lookupSearchLength(lut.search, 0, 7, false)).toBe(0);
    expect(lookupSearchLength(lut.search, 0, 7, true)).toBe(0);
  });

  it('resolves all 4 SMAA quality presets and packs the 64-byte UBO', () => {
    expect(resolveSmaaPreset('low')).toMatchObject({
      quality: 0,
      threshold: 0.15,
      maxSearchSteps: 4,
      enableDiag: false,
      enableCorner: false,
    });
    expect(resolveSmaaPreset('medium')).toMatchObject({
      quality: 1,
      threshold: 0.1,
      maxSearchSteps: 8,
      enableDiag: false,
      enableCorner: false,
    });
    expect(resolveSmaaPreset(undefined)).toMatchObject({
      quality: 2,
      threshold: 0.1,
      maxSearchSteps: 16,
      maxSearchStepsDiag: 8,
      cornerRounding: 25,
      enableDiag: true,
      enableCorner: true,
    });
    expect(resolveSmaaPreset('ultra')).toMatchObject({
      quality: 3,
      threshold: 0.05,
      maxSearchSteps: 32,
      maxSearchStepsDiag: 16,
      cornerRounding: 25,
      enableDiag: true,
      enableCorner: true,
    });

    const f32 = new Float32Array(SMAA_PARAMS_UBO_FLOATS);
    packSmaaParams(f32, 1280, 720, {
      quality: SMAA_DEFAULT_QUALITY,
      edgeMode: SMAA_DEFAULT_EDGE_MODE,
      subsampleIndices: [0, 0, 0, 0],
    });
    expect(f32[0]).toBeCloseTo(1 / 1280, 7);
    expect(f32[1]).toBeCloseTo(1 / 720, 7);
    expect(f32[2]).toBe(1280);
    expect(f32[3]).toBe(720);
    expect(f32[4]).toBeCloseTo(0.1, 6);
    expect(f32[5]).toBe(16);
    expect(f32[6]).toBe(8);
    expect(f32[7]).toBeCloseTo(0.25, 6);
    expect(f32[8]).toBe(0); // Color edge mode
    expect(f32[9]).toBe(1); // Diag enabled
    expect(f32[10]).toBe(1); // Corner enabled
    expect(f32[11]).toBe(2); // Local contrast adaptation factor
  });

  it('autowires ANTIALIAS_SMAA via KernelAutowireSync enableSmaa + setFeatureEnabled', () => {
    let antialias = ANTIALIAS_SMAA;
    let smaaEnableCalls = 0;
    const enabledState = new Map<string, boolean>();

    const Camera = { name: 'Camera' };
    const sync = new KernelAutowireSync({
      AmbientOcclusion: { name: 'AO' },
      Atmosphere: { name: 'Atmo' },
      Camera,
      DirectionalLight: { name: 'Dir' },
      PointLight: { name: 'Pt' },
      SpotLight: { name: 'Sp' },
      Skylight: { name: 'Sky' },
      ScreenSpaceReflection: { name: 'Ssr' },
      VolumetricFog: { name: 'Fog' },
      Transform: { name: 'Tr' },
      GlobalTransform: { name: 'Gtr' },
      antialiasTaa: ANTIALIAS_TAA,
      antialiasTemporalUpscaler: ANTIALIAS_TEMPORAL_UPSCALER,
      antialiasSmaa: ANTIALIAS_SMAA,
      exposureAuto: 1,
      aoInherit: -1,
      getActiveCameraEntity: () => 1,
      onLightShaftError: () => {},
    });

    const mockWorld = {
      components: { resolve: () => undefined },
      get: () => ({ ok: false, value: {} }),
      query: ({ read }: { readonly read: readonly unknown[] }) => {
        if (read.includes(Camera)) {
          return {
            ok: true,
            value: {
              forEach(
                cb: (row: { entity: number; get(c: unknown): Record<string, unknown> }) => void,
              ) {
                cb({
                  entity: 1,
                  get: () => ({ antialias, exposureMode: 0, postProcessing: true, target: 0 }),
                });
              },
            },
          };
        }
        return { ok: true, value: { forEach: () => {} } };
      },
    };

    const host = {
      enableAtmosphereSky: () => ok({} as never),
      enableGtao: () => ok({} as never),
      enableSsr: () => ok({} as never),
      enableTaa: () => ok({} as never),
      enableSmaa: () => {
        smaaEnableCalls += 1;
        return ok({
          feature: { name: 'kernel.smaa', stage: 'after-tonemap', install: () => ok(undefined) },
          featureName: 'kernel.smaa',
          getParams: () => ({
            quality: 2 as const,
            edgeMode: 0 as const,
            subsampleIndices: [0, 0, 0, 0] as const,
          }),
          setParams: () => {},
          dispose: () => {},
        });
      },
      enableVolumetricFog: () => ok({} as never),
      setFeatureEnabled: (name: string, enabled: boolean) => {
        enabledState.set(name, enabled);
        return true;
      },
    };

    sync.sync(mockWorld, host);
    expect(smaaEnableCalls).toBe(1);
    expect(enabledState.get('kernel.smaa')).toBe(true);

    // Switching away from SMAA disables kernel.smaa cleanly without recreating it
    antialias = ANTIALIAS_NONE;
    sync.sync(mockWorld, host);
    expect(smaaEnableCalls).toBe(1);
    expect(enabledState.get('kernel.smaa')).toBe(false);

    // Switching back re-enables the existing SMAA feature
    antialias = ANTIALIAS_SMAA;
    sync.sync(mockWorld, host);
    expect(smaaEnableCalls).toBe(1);
    expect(enabledState.get('kernel.smaa')).toBe(true);
  });
});
