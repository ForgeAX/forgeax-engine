import { AssetGuid, definePackageId } from '@forgeax/engine/pack/source';

export const materialId = definePackageId('42c09ab3-a79a-45b6-a063-10720d82a056');
export function materialRef(key: string): AssetGuid {
  return AssetGuid.derive(materialId, `material/${key}`);
}
