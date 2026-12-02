import { assetsJobSources } from '@forgeax/engine/modeling';
import { AssetGuid, definePack, definePackageId } from '@forgeax/engine/pack/source';
import { ARCH_JOB, ARCH_OUTPUT_KEYS } from './arch.ts';

export const ARCH_PACKAGE_ID = '019fb7ce-4900-7000-8000-000000000000';
export const ARCH_PACKAGE = definePackageId(ARCH_PACKAGE_ID);
export const pierMesh = () => AssetGuid.derive(ARCH_PACKAGE, 'mesh/pier');
export const plinthMesh = () => AssetGuid.derive(ARCH_PACKAGE, 'mesh/plinth');

// The bakes and the composition take longer than a Pack build may: the outputs come from a
// cooked job, which the project's build plugin registers (assets/player/modeling-build.pack.ts).
export default definePack({
  schemaVersion: '2.0.0',
  packageId: ARCH_PACKAGE,
  name: 'Vault / Arch',
  build: (context) =>
    assetsJobSources(ARCH_JOB, {
      key: 'arch',
      packageId: context.packageId,
      params: { pier: 2048, plinth: 2048, bake: 1024 },
      outputs: ARCH_OUTPUT_KEYS,
    }),
});
