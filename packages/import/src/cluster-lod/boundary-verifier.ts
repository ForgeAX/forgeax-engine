// Post-decode directed boundary segment multiset & local manifold verifier.
// Compares directed f32 position segments (including all intermediate vertices,
// detecting any T-junctions, missing boundary segments, duplicate internal
// half-edges, or zero-area triangles) directly on decoded vertex coordinates.

const f32Scratch = new ArrayBuffer(4);
const f32View = new DataView(f32Scratch);

export function encodeDecodedPosKey(x: number, y: number, z: number): string {
  const b0 = f32Bits(x);
  const b1 = f32Bits(y);
  const b2 = f32Bits(z);
  return `${b0},${b1},${b2}`;
}

function f32Bits(value: number): number {
  const f = Math.fround(value);
  if (f === 0 || Object.is(f, -0)) return 0;
  f32View.setFloat32(0, f, true);
  return f32View.getUint32(0, true);
}

export interface DecodedBoundaryInspection {
  readonly validManifold: boolean;
  readonly nonDegenerate: boolean;
  readonly boundaryMultiset: ReadonlyMap<string, number>;
  readonly triangleCount: number;
  readonly failureReason?: string;
}

function readPosFromFloatArray(positions: Float32Array, v: number): [number, number, number] {
  return [
    Math.fround(positions[v * 3] as number),
    Math.fround(positions[v * 3 + 1] as number),
    Math.fround(positions[v * 3 + 2] as number),
  ];
}

function readPosFromVertexBytes(
  vertexBytes: Uint8Array,
  strideBytes: number,
  v: number,
): [number, number, number] {
  const view = new DataView(vertexBytes.buffer, vertexBytes.byteOffset, vertexBytes.byteLength);
  const base = v * strideBytes;
  return [
    view.getFloat32(base, true),
    view.getFloat32(base + 4, true),
    view.getFloat32(base + 8, true),
  ];
}

function inspectTrianglesWithReader(
  indices: Uint32Array,
  readVertex: (v: number) => [number, number, number],
): DecodedBoundaryInspection {
  if (indices.length % 3 !== 0) {
    return {
      validManifold: false,
      nonDegenerate: false,
      boundaryMultiset: new Map(),
      triangleCount: 0,
      failureReason: 'index count is not a multiple of 3',
    };
  }

  const directedCounts = new Map<string, number>();
  const undirectedCounts = new Map<string, number>();
  const triCount = indices.length / 3;

  for (let t = 0; t < triCount; t++) {
    const p0 = readVertex(indices[t * 3] as number);
    const p1 = readVertex(indices[t * 3 + 1] as number);
    const p2 = readVertex(indices[t * 3 + 2] as number);

    if (!isPositiveAreaTriangle(p0, p1, p2)) {
      return {
        validManifold: true,
        nonDegenerate: false,
        boundaryMultiset: new Map(),
        triangleCount: triCount,
        failureReason: `degenerate or non-finite triangle at ${t}`,
      };
    }

    const keys = [
      encodeDecodedPosKey(p0[0], p0[1], p0[2]),
      encodeDecodedPosKey(p1[0], p1[1], p1[2]),
      encodeDecodedPosKey(p2[0], p2[1], p2[2]),
    ];

    for (let e = 0; e < 3; e++) {
      const kFrom = keys[e] as string;
      const kTo = keys[(e + 1) % 3] as string;
      const dKey = `${kFrom}->${kTo}`;
      const nextDirected = (directedCounts.get(dKey) ?? 0) + 1;
      if (nextDirected > 1) {
        return {
          validManifold: false,
          nonDegenerate: true,
          boundaryMultiset: new Map(),
          triangleCount: triCount,
          failureReason: `duplicate directed half-edge ${dKey}`,
        };
      }
      directedCounts.set(dKey, nextDirected);

      const uKey = kFrom < kTo ? `${kFrom}|${kTo}` : `${kTo}|${kFrom}`;
      const nextUndirected = (undirectedCounts.get(uKey) ?? 0) + 1;
      if (nextUndirected > 2) {
        return {
          validManifold: false,
          nonDegenerate: true,
          boundaryMultiset: new Map(),
          triangleCount: triCount,
          failureReason: `non-manifold undirected edge ${uKey} (${nextUndirected} faces)`,
        };
      }
      undirectedCounts.set(uKey, nextUndirected);
    }
  }

  const uncancelled = new Map<string, number>();
  for (const [dKey, count] of directedCounts) {
    const sep = dKey.indexOf('->');
    const kFrom = dKey.slice(0, sep);
    const kTo = dKey.slice(sep + 2);
    const revCount = directedCounts.get(`${kTo}->${kFrom}`) ?? 0;
    const rem = count - revCount;
    if (rem > 0) uncancelled.set(dKey, rem);
  }

  return {
    validManifold: true,
    nonDegenerate: true,
    boundaryMultiset: uncancelled,
    triangleCount: triCount,
  };
}

