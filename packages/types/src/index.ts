// Public @forgeax/engine-types barrel. Contract definitions live in focused
// owners; this file only wires the stable package surface.

/// <reference types="@webgpu/types" />

export type { AudioStreamManifest } from './asset.js';
export type { AssetHandle, AssetReferenceOwner } from './asset-handle.js';
export * from './asset-publication.js';
export { builtinAssetKinds, isBuiltinAssetKind } from './asset-runtime.js';
export { decodeBase64, encodeBase64 } from './base64.js';
export { canonicalJson } from './canonical-json.js';
export * from './core-contracts.js';
export {
  DomainError,
  type ErrorFields,
  type ErrorGuidance,
  errorGuidanceTables,
  hasErrorGuidance,
} from './domain-error.js';
export { freezeJson, isDeepFrozenJson } from './frozen-json.js';
export * from './load-progress.js';
export * from './load-timeline.js';
export * from './material-program-abi.js';
export type { NavigationBakeSettings, NavigationMeshAsset } from './navigation.js';
export { pipelineDescriptorJson, snapshotPipelineDescriptor } from './pipeline-descriptor.js';
export * from './plugin-asset.js';
export * from './runtime-contracts.js';
export { sha256, sha256Async, sha256Bytes } from './sha256.js';
export * from './shader-source.js';
export type {
  TaskContext,
  TaskExecutor,
  TaskHandle,
  TaskInitContext,
  TaskKindRegistration,
  TaskModule,
  TaskPriority,
  TaskRegistry,
  TaskResult,
  TaskSubmitOptions,
} from './task-executor.js';
export { taskAbortError } from './task-executor.js';
export type * from './terrain.js';
export {
  type TextureFormatBlock,
  textureFormatBlock,
  textureFormatNames,
} from './texture/block.js';
export type {
  GeneratedTextureDescriptor,
  GeneratedTextureSource,
  GpuTextureAsset,
  GpuTextureMipFilter,
  SampledTextureAsset,
  TextureGenerationPass,
  TextureGenerationRasterPass,
  TextureGenerationRead,
  TextureGenerationVolumePass,
  TextureGeneratorAsset,
  TextureGeneratorPrograms,
} from './texture/generator.js';
export {
  isGpuTextureAsset,
  TEXTURE_GENERATOR_VOLUME_ENTRY,
  textureGenerationMipShape,
  textureGeneratorParameterLayout,
  validateTextureGenerator,
} from './texture/generator.js';
export type * from './ui-paint.js';
export { WGSL_NUMERIC_LAYOUT } from './wgsl-numeric-layout.js';
export type {
  WorldAsset,
  WorldAssetCell,
  WorldAssetLayer,
  WorldAssetWeight,
} from './world-contracts.js';
