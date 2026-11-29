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

export type { VertexAttributePackDetail } from '@forgeax/engine-types';
export { MeshBinAssetError } from './assets/mesh-bin-error';
export { decodeMeshBinary, normalizeMeshPayload } from './assets/mesh-binary';
export { meshAssetContribution, meshAssetDecoder, meshAssetKind } from './assets/mesh-decoder';
export * from './assets/primitive-mesh';
export { type UnpackedMeshBin, unpackMeshBin } from './assets/unpack-mesh-bin';
export {
  createBoxGeometry,
  meshFromInterleaved,
  PROCEDURAL_FLOATS_PER_VERTEX,
} from './box';
export { createCapsuleGeometry } from './capsule';
export { bakeClothSurface, clothAssetContribution, clothNodeFrame } from './cloth';
export { createConeGeometry } from './cone';
export type { PolygonShape } from './contour';
export { createCylinderGeometry } from './cylinder';
export { createDecalGeometry, type DecalGeometryOptions } from './decal';
export { deformationMeshSignature } from './deformation-mesh-signature';
export * from './dim2';
export type {
  DistanceFieldError,
  DistanceFieldPolicy,
  FieldBounds,
  FieldVec3,
  GeometricDistanceField,
  MeshDistanceField,
  MeshDistanceFieldSurface,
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
export { isFiniteAabb, withMeshAabb } from './mesh-aabb.js';
export {
  createMeshBuilder,
  createStagingMeshBuilder,
  type MeshBuilder,
  type MeshBuilderOptions,
  type MeshBuilderSection,
  type MeshBuilderSectionsOptions,
  type MeshBuilderSubmesh,
  type StagingMeshBuilder,
  type StagingMeshBuilderOptions,
  type StagingMeshBuildOptions,
} from './mesh-builder';
export * from './mesh-card-artifact';
export {
  buildMeshCardLayout,
  type MeshCardLayout,
  type MeshCardProjection,
  meshCardSidednessDigest,
} from './mesh-card-layout';
export { buildMeshCollision, validateMeshCollisionAttachment } from './mesh-collision';
export * from './mesh-data.js';
export * from './mesh-distance-field-product';
export * from './mesh-draw-description';
export * from './mesh-material-slots';
export type { ReadonlyMeshAttributeWindow } from './mesh-storage';
export {
  copyMeshAttribute,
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
export { packMeshTangentFrame32 } from './pack-tangent-frame32';
export { createPlaneGeometry } from './plane';
export * from './polyhedron';
export * from './procedural';
export { createProfileSweepGeometry, type ProfileSweepOptions } from './profile-sweep';
export { bakeSoftBody, softBodyAssetContribution } from './soft-body';
export { createSphereGeometry } from './sphere';
export { computeTangentVec4, writeNormalPlaneTangent } from './tangent';
export { decodeTangentFrame32, encodeTangentFrame32 } from './tangent-frame32';
export * from './teapot';
export { createTerrainGrids } from './terrain-grid.js';
export { createTorusGeometry } from './torus';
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
  type VertexLayoutProjectionMaskError,
  vertexLayoutHasColor,
  visitStaticMeshWordSpans,
  visitVertexUvAliases,
} from './vertex-attribute-layout';
export { type WithVertexColorsOptions, withVertexColor, withVertexColors } from './vertex-color';
export * from './visibility-distance-field';
