import { AssetGuid, PackageId } from '@forgeax/engine-pack/guid';

const parsed = PackageId.parse('019fb265-1819-7000-8000-00000000c111');
if (!parsed.ok) throw parsed.error;
export const levelPackage = parsed.value;
export const levelGuid = (key: string) => AssetGuid.format(AssetGuid.derive(levelPackage, key));
