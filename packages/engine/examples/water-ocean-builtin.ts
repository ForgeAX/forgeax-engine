import { AssetGuid, definePackageId } from '@forgeax/engine/pack/source';
import {
  buildWaterPackOutputs,
  type WaterBodySourceInput,
  type WaterWaveSetSourceInput,
  type WaterZoneSourceInput,
} from '@forgeax/engine/water';

export async function buildOceanWaterExample() {
  const pkgId = definePackageId('019bd2b6-9d9a-74ec-9432-f7c554beff1d');
  const guid = (key: string) => AssetGuid.format(AssetGuid.derive(pkgId, key));

  const zone: WaterZoneSourceInput = {
    kind: 'water-zone',
    extentM: { spanXM: 640, spanZM: 640 },
    farExtentM: { spanXM: 3200, spanZM: 3200 },
  };
  const waves: WaterWaveSetSourceInput = {
    kind: 'water-wave-set',
    waveSource: { kind: 'generated', seed: 1337 },
  };
  const ocean: WaterBodySourceInput = {
    kind: 'water-body',
    type: 'ocean',
    zoneGuid: guid('zone/ocean'),
    waveSetGuid: guid('waves/ocean'),
    fixedWaterDepthM: 12.0,
  };

  return {
    cookedWater: await buildWaterPackOutputs(
      { 'zone/ocean': zone, 'waves/ocean': waves, 'body/ocean': ocean },
      { packageId: pkgId },
    ),
  };
}
