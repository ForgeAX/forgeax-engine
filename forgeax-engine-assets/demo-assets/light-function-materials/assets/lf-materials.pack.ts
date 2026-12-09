import { definePack } from '@forgeax/engine/pack/source';
import { ok } from '@forgeax/engine/types';
import { LF_MATERIAL_PACKAGE_ID } from './identity.ts';
import { buildLightFunctionMaterials } from './light-function-materials.ts';

export default definePack({
  schemaVersion: '2.0.0',
  packageId: LF_MATERIAL_PACKAGE_ID,
  name: 'Light Function / Materials',
  build: () => ok(buildLightFunctionMaterials()),
});
