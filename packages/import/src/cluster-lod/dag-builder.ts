// Offline iterative fine-to-coarse Cluster DAG builder (Sections 01, 02, 03, 07).
// Produces a post-decode verified `ClusterLodBin v1` binary payload and `ClusterLodAsset`.

import {
  CLUSTER_LOD_FINEST_SENTINEL,
  CLUSTER_LOD_HEADER_FLAG_HAS_FALLBACK,
  CLUSTER_LOD_HEADER_FLAG_LOCKED_HARD_EDGES,
  CLUSTER_LOD_HEADER_FLAG_LOCKED_OPEN_BOUNDARY,
  CLUSTER_LOD_HEADER_FLAG_RASTER_BOUNDS,
  type ClusterLodClusterRecord,
  type ClusterLodGroupRecord,
  type ClusterLodLevelRecord,
  type ClusterLodMaterialRange,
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
  groupScanClusters,
  partitionTrianglesIntoClusters,
} from './graph-partitioner.js';
import { simplifyGroupMesh } from './qem-simplifier.js';
import {
  type AnalyzedTopologyDomain,
  analyzeDomain,
  type HierarchyVertexPool,
  type ScanBoundary,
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
  readonly triMaterials: Uint16Array;
  readonly materialRanges: readonly ClusterLodMaterialRange[];
  readonly visibilitySphere: BoundingSphere;
  readonly lodSphere: BoundingSphere;
  readonly lodError: number;
}

interface ReducedGroupOutcome {
  readonly parentIndicesList: readonly Uint32Array[];
  readonly parentMaterialsList: readonly Uint16Array[];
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
    allowPartialReduction: options.allowPartialReduction === true,
    lockHardEdges: options.lockHardEdges === true,
    attributeWeight: options.attributeWeight ?? 0.05,
    allowMultiMaterial: options.allowMultiMaterial !== false,
    rasterBounds: options.rasterBounds === true,
  };

  if (cfg.allowPartialReduction && !cfg.lockOpenBoundary) {
    return err(
      makeClusterLodRefusal(
        'cluster-lod-invalid-input',
        cfg.sourceKey,
        'allowPartialReduction requires lockOpenBoundary',
      ),
    );
  }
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

