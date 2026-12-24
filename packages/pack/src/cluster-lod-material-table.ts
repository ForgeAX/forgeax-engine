// Versioned multi-material slot, fallback-submesh, and per-cluster non-overlapping
// local triangle range contract, binary serializer/validator, and GPU range-table packer.

import { err, ok, type Result } from '@forgeax/engine-types';

/**
 * Contiguous local triangle interval `[firstTriangle, firstTriangle + triangleCount)`
 * inside one cluster belonging to canonical material section `materialIndex` (`0 .. M - 1`).
 */
export interface ClusterLodMaterialRange {
  readonly materialIndex: number;
  readonly firstTriangle: number;
  readonly triangleCount: number;
}

/**
 * Canonical fallback submesh slice inside `fallbackIndices` (`[firstIndex, firstIndex + indexCount)`),
 * mapped to the asset's `materialSlot` index in `MeshRenderer.materials`.
 */
export interface ClusterLodFallbackSubmesh {
  readonly firstIndex: number;
  readonly indexCount: number;
  readonly materialSlot: number;
}

export interface ClusterLodMaterialTables {
  readonly materialSlots: readonly number[];
  readonly fallbackSubmeshes: readonly ClusterLodFallbackSubmesh[];
  readonly clusterMaterialRanges: readonly (readonly ClusterLodMaterialRange[])[];
}

const MAX_U16 = 0xffff;
const MAX_U32 = 0xffff_ffff;

function isSafeNonNegInt(v: number, max = MAX_U32): boolean {
  return Number.isInteger(v) && v >= 0 && v <= max;
}

export function isTrivialSingleSlotZeroMaterialTables(
  tables:
    | {
        readonly materialSlots?: readonly number[] | undefined;
        readonly fallbackSubmeshes?: readonly ClusterLodFallbackSubmesh[] | undefined;
        readonly clusterMaterialRanges?:
          | readonly (readonly ClusterLodMaterialRange[])[]
          | undefined;
      }
    | undefined,
): boolean {
  if (tables === undefined) return true;
  const slots = tables.materialSlots;
  if (slots !== undefined && (slots.length !== 1 || slots[0] !== 0)) return false;
  const subs = tables.fallbackSubmeshes;
  if (subs !== undefined && (subs.length !== 1 || subs[0]?.materialSlot !== 0)) return false;
  const ranges = tables.clusterMaterialRanges;
  if (ranges !== undefined) {
    for (const cr of ranges) {
      if (cr.length !== 1 || cr[0]?.materialIndex !== 0 || cr[0]?.firstTriangle !== 0) {
        return false;
      }
    }
  }
  return true;
}

export function synthesizeSingleSlotMaterialTables(
  clusterIndexCounts: readonly number[],
  fallbackIndexCount: number,
  materialSlot = 0,
): ClusterLodMaterialTables {
  const clusterMaterialRanges: (readonly ClusterLodMaterialRange[])[] = new Array(
    clusterIndexCounts.length,
  );
  for (let c = 0; c < clusterIndexCounts.length; c++) {
    const triCount = Math.floor((clusterIndexCounts[c] ?? 0) / 3);
    clusterMaterialRanges[c] = [{ materialIndex: 0, firstTriangle: 0, triangleCount: triCount }];
  }
  return {
    materialSlots: [materialSlot],
    fallbackSubmeshes: [{ firstIndex: 0, indexCount: fallbackIndexCount, materialSlot }],
    clusterMaterialRanges,
  };
}

function validateFallbackSubmeshes(
  materialSlots: readonly number[],
  fallbackSubmeshes: readonly ClusterLodFallbackSubmesh[],
  fallbackIndexCount: number,
): Result<void, string> {
  if (materialSlots.length < 1 || materialSlots.length > MAX_U16) {
    return err(`materialSlots length (${materialSlots.length}) must be in [1, ${MAX_U16}]`);
  }
  for (let m = 0; m < materialSlots.length; m++) {
    if (!isSafeNonNegInt(materialSlots[m] as number, MAX_U16)) {
      return err(`materialSlots[${m}] (${String(materialSlots[m])}) is out of uint16 range`);
    }
  }
  if (fallbackSubmeshes.length !== materialSlots.length) {
    return err(
      `fallbackSubmeshes length (${fallbackSubmeshes.length}) !== materialSlots length (${materialSlots.length})`,
    );
  }
  let cursor = 0;
  for (let m = 0; m < fallbackSubmeshes.length; m++) {
    const sub = fallbackSubmeshes[m] as ClusterLodFallbackSubmesh;
    if (
      !isSafeNonNegInt(sub.firstIndex) ||
      !isSafeNonNegInt(sub.indexCount) ||
      sub.firstIndex !== cursor ||
      sub.indexCount % 3 !== 0 ||
      sub.materialSlot !== materialSlots[m]
    ) {
      return err(
        `invalid fallbackSubmesh[${m}]: firstIndex=${sub.firstIndex} (expected ${cursor}), indexCount=${sub.indexCount}, slot=${sub.materialSlot} (expected ${materialSlots[m]})`,
      );
    }
    cursor += sub.indexCount;
  }
  if (cursor !== fallbackIndexCount) {
    return err(`fallbackSubmeshes cover ${cursor} indices, expected ${fallbackIndexCount}`);
  }
  return ok(undefined);
}

