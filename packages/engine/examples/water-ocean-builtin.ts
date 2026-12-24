import { AssetGuid, definePackageId } from '@forgeax/engine/pack/source';
import {
  buildWaterMaterialFamily,
  buildWaterPackOutputs,
  type WaterBodyInput,
  type WaterWaveSetInput,
  type WaterZoneInput,
  waterMaterialFamilySlots,
} from '@forgeax/engine/water';

export async function buildOceanWaterExample() {
  const pkgId = definePackageId('019bd2b6-9d9a-74ec-9432-f7c554beff1d');
  const guid = (key: string) => AssetGuid.format(AssetGuid.derive(pkgId, key));

  const waterFamily = buildWaterMaterialFamily(
    pkgId,
    'material/water',
    {
      absorptionPerM: [0.35, 0.14, 0.08],
      scatteringPerM: [0.015, 0.04, 0.06],
      roughness: 0.035,
      normalStrength: 0.25,
      sceneDepthFoamAmount: 0.85,
      sceneDepthFoamWidthM: 1.2,
    },
    {
      stockTextures: true,
      branchStaticSwitches: { far: { waterSsr: false, waterRefraction: false } },
      branchValues: { far: { roughness: 0.08, distantNormalStrength: 0.1 } },
    },
  );

  const zone: WaterZoneInput = {
    kind: 'water-zone',
    extentM: { spanXM: 640, spanZM: 640 },
    farExtentM: { spanXM: 3200, spanZM: 3200 },
    farMaterialGuid: waterFamily.guids.far,
    farOwnerBodyGuid: guid('body/ocean'),
  };
  const waves: WaterWaveSetInput = {
    kind: 'water-wave-set',
    waveSource: { kind: 'generated', seed: 1337 },
  };
  const ocean: WaterBodyInput = {
    kind: 'water-body',
    type: 'ocean',
    zoneGuid: guid('zone/ocean'),
    waveSetGuid: guid('waves/ocean'),
    fixedWaterDepthM: 6,
    ...waterMaterialFamilySlots(waterFamily, 'ocean'),
  };

  return {
    waterFamily,
    cookedWater: await buildWaterPackOutputs(
      { 'zone/ocean': zone, 'waves/ocean': waves, 'body/ocean': ocean },
      { packageId: pkgId },
    ),
  };
}
