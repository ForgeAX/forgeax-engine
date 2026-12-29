// @forgeax/engine-geometry - Pure-data multi-bucket mesh accumulator.
//
// Zero-ECS helper for procedural kits and Pack builds: accumulates MeshAssets
// into keyed material/group buckets, applies optional TRS or point-to-point
// transforms, and builds merged MeshAssets per non-empty bucket.

import { type AssetError, type MeshAsset, ok, type Result } from '@forgeax/engine-types';
import {
  type GeometryTransformTRS,
  mergeGeometries,
  type OrientGeometryBetweenOptions,
  orientGeometryBetween,
  transformGeometry,
} from './batch-transform';

/**
 * Pure-data mesh accumulator grouped by arbitrary key `K` (e.g. material name).
 * Avoids empty/single-item merge pitfalls by omitting empty buckets, returning
 * single-mesh buckets directly, and merging multi-mesh buckets via `mergeGeometries`.
 */
export class GeometryBatcher<K = string> {
  private readonly buckets = new Map<K, MeshAsset[]>();

  /** Append an existing `MeshAsset` to bucket `key`. */
  add(key: K, mesh: MeshAsset): this {
    let list = this.buckets.get(key);
    if (list === undefined) {
      list = [];
      this.buckets.set(key, list);
    }
    list.push(mesh);
    return this;
  }

  /** Transform `mesh` by a column-major 4x4 matrix or `GeometryTransformTRS` and append to `key`. */
  addTransformed(
    key: K,
    mesh: MeshAsset,
    transform: Readonly<ArrayLike<number>> | GeometryTransformTRS,
  ): Result<this, AssetError> {
    const transformed = transformGeometry(mesh, transform);
    if (!transformed.ok) return transformed;
    return ok(this.add(key, transformed.value));
  }

  /** Orient and stretch `mesh` from `from` to `to` via `orientGeometryBetween` and append to `key`. */
  addBetween(
    key: K,
    mesh: MeshAsset,
    from: readonly [number, number, number],
    to: readonly [number, number, number],
    options?: OrientGeometryBetweenOptions,
  ): Result<this, AssetError> {
    const oriented = orientGeometryBetween(mesh, from, to, options);
    if (!oriented.ok) return oriented;
    return ok(this.add(key, oriented.value));
  }

  /**
   * Build one `MeshAsset` per non-empty bucket.
   * Single-mesh buckets return their mesh directly; multi-mesh buckets merge via `mergeGeometries`.
   */
  build(): Result<Map<K, MeshAsset>, AssetError> {
    const output = new Map<K, MeshAsset>();
    for (const [key, list] of this.buckets) {
      if (list.length === 0) continue;
      if (list.length === 1) {
        output.set(key, list[0] as MeshAsset);
        continue;
      }
      const merged = mergeGeometries(list);
      if (!merged.ok) return merged;
      output.set(key, merged.value);
    }
    return ok(output);
  }

  /** Keys of all non-empty buckets in insertion order. */
  keys(): K[] {
    const result: K[] = [];
    for (const [key, list] of this.buckets) {
      if (list.length > 0) result.push(key);
    }
    return result;
  }

  /** Number of meshes accumulated in `key`, or total across all buckets when `key` is omitted. */
  count(key?: K): number {
    if (key !== undefined) {
      return this.buckets.get(key)?.length ?? 0;
    }
    let total = 0;
    for (const list of this.buckets.values()) {
      total += list.length;
    }
    return total;
  }

  /** Remove all accumulated meshes and buckets. */
  clear(): void {
    this.buckets.clear();
  }
}
