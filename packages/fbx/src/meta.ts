import { AssetGuid } from '@forgeax/engine-pack/guid';
import type { ImportSubAsset } from '@forgeax/engine-types';
import { isValidAssetGuidString } from '@forgeax/engine-types';
import { sourceKeyForFbxOutput } from './fbx-importer.js';
import type { FbxRawAnimDoc } from './parse-animation-clip.js';
import type { FbxRawMaterial } from './parse-material.js';
import type { FbxRawDocument } from './parse-mesh.js';
import type { FbxRawNodes } from './parse-scene.js';
import type { FbxRawSkeletonDoc } from './parse-skeleton.js';
import type { FbxRawSkinDoc } from './parse-skin.js';
import type { FbxRawTexture } from './parse-texture.js';

interface FbxMetaDocument {
  readonly schemaVersion: 1;
  readonly kind: 'external-asset-package';
  readonly importer: 'fbx';
  readonly source: string;
  readonly importSettings: Readonly<Record<string, unknown>>;
  readonly subAssets: readonly ImportSubAsset[];
  readonly sourceOverrides?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly sourceOverrideDescriptors?: readonly Readonly<Record<string, unknown>>[];
}

interface FbxMetaSourceItem {
  readonly kind: string;
  readonly sourceIndex: number;
  readonly name?: string;
}

interface FbxMetaError {
  readonly code: 'fbx-meta-source-key-conflict';
  readonly expected: string;
  readonly hint: string;
  readonly detail: {
    readonly key: string;
    readonly entries: readonly FbxMetaSourceItem[];
  };
}

export type FbxMetaSourceDocument = FbxRawDocument &
  FbxRawNodes &
  FbxRawSkeletonDoc &
  FbxRawSkinDoc &
  FbxRawAnimDoc & {
    readonly materials?: readonly FbxRawMaterial[];
    readonly textures?: readonly FbxRawTexture[];
  };

