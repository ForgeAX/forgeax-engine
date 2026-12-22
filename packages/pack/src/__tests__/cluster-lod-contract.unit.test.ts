import { describe, expect, it } from 'vitest';
import {
  CLUSTER_LOD_BIN_HEADER_BYTES,
  CLUSTER_LOD_BIN_MAGIC,
  CLUSTER_LOD_BIN_VERSION,
  CLUSTER_LOD_CLUSTER_STRIDE_BYTES,
  CLUSTER_LOD_FINEST_SENTINEL,
  CLUSTER_LOD_GROUP_STRIDE_BYTES,
  CLUSTER_LOD_HEADER_FLAG_HAS_FALLBACK,
  CLUSTER_LOD_HEADER_FLAG_RASTER_BOUNDS,
  CLUSTER_LOD_LEVEL_STRIDE_BYTES,
  CLUSTER_LOD_RASTER_BOUNDS_STRIDE_BYTES,
  type ClusterLodEncodeInput,
  classifyClusterLodRaster,
  clusterLodBeyondRootSentinel,
  computeClusterLodScale,
  decodeClusterLodBin,
  decodeClusterLodHeader,
  encodeClusterLodBin,
  evaluateClusterLodCutCpu,
  packClusterLodGroupFlags,
  projectLodSphere,
  readClusterLodRasterBounds,
  unpackClusterLodGroupHighFlags,
  unpackClusterLodGroupLevel,
  validateClusterLodAsset,
} from '../cluster-lod-contract.js';
import {
  buildClusterLodStreamingPackage,
  decodeClusterLodDetailPage,
  decodeClusterLodRootPack,
} from '../cluster-lod-streaming-pack.js';
import {
  decodeMeshBinHeader,
  MESH_BIN_HEADER_BYTES,
  MESH_BIN_VERSION,
  writeMeshBinHeader,
} from '../mesh-bin-contract.js';

function nextFloat32Up(v: number): number {
  const buf = new ArrayBuffer(4);
  const f32 = new Float32Array(buf);
  const u32 = new Uint32Array(buf);
  f32[0] = v;
  u32[0] = (u32[0] as number) + 1;
  return f32[0] as number;
}

function nextFloat32Down(v: number): number {
  const buf = new ArrayBuffer(4);
  const f32 = new Float32Array(buf);
  const u32 = new Uint32Array(buf);
  f32[0] = v;
  u32[0] = (u32[0] as number) - 1;
  return f32[0] as number;
}

function packSimpleVertices32(
  positions: readonly (readonly [number, number, number])[],
): Uint8Array {
  const stride = 32;
  const out = new Uint8Array(positions.length * stride);
  const view = new DataView(out.buffer);
  for (let i = 0; i < positions.length; i++) {
    const [x, y, z] = positions[i] as readonly [number, number, number];
    const base = i * stride;
    view.setFloat32(base, x, true);
    view.setFloat32(base + 4, y, true);
    view.setFloat32(base + 8, z, true);
    view.setFloat32(base + 20, 1, true); // normal.z = 1
  }
  return out;
}

/**
 * Two-level synthetic DAG fixture:
 * - Finest leaf clusters:
 *   - C0 (2 tris = 6 idx, consumed by G1)
 *   - C1 (2 tris = 6 idx, consumed by G1)
 *   - C2 (2 tris = 6 idx, consumed by G2 in level 1)
 *   - C3 (2 tris = 6 idx, untouched neighbor -> consumer = beyondRoot = 4)
 * - Level 0: G1 (slot 1, error = 0.5) consumes [C0, C1] (12 idx) -> produces:
 *   - C4 (1 tri = 3 idx, consumed by G2 in level 1)
 *   - C5 (1 tri = 3 idx, consumed by G3 in level 1)
 * - Level 1:
 *   - G2 (slot 2, error = 1.0) consumes [C4, C2] (9 idx) -> produces C6 (1 tri = 3 idx, root)
 *   - G3 (slot 3, error = 1.5) consumes [C5] (3 idx -> invalid if >= 3, so give C5 2 tris = 6 idx and C4 1 tri = 3 idx -> total 9 < 12!)
 */
