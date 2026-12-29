/**
 * @forgeax/engine-fbx — barrel entry point.
 *
 * FBX importer via ufbx compiled to WebAssembly. This barrel re-exports the
 * WASM runtime (./wasm), the parse-*.ts bridge layer and `fbxImporter`
 * (single-entry indexability, charter F1).
 *
 * Usage:
 *   import { fbxImporter } from '@forgeax/engine-fbx';   // build-time importer
 *   // or the low-level parse API:
 *   import { initFbxWasm, parseFbx } from '@forgeax/engine-fbx';
 *   await initFbxWasm();                 // load .wasm once
 *   const json = parseFbx(fbxBytes);     // Uint8Array -> JSON string
 *   const pod = JSON.parse(json);        // engine FBX POD schema
 */

/* ── Bridge-layer barrel (parse-*.ts + importer + errors) ──────────── */

export {
  FBX_ERROR_HINTS,
  type FbxError,
  type FbxErrorCode,
  type FbxErrorDetail,
  fbxErr,
} from './errors.js';
export {
  deriveFbxSourceKeys,
  fbxImporter,
  sourceKeyForFbxOutput,
} from './fbx-importer.js';
export * from './lod/parse-lod-group.js';
export {
  type FbxRawAnimDoc,
  type FbxRawClip,
  parseAnimationClips,
} from './parse-animation-clip.js';
export {
  extractFbxMaterialFacts,
  FBX_MATERIAL_FACTS_ARTIFACT,
  FBX_NEUTRAL_BASE_COLOR,
  FBX_NEUTRAL_METALLIC,
  FBX_NEUTRAL_ROUGHNESS,
  type FbxMaterialDiagnostic,
  type FbxMaterialFacts,
  type FbxMaterialLossCode,
  type FbxMaterialReplacement,
  type FbxMaterialReplacementResolver,
  type FbxMaterialReplacements,
  type FbxMaterialSourceProperties,
  type FbxMaterialTextureRef,
  type FbxParsedMaterial,
  type FbxRawMaterial,
  type FbxRawMaterialTextureRef,
  isFbxParsedMaterial,
  type ParseFbxMaterialOptions,
  parseMaterial,
} from './parse-material.js';
export { type FbxRawDocument, type FbxRawMesh, parseMesh } from './parse-mesh.js';
export {
  type FbxRawNode,
  type FbxRawNodes,
  parseScene,
} from './parse-scene.js';
export { type FbxRawSkeletonDoc, parseSkeleton } from './parse-skeleton.js';
export { type FbxRawSkinDoc, parseSkin } from './parse-skin.js';
export { type FbxRawTexture, type FbxRawTextures, parseTextures } from './parse-texture.js';
export { toAssetPack } from './to-asset-pack.js';
export { initFbxWasm, isFbxWasmReady, parseFbx, parseFbxToObject } from './wasm.js';

import { definePlugin, type Plugin } from '@forgeax/engine-plugin/core';

/** Descriptor plugin for the ufbx WASM FBX decoder and importer. */
export function fbxDecoderPlugin(): Plugin {
  return definePlugin(
    {
      id: 'forgeax.fbx.decoder',
      displayName: 'FBX Decoder',
      realm: 'host',
      capabilities: ['native-fs'],
      origin: 'engine',
      summary: 'ufbx WebAssembly FBX parser and importer bridge.',
    },
    {
      name: 'fbx-decoder',
      apply() {
        // WASM initializes lazily via initFbxWasm().
      },
    },
  );
}
