import { assetsJobSources } from '@forgeax/engine/modeling';
import { AssetGuid, definePack, definePackageId } from '@forgeax/engine/pack/source';
import { PUMP_PACKAGE_ID } from './layout.ts';
import { PUMP_JOB, PUMP_OUTPUT_KEYS } from './pump.ts';

export const PUMP_PACKAGE = definePackageId(PUMP_PACKAGE_ID);
export const pumpMesh = () => AssetGuid.derive(PUMP_PACKAGE, 'mesh/pump-set');

// The pump's surfaces are cooked off the Pack build's clock: its outputs come from a job.
export default definePack({
  schemaVersion: '2.0.0',
  packageId: PUMP_PACKAGE,
  name: 'Vault / Pump',
  build: (context) =>
    assetsJobSources(PUMP_JOB, {
      key: 'pump-set',
      packageId: context.packageId,
      params: { atlas: 2048 },
      outputs: PUMP_OUTPUT_KEYS,
    }),
});
