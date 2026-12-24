// Multi-material Cluster LOD GPU range-table validation/packing, atomic per-instance
// submesh queue admission, and contiguous batch-tuple grouping helpers.

import type { DirectRowIndirectObjectInfo } from '../direct-row-indirect.js';
import type { MaterialId, MeshId } from '../kernel-primitives.js';
import type { SceneObjectRecord } from '../scene-objects.js';
import type { CachedMaterialRecord, CachedMeshRecord } from '../standard-renderer-resources.js';
import {
  CLUSTER_LOD_CLUSTER_STRIDE_BYTES,
  type ClusterLodAssetTables,
  type ClusterLodFallbackSubmeshItem,
  type ClusterLodMaterialRangeItem,
} from './cluster-lod-types.js';

const F32_BITS_BUF = new ArrayBuffer(4);
const F32_BITS_VIEW = new DataView(F32_BITS_BUF);

function f32Bits(v: number): number {
  const f = Math.fround(v);
  if (f === 0 || Object.is(f, -0)) return 0;
  F32_BITS_VIEW.setFloat32(0, f, true);
  return F32_BITS_VIEW.getUint32(0, true);
}

export function formatWorldTransformKey(world: ArrayLike<number>, offset = 0): string {
  let out = '';
  for (let i = 0; i < 16; i++) {
    if (i > 0) out += ':';
    out += f32Bits(world[offset + i] ?? 0).toString(36);
  }
  return out;
}

export interface ValidatedClusterLodMaterialPack {
  readonly ok: true;
  readonly sectionCount: number;
  readonly materialSlots: readonly number[];
  readonly fallbackSubmeshes: readonly ClusterLodFallbackSubmeshItem[];
  readonly gpuSourceIndicesBytes: Uint8Array;
}

function validateFallbackSubmeshItems(
  materialSlots: readonly number[],
  subs: readonly ClusterLodFallbackSubmeshItem[],
  fallbackIndexCount: number,
): string | undefined {
  if (materialSlots.length < 1 || materialSlots.length > 255) {
    return `materialSlots length (${materialSlots.length}) must be in [1, 255]`;
  }
  if (subs.length !== materialSlots.length) {
    return `fallbackSubmeshes length (${subs.length}) !== materialSlots length (${materialSlots.length})`;
  }
  let cursor = 0;
  for (let m = 0; m < subs.length; m++) {
    const s = subs[m];
    if (
      s === undefined ||
      s.firstIndex !== cursor ||
      s.indexCount < 0 ||
      s.indexCount % 3 !== 0 ||
      s.materialSlot !== materialSlots[m]
    ) {
      return `invalid fallbackSubmeshes[${m}] slice`;
    }
    cursor += s.indexCount;
  }
  return cursor === fallbackIndexCount
    ? undefined
    : `fallbackSubmeshes sum (${cursor}) !== fallbackIndexCount (${fallbackIndexCount})`;
}

function validateClusterRangesList(
  t: ClusterLodAssetTables,
  rangesList: readonly (readonly ClusterLodMaterialRangeItem[])[],
  sectionCount: number,
): string | undefined {
  if (rangesList.length !== t.clusterCount) {
    return `clusterMaterialRanges length (${rangesList.length}) !== clusterCount (${t.clusterCount})`;
  }
  const clDv = new DataView(
    t.clustersBytes.buffer,
    t.clustersBytes.byteOffset,
    t.clustersBytes.byteLength,
  );
  for (let c = 0; c < t.clusterCount; c++) {
    const idxCount = clDv.getUint32(c * CLUSTER_LOD_CLUSTER_STRIDE_BYTES + 12, true);
    const expectedTris = Math.floor(idxCount / 3);
    const cr = rangesList[c];
    if (cr === undefined || cr.length < 1) return `cluster ${c} has empty materialRanges`;
    let cursor = 0;
    for (let r = 0; r < cr.length; r++) {
      const rng = cr[r] as ClusterLodMaterialRangeItem;
      if (
        !Number.isInteger(rng.materialIndex) ||
        rng.materialIndex < 0 ||
        rng.materialIndex >= sectionCount ||
        rng.firstTriangle !== cursor ||
        rng.triangleCount < 1 ||
        rng.firstTriangle > 0xffff ||
        rng.triangleCount > 0xffff
      ) {
        return `cluster ${c} materialRanges[${r}] invalid`;
      }
      cursor += rng.triangleCount;
    }
    if (cursor !== expectedTris) {
      return `cluster ${c} materialRanges cover ${cursor} triangles, expected ${expectedTris}`;
    }
  }
  return undefined;
}

