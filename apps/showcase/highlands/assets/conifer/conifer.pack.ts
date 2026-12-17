// The conifer set's Pack: its outputs come from the cooked job (conifer-job.ts), which the
// project's build plugin registers with `createMeshJobCooker([CONIFER_JOB, ...])`.
import { assetsJobSources } from '@forgeax/engine/modeling';
import { AssetGuid, definePack, definePackageId } from '@forgeax/engine/pack/source';
import type { AssetGuid as AssetGuidValue } from '@forgeax/engine/types';
import { CONIFER_DEFAULTS, CONIFER_JOB, coniferKeys, coniferOutputKeys, type ConiferJobParams } from './conifer-job.ts';

export const CONIFER_PACKAGE = definePackageId('019fb7ce-6c00-7000-8000-000000000000');

/** Job parameters of this project's set (see `ConiferJobParams`). */
export const CONIFER_PARAMS: ConiferJobParams = { ...CONIFER_DEFAULTS };

/** The LOD-chain root mesh of a variant: draw it with `Instances`. */
export const coniferMesh = (variant: number): AssetGuidValue => AssetGuid.derive(CONIFER_PACKAGE, coniferKeys(variant).mesh);
/** The opaque crown stand-in of a variant, for shadow maps only. */
export const coniferShadowMesh = (variant: number): AssetGuidValue => AssetGuid.derive(CONIFER_PACKAGE, coniferKeys(variant).shadow);

export default definePack({
  schemaVersion: '2.0.0',
  packageId: CONIFER_PACKAGE,
  name: 'Conifers',
  build: (context) =>
    assetsJobSources(CONIFER_JOB, {
      key: 'conifers',
      packageId: context.packageId,
      params: CONIFER_PARAMS,
      outputs: coniferOutputKeys(CONIFER_PARAMS.variants),
    }),
});
