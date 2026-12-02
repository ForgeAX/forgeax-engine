import { assetsJobSources } from '@forgeax/engine/modeling';
import { AssetGuid, definePack, definePackageId } from '@forgeax/engine/pack/source';
import { SHOT1 } from './approach-layout.ts';
import { RANGE_JOB, RANGE_OUTPUT_KEYS } from './range.ts';

export const RANGE_PACKAGE = definePackageId('019fb7ce-5300-7000-8000-000000000000');
export const rangeMesh = () => AssetGuid.derive(RANGE_PACKAGE, 'mesh/range');

// The far range of shot 1: an eroded heightfield cooked off the Pack build's clock
// (range.ts, registered in player/modeling-build.pack.ts). It is composed about the shot's
// eye, so the eye and the view heading are its parameters.
export default definePack({
  schemaVersion: '2.0.0',
  packageId: RANGE_PACKAGE,
  name: 'Highlands / Far range',
  build: (context) =>
    assetsJobSources(RANGE_JOB, {
      key: 'range',
      packageId: context.packageId,
      params: {
        eyeX: SHOT1.position[0],
        eyeY: SHOT1.position[1],
        eyeZ: SHOT1.position[2],
        axis: Math.atan2(SHOT1.target[2] - SHOT1.position[2], SHOT1.target[0] - SHOT1.position[0]),
      },
      outputs: RANGE_OUTPUT_KEYS,
    }),
});
