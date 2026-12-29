import { AssetGuid, definePack, definePackageId } from '@forgeax/engine/pack/source';
import { Materials } from '@forgeax/engine/render';
import { ok } from '@forgeax/engine/types';

const packageId = definePackageId('019a50a5-0047-7000-8000-000000000004');
export const skyMaterialGuid = AssetGuid.format(AssetGuid.derive(packageId, 'material/uniform'));

export default definePack({
  schemaVersion: '2.0.0',
  packageId,
  build: () => ok({
    'material/uniform': Materials.volume.cloud({
      source: 'sky.wgsl',
      parameters: {
        coverage: { kind: 'scalar', default: 0.55, unit: 'unitless', range: [0, 1] },
      },
    }),
  }),
});
