import { AssetGuid, definePack } from '@forgeax/engine-pack/source';
import { ok } from '@forgeax/engine-types';
import {
  buildWaterPackOutputs,
  createWaterMaterialFamilyClosure,
  type WaterBodySourceInput,
  type WaterZoneSourceInput,
} from '@forgeax/engine-water';
import {
  buildUnderwaterPostProcessMaterialAsset,
  buildWaterInfoMaterialAsset,
} from '@forgeax/engine-water/content';
import { waterVisibilityGuid, waterVisibilityPackage } from '../water-mesh-visibility.fixture';

export default definePack({
  schemaVersion: '2.0.0',
  packageId: waterVisibilityPackage,
  name: 'WaterMesh visibility fixture',
  async build({ packageId }) {
    const closure = createWaterMaterialFamilyClosure(packageId);
    const underwaterGuid = waterVisibilityGuid('material/water/underwater');
    const waterInfoGuid = waterVisibilityGuid('material/water/water-info');
    const source: Record<string, WaterBodySourceInput | WaterZoneSourceInput> = {
      'zone/cpu': {
        kind: 'water-zone',
        extentM: { spanXM: 16, spanZM: 16 },
        tileSizeM: 2,
        tessellationFactor: 2,
        lodScale: 1,
        waterInfo: {
          resolution: { widthPx: 32, heightPx: 32 },
          format: 'rgba16f',
          blurRadius: 0,
          localTessellation: false,
        },
      },
      'body/cpu': {
        kind: 'water-body',
        type: 'lake',
        zoneGuid: waterVisibilityGuid('zone/cpu'),
        surfaceMaterialGuid: AssetGuid.format(closure.guids.lake),
        waterInfoMaterialGuid: waterInfoGuid,
        underwaterPostProcessMaterialGuid: underwaterGuid,
        baseHeightM: 0,
        overlapPriority: 0,
        flags: { affectsWaterInfo: true, affectsWaterMesh: true, affectsLandscape: false },
        collision: {
          type: 'polygon',
          enabled: true,
          channelDepthM: 4,
          collisionGroups: 0x0002_ffff,
        },
        queryFootprint: [
          [-6, -6],
          [6, -6],
          [6, 6],
          [-6, 6],
        ],
        spline: {
          closed: true,
          points: [
            [-6, -6],
            [6, -6],
            [6, 6],
            [-6, 6],
          ].map(([x = 0, z = 0], inputKey) => ({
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
    const underwater = buildUnderwaterPostProcessMaterialAsset();
    return ok({
      ...closure.assetsBySourceKey,
      ...cooked.value,
      'material/water/water-info': buildWaterInfoMaterialAsset(),
      'material/water/underwater': underwater,
    });
  },
});