function isPositiveAreaTriangle(
  p0: [number, number, number],
  p1: [number, number, number],
  p2: [number, number, number],
): boolean {
  const abx = p1[0] - p0[0];
  const aby = p1[1] - p0[1];
  const abz = p1[2] - p0[2];
  const acx = p2[0] - p0[0];
  const acy = p2[1] - p0[1];
  const acz = p2[2] - p0[2];
  const cx = aby * acz - abz * acy;
  const cy = abz * acx - abx * acz;
  const cz = abx * acy - aby * acx;
  const area2 = Math.hypot(cx, cy, cz);
  return Number.isFinite(area2) && area2 > 1e-22;
}

/**
 * Inspects decoded `vertexBytes` + `indices` (as consumed by GPU or `evaluateClusterLodCutCpu`)
 * and returns manifold validity, non-degeneracy, and the uncancelled directed boundary segment multiset.
 */
export function inspectDecodedCutTopology(
  indices: Uint32Array,
  vertexBytes: Uint8Array,
  vertexStrideBytes: number,
): DecodedBoundaryInspection {
  return inspectTrianglesWithReader(indices, (v) =>
    readPosFromVertexBytes(vertexBytes, vertexStrideBytes, v),
  );
}

export function areBoundaryMultisetsEqual(
  expected: ReadonlyMap<string, number>,
  actual: ReadonlyMap<string, number>,
  ignoredKeys?: ReadonlySet<string>,
): boolean {
  let expectedSize = 0;
  for (const [k, count] of expected) {
    if (ignoredKeys?.has(k)) continue;
    expectedSize += 1;
    if (actual.get(k) !== count) return false;
  }
  let actualSize = 0;
  for (const [k] of actual) {
    if (ignoredKeys?.has(k)) continue;
    actualSize += 1;
  }
  return expectedSize === actualSize;
}

/**
 * Verifies Section 02 post-decode group replacement acceptance:
 * 1. Surviving parent triangles form a non-degenerate 2-manifold without duplicate directed edges.
 * 2. Strict reduction progress: `parentTriangles < childTriangles`, and either `parentClusters < childClusters`
 *    or `parentClusters === 1`.
 * 3. Directed boundary segment multiset (including all intermediate vertices — zero T-junctions)
 *    matches the protected child group boundary after `f32` position quantization.
 */
function filterMaterialTriangles(
  indices: Uint32Array,
  materials: Uint16Array,
  mat: number,
): Uint32Array {
  let count = 0;
  for (let t = 0; t < materials.length; t++) {
    if (materials[t] === mat) count += 3;
  }
  const out = new Uint32Array(count);
  let cursor = 0;
  for (let t = 0; t < materials.length; t++) {
    if (materials[t] !== mat) continue;
    out[cursor] = indices[t * 3] as number;
    out[cursor + 1] = indices[t * 3 + 1] as number;
    out[cursor + 2] = indices[t * 3 + 2] as number;
    cursor += 3;
  }
  return out;
}

