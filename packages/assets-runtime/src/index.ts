export type { MeshGeometry } from './internal/asset-source.js';
export type { TextureRegion } from './runtime-texture';
// Runtime assets: one owner for identity, content, revisions and lifetime.

// ─── Mesh binary container decode ───────────────────────────────────────────
export {
  MeshBinAssetError,
  type UnpackedMeshBin,
  unpackMeshBin,
} from '@forgeax/engine-geometry';
export type {
  AnimationGraph,
  AudioClipAsset,
  MaterialAsset,
  PackageFetcher,
  ParticleEffectAsset,
  SamplerAsset,
  TextureAsset,
} from '@forgeax/engine-types';
export { defineAssetKind } from './asset-kind.js';
export type { TerrainHeightRange, TerrainOutputsBuilder } from './asset-registry';
// ─── AssetRegistry + Asset / MeshAsset type aliases ─────────────────────────
export type {
  AssetBatchLoadOptions,
  AssetRegistryOptions,
  AssetReloadOptions,
  CatalogReconcileError,
  CatalogReconcileResult,
  RuntimeAssetError,
  RuntimeEvidenceSource,
} from './asset-registry.js';
export { AssetRegistry } from './asset-registry.js';
export { captureAssetPublication } from './capture-publication.js';
export * from './catalog-source.js';
// ─── Runtime image byte decoder (tweak-20260714 M1) ──────────────────────────
export { decodeImageBytes } from './decode-image-bytes.js';
// ─── Asset cluster error model (closed union + classes) ─────────────────────
export type {
  AssetRuntimeError,
  AssetRuntimeErrorCode,
  SceneCollectAssetGuidUnresolvedDetail,
  SceneCollectEntityRefOutOfClosureDetail,
} from './errors/asset.js';
export {
  MeshSsboCeilingReachedError,
  SceneCollectAssetGuidUnresolvedError,
  SceneCollectEntityRefOutOfClosureError,
} from './errors/asset.js';
export type { AssetLimits, MeshCpuRetentionReason } from './internal/asset-records.js';
export {
  DEFAULT_ASSET_BUDGET_BYTES,
  validateAssetBudgetBytes,
} from './internal/asset-records.js';
export { ASSETS_RUNTIME_KERNEL_PLUGIN_ID, assetsRuntimeKernelPlugin } from './kernel-plugin.js';
export {
  gpuTextureContribution,
  iesProfileContribution,
  subsurfaceProfileContribution,
  textureGeneratorContribution,
} from './loaders/contributions.js';
export {
  inspectMaterialRuntime,
  type MaterialRuntimeFailureInfo,
  type MaterialRuntimeInfo,
  type MaterialRuntimeInput,
  type MaterialRuntimeInspection,
  type MaterialRuntimeLastKnownGoodInfo,
  type MaterialRuntimeLastKnownGoodInput,
  type MaterialRuntimePendingInfo,
  type MaterialRuntimePendingInput,
  type MaterialRuntimeStandardInfo,
} from './material/inspection.js';
export {
  createMaterialLoader,
  type MaterialLoadError,
  type MaterialLoadErrorCode,
  type MaterialLoadErrorDetail,
  type MaterialLoaderOptions,
  type MaterialLoadRequest,
  type MaterialPublication,
  type MaterialReady,
} from './material/loader.js';
export {
  assertMaterialStaticSelection,
  findMaterialPassProgram,
  installMaterialReadyShaders,
  type MaterialRenderPassProjection,
  type MaterialRenderProjection,
  materialParametersToParamSchema,
  materialPassOwnsProgram,
  projectMaterialRecord,
  runtimeMaterialShaderId,
  sameMaterialContext,
  selectMaterialPassProgram,
} from './material/runtime-shader.js';
export { assetDecoderPlugin, assetsPlugin } from './plugin.js';
export { CatalogReplica, type CatalogReplicaSnapshot } from './registry/catalog-state.js';
// ─── Scene instantiate collaboration contract types (D-1 injected hook) ─────
export {
  buildSceneChildContext,
  type PostSpawnHook,
  type SceneInstantiateError,
  type SkinJointResolver,
  scenePublicationFenceFromRegistry,
} from './registry/instantiate.js';
export {
  compareScenePublicationFences,
  createScenePublicationFence,
  SCENE_PUBLICATION_FENCE_SCHEMA,
  SCENE_PUBLICATION_RECOVERY_ACTIONS,
  type ScenePublicationFence,
  type ScenePublicationFenceError,
  type ScenePublicationFencePhase,
  scenePublicationFenceFromCatalog,
} from './registry/scene-publication-fence.js';
export { retainAssetPublications } from './retain-publication.js';
export type { MeshRange } from './runtime-mesh';
// Public scene-pack boundary: editor/play hosts reuse the engine's canonical
// structural SceneAsset reconstruction; component references bind at instantiate.
export { parseScenePayload } from './scene-payload.js';
export { validateAssetPublication } from './validate-publication.js';
export * from './video-frame-host';
export * from './video-frame-worker';
export {
  closeFrameSource,
  type DomVideoSourceOptions,
  type DomVideoSourceProvider,
  installDomVideoSourceProvider,
  isBrowserResolvableVideoUrl,
  isVideoFrameNotice,
  isVideoFrameRequest,
  probeVideoHighPerfUpload,
  VIDEO_SOURCE_PROVIDER_KEY,
  type VideoDomUnavailableError,
  type VideoFrameBridgeError,
  type VideoFrameBridgeErrorCode,
  type VideoFrameNotice,
  type VideoFramePort,
  type VideoFrameRequest,
  VideoPlayer,
  type VideoSourceProvider,
  videoContribution,
  videoFrameBridgeError,
  videoSourceExtent,
} from './video-source-provider';
