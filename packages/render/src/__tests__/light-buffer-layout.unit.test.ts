import type { Vec3 } from '@forgeax/engine-math';
import { describe, expect, it } from 'vitest';
import {
  DIRECT_LIGHT_SLOT_KIND_MASK,
  DIRECT_LIGHT_SLOT_METADATA_SENTINEL,
  DIRECT_LIGHT_SLOT_PCF_SHIFT,
  DIRECT_LIGHT_SLOT_PROJECTOR_FLAG,
  DIRECT_LIGHT_SLOT_TILE_MASK,
  DirectLightSlotKind,
} from '../light-buffer-layout';
import type { SpotLightSnapshot } from '../render-system-extract';
import {
  packTestDirectLightSlot as packDirectLightSlot,
  STANDARD_CLUSTER_TEST_ABI,
} from './cluster-test-abi';

const snapshot: SpotLightSnapshot = {
  kind: 'spot',
  position: new Float32Array([2, 3, 4]) as Vec3,
  direction: new Float32Array([0, 1, 0]) as Vec3,
  color: new Float32Array([4, 2, 1]) as Vec3,
  intensity: 4,
  invRangeSquared: 0.25,
  cosInner: 0.98,
  cosOuter: 0.7,
  rollDeg: 17,
  castShadow: false,
  lightViewProj: undefined,
  mapSize: 2048,
  nearPlane: 0.1,
  farPlane: 50,
  shadowAtlasTile: -1,
};

const point = {
  kind: 'point',
  position: [1, 2, 3],
  color: [4, 5, 6],
  invRangeSquared: 0.25,
  shadowAtlasLayer: -1,
  iesProfileSlice: undefined,
  cookieSlice: undefined,
};

const spot = {
  kind: 'spot',
  position: [7, 8, 9],
  color: [10, 11, 12],
  invRangeSquared: 0.125,
  direction: [0, -1, 0],
  cosInner: 0.9,
  cosOuter: 0.6,
  shadowAtlasTile: 3,
  iesProfileSlice: 5,
  cookieSlice: 7,
};

const rect = {
  kind: 'rect-area',
  position: [-1, -2, -3],
  color: [0.25, 0.5, 0.75],
  invRangeSquared: 0.01,
  halfWidth: 2,
  halfHeight: 3,
  axisX: [1, 0, 0],
  axisY: [0, 1, 0],
  shadowAtlasTile: -1,
  iesProfileSlice: undefined,
  cookieSlice: undefined,
};

describe('direct light snapshot buffer layout', () => {
  it('packs the normalized snapshot without changing its public semantics', () => {
    const packed = packDirectLightSlot(snapshot);

    expect([...packed.slice(0, 7)]).toEqual([2, 3, 4, 0.25, 4, 2, 1]);
    expect(packed[7]).toBeCloseTo(0.98, 5);
    expect([...packed.slice(8, 11)]).toEqual([0, 1, 0]);
    expect(packed[11]).toBeCloseTo(0.7, 5);
    expect(packed[15]).toBe(17);
  });

  it('does not introduce a pipeline-specific intensity multiplier', () => {
    const packed = packDirectLightSlot(snapshot);

    expect(packed[4]).toBe(snapshot.color[0]);
    expect(packed[5]).toBe(snapshot.color[1]);
    expect(packed[6]).toBe(snapshot.color[2]);
  });
});

