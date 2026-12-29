import { definePack } from '@forgeax/engine/pack/source';
import { ok } from '@forgeax/engine/types';
import material from './cloud-material.ts';
import { standardUeTexturePackageId, ueCloudKeys, ueCloudRefs } from './identity.ts';
import { ueCloudBalanced, ueCloudCompressed } from './parameters.ts';
import { textures } from './texture-definitions.ts';

function instance(overrides: typeof ueCloudBalanced) {
  return {
    kind: 'cloud-material-instance',
    execution: 'cooked',
    source: {
      version: 2,
      material: ueCloudRefs.material.$asset,
      parameters: material.parameters,
      overrides,
    },
  } as const;
}

export default definePack({
  schemaVersion: '2.0.0',
  name: 'sample-ue-standard',
  packageId: standardUeTexturePackageId,
  build() {
    return ok({
      ...textures,
      [ueCloudKeys.material]: { kind: 'cloud-material', execution: 'cooked', source: material },
      [ueCloudKeys.balanced]: instance(ueCloudBalanced),
      [ueCloudKeys.compressed]: instance(ueCloudCompressed),
    });
  },
});
