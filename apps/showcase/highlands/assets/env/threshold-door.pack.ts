import { assetsJobSources } from '@forgeax/engine/modeling';
import { AssetGuid, definePack, definePackageId } from '@forgeax/engine/pack/source';
import { DOOR_JOB, DOOR_OUTPUT_KEYS } from './threshold-door.ts';

export const DOOR_PACKAGE = definePackageId('019fb7ce-4f00-7000-8000-000000000000');
export const doorMesh = (part: 'leaf' | 'frame') => AssetGuid.derive(DOOR_PACKAGE, `mesh/door-${part}`);

// The portal door's leaf and frame: modelling sessions whose wear is composed from bakes of
// their own geometry, off the Pack build's clock (registered in player/modeling-build.pack.ts).
export default definePack({
  schemaVersion: '2.0.0',
  packageId: DOOR_PACKAGE,
  name: 'Highlands / Threshold door',
  build: (context) =>
    assetsJobSources(DOOR_JOB, {
      key: 'door',
      packageId: context.packageId,
      params: { atlas: 2048 },
      outputs: DOOR_OUTPUT_KEYS,
    }),
});
