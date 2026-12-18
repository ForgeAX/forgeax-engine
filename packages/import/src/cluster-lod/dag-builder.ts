// Offline iterative fine-to-coarse Cluster DAG builder (Sections 01, 02, 03, 07).
// Produces a post-decode verified `ClusterLodBin v1` binary payload and `ClusterLodAsset`.

import {
  CLUSTER_LOD_FINEST_SENTINEL,
  CLUSTER_LOD_HEADER_FLAG_HAS_FALLBACK,
  CLUSTER_LOD_HEADER_FLAG_LOCKED_HARD_EDGES,
  CLUSTER_LOD_HEADER_FLAG_LOCKED_OPEN_BOUNDARY,
  type ClusterLodClusterRecord,
  type ClusterLodGroupRecord,
  type ClusterLodLevelRecord,
  clusterLodBeyondRootSentinel,
  decodeClusterLodBin,
  encodeClusterLodBin,
  packClusterLodGroupFlags,
} from '@forgeax/engine-pack';
import { err, type MeshAsset, ok, type Result, sha256 } from '@forgeax/engine-types';
import { verifyDecodedGroupReplacement } from './boundary-verifier.js';
import { computeVertexBoundingSphere, encloseBoundingSpheres } from './bounding-spheres.js';
import {
  type ActiveClusterGroupingItem,
  groupActiveClusters,
  partitionTrianglesIntoClusters,
} from './graph-partitioner.js';
import { simplifyGroupMesh } from './qem-simplifier.js';
import {
  type AnalyzedTopologyDomain,
  analyzeTopologyDomain,
  type HierarchyVertexPool,
} from './topology-domain.js';
import {
  type BoundingSphere,
  type ClusterLodBuilderOptions,
  type ClusterLodBuildProduct,
  type ClusterLodBuildRefusal,
  type ClusterLodLevelBuildStats,
  makeClusterLodRefusal,
  type NormalizedClusterLodBuilderConfig,
} from './types.js';

interface WorkingCluster {
  readonly clusterId: number;
  readonly producer: number;
  consumer: number;
  readonly indices: Uint32Array;
  readonly visibilitySphere: BoundingSphere;
  readonly lodSphere: BoundingSphere;
  readonly lodError: number;
}

interface ReducedGroupOutcome {
  readonly parentIndicesList: readonly Uint32Array[];
  readonly groupSphere: BoundingSphere;
  readonly groupError: number;
  readonly extraProtectedTriangles: number;
}

function isIntInRange(v: number, lo: number, hi: number): boolean {
  return Number.isInteger(v) && v >= lo && v <= hi;
}

function isValidBuilderConfigRange(cfg: NormalizedClusterLodBuilderConfig): boolean {
  if (!isIntInRange(cfg.maxClusterTriangles, 4, 128)) return false;
  if (!isIntInRange(cfg.minClusterTriangles, 1, cfg.maxClusterTriangles)) return false;
  if (!isIntInRange(cfg.maxClusterVertices, 12, 256)) return false;
  if (!isIntInRange(cfg.minGroupClusters, 2, 64)) return false;
  if (!isIntInRange(cfg.maxGroupClusters, cfg.minGroupClusters, 64)) return false;
  return Number.isFinite(cfg.attributeWeight) && cfg.attributeWeight >= 0;
}

function normalizeBuilderOptions(
  options: ClusterLodBuilderOptions,
): Result<NormalizedClusterLodBuilderConfig, ClusterLodBuildRefusal> {
  const maxClusterTriangles = options.maxClusterTriangles ?? 128;
  const cfg: NormalizedClusterLodBuilderConfig = {
    sourceKey: options.sourceKey ?? '<mesh>',
    maxClusterTriangles,
    minClusterTriangles:
      options.minClusterTriangles ?? Math.min(124, Math.max(1, maxClusterTriangles - 4)),
    maxClusterVertices: options.maxClusterVertices ?? 256,
    minGroupClusters: options.minGroupClusters ?? 8,
    maxGroupClusters: options.maxGroupClusters ?? 32,
    lockOpenBoundary: options.lockOpenBoundary !== false,
    lockHardEdges: options.lockHardEdges === true,
    attributeWeight: options.attributeWeight ?? 0.05,
  };

  if (!isValidBuilderConfigRange(cfg)) {
    return err(
      makeClusterLodRefusal(
        'cluster-lod-invalid-input',
        cfg.sourceKey,
        'invalid ClusterLodBuilderOptions range',
      ),
    );
  }
  return ok(cfg);
}