function validateSingleClusterRanges(
  clusterIdx: number,
  ranges: readonly ClusterLodMaterialRange[] | undefined,
  expectedTriangles: number,
  sectionCount: number,
): Result<void, string> {
  if (ranges === undefined || ranges.length < 1) {
    return err(`cluster ${clusterIdx} has empty materialRanges`);
  }
  let triCursor = 0;
  let prevMat = -1;
  for (let r = 0; r < ranges.length; r++) {
    const rng = ranges[r] as ClusterLodMaterialRange;
    if (
      !isSafeNonNegInt(rng.materialIndex, sectionCount - 1) ||
      !isSafeNonNegInt(rng.firstTriangle, MAX_U16) ||
      !isSafeNonNegInt(rng.triangleCount, MAX_U16) ||
      rng.triangleCount < 1 ||
      rng.firstTriangle !== triCursor
    ) {
      return err(
        `cluster ${clusterIdx} range[${r}] invalid: mat=${rng.materialIndex}, firstTri=${rng.firstTriangle} (expected ${triCursor}), triCount=${rng.triangleCount}`,
      );
    }
    if (rng.materialIndex === prevMat) {
      return err(`cluster ${clusterIdx} has unmerged adjacent ranges for material ${prevMat}`);
    }
    prevMat = rng.materialIndex;
    triCursor += rng.triangleCount;
  }
  if (triCursor !== expectedTriangles) {
    return err(
      `cluster ${clusterIdx} materialRanges cover ${triCursor} triangles, expected ${expectedTriangles}`,
    );
  }
  return ok(undefined);
}

export function validateClusterLodMaterialTables(args: {
  readonly materialSlots: readonly number[];
  readonly fallbackSubmeshes: readonly ClusterLodFallbackSubmesh[];
  readonly clusterMaterialRanges: readonly (readonly ClusterLodMaterialRange[])[];
  readonly clusterIndexCounts: readonly number[];
  readonly fallbackIndexCount: number;
}): Result<number, string> {
  const fbRes = validateFallbackSubmeshes(
    args.materialSlots,
    args.fallbackSubmeshes,
    args.fallbackIndexCount,
  );
  if (!fbRes.ok) return fbRes;
  if (args.clusterMaterialRanges.length !== args.clusterIndexCounts.length) {
    return err(
      `clusterMaterialRanges length (${args.clusterMaterialRanges.length}) !== clusterCount (${args.clusterIndexCounts.length})`,
    );
  }
  let totalRanges = 0;
  for (let c = 0; c < args.clusterIndexCounts.length; c++) {
    const expectedTris = Math.floor((args.clusterIndexCounts[c] ?? 0) / 3);
    const ranges = args.clusterMaterialRanges[c];
    const cRes = validateSingleClusterRanges(c, ranges, expectedTris, args.materialSlots.length);
    if (!cRes.ok) return cRes;
    totalRanges += (ranges as readonly ClusterLodMaterialRange[]).length;
  }
  return ok(totalRanges);
}

export function expectedMaterialSectionByteLength(
  materialSectionCount: number,
  clusterCount: number,
  materialRangeCount: number,
): number | undefined {
  if (
    !isSafeNonNegInt(materialSectionCount, MAX_U16) ||
    !isSafeNonNegInt(clusterCount) ||
    !isSafeNonNegInt(materialRangeCount)
  ) {
    return undefined;
  }
  const total = materialSectionCount * 12 + clusterCount * 8 + materialRangeCount * 8;
  return Number.isSafeInteger(total) && total <= 0x7fff_ff00 ? total : undefined;
}

/**
 * Binary layout of `sections.materials`:
 * - `M` x 12B fallback submeshes: `[firstIndex: u32, indexCount: u32, materialSlot: u32]`
 * - `clusterCount` x 8B directory: `[firstRange: u32, rangeCount: u32]`
 * - `R` x 8B ranges: `[materialIndex: u32, packedTriSpan: u32]` where `packedTriSpan = (firstTriangle & 0xffff) | (triangleCount << 16)`
 */