function makeValidTwoLevelFixture(): ClusterLodEncodeInput {
  const positions: (readonly [number, number, number])[] = [
    [-2, -1, 0],
    [-1, -1, 0],
    [0, -1, 0],
    [1, -1, 0],
    [2, -1, 0],
    [-2, 1, 0],
    [-1, 1, 0],
    [0, 1, 0],
    [1, 1, 0],
    [2, 1, 0],
  ];
  const vertexBytes = packSimpleVertices32(positions);

  // C0: 6 idx, C1: 6 idx (total 12 idx into G1)
  // C2: 6 idx, C3: 6 idx
  // G1 outputs: C4 (3 idx) + C5 (6 idx) = 9 idx (< 12 idx!)
  // G2 consumes [C4 (3), C2 (6)] = 9 idx -> outputs C6 (6 idx < 9 idx!)
  // G3 consumes [C5 (6)] = 6 idx -> outputs C7 (3 idx < 6 idx!)
  const c0 = [0, 1, 6, 0, 6, 5];
  const c1 = [1, 2, 7, 1, 7, 6];
  const c2 = [2, 3, 8, 2, 8, 7];
  const c3 = [3, 4, 9, 3, 9, 8];
  const c4 = [0, 2, 7];
  const c5 = [0, 7, 5, 1, 7, 6];
  const c6 = [0, 3, 8, 0, 8, 7];
  const c7 = [0, 7, 5];

  const allSlices = [c0, c1, c2, c3, c4, c5, c6, c7];
  const flatIndices: number[] = [];
  const sliceMeta = allSlices.map((arr) => {
    const firstIndex = flatIndices.length;
    flatIndices.push(...arr);
    return { firstIndex, indexCount: arr.length };
  });

  const groupCount = 3;
  const beyondRoot = clusterLodBeyondRootSentinel(groupCount); // 4
  const sphere: readonly [number, number, number, number] = [0, 0, 0, 3.0];

  return {
    vertexStrideBytes: 32,
    vertexCount: positions.length,
    sourceGeometryDigest: `sha256:${'a'.repeat(64)}`,
    builderConfigDigest: `sha256:${'b'.repeat(64)}`,
    boundsSphere: sphere,
    boundsMin: [-2, -1, 0],
    boundsMax: [2, 1, 0],
    levels: [
      { firstGroup: 0, groupCount: 1 },
      { firstGroup: 1, groupCount: 2 },
    ],
    groups: [
      { sphere, error: 0.5, inputFirst: 0, inputCount: 2, flags: packClusterLodGroupFlags(0, 1) },
      { sphere, error: 1.0, inputFirst: 2, inputCount: 2, flags: packClusterLodGroupFlags(1, 0) },
      { sphere, error: 1.5, inputFirst: 4, inputCount: 1, flags: packClusterLodGroupFlags(1, 2) },
    ],
    inputs: new Uint32Array([0, 1, 4, 2, 5]),
    clusters: [
      {
        producer: 0,
        consumer: 1,
        ...(sliceMeta[0] as { firstIndex: number; indexCount: number }),
        bounds: sphere,
      },
      {
        producer: 0,
        consumer: 1,
        ...(sliceMeta[1] as { firstIndex: number; indexCount: number }),
        bounds: sphere,
      },
      {
        producer: 0,
        consumer: 2,
        ...(sliceMeta[2] as { firstIndex: number; indexCount: number }),
        bounds: sphere,
      },
      {
        producer: 0,
        consumer: beyondRoot,
        ...(sliceMeta[3] as { firstIndex: number; indexCount: number }),
        bounds: sphere,
      },
      {
        producer: 1,
        consumer: 2,
        ...(sliceMeta[4] as { firstIndex: number; indexCount: number }),
        bounds: sphere,
      },
      {
        producer: 1,
        consumer: 3,
        ...(sliceMeta[5] as { firstIndex: number; indexCount: number }),
        bounds: sphere,
      },
      {
        producer: 2,
        consumer: beyondRoot,
        ...(sliceMeta[6] as { firstIndex: number; indexCount: number }),
        bounds: sphere,
      },
      {
        producer: 3,
        consumer: beyondRoot,
        ...(sliceMeta[7] as { firstIndex: number; indexCount: number }),
        bounds: sphere,
      },
    ],
    vertexBytes,
    indices: Uint32Array.from(flatIndices),
    fallbackIndices: Uint32Array.from([...c0, ...c1, ...c2, ...c3]),
  };
}

