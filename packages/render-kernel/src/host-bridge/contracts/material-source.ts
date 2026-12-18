import type { Asset } from '@forgeax/engine-types';
export type MaterialSourceSnapshot = Readonly<Record<'root' | 'revision', number>> & {
  readonly assets: readonly Readonly<{
    handle: number;
    revision: number;
    value?: Asset;
    source?: Readonly<{ guid: string; sourceKey?: string }>;
  }>[];
};
export type MaterialSourceReferences = Readonly<{
  root: number;
  revision: number;
  assets: readonly Readonly<{
    handle: number;
    revision: number;
    source?: Readonly<{ guid: string; sourceKey?: string }>;
  }>[];
}>;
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