export function encodeClusterLodMaterialSectionBytes(tables: ClusterLodMaterialTables): {
  readonly bytes: Uint8Array;
  readonly materialSectionCount: number;
  readonly materialRangeCount: number;
} {
  const mCount = tables.fallbackSubmeshes.length;
  const cCount = tables.clusterMaterialRanges.length;
  let rCount = 0;
  for (const cr of tables.clusterMaterialRanges) rCount += cr.length;

  const byteLen = mCount * 12 + cCount * 8 + rCount * 8;
  const out = new Uint8Array(byteLen);
  const dv = new DataView(out.buffer);
  let cursor = 0;

  for (let m = 0; m < mCount; m++) {
    const sub = tables.fallbackSubmeshes[m] as ClusterLodFallbackSubmesh;
    dv.setUint32(cursor, sub.firstIndex >>> 0, true);
    dv.setUint32(cursor + 4, sub.indexCount >>> 0, true);
    dv.setUint32(cursor + 8, sub.materialSlot >>> 0, true);
    cursor += 12;
  }

  let rangeOffset = 0;
  for (let c = 0; c < cCount; c++) {
    const cr = tables.clusterMaterialRanges[c] as readonly ClusterLodMaterialRange[];
    dv.setUint32(cursor, rangeOffset >>> 0, true);
    dv.setUint32(cursor + 4, cr.length >>> 0, true);
    cursor += 8;
    rangeOffset += cr.length;
  }

  for (let c = 0; c < cCount; c++) {
    const cr = tables.clusterMaterialRanges[c] as readonly ClusterLodMaterialRange[];
    for (let r = 0; r < cr.length; r++) {
      const rng = cr[r] as ClusterLodMaterialRange;
      const packedSpan =
        ((rng.firstTriangle & 0xffff) | ((rng.triangleCount & 0xffff) << 16)) >>> 0;
      dv.setUint32(cursor, rng.materialIndex >>> 0, true);
      dv.setUint32(cursor + 4, packedSpan, true);
      cursor += 8;
    }
  }

  return { bytes: out, materialSectionCount: mCount, materialRangeCount: rCount };
}

export function decodeClusterLodMaterialSectionBytes(args: {
  readonly bytes: Uint8Array;
  readonly byteOffset: number;
  readonly byteLength: number;
  readonly materialSectionCount: number;
  readonly materialRangeCount: number;
  readonly clusterIndexCounts: readonly number[];
  readonly fallbackIndexCount: number;
}): Result<ClusterLodMaterialTables, string> {
  const cCount = args.clusterIndexCounts.length;
  const expectedLen = expectedMaterialSectionByteLength(
    args.materialSectionCount,
    cCount,
    args.materialRangeCount,
  );
  if (expectedLen === undefined || args.byteLength !== expectedLen) {
    return err(
      `material section byteLength (${args.byteLength}) !== expected (${String(expectedLen)})`,
    );
  }
  const dv = new DataView(
    args.bytes.buffer,
    args.bytes.byteOffset + args.byteOffset,
    args.byteLength,
  );
  let cursor = 0;
  const materialSlots: number[] = [];
  const fallbackSubmeshes: ClusterLodFallbackSubmesh[] = [];
  for (let m = 0; m < args.materialSectionCount; m++) {
    const firstIndex = dv.getUint32(cursor, true);
    const indexCount = dv.getUint32(cursor + 4, true);
    const materialSlot = dv.getUint32(cursor + 8, true);
    cursor += 12;
    materialSlots.push(materialSlot);
    fallbackSubmeshes.push({ firstIndex, indexCount, materialSlot });
  }

  const dir: { first: number; count: number }[] = [];
  let expectedCursor = 0;
  for (let c = 0; c < cCount; c++) {
    const first = dv.getUint32(cursor, true);
    const count = dv.getUint32(cursor + 4, true);
    cursor += 8;
    if (first !== expectedCursor || count < 1 || first + count > args.materialRangeCount) {
      return err(
        `cluster ${c} range directory [${first}, ${first + count}) invalid (expected start ${expectedCursor}, total ${args.materialRangeCount})`,
      );
    }
    dir.push({ first, count });
    expectedCursor += count;
  }
  if (expectedCursor !== args.materialRangeCount) {
    return err(
      `cluster range directory sum (${expectedCursor}) !== materialRangeCount (${args.materialRangeCount})`,
    );
  }

  const flatRanges: ClusterLodMaterialRange[] = [];
  for (let r = 0; r < args.materialRangeCount; r++) {
    const materialIndex = dv.getUint32(cursor, true);
    const packedSpan = dv.getUint32(cursor + 4, true);
    cursor += 8;
    flatRanges.push({
      materialIndex,
      firstTriangle: packedSpan & 0xffff,
      triangleCount: (packedSpan >>> 16) & 0xffff,
    });
  }

  const clusterMaterialRanges: (readonly ClusterLodMaterialRange[])[] = dir.map((d) =>
    flatRanges.slice(d.first, d.first + d.count),
  );

  const valid = validateClusterLodMaterialTables({
    materialSlots,
    fallbackSubmeshes,
    clusterMaterialRanges,
    clusterIndexCounts: args.clusterIndexCounts,
    fallbackIndexCount: args.fallbackIndexCount,
  });
  if (!valid.ok) return valid;
  return ok({ materialSlots, fallbackSubmeshes, clusterMaterialRanges });
}

