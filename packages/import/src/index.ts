export { projectImportPack } from './pack-value.js';

// @forgeax/engine-import — build-time asset import runner + ImporterRegistry.
//
// The build-time half of the engine's import/load split (the runtime half is
// AssetRegistry domain decoding). An Importer turns an external
// source (.gltf / .png / .ttf) plus its *.meta.json GUID declarations into
// in-memory ImportedAsset[] PODs; the import runner enforces the GUID
// import-stable iron law; publication stores the accepted Pack and artifacts in DDC.
//
// This Node entry includes filesystem/DDC producers. Browser exports select
// browser.ts, which exposes the shared data kernel and opt-in runtime Pack
// production without filesystem, DDC or source compilers.
//
// The import contract (Importer / ImportContext / ImportedAsset / ImportError /
// ImportErrorCode / ImportTransport) lives in @forgeax/engine-types (the
// math-free SSOT) and is re-exported here so build tooling has a single
// import surface.

export {
  type MeshBinEncodeError,
  packMeshBin,
} from '@forgeax/engine-geometry';
export {
  type ImportContext,
  ImportError,
  type Importer,
} from '@forgeax/engine-types';
export * from './build-production.js';
export {
  type CatalogImporterPolicy,
  catalogImporterPolicy,
  catalogImporterPolicyFor,
  DEFAULT_CATALOG_IMPORTER_KEYS,
} from './catalog-importer-policy.js';
export * from './cluster-lod/index.js';
export * from './distance-field-cooker.js';
export * from './ies/ies-importer.js';
export * from './ies/parse-lm63.js';
export { readFloat16LE, resampleTypeC } from './ies/resample-type-c.js';
export {
  createImportProduct,
  finalizeImportProducts,
  type ImportAssetProduct,
  type ImportProductContractError,
  type TerminalImportProduct,
} from './import-product.js';
export * from './import-runner.js';
export { ImporterRegistry } from './importer-registry.js';
export * from './lightmap-uv.js';
export { projectMaterialPackTransport } from './material-pack-transport.js';
export { cookMeshCollision } from './mesh-collision';
export * from './mesh-lod.js';
export { packBuildConcurrency } from './pack-build-concurrency.js';
export {
  importSourceKeys,
  projectImportProductForBuild,
  projectPackBuildCatalog,
  publishImportedCatalogRows,
} from './pack-projection.js';
export * from './runtime-pack.js';
export {
  type AssetOutputInput,
  type AssetOutputPayload,
  type AssetOutputProducer,
  AssetOutputProducerRegistry,
  type AssetOutputProduct,
  type PackBuildProduct,
  type ScriptablePackAssetSnapshot,
  type ScriptablePackAssetSnapshotSource,
  type ScriptablePackDomainError,
  type ScriptablePackSourceClosureEntry,
  type ScriptablePackStagedOutput,
} from './scriptable-pack.js';
export {
  buildScriptablePack,
  buildScriptablePackWorklist,
  createStandardAssetOutputProducerRegistry,
  pluginAssetOutputProducer,
  resolvePluginProgram,
  type ScriptablePackBuildOptions,
  type ScriptablePackBuildProduct,
  type ScriptablePackBuildProductCache,
  type ScriptablePackBuildResult,
  type ScriptablePackBuildWorkItem,
  type ScriptablePackBuildWorklistOptions,
  type ScriptablePackBuildWorklistProduct,
} from './scriptable-pack-build.js';
export type { PackBuildCacheSubject } from './scriptable-pack-build-core.js';
export { scriptablePackFingerprint } from './scriptable-pack-fingerprint';
export * from './scriptable-pack-host.js';
export {
  BUILTIN_SCRIPTABLE_PACK_SCENE_COMPONENTS,
  createAssetOutputProducerRegistry,
  createPreExternalizedSceneAssetOutputProducer,
  createSceneAssetOutputProducer,
  materialAssetOutputProducer,
  meshAssetOutputProducer,
  textureAssetOutputProducer,
} from './scriptable-pack-output-producers.js';
export {
  createPackBuildProductCache,
  createScriptablePackProductCache,
} from './scriptable-pack-product-cache.js';
export {
  createScriptablePackStagedAssetSnapshotSource,
  type ScriptablePackSnapshotError,
  type ScriptablePackStagedOwner,
  type ScriptablePackStagedSnapshotOptions,
} from './scriptable-pack-staged-snapshot.js';
export * from './source-package.js';
export {
  createSourcePackageBuildDdc,
  type SourcePackageBuildDdc,
} from './source-package-build-product.js';
export * from './source-package-errors.js';
export * from './source-package-publication.js';

import { definePlugin, type Plugin } from '@forgeax/engine-plugin/core';

/** Descriptor plugin for the host-side asset import runner and DDC publication pipeline. */
export function assetImportPlugin(): Plugin {
  return definePlugin(
    {
      id: 'forgeax.import',
      displayName: 'Asset Import Runner',
      realm: 'host',
      capabilities: ['native-fs'],
      origin: 'engine',
      summary:
        'Build-time asset import pipeline, ImporterRegistry, and source-package publication.',
    },
    {
      name: 'asset-import',
      apply() {
        // Host build-time tool; zero browser startup work.
      },
    },
  );
}
