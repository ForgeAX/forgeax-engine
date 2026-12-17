import { runtimeAssets } from '@forgeax/engine-assets-runtime/internal';
import type { Asset } from '@forgeax/engine-types';
import type { RenderResourceScope } from './publication/resource-scope';

/** Exact CPU source closure of an accepted material, shared by all of its consumers. */
export interface MaterialSourceSnapshot {
  readonly root: number;
  readonly revision: number;
  readonly assets: readonly Readonly<{
    handle: number;
    revision: number;
    value?: Asset;
    source?: Readonly<{ guid: string; sourceKey?: string }>;
  }>[];
}

/** Clone-safe version references; CPU payloads travel through the exact-version owner. */
export type MaterialSourceReferences = Readonly<{
  root: number;
  revision: number;
  assets: readonly Readonly<{
    handle: number;
    revision: number;
    source?: Readonly<{ guid: string; sourceKey?: string }>;
  }>[];
}>;

/** Capture only at material version admission; an unchanged material reuses this whole fact. */
export function captureMaterialSource(
  scope: RenderResourceScope,
  root: number,
): MaterialSourceSnapshot | undefined {
  const owner = scope.world?.assets;
  if (owner === undefined) return undefined;
  const records = runtimeAssets(owner);
  const captured = records.snapshot(root).unwrap();
  try {
    const assets: MaterialSourceSnapshot['assets'][number][] = [];
    const pending = [root];
    const seen = new Set<number>();
    while (pending.length > 0) {
      const handle = pending.pop();
      if (handle === undefined || seen.has(handle)) continue;
      seen.add(handle);
      const revision = captured.version(handle).unwrap();
      const value = captured.read<Asset>(handle).unwrap();
      const source = scope.sourceForAsset(handle);
      assets.push(
        Object.freeze({
          handle,
          revision,
          value,
          ...(source === undefined ? {} : { source: Object.freeze({ ...source }) }),
        }),
      );
      pending.push(...records.dependencies(handle).unwrap());
    }
    if (!captured.matchesCurrent())
      throw new Error('Material closure changed during source capture');
    return Object.freeze({
      root,
      revision: captured.version(root).unwrap(),
      assets: Object.freeze(assets),
    });
  } finally {
    captured.dispose();
  }
}

export function materialSourceMatchesCurrent(
  scope: RenderResourceScope,
  source: MaterialSourceSnapshot,
): boolean {
  return source.assets.every((asset) => scope.assetRevision(asset.handle) === asset.revision);
}

export function materialSourceReferences(source: MaterialSourceSnapshot): MaterialSourceReferences {
  return Object.freeze({
    root: source.root,
    revision: source.revision,
    assets: Object.freeze(
      source.assets.map(({ handle, revision, source }) =>
        Object.freeze({
          handle,
          revision,
          ...(source === undefined
            ? {}
            : {
                source: Object.freeze({
                  guid: source.guid,
                  ...(source.sourceKey === undefined ? {} : { sourceKey: source.sourceKey }),
                }),
              }),
        }),
      ),
    ),
  });
}

export function isMaterialSourceSnapshot(value: unknown): value is MaterialSourceSnapshot {
  if (
    value === null ||
    typeof value !== 'object' ||
    !('root' in value) ||
    !('revision' in value) ||
    !('assets' in value) ||
    !Number.isSafeInteger(value.root) ||
    (value.root as number) <= 0 ||
    !Number.isSafeInteger(value.revision) ||
    (value.revision as number) < 0 ||
    !Array.isArray(value.assets) ||
    value.assets.length > 65536
  )
    return false;
  const handles = new Set<number>();
  for (const asset of value.assets) {
    if (!validMaterialSourceAsset(asset, handles)) return false;
    handles.add(asset.handle);
  }
  return value.assets.some(
    (asset) => asset.handle === value.root && asset.revision === value.revision,
  );
}

function validMaterialSourceAsset(
  asset: MaterialSourceSnapshot['assets'][number],
  handles: ReadonlySet<number>,
): boolean {
  if (
    asset === null ||
    typeof asset !== 'object' ||
    !Number.isSafeInteger(asset.handle) ||
    asset.handle <= 0 ||
    !Number.isSafeInteger(asset.revision) ||
    asset.revision < 0 ||
    handles.has(asset.handle) ||
    (asset.value !== undefined &&
      (asset.value === null ||
        typeof asset.value !== 'object' ||
        typeof asset.value.kind !== 'string')) ||
    (asset.source !== undefined &&
      (typeof asset.source !== 'object' ||
        asset.source === null ||
        typeof asset.source.guid !== 'string'))
  )
    return false;
  return true;
}
