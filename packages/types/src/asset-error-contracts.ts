// Asset and font error contracts.

import { DomainError } from './domain-error.js';
import type { VertexAttributeMap, VertexAttributePackDetail } from './media-contracts.js';

export type AssetErrorCode = keyof typeof assetErrorHints;

export class AssetError extends DomainError<AssetErrorCode, Readonly<AssetErrorDetail>> {
  constructor(args: {
    code: AssetErrorCode;
    expected: string;
    hint?: string;
    detail?: Readonly<AssetErrorDetail>;
  }) {
    const hint = args.hint ?? ASSET_ERROR_HINTS[args.code];
    super('AssetError', args.code, args.expected, hint, args.detail);
  }
}

const assetErrorHints = {
  'asset-not-ready': 'wait for the requested asset preparation and retry on the next frame',
  'asset-cpu-data-unavailable':
    'load the same Mesh GUID with ordinary assets.load before accessing CPU geometry',
  'asset-reference-invalid':
    'use a live reference created by this asset owner (assets.create or assets.load on the World asset registry; a World.allocSharedRef handle is not an asset reference); explicitly copy content between scopes',
  'asset-owner-closed':
    'create or restore a new asset owner; references from the retired scope are invalid',
  'asset-write-conflict':
    'prepare the operation against the current content and dependency versions, then retry',
  'asset-budget-exceeded':
    'release unused assets or snapshots, or let consumers accept pending changes before retrying',
  'asset-fetch-failed':
    'check url path; verify dev server is running; in tests use data: URL fixture (data:image/png;base64,...)',
  'catalog-source-unconfigured':
    'call AssetRegistry.setCatalogSource(source) before enumerateCatalog(), then retry the operation',
  'asset-parse-failed':
    'check file bytes are not corrupted; for procedural geometry: verify all dimensions > 0 and segments >= 1',
  'asset-format-unsupported':
    'v1 supports png/jpg only; convert .bmp/.webp etc. via image tooling; gltf/glb supported via @forgeax/engine-gltf importer (forgeax asset import <gltf-or-glb> --root <project>)',
  'asset-not-found':
    'handle id not in registry; verify register() was called before get(); inspect() returns all live handles',
  'asset-invalid-value':
    'a register-time value failed validation; read err.hint for the case-specific fix (e.g. clamp a MaterialAsset param to [0,1], or give a strip-topology MeshAsset an index buffer) and err.detail for the offending field/value',
  'cubemap-handle-missing':
    'the equirect-to-cubemap projection (internal to the render-system record arm) has no live cubemap for this Skylight; ensure Skylight.equirect references a loaded EquirectAsset handle and caps.rgba16floatRenderable is true',
  'invalid-source-format':
    'decode .hdr via @forgeax/engine-image first; supported formats are rgba16float and rgba32float',
  'load-failed':
    'source asset could not be loaded; check GUID validity and file accessibility in the pack-index catalog',
  'device-unsupported':
    'GPU device lacks required capability; check device.caps for rgba16float renderable feature',
  'ibl-precompute-not-dispatched':
    'check IblPipelineCache.runIblPrecompute is called inside the internal GpuResourceStore equirect-to-cubemap projection; counters must not increment before queue.submit (plan D-7 / N-3 AC-20 invariant)',
  'mesh-vertex-stride-mismatch':
    'use meshFromInterleaved (packages/runtime/src/geometry/box.ts) or expand vertices buffer to canonical 12F layout (position vec3 + normal vec3 + uv vec2 + tangent vec4)',
  'material-shader-ref-broken':
    'the materialShader identifier (path or GUID) resolves to no registered shader; check ShaderRegistry for path identifiers or AssetRegistry for GUID sub-assets',
  'material-circular-inheritance':
    'circular parent chain detected; inspect parent handles — use err.detail.cycle to see the full path (e.g. "A -> B -> A")',
  'loader-not-registered':
    'no loader registered for this asset kind; register it via engine.assets.loaders.register(loader) (the loader carries its own kind); err.detail.registeredKinds lists the kinds currently wired',
  'asset-not-imported':
    'GUID is in the catalog but its DDC artefact is missing and no ImportTransport is wired (shipped form never falls back to a runtime import); add the asset to the build-time pre-import step instead of importing at runtime',
  'texture-source-not-imported':
    'texture source not imported yet; wire createDevImportTransport() in the studio form for dev lazy-import, or pre-import via the build-time pipeline',
  'source-not-imported':
    'this mesh/material/scene sub-asset row still points at the raw source container (.glb/.gltf/.fbx); wire createDevImportTransport() for dev lazy-import (POST /__import), or pre-import via the build-time pipeline. The runtime does not parse raw containers at load time.',
  'mesh-renderer-material-override-invalid':
    'a MeshRenderer.materials slot is stale or does not resolve to a MaterialAsset; the renderer inherited the MeshAsset default for that slot',
  'mesh-renderer-material-override-overflow':
    'MeshRenderer.materials contains entries beyond MeshAsset.materialSlots; extra overrides are ignored',
  'mesh-asset-submeshes-empty':
    'MeshAsset.submeshes must have at least one entry; every mesh must declare at least one submesh; check MeshAsset registration payload for empty submeshes array',
  'mesh-asset-material-slot-index-out-of-range':
    'MeshAsset submesh materialSlot must index MeshAsset.materialSlots; re-cook the mesh and inspect the offending submesh/slot topology',
  'mesh-submesh-index-range-out-of-bounds':
    'submesh indexOffset + indexCount exceeds the parent mesh index buffer length; check submesh index range bounds against MeshAsset.indices and MeshAsset.vertices; err.detail carries submeshIndex, indexOffset, indexCount, indexBufferLength, and meshAssetGuid',
  'tileset-region-index-out-of-range':
    'a TilesetAsset.regions[] rectangle escapes the atlas extent OR a TilesetAsset.tiles[].regionIndex points past TilesetAsset.regions.length; check regions[i] (x + width <= atlasWidth, y + height <= atlasHeight) and tiles[i].regionIndex in [0, regions.length); err.detail carries tilesetGuid, tileId, regionIndex, regionCount',
  'tileset-tile-entry-malformed':
    'a TilesetTileEntry optional field is out of range (widthCells / heightCells in (0, 64], pivotX / pivotY in [0, 1], collider rect/polygon in normalized [0,1]^2 with rect.length === 4 and polygon.points.length >= 3) OR a top-level field is out of range (atlases.length >= 1, region.atlasIndex in [0, atlases.length)); engine fail-fast at register-time. read err.detail.field (closed enum) + err.detail.scope (tile-entry | tileset-asset) + err.detail.tileEntryIndex to locate the offending entry; switch (err.detail.field) covers the 7 variants exhaustively without default',
  'asset-invalidated':
    'The asset was invalidated during load; call load(guid, kind) again to retry with a fresh fetch',
  'mesh-bin-contract-violation':
    're-cook the asset via importer; the .bin sidecar v4 contract is violated — inspect err.detail.reason and its expected/actual projection, stride, cardinality, and byte-length facts',
  'mipgen-unsupported-compressed-format':
    'compressed-texture mips must be baked offline (the GPU cannot generate mips for a non-render-target block format); re-cook with an offline mip chain, or set the sidecar .meta.json compressionMode:"none" (or mipmap:false) to keep runtime mip generation on an uncompressed texture',
};
export const ASSET_ERROR_HINTS: Readonly<Record<AssetErrorCode, string>> = assetErrorHints;

