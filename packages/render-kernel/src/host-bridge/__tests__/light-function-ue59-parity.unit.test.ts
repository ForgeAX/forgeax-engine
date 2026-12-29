import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LIGHT_FUNCTION_ATLAS_SETTINGS,
  LIGHT_FUNCTION_ATLAS_MAX_ATLAS_RESOLUTION,
  LIGHT_FUNCTION_ATLAS_SLOT_RESOLUTION_MIN,
  normalizeLightFunctionAtlasSettings,
} from '../contracts/camera-and-components.js';
import {
  clampLightFunctionSlotResolution,
  LIGHT_FUNCTION_BAKE_FLAG_SUPERSAMPLE,
  LIGHT_FUNCTION_INFO_FLAG_DEFERRED_SCREEN_SPACE,
  LIGHT_FUNCTION_INFO_STRIDE_FLOATS,
  LightFunctionAtlasAllocator,
  type LightFunctionAtlasCandidate,
  packLightFunctionBakeUniforms,
  packLightFunctionInfoBuffer,
} from '../light-function-atlas-allocator.js';
import {
  computeLightFunctionFadeFraction,
  computeLightScreenScissor,
  invertMat4Into,
} from '../light-function-screen.js';

function makePerspectiveWebGpu(
  fovRad: number,
  aspect: number,
  near: number,
  far: number,
): Float32Array {
  const f = 1 / Math.tan(fovRad * 0.5);
  const m = new Float32Array(16);
  // Reverse-Z WebGPU projection matching ForgeaX cameras (looking down -Z).
  m[0] = f / aspect;
  m[5] = f;
  m[10] = near / (far - near);
  m[11] = -1;
  m[14] = (far * near) / (far - near);
  return m;
}

function makeCandidate(
  id: number,
  overrides: Partial<LightFunctionAtlasCandidate> & {
    readonly atlasCompatible?: boolean;
    readonly materialHandle?: number;
  } = {},
): LightFunctionAtlasCandidate {
  const mat = overrides.materialHandle ?? id;
  return {
    entityKey: id,
    kind: overrides.kind ?? 'point',
    position: overrides.position ?? [0, 0, -5],
    direction: overrides.direction ?? [0, 0, -1],
    range: overrides.range ?? 10,
    lightFunction: {
      materialHandle: mat,
      materialInstanceId: mat,
      ...(overrides.atlasCompatible === false ? { atlasCompatible: false } : {}),
      scale: [1, 1, 1],
      fadeDistance: 100,
      disabledBrightness: 0.25,
      uvMode: 'clamp',
      anchor: [0, 0, 0],
      rollDeg: 0,
      rectConeAngleDeg: 0,
    },
  };
}

