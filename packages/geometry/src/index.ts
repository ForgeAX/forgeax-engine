// @forgeax/engine-geometry - single-import barrel.
//
// AI users get the procedural geometry factories under one namespace import,
// each returning `Result<MeshAsset, AssetError>` (charter F1 single-entry
// indexability; P3 explicit failure). Alongside them: the vertex attribute
// layout SSOT (deriveVertexBufferLayout / buildMeshAttributeMapForUvSets /
// GpuVertexBufferLayoutEntry) and the tangent helper (computeTangentVec4)
// consumed by the runtime pipeline + material layers.
//
// Attribute layout (all factories): position (3 floats) + normal (3 floats) +
// uv (2 floats), expanded to the 12-float runtime layout (adds tangent vec4)
// by the primitive finalizer / PROCEDURAL_FLOATS_PER_VERTEX.

export { decodeMeshBinary, normalizeMeshPayload } from './assets/mesh-binary';
export { meshAssetContribution, meshAssetDecoder } from './assets/mesh-decoder';
export * from './assets/primitive-mesh';
export { MeshBinAssetError, type UnpackedMeshBin, unpackMeshBin } from './assets/unpack-mesh-bin';
export { GeometryBatcher } from './batcher';
export {
  createBoxGeometry,
  meshFromInterleaved,
  PROCEDURAL_FLOATS_PER_VERTEX,
} from './box';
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
  type BakeClothOptions,
  bakeClothSurface,
  clothAssetContribution,
  clothNodeFrame,
} from './cloth';
export type { GeometryErrorContext, PolygonShape } from './contour';
export {
  createCapsuleGeometry,
  createConeGeometry,
  createCylinderGeometry,
  createTorusGeometry,
} from './cylinder';
export { createDecalGeometry, type DecalGeometryOptions } from './decal';
export {
  createDeformationEvaluator,
  type DeformationEvaluator,
} from './deformation-evaluate';
export { createCircleGeometry, createRingGeometry } from './disc';
export type {
  DistanceFieldError,
  FieldVec3,
  GeometricDistanceField,
  MeshDistanceField,
} from './distance-field';
export {
  buildMeshDistanceField,
  distanceFieldMeshDigest,
  MESH_DISTANCE_FIELD_GENERATION_VERSION,
  sampleMeshDistanceField,
} from './distance-field';
export {
  decodeMeshDistanceField,
  encodeMeshDistanceField,
  validateMeshDistanceField,
} from './distance-field-artifact';
export { distanceFieldTexel } from './distance-field-bricks';
// Edge factories return Result<MeshAsset, AssetError>; threshold units are degrees.
export { createEdgesGeometry, createWireframeGeometry } from './edges';
export { createExtrusionGeometry, type ExtrusionOptions } from './extrusion';
export { type BakeFleshOptions, bakeFlesh, fleshAssetContribution } from './flesh';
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
  type InstanceAttributes,
  type InstanceBatchData,
  InstanceBatcher,
  type InstanceBatcherOptions,
} from './instance-batcher';
export { isFiniteAabb, withMeshAabb } from './mesh-aabb.js';
export * from './mesh-builder';
export * from './mesh-card-artifact';
export { buildMeshCardLayout, meshCardSidednessDigest } from './mesh-card-layout';
export { buildMeshCollision, validateMeshCollisionAttachment } from './mesh-collision';
export { type MeshBinEncodeError, packMeshBin, prepareMeshData } from './mesh-data.js';
export * from './mesh-distance-field-product';
export * from './mesh-draw-description';
export * from './mesh-material-slots';
export {
  type BoxFaceKey,
  type BoxFaceUvRect,
  type BoxFaceUvRects,
  type DisplaceGeometryOptions,
  type DisplaceVertexFn,
  displaceGeometry,
  type GeometryTransformTRS,
  mergeGeometries,
  type OrientGeometryBetweenOptions,
  orientGeometryBetween,
  type RecomputeNormalsOptions,
  recomputeNormals,
  remapBoxFaceUvs,
  transformGeometry,
} from './mesh-ops';
export { validateMeshPayload } from './mesh-payload-validate';
export type { ReadonlyMeshAttributeWindow } from './mesh-storage';
export {
  copyMeshAttribute,
  deformationMeshSignature,
  interleavedMesh,
  interleavedMeshFiniteFailure,
  invalidMeshAttributeDeclaration,
  type MeshAttributeKey,
  type MeshAttributeWindow,
  meshAttributeChannels,
  meshAttributeLayout,
  meshAttributeWindow,
  skinWeightDenominator,
} from './mesh-storage';
export { type MeshTriangleData, readMeshTriangles } from './mesh-triangles';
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
export { packMeshTangentFrame32 } from './pack-tangent-frame32';
export {
  createParametricGridGeometry,
  type ParametricGridOptions,
  type ParametricGridSample,
} from './parametric-grid';
export { createPlaneGeometry } from './plane';
export * from './polyhedron';
export * from './procedural';
export { createProfileSweepGeometry, type ProfileSweepOptions } from './profile-sweep';
export {
  createRibbonGeometry,
  type RibbonGeometryOptions,
  type RibbonPivot,
} from './ribbon';
export { createRoundedBoxGeometry } from './rounded-box';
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
export { createShapeGeometry, type ShapeGeometryOptions } from './shape-geometry';
export { createShape2D, Shape2D } from './shape2d';
export { createSphereGeometry } from './sphere';
export { computeTangentVec4, writeNormalPlaneTangent } from './tangent';
export { decodeTangentFrame32, encodeTangentFrame32 } from './tangent-frame32';
export { createTerrainGrids } from './terrain-grid.js';
export {
  type BoxUvAlignAxis,
  type BoxUvOrigin,
  type ProjectBoxUvsOptions,
  projectBoxUvs,
} from './uv-project';
export {
  buildMeshAttributeMapForUvSets,
  captureVertexLayoutProjection,
  DEFAULT_VERTEX_ATTRIBUTE_MAP,
  deriveVertexBufferLayout,
  deriveVertexBufferLayoutFromProjection,
  deriveVertexCount,
  deriveVertexLayoutProjection,
  deriveVertexLayoutProjectionFromMask,
  type GpuVertexBufferLayoutEntry,
  interleaveStaticMeshVertexStreams,
  type MeshVertexStreamRange,
  type PackedVertexAttributes,
  packInterleavedVertexAttributes,
  packVertexAttributes,
  prepareStaticMeshVertexStreams,
  projectStaticMeshVertexStreams,
  SKIN_VERTEX_ATTRIBUTE_MAP,
  staticMeshVertexStreamsMatchRows,
  unpackInterleavedVertexAttributes,
  VertexAttributePackError,
  type VertexLayoutProjection,
  type VertexLayoutProjectionAttribute,
  vertexLayoutHasColor,
  visitStaticMeshWordSpans,
  visitVertexUvAliases,
} from './vertex-attribute-layout';
export { type WithVertexColorsOptions, withVertexColor, withVertexColors } from './vertex-color';
