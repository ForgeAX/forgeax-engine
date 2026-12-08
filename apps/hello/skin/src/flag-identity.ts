import { AssetGuid, PackageId } from '@forgeax/engine/pack/guid';
const parsed = PackageId.parse('019fb265-1819-7000-8000-00000000c107');
if (!parsed.ok) throw parsed.error;
export const flagPackage = parsed.value;
export const flagGuid = (key: string) => AssetGuid.format(AssetGuid.derive(flagPackage, key));