describe('UE 5.9 Light Function Path B + Path A parity', () => {
  it('uncaps slotResolution per UE GetLightFunctionAtlasSetup and clamps by platform maxTextureDimension2D and 32K ceiling', () => {
    expect(DEFAULT_LIGHT_FUNCTION_ATLAS_SETTINGS.slotResolution).toBe(256);
    expect(DEFAULT_LIGHT_FUNCTION_ATLAS_SETTINGS.supersample).toBe(true);

    const s512 = normalizeLightFunctionAtlasSettings({ slotResolution: 512, edgeSize: 4 });
    expect(s512.slotResolution).toBe(512);
    expect(s512.supersample).toBe(true);
    expect(s512.deferredUsesAtlas).toBe(true);

    const s1024 = normalizeLightFunctionAtlasSettings({
      slotResolution: 1024,
      edgeSize: 4,
      supersample: false,
      deferredUsesAtlas: false,
    });
    expect(s1024.slotResolution).toBe(1024);
    expect(s1024.supersample).toBe(false);
    expect(s1024.deferredUsesAtlas).toBe(false);

    // Below 32 clamps to UE minimum 32.
    expect(clampLightFunctionSlotResolution(16, 4, 8192)).toBe(
      LIGHT_FUNCTION_ATLAS_SLOT_RESOLUTION_MIN,
    );
    // Clamped by maxTextureDimension2D / edgeSize (8192 / 16 = 512).
    expect(clampLightFunctionSlotResolution(2048, 16, 8192)).toBe(512);
    // Clamped by 32768 u16 half-texel ceiling even on 64K-capable GPUs.
    expect(clampLightFunctionSlotResolution(16384, 4, 65536)).toBe(
      LIGHT_FUNCTION_ATLAS_MAX_ATLAS_RESOLUTION / 4,
    );
  });

  it('packs UE 5.9 4x supersample flag into texelSizeTimeFlags.w bit 8 without shifting formatFlags', () => {
    const slot = {
      slotIndex: 0,
      gridX: 0,
      gridY: 0,
      originX: 0,
      originY: 0,
      slotResolution: 512,
      materialHandle: 1,
      materialInstanceId: 1,
      primaryEntityKey: 1,
    };
    const plain = packLightFunctionBakeUniforms([slot], 1.5, 2, undefined, false);
    const plainWords = new Uint32Array(plain.floats.buffer);
    expect(plainWords[7]).toBe(2);

    const ss = packLightFunctionBakeUniforms([slot], 1.5, 2, undefined, true);
    const ssWords = new Uint32Array(ss.floats.buffer);
    expect(ssWords[7]).toBe(2 | LIGHT_FUNCTION_BAKE_FLAG_SUPERSAMPLE);
    expect(ss.floats[4]).toBeCloseTo(1 / 512, 7);
  });

  it('computes UE GetLightFunctionFadeFraction and conservative screen scissor rects accurately', () => {
    const proj = makePerspectiveWebGpu(Math.PI / 3, 16 / 9, 0.1, 200);
    // Close large light -> fadeFraction = 1.
    expect(computeLightFunctionFadeFraction(proj, proj, 1280, 720, [0, 0, -5], 4)).toBe(1);
    // Distant tiny light -> faded out below 1/256.
    expect(computeLightFunctionFadeFraction(proj, proj, 1280, 720, [0, 0, -100], 0.5)).toBe(0);
    // Mid-distance light -> smooth partial fade in (0, 1).
    const mid = computeLightFunctionFadeFraction(proj, proj, 1280, 720, [0, 0, -40], 2.5);
    expect(mid).toBeGreaterThan(0);
    expect(mid).toBeLessThan(1);

    // Camera inside light radius -> full viewport scissor.
    expect(computeLightScreenScissor(proj, [0, 0, 0], 1280, 720, [0, 0, -2], 5)).toEqual({
      x: 0,
      y: 0,
      width: 1280,
      height: 720,
    });
    // Localized light strictly in front -> strict sub-rect covering center.
    const sub = computeLightScreenScissor(proj, [0, 0, 0], 1280, 720, [0, 0, -20], 2);
    expect(sub.x).toBeGreaterThan(400);
    expect(sub.y).toBeGreaterThan(150);
    expect(sub.width).toBeGreaterThan(50);
    expect(sub.width).toBeLessThan(500);
    // Light strictly off to the far right -> empty scissor.
    const off = computeLightScreenScissor(proj, [0, 0, 0], 1280, 720, [50, 0, -10], 1);
    expect(off.width).toBe(0);
    expect(off.height).toBe(0);

    // Matrix inversion sanity check.
    const inv = new Float32Array(16);
    expect(invertMat4Into(proj, inv)).toBe(true);
    // proj * inv * [0, 0, 0.5, 1] should round-trip.
    const rx = (proj[0] ?? 0) * (inv[0] ?? 0);
    expect(rx).toBeCloseTo(1, 5);
  });

  it('routes Deferred lights to Path A on deferredUsesAtlas=false, atlasCompatible=false, and Atlas eviction while setting 0x8000 skip bits', () => {
    const allocator = new LightFunctionAtlasAllocator();
    const proj = makePerspectiveWebGpu(Math.PI / 3, 16 / 9, 0.1, 200);
    const screenView = { viewProj: proj, proj, width: 1280, height: 720 };

    // 1. deferredUsesAtlas = false: routes Atlas-compatible light to Path A while keeping Path B slot for non-deferred.
    const planPathA = allocator.planFrame({
      settings: normalizeLightFunctionAtlasSettings({
        ...DEFAULT_LIGHT_FUNCTION_ATLAS_SETTINGS,
        deferredUsesAtlas: false,
      }),
      extendedLightingAvailable: true,
      deferredScreenSpaceAvailable: true,
      screenView,
      cameraPosition: [0, 0, 0],
      candidates: [makeCandidate(10)],
    });
    expect(planPathA.slotsToBake).toHaveLength(1);
    expect(planPathA.screenSpaceLights).toHaveLength(1);
    expect(planPathA.stats.screenSpaceCount).toBe(1);

    const packed = packLightFunctionInfoBuffer(planPathA.lightRecords, undefined, {
      slotByLight: new Map([[10, 1]]),
      lightCount: 1,
      uvScale: planPathA.uvScale,
      formatFlags: planPathA.formatFlags,
      screenSpaceEntityKeys: new Set([10]),
    });
    expect(packed.floats[2]).toBe(1);
    const packedWords = new Uint32Array(packed.floats.buffer);
    expect(
      ((packedWords[LIGHT_FUNCTION_INFO_STRIDE_FLOATS + 1] ?? 0) &
        LIGHT_FUNCTION_INFO_FLAG_DEFERRED_SCREEN_SPACE) !==
        0,
    ).toBe(true);

    // 2. atlasCompatible = false: allocates 0 Atlas slots and routes directly to Path A on Deferred.
    const planIncompat = allocator.planFrame({
      settings: DEFAULT_LIGHT_FUNCTION_ATLAS_SETTINGS,
      extendedLightingAvailable: true,
      deferredScreenSpaceAvailable: true,
      screenView,
      cameraPosition: [0, 0, 0],
      candidates: [makeCandidate(20, { atlasCompatible: false })],
    });
    expect(planIncompat.slotsToBake).toHaveLength(0);
    expect(planIncompat.screenSpaceLights).toHaveLength(1);
    expect(planIncompat.fallbackBrightnessByEntity.size).toBe(0);

    // 3. Evicted lights on Deferred still report evictedCount for Atlas telemetry AND fall back to Path A.
    const fiveUnique = [1, 2, 3, 4, 5].map((id) => makeCandidate(id, { materialHandle: id }));
    const planEvicted = allocator.planFrame({
      settings: normalizeLightFunctionAtlasSettings({ edgeSize: 2, deferredUsesAtlas: true }),
      extendedLightingAvailable: true,
      deferredScreenSpaceAvailable: true,
      screenView,
      cameraPosition: [0, 0, 0],
      candidates: fiveUnique,
    });
    expect(planEvicted.stats.uniqueSlots).toBe(4);
    expect(planEvicted.stats.evictedCount).toBe(1);
    expect(planEvicted.screenSpaceLights).toHaveLength(1);
    expect(planEvicted.fallbackBrightnessByEntity.size).toBe(0);
  });
});