// Font errors cover source bake/load; Text errors cover native runtime layout.

/** Closed `FontErrorCode` union — build-time bake + load-time resolution errors. */
export type FontErrorCode =
  | 'unsupported-font-format'
  | 'font-atlas-missing'
  | 'font-atlas-corrupted'
  | 'bake-failed';

/** Closed `TextErrorCode` union — runtime glyph layout and text rendering errors. */
export type TextErrorCode =
  | 'font-concurrency-exceeded'
  | 'font-atlas-missing'
  | 'glyph-layout-failed';

export class FontError extends DomainError<FontErrorCode, Readonly<Record<string, unknown>>> {
  constructor(args: {
    code: FontErrorCode;
    expected: string;
    hint: string;
    detail?: Readonly<Record<string, unknown>>;
  }) {
    super('FontError', args.code, args.expected, args.hint, args.detail);
  }
}

export class TextError extends DomainError<TextErrorCode, Readonly<Record<string, unknown>>> {
  constructor(args: {
    code: TextErrorCode;
    expected: string;
    hint: string;
    detail?: Readonly<Record<string, unknown>>;
  }) {
    super('TextError', args.code, args.expected, args.hint, args.detail);
  }
}

export interface AssetMaterialShaderRefBrokenDetail {
  readonly code: 'material-shader-ref-broken';
  readonly materialAssetGuid: string;
  readonly missingShaderId: string;
  readonly materialShaderPath?: string;
}

/** Detail for `tileset-region-index-out-of-range`. */
export interface AssetTilesetRegionIndexOutOfRangeDetail {
  readonly code: 'tileset-region-index-out-of-range';
  readonly tilesetGuid: string;
  readonly tileId: number;
  readonly regionIndex: number;
  readonly regionCount: number;
}