describe('ClusterLodBin v1 binary contract and strict validator', () => {
  it('encodes, decodes, and validates a multi-level DAG asset with 16-byte aligned GPU sections while leaving MeshBin v4-v8 untouched', () => {
    const input = makeValidTwoLevelFixture();
    const encoded = encodeClusterLodBin(input);
    expect(encoded.ok).toBe(true);
    if (!encoded.ok) return;

    expect(encoded.value.byteLength).toBeGreaterThan(CLUSTER_LOD_BIN_HEADER_BYTES);
    expect(encoded.value.byteLength % 16).toBe(0);

    const headerRes = decodeClusterLodHeader(encoded.value);
    expect(headerRes.ok).toBe(true);
    if (!headerRes.ok) return;
    expect(headerRes.value.magic).toBe(CLUSTER_LOD_BIN_MAGIC);
    expect(headerRes.value.version).toBe(CLUSTER_LOD_BIN_VERSION);
    expect(headerRes.value.sourceGeometryDigest).toBe(input.sourceGeometryDigest);
    expect(headerRes.value.builderConfigDigest).toBe(input.builderConfigDigest);

    for (const span of Object.values(headerRes.value.sections)) {
      expect(span.byteOffset % 16).toBe(0);
    }

    const decoded = decodeClusterLodBin(encoded.value);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;

    const asset = decoded.value;
    expect(asset.groupsBytes.byteLength).toBe(3 * CLUSTER_LOD_GROUP_STRIDE_BYTES);
    expect(asset.levelsBytes.byteLength).toBe(2 * CLUSTER_LOD_LEVEL_STRIDE_BYTES);
    expect(asset.clustersBytes.byteLength).toBe(8 * CLUSTER_LOD_CLUSTER_STRIDE_BYTES);
    expect(unpackClusterLodGroupLevel(asset.groups[2]?.flags ?? 0)).toBe(1);
    expect(unpackClusterLodGroupHighFlags(asset.groups[2]?.flags ?? 0)).toBe(2);

    const summary = validateClusterLodAsset(asset);
    expect(summary.ok).toBe(true);
    if (summary.ok) {
      expect(summary.value.finestTriangleCount).toBe(8);
      expect(summary.value.coarsestTriangleCount).toBe(5);
      expect(summary.value.groupCount).toBe(3);
      expect(summary.value.levelCount).toBe(2);
    }

    // Verify historical MeshBin v8 header contract remains completely intact.
    const meshHeaderBytes = new Uint8Array(MESH_BIN_HEADER_BYTES);
    writeMeshBinHeader(
      {
        version: MESH_BIN_VERSION,
        projectionVersion: 1,
        mask: 7,
        digest: 'legacy-mesh-digest',
        stride: 32,
        vertexCount: 4,
        vertexBytes: 128,
        indexCount: 6,
        indexWidth: 2,
        indexBytes: 12,
        jsonBytes: 0,
        morphBytes: 0,
      },
      meshHeaderBytes,
    );
    const decodedMeshBin = decodeMeshBinHeader(meshHeaderBytes);
    expect(decodedMeshBin.ok).toBe(true);
  });

  it('rejects malformed headers, overlapping or out-of-range sections, and non-finite coordinates', () => {
    const validBytes = encodeClusterLodBin(makeValidTwoLevelFixture());
    if (!validBytes.ok) throw new Error('Expected valid baseline fixture');

    // 1. Truncated header
    expect(decodeClusterLodBin(validBytes.value.subarray(0, 64))).toMatchObject({
      ok: false,
      error: { code: 'cluster-lod-header-truncated' },
    });

    // 2. Bad magic
    const badMagic = validBytes.value.slice();
    new DataView(badMagic.buffer).setUint32(0, 0x1234_5678, true);
    expect(decodeClusterLodBin(badMagic)).toMatchObject({
      ok: false,
      error: { code: 'cluster-lod-magic-mismatch' },
    });

    // 3. Unsupported version
    const badVer = validBytes.value.slice();
    new DataView(badVer.buffer).setUint32(4, 99, true);
    expect(decodeClusterLodBin(badVer)).toMatchObject({
      ok: false,
      error: { code: 'cluster-lod-version-unsupported' },
    });

    // 4. Non-zero reserved header word
    const badReserved = validBytes.value.slice();
    new DataView(badReserved.buffer).setUint32(292, 1, true);
    expect(decodeClusterLodBin(badReserved)).toMatchObject({
      ok: false,
      error: { code: 'cluster-lod-header-invalid' },
    });

    // 5. Overlapping sections
    const overlap = validBytes.value.slice();
    const dvOverlap = new DataView(overlap.buffer);
    const groupsOff = dvOverlap.getUint32(232, true);
    dvOverlap.setUint32(240, groupsOff + 4, true); // levels overlaps groups
    expect(decodeClusterLodBin(overlap)).toMatchObject({
      ok: false,
      error: { code: 'cluster-lod-section-overlap' },
    });

    // 6. Out-of-bounds section length
    const oob = validBytes.value.slice();
    new DataView(oob.buffer).setUint32(280, validBytes.value.byteLength, true);
    expect(decodeClusterLodBin(oob)).toMatchObject({
      ok: false,
      error: { code: 'cluster-lod-section-out-of-bounds' },
    });

    // 7. Non-finite vertex coordinate
    const nanVertInput = makeValidTwoLevelFixture();
    const badVerts = nanVertInput.vertexBytes.slice();
    new DataView(badVerts.buffer).setFloat32(0, Number.NaN, true);
    expect(encodeClusterLodBin({ ...nanVertInput, vertexBytes: badVerts })).toMatchObject({
      ok: false,
      error: { code: 'cluster-lod-non-finite-value' },
    });
  });

  it('rejects duplicate input consumption, broken bidirectional links, cycles, non-monotonic error, bounds escapes, and non-decreasing faces', () => {
    const base = makeValidTwoLevelFixture();

    // 1. Vertex outside cluster visibility sphere
    const tinyBoundsClusters = base.clusters.map((c, idx) =>
      idx === 0 ? { ...c, bounds: [0, 0, 0, 0.01] as const } : c,
    );
    expect(encodeClusterLodBin({ ...base, clusters: tinyBoundsClusters })).toMatchObject({
      ok: false,
      error: { code: 'cluster-lod-bounds-violation' },
    });

    // 2. Out-of-range vertex index
    const badIndices = Uint32Array.from(base.indices);
    badIndices[0] = 9999;
    expect(encodeClusterLodBin({ ...base, indices: badIndices })).toMatchObject({
      ok: false,
      error: { code: 'cluster-lod-index-out-of-range' },
    });

    // 3. Duplicate input consumption
    const dupInputs = new Uint32Array([0, 0, 4, 2, 5]);
    expect(encodeClusterLodBin({ ...base, inputs: dupInputs })).toMatchObject({
      ok: false,
      error: { code: 'cluster-lod-duplicate-input-consumption' },
    });

    // 4. Broken bidirectional consumer link
    const brokenConsumer = base.clusters.map((c, idx) => (idx === 0 ? { ...c, consumer: 2 } : c));
    expect(encodeClusterLodBin({ ...base, clusters: brokenConsumer })).toMatchObject({
      ok: false,
      error: { code: 'cluster-lod-bidirectional-link-mismatch' },
    });

    // 5. Same-level producer -> consumer violation (cycle / missing dispatch barrier)
    const badLevelOrder = {
      ...base,
      levels: [{ firstGroup: 0, groupCount: 3 }],
      groups: base.groups.map((g) => ({ ...g, flags: packClusterLodGroupFlags(0) })),
    };
    expect(encodeClusterLodBin(badLevelOrder)).toMatchObject({
      ok: false,
      error: { code: 'cluster-lod-topological-order-violation' },
    });

    // 6. Non-monotonic group error (coarse group error < child producer group error)
    const nonMonotonicGroups = base.groups.map((g, idx) => (idx === 1 ? { ...g, error: 0.2 } : g));
    expect(encodeClusterLodBin({ ...base, groups: nonMonotonicGroups })).toMatchObject({
      ok: false,
      error: { code: 'cluster-lod-non-monotonic-error' },
    });

    // 7. Non-decreasing replacement face count (G3 consumes 6 indices -> outputs 6 indices)
    const nonDecreasingClusters = base.clusters.map((c, idx) =>
      idx === 7 ? { ...c, firstIndex: 0, indexCount: 6 } : c,
    );
    expect(encodeClusterLodBin({ ...base, clusters: nonDecreasingClusters })).toMatchObject({
      ok: false,
      error: { code: 'cluster-lod-non-decreasing-faces' },
    });
  });
});

