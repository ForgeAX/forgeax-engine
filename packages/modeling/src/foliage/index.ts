// Zero-WASM pure-TS foliage, branching, ribbon, parametric-grid, frame-array,
// normal-transfer, scatter, and mesh normal/displacement helpers.
// Contains zero imports from @forgeax/modeling-kernel.

export {
  type BranchAnchor,
  type BranchAnchorTransformOptions,
  type BranchAnchorTrs,
  type BranchLevelSpec,
  type BranchRollMode,
  type BranchSegment,
  type BranchSkeleton,
  type BranchSkeletonBounds,
  type BranchSkeletonGeometryOptions,
  type BranchSkeletonSpec,
  branchAnchorToMat4,
  branchAnchorToTrs,
  buildBranchSkeletonGeometry,
  generateBranchSkeleton,
} from './branch-graph';
export {
  generatePhyllotaxisFrames,
  generatePolylineFrames,
  type PhyllotaxisDistributionMode,
  type PhyllotaxisFramesOptions,
  type PlacementFrame,
  type PlacementFrameTransformOptions,
  type PlacementFrameTrs,
  type PolylineFramesOptions,
  placementFrameToMat4,
  placementFrameToTrs,
} from './frame-arrays';
export {
  createGrassTuftGeometry,
  type GrassTuftGeometryOptions,
} from './grass-tuft';
export {
  type BoxFaceKey,
  type BoxFaceUvRect,
  type BoxFaceUvRects,
  type BoxUvAlignAxis,
  type BoxUvOrigin,
  type DisplaceGeometryOptions,
  type DisplaceVertexFn,
  displaceGeometry,
  type ProjectBoxUvsOptions,
  projectBoxUvs,
  type RecomputeNormalsOptions,
  recomputeNormals,
  remapBoxFaceUvs,
} from './mesh-ops-ext';
export {
  type BakeColorRampOptions,
  bakeColorRamp,
  type ColorRampStop,
  type EllipsoidLobe,
  type LinearColorInput,
  type RadialNormalMode,
  type SpatialColorSample,
  type TransferLobeFieldNormalsOptions,
  type TransferNormalsFromMeshOptions,
  type TransferRadialNormalsOptions,
  transferLobeFieldNormals,
  transferNormalsFromMesh,
  transferRadialNormals,
  withNormals,
} from './normal-transfer';
export {
  createParametricGridGeometry,
  type ParametricGridOptions,
  type ParametricGridSample,
} from './parametric-grid';
export {
  createRibbonGeometry,
  type RibbonGeometryOptions,
  type RibbonPivot,
} from './ribbon';
export {
  type LobeFieldScatterPoint,
  type PoissonDisk2DOptions,
  type ScatterOnLobeFieldOptions,
  type ScatterOnMeshOptions,
  type SurfaceFrameTransformOptions,
  type SurfaceFrameTrs,
  type SurfaceScatterPoint,
  samplePoissonDisk2D,
  scatterOnLobeField,
  scatterOnMesh,
  surfaceFrameToMat4,
  surfaceFrameToTrs,
} from './scatter';
