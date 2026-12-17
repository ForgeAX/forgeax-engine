import { AssetGuid, definePack, definePackageId } from '@forgeax/engine/pack/source';
import { ok } from '@forgeax/engine/types';

export const SKY_PACKAGE = definePackageId('019fb7ce-4300-7000-8000-000000000000');
const parameters = {
  density: { kind: 'scalar', unit: 'm^-1', default: 0.007 },
  coverage: { kind: 'scalar', unit: 'unitless', default: 0.12 },
} as const;

export const CLOUD_MATERIAL = AssetGuid.format(AssetGuid.derive(SKY_PACKAGE, 'cumulus'));

export default definePack({
  schemaVersion: '2.0.0',
  packageId: SKY_PACKAGE,
  name: 'Highlands / Sky',
  build: () =>
    ok({
      cumulus: {
        kind: 'cloud-material',
        execution: 'cooked',
        source: { version: 1, model: { kind: 'program', source: 'cloud.wgsl' }, parameters },
      },
    }),
});