function computeBuilderConfigDigest(cfg: NormalizedClusterLodBuilderConfig): string {
  const canonical = JSON.stringify({
    v: 1,
    maxT: cfg.maxClusterTriangles,
    minT: cfg.minClusterTriangles,
    maxV: cfg.maxClusterVertices,
    minG: cfg.minGroupClusters,
    maxG: cfg.maxGroupClusters,
    lockOpen: cfg.lockOpenBoundary,
    lockHard: cfg.lockHardEdges,
    attrW: cfg.attributeWeight,
  });
  return `sha256:${sha256(canonical)}`;
}

function collectOpenSilhouetteEdges(domain: AnalyzedTopologyDomain): Set<string> {
  const set = new Set<string>();
  const { sourceIndices, twinHalfEdge, pool } = domain;
  for (let he = 0; he < twinHalfEdge.length; he++) {
    if (twinHalfEdge[he] !== -1) continue;
    const t = Math.floor(he / 3);
    const e = he % 3;
    const pFrom = pool.posOfVertex[sourceIndices[t * 3 + e] as number] as number;
    const pTo = pool.posOfVertex[sourceIndices[t * 3 + ((e + 1) % 3)] as number] as number;
    set.add(`${pFrom}:${pTo}`);
  }
  return set;
}

function createWorkingCluster(
  clusterId: number,
  producer: number,
  indices: Uint32Array,
  pool: HierarchyVertexPool,
  lodSphereOverride?: BoundingSphere,
  lodError = 0,
): WorkingCluster {
  const positions = Float32Array.from(pool.positions);
  const visSphere = computeVertexBoundingSphere(positions, indices);
  return {
    clusterId,
    producer,
    consumer: 0,
    indices,
    visibilitySphere: visSphere,
    lodSphere: lodSphereOverride ?? visSphere,
    lodError,
  };
}

function buildFinestClusters(
  domain: AnalyzedTopologyDomain,
  cfg: NormalizedClusterLodBuilderConfig,
): WorkingCluster[] {
  const parts = partitionTrianglesIntoClusters(
    domain.sourceIndices,
    domain.pool.posOfVertex,
    domain.pool.posCoords,
    cfg.minClusterTriangles,
    cfg.maxClusterTriangles,
    cfg.maxClusterVertices,
  );

  const clusters: WorkingCluster[] = [];
  for (const triList of parts) {
    const slice = new Uint32Array(triList.length * 3);
    for (let i = 0; i < triList.length; i++) {
      const t = triList[i] as number;
      slice[i * 3] = domain.sourceIndices[t * 3] as number;
      slice[i * 3 + 1] = domain.sourceIndices[t * 3 + 1] as number;
      slice[i * 3 + 2] = domain.sourceIndices[t * 3 + 2] as number;
    }
    clusters.push(
      createWorkingCluster(clusters.length, CLUSTER_LOD_FINEST_SENTINEL, slice, domain.pool),
    );
  }
  return clusters;
}

function concatenateClusterIndices(children: readonly WorkingCluster[]): Uint32Array {
  let total = 0;
  for (const c of children) total += c.indices.length;
  const merged = new Uint32Array(total);
  let cursor = 0;
  for (const c of children) {
    merged.set(c.indices, cursor);
    cursor += c.indices.length;
  }
  return merged;
}

function splitSimplifiedIndices(
  simplifiedIndices: Uint32Array,
  pool: HierarchyVertexPool,
  cfg: NormalizedClusterLodBuilderConfig,
): Uint32Array[] {
  const triCount = simplifiedIndices.length / 3;
  if (triCount <= cfg.maxClusterTriangles) {
    const distinct = new Set<number>(simplifiedIndices);
    if (distinct.size <= cfg.maxClusterVertices) return [simplifiedIndices];
  }
  const parts = partitionTrianglesIntoClusters(
    simplifiedIndices,
    pool.posOfVertex,
    pool.posCoords,
    cfg.minClusterTriangles,
    cfg.maxClusterTriangles,
    cfg.maxClusterVertices,
  );
  return parts.map((triList) => {
    const out = new Uint32Array(triList.length * 3);
    for (let i = 0; i < triList.length; i++) {
      const t = triList[i] as number;
      out[i * 3] = simplifiedIndices[t * 3] as number;
      out[i * 3 + 1] = simplifiedIndices[t * 3 + 1] as number;
      out[i * 3 + 2] = simplifiedIndices[t * 3 + 2] as number;
    }
    return out;
  });
}