function displayName(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

function pushNamedItems(
  items: FbxMetaSourceItem[],
  kind: string,
  entries: readonly { readonly name?: unknown }[] | undefined,
): void {
  for (const [sourceIndex, entry] of (entries ?? []).entries()) {
    const name = displayName(entry?.name);
    items.push({ kind, sourceIndex, ...(name === undefined ? {} : { name }) });
  }
}

/**
 * Project exactly the FBX outputs that `toAssetPack` can emit. The CLI uses
 * this same topology to author GUID-bearing Meta before the shared import
 * runner is invoked; it does not infer a scene from node names or source paths.
 */
function fbxMetaSourceItems(doc: FbxMetaSourceDocument): readonly FbxMetaSourceItem[] {
  const items: FbxMetaSourceItem[] = [];
  pushNamedItems(items, 'mesh', doc.meshes);
  if ((doc.materials ?? []).length === 0) items.push({ kind: 'material', sourceIndex: 0 });
  else pushNamedItems(items, 'material', doc.materials);

  for (const [index, texture] of (doc.textures ?? []).entries()) {
    const sourceIndex =
      typeof texture?.sourceIndex === 'number' &&
      Number.isInteger(texture.sourceIndex) &&
      texture.sourceIndex >= 0
        ? texture.sourceIndex
        : index;
    const name = displayName(texture?.name) ?? displayName(texture?.filePath);
    items.push({ kind: 'texture', sourceIndex, ...(name === undefined ? {} : { name }) });
  }

  if ((doc.skeletons?.[0]?.jointCount ?? 0) > 0) items.push({ kind: 'skeleton', sourceIndex: 0 });
  if ((doc.skins?.[0]?.vertexCount ?? 0) > 0) items.push({ kind: 'skin', sourceIndex: 0 });
  pushNamedItems(items, 'animation-clip', doc.clips);

  // `toAssetPack` always publishes one scene, including an empty source.
  items.push({ kind: 'scene', sourceIndex: 0 });
  return items;
}

function sourceKeys(
  items: readonly FbxMetaSourceItem[],
):
  | { readonly ok: true; readonly keys: readonly string[] }
  | { readonly ok: false; readonly error: FbxMetaError } {
  const conflict = (
    expected: string,
    hint: string,
    key: string,
    entries: readonly FbxMetaSourceItem[],
  ) => ({
    ok: false as const,
    error: {
      code: 'fbx-meta-source-key-conflict' as const,
      expected,
      hint,
      detail: { key, entries },
    },
  });
  const keys: string[] = [];
  const seen = new Map<string, FbxMetaSourceItem>();
  for (const item of items) {
    const base = sourceKeyForFbxOutput(item);
    if (base === undefined) {
      return conflict(
        'every FBX output to have a stable semantic source key',
        'name the FBX output or repair the producer topology before importing',
        '',
        [item],
      );
    }
    const prior = seen.get(base);
    if (prior !== undefined) {
      return conflict(
        'FBX output source keys to be unique within one source package',
        'name each otherwise anonymous FBX output; sourceIndex is only a locator',
        base,
        [prior, item],
      );
    }
    seen.set(base, item);
    keys.push(base);
  }
  return { ok: true, keys };
}

export interface FbxMetaPreviousDocument {
  readonly importer: 'fbx';
  readonly subAssets: readonly ImportSubAsset[];
  readonly importSettings: Readonly<Record<string, unknown>>;
  readonly sourceOverrides?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly sourceOverrideDescriptors?: readonly Readonly<Record<string, unknown>>[];
}

function isFbxMetaSubAsset(value: unknown): value is ImportSubAsset {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const c = value as Record<string, unknown>;
  return (
    isValidAssetGuidString(c.guid) &&
    typeof c.sourceIndex === 'number' &&
    Number.isInteger(c.sourceIndex) &&
    c.sourceIndex >= 0 &&
    typeof c.kind === 'string' &&
    c.kind.length > 0 &&
    (c.sourceKey === undefined || (typeof c.sourceKey === 'string' && c.sourceKey.length > 0)) &&
    (c.name === undefined || typeof c.name === 'string')
  );
}

/**
 * Create a stable FBX Meta document from parsed source facts. Existing GUIDs
 * are matched first by producer sourceKey and then by `(kind, sourceIndex)`.
 */
export function createFbxMeta(
  doc: FbxMetaSourceDocument,
  source: string,
  previous?: FbxMetaPreviousDocument,
):
  | { readonly ok: true; readonly value: FbxMetaDocument }
  | { readonly ok: false; readonly error: FbxMetaError } {
  const items = fbxMetaSourceItems(doc);
  const keys = sourceKeys(items);
  if (!keys.ok) return keys;

  const byKey = new Map<string, ImportSubAsset>();
  const byLocator = new Map<string, ImportSubAsset>();
  for (const entry of previous?.subAssets ?? []) {
    if (!isValidAssetGuidString(entry.guid)) continue;
    if (typeof entry.sourceKey === 'string') byKey.set(entry.sourceKey, entry);
    byLocator.set(`${entry.kind}:${entry.sourceIndex}`, entry);
  }

  const subAssets = items.map((item, index): ImportSubAsset => {
    const key = keys.keys[index] as string;
    const reused = byKey.get(key) ?? byLocator.get(`${item.kind}:${item.sourceIndex}`);
    return {
      guid: reused?.guid ?? AssetGuid.format(AssetGuid.random()),
      sourceIndex: item.sourceIndex,
      kind: item.kind,
      sourceKey: reused?.sourceKey ?? key,
      ...(item.name === undefined ? {} : { name: item.name }),
    };
  });

  return {
    ok: true,
    value: {
      schemaVersion: 1,
      kind: 'external-asset-package',
      importer: 'fbx',
      source,
      importSettings: previous?.importSettings ?? {},
      subAssets,
      ...(previous?.sourceOverrides === undefined
        ? {}
        : { sourceOverrides: previous.sourceOverrides }),
      ...(previous?.sourceOverrideDescriptors === undefined
        ? {}
        : { sourceOverrideDescriptors: previous.sourceOverrideDescriptors }),
    },
  };
}

export function isFbxMetaDocument(value: unknown): value is FbxMetaPreviousDocument {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const c = value as Record<string, unknown>;
  return (
    c.importer === 'fbx' &&
    Array.isArray(c.subAssets) &&
    c.subAssets.every(isFbxMetaSubAsset) &&
    c.importSettings !== null &&
    typeof c.importSettings === 'object' &&
    !Array.isArray(c.importSettings)
  );
}