/**
 * Validates optional multi-material tables on `ClusterLodAssetTables` and packs the GPU
 * `sourceIndicesBuffer` payload. Single-section assets add zero extra bytes.
 */
export function validateAndPackClusterLodMaterialTables(
  t: ClusterLodAssetTables,
): ValidatedClusterLodMaterialPack | { readonly ok: false; readonly detail: string } {
  const rawIdxBytes = new Uint8Array(t.indices.buffer, t.indices.byteOffset, t.indices.byteLength);
  const hasMulti =
    (t.materialSlots !== undefined && t.materialSlots.length > 1) ||
    (t.fallbackSubmeshes !== undefined && t.fallbackSubmeshes.length > 1);
  if (!hasMulti) {
    const slot0 = t.materialSlots?.[0] ?? t.fallbackSubmeshes?.[0]?.materialSlot ?? 0;
    if (t.clusterMaterialRanges !== undefined) {
      const errMsg = validateClusterRangesList(t, t.clusterMaterialRanges, 1);
      if (errMsg !== undefined) return { ok: false, detail: errMsg };
    }
    return {
      ok: true,
      sectionCount: 1,
      materialSlots: [slot0],
      fallbackSubmeshes: [
        { firstIndex: 0, indexCount: t.fallbackIndices.length, materialSlot: slot0 },
      ],
      gpuSourceIndicesBytes: rawIdxBytes,
    };
  }

  const materialSlots = t.materialSlots ?? t.fallbackSubmeshes?.map((s) => s.materialSlot) ?? [0];
  const fallbackSubmeshes = t.fallbackSubmeshes;
  const clusterMaterialRanges = t.clusterMaterialRanges;
  if (fallbackSubmeshes === undefined || clusterMaterialRanges === undefined) {
    return {
      ok: false,
      detail:
        'multi-material Cluster LOD tables require fallbackSubmeshes and clusterMaterialRanges',
    };
  }
  const fbErr = validateFallbackSubmeshItems(
    materialSlots,
    fallbackSubmeshes,
    t.fallbackIndices.length,
  );
  if (fbErr !== undefined) return { ok: false, detail: fbErr };
  const rngErr = validateClusterRangesList(t, clusterMaterialRanges, materialSlots.length);
  if (rngErr !== undefined) return { ok: false, detail: rngErr };

  let totalRanges = 0;
  for (const cr of clusterMaterialRanges) totalRanges += cr.length;
  const tableWords = t.clusterCount * 2 + totalRanges * 2;
  const combinedWords = new Uint32Array(t.indices.length + tableWords + 1);
  combinedWords.set(t.indices, 0);
  const tableBase = t.indices.length;
  let relCursor = t.clusterCount * 2;
  for (let c = 0; c < t.clusterCount; c++) {
    const cr = clusterMaterialRanges[c] as readonly ClusterLodMaterialRangeItem[];
    combinedWords[tableBase + c * 2] = relCursor >>> 0;
    combinedWords[tableBase + c * 2 + 1] = cr.length >>> 0;
    for (let r = 0; r < cr.length; r++) {
      const rng = cr[r] as ClusterLodMaterialRangeItem;
      combinedWords[tableBase + relCursor] = rng.materialIndex >>> 0;
      combinedWords[tableBase + relCursor + 1] =
        ((rng.firstTriangle & 0xffff) | ((rng.triangleCount & 0xffff) << 16)) >>> 0;
      relCursor += 2;
    }
  }
  combinedWords[combinedWords.length - 1] = tableBase >>> 0;
  return {
    ok: true,
    sectionCount: materialSlots.length,
    materialSlots,
    fallbackSubmeshes,
    gpuSourceIndicesBytes: new Uint8Array(
      combinedWords.buffer,
      combinedWords.byteOffset,
      combinedWords.byteLength,
    ),
  };
}

/**
 * Computes the set of `objectId`s belonging to complete, all-opaque multi-material geometric
 * instances (`submeshStart = 0 .. M - 1`). If ANY submesh slot of an instance fails admission
 * (e.g. transparent/masked material) or is in `excludedObjectIds`, ALL slots of that instance
 * stay together on the ordinary mesh path.
 */