function reduceClusterGroup(
  children: readonly WorkingCluster[],
  domain: AnalyzedTopologyDomain,
  openSilhouetteEdges: ReadonlySet<string>,
  cfg: NormalizedClusterLodBuilderConfig,
): ReducedGroupOutcome | undefined {
  const limit = cfg.maxClusterTriangles;
  const merged = concatenateClusterIndices(children);
  const childTriangles = merged.length / 3;
  const maxParents = Math.max(1, Math.ceil(childTriangles / (2 * limit)));
  const step = Math.max(1, Math.min(2, Math.floor(limit / 8)));
  const minTarget = Math.max(1, Math.floor(limit / 2));

  for (let target = limit - step; target >= minTarget; target -= step) {
    const cp = domain.pool.checkpoint();
    const proportionalBudget = Math.max(1, Math.floor((childTriangles * target) / (2 * limit)));
    const targetTriangles = Math.min(maxParents * target, proportionalBudget, childTriangles - 1);
    if (targetTriangles < 1) {
      domain.pool.restore(cp);
      break;
    }

    const simplified = simplifyGroupMesh({
      pool: domain.pool,
      mergedIndices: merged,
      targetTriangles,
      openSilhouetteGlobalEdges: openSilhouetteEdges,
      lockOpenBoundary: cfg.lockOpenBoundary,
      lockHardEdges: cfg.lockHardEdges,
      attributeWeight: cfg.attributeWeight,
      meshDiagonal: domain.diagonal,
    });

    if (simplified.indices.length < 3 || simplified.indices.length >= merged.length) {
      domain.pool.restore(cp);
      continue;
    }

    const parentSlices = splitSimplifiedIndices(simplified.indices, domain.pool, cfg);
    if (parentSlices.length > maxParents) {
      domain.pool.restore(cp);
      continue;
    }

    const positionsSnapshot = Float32Array.from(domain.pool.positions);
    const verified = verifyDecodedGroupReplacement({
      childIndices: merged,
      childClusterCount: children.length,
      parentClusters: parentSlices,
      positions: positionsSnapshot,
      ...(cfg.lockOpenBoundary
        ? {}
        : { unlockedOpenSilhouetteKeys: simplified.unlockedOpenSilhouetteKeys }),
    });
    if (!verified.ok) {
      domain.pool.restore(cp);
      continue;
    }

    const groupSphere = encloseBoundingSpheres(children.map((c) => c.lodSphere));
    let maxChildErr = 0;
    for (const c of children) {
      if (c.lodError > maxChildErr) maxChildErr = c.lodError;
    }
    const groupError = Math.fround(Math.max(simplified.localError, maxChildErr));

    return {
      parentIndicesList: parentSlices,
      groupSphere,
      groupError,
      extraProtectedTriangles: simplified.extraProtectedTriangles,
    };
  }

  return undefined;
}

interface HierarchyAccumulator {
  readonly allClusters: WorkingCluster[];
  readonly groups: ClusterLodGroupRecord[];
  readonly levels: ClusterLodLevelRecord[];
  readonly inputs: number[];
  readonly levelStats: ClusterLodLevelBuildStats[];
  extraProtectedTriangles: number;
}

