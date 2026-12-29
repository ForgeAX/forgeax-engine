// Reimport preserves GUIDs by semantic sourceKey, then by (kind, sourceIndex).
// Validate the complete output set before minting any new identity.

import { AssetGuid, TEXTURE_CONTENT_SOURCE_KEY_PREFIX } from '@forgeax/engine-pack/guid';
import type { ImportSubAsset } from '@forgeax/engine-types';
import { err, ok, type Result } from './errors.js';
import type { GltfDiagnosticsIr } from './parse-gltf.js';
import { deriveGltfSourceKeys, type GltfSourceKeyError } from './source-key.js';
import { type GltfDocItem, subAssetKey } from './sub-asset-key.js';

export type { GltfDocItem, SubAssetKey } from './sub-asset-key.js';
export { subAssetKey };

export interface GltfMetaJson {
  readonly schemaVersion: 1;
  readonly kind: 'external-asset-package';
  readonly importer: 'gltf';
  readonly source: string;
  readonly subAssets: readonly ImportSubAsset[];
  readonly sourceOverrides?:
    | Readonly<Record<string, Readonly<Record<string, unknown>>>>
    | undefined;
  readonly sourceOverrideDescriptors?: readonly import('@forgeax/engine-types').SourceOverrideDescriptor[];
  readonly importSettings: {
    readonly defaultSceneIndex: number;
    readonly standardMaterialGuid?: string;
    readonly downscaleMaxDimension?: number;
    /** `'content'` derives each texture GUID from its bytes and decode settings. */
    readonly textureIdentity?: 'content';
    readonly mipmap?: unknown;
    readonly compressionMode?: unknown;
    readonly diagnostics: Pick<
      GltfDiagnosticsIr,
      'nodeNames' | 'unsupportedExtensions' | 'matrixTrsCoexistNodes'
    > & { readonly hasMorphTargets?: true };
  };
}

export interface ReimportReuseValue {
  readonly subAssets: readonly ImportSubAsset[];
}

export type ReimportReuseResult = Result<ReimportReuseValue, GltfSourceKeyError>;

/**
 * Apply the two-stage reuse algorithm to a freshly parsed item list.
 * Returns the new `subAssets[]` array (preserving item order), or a
 * structured source-key conflict before any output is published.
 *
 * Pure function: no fs / network / global state. `AssetGuid.random()` is
 * the only entropy source; deterministic in absence of new items.
 */
export function reimportReuseMeta(
  items: readonly GltfDocItem[],
  existingMeta: GltfMetaJson | undefined,
): ReimportReuseResult {
  const sourceKeys = deriveGltfSourceKeys(items);
  if (!sourceKeys.ok) return err(sourceKeys.error);

  const stage1Index = new Map<string, ImportSubAsset>();
  const stage2Index = new Map<string, ImportSubAsset>();
  if (existingMeta !== undefined) {
    for (const entry of existingMeta.subAssets) {
      // A content identity belongs to the bytes, not to this source slot; the
      // producer derives it again or mints a fresh source identity.
      if (entry.sourceKey?.startsWith(TEXTURE_CONTENT_SOURCE_KEY_PREFIX) === true) continue;
      // Source names are display metadata, not identity. Semantic sourceKey
      // remains the stage-1 identity and (kind, sourceIndex) remains the
      // stage-2 locator fallback.
      if (entry.sourceKey !== undefined) stage1Index.set(entry.sourceKey, entry);
      stage2Index.set(`${entry.kind} ${entry.sourceIndex}`, entry);
    }
  }

  // Semantic owners win across the entire new declaration, even when they
  // appear after an inserted output whose locator points at the same old slot.
  const reservedGuids = new Set(
    sourceKeys.items.flatMap((item) => {
      const prior = stage1Index.get(item.sourceKey);
      return prior === undefined ? [] : [prior.guid.toLowerCase()];
    }),
  );
  const assignedGuids = new Set<string>();
  const subAssets: ImportSubAsset[] = [];
  for (const item of sourceKeys.items) {
    const semantic = stage1Index.get(item.sourceKey);
    const locator = stage2Index.get(`${item.kind} ${item.sourceIndex}`);
    const reused =
      semantic ??
      (locator !== undefined &&
      !reservedGuids.has(locator.guid.toLowerCase()) &&
      !assignedGuids.has(locator.guid.toLowerCase())
        ? locator
        : undefined);
    const guid = reused?.guid ?? AssetGuid.format(AssetGuid.random());
    assignedGuids.add(guid.toLowerCase());
    subAssets.push({
      guid,
      sourceIndex: item.sourceIndex,
      kind: item.kind,
      sourceKey: item.sourceKey,
      ...(item.name === undefined ? {} : { name: item.name }),
    });
  }

  return ok({ subAssets });
}
