import { AssetGuid, PackageId } from '@forgeax/engine/pack/guid';
const parsed = PackageId.parse('019fb265-1819-7000-8000-00000000c108');
if (!parsed.ok) throw parsed.error;
export const jellyPackage = parsed.value;
export const jellyGuid = (key: string) => AssetGuid.format(AssetGuid.derive(jellyPackage, key));