function runReductionLevels(
  initialActive: WorkingCluster[],
  domain: AnalyzedTopologyDomain,
  openSilhouetteEdges: ReadonlySet<string>,
  cfg: NormalizedClusterLodBuilderConfig,
): Result<HierarchyAccumulator, ClusterLodBuildRefusal> {
  const acc: HierarchyAccumulator = {
    allClusters: [...initialActive],
    groups: [],
    levels: [],
    inputs: [],
    levelStats: [],
    extraProtectedTriangles: 0,
  };

  let active = initialActive;
  let levelIndex = 0;
  const maxLevels = 32;

  while (active.length > 1) {
    if (levelIndex >= maxLevels) {
      return err(
        makeClusterLodRefusal(
          'cluster-lod-non-convergent-hierarchy',
          cfg.sourceKey,
          `Cluster DAG exceeded ${maxLevels} reduction levels without converging`,
        ),
      );
    }

    const groupingItems: ActiveClusterGroupingItem[] = active.map((c) => ({
      clusterId: c.clusterId,
      producer: c.producer,
      indices: c.indices,
      center: [c.visibilitySphere[0], c.visibilitySphere[1], c.visibilitySphere[2]],
    }));

    const batches = groupActiveClusters(
      groupingItems,
      domain.pool.posOfVertex,
      cfg.minGroupClusters,
      cfg.maxGroupClusters,
    );
    if (batches.length === 0) break;

    const firstGroup = acc.groups.length;
    const nextActive: WorkingCluster[] = [];
    const graduatedRoots: WorkingCluster[] = [];
    let levelInClusters = 0;
    let levelOutClusters = 0;
    let levelInTris = 0;
    let levelOutTris = 0;
    let levelMaxError = 0;

    for (const batch of batches) {
      if (batch.length === 1) {
        nextActive.push(active[batch[0] as number] as WorkingCluster);
        continue;
      }
      const children = batch.map((idx) => active[idx] as WorkingCluster);
      const outcome = reduceClusterGroup(children, domain, openSilhouetteEdges, cfg);
      if (outcome === undefined) {
        // Boundary-saturated cluster batch: no interior edges remain unlocked, so these
        // clusters graduate cleanly as coarsest root clusters (Section 02: reduce or stop).
        for (const ch of children) graduatedRoots.push(ch);
        continue;
      }

      const groupSlot = acc.groups.length + 1;
      const inputFirst = acc.inputs.length;
      for (const ch of children) {
        ch.consumer = groupSlot;
        acc.inputs.push(ch.clusterId);
        levelInTris += ch.indices.length / 3;
      }
      levelInClusters += children.length;

      acc.groups.push({
        sphere: outcome.groupSphere,
        error: outcome.groupError,
        inputFirst,
        inputCount: children.length,
        flags: packClusterLodGroupFlags(levelIndex, 0),
      });

      for (const pSlice of outcome.parentIndicesList) {
        const parentCluster = createWorkingCluster(
          acc.allClusters.length,
          groupSlot,
          pSlice,
          domain.pool,
          outcome.groupSphere,
          outcome.groupError,
        );
        acc.allClusters.push(parentCluster);
        nextActive.push(parentCluster);
        levelOutTris += pSlice.length / 3;
      }
      levelOutClusters += outcome.parentIndicesList.length;
      if (outcome.groupError > levelMaxError) levelMaxError = outcome.groupError;
      acc.extraProtectedTriangles += outcome.extraProtectedTriangles;
    }

    const addedGroups = acc.groups.length - firstGroup;
    if (addedGroups === 0) {
      if (acc.groups.length === 0) {
        return err(
          makeClusterLodRefusal(
            'cluster-lod-non-convergent-hierarchy',
            cfg.sourceKey,
            'no boundary-preserving edge collapses converged at level 0',
          ),
        );
      }
      active = [...graduatedRoots, ...nextActive];
      break;
    }

    acc.levels.push({ firstGroup, groupCount: addedGroups });
    acc.levelStats.push({
      level: levelIndex,
      groupCount: addedGroups,
      inputClusterCount: levelInClusters,
      outputClusterCount: levelOutClusters,
      inputTriangleCount: levelInTris,
      outputTriangleCount: levelOutTris,
      maxGroupError: levelMaxError,
    });

    active = nextActive;
    levelIndex += 1;
  }

  const beyondRoot = clusterLodBeyondRootSentinel(acc.groups.length);
  for (const cl of acc.allClusters) {
    if (cl.consumer === 0) cl.consumer = beyondRoot;
  }
  return ok(acc);
}

function buildHeaderFlags(cfg: NormalizedClusterLodBuilderConfig): number {
  let flags = CLUSTER_LOD_HEADER_FLAG_HAS_FALLBACK;
  if (cfg.lockOpenBoundary) flags |= CLUSTER_LOD_HEADER_FLAG_LOCKED_OPEN_BOUNDARY;
  if (cfg.lockHardEdges) flags |= CLUSTER_LOD_HEADER_FLAG_LOCKED_HARD_EDGES;
  return flags;
}