/** Detail for `tileset-tile-entry-malformed`. */
export interface AssetTilesetTileEntryMalformedDetail {
  readonly code: 'tileset-tile-entry-malformed';
  readonly field:
    | 'widthCells'
    | 'heightCells'
    | 'pivotX'
    | 'pivotY'
    | 'collider'
    | 'atlases'
    | 'atlasIndex';
  readonly scope?: 'tileset-asset' | 'tile-entry';
  readonly tileEntryIndex?: number;
  readonly tilesetGuid: string;
  readonly expected?: string;
  readonly hint?: string;
}

/** Detail for `mesh-bin-contract-violation`. */
export type AssetMeshBinContractViolationReason =
  | 'header-truncated'
  | 'version-unsupported'
  | 'header-invalid'
  | 'projection-mismatch'
  | 'payload-length-mismatch'
  | 'metadata-invalid'
  | 'attribute-invalid'
  | 'payload-non-finite';

export interface AssetMeshBinContractFacts {
  readonly field?:
    | 'byteLength'
    | 'version'
    | 'projectionVersion'
    | 'mask'
    | 'stride'
    | 'digest'
    | 'vertexBytes'
    | 'indexBytes'
    | 'jsonBytes'
    | 'metadata'
    | 'attribute';
  readonly attribute?: keyof VertexAttributeMap;
  readonly elementIndex?: number;
  readonly expectedLength?: number;
  readonly actualLength?: number;
  readonly actualValue?: 'nan' | 'positive-infinity' | 'negative-infinity';
  readonly version?: number;
  readonly projectionVersion?: number;
  readonly mask?: number;
  readonly digest?: string;
  readonly stride?: number;
  readonly vertexCount?: number;
  readonly vertexBytes?: number;
  readonly indexCount?: number;
  readonly indexWidth?: number;
  readonly indexBytes?: number;
  readonly jsonBytes?: number;
  readonly byteLength?: number;
}

export interface AssetMeshBinContractViolationDetail {
  readonly code: 'mesh-bin-contract-violation';
  readonly sourceKey: string;
  readonly reason: AssetMeshBinContractViolationReason;
  readonly expected: Readonly<AssetMeshBinContractFacts>;
  readonly actual: Readonly<AssetMeshBinContractFacts>;
}

/** Discriminated detail union for AssetError, narrowed per AssetErrorCode. */
export type AssetErrorDetail =
  | { readonly handle: number; readonly revision: number; readonly fields?: readonly string[] }
  | {
      readonly guid: string;
      readonly dependencyGuid: string;
      readonly expectedKind: string;
      readonly actualKind: string;
    }
  | import('./asset.js').AssetCodecFailureDetail
  | AssetMaterialShaderRefBrokenDetail
  | AssetTilesetRegionIndexOutOfRangeDetail
  | AssetTilesetTileEntryMalformedDetail
  | AssetMeshBinContractViolationDetail
  | VertexAttributePackDetail
  | { readonly field: string; readonly got: unknown }
  | { readonly field: string; readonly value: unknown; readonly reason: string }
  | { readonly expectedCount: number; readonly actualCount: number; readonly meshAssetGuid: string }
  | { readonly meshAssetGuid: string; readonly slotIndex: number; readonly handle: number }
  | {
      readonly meshAssetGuid: string;
      readonly slotIndex: number;
      readonly slotName: string;
      readonly defaultMaterialGuid: string;
      readonly actualKind: string;
    }
  | {
      readonly meshAssetGuid: string;
      readonly submeshIndex: number;
      readonly materialSlot: number;
      readonly materialSlotCount: number;
    }
  | { readonly meshAssetGuid: string }
  | {
      readonly submeshIndex: number;
      readonly indexOffset: number;
      readonly indexCount: number;
      readonly indexBufferLength: number;
      readonly meshAssetGuid: string;
    }
  | { readonly sourcePath: string }
  | { readonly kind: string; readonly registeredKinds?: readonly string[] }
  | { readonly key: string; readonly legalPattern: string }
  | { readonly passCount: number }
  | {
      readonly passIndex: number;
      readonly shaderKey: string;
      readonly cause: string;
    }
  | { readonly paramName: string; readonly expectedType: string; readonly got: unknown }
  | { readonly paramName: string; readonly got: unknown }
  | { readonly missingParams: readonly string[] }
  | { readonly cycle: string }
  | {
      readonly localId: number;
      readonly component: string;
      readonly field: string;
      readonly index: number;
      readonly refsLength: number;
    }
  | {
      readonly entityKey: string;
      readonly component: string;
      readonly field: string;
      readonly index: number;
      readonly refsLength: number;
    }
  | { readonly vertexCount: number; readonly floatsPerVertex: number }
  | {
      readonly referencedByGuid: string;
      readonly referencedByKind: string;
      readonly subAssetGuid: string;
      readonly sceneEntityKey?: string;
      readonly sourceField?: {
        readonly componentName?: string;
        readonly fieldName: string;
        readonly arrayIndex?: number;
      };
    };
