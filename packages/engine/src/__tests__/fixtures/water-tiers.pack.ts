import { definePack } from '@forgeax/engine-pack/source';
import { ok, type WaterBodySource, type WaterZoneAsset } from '@forgeax/engine-types';
import { buildWaterMaterialFamily, buildWaterPackOutputs } from '@forgeax/engine-water';
import { waterTiersGuid, waterTiersPackage, waterTiersRecipe } from '../water-tiers.identity';

export default definePack({
  schemaVersion: '2.0.0',
  packageId: waterTiersPackage,
  name: 'Water execution tiers fixture',
  async build({ packageId }) {
    const family = buildWaterMaterialFamily(packageId, 'material/water', {
      absorptionPerM: [1.25, 0.08, 0.035],
      scatteringPerM: [0.05, 0.2, 0.3],
      maximumOpticalDistanceM: 30,
    });
    const corners = [
      [-12, -12],
      [12, -12],
      [12, 12],
      [-12, 12],
    ] as const;
    const source: Record<string, WaterBodySource | WaterZoneAsset> = {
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
        surfaceMaterialGuid: family.guids.root,
        baseHeightM: 0,
        overlapPriority: 0,
        maxWaveHeightM: 0,
        flags: { affectsWaterInfo: true, affectsWaterMesh: true, affectsLandscape: false },
        collision: { type: 'none', enabled: false },
        queryFootprint: corners.map(([x, z]) => [x, z]),
        spline: {
          closed: true,
          points: corners.map(([x, z], inputKey) => ({
            inputKey,
            positionM: [x, 0, z] as const,
            arriveTangentM: [0, 0, 0] as const,
            leaveTangentM: [0, 0, 0] as const,
            up: [0, 1, 0] as const,
            rollAngle: 0,
            angleUnit: 'degrees' as const,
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
    const material = family.outputs['material/water/root'];
    if (material === undefined) throw new Error('Water tiers material missing');
    return ok({
      ...cooked.value,
      'material/water/root': material,
      'fluid/ripple': waterTiersRecipe(),
    });
  },
});