/**
 * Builds a validated `ClusterLodBin v1` hierarchy from a canonical single-domain static `MeshAsset`.
 * On unsupported, non-manifold, contacting-thin-sheet, or non-convergent geometry, returns a
 * structured refusal (`keepOrdinaryMesh: true`) without altering or mis-welding the source mesh.
 */
export function buildClusterLod(
  mesh: MeshAsset,
  options: ClusterLodBuilderOptions = {},
): Result<ClusterLodBuildProduct, ClusterLodBuildRefusal> {
  const cfgRes = normalizeBuilderOptions(options);
  if (!cfgRes.ok) return cfgRes;
  const cfg = cfgRes.value;

  const domainRes = analyzeTopologyDomain(mesh, cfg.sourceKey);
  if (!domainRes.ok) return domainRes;
  const domain = domainRes.value;

  const openSilhouetteEdges = collectOpenSilhouetteEdges(domain);
  const finestClusters = buildFinestClusters(domain, cfg);
  const redRes = runReductionLevels(finestClusters, domain, openSilhouetteEdges, cfg);
  if (!redRes.ok) return redRes;
  const acc = redRes.value;

  let totalHierarchyIndices = 0;
  for (const cl of acc.allClusters) totalHierarchyIndices += cl.indices.length;
  const packedIndices = new Uint32Array(totalHierarchyIndices);
  const clusterRecords: ClusterLodClusterRecord[] = [];
  let indexCursor = 0;
  let coarsestIndices = 0;
  const beyondRoot = clusterLodBeyondRootSentinel(acc.groups.length);

  for (const cl of acc.allClusters) {
    packedIndices.set(cl.indices, indexCursor);
    clusterRecords.push({
      producer: cl.producer,
      consumer: cl.consumer,
      firstIndex: indexCursor,
      indexCount: cl.indices.length,
      bounds: cl.visibilitySphere,
    });
    indexCursor += cl.indices.length;
    if (cl.consumer === beyondRoot) coarsestIndices += cl.indices.length;
  }

  const snap = domain.pool.snapshot();
  const builderConfigDigest = computeBuilderConfigDigest(cfg);
  const encodedRes = encodeClusterLodBin({
    flags: buildHeaderFlags(cfg),
    attributeMask: snap.attributeMask,
    vertexStrideBytes: snap.vertexStrideBytes,
    vertexCount: snap.totalVertexCount,
    sourceGeometryDigest: domain.sourceGeometryDigest,
    builderConfigDigest,
    boundsSphere: domain.boundsSphere,
    boundsMin: domain.boundsMin,
    boundsMax: domain.boundsMax,
    groups: acc.groups,
    levels: acc.levels,
    clusters: clusterRecords,
    inputs: Uint32Array.from(acc.inputs),
    vertexBytes: snap.vertexBytes,
    indices: packedIndices,
    fallbackIndices: domain.sourceIndices,
  });

  if (!encodedRes.ok) {
    return err(
      makeClusterLodRefusal(
        'cluster-lod-encode-validation-failed',
        cfg.sourceKey,
        `${encodedRes.error.code}: ${encodedRes.error.actual}`,
      ),
    );
  }

  const decodedRes = decodeClusterLodBin(encodedRes.value, {
    sourceKey: cfg.sourceKey,
    verifyVertexBounds: true,
  });
  if (!decodedRes.ok) {
    return err(
      makeClusterLodRefusal(
        'cluster-lod-encode-validation-failed',
        cfg.sourceKey,
        `${decodedRes.error.code}: ${decodedRes.error.actual}`,
      ),
    );
  }

  return ok({
    asset: decodedRes.value,
    bytes: encodedRes.value,
    report: {
      sourceKey: cfg.sourceKey,
      finestTriangleCount: domain.triangleCount,
      coarsestTriangleCount: coarsestIndices / 3,
      baseVertexCount: snap.baseVertexCount,
      totalVertexCount: snap.totalVertexCount,
      synthesizedVertexCount: snap.totalVertexCount - snap.baseVertexCount,
      clusterCount: acc.allClusters.length,
      groupCount: acc.groups.length,
      levelCount: acc.levels.length,
      extraProtectedTriangles: acc.extraProtectedTriangles,
      openBoundaryEdgeCount: domain.openBoundaryEdgeCount,
      hardAttributeEdgeCount: domain.hardAttributeEdgeCount,
      levels: acc.levelStats,
    },
  });
}
