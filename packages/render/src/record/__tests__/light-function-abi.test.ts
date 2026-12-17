import { describe, expect, it } from 'vitest';
import {
  type LightFunctionAtlasBakeSlot,
  type LightFunctionAtlasLightRecord,
  LightFunctionAtlasLightType,
} from '../../prepare/light-function-atlas/types';
import {
  buildLightFunctionWorldToLight,
  f16BitsToF32,
  f32ToF16Bits,
  LIGHT_FUNCTION_BAKE_UBO_MIN_BINDING_BYTES,
  LIGHT_FUNCTION_BAKE_UBO_STRIDE_BYTES,
  LIGHT_FUNCTION_BAKE_UBO_STRIDE_FLOATS,
  LIGHT_FUNCTION_INFO_STRIDE_BYTES,
  LIGHT_FUNCTION_INFO_STRIDE_FLOATS,
  lightFunctionInfoBufferLightCapacity,
  packAtlasMinUvPair,
  packLightFunctionBakeUniforms,
  packLightFunctionInfoBuffer,
  packLightFunctionInfoParamsY,
} from '../light-function-atlas';

function transformPoint(
  m: Float32Array,
  p: readonly [number, number, number],
): [number, number, number] {
  const x = p[0];
  const y = p[1];
  const z = p[2];
  return [
    (m[0] as number) * x + (m[4] as number) * y + (m[8] as number) * z + (m[12] as number),
    (m[1] as number) * x + (m[5] as number) * y + (m[9] as number) * z + (m[13] as number),
    (m[2] as number) * x + (m[6] as number) * y + (m[10] as number) * z + (m[14] as number),
  ];
}

