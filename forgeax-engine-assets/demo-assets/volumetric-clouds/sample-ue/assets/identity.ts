import { AssetGuid } from '@forgeax/engine/pack/guid';
import { definePackageId } from '@forgeax/engine/pack/source';
import { textureKeys } from './texture-keys.ts';

export const standardUeTexturePackageId = definePackageId('019a50a5-0000-7000-8000-000000000006');
export const standardUeGuid = (key: string) =>
  AssetGuid.format(AssetGuid.derive(standardUeTexturePackageId, key));

export const ueCloudKeys = {
  material: 'material/sample-ue',
  balanced: 'instance/balanced',
  compressed: 'instance/compressed',
  ...textureKeys,
} as const;

export const ueCloudRefs = Object.fromEntries(
  Object.entries(ueCloudKeys).map(([name,key]) => [name, { $asset: standardUeGuid(key) }]),
) as { readonly [K in keyof typeof ueCloudKeys]: { readonly $asset: string } };

export const standardUeCloudRef = ueCloudRefs.material;
