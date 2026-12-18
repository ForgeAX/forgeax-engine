import type { AssetRegistry } from '@forgeax/engine/assets-runtime';
import type { World } from '@forgeax/engine/ecs';
import { resolveVisibility, Visibility, VisibilityStateValue } from '@forgeax/engine/render';
import type { AssetGuid, MaterialAsset } from '@forgeax/engine/types';

export async function loadMaterialAndWatchCatalog(
  assets: AssetRegistry,
  world: World,
  materialGuid: AssetGuid,
  textureGuid: AssetGuid,
  samplerGuid: AssetGuid,
) {
  const material: MaterialAsset = {
    kind: 'material',
    values: {
      baseColor: [0.2, 0.55, 0.95, 1],
      baseColorTexture: {
        texture: textureGuid,
        sampler: samplerGuid,
        coordinates: {
          set: 1,
          transform: { offset: [0.1, 0.2], scale: [2, 2], rotation: 0.25 },
        },
      },
    },
    passes: [{ name: 'forward', program: { module: 'forgeax_material::standard' } }],
  };
  void material;

  const stopCatalog = assets.subscribeCatalog((delta) => {
    void delta.added;
    void delta.changed;
    void delta.removed;
  });

  assets.configurePackIndex('/pack-index.json');
  const loaded = await assets.load(materialGuid, 'material');
  if (!loaded.ok) {
    stopCatalog();
    throw loaded.error;
  }
  const handle = loaded.value;
  const content = assets.read(handle).unwrap();
  void content;

  // Visibility is an ECS render boundary, not a material field
  world.spawn({ component: Visibility, data: { state: VisibilityStateValue.hidden } }).unwrap();
  const visibility = resolveVisibility(world);

  return { handle, visibility, stopCatalog };
}