export function verifyDecodedGroupReplacement(params: {
  readonly childIndices: Uint32Array;
  readonly childMaterials?: Uint16Array;
  readonly childClusterCount: number;
  readonly parentClusters: readonly Uint32Array[];
  readonly parentClusterMaterials?: readonly Uint16Array[];
  readonly positions: Float32Array;
  readonly unlockedOpenSilhouetteKeys?: ReadonlySet<string> | undefined;
}): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  const { childIndices, childClusterCount, parentClusters, positions, unlockedOpenSilhouetteKeys } =
    params;

  let parentIndexTotal = 0;
  for (const pc of parentClusters) parentIndexTotal += pc.length;
  if (parentClusters.length === 0 || parentIndexTotal < 3) {
    return { ok: false, reason: 'simplification collapsed group to zero triangles' };
  }
  if (parentIndexTotal >= childIndices.length) {
    return { ok: false, reason: 'parent triangle count did not strictly decrease' };
  }
  if (childClusterCount > 1 && parentClusters.length >= childClusterCount) {
    return { ok: false, reason: 'parent cluster count did not decrease' };
  }

  const mergedParents = new Uint32Array(parentIndexTotal);
  let offset = 0;
  for (const pc of parentClusters) {
    mergedParents.set(pc, offset);
    offset += pc.length;
  }

  const childInspect = inspectTrianglesWithReader(childIndices, (v) =>
    readPosFromFloatArray(positions, v),
  );
  const parentInspect = inspectTrianglesWithReader(mergedParents, (v) =>
    readPosFromFloatArray(positions, v),
  );
  if (!parentInspect.validManifold || !parentInspect.nonDegenerate) {
    return {
      ok: false,
      reason: parentInspect.failureReason ?? 'invalid simplified manifold topology',
    };
  }
  const boundaryValid =
    unlockedOpenSilhouetteKeys !== undefined
      ? containsAllMandatoryBoundarySegments(
          childInspect.boundaryMultiset,
          parentInspect.boundaryMultiset,
          unlockedOpenSilhouetteKeys,
        )
      : areBoundaryMultisetsEqual(childInspect.boundaryMultiset, parentInspect.boundaryMultiset);
  if (!boundaryValid) {
    return {
      ok: false,
      reason: 'post-decode directed boundary segment multiset mismatch (T-junction or moved seam)',
    };
  }
  if (
    params.childMaterials !== undefined &&
    params.parentClusterMaterials !== undefined &&
    params.parentClusterMaterials.length === parentClusters.length
  ) {
    return verifyPerMaterialGroupBoundaries({
      childIndices,
      childMaterials: params.childMaterials,
      mergedParents,
      parentClusterMaterials: params.parentClusterMaterials,
      positions,
      unlockedOpenSilhouetteKeys,
    });
  }
  return { ok: true };
}

function verifyPerMaterialGroupBoundaries(params: {
  readonly childIndices: Uint32Array;
  readonly childMaterials: Uint16Array;
  readonly mergedParents: Uint32Array;
  readonly parentClusterMaterials: readonly Uint16Array[];
  readonly positions: Float32Array;
  readonly unlockedOpenSilhouetteKeys?: ReadonlySet<string> | undefined;
}): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  const mergedParentMats = new Uint16Array(params.mergedParents.length / 3);
  let mOff = 0;
  for (const pm of params.parentClusterMaterials) {
    mergedParentMats.set(pm, mOff);
    mOff += pm.length;
  }
  const matSet = new Set<number>();
  for (let i = 0; i < params.childMaterials.length; i++) matSet.add(params.childMaterials[i] ?? 0);
  for (let i = 0; i < mergedParentMats.length; i++) matSet.add(mergedParentMats[i] ?? 0);
  if (matSet.size <= 1) return { ok: true };

  for (const mat of matSet) {
    const cSlice = filterMaterialTriangles(params.childIndices, params.childMaterials, mat);
    const pSlice = filterMaterialTriangles(params.mergedParents, mergedParentMats, mat);
    const cMatInsp = inspectTrianglesWithReader(cSlice, (v) =>
      readPosFromFloatArray(params.positions, v),
    );
    const pMatInsp = inspectTrianglesWithReader(pSlice, (v) =>
      readPosFromFloatArray(params.positions, v),
    );
    if (!pMatInsp.validManifold || !pMatInsp.nonDegenerate) {
      return {
        ok: false,
        reason: `invalid per-material (${mat}) simplified manifold topology`,
      };
    }
    const mValid =
      params.unlockedOpenSilhouetteKeys !== undefined
        ? containsAllMandatoryBoundarySegments(
            cMatInsp.boundaryMultiset,
            pMatInsp.boundaryMultiset,
            params.unlockedOpenSilhouetteKeys,
          )
        : areBoundaryMultisetsEqual(cMatInsp.boundaryMultiset, pMatInsp.boundaryMultiset);
    if (!mValid) {
      return {
        ok: false,
        reason: `cross-material seam or boundary mismatch on material section ${mat}`,
      };
    }
  }
  return { ok: true };
}

function containsAllMandatoryBoundarySegments(
  childBoundary: ReadonlyMap<string, number>,
  parentBoundary: ReadonlyMap<string, number>,
  unlockedOpenSilhouetteKeys: ReadonlySet<string>,
): boolean {
  for (const [k, count] of childBoundary) {
    if (unlockedOpenSilhouetteKeys.has(k)) continue;
    if (parentBoundary.get(k) !== count) return false;
  }
  return true;
}
