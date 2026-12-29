import { modelingScope } from '@forgeax/engine/modeling';
import { definePack, definePackageId } from '@forgeax/engine/pack/source';

export default definePack({
  schemaVersion: '2.0.0',
  packageId: definePackageId('01900000-0000-7000-8000-00000000a0de'),
  parameters: [{ name: 'depth', type: 'f32', default: 0.03, minimum: 0.005, maximum: 0.1 }],
  build: ({ values: p }) =>
    modelingScope((m) =>
      m
        .box([0.42, 0.3, 0.36], { material: 'shell' })
        .inset('front', { thickness: 0.02, depth: -p.depth, material: 'glow' })
        .unwrapUvs({ mode: 'box', scale: 0.5 })
        .finish({ key: 'helmet', normals: 'weighted' }),
    ),
});