function computeBuilderConfigDigest(
  cfg: NormalizedClusterLodBuilderConfig,
  scan: number | undefined,
): string {
  const canonical = JSON.stringify({
    v: 1,
    scan,
    maxT: cfg.maxClusterTriangles,
    minT: cfg.minClusterTriangles,
    maxV: cfg.maxClusterVertices,
    minG: cfg.minGroupClusters,
    maxG: cfg.maxGroupClusters,
    lockOpen: cfg.lockOpenBoundary,
    ...(cfg.allowPartialReduction ? { allowPartialReduction: true } : {}),
    lockHard: cfg.lockHardEdges,
    attrW: cfg.attributeWeight,
    // Keep the original digest for unextended assets.
    rasterBounds: cfg.rasterBounds || undefined,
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

function orderClusterTrianglesAndBuildMaterialRanges(
  rawIndices: Uint32Array,
  rawMaterials: Uint16Array,
  sectionCount: number,
): {
  readonly indices: Uint32Array;
  readonly triMaterials: Uint16Array;
  readonly materialRanges: readonly ClusterLodMaterialRange[];
} {
  const triCount = rawIndices.length / 3;
  if (sectionCount <= 1) {
    return {
      indices: rawIndices,
      triMaterials: rawMaterials,
      materialRanges: [{ materialIndex: 0, firstTriangle: 0, triangleCount: triCount }],
    };
  }
  const order = Array.from({ length: triCount }, (_, t) => t);
  order.sort((a, b) => (rawMaterials[a] ?? 0) - (rawMaterials[b] ?? 0) || a - b);
  const indices = new Uint32Array(rawIndices.length);
  const triMaterials = new Uint16Array(triCount);
  const materialRanges: ClusterLodMaterialRange[] = [];
  let runMat = -1;
  let runFirst = 0;
  let runLen = 0;
  for (let i = 0; i < triCount; i++) {
    const srcT = order[i] as number;
    const mat = rawMaterials[srcT] ?? 0;
    indices[i * 3] = rawIndices[srcT * 3] as number;
    indices[i * 3 + 1] = rawIndices[srcT * 3 + 1] as number;
    indices[i * 3 + 2] = rawIndices[srcT * 3 + 2] as number;
    triMaterials[i] = mat;
    if (mat === runMat) {
      runLen += 1;
    } else {
      if (runLen > 0) {
        materialRanges.push({
          materialIndex: runMat,
          firstTriangle: runFirst,
          triangleCount: runLen,
        });
      }
      runMat = mat;
      runFirst = i;
      runLen = 1;
    }
  }
  if (runLen > 0) {
    materialRanges.push({ materialIndex: runMat, firstTriangle: runFirst, triangleCount: runLen });
  }
  return { indices, triMaterials, materialRanges };
}

function createWorkingCluster(
  clusterId: number,
  producer: number,
  rawIndices: Uint32Array,
  rawMaterials: Uint16Array,
  sectionCount: number,
  pool: HierarchyVertexPool,
  lodSphereOverride?: BoundingSphere,
  lodError = 0,
): WorkingCluster {
  const ordered = orderClusterTrianglesAndBuildMaterialRanges(
    rawIndices,
    rawMaterials,
    sectionCount,
  );
  const positions = pool.positions;
  const visSphere = computeVertexBoundingSphere(positions, ordered.indices);
  return {
    clusterId,
    producer,
    consumer: 0,
    indices: ordered.indices,
    triMaterials: ordered.triMaterials,
    materialRanges: ordered.materialRanges,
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
  const sectionCount = domain.materialSlots.length;
  for (const triList of parts) {
    const slice = new Uint32Array(triList.length * 3);
    const mats = new Uint16Array(triList.length);
    for (let i = 0; i < triList.length; i++) {
      const t = triList[i] as number;
      slice[i * 3] = domain.sourceIndices[t * 3] as number;
      slice[i * 3 + 1] = domain.sourceIndices[t * 3 + 1] as number;
      slice[i * 3 + 2] = domain.sourceIndices[t * 3 + 2] as number;
      mats[i] = domain.sourceTriMaterials[t] ?? 0;
    }
    clusters.push(
      createWorkingCluster(
        clusters.length,
        CLUSTER_LOD_FINEST_SENTINEL,
        slice,
        mats,
        sectionCount,
        domain.pool,
      ),
    );
  }
  return clusters;
}

function concatenateClusterGeometry(children: readonly WorkingCluster[]): {
  readonly mergedIndices: Uint32Array;
  readonly mergedMaterials: Uint16Array;
} {
  let total = 0;
  for (const c of children) total += c.indices.length;
  const mergedIndices = new Uint32Array(total);
  const mergedMaterials = new Uint16Array(total / 3);
  let cursor = 0;
  let triCursor = 0;
  for (const c of children) {
    mergedIndices.set(c.indices, cursor);
    mergedMaterials.set(c.triMaterials, triCursor);
    cursor += c.indices.length;
    triCursor += c.triMaterials.length;
  }
  return { mergedIndices, mergedMaterials };
}

function splitSimplifiedGeometry(
  simplifiedIndices: Uint32Array,
  simplifiedMaterials: Uint16Array,
  pool: HierarchyVertexPool,
  cfg: NormalizedClusterLodBuilderConfig,
): { readonly indicesList: Uint32Array[]; readonly materialsList: Uint16Array[] } {
  const triCount = simplifiedIndices.length / 3;
  if (triCount <= cfg.maxClusterTriangles) {
    const distinct = new Set<number>(simplifiedIndices);
    if (distinct.size <= cfg.maxClusterVertices) {
      return { indicesList: [simplifiedIndices], materialsList: [simplifiedMaterials] };
    }
  }
  const parts = partitionTrianglesIntoClusters(
    simplifiedIndices,
    pool.posOfVertex,
    pool.posCoords,
    cfg.minClusterTriangles,
    cfg.maxClusterTriangles,
    cfg.maxClusterVertices,
  );
  const indicesList: Uint32Array[] = [];
  const materialsList: Uint16Array[] = [];
  for (const triList of parts) {
    const outIdx = new Uint32Array(triList.length * 3);
    const outMat = new Uint16Array(triList.length);
    for (let i = 0; i < triList.length; i++) {
      const t = triList[i] as number;
      outIdx[i * 3] = simplifiedIndices[t * 3] as number;
      outIdx[i * 3 + 1] = simplifiedIndices[t * 3 + 1] as number;
      outIdx[i * 3 + 2] = simplifiedIndices[t * 3 + 2] as number;
      outMat[i] = simplifiedMaterials[t] ?? 0;
    }
    indicesList.push(outIdx);
    materialsList.push(outMat);
  }
  return { indicesList, materialsList };
}

type GroupRejection =
  | 'noTriangleReductionGroups'
  | 'noClusterReductionGroups'
  | 'parentBudgetGroups'
  | 'vertexBudgetGroups'
  | 'boundaryRejectedGroups';

function reduceClusterGroup(
  children: readonly WorkingCluster[],
  domain: AnalyzedTopologyDomain,
  openSilhouetteEdges: ReadonlySet<string>,
  cfg: NormalizedClusterLodBuilderConfig,
  partial: boolean,
): ReducedGroupOutcome | GroupRejection {
  const limit = cfg.maxClusterTriangles;
  const { mergedIndices: merged, mergedMaterials } = concatenateClusterGeometry(children);
  const childTriangles = merged.length / 3;
  const maxParents = Math.max(1, Math.ceil(childTriangles / (2 * limit)));
  const step = Math.max(1, Math.min(2, Math.floor(limit / 8)));
  const minTarget = Math.max(1, Math.floor(limit / 2));
  let rejection: GroupRejection = 'noTriangleReductionGroups';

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
      mergedMaterials,
      targetTriangles,
      openSilhouetteGlobalEdges: openSilhouetteEdges,
      lockOpenBoundary: cfg.lockOpenBoundary,
      lockHardEdges: cfg.lockHardEdges,
      attributeWeight: cfg.attributeWeight,
      meshDiagonal: domain.diagonal,
    });

    // Above target the deterministic collapse heap is exhausted. A lower target
    // would repeat the same candidate, including the same protected edges.
    const stalled = simplified.indices.length > targetTriangles * 3;
    if (simplified.indices.length < 3 || simplified.indices.length >= merged.length) {
      domain.pool.restore(cp);
      return 'noTriangleReductionGroups';
    }
    if (partial && domain.pool.vertexCount > 2 * domain.pool.baseVertexCount) {
      domain.pool.restore(cp);
      return 'vertexBudgetGroups';
    }

    const { indicesList: parentSlices, materialsList: parentMatSlices } = splitSimplifiedGeometry(
      simplified.indices,
      simplified.triMaterials,
      domain.pool,
      cfg,
    );
    if (parentSlices.length >= children.length || (!partial && parentSlices.length > maxParents)) {
      domain.pool.restore(cp);
      rejection =
        parentSlices.length >= children.length ? 'noClusterReductionGroups' : 'parentBudgetGroups';
      if (stalled) break;
      continue;
    }

    const positionsSnapshot = Float32Array.from(domain.pool.positions);
    const verified = verifyDecodedGroupReplacement({
      childIndices: merged,
      childMaterials: mergedMaterials,
      childClusterCount: children.length,
      parentClusters: parentSlices,
      parentClusterMaterials: parentMatSlices,
      positions: positionsSnapshot,
      ...(cfg.lockOpenBoundary
        ? {}
        : { unlockedOpenSilhouetteKeys: simplified.unlockedOpenSilhouetteKeys }),
    });
    if (!verified.ok) {
      domain.pool.restore(cp);
      rejection = 'boundaryRejectedGroups';
      if (stalled) break;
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
      parentMaterialsList: parentMatSlices,
      groupSphere,
      groupError,
      extraProtectedTriangles: simplified.extraProtectedTriangles,
    };
  }

  return rejection;
}

export interface ScanPartition {
  readonly leaves: readonly Uint32Array[];
  readonly reducibleCount: number;
  reduce(
    merged: Uint32Array,
    childCount: number,
  ): { slices: Uint32Array[]; error: number; protectedCount: number } | undefined;
}

function reduceScanGroup(
  children: readonly WorkingCluster[],
  scan: ScanPartition,
): ReducedGroupOutcome | undefined {
  const { mergedIndices } = concatenateClusterGeometry(children);
  const result = scan.reduce(mergedIndices, children.length);
  if (!result) return undefined;
  return {
    parentIndicesList: result.slices,
    parentMaterialsList: result.slices.map((x) => new Uint16Array(x.length / 3)),
    groupSphere: encloseBoundingSpheres(children.map((c) => c.lodSphere)),
    groupError: Math.max(result.error, ...children.map((c) => c.lodError)),
    extraProtectedTriangles: result.protectedCount,
  };
}

interface HierarchyAccumulator {
  readonly allClusters: WorkingCluster[];
  readonly groups: ClusterLodGroupRecord[];
  readonly levels: ClusterLodLevelRecord[];
  readonly inputs: number[];
  readonly levelStats: ClusterLodLevelBuildStats[];
  extraProtectedTriangles: number;
}

function reduceClusterLevel(
  active: readonly WorkingCluster[],
  acc: HierarchyAccumulator,
  domain: AnalyzedTopologyDomain,
  openSilhouetteEdges: ReadonlySet<string>,
  cfg: NormalizedClusterLodBuilderConfig,
  levelIndex: number,
  partial: boolean,
  scan?: ScanPartition,
) {
  const groupingItems: ActiveClusterGroupingItem[] = active.map((c) => ({
    clusterId: c.clusterId,
    producer: c.producer,
    indices: c.indices,
    center: [c.visibilitySphere[0], c.visibilitySphere[1], c.visibilitySphere[2]],
  }));

  const batches = scan
    ? groupScanClusters(groupingItems, domain, cfg.minGroupClusters, cfg.maxGroupClusters)
    : groupActiveClusters(
        groupingItems,
        domain.pool.posOfVertex,
        cfg.minGroupClusters,
        cfg.maxGroupClusters,
      );
  if (batches.length === 0) return undefined;

  const firstGroup = acc.groups.length;
  const nextActive: WorkingCluster[] = [];
  const graduatedRoots: WorkingCluster[] = [];
  let levelInClusters = 0;
  let levelOutClusters = 0;
  let levelInTris = 0;
  let levelOutTris = 0;
  let levelMaxError = 0;
  const rejected: Record<GroupRejection, number> = {
    noTriangleReductionGroups: 0,
    noClusterReductionGroups: 0,
    parentBudgetGroups: 0,
    vertexBudgetGroups: 0,
    boundaryRejectedGroups: 0,
  };

  for (const batch of batches) {
    if (batch.length === 1) {
      nextActive.push(active[batch[0] as number] as WorkingCluster);
      continue;
    }
    const children = batch.map((idx) => active[idx] as WorkingCluster);
    const outcome = scan
      ? reduceScanGroup(children, scan)
      : reduceClusterGroup(children, domain, openSilhouetteEdges, cfg, partial);
    if (outcome === undefined || typeof outcome === 'string') {
      if (typeof outcome === 'string') rejected[outcome]++;
      // A failed scan batch may have different neighbours after other groups reduce.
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

    for (let pi = 0; pi < outcome.parentIndicesList.length; pi++) {
      const pSlice = outcome.parentIndicesList[pi] as Uint32Array;
      const pMats = outcome.parentMaterialsList[pi] as Uint16Array;
      const parentCluster = createWorkingCluster(
        acc.allClusters.length,
        groupSlot,
        pSlice,
        pMats,
        domain.materialSlots.length,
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
  return {
    firstGroup,
    addedGroups,
    nextActive,
    graduatedRoots,
    rejected,
    levelInClusters,
    levelOutClusters,
    levelInTris,
    levelOutTris,
    levelMaxError,
  };
}

function runReductionLevels(
  initialActive: WorkingCluster[],
  domain: AnalyzedTopologyDomain,
  openSilhouetteEdges: ReadonlySet<string>,
  cfg: NormalizedClusterLodBuilderConfig,
  scan?: ScanPartition,
): Result<HierarchyAccumulator, ClusterLodBuildRefusal> {
  const acc: HierarchyAccumulator = {
    allClusters: [...initialActive],
    groups: [],
    levels: [],
    inputs: [],
    levelStats: [],
    extraProtectedTriangles: 0,
  };

  // Fixed leaves participate in every cut, outside the manifold reducer.
  let active = scan ? initialActive.slice(0, scan.reducibleCount) : initialActive;
  let levelIndex = 0;
  const maxLevels = 32;
  let partial = false;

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

    const level = reduceClusterLevel(
      active,
      acc,
      domain,
      openSilhouetteEdges,
      cfg,
      levelIndex,
      partial,
      scan,
    );
    if (!level) break;
    const {
      firstGroup,
      addedGroups,
      nextActive,
      graduatedRoots,
      rejected,
      levelInClusters,
      levelOutClusters,
      levelInTris,
      levelOutTris,
      levelMaxError,
    } = level;
    if (addedGroups === 0) {
      if (acc.groups.length === 0) {
        // The first attempt published no groups and restored every vertex checkpoint.
        if (!partial && cfg.allowPartialReduction && rejected.parentBudgetGroups > 0) {
          partial = true;
          continue;
        }
        return err(
          makeClusterLodRefusal(
            'cluster-lod-non-convergent-hierarchy',
            cfg.sourceKey,
            'no boundary-preserving edge collapses converged at level 0',
            scan ? undefined : rejected,
          ),
        );
      }
      active = [...graduatedRoots, ...nextActive];
      break;
    }

    if (partial) {
      // Count unchanged roots too. Require at least half of the usual 50% saving
      // across the whole mesh before paying for another set of indices.
      const sourceTriangles = domain.triangleCount;
      const savedTriangles = levelInTris - levelOutTris;
      const minimumSavedTriangles = Math.ceil(sourceTriangles / 4);
      if (savedTriangles < minimumSavedTriangles) {
        return err(
          makeClusterLodRefusal(
            'cluster-lod-non-convergent-hierarchy',
            cfg.sourceKey,
            'partial reduction saved less than a quarter of the source triangles',
            { ...rejected, sourceTriangles, savedTriangles, minimumSavedTriangles },
          ),
        );
      }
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

    // A partial replacement is terminal. Disjoint groups each strictly shrink,
    // so the hierarchy stores fewer than twice the original indices and clusters.
    if (partial) break;

    // Carry intact scan children into the smaller frontier. Only successful
    // replacements advance the level or publish errors.
    active = scan ? nextActive.concat(graduatedRoots) : nextActive;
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
  if (cfg.rasterBounds) flags |= CLUSTER_LOD_HEADER_FLAG_RASTER_BOUNDS;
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
  return buildHierarchy(mesh, options);
}

export function buildHierarchy(
  mesh: MeshAsset,
  options: ClusterLodBuilderOptions,
  partition?: (
    domain: AnalyzedTopologyDomain,
    locks: Uint8Array,
    cfg: NormalizedClusterLodBuilderConfig,
  ) => ScanPartition,
  boundary: ScanBoundary = 'closed',
): Result<ClusterLodBuildProduct, ClusterLodBuildRefusal> {
  const cfgRes = normalizeBuilderOptions(options);
  if (!cfgRes.ok) return cfgRes;
  const cfg = cfgRes.value;

  const domainRes = analyzeDomain(
    mesh,
    cfg.sourceKey,
    cfg.allowMultiMaterial,
    partition ? boundary : undefined,
  );
  if (!domainRes.ok) return domainRes;
  const domain = domainRes.value;

  const openSilhouetteEdges = collectOpenSilhouetteEdges(domain);
  const scan = partition && domain.scanLocks ? partition(domain, domain.scanLocks, cfg) : undefined;
  const finestClusters = scan
    ? scan.leaves.map((indices, i) =>
        createWorkingCluster(
          i,
          CLUSTER_LOD_FINEST_SENTINEL,
          indices,
          new Uint16Array(indices.length / 3),
          1,
          domain.pool,
        ),
      )
    : buildFinestClusters(domain, cfg);
  const redRes = runReductionLevels(finestClusters, domain, openSilhouetteEdges, cfg, scan);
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
  const builderConfigDigest = computeBuilderConfigDigest(
    cfg,
    domain.isolated ? 17 : domain.junctions ? 16 : scan ? 15 : undefined,
  );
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
    materialSlots: domain.materialSlots,
    fallbackSubmeshes: domain.fallbackSubmeshes,
    clusterMaterialRanges: acc.allClusters.map((c) => c.materialRanges),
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
      materialSlotCount: domain.materialSlots.length,
      crossMaterialEdgeCount: domain.crossMaterialEdgeCount,
      levels: acc.levelStats,
    },
  });
}