export function collectAdmittedMultiMaterialObjectIds(args: {
  readonly rows: Iterable<SceneObjectRecord>;
  readonly excludedObjectIds?: ReadonlySet<number> | undefined;
  readonly meshesById: ReadonlyMap<MeshId, CachedMeshRecord>;
  readonly materialsById: ReadonlyMap<MaterialId, CachedMaterialRecord>;
  readonly getSectionCount: (meshId: MeshId) => number;
  readonly isRowAdmissible: (
    row: SceneObjectRecord,
    mesh: CachedMeshRecord | undefined,
    mat: CachedMaterialRecord | undefined,
  ) => boolean;
}): Set<number> {
  const grouped = new Map<string, SceneObjectRecord[]>();
  for (const row of args.rows) {
    const secCount = args.getSectionCount(row.meshId);
    if (secCount <= 1) continue;
    const key = `${row.meshId}|${formatWorldTransformKey(row.world, row.offset)}`;
    let list = grouped.get(key);
    if (list === undefined) {
      list = [];
      grouped.set(key, list);
    }
    list.push(row);
  }

  const admitted = new Set<number>();
  for (const list of grouped.values()) {
    const first = list[0];
    if (first === undefined) continue;
    const secCount = args.getSectionCount(first.meshId);
    const bySub: SceneObjectRecord[][] = Array.from({ length: secCount }, () => []);
    for (const r of list) {
      if (r.submeshStart >= 0 && r.submeshStart < secCount) {
        (bySub[r.submeshStart] as SceneObjectRecord[]).push(r);
      }
    }
    for (const bucket of bySub) bucket.sort((a, b) => a.objectId - b.objectId);
    const tupleCount = Math.min(...bySub.map((b) => b.length));
    for (let k = 0; k < tupleCount; k++) {
      let allOk = true;
      for (let m = 0; m < secCount; m++) {
        const r = (bySub[m] as SceneObjectRecord[])[k] as SceneObjectRecord;
        if (args.excludedObjectIds?.has(r.objectId) === true) {
          allOk = false;
          break;
        }
        const mesh = args.meshesById.get(r.meshId);
        const mat = args.materialsById.get(r.materialId);
        if (!args.isRowAdmissible(r, mesh, mat)) {
          allOk = false;
          break;
        }
      }
      if (allOk) {
        for (let m = 0; m < secCount; m++) {
          admitted.add(((bySub[m] as SceneObjectRecord[])[k] as SceneObjectRecord).objectId);
        }
      }
    }
  }
  return admitted;
}

export interface MultiMaterialCandidateTuple<T> {
  readonly leader: T;
  readonly members: readonly T[];
}

export function groupMultiMaterialCandidatesIntoTuples<
  T extends {
    readonly objectId: number;
    readonly obj: DirectRowIndirectObjectInfo;
  },
>(candidates: readonly T[], sectionCount: number): readonly MultiMaterialCandidateTuple<T>[] {
  if (sectionCount <= 1) {
    return candidates.map((c) => ({ leader: c, members: [c] }));
  }
  const byTransform = new Map<string, T[]>();
  for (const c of candidates) {
    const key = formatWorldTransformKey(c.obj.world, c.obj.offset);
    let list = byTransform.get(key);
    if (list === undefined) {
      list = [];
      byTransform.set(key, list);
    }
    list.push(c);
  }

  const tuples: MultiMaterialCandidateTuple<T>[] = [];
  for (const list of byTransform.values()) {
    const bySub: T[][] = Array.from({ length: sectionCount }, () => []);
    for (const item of list) {
      const s = item.obj.submeshStart;
      if (s >= 0 && s < sectionCount) (bySub[s] as T[]).push(item);
    }
    for (const b of bySub) b.sort((a, b) => a.objectId - b.objectId);
    const tupleCount = Math.min(...bySub.map((b) => b.length));
    for (let k = 0; k < tupleCount; k++) {
      const members: T[] = [];
      for (let m = 0; m < sectionCount; m++) {
        members.push((bySub[m] as T[])[k] as T);
      }
      tuples.push({ leader: members[0] as T, members });
    }
  }
  return tuples;
}

/**
 * rebuilds per-material `fallbackIndices` and `fallbackSubmeshes` for a streamed snapshot's
 * active cluster subset so single-instance overflow fallback draws exact material sections.
 */
