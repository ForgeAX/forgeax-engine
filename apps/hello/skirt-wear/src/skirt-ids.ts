import { AssetGuid, PackageId } from '@forgeax/engine/pack/guid';

const parsed = PackageId.parse('019fb265-1819-7000-8000-00000000c208');
if (!parsed.ok) throw parsed.error;

export const skirtPackage = parsed.value;

export const skirtGuid = (key: string) => AssetGuid.format(AssetGuid.derive(skirtPackage, key));