describe('DirectLightSlot ABI', () => {
  it('locks the seven-row 112-byte host contract and closed kind values', () => {
    const layout = STANDARD_CLUSTER_TEST_ABI.directLightSlot;
    expect(layout.capacity).toBe(1024);
    expect(layout.byteSize).toBe(112);
    expect(layout.rowByteOffsets).toEqual([0, 16, 32, 48, 64, 80, 96]);
    expect(layout.sourceOffset).toBe(96);
    expect(layout.metadataByteOffset).toBe(64);
    expect(layout.kindByteOffset).toBe(64);
    expect(layout.shadowByteOffset).toBe(68);
    expect(layout.iesProfileByteOffset).toBe(72);
    expect(layout.cookieByteOffset).toBe(76);
    expect(layout.rollDegByteOffset).toBe(60);
    expect(DIRECT_LIGHT_SLOT_METADATA_SENTINEL).toBe(0xffffffff);
    expect(DirectLightSlotKind).toEqual({ POINT: 0, SPOT: 1, RECT_AREA: 2, DIRECTIONAL: 3 });
  });

  it('packs Point, Spot, and Rect fields into the same seven rows', () => {
    const packedPoint = packDirectLightSlot(point as never);
    const packedSpot = packDirectLightSlot(spot as never);
    const packedRect = packDirectLightSlot(rect as never);

    for (const packed of [packedPoint, packedSpot, packedRect]) {
      expect(packed).toBeInstanceOf(Float32Array);
      expect(packed.byteLength).toBe(112);
      // A point source and the Rect keep the extended-source row zero.
      expect([...packed.slice(24, 28)]).toEqual([0, 0, 0, 0]);
    }

    expect([...packedPoint.slice(0, 4)]).toEqual([1, 2, 3, 0.25]);
    expect([...packedSpot.slice(4, 7)]).toEqual([10, 11, 12]);
    expect([...packedSpot.slice(8, 11)]).toEqual([0, -1, 0]);
    expect([...packedRect.slice(8, 16)]).toEqual([0, 1, 0, 3, 1, 0, 0, 0]);
  });

  it('packs the extended source as the tube half axis and the sphere radius', () => {
    const tube = packDirectLightSlot({
      ...point,
      sourceRadius: 0.05,
      sourceLength: 1,
      sourceAxis: [0, 1, 0],
    } as never);
    expect([...tube.slice(24, 28)]).toEqual([0, 0.5, 0, Math.fround(0.05)]);
    // A Spot's tube lies on its cone axis.
    const spotTube = packDirectLightSlot({ ...spot, sourceLength: 2 } as never);
    expect([...spotTube.slice(24, 28)]).toEqual([0, -1, 0, 0]);
    // A tube length without an axis (no sourceAxis) stays a point source.
    expect([...packDirectLightSlot({ ...point, sourceLength: 2 } as never).slice(24, 28)]).toEqual([
      0, 0, 0, 0,
    ]);
  });

  it('stores Spot decay next to receiver channels without increasing the slot stride', () => {
    const legacy = packDirectLightSlot(snapshot);
    const authored = packDirectLightSlot({ ...snapshot, decay: 0, lightingChannels: 12 });
    expect(new Uint32Array(legacy.buffer)[21]).toBe(0);
    expect(new Uint32Array(packDirectLightSlot({ ...snapshot, decay: 2 }).buffer)[21]).toBe(0);
    expect(new Uint32Array(authored.buffer)[21]).toBe(0x80000000);
    expect(packDirectLightSlot({ ...snapshot, decay: 1.5 })[21]).toBe(1.5);
    expect(new Uint32Array(authored.buffer)[20]).toBe(12);
    expect(authored.byteLength).toBe(legacy.byteLength);
  });

  it('uses 0xffffffff for absent shadow and modifier identities', () => {
    const pointWords = new Uint32Array(packDirectLightSlot(point as never).buffer);
    const rectWords = new Uint32Array(packDirectLightSlot(rect as never).buffer);

    expect((pointWords[16] ?? 0) & DIRECT_LIGHT_SLOT_KIND_MASK).toBe(DirectLightSlotKind.POINT);
    expect((pointWords[16] ?? 0) >>> DIRECT_LIGHT_SLOT_PCF_SHIFT).toBe(3);
    expect(pointWords[17]).toBe(DIRECT_LIGHT_SLOT_METADATA_SENTINEL);
    expect(pointWords[18]).toBe(DIRECT_LIGHT_SLOT_METADATA_SENTINEL);
    expect(pointWords[19]).toBe(DIRECT_LIGHT_SLOT_METADATA_SENTINEL);
    expect(rectWords[16]).toBe(DirectLightSlotKind.RECT_AREA);
    expect(rectWords[17]).toBe(DIRECT_LIGHT_SLOT_METADATA_SENTINEL);
    expect(rectWords[18]).toBe(DIRECT_LIGHT_SLOT_METADATA_SENTINEL);
    expect(rectWords[19]).toBe(DIRECT_LIGHT_SLOT_METADATA_SENTINEL);
  });

  it('marks only the selected projector without changing the slot ABI', () => {
    const projector = {
      ...snapshot,
      projectorAsset: {} as never,
      lightViewProj: new Float32Array(16),
      projectorSlice: 3,
    };
    const selected = new Uint32Array(packDirectLightSlot(projector as never, true).buffer);
    const notSelected = new Uint32Array(packDirectLightSlot(projector as never, false).buffer);

    const selectedShadowMetadata = selected[17];
    expect(selectedShadowMetadata).toBe(DIRECT_LIGHT_SLOT_PROJECTOR_FLAG | 0);
    if (selectedShadowMetadata === undefined) return;
    expect(selectedShadowMetadata & DIRECT_LIGHT_SLOT_TILE_MASK).toBe(0);
    expect(selected[19]).toBe(3);
    expect(notSelected[17]).toBe(DIRECT_LIGHT_SLOT_METADATA_SENTINEL);
    expect(notSelected[19]).toBe(DIRECT_LIGHT_SLOT_METADATA_SENTINEL);
  });

  it('carries live Spot receiver bias and PCF width beside the closed kind', () => {
    const live = {
      ...snapshot,
      depthBias: 0.02,
      normalBias: 0.3,
      shadowIntensity: 0.5,
      pcfKernelSize: 5,
    };
    const packed = packDirectLightSlot(live);
    const words = new Uint32Array(packed.buffer);
    expect([...packed.slice(12, 15)]).toEqual([Math.fround(0.02), Math.fround(0.3), 0.5]);
    const kindWord = words[16] ?? 0;
    expect(kindWord & DIRECT_LIGHT_SLOT_KIND_MASK).toBe(DirectLightSlotKind.SPOT);
    expect(kindWord >>> DIRECT_LIGHT_SLOT_PCF_SHIFT).toBe(5);
    const defaults = new Uint32Array(packDirectLightSlot(snapshot).buffer)[16] ?? 0;
    expect(defaults >>> DIRECT_LIGHT_SLOT_PCF_SHIFT).toBe(3);
  });

  it.each([
    1, 3, 5,
  ] as const)('carries Point PCF width %s in the same punctual metadata', (pcfKernelSize) => {
    const words = new Uint32Array(packDirectLightSlot({ ...point, pcfKernelSize } as never).buffer);
    expect((words[16] ?? 0) & DIRECT_LIGHT_SLOT_KIND_MASK).toBe(DirectLightSlotKind.POINT);
    expect((words[16] ?? 0) >>> DIRECT_LIGHT_SLOT_PCF_SHIFT).toBe(pcfKernelSize);
  });
});

describe('directional DirectLightSlot', () => {
  it('packs an unshadowed directional light with direction, scaled color, and channels', () => {
    const packed = packDirectLightSlot({
      kind: 'directional',
      direction: [0.6, -0.8, 0],
      color: [3, 2, 1],
      intensity: 2,
      contactShadowLength: 0,
      lightingChannels: 5,
    } as never);
    const words = new Uint32Array(packed.buffer);

    expect(packed.byteLength).toBe(112);
    expect([...packed.slice(0, 4)]).toEqual([0, 0, 0, 0]);
    expect([...packed.slice(4, 7)]).toEqual([3, 2, 1]);
    expect([...packed.slice(8, 11)].map((v) => Math.round(v * 10) / 10)).toEqual([0.6, -0.8, 0]);
    expect(words[16]).toBe(DirectLightSlotKind.DIRECTIONAL);
    expect(words[17]).toBe(DIRECT_LIGHT_SLOT_METADATA_SENTINEL);
    expect(words[18]).toBe(DIRECT_LIGHT_SLOT_METADATA_SENTINEL);
    expect(words[19]).toBe(DIRECT_LIGHT_SLOT_METADATA_SENTINEL);
    expect(words[20]).toBe(5);
  });
});