export function buildStreamingSnapshotMaterialFallback(args: {
  readonly materialSlots: readonly number[];
  readonly pubClusters: readonly {
    readonly sourceClusterId: number;
    readonly producer: number;
    readonly consumer: number;
    readonly firstIndex: number;
    readonly indexCount: number;
  }[];
  readonly allIndices: Uint32Array;
  readonly rootClusterMaterialRanges: readonly (readonly ClusterLodMaterialRangeItem[])[];
}): {
  readonly materialSlots: readonly number[];
  readonly fallbackIndices: Uint32Array;
  readonly fallbackSubmeshes: readonly ClusterLodFallbackSubmeshItem[];
  readonly pubClusterMaterialRanges: readonly (readonly ClusterLodMaterialRangeItem[])[];
} {
  const sourceSlotCount = Math.max(1, args.materialSlots.length);
  const usedSourceSectionFlags = new Uint8Array(sourceSlotCount);
  const rawClusterRanges: (readonly ClusterLodMaterialRangeItem[])[] = [];

  for (const cl of args.pubClusters) {
    const ranges = args.rootClusterMaterialRanges[cl.sourceClusterId] ?? [
      { materialIndex: 0, firstTriangle: 0, triangleCount: Math.floor(cl.indexCount / 3) },
    ];
    rawClusterRanges.push(ranges);
    for (const rng of ranges) {
      const clamped = Math.min(sourceSlotCount - 1, Math.max(0, rng.materialIndex));
      if (rng.triangleCount > 0) usedSourceSectionFlags[clamped] = 1;
    }
  }

  const activeSourceIndices: number[] = [];
  for (let m = 0; m < sourceSlotCount; m++) {
    if (usedSourceSectionFlags[m] === 1) activeSourceIndices.push(m);
  }
  if (activeSourceIndices.length === 0) activeSourceIndices.push(0);

  const sourceToActiveSection = new Int32Array(sourceSlotCount).fill(0);
  const snapshotMaterialSlots: number[] = [];
  for (let activeIdx = 0; activeIdx < activeSourceIndices.length; activeIdx++) {
    const srcIdx = activeSourceIndices[activeIdx] as number;
    sourceToActiveSection[srcIdx] = activeIdx;
    snapshotMaterialSlots.push(args.materialSlots[srcIdx] ?? srcIdx);
  }

  const activeSectionCount = snapshotMaterialSlots.length;
  const buckets: number[][] = Array.from({ length: activeSectionCount }, () => []);
  const pubClusterMaterialRanges: (readonly ClusterLodMaterialRangeItem[])[] = [];

  for (let c = 0; c < args.pubClusters.length; c++) {
    const cl = args.pubClusters[c] as (typeof args.pubClusters)[number];
    const ranges = rawClusterRanges[c] as readonly ClusterLodMaterialRangeItem[];
    const remapped = ranges.map((rng) => {
      const srcIdx = Math.min(sourceSlotCount - 1, Math.max(0, rng.materialIndex));
      return {
        materialIndex: sourceToActiveSection[srcIdx] as number,
        firstTriangle: rng.firstTriangle,
        triangleCount: rng.triangleCount,
      };
    });
    pubClusterMaterialRanges.push(remapped);
    if (cl.producer !== 0) continue;
    for (const rng of remapped) {
      const dst = buckets[rng.materialIndex] as number[];
      const start = cl.firstIndex + rng.firstTriangle * 3;
      const end = start + rng.triangleCount * 3;
      for (let i = start; i < end; i++) {
        dst.push(args.allIndices[i] as number);
      }
    }
  }

  let total = 0;
  for (const b of buckets) total += b.length;
  const fallbackIndices = new Uint32Array(total);
  const fallbackSubmeshes: ClusterLodFallbackSubmeshItem[] = [];
  let cursor = 0;
  for (let m = 0; m < activeSectionCount; m++) {
    const b = buckets[m] as number[];
    for (let i = 0; i < b.length; i++) fallbackIndices[cursor + i] = b[i] as number;
    fallbackSubmeshes.push({
      firstIndex: cursor,
      indexCount: b.length,
      materialSlot: snapshotMaterialSlots[m] as number,
    });
    cursor += b.length;
  }
  return {
    materialSlots: snapshotMaterialSlots,
    fallbackIndices,
    fallbackSubmeshes,
    pubClusterMaterialRanges,
  };
}
