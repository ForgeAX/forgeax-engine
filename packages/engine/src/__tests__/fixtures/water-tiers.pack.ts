import { AssetGuid, definePack } from '@forgeax/engine-pack/source';
import { ok, type TextureAsset } from '@forgeax/engine-types';
import {
  buildWaterPackOutputs,
  createWaterMaterialFamilyClosure,
  type WaterPackSourceEntry,
} from '@forgeax/engine-water';
import { waterTiersGuid, waterTiersPackage, waterTiersRecipe } from '../water-tiers.identity';

export default definePack({
  schemaVersion: '2.0.0',
  packageId: waterTiersPackage,
  name: 'Water execution tiers fixture',
  async build({ packageId }) {
    const closure = createWaterMaterialFamilyClosure(packageId, {
      staticSwitches: { waterFluidSimulation: true },
    });
    const corners = [
      [-12, -12],
      [12, -12],
      [12, 12],
      [-12, 12],
    ] as const;
    const source: Record<string, WaterPackSourceEntry> = {
      zone: {
        kind: 'water-zone',
        extentM: { spanXM: 32, spanZM: 32 },
        tileSizeM: 4,
        tessellationFactor: 2,
        lodScale: 1,
        waterInfo: {
          resolution: { widthPx: 32, heightPx: 32 },
          format: 'rgba16f',
          blurRadius: 0,
          localTessellation: false,
        },
      },
      body: {
        kind: 'water-body',
        type: 'lake',
        zoneGuid: waterTiersGuid('zone'),
        surfaceMaterialGuid: AssetGuid.format(closure.guids.lake),
        baseHeightM: 0,
        overlapPriority: 0,
        flags: { affectsWaterInfo: true, affectsWaterMesh: true, affectsLandscape: false },
        collision: { type: 'none', enabled: false },
        queryFootprint: corners.map(([x, z]) => [x, z] as const),
        spline: {
          closed: true,
          points: corners.map(([x, z], inputKey) => ({
            inputKey,
            positionM: [x, 0, z] as const,
            arriveTangentM: [0, 0, 0] as const,
            leaveTangentM: [0, 0, 0] as const,
            up: [0, 1, 0] as const,
            widthM: 1,
            depthM: 4,
            velocityMPerSec: 0,
            audioIntensity: 0,
          })),
        },
      },
    };
    const cooked = await buildWaterPackOutputs(source, { packageId });
    if (!cooked.ok) return cooked;
    const noiseData = new Uint8Array(64 * 64 * 4);
    let seed = 0x12345678;
    for (let i = 0; i < 64 * 64; i += 1) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const v = seed >>> 24;
      noiseData.set([v, v, v, 255], i * 4);
    }
    const oceanPhaseNoise: TextureAsset = {
      kind: 'texture',
      shape: { viewDimension: '2d', extent: { width: 64, height: 64 } },
      format: 'rgba8unorm',
      data: noiseData,
      colorSpace: 'linear',
      mips: { kind: 'none' },
    };
    return ok({
      ...closure.assetsBySourceKey,
      ...cooked.value,
      'texture/ocean-phase': oceanPhaseNoise,
      'fluid/ripple': waterTiersRecipe(),
    });
  },
});
