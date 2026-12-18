import { describe, expect, it } from 'vitest';
import {
  buildWaterMeshView,
  isWaterMeshLayoutReceiptValid,
  WATER_MESH_INSTANCE_LAYOUT,
  WATER_MESH_INSTANCE_SCHEMA_VERSION,
  WATER_MESH_INSTANCE_STRIDE_BYTES,
  type WaterMeshBuildInput,
  waterMeshFlatFarBoundaryMask,
} from '../water-mesh.js';

const input: WaterMeshBuildInput = {
  zoneGuid: 'zone',
  zoneGeneration: 1,
  originXZ: [0, 0],
  extentM: [64, 64],
  tileSizeM: 8,
  tessellationFactor: 2,
  lodScale: 1,
  far: { extentM: [128, 128], materialKey: 'far-water' },
  bodies: [
    {
      guid: 'ocean',
      generation: 1,
      type: 'ocean',
      visible: true,
      affectsWaterMesh: true,
      priority: 0,
      materialKey: 'water',
      waveOriginXZ: [0, 0],
      baseHeightM: 2,
      maxWaveHeightM: 0,
      polygon: {
        outer: [
          [-2.125, -3.5],
          [61.125, -3.5],
          [61.125, 60.75],
          [-2.125, 60.75],
        ],
        holes: [
          [
            [20.125, 20.75],
            [20.125, 28.75],
            [28.125, 28.75],
            [28.125, 20.75],
          ],
        ],
      },
    },
  ],
};

function build(observerM: readonly [number, number, number]) {
  return buildWaterMeshView(input, { viewId: 'serialization', observerM }).unwrap();
}

describe('WaterMesh pure quadtree v8 serialization', () => {
  it('packs 96-byte v8 tile records without Clipper2 coverage side-tables', () => {
    const view = build([3.7, 8, 20.3]);
    expect(WATER_MESH_INSTANCE_SCHEMA_VERSION).toBe(8);
    expect(WATER_MESH_INSTANCE_STRIDE_BYTES).toBe(96);
    expect(view.coverageBytes.byteLength).toBe(0);
    expect(view.instanceBytes.byteLength).toBe(view.instances.length * 96);
    expect(isWaterMeshLayoutReceiptValid(view.layout, view.instanceBytes, view.coverageBytes)).toBe(
      true,
    );

    const dv = new DataView(
      view.instanceBytes.buffer,
      view.instanceBytes.byteOffset,
      view.instanceBytes.byteLength,
    );
    const o = WATER_MESH_INSTANCE_LAYOUT.offsets;
    for (const [idx, inst] of view.instances.entries()) {
      const base = idx * 96;
      expect(dv.getFloat32(base + o.originX, true)).toBeCloseTo(inst.originXZ[0], 5);
      expect(dv.getFloat32(base + o.originZ, true)).toBeCloseTo(inst.originXZ[1], 5);
      expect(dv.getFloat32(base + o.extentX, true)).toBeCloseTo(inst.extentXZ[0], 5);
      expect(dv.getFloat32(base + o.extentZ, true)).toBeCloseTo(inst.extentXZ[1], 5);
      expect(dv.getUint32(base + o.quadsPerEdge, true)).toBe(inst.quadsPerEdge);
      expect(dv.getUint32(base + o.coverageRingCount, true)).toBe(0);
    }
  });

  it('retains detached little-endian buffers across successive camera view builds', () => {
    const previous = build([3.7, 8, 20.3]);
    const prevBytes = previous.instanceBytes.slice();
    const prevLayout = structuredClone(previous.layout);
    const heldDraws = previous.buckets
      .flatMap((bucket) => bucket.ownerDraws)
      .map((draw) => ({
        draw,
        bytes: draw.instanceBytes.slice(),
        layout: structuredClone(draw.layout),
      }));

    const next = build([-25.5, 18, 50.25]);
    expect(next.instanceBytes.buffer).not.toBe(previous.instanceBytes.buffer);
    expect(previous.instanceBytes).toEqual(prevBytes);
    expect(previous.layout).toEqual(prevLayout);
    for (const held of heldDraws) {
      expect(held.draw.instanceBytes).toEqual(held.bytes);
      expect(held.draw.layout).toEqual(held.layout);
    }
  });

  it('encodes continuous morph flags and flat far boundary masks at byte offsets 58 and 92', () => {
    const view = build([3.7, 40, 20.3]);
    const nearTiles = view.instances.filter((t) => !t.far);
    const farTiles = view.instances.filter((t) => t.far);
    expect(nearTiles.length).toBeGreaterThan(0);
    expect(farTiles).toHaveLength(8);
    const mask = waterMeshFlatFarBoundaryMask(view.instances, 'ocean', 1, 2, {
      minM: [0, 0],
      maxM: [64, 64],
    });
    expect(mask).toBe(15);
    const dv = new DataView(view.instanceBytes.buffer);
    for (const [idx, inst] of view.instances.entries()) {
      const flags = dv.getUint16(idx * 96 + WATER_MESH_INSTANCE_LAYOUT.offsets.flags, true);
      expect(Boolean(flags & 1)).toBe(inst.far);
      expect(Boolean(flags & 2)).toBe(inst.shouldMorph);
      expect(
        dv.getUint32(idx * 96 + WATER_MESH_INSTANCE_LAYOUT.offsets.flatFarBoundaryMask, true),
      ).toBe(inst.far ? 0 : 15);
    }
  });
});
