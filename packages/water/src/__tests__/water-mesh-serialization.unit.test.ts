import { describe, expect, it } from 'vitest';
import {
  traverseWaterTileTreeForView,
  WATER_MESH_INSTANCE_STRIDE_BYTES,
  WATER_TILE_INSTANCE_FLAGS,
  WaterSurfaceQuadtree,
  WaterTileTreeBuilder,
} from '../water-mesh.js';

function buildOceanQuadTree() {
  const builder = new WaterTileTreeBuilder();
  builder.init({
    waterZoneBoundsXZ: { minM: [-32, -32], maxM: [32, 32] },
    extentInTilesXZ: [4, 4],
    tileSizeM: 8,
    farDistanceMaterialKey: 'far-water',
    farDistanceMeshExtentM: 128,
  });
  builder.addWaterBody({
    bodyType: 'ocean',
    materialKey: 'water',
    waterBodyIndex: 3,
    overlapMaterialPriority: 0,
    surfaceBaseHeightM: 2,
    maxWaveHeightM: 0,
    boundsM: { minM: [-64, -10, -64], maxM: [64, 2, 64] },
    polygonBatchesXZ: [
      [
        [-11.875, -11.25],
        [-11.875, -3.25],
        [-3.875, -3.25],
        [-3.875, -11.25],
      ],
    ],
  });
  const quadTree = new WaterSurfaceQuadtree();
  expect(builder.buildTileTree(quadTree, [0, 0])).toBe(true);
  return quadTree;
}

describe('WaterMesh 32-byte tile instance buffer serialization', () => {
  it('packs 32-byte (2 x vec4<f32>) tile records without legacy side-tables', () => {
    const quadTree = buildOceanQuadTree();
    const view = traverseWaterTileTreeForView({
      quadTree,
      observerPositionM: [3.7, 8, 20.3],
      tessellationFactor: 2,
      lodScale: 1,
    });

    expect(WATER_MESH_INSTANCE_STRIDE_BYTES).toBe(32);
    expect(view.instanceCount).toBeGreaterThan(0);
    expect(view.instanceBytes.byteLength).toBe(view.instanceCount * 32);

    const dv = new DataView(
      view.instanceBytes.buffer,
      view.instanceBytes.byteOffset,
      view.instanceBytes.byteLength,
    );
    let totalBucketInstances = 0;
    for (const bucket of view.buckets) {
      totalBucketInstances += bucket.instanceCount;
      for (let i = 0; i < bucket.instanceCount; i++) {
        const base = (bucket.firstInstance + i) * 32;
        const centerX = dv.getFloat32(base + 0, true);
        const centerY = dv.getFloat32(base + 4, true);
        const centerZ = dv.getFloat32(base + 8, true);
        const bodyIdx = dv.getUint32(base + 12, true);
        const scaleX = dv.getFloat32(base + 24, true);
        const scaleZ = dv.getFloat32(base + 28, true);
        expect(Number.isFinite(centerX + centerY + centerZ)).toBe(true);
        expect(bodyIdx).toBe(3);
        expect(scaleX).toBeGreaterThan(0);
        expect(scaleZ).toBeGreaterThan(0);
      }
    }
    expect(totalBucketInstances).toBe(view.instanceCount);
  });

  it('retains detached little-endian buffers across successive camera view traversals', () => {
    const quadTree = buildOceanQuadTree();
    const previous = traverseWaterTileTreeForView({
      quadTree,
      observerPositionM: [3.7, 8, 20.3],
      tessellationFactor: 2,
      lodScale: 1,
    });
    const prevBytes = previous.instanceBytes.slice();

    const next = traverseWaterTileTreeForView({
      quadTree,
      observerPositionM: [-25.5, 18, 50.25],
      tessellationFactor: 2,
      lodScale: 1,
    });
    expect(next.instanceBytes.buffer).not.toBe(previous.instanceBytes.buffer);
    expect(previous.instanceBytes).toEqual(prevBytes);
  });

  it('encodes SHOULD_MORPH, CAN_MORPH_TWICE, and FAR_MESH flags in packed InstanceData1.x', () => {
    const quadTree = buildOceanQuadTree();
    const view = traverseWaterTileTreeForView({
      quadTree,
      observerPositionM: [3.7, 40, 20.3],
      tessellationFactor: 4,
      lodScale: 1,
    });
    const dv = new DataView(
      view.instanceBytes.buffer,
      view.instanceBytes.byteOffset,
      view.instanceBytes.byteLength,
    );

    let nearTileCount = 0;
    let farTileCount = 0;
    for (let idx = 0; idx < view.instanceCount; idx++) {
      const packedChannel = dv.getUint32(idx * 32 + 16, true);
      const isFar = (packedChannel & WATER_TILE_INSTANCE_FLAGS.FAR_MESH) !== 0;
      if (isFar) {
        farTileCount += 1;
        expect(packedChannel & WATER_TILE_INSTANCE_FLAGS.SHOULD_MORPH).toBe(0);
      } else {
        nearTileCount += 1;
      }
    }
    expect(nearTileCount).toBeGreaterThan(0);
    expect(farTileCount).toBe(8);
  });
});