describe('projectLodSphere and evaluateClusterLodCutCpu reference semantics', () => {
  it('handles orthographic, behind-near, near-straddling, camera-inside-sphere, surface-contact continuity, and off-axis perspective foreshortening', () => {
    // Orthographic returns (1, 1)
    expect(
      projectLodSphere([5, 3, 20, 2], {}, { lodScale: 540, isOrthographic: true, near: 0.1 }),
    ).toEqual({ minScale: 1, maxScale: 1 });

    // Completely behind or tangent to near plane returns (0, 0)
    expect(projectLodSphere([0, 0, -1.0, 0.5], {}, { lodScale: 540, near: 0.1 })).toEqual({
      minScale: 0,
      maxScale: 0,
    });
    expect(projectLodSphere([0, 0, -0.4, 0.5], {}, { lodScale: 540, near: 0.1 })).toEqual({
      minScale: 0,
      maxScale: 0,
    });

    // Off-axis perspective gives strictly smaller minScale than on-axis at the same axial depth z
    const onAxis = projectLodSphere([0, 0, 10, 1.5], {}, { lodScale: 540, near: 0.1 });
    const offAxis = projectLodSphere([8, 6, 10, 1.5], {}, { lodScale: 540, near: 0.1 });
    expect(onAxis.maxScale).toBeCloseTo(11.5, 5);
    expect(offAxis.minScale).toBeGreaterThan(0);
    expect(offAxis.minScale).toBeLessThan(onAxis.minScale);

    // Near-plane straddle (`z - r < n < z + r`) clamps near depth to `n` and stays finite > 0
    const straddle = projectLodSphere([0.5, 0, 0.25, 0.4], {}, { lodScale: 540, near: 0.1 });
    expect(straddle.minScale).toBeGreaterThan(0);
    expect(straddle.minScale).toBeLessThanOrEqual(0.1);
    expect(straddle.maxScale).toBeGreaterThan(straddle.minScale);

    // Camera inside LOD sphere (`d <= r`) and smooth C0 continuity across `d = r`
    const inside = projectLodSphere([0.3, 0.0, 0.4, 1.0], {}, { lodScale: 540, near: 0.1 });
    expect(inside.minScale).toBeGreaterThan(0);
    expect(inside.maxScale).toBeCloseTo(1.4, 5);

    const justInside = projectLodSphere(
      [0.6, 0.0, 0.8 - 1e-5, 1.0],
      {},
      { lodScale: 540, near: 0.1 },
    );
    const justOutside = projectLodSphere(
      [0.6, 0.0, 0.8 + 1e-5, 1.0],
      {},
      { lodScale: 540, near: 0.1 },
    );
    expect(Math.abs(justInside.minScale - justOutside.minScale)).toBeLessThan(1e-4);
    expect(Math.abs(justInside.maxScale - justOutside.maxScale)).toBeLessThan(1e-4);

    // computeClusterLodScale matches F = 0.5 * viewportHeight * projYScale / targetPx
    expect(computeClusterLodScale(1080, 1.7320508, 1.0)).toBeCloseTo(540 * 1.7320508, 4);
  });

  it('enforces complementary equality (+/- 1 ULP), priorOK dependency closure, and overflow fallback/recovery', () => {
    const encoded = encodeClusterLodBin(makeValidTwoLevelFixture());
    if (!encoded.ok) throw new Error('Expected valid fixture');
    const decoded = decodeClusterLodBin(encoded.value);
    if (!decoded.ok) throw new Error('Expected valid decode');
    const asset = decoded.value;

    // Group 0 error = 0.5, lodScale = 16 => threshold = 8.0
    const threshold = 8.0;
    const atBelow = evaluateClusterLodCutCpu(asset, {
      view: { lodScale: 16 },
      groupScaleOverrides: { 0: nextFloat32Down(threshold), 1: 100, 2: 100 },
    });
    const atExact = evaluateClusterLodCutCpu(asset, {
      view: { lodScale: 16 },
      groupScaleOverrides: { 0: threshold, 1: 100, 2: 100 },
    });
    const atAbove = evaluateClusterLodCutCpu(asset, {
      view: { lodScale: 16 },
      groupScaleOverrides: { 0: nextFloat32Up(threshold), 1: 0, 2: 0 },
    });

    expect(atBelow.ok && atExact.ok && atAbove.ok).toBe(true);
    if (!atBelow.ok || !atExact.ok || !atAbove.ok) return;

    // At sMin < threshold AND sMin === threshold: stays on fine side (accept[1] = 0),
    // and priorOK blocks G2 and G3 even though their scales are 100!
    expect([...atBelow.value.accept]).toEqual([1, 0, 0, 0, 0]);
    expect([...atExact.value.accept]).toEqual([1, 0, 0, 0, 0]);
    expect(atExact.value.accept[CLUSTER_LOD_FINEST_SENTINEL]).toBe(1);
    expect(atExact.value.totalTriangles).toBe(8);

    // At +1 ULP above threshold: G1 activates (accept[1] = 1), selecting [C2, C3, C4, C5] = 21 indices (7 tris)
    expect([...atAbove.value.accept]).toEqual([1, 1, 0, 0, 0]);
    expect(atAbove.value.selectedIndices.length).toBe(21);
    expect(atAbove.value.totalTriangles).toBe(7);
    expect(atAbove.value.activeLevels).toEqual([0, 1]);

    // Independent split consumption of G1 outputs (C4 consumed by G2, C5 consumed by G3):
    const onlyG2 = evaluateClusterLodCutCpu(asset, {
      view: { lodScale: 16 },
      groupScaleOverrides: { 0: 20, 1: 20, 2: 10 }, // G2 threshold=16 (20>16 ok), G3 threshold=24 (10<=24 no)
    });
    expect(onlyG2.ok).toBe(true);
    if (onlyG2.ok) {
      expect([...onlyG2.value.accept]).toEqual([1, 1, 1, 0, 0]);
      // Selected clusters: C3 (6), C5 (6), C6 (6) = 18 indices (6 tris)
      expect([...onlyG2.value.selectedClusterIds]).toEqual([3, 5, 6]);
      expect(onlyG2.value.selectedIndices.length).toBe(18);
    }

    // Overflow by 1 index -> paired draw command routes to fallback mesh, next call recovers cleanly
    const overflow = evaluateClusterLodCutCpu(asset, {
      view: { lodScale: 16 },
      groupScaleOverrides: { 0: 20, 1: 20, 2: 10 },
      indexCapacity: 17,
    });
    expect(overflow.ok).toBe(true);
    if (overflow.ok) {
      expect(overflow.value.overflowed).toBe(true);
      expect([...overflow.value.drawPair]).toEqual([0, 1, 0, 0, 0, 24, 1, 0, 0, 0]);
    }

    const recovered = evaluateClusterLodCutCpu(asset, {
      view: { lodScale: 16 },
      groupScaleOverrides: { 0: 20, 1: 20, 2: 10 },
      indexCapacity: 18,
    });
    expect(recovered.ok).toBe(true);
    if (recovered.ok) {
      expect(recovered.value.overflowed).toBe(false);
      expect([...recovered.value.drawPair]).toEqual([18, 1, 0, 0, 0, 0, 1, 0, 0, 0]);
    }
  });
  it('partitions detail clusters across spatial-x pages and enforces FXCR/FXCP checksum round-trips', () => {
    const encoded = encodeClusterLodBin(makeValidTwoLevelFixture());
    expect(encoded.ok).toBe(true);
    if (!encoded.ok) return;
    const decoded = decodeClusterLodBin(encoded.value);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;

    const pkg = buildClusterLodStreamingPackage(decoded.value, {
      generation: 7,
      targetDetailPages: 3,
      partitionOrder: 'spatial-x',
    });
    expect(pkg.detailPageBlobs.length).toBe(3);
    const rootDecoded = decodeClusterLodRootPack(pkg.rootPackBytes);
    expect(rootDecoded.ok).toBe(true);
    if (!rootDecoded.ok) return;
    expect(rootDecoded.value.generation).toBe(7);
    expect(rootDecoded.value.pageDirectory.length).toBe(3);

    for (let i = 0; i < 3; i++) {
      const blob = pkg.detailPageBlobs[i];
      expect(blob).toBeDefined();
      if (blob === undefined) continue;
      const pageRes = decodeClusterLodDetailPage(blob);
      expect(pageRes.ok).toBe(true);
      if (!pageRes.ok) continue;
      expect(pageRes.value.pageId).toBe(i);
      expect(pageRes.value.checksum).toBe(rootDecoded.value.pageDirectory[i]?.checksum);

      const corrupted = blob.slice();
      corrupted[corrupted.length - 1] = ((corrupted[corrupted.length - 1] ?? 0) ^ 0xff) & 0xff;
      const badRes = decodeClusterLodDetailPage(corrupted);
      if (badRes.ok) {
        expect(badRes.value.checksum).not.toBe(rootDecoded.value.pageDirectory[i]?.checksum);
      } else {
        expect(badRes.ok).toBe(false);
      }
    }
  });
});

