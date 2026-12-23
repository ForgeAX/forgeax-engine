import { err, type MeshAsset, type Result } from '@forgeax/engine-types';
import { verifyDecodedGroupReplacement } from './boundary-verifier.js';
import { buildHierarchy, type ScanPartition } from './dag-builder.js';
import { pinScanConflict, repeatedScanEdge, scanEdgeHistory } from './scan-edge-history.js';
import { preservesScanFans } from './scan-fans.js';
import { partitionFixedFaces } from './scan-junctions.js';
import { simplifyScanWedges } from './scan-wedge.js';
import type { ScanBoundary } from './topology-domain.js';
import {
  type ClusterLodBuilderOptions,
  type ClusterLodBuildProduct,
  type ClusterLodBuildRefusal,
  makeClusterLodRefusal,
} from './types.js';

// Position boundaries alone cannot detect a UV split moving along the same shell.
// Local vertex ids fit in one group, so the directed pair key is exact.
function wedgeEdges(indices: Uint32Array, stride: number): Set<number> {
  const edges = new Set<number>();
  for (let i = 0; i < indices.length; i++) {
    const a = indices[i] as number;
    const b = indices[i % 3 === 2 ? i - 2 : i + 1] as number;
    if (!edges.delete(b * stride + a)) edges.add(a * stride + b);
  }
  return edges;
}

function preservesWedges(before: Uint32Array, after: Uint32Array, stride: number): boolean {
  const expected = wedgeEdges(before, stride);
  const actual = wedgeEdges(after, stride);
  if (actual.size !== expected.size) return false;
  for (const edge of expected) if (!actual.has(edge)) return false;
  return true;
}

type ScanOutput = Pick<ClusterLodBuilderOptions, 'rasterBounds'>;

/** Offline single-material closed scans. Keep every source wedge and lock all splits. */
export async function buildClosedScanClusterLod(
  mesh: MeshAsset,
  sourceKey = '<scan>',
  output?: ScanOutput,
): Promise<Result<ClusterLodBuildProduct, ClusterLodBuildRefusal>> {
  return buildScanClusterLod(mesh, sourceKey, 'closed', output);
}

