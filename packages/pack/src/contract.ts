// Pure-data Pack contract helpers safe for browser/runtime bundles without pulling
// authoring compilers, acorn, ajv, TypeScript, or @forgeax/engine-tool-runtime.
import type { Asset } from '@forgeax/engine-types';
import { builtinAssetKinds } from '@forgeax/engine-types';
import { authoringError } from './errors.js';
import { AssetGuid as AssetGuidCodec, PackageId } from './guid.js';

export * from './guid.js';
export type { PackInstanceJson } from './pack-authoring.js';
export type {
  PackDraftField,
  PackDraftReply,
  PackDraftRequest,
  PackDraftSnapshot,
  PackDraftUpdate,
} from './pack-authoring-draft.js';

/** Pack discovery and producers expose the same ordered vocabulary as built-in assets. */
export type ScriptablePackAssetKind = Asset['kind'];
export const SCRIPTABLE_PACK_ASSET_KINDS = builtinAssetKinds();

export function isScriptablePackAssetKind(value: string): value is ScriptablePackAssetKind {
  return (SCRIPTABLE_PACK_ASSET_KINDS as readonly string[]).includes(value);
}

export function isPackageId(value: unknown): value is PackageId {
  return value instanceof Uint8Array && value.byteLength === 16;
}

/** Convert a UUID literal into the distinct Pack-level identity brand. */
export function definePackageId(value: string | PackageId): PackageId {
  if (isPackageId(value)) return value.slice() as PackageId;
  const parsed = PackageId.parse(value);
  if (!parsed.ok) {
    const error = authoringError(
      'pack-package-id-invalid',
      'a 36-character RFC 4122 UUID packageId',
      'use PackageId.random() or repair the packageId literal before loading the Pack',
      { value },
      value,
    );
    throw Object.assign(new TypeError(error.hint), error);
  }
  return parsed.value;
}

export interface RuntimePackOutputDeclaration {
  readonly packageId: PackageId;
  readonly runtime?:
    | { readonly outputs?: Readonly<Record<string, string>> | undefined }
    | undefined;
}

export function projectScriptablePackRuntimeOutputs(
  definition: RuntimePackOutputDeclaration,
): readonly { readonly guid: string; readonly sourceKey: string; readonly kind: string }[] {
  return Object.entries(definition.runtime?.outputs ?? {}).map(([sourceKey, kind]) => ({
    guid: AssetGuidCodec.format(AssetGuidCodec.derive(definition.packageId, sourceKey)),
    sourceKey,
    kind,
  }));
}
