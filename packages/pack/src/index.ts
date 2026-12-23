// @forgeax/engine-pack
// Disk schema, GUID tools, and browser-safe asset contracts.
// Node-only catalog/build APIs live under @forgeax/engine-pack/build.

export * from './animation-clip-samples.js';
export type { ArtifactPathContext } from './artifact-path.js';
export { validateArtifactPath } from './artifact-path.js';
export * from './asset-extension-registry.js';
export {
  type CompactCatalogWire,
  decodeCatalogWire,
  encodeCatalogWire,
  type RuntimeCatalogWire,
} from './catalog-wire.js';
export { serializeMetaJson } from './cli-output.js';
export * from './cluster-lod-contract.js';
export * from './cluster-lod-material-table.js';
export * from './cluster-lod-streaming-compression.js';
export * from './cluster-lod-streaming-pack.js';
export {
  type CookedMaterialRecord,
  checkMaterialProgramSetDigest,
  collectMaterialCookRefs,
  createMaterialArtifactDigest,
  createMaterialCookIdentity,
  createMaterialProgramSetDigest,
  isStandardMaterialRecord,
  isStandardRootModule,
  type MaterialCookArtifact,
  type MaterialCookIdentity,
  type MaterialCookIdentityExpectation,
  type MaterialCookIdentityInput,
  type MaterialCookProgram,
  type MaterialCookProgramContext,
  type MaterialCookRasterContext,
  type MaterialCookRayContext,
  type MaterialCookReceipt,
  type MaterialCookRecordError,
  type MaterialCookRefs,
  type MaterialCookWasmProvenance,
  materialLayerPlanIdentity,
  materialProgramContextKey,
  serializeCookedMaterialRecord,
  serializeMaterialCookReceipt,
  validateCookedMaterialRecord,
  validateMaterialCookProgramContext,
  validateMaterialCookReceipt,
} from './evidence/material-cook.js';
export {
  AssetGuid,
  isValidPackSourceKey,
  PACK_SOURCE_KEY_RE,
  PackageId,
} from './guid.js';
export { decodeMaterialProgramWire, encodeMaterialProgramWire } from './material-program-wire.js';
export {
  decodeMeshBinHeader,
  decodeMeshBinMorphs,
  MESH_BIN_DIGEST_BYTES,
  MESH_BIN_HEADER_BYTES,
  MESH_BIN_MORPH_CHANNELS,
  MESH_BIN_PROJECTION_VERSION,
  MESH_BIN_VERSION,
  type MeshBinContractError,
  type MeshBinHeader,
  type MeshBinHeaderResult,
  writeMeshBinHeader,
} from './mesh-bin-contract.js';
export * from './pack-authoring.js';
export * from './pack-generation-registry.js';
export { validateProducerContract, validateProducerOutputs } from './producer-contract.js';
export { parsePackV2, validateMeta, validatePackV2 } from './schema-compiled.js';
export {
  type AssetReader,
  isScriptablePackAssetKind,
  projectScriptablePackSceneComponents,
  SCRIPTABLE_PACK_ASSET_KINDS,
  type ScriptablePackAssetKind,
  type ScriptablePackReadError,
  type ScriptablePackSceneComponent,
  type ScriptablePackSceneComponentInput,
  type ScriptablePackSourceClosureEntry,
} from './scriptable-pack.js';
export { diffTopology } from './topology.js';