describe('Light Function atlas GPU ABI', () => {
  it('packs the atlas projection in RenderKernel light order with neutral holes', () => {
    const transform = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    const common = {
      lfIndex: 1,
      slotIndex: 0,
      lightType: LightFunctionAtlasLightType.SPOT,
      uvMode: 1,
      disabledBrightness: 0.25,
      minU: 0.1,
      minV: 0.2,
      tanOuter: 0.5,
      worldToLight: transform,
    } as const;
    const data = packLightFunctionInfoBuffer(
      [
        { ...common, entityKey: 9, fadeDistance: 2 },
        { ...common, entityKey: 4, fadeDistance: 8 },
      ],
      undefined,
      {
        slotByLight: new Map([
          [4, 1],
          [9, 3],
        ]),
        lightCount: 3,
        uvScale: 0.125,
        formatFlags: 2,
      },
    );
    const stride = LIGHT_FUNCTION_INFO_STRIDE_FLOATS;
    expect(data.byteLength).toBe(4 * LIGHT_FUNCTION_INFO_STRIDE_BYTES);
    expect(Array.from(data.floats.slice(0, 2))).toEqual([0.125, 2]);
    expect(data.floats[stride]).toBe(8);
    expect(data.floats.slice(stride * 2, stride * 3).every((word) => word === 0)).toBe(true);
    expect(data.floats[stride * 3]).toBe(2);
  });

  it('encodes binary16 and unorm16 pairs accurately for LightFunctionAtlasLightInfo', () => {
    for (const sample of [0, 0.125, 0.25, 0.45, 0.5, 0.75, 1.0]) {
      const bits = f32ToF16Bits(sample);
      expect(f16BitsToF32(bits)).toBeCloseTo(sample, 3);
    }

    const paramsY = packLightFunctionInfoParamsY(LightFunctionAtlasLightType.SPOT, 1, 0.45);
    expect(paramsY & 0xff).toBe(LightFunctionAtlasLightType.SPOT);
    expect((paramsY >>> 8) & 0xff).toBe(1);
    expect(f16BitsToF32(paramsY >>> 16)).toBeCloseTo(0.45, 3);

    // Half-texel inset minUv for slot (gridX=3, gridY=2) on 512x512 atlas (128px slot)
    const minU = (3 * 128 + 0.5) / 512;
    const minV = (2 * 128 + 0.5) / 512;
    const packedUv = packAtlasMinUvPair(minU, minV);
    expect((packedUv & 0xffff) / 65536).toBe(minU);
    expect(((packedUv >>> 16) & 0xffff) / 65536).toBe(minV);
  });

  it('encodes exact zero-error /65536 minUv up to 32768x32768 pow2 atlases and keeps non-pow2 shapes inside safe-zone bounds', () => {
    const slotResolutions = [64, 128, 256] as const;

    // 1. Exact zero-error round-trip for every power-of-two atlas resolution 128..32768 (UE5 parity).
    for (const atlasResolution of [128, 256, 512, 1024, 2048, 4096, 8192, 16384, 32768] as const) {
      for (const slotResolution of slotResolutions) {
        if (atlasResolution < slotResolution) continue;
        const edgeSize = atlasResolution / slotResolution;
        const uvScale = (slotResolution - 1) / atlasResolution;
        const uvScaleF32 = Math.fround(uvScale);

        for (let grid = 0; grid < edgeSize; grid += 1) {
          const origin = grid * slotResolution;
          const lo = (origin + 0.5) / atlasResolution;
          const hi = (origin + slotResolution - 0.5) / atlasResolution;

          const packed = packAtlasMinUvPair(lo, lo);
          const qU = packed & 0xffff;
          const qV = (packed >>> 16) & 0xffff;
          const unpackedU = qU / 65536;
          const unpackedF32 = Math.fround(qU * (1 / 65536));

          expect(qV).toBe(qU);
          expect(unpackedU).toBe(lo);
          expect(unpackedF32).toBe(lo);
          expect(Math.fround(unpackedF32 + uvScaleF32)).toBe(hi);
        }
      }
    }

    // 2. Strict safe-zone bounds for every non-power-of-two edgeSize (3, 5, 6, 7, 9..15).
    for (const edgeSize of [3, 5, 6, 7, 9, 10, 11, 12, 13, 14, 15] as const) {
      for (const slotResolution of slotResolutions) {
        const atlasResolution = edgeSize * slotResolution;
        const uvScale = Math.max(0, (slotResolution - 1) / atlasResolution - 2 / 65536);
        const uvScaleF32 = Math.fround(uvScale);

        for (let grid = 0; grid < edgeSize; grid += 1) {
          const origin = grid * slotResolution;
          const lo = (origin + 0.5) / atlasResolution;
          const hi = (origin + slotResolution - 0.5) / atlasResolution;

          const packed = packAtlasMinUvPair(lo, lo);
          const qU = packed & 0xffff;
          const unpackedU = qU / 65536;
          const unpackedF32 = Math.fround(qU * (1 / 65536));

          expect(unpackedU).toBeGreaterThanOrEqual(lo);
          expect(unpackedU + uvScale).toBeLessThanOrEqual(hi);
          expect(unpackedF32).toBeGreaterThanOrEqual(lo);
          expect(Math.fround(unpackedF32 + uvScaleF32)).toBeLessThanOrEqual(hi);
        }
      }
    }
  });

  it('packs 80B/light LightFunctionAtlasLightInfo SSBO with zero sentinel at index 0 and 32-light step capacity', () => {
    expect(LIGHT_FUNCTION_INFO_STRIDE_BYTES).toBe(80);
    expect(lightFunctionInfoBufferLightCapacity(0)).toBe(32);
    expect(lightFunctionInfoBufferLightCapacity(31)).toBe(32);
    expect(lightFunctionInfoBufferLightCapacity(32)).toBe(64);

    const mat = new Float32Array(16);
    buildLightFunctionWorldToLight(
      {
        kind: 'spot',
        position: [0, 4, 0],
        direction: [0, -1, 0],
        anchor: [0, 0, 0],
        scale: [4, 4, 4],
        rollDeg: 0,
      },
      mat,
    );

    const record: LightFunctionAtlasLightRecord = {
      lfIndex: 1,
      entityKey: 7,
      slotIndex: 2,
      lightType: LightFunctionAtlasLightType.SPOT,
      uvMode: 1,
      fadeDistance: 32,
      disabledBrightness: 0.5,
      minU: (2 * 128 + 0.5) / 512,
      minV: 0.5 / 512,
      tanOuter: 1.0,
      worldToLight: mat,
    };

    const packed = packLightFunctionInfoBuffer([record]);
    expect(packed.slotCount).toBe(2);
    expect(packed.byteLength).toBe(160);

    const words = new Uint32Array(packed.floats.buffer);
    // Slot 0 must be completely zeroed sentinel
    for (let i = 0; i < LIGHT_FUNCTION_INFO_STRIDE_FLOATS; i += 1) {
      expect(words[i]).toBe(0);
    }

    // Slot 1 starts at float index 20 (byte 80)
    const base = LIGHT_FUNCTION_INFO_STRIDE_FLOATS;
    expect(packed.floats[base]).toBe(32);
    expect(words[base + 1]).toBe(
      packLightFunctionInfoParamsY(LightFunctionAtlasLightType.SPOT, 1, 0.5),
    );
    expect(words[base + 2]).toBe(packAtlasMinUvPair(record.minU, record.minV));
    expect(packed.floats[base + 3]).toBeCloseTo(1.0, 5);
    expect(Array.from(packed.floats.subarray(base + 4, base + 20))).toEqual(Array.from(mat));
  });

  it('packs 256B dynamic-offset bake uniforms mapping texel centers [0..slotRes-1] strictly to [0, 1]', () => {
    expect(LIGHT_FUNCTION_BAKE_UBO_STRIDE_BYTES).toBe(256);
    expect(LIGHT_FUNCTION_BAKE_UBO_MIN_BINDING_BYTES).toBe(32);

    const slots: LightFunctionAtlasBakeSlot[] = [
      {
        slotIndex: 1,
        gridX: 1,
        gridY: 0,
        originX: 128,
        originY: 0,
        slotResolution: 128,
        materialHandle: 10,
        materialInstanceId: 10,
        primaryEntityKey: 1,
      },
      {
        slotIndex: 15,
        gridX: 3,
        gridY: 3,
        originX: 384,
        originY: 384,
        slotResolution: 128,
        materialHandle: 11,
        materialInstanceId: 11,
        primaryEntityKey: 2,
      },
    ];

    const packed = packLightFunctionBakeUniforms(slots, 12.5, 2);
    expect(packed.byteLength).toBe(512);
    const words = new Uint32Array(packed.floats.buffer);

    for (let s = 0; s < slots.length; s += 1) {
      const slot = slots[s] as LightFunctionAtlasBakeSlot;
      const base = s * LIGHT_FUNCTION_BAKE_UBO_STRIDE_FLOATS;
      const sx = packed.floats[base] as number;
      const sy = packed.floats[base + 1] as number;
      const bx = packed.floats[base + 2] as number;
      const by = packed.floats[base + 3] as number;

      // First pixel center (origin + 0.5) -> UV (0, 0)
      expect((slot.originX + 0.5) * sx + bx).toBeCloseTo(0, 6);
      expect((slot.originY + 0.5) * sy + by).toBeCloseTo(0, 6);
      // Last pixel center (origin + slotRes - 0.5) -> UV (1, 1)
      expect((slot.originX + slot.slotResolution - 0.5) * sx + bx).toBeCloseTo(1, 6);
      expect((slot.originY + slot.slotResolution - 0.5) * sy + by).toBeCloseTo(1, 6);

      expect(packed.floats[base + 4]).toBeCloseTo(1 / 128, 6);
      expect(packed.floats[base + 5]).toBeCloseTo(1 / 128, 6);
      expect(packed.floats[base + 6]).toBeCloseTo(12.5, 5);
      expect(words[base + 7]).toBe(2);
    }
  });

  it('builds accurate worldToLight matrices for Spot, Directional, RectArea, and Point lights', () => {
    const m = new Float32Array(16);

    // 1) Spot shining north (-Z) from (0, 2, 3) onto wall at Z=-3
    buildLightFunctionWorldToLight(
      {
        kind: 'spot',
        position: [0, 2, 3],
        direction: [0, 0, -1],
        anchor: [0, 0, 0],
        scale: [2, 2, 2],
        rollDeg: 0,
      },
      m,
    );
    expect(transformPoint(m, [0, 2, 3])).toEqual([0, 0, 0]);
    // Point directly ahead at (0, 2, -3) => distance 6 along +F, divided by scale 2 => lv.z = 3
    const centerOnWall = transformPoint(m, [0, 2, -3]);
    expect(centerOnWall[0]).toBeCloseTo(0, 5);
    expect(centerOnWall[1]).toBeCloseTo(0, 5);
    expect(centerOnWall[2]).toBeCloseTo(3, 5);
    // +X (right on wall) maps to +lv.x; +Y (up on wall) maps to +lv.y
    const topRightOnWall = transformPoint(m, [2, 4, -3]);
    expect(topRightOnWall[0]).toBeCloseTo(1, 5);
    expect(topRightOnWall[1]).toBeCloseTo(1, 5);

    // 2) Directional shining straight down (0, -1, 0) with anchor [10, 0, -5] and scale [20, 10, 1]
    buildLightFunctionWorldToLight(
      {
        kind: 'directional',
        direction: [0, -1, 0],
        anchor: [10, 0, -5],
        scale: [20, 10, 1],
        rollDeg: 0,
      },
      m,
    );
    const atAnchor = transformPoint(m, [10, 0, -5]);
    expect(atAnchor[0]).toBeCloseTo(0, 5);
    expect(atAnchor[1]).toBeCloseTo(0, 5);
    const shifted = transformPoint(m, [30, 0, -15]);
    expect(shifted[0]).toBeCloseTo(1, 5); // +20m east / 20m = +1
    expect(shifted[1]).toBeCloseTo(1, 5); // -10m north (+U) / 10m = +1

    // 3) RectAreaLight emitting along +cross(axisX, axisY) = +Z
    buildLightFunctionWorldToLight(
      {
        kind: 'rect-area',
        position: [0, 1, 0],
        axisX: [1, 0, 0],
        axisY: [0, 1, 0],
        anchor: [0, 0, 0],
        scale: [2, 2, 1],
        rollDeg: 0,
      },
      m,
    );
    const inFrontOfRect = transformPoint(m, [2, 3, 4]);
    expect(inFrontOfRect[0]).toBeCloseTo(1, 5);
    expect(inFrontOfRect[1]).toBeCloseTo(1, 5);
    expect(inFrontOfRect[2]).toBeCloseTo(4, 5);

    // 4) PointLight with rollDeg = 90 spins (R, F) around vertical +Y
    buildLightFunctionWorldToLight(
      {
        kind: 'point',
        position: [0, 2, 0],
        axisX: [1, 0, 0],
        axisY: [0, 1, 0],
        anchor: [0, 0, 0],
        scale: [1, 1, 1],
        rollDeg: 90,
      },
      m,
    );
    const spun = transformPoint(m, [1, 3, 0]);
    expect(spun[1]).toBeCloseTo(1, 5); // +Y unchanged by horizontal lantern spin
    expect(spun[0]).toBeCloseTo(0, 5);
    expect(spun[2]).toBeCloseTo(-1, 5);
  });
});