/**
 * Packs per-cluster material ranges into `u32` words appended directly after `indices` inside
 * GPU `s_src_indices` (consuming zero extra storage buffer bindings):
 * - `[0 .. 2*clusterCount)`: `[rangeWordOffsetRelativeToTableStart, rangeCount]` per cluster `cid`
 * - `[2*clusterCount .. 2*clusterCount + 2*totalRanges)`: `[materialIndex, (firstTriangle & 0xffff) | (triangleCount << 16)]`
 */
export function packClusterLodGpuMaterialRangeWords(
  clusterMaterialRanges: readonly (readonly ClusterLodMaterialRange[])[],
): Uint32Array {
  const cCount = clusterMaterialRanges.length;
  let totalRanges = 0;
  for (const cr of clusterMaterialRanges) totalRanges += cr.length;
  const words = new Uint32Array(cCount * 2 + totalRanges * 2);
  let rangeWordCursor = cCount * 2;
  for (let c = 0; c < cCount; c++) {
    const cr = clusterMaterialRanges[c] ?? [];
    words[c * 2] = rangeWordCursor >>> 0;
    words[c * 2 + 1] = cr.length >>> 0;
    for (let r = 0; r < cr.length; r++) {
      const rng = cr[r] as ClusterLodMaterialRange;
      words[rangeWordCursor] = rng.materialIndex >>> 0;
      words[rangeWordCursor + 1] =
        ((rng.firstTriangle & 0xffff) | ((rng.triangleCount & 0xffff) << 16)) >>> 0;
      rangeWordCursor += 2;
    }
  }
  return words;
}

export function resolveClusterTriangleMaterialIndex(
  ranges: readonly ClusterLodMaterialRange[],
  localTriangle: number,
): number {
  for (let r = 0; r < ranges.length; r++) {
    const rng = ranges[r] as ClusterLodMaterialRange;
    if (
      localTriangle >= rng.firstTriangle &&
      localTriangle < rng.firstTriangle + rng.triangleCount
    ) {
      return rng.materialIndex;
    }
  }
  return 0;
}

/**
 * Groups the triangles of a subset of clusters (such as coarsest root clusters) by canonical
 * material section `0 .. M - 1` so fallback / root ordinary submeshes align 1-to-1 with `materialSlots`.
 */
export function buildFallbackSubmeshesFromClusterSubset(args: {
  readonly clusterSlices: readonly {
    readonly clusterId: number;
    readonly firstIndex: number;
    readonly indexCount: number;
  }[];
  readonly sourceIndices: Uint32Array;
  readonly clusterMaterialRanges: readonly (readonly ClusterLodMaterialRange[])[];
  readonly materialSlots: readonly number[];
}): {
  readonly fallbackIndices: Uint32Array;
  readonly fallbackSubmeshes: readonly ClusterLodFallbackSubmesh[];
} {
  const mCount = args.materialSlots.length;
  const buckets: number[][] = Array.from({ length: mCount }, () => []);
  for (const cl of args.clusterSlices) {
    const ranges = args.clusterMaterialRanges[cl.clusterId];
    if (ranges === undefined || ranges.length === 0) {
      const b0 = buckets[0] as number[];
      for (let i = 0; i < cl.indexCount; i++) {
        b0.push(args.sourceIndices[cl.firstIndex + i] as number);
      }
      continue;
    }
    for (const rng of ranges) {
      const dst = buckets[Math.min(mCount - 1, Math.max(0, rng.materialIndex))] as number[];
      const start = cl.firstIndex + rng.firstTriangle * 3;
      const end = start + rng.triangleCount * 3;
      for (let i = start; i < end; i++) {
        dst.push(args.sourceIndices[i] as number);
      }
    }
  }

  let total = 0;
  for (const b of buckets) total += b.length;
  const fallbackIndices = new Uint32Array(total);
  const fallbackSubmeshes: ClusterLodFallbackSubmesh[] = [];
  let cursor = 0;
  for (let m = 0; m < mCount; m++) {
    const b = buckets[m] as number[];
    for (let i = 0; i < b.length; i++) fallbackIndices[cursor + i] = b[i] as number;
    fallbackSubmeshes.push({
      firstIndex: cursor,
      indexCount: b.length,
      materialSlot: args.materialSlots[m] as number,
    });
    cursor += b.length;
  }
  return { fallbackIndices, fallbackSubmeshes };
}
