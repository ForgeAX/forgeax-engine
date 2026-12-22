// Public exports for offline GPU-Driven Cluster LOD DAG production, post-decode
// boundary verification, and reusable Stage 1-5 / visual benchmark mesh fixtures.

export {
  areBoundaryMultisetsEqual,
  type DecodedBoundaryInspection,
  encodeDecodedPosKey,
  inspectDecodedCutTopology,
  verifyDecodedGroupReplacement,
} from './boundary-verifier.js';
export {
  computePositionAabb,
  computeVertexBoundingSphere,
  encloseBoundingSpheres,
} from './bounding-spheres.js';
export { buildClosedScanClusterLod, buildScanClusterLod } from './closed-scan.js';
export { buildClusterLod } from './dag-builder.js';
export {
  buildCanonicalSingleSubmeshAsset,
  buildDesignProbeClusterLodAsset,
  type CurvedIrregularBridgeOptions,
  createContactingThinSheetsMesh,
  createCurvedIrregularBridgeMesh,
  createFlatPlaneClusterMesh,
  createNonManifoldMeshCounterexample,
  createPerforatedPlateWithHolesMesh,
  createUltraThinSliverRibbonMesh,
  createUvSeamedTubeMesh,
  type DesignProbeClusterLodBundle,
} from './fixtures.js';
export {
  type ActiveClusterGroupingItem,
  groupActiveClusters,
  partitionTrianglesIntoClusters,
  partitionWeightedGraph,
  SPATIAL_LOCALITY_WEAK_WEIGHT,
  TRIANGLE_SHARED_EDGE_WEIGHT,
  type WeightedGraphEdge,
  type WeightedGraphInput,
} from './graph-partitioner.js';
export {
  compareMultiMaterialSplitVsUnifiedBaseline,
  createTwoToneGabledHouseMesh,
  type SplitByMaterialBaselineComparison,
  splitMultiMaterialMeshBySubmesh,
  type TwoToneGabledHouseOptions,
} from './multimaterial-fixtures.js';
export {
  type GroupSimplificationInput,
  type GroupSimplificationOutput,
  simplifyGroupMesh,
} from './qem-simplifier.js';
export {
  type AnalyzedTopologyDomain,
  analyzeTopologyDomain,
  HierarchyVertexPool,
  type VertexPoolSnapshot,
} from './topology-domain.js';
export {
  type BoundingSphere,
  type ClusterLodBuilderOptions,
  type ClusterLodBuildProduct,
  type ClusterLodBuildRefusal,
  type ClusterLodBuildReport,
  type ClusterLodLevelBuildStats,
  type ClusterLodRefusalCode,
  makeClusterLodRefusal,
  type NormalizedClusterLodBuilderConfig,
} from './types.js';