/** Require one connected body. Optionally retain isolated triangles as permanent roots. */
export async function buildScanClusterLod(
  mesh: MeshAsset,
  sourceKey = '<scan>',
  boundary: ScanBoundary = 'lock-open',
  output?: ScanOutput,
): Promise<Result<ClusterLodBuildProduct, ClusterLodBuildRefusal>> {
  const { MeshoptClusterizer: cluster } = await import('meshoptimizer/clusterizer');
  if (!cluster.supported)
    return err(
      makeClusterLodRefusal(
        'cluster-lod-invalid-input',
        sourceKey,
        'scan builder requires WebAssembly',
      ),
    );
  await cluster.ready;
  return buildHierarchy(
    mesh,
    {
      sourceKey,
      allowMultiMaterial: false,
      lockHardEdges: true,
      rasterBounds: output?.rasterBounds === true,
    },
    ({ pool, sourceIndices, junctions, isolated }, locks, cfg): ScanPartition => {
      const reserveEdges = scanEdgeHistory(
        sourceIndices,
        pool.posOfVertex,
        pool.positionClassCount,
      );
      const positions = Float32Array.from(pool.positions);
      const uv = pool.extraChannels.find((c) => c.key === 'uv')?.values;
      function split(indices: Uint32Array, xyz: Float32Array, global?: number[]) {
        const buffers = cluster.buildMeshletsFlex(
          indices,
          xyz,
          3,
          cfg.maxClusterVertices,
          cfg.minClusterTriangles,
          cfg.maxClusterTriangles,
        );
        const slices: Uint32Array[] = [];
        for (let i = 0; i < buffers.meshletCount; i++) {
          const m = cluster.extractMeshlet(buffers, i);
          slices.push(
            Uint32Array.from(m.triangles, (k) => {
              const v = m.vertices[k] as number;
              return global ? (global[v] as number) : v;
            }),
          );
        }
        return slices;
      }
      const parts = partitionFixedFaces(sourceIndices, junctions?.fixed, isolated);
      const leaves = parts?.body.length === 0 ? [] : split(parts?.body ?? sourceIndices, positions);
      const reducibleCount = leaves.length;
      if (parts) for (const root of split(parts.roots, positions)) leaves.push(root);
      return {
        leaves,
        reducibleCount,
        reduce(merged, childCount) {
          // Remap only the group. Passing global arrays copies the entire scan into WASM on every call.
          const local = new Map<number, number>();
          const global: number[] = [];
          const indices = merged.map((v) => {
            let i = local.get(v);
            if (i === undefined) {
              i = global.length;
              global.push(v);
              local.set(v, i);
            }
            return i;
          });
          const xyz = new Float32Array(global.length * 3);
          const attrs = new Float32Array(global.length * 5);
          const pinned = new Uint8Array(global.length);
          for (const [v, i] of local) {
            pinned[i] = locks[pool.posOfVertex[v] as number] as number;
            for (let j = 0; j < 3; j++) {
              xyz[3 * i + j] = positions[3 * v + j] as number;
              attrs[5 * i + j] = pool.normals[3 * v + j] ?? 0;
            }
            attrs[5 * i + 3] = uv?.[2 * v] ?? 0;
            attrs[5 * i + 4] = uv?.[2 * v + 1] ?? 0;
          }
          let area = 0;
          for (let j = 0; j < indices.length; j += 3) {
            const a = 5 * (indices[j] as number) + 3,
              b = 5 * (indices[j + 1] as number) + 3,
              c = 5 * (indices[j + 2] as number) + 3;
            area +=
              Math.abs(
                ((attrs[b] as number) - (attrs[a] as number)) *
                  ((attrs[c + 1] as number) - (attrs[a + 1] as number)) -
                  ((attrs[b + 1] as number) - (attrs[a + 1] as number)) *
                    ((attrs[c] as number) - (attrs[a] as number)),
              ) * 0.5;
          }
          const triangles = indices.length / 3;
          // Normalize UV error by the RMS triangle UV size, with the UE UV equality floor.
          const w = 1 / (128 * Math.max(1 / 1024, Math.sqrt(area / triangles)));
          const budget = Math.ceil(triangles / (2 * cfg.maxClusterTriangles));
          const classes = global.map((v) => pool.posOfVertex[v] as number);
          function validateCandidate(
            out: Uint32Array,
            slices: Uint32Array[],
          ): readonly [number, number] | 'reject' | undefined {
            const check = verifyDecodedGroupReplacement({
              childIndices: merged,
              childClusterCount: childCount,
              parentClusters: slices,
              positions,
            });
            if (!check.ok)
              return repeatedScanEdge(out, classes, pool.positionClassCount) ?? 'reject';
            if (!preservesWedges(indices, out, global.length)) return 'reject';
            if (!preservesScanFans(indices, out, classes, pool.positionClassCount)) return 'reject';
            return reserveEdges(merged, slices);
          }
          let size = cfg.maxClusterTriangles - 2;
          while (size > cfg.maxClusterTriangles / 2) {
            const target = Math.min(triangles - 1, budget * size);
            const [out, error] = simplifyScanWedges(
              indices,
              xyz,
              attrs,
              w,
              pinned,
              target,
              classes,
            );
            if (out.length < 3 || out.length >= indices.length) return undefined;
            const slices = split(out, xyz, global);
            // A protected group can stall above target. Never emit more parents
            // than the allocation permits, even when the triangle count fell.
            if (slices.length > budget) {
              if (out.length > target * 3) return undefined;
              size -= 2;
              continue;
            }
            const conflict = validateCandidate(out, slices);
            if (conflict === 'reject') return undefined;
            if (conflict) {
              // Retry the unchanged child mesh at the same target. Every retry
              // pins another local vertex, so a persistent conflict terminates.
              if (!pinScanConflict(indices, classes, pinned, conflict)) return undefined;
              continue;
            }
            return { slices, error, protectedCount: Math.max(0, out.length / 3 - target) };
          }
          return undefined;
        },
      };
    },
    boundary,
  );
}