describe('static cluster raster bounds', () => {
  const flags = CLUSTER_LOD_HEADER_FLAG_HAS_FALLBACK | CLUSTER_LOD_HEADER_FLAG_RASTER_BOUNDS;
  const view = {
    localToView: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, -10, 1],
    viewportHeightPx: 64,
    projMatrixYScale: 1,
    near: 1,
    far: 20,
  };

  it.each([
    false,
    true,
  ])('keeps the selected FXCL format and producer identity (v2=%s)', (forceVersion2) => {
    const fixture = makeValidTwoLevelFixture();
    const groups = fixture.groups.map((g, i) =>
      i === 1 ? { ...g, sphere: [0, 0, 0, 5] as const } : g,
    );
    const input = { ...fixture, groups, forceVersion2 };
    const legacy = encodeClusterLodBin(input);
    const encoded = encodeClusterLodBin({ ...input, flags });
    if (!legacy.ok || !encoded.ok) throw new Error('encode failed');
    const old = decodeClusterLodBin(legacy.value);
    const current = decodeClusterLodBin(encoded.value);
    if (!old.ok || !current.ok) throw new Error('decode failed');
    expect(old.value.rasterBoundsBytes).toBeUndefined();
    expect(classifyClusterLodRaster(old.value, 0, view)).toBe('hardware-missing-bounds');
    const a = current.value;
    expect(a.header.version).toBe(forceVersion2 ? 2 : 1);
    expect(a.clustersBytes).toEqual(old.value.clustersBytes);
    expect(a.groupsBytes).toEqual(old.value.groupsBytes);
    expect(a.clusterMaterialRanges).toEqual(old.value.clusterMaterialRanges);
    expect(a.rasterBoundsBytes?.byteLength).toBe(8 * CLUSTER_LOD_RASTER_BOUNDS_STRIDE_BYTES);
    expect(readClusterLodRasterBounds(a, 0)).toMatchObject({
      center: [-1.5, 0, 0],
      extent: [0.5, 1, 0],
      edgeLength: -2.236328125,
      lodSphere: [0, 0, 0, 3],
    });
    expect(readClusterLodRasterBounds(a, 3)?.edgeLength).toBeLessThan(0);
    expect(readClusterLodRasterBounds(a, 6)).toMatchObject({
      lodSphere: [0, 0, 0, 5],
      edgeLength: 3.60546875,
    });
    expect(readClusterLodRasterBounds(a, 8)).toBeUndefined();
    expect(classifyClusterLodRaster(a, 0, view)).toBe('software-candidate');
    expect(classifyClusterLodRaster(a, 0, { ...view, near: 10 })).toBe('hardware-clipping');
    expect(classifyClusterLodRaster(a, 0, { ...view, far: 10 })).toBe('hardware-clipping');
    expect(classifyClusterLodRaster(a, 0, { ...view, viewportHeightPx: 1080 })).toBe(
      'hardware-size',
    );
  });

  it('uses the closing edge, nearest-even half precision and the strict 32 px split', () => {
    const input = makeValidTwoLevelFixture();
    // Two disconnected triangles. Only the last-to-first edge of the first
    // triangle reaches a half-float midpoint, and the gap must not count.
    const vertexBytes = packSimpleVertices32([
      [-2, 0, 0],
      [-1.5, 0.25, 0],
      [0, 0, 0],
      [0, 0, 0],
      [1, 0, 0],
      [0, 0, 0],
      [-1 + 2 ** -11, 0, 0],
      [0, 0, 0],
      [2, 0, 0],
      [1.5, 0.25, 0],
    ]);
    const indices = Uint32Array.from(input.indices);
    indices.set([0, 1, 6, 4, 9, 8]);
    const encoded = encodeClusterLodBin({ ...input, vertexBytes, indices, flags }).unwrap();
    const a = decodeClusterLodBin(encoded).unwrap();
    expect(readClusterLodRasterBounds(a, 0)).toMatchObject({
      edgeLength: -1,
      extent: [2, 0.125, 0],
    });
    const ortho = { ...view, isOrthographic: true };
    expect(classifyClusterLodRaster(a, 0, ortho)).toBe('software-candidate');
    expect(classifyClusterLodRaster(a, 0, { ...ortho, projMatrixYScale: nextFloat32Up(1) })).toBe(
      'hardware-size',
    );
    expect(
      classifyClusterLodRaster(a, 0, {
        ...ortho,
        localToView: [2, 0, 0, 0, ...view.localToView.slice(4)],
      }),
    ).toBe('hardware-size');
    const rotated = { ...ortho, localToView: [0, 0, -1, 0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 0, -10, 1] };
    expect(classifyClusterLodRaster(a, 0, { ...rotated, near: 8 })).toBe('hardware-clipping');
    expect(classifyClusterLodRaster(a, 0, { ...rotated, far: 12 })).toBe('hardware-clipping');
    expect(classifyClusterLodRaster(a, 0, { ...rotated, near: nextFloat32Down(8) })).toBe(
      'software-candidate',
    );
    expect(classifyClusterLodRaster(a, 0, { ...ortho, projMatrixYScale: NaN })).toBe(
      'hardware-invalid-view',
    );
  });

  it('rejects forged spans and stale final-index bounds even without vertex enclosure checks', () => {
    const input = makeValidTwoLevelFixture();
    const plain = encodeClusterLodBin(input);
    const encoded = encodeClusterLodBin({ ...input, flags });
    if (!plain.ok || !encoded.ok) throw new Error('encode failed');
    new DataView(plain.value.buffer).setUint32(8, flags, true);
    expect(decodeClusterLodBin(plain.value)).toMatchObject({
      ok: false,
      error: { code: 'cluster-lod-section-overlap' },
    });
    const header = decodeClusterLodHeader(encoded.value);
    if (!header.ok || !header.value.sections.rasterBounds) throw new Error('missing span');
    new DataView(encoded.value.buffer).setUint16(
      header.value.sections.rasterBounds.byteOffset + 14,
      0,
      true,
    );
    expect(decodeClusterLodBin(encoded.value, { verifyVertexBounds: false })).toMatchObject({
      ok: false,
      error: { code: 'cluster-lod-bounds-violation' },
    });
  });
});
