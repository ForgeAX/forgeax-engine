import type { Asset } from '@forgeax/engine-types';
import { guidText, type ResolveAsset } from './scene-bounds';

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Calls `visit` with every value in a plain data tree, without entering binary buffers. */
function walk(value: unknown, visit: (value: unknown) => void, seen: Set<object>): void {
  visit(value);
  if (typeof value !== 'object' || value === null) return;
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) for (const item of value) walk(item, visit, seen);
  else
    for (const key of Object.keys(value))
      walk((value as Record<string, unknown>)[key], visit, seen);
}

/**
 * Bytes of the binary buffers in one asset payload; a buffer shared by two views counts once. A
 * mesh counts its packed vertices and not the per-attribute views of the same data.
 */
export function payloadBytes(asset: Asset): number {
  const buffers = new Set<ArrayBufferLike>();
  let bytes = 0;
  const { attributes: _views, ...packed } =
    asset.kind === 'mesh' && asset.vertices.byteLength > 0
      ? asset
      : { ...asset, attributes: undefined };
  walk(
    packed,
    (value) => {
      const buffer = ArrayBuffer.isView(value)
        ? value.buffer
        : value instanceof ArrayBuffer
          ? value
          : undefined;
      if (buffer === undefined || buffers.has(buffer)) return;
      buffers.add(buffer);
      bytes += ArrayBuffer.isView(value) ? value.byteLength : buffer.byteLength;
    },
    new Set(),
  );
  return bytes;
}

/**
 * Collects the assets a value names, and the assets those name, into `closure`. A GUID that
 * `resolve` does not know is skipped: it is not an asset of this cook.
 */
export function collectClosure(
  root: unknown,
  resolve: ResolveAsset,
  closure: Map<string, Asset>,
): void {
  const pending: unknown[] = [root];
  for (let value = pending.pop(); value !== undefined; value = pending.pop()) {
    walk(
      value,
      (item) => {
        const guid =
          typeof item === 'string'
            ? GUID.test(item)
              ? item.toLowerCase()
              : undefined
            : item instanceof Uint8Array && item.length === 16
              ? guidText(item)
              : undefined;
        if (guid === undefined || closure.has(guid)) return;
        const asset = resolve(guid);
        if (asset === undefined) return;
        closure.set(guid, asset);
        pending.push(asset);
      },
      new Set(),
    );
  }
}
