import { assetsJobSources } from '@forgeax/engine/modeling';
import { AssetGuid, definePack, definePackageId } from '@forgeax/engine/pack/source';
import { ROVER_JOB, ROVER_OUTPUT_KEYS } from './rover.ts';

export const ROVER_PACKAGE = definePackageId('019fb7ce-4d00-7000-8000-000000000000');
export const roverMesh = () => AssetGuid.derive(ROVER_PACKAGE, 'mesh/rover');

// The rover's surfaces are composed from bakes of its own geometry, off the Pack build's
// clock: its outputs come from a cooked job (registered in player/modeling-build.pack.ts).
export default definePack({
  schemaVersion: '2.0.0',
  packageId: ROVER_PACKAGE,
  name: 'Highlands / Rover',
  build: (context) =>
    assetsJobSources(ROVER_JOB, {
      key: 'rover',
      packageId: context.packageId,
      params: { atlas: 2048 },
      outputs: ROVER_OUTPUT_KEYS,
    }),
});
