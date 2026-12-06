import { PackageId } from './guid.js';
import type { DirectPackJsonAsset } from './pack-authoring.js';

export const PACK_SOURCE_JSON_VERSION = '3.0.0';

export function packSourceJson(
  packageId: PackageId,
  contents:
    | { readonly assets: Readonly<Record<string, DirectPackJsonAsset>> }
    | { readonly parent: string; readonly values: Readonly<Record<string, unknown>> },
) {
  return {
    schemaVersion: PACK_SOURCE_JSON_VERSION,
    packageId: PackageId.format(packageId),
    ...contents,
  };
}
