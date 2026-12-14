import { createBoxGeometry } from '@forgeax/engine-geometry';
import { definePack } from '@forgeax/engine-pack/source';
import { Materials, MeshFilter, MeshRenderer } from '@forgeax/engine-render';
import { Transform } from '@forgeax/engine-scene';
import { ok, type SceneAsset } from '@forgeax/engine-types';
import { levelGuid, levelPackage } from '../src/level-guids';

function floor(material: string): SceneAsset {
  return {
    kind: 'scene',
    entities: { floor: { components: {
      Transform: { pos: [0, -0.5, 0], scale: [10, 0.1, 10] },
      MeshFilter: { assetHandle: levelGuid('cube') },
      MeshRenderer: { materials: [levelGuid(material)] },
    } } },
  };
}

export default definePack({
  schemaVersion: '2.0.0',
  packageId: levelPackage,
  name: 'Level switch',
  sceneComponents: [Transform, MeshFilter, MeshRenderer],
  build() {
    return ok({
      cube: createBoxGeometry(1, 1, 1).unwrap(),
      orange: Materials.unlit([0.8, 0.4, 0.2, 1]),
      blue: Materials.standard({ baseColor: [0.2, 0.3, 0.9, 1], metallic: 0, roughness: 0.5 }),
      tutorial: floor('orange'),
      'street-a': floor('blue'),
    });
  },
});
