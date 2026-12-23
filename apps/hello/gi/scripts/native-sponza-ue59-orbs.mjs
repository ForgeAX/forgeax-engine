// Node dev-mode wrapper for dynamic 3-orb showcase + build-time pre-cook exporter.
import { AssetGuid, PackageId } from '@forgeax/engine-pack/guid';
import { publishMaterials } from './gi-dawn.mjs';
import { cookValidatedMaterialCached } from './native-sponza-cook-cache.mjs';
import {
  buildSponzaOrbMaterialSpecs,
  createSponzaOrbSceneController,
  ORB_PACKAGE_ID,
} from './native-sponza-ue59-orbs-scene.mjs';

export * from './native-sponza-ue59-orbs-scene.mjs';

export async function cookAllSponzaOrbPackAssets() {
  const pkgId = PackageId.parse(ORB_PACKAGE_ID).value;
  const specs = buildSponzaOrbMaterialSpecs();
  const cooked = new Map();
  for (const [name, source] of Object.entries(specs)) {
    const guid = AssetGuid.format(AssetGuid.derive(pkgId, name));
    const entry = await cookValidatedMaterialCached({ guid, source, label: name });
    cooked.set(name, entry);
  }
  return cooked;
}

export function createSponzaOrbController(world, assets) {
  return createSponzaOrbSceneController(world, assets, async (w, a) => {
    const cooked = await cookAllSponzaOrbPackAssets();
    return publishMaterials(w, a, cooked);
  });
}
