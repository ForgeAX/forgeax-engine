// Direct-to-RenderKernel asset cache & GPU resource lifecycle coordinator for Three.js.
// Delegates vertex/morph, texture/IBL, and material packing to focused single-authority modules.

import {
  type BufferId,
  computeEnvPmremMipCount,
  type KernelAssetApi,
  type KernelPrimitiveTopology,
  type KernelStandardMaterialCustomBinding,
  type KernelStandardMeshInput,
  type KernelStandardSceneRenderer,
  prefilterEnvironmentCubemapRgba16f,
  type SamplerId,
  TEXTURE_FORMAT_RGBA8_UNORM,
  TEXTURE_FORMAT_RGBA8_UNORM_SRGB,
  TEXTURE_FORMAT_RGBA16_FLOAT,
  type TextureFormatCode,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import {
  type BufferGeometry,
  type Camera,
  CubeTexture,
  DepthTexture,
  DoubleSide,
  type Material,
  type Mesh,
  SRGBColorSpace,
  type Texture,
} from 'three/src/Three.Core.js';

import { filteredEnvironmentSource } from '../environment-source';
import {
  type NonTslExtensionCacheHost,
  resolveCustomShadowShaderKey,
  resolveNonTslMaterialExtensions,
  warmNonTslMaterialShaders,
} from './direct-asset-cache-extensions';
import {
  applyExtractedMaterialPropsToEntry,
  buildKernelMaterialInput,
  buildMatEnvEntryFields,
  buildNewEntryCompanionOptions,
  CustomShaderRefTracker,
  collectMaterialCustomShaderKeys,
  type DirectGcCleanupRecord,
  DirectLightsNodeOverrideTracker,
  type DirectMatEnvSetupLike,
  type DirectMeshRefToken,
  DirectViewportSnapshotTracker,
  evictGeometryGpuBuffers,
  evictWeakRefOwnerEntries,
  invokeAttrUploadCallback,
  invokePackedMeshUploadCallbacks,
  recordDirectTextureUploadFailure,
  registerTslGBufferShaderIfNeeded,
  validateDirectSampledTextureContract,
} from './direct-asset-cache-gc';
import {
  auditDirectGeometryCold,
  auditDirectMaterialCold,
  type DirectCompatibilityLedger,
  describeThreeOwner,
} from './direct-compat-ledger';
import {
  computeWaveEMaterialSignature,
  hasWaveESecondaryUvChannel,
} from './direct-extended-materials';
import {
  applyMorphTargetsToStaging,
  attrVersion,
  buildGeometrySubmeshes,
  buildPointsBillboardIndices,
  buildUploadMeshSubmeshes,
  computeCustomAttrsVersions,
  type DirectMeshEntry,
  type DirectMorphMeshState,
  extractGeometryIndices,
  hasAnyMorphTargets,
  morphBaseVertices,
  morphWeightsMatch,
  packCustomAttrsToFloat32,
  packGeometryVertices,
  packPointsBillboardVertices,
  resolveInPlaceVertexUpdatePayload,
  splitMeshInputFields,
  type ThreeAttribute,
} from './direct-geometry-packing';
import { canBlendReduceOpaqueAlpha } from './direct-material-blend';
import {
  collectUnboundMaterialTextures,
  computeMaterialClassBits,
  computeMaterialUvChannelFast,
  type DirectMaterialEntry,
  type ExtractedMaterialProps,
  existingMaterialScalarsMatch,
  existingMaterialStructureMatches,
  extractMaterialProps,
  type MaterialTexture,
  type MaterialTextures,
  materialTextureSourcesMatch,
  packAlphaMapUvParams,
  primaryMaterialTexture,
  snapshotMaterialUvTransformInputs,
  syncMaterialDerivedSteadyFields,
  type ThreeMaterialLike,
} from './direct-material-packing';
import {
  allAuxiliaryTextureUvsAreDefault,
  buildBoundMaterialTextures,
  isDefaultTextureUvTransform,
  matchesBoundTextureReference,
} from './direct-material-texture-bindings';
import {
  classifyStaticTslPlan,
  collectTslContractChanges,
  needsTslReuseCheck,
  pollMaterialUniformChanges,
  tslMaterialRootsMatch,
} from './direct-material-tsl-cache';
import {
  needsExtraTangentBinding,
  pipelineStateShaderSuffix,
  resolveMultiUvSecondaryAttrName,
} from './direct-multi-uv-maps';
import {
  createTrackedUniformNode,
  type DirectCustomAttrBinding,
  type DirectNodeSurfacePlan,
  extractFallbackNodeColorTexture,
  FLAT_DYN_AUX_READERS,
  FLAT_DYN_CAMERA_MATRIX,
  FLAT_DYN_FRAME_TIME,
  FLAT_DYN_OBJECT_REF,
  FLAT_DYN_UPDATE_NODES,
  hasAuthoredSurfaceNodes,
  packDirectNodeSurfaceAuxParams,
  packDirectNodeSurfaceExtraParams,
  pollTrackedUniformNode,
  prepareDirectNodeSurface,
  readDirectNodeSurfaceTextures,
  snapshotSurfaceRoots,
  surfaceRootsMatchSnapshot,
  type TrackedUniformNode,
} from './direct-node-surface';
import {
  captureStaticMaterialAuditSnapshot,
  checkStaticMaterialAuditSnapshot,
  getStaticAuditMode,
  getStaticAuditSampleBudget,
  getStaticMaterialMeta,
  hasAnyStaticMaterials,
  isMaterialContractAuditStrict,
  reportMaterialContractAuditViolation,
  reportStaticAuditViolation,
  type StaticMaterialMeta,
} from './direct-static-contract';
import {
  bakeEquirectCubemapPayload,
  buildDirectTextureUploadInput,
  buildSamplerSpecForTexture,
  type DirectEnvCubemapEntry,
  type DirectTextureEntry,
  type ResolvedDirectEnvCubemap,
  releaseOneShotUploadedTextureCpu,
} from './direct-texture-packing';
import {
  computeGeometryAttrSignature,
  type ThreeStorageAttributeLike,
} from './direct-tsl-wgsl-host';

export type { DirectMeshEntry } from './direct-geometry-packing';
export type { DirectMaterialEntry } from './direct-material-packing';
export type { DirectTextureEntry } from './direct-texture-packing';

interface DirectStorageBufferEntry {
  bufferId: BufferId;
  byteLength: number;
  version: number;
  lastCheckedEpoch: number;
}

interface DirectCustomAttrBufferEntry {
  bufferId: BufferId;
  byteLength: number;
  readonly slotNames: readonly string[];
  versions: number[];
  lastCheckedEpoch: number;
}

const STANDARD_GEOMETRY_ATTRS = new Set([
  'position',
  'normal',
  'uv',
  'uv1',
  'uv2',
  'uv3',
  'tangent',
  'color',
  'skinIndex',
  'skinWeight',
]);

const MAX_PACK_SCRATCH_FLOATS = 1024 * 1024;

function skinAttributesMatch(
  entry: DirectMeshEntry,
  attrs: Record<string, ThreeAttribute | undefined>,
): boolean {
  return (
    entry.skinIdxAttr === attrs.skinIndex &&
    entry.skinIdxVersion === attrVersion(attrs.skinIndex) &&
    entry.skinWgtAttr === attrs.skinWeight &&
    entry.skinWgtVersion === attrVersion(attrs.skinWeight)
  );
}

function isAlwaysDynamicTexture(tex: unknown): boolean {
  if (tex == null || typeof tex !== 'object') return false;
  const t = tex as {
    readonly isVideoTexture?: boolean;
    readonly isRenderTargetTexture?: boolean;
    readonly isFramebufferTexture?: boolean;
    readonly isDepthTexture?: boolean;
  };
  return (
    t.isVideoTexture === true ||
    t.isRenderTargetTexture === true ||
    t.isFramebufferTexture === true ||
    t.isDepthTexture === true
  );
}

function isVersionTrackedDynamicTexture(tex: unknown): tex is Texture {
  if (tex == null || typeof tex !== 'object') return false;
  const t = tex as {
    readonly isDataTexture?: boolean;
    readonly isDataArrayTexture?: boolean;
    readonly isData3DTexture?: boolean;
    readonly isCanvasTexture?: boolean;
  };
  return (
    t.isDataTexture === true ||
    t.isDataArrayTexture === true ||
    t.isData3DTexture === true ||
    t.isCanvasTexture === true
  );
}

function pushMonitoredTexture(
  list: { readonly tex: Texture; version: number; gpuGen: number }[] | undefined,
  tex: Texture,
  gpuGen: number,
): { readonly tex: Texture; version: number; gpuGen: number }[] {
  if (list === undefined) return [{ tex, version: tex.version, gpuGen }];
  for (let i = 0; i < list.length; i++) {
    if (list[i]?.tex === tex) return list;
  }
  list.push({ tex, version: tex.version, gpuGen });
  return list;
}

const GPU_BUF_STORAGE = 0x0080;
const GPU_BUF_COPY_DST = 0x0008;

export class ThreeDirectAssetCache {
  private readonly renderer: KernelStandardSceneRenderer;
  private readonly meshes = new WeakMap<BufferGeometry, DirectMeshEntry>();
  private readonly sharedTriangleMeshes = new WeakMap<object, DirectMeshEntry[]>();
  private readonly groupedMeshes = new WeakMap<BufferGeometry, DirectMeshEntry>();
  private readonly skinnedMeshes = new WeakMap<BufferGeometry, DirectMeshEntry>();
  private readonly skinnedGroupedMeshes = new WeakMap<BufferGeometry, DirectMeshEntry>();
  private readonly primitiveMeshes = new Map<string, WeakMap<BufferGeometry, DirectMeshEntry>>();
  private readonly uvChannelMeshes = new Map<string, WeakMap<BufferGeometry, DirectMeshEntry>>();
  private readonly batchedMeshes = new WeakMap<
    BufferGeometry,
    { entry: DirectMeshEntry; submeshSig: string }
  >();
  private readonly morphMeshes = new WeakMap<Mesh, DirectMorphMeshState>();
  private readonly morphKeysByGeometry = new WeakMap<BufferGeometry, Set<WeakRef<object>>>();
  private vertexPackScratch: Float32Array | undefined;
  private customAttrPackScratch: Float32Array | undefined;
  private readonly pointsBillboardMeshes = new WeakMap<
    object,
    { entry: DirectMeshEntry; vertices: Float32Array; pointCount: number }
  >();
  private readonly pointsOwnersByGeometry = new WeakMap<BufferGeometry, Set<WeakRef<object>>>();
  private readonly customShaderRefs = new CustomShaderRefTracker();
  private readonly envCubemaps = new WeakMap<Texture, DirectEnvCubemapEntry>();
  private spriteQuadEntry: DirectMeshEntry | undefined;
  private unwrittenRenderTargetEntry: DirectTextureEntry | undefined;
  private readonly textures = new WeakMap<Texture, DirectTextureEntry>();
  private readonly materials = new WeakMap<Material, DirectMaterialEntry>();
  private readonly skinnedMaterials = new WeakMap<Material, DirectMaterialEntry>();
  private readonly mirroredMaterials = new WeakMap<Material, DirectMaterialEntry>();
  private readonly mirroredSkinnedMaterials = new WeakMap<Material, DirectMaterialEntry>();
  private readonly cullOverrideMaterials: (WeakMap<Material, DirectMaterialEntry> | undefined)[] =
    [];
  private readonly primitiveMaterials = new Map<
    KernelPrimitiveTopology,
    WeakMap<Material, DirectMaterialEntry>
  >();
  private readonly tslMaterialsByAttr: (
    | Map<number, WeakMap<Material, DirectMaterialEntry>>
    | undefined
  )[] = [];
  private readonly tslMaterialsByGeo: (
    | WeakMap<BufferGeometry, WeakMap<Material, DirectMaterialEntry>>
    | undefined
  )[] = [];
  private readonly tslPerGeoMaterials = new WeakSet<Material>();
  private readonly tslPlanCache = new WeakMap<Material, Map<string, DirectNodeSurfacePlan>>();
  private readonly attrSigToId = new Map<string, number>();
  private readonly attrSigStrById: string[] = [''];
  private readonly geoAttrSigIdByGeoId = new Map<number, number>();
  private nextAttrSigId = 1;
  private readonly trackedUniformNodesByNode = new WeakMap<object, TrackedUniformNode>();
  private readonly customAttrKeyCache = new WeakMap<DirectCustomAttrBinding, string>();
  private readonly registeredTslShaders = new Set<string>();
  private readonly storageBuffers = new WeakMap<object, DirectStorageBufferEntry>();
  private readonly customAttrBuffers = new WeakMap<
    object,
    Map<string, DirectCustomAttrBufferEntry>
  >();
  private readonly disposeBoundGeometries = new WeakSet<BufferGeometry>();
  private readonly disposeBoundTextures = new WeakSet<Texture>();
  private readonly disposeBoundMaterials = new WeakSet<Material>();
  private readonly materialOwners = new WeakMap<
    Material,
    {
      readonly cache: WeakMap<Material, DirectMaterialEntry>;
      readonly entry: DirectMaterialEntry;
    }[]
  >();
  private readonly ledger: DirectCompatibilityLedger | undefined;
  private readonly kernelAssets: KernelAssetApi | undefined;
  private readonly gcRegistry: FinalizationRegistry<DirectGcCleanupRecord> | undefined;
  private readonly gcTokens = new WeakMap<object, Map<object | string, object>>();
  private nextId = 1;
  private nextTextureGeneration = 1;
  private frameEpoch = 0;
  private preserveOpaqueAlpha = false;
  private staticMatAuditCursor = 0;
  private staticMatAuditSeen = 0;
  private staticMatAuditChecked = 0;
  private elapsedSeconds = 0;
  private activeCamera: Camera | undefined;
  private viewportWidth = 1280;
  private viewportHeight = 720;
  private viewportRect: readonly [number, number, number, number] | undefined;
  private readonly viewportSnapshots = new DirectViewportSnapshotTracker();
  private readonly lightsOverride = new DirectLightsNodeOverrideTracker();
  private externalTexVersion = 0;
  private flipYRenderTargetBaseColor = false;
  private disposed = false;

  setFlipYRenderTargetBaseColor(flipY: boolean): void {
    this.flipYRenderTargetBaseColor = flipY;
  }

  shouldFlipYExternalBaseColor(tex: MaterialTexture | undefined): boolean {
    return tex?.external === true && (this.flipYRenderTargetBaseColor || tex.source.flipY === true);
  }

  private readonly extMaterialHost: NonTslExtensionCacheHost;

  constructor(
    renderer: KernelStandardSceneRenderer,
    ledger?: DirectCompatibilityLedger,
    kernelAssets?: KernelAssetApi,
  ) {
    this.renderer = renderer;
    this.ledger = ledger;
    this.kernelAssets = kernelAssets;
    this.extMaterialHost = {
      renderer: this.renderer,
      registeredShaders: this.registeredTslShaders,
      ensureTexture: (tex) => this.ensureTexture(tex),
      ensureSamplerKeyForTexture: (tex) => this.ensureSamplerKeyForTexture(tex),
      ensureEnvironmentCubemap: (tex) => this.ensureEnvironmentCubemap(tex),
      ensureCustomAttrBuffer: (geo, binding) => this.ensureCustomAttrBuffer(geo, binding),
    };
    this.gcRegistry =
      typeof FinalizationRegistry === 'function'
        ? new FinalizationRegistry<DirectGcCleanupRecord>((record) => {
            this.handleGcCleanup(record);
          })
        : undefined;
  }

  private handleGcCleanup(record: DirectGcCleanupRecord): void {
    if (this.disposed) return;
    switch (record.kind) {
      case 'texture':
        this.renderer.removeTexture(record.key);
        return;
      case 'material':
        this.renderer.removeMaterial(record.key);
        this.customShaderRefs.release(record.shaderKeys, (k) => this.evictUnusedCustomShader(k));
        return;
      case 'mesh-ref':
        record.token.refCount -= 1;
        if (record.token.refCount <= 0) this.renderer.removeMesh(record.token.key);
        return;
      case 'mesh-key':
        this.renderer.removeMesh(record.key);
        return;
      case 'buffer':
        this.kernelAssets?.destroyBuffer(record.bufferId);
        return;
    }
  }

  private trackGcResource(
    owner: object,
    slot: object | string,
    record: DirectGcCleanupRecord,
  ): void {
    const registry = this.gcRegistry;
    if (registry === undefined) return;
    let slots = this.gcTokens.get(owner);
    if (slots === undefined) {
      slots = new Map<object | string, object>();
      this.gcTokens.set(owner, slots);
    } else {
      const prev = slots.get(slot);
      if (prev !== undefined) registry.unregister(prev);
    }
    const token = {};
    slots.set(slot, token);
    registry.register(owner, record, token);
  }

  private untrackGcSlot(owner: object, slot: object | string): void {
    const registry = this.gcRegistry;
    if (registry === undefined) return;
    const slots = this.gcTokens.get(owner);
    const prev = slots?.get(slot);
    if (prev !== undefined) {
      registry.unregister(prev);
      slots?.delete(slot);
    }
  }

  private untrackAllGcSlots(owner: object): void {
    const registry = this.gcRegistry;
    if (registry === undefined) return;
    const slots = this.gcTokens.get(owner);
    if (slots === undefined) return;
    for (const token of slots.values()) {
      registry.unregister(token);
    }
    this.gcTokens.delete(owner);
  }

  /** Drops reusable CPU vertex/attribute scratch buffers and cached camera reference on trim. */
  trimScratchBuffers(): void {
    this.vertexPackScratch = undefined;
    this.customAttrPackScratch = undefined;
    this.activeCamera = undefined;
    this.lightsOverride.clear();
  }

  /** Marks this asset cache disposed so deferred Three.js `'dispose'` events become no-ops. */
  dispose(): void {
    this.disposed = true;
    this.vertexPackScratch = undefined;
    this.customAttrPackScratch = undefined;
    this.activeCamera = undefined;
    this.geoAttrSigIdByGeoId.clear();
    this.customShaderRefs.clear();
    this.viewportSnapshots.clear();
    this.lightsOverride.clear();
  }

  private acquireVertexPackScratch(neededFloats: number): Float32Array | undefined {
    // Cap reusable vertex-packing scratch at 4 MiB (1M floats) so huge one-off meshes
    // do not stay pinned across the lifetime of the cache.
    if (neededFloats <= 0 || neededFloats > MAX_PACK_SCRATCH_FLOATS) return undefined;
    if (this.vertexPackScratch === undefined || this.vertexPackScratch.length < neededFloats) {
      const nextCap = Math.min(
        MAX_PACK_SCRATCH_FLOATS,
        Math.max(neededFloats, (this.vertexPackScratch?.length ?? 4096) * 2),
      );
      this.vertexPackScratch = new Float32Array(nextCap);
    }
    return this.vertexPackScratch.subarray(0, neededFloats);
  }

  private packCustomAttrsScratch(
    geometry: BufferGeometry | undefined,
    slots: DirectCustomAttrBinding['slots'],
  ): { readonly data: Float32Array; readonly floatCount: number } {
    const packed = packCustomAttrsToFloat32(geometry, slots, this.customAttrPackScratch);
    if (
      packed.data !== this.customAttrPackScratch &&
      packed.data.length <= MAX_PACK_SCRATCH_FLOATS
    ) {
      this.customAttrPackScratch = packed.data;
    }
    return packed;
  }

  /** Returns true when `texture` has been uploaded to the direct-kernel GPU cache at its current version. */
  hasUploadedTexture(texture: Texture | null | undefined): boolean {
    if (texture == null || this.disposed) return false;
    const existing = this.textures.get(texture);
    if (existing === undefined) return false;
    return existing.external || existing.version === texture.version;
  }

  private matchUploadedMeshEntry(
    entry: DirectMeshEntry,
    geometry: BufferGeometry,
    uvChannel: number,
    isNonTriangle: boolean,
  ): boolean {
    const attrs = geometry.attributes as Record<string, ThreeAttribute | undefined>;
    const posVer = attrVersion(attrs.position);
    const normVer = attrVersion(
      isNonTriangle && attrs.color !== undefined ? attrs.color : attrs.normal,
    );
    const uvAttr = uvChannel > 0 ? attrs[`uv${uvChannel}`] : attrs.uv;
    const colorVer = attrs.color !== undefined ? attrVersion(attrs.color) : -1;
    const idxVer = attrVersion((geometry.index ?? undefined) as ThreeAttribute | undefined);
    return (
      entry.posVersion === posVer &&
      entry.normVersion === normVer &&
      entry.uvVersion === attrVersion(uvAttr) &&
      entry.colorVersion === colorVer &&
      entry.idxVersion === idxVer
    );
  }

  private findUploadedMesh(geometry: BufferGeometry): boolean {
    const direct =
      this.meshes.get(geometry) ??
      this.groupedMeshes.get(geometry) ??
      this.skinnedMeshes.get(geometry) ??
      this.skinnedGroupedMeshes.get(geometry) ??
      this.batchedMeshes.get(geometry)?.entry;
    if (direct !== undefined && this.matchUploadedMeshEntry(direct, geometry, 0, false)) {
      return true;
    }
    for (const [key, map] of this.uvChannelMeshes) {
      const entry = map.get(geometry);
      if (entry === undefined) continue;
      const uvIdx = Number(key.slice(key.lastIndexOf('uv') + 2)) || 0;
      if (this.matchUploadedMeshEntry(entry, geometry, uvIdx, false)) return true;
    }
    for (const [key, map] of this.primitiveMeshes) {
      const entry = map.get(geometry);
      if (entry === undefined) continue;
      const isNonTri = !key.startsWith('triangle-list');
      if (this.matchUploadedMeshEntry(entry, geometry, 0, isNonTri)) return true;
    }
    return false;
  }

  private hasUploadedCustomAttr(
    byKey: Map<string, DirectCustomAttrBufferEntry> | undefined,
    name: string,
    attr: ThreeAttribute,
  ): boolean {
    if (byKey === undefined) return false;
    const ver = attrVersion(attr);
    for (const entry of byKey.values()) {
      const idx = entry.slotNames.indexOf(name);
      if (idx >= 0 && entry.versions[idx] === ver) return true;
    }
    return false;
  }

  /**
   * Returns true when `geometry` has an up-to-date GPU mesh upload and every custom vertex
   * attribute present on `geometry` has been uploaded at its current version.
   */
  hasUploadedGeometry(geometry: BufferGeometry | null | undefined): boolean {
    if (geometry == null || this.disposed) return false;
    if (!this.findUploadedMesh(geometry)) return false;
    const attrs = geometry.attributes as Record<string, ThreeAttribute | undefined>;
    const byKey = this.customAttrBuffers.get(geometry);
    for (const name of Object.keys(attrs)) {
      if (STANDARD_GEOMETRY_ATTRS.has(name)) continue;
      const attr = attrs[name];
      if (attr === undefined) continue;
      if (!this.hasUploadedCustomAttr(byKey, name, attr)) return false;
    }
    return true;
  }

  private bindGeometryDispose(geometry: BufferGeometry): void {
    if (
      this.disposeBoundGeometries.has(geometry) ||
      typeof geometry.addEventListener !== 'function'
    )
      return;
    this.disposeBoundGeometries.add(geometry);
    const onDispose = (): void => {
      geometry.removeEventListener('dispose', onDispose);
      this.disposeBoundGeometries.delete(geometry);
      this.evictGeometry(geometry);
    };
    geometry.addEventListener('dispose', onDispose);
  }

  private evictGeometryFromMap(
    map: WeakMap<BufferGeometry, DirectMeshEntry>,
    geometry: BufferGeometry,
  ): void {
    const entry = map.get(geometry);
    if (entry === undefined) return;
    map.delete(geometry);
    this.releaseReplacedMesh(entry);
  }

  private evictGeometry(geometry: BufferGeometry): void {
    if (this.disposed) return;
    this.untrackAllGcSlots(geometry);
    this.evictGeometryFromMap(this.meshes, geometry);
    this.evictGeometryFromMap(this.groupedMeshes, geometry);
    this.evictGeometryFromMap(this.skinnedMeshes, geometry);
    this.evictGeometryFromMap(this.skinnedGroupedMeshes, geometry);
    for (const map of this.primitiveMeshes.values()) {
      this.evictGeometryFromMap(map, geometry);
    }
    for (const map of this.uvChannelMeshes.values()) {
      this.evictGeometryFromMap(map, geometry);
    }
    const batched = this.batchedMeshes.get(geometry);
    if (batched !== undefined) {
      this.batchedMeshes.delete(geometry);
      this.releaseReplacedMesh(batched.entry);
    }
    evictWeakRefOwnerEntries(
      this.morphKeysByGeometry,
      this.morphMeshes,
      geometry,
      (state) => state.geometry === geometry,
      (owner, meshKey) => {
        this.untrackGcSlot(owner, 'morph');
        this.renderer.removeMesh(meshKey);
      },
    );
    this.geoAttrSigIdByGeoId.delete(geometry.id);
    evictWeakRefOwnerEntries(
      this.pointsOwnersByGeometry,
      this.pointsBillboardMeshes,
      geometry,
      () => true,
      (owner, meshKey) => {
        this.untrackGcSlot(owner, 'points-billboard');
        this.renderer.removeMesh(meshKey);
      },
    );
    const assets = this.kernelAssets;
    evictGeometryGpuBuffers(
      geometry,
      this.customAttrBuffers,
      this.storageBuffers,
      assets !== undefined ? (id) => assets.destroyBuffer(id) : undefined,
      (attr) => this.untrackGcSlot(attr, 'storage-buf'),
    );
  }

  private bindTextureDispose(texture: Texture): void {
    if (this.disposeBoundTextures.has(texture) || typeof texture.addEventListener !== 'function')
      return;
    this.disposeBoundTextures.add(texture);
    const onDispose = (): void => {
      texture.removeEventListener('dispose', onDispose);
      this.disposeBoundTextures.delete(texture);
      this.evictTexture(texture);
    };
    texture.addEventListener('dispose', onDispose);
  }

  private evictTexture(texture: Texture): void {
    if (this.disposed) return;
    this.untrackAllGcSlots(texture);
    let evicted = false;
    const texEntry = this.textures.get(texture);
    if (texEntry !== undefined) {
      this.textures.delete(texture);
      if (!texEntry.external || texEntry.owned === true) this.renderer.removeTexture(texEntry.key);
      evicted = true;
    }
    const envEntry = this.envCubemaps.get(texture);
    if (envEntry !== undefined) {
      this.envCubemaps.delete(texture);
      if (envEntry.owned) this.renderer.removeTexture(envEntry.key);
      evicted = true;
    }
    if (evicted) this.externalTexVersion += 1;
  }

  private bindMaterialDispose(material: Material): void {
    if (this.disposeBoundMaterials.has(material) || typeof material.addEventListener !== 'function')
      return;
    this.disposeBoundMaterials.add(material);
    const onDispose = (): void => {
      material.removeEventListener('dispose', onDispose);
      this.disposeBoundMaterials.delete(material);
      this.evictMaterial(material);
    };
    material.addEventListener('dispose', onDispose);
  }

  private evictUnusedCustomShader(key: string): void {
    this.registeredTslShaders.delete(key);
    (
      this.renderer as { readonly removeCustomShader?: (shaderKey: string) => boolean }
    ).removeCustomShader?.(key);
  }

  private recordMaterialOwner(
    material: Material,
    cache: WeakMap<Material, DirectMaterialEntry>,
    entry: DirectMaterialEntry,
    replaced: DirectMaterialEntry | undefined,
  ): void {
    const newShaderKeys = collectMaterialCustomShaderKeys(entry);
    this.customShaderRefs.acquire(newShaderKeys);
    let list = this.materialOwners.get(material);
    if (list === undefined) {
      list = [];
      this.materialOwners.set(material, list);
    } else if (replaced !== undefined) {
      for (let i = list.length - 1; i >= 0; i--) {
        if (list[i]?.entry === replaced) list.splice(i, 1);
      }
      if (replaced !== entry) {
        replaced.lastCheckedEpoch = -1;
        this.customShaderRefs.release(collectMaterialCustomShaderKeys(replaced), (k) =>
          this.evictUnusedCustomShader(k),
        );
      }
    }
    list.push({ cache, entry });
    this.trackGcResource(material, cache, {
      kind: 'material',
      key: entry.key,
      shaderKeys: newShaderKeys,
    });
    this.bindMaterialDispose(material);
  }

  private evictMaterial(material: Material): void {
    if (this.disposed) return;
    this.untrackAllGcSlots(material);
    this.tslPlanCache.delete(material);
    const owners = this.materialOwners.get(material);
    if (owners === undefined) return;
    this.materialOwners.delete(material);
    for (let i = 0; i < owners.length; i++) {
      const item = owners[i];
      if (item === undefined) continue;
      if (item.cache.get(material) === item.entry) item.cache.delete(material);
      item.entry.lastCheckedEpoch = -1;
      this.renderer.removeMaterial(item.entry.key);
      this.customShaderRefs.release(collectMaterialCustomShaderKeys(item.entry), (k) =>
        this.evictUnusedCustomShader(k),
      );
    }
  }

  /** Current per-frame validation epoch used by scene sinks for zero-call fast-path hits. */
  get currentEpoch(): number {
    return this.frameEpoch;
  }

  /**
   * Configures whether alpha-reducing custom blend states should preserve `dst.a = 1.0`
   * when rendering directly to an opaque canvas (`alpha: false`).
   */
  setPreserveOpaqueAlpha(enabled: boolean): void {
    if (this.preserveOpaqueAlpha !== enabled) {
      this.preserveOpaqueAlpha = enabled;
      this.frameEpoch += 1;
    }
  }

  /** Updates elapsed time (seconds) and active camera/viewport exposed to TSL material nodes on direct-kernel. */
  setFrameTime(
    seconds: number,
    camera?: Camera,
    viewportWidth?: number,
    viewportHeight?: number,
    viewportRect?: readonly [number, number, number, number],
  ): void {
    this.elapsedSeconds = seconds;
    if (camera !== undefined) this.activeCamera = camera;
    if (viewportWidth !== undefined && viewportWidth > 0) this.viewportWidth = viewportWidth;
    if (viewportHeight !== undefined && viewportHeight > 0) this.viewportHeight = viewportHeight;
    this.viewportRect = viewportRect;
    this.viewportSnapshots.beginFrame();
    this.lightsOverride.beginFrame();
  }

  /** Returns per-light channel override bits for active `NodeMaterial.lightsNode` subsets this frame. */
  buildActiveLightsNodeChannelMap(): ReadonlyMap<object, number> | undefined {
    return this.lightsOverride.buildChannelMap();
  }

  /** Registers an on-demand allocator for the current pass's readable opaque scene depth snapshot. */
  setOpaqueDepthSnapshotProvider(provider: (() => TextureId | undefined) | undefined): void {
    this.viewportSnapshots.setDepthProvider(provider);
  }

  /** Registers an on-demand allocator for the current pass's readable opaque scene color snapshot. */
  setOpaqueColorSnapshotProvider(provider: (() => TextureId | undefined) | undefined): void {
    this.viewportSnapshots.setColorProvider(provider);
  }

  /** True when at least one resolved material in the current pass samples `viewportDepthTexture`. */
  get usedViewportDepthThisFrame(): boolean {
    return this.viewportSnapshots.usedDepthThisFrame;
  }

  /** True when at least one resolved material in the current pass samples `viewportSharedTexture` / `viewportTexture`. */
  get usedViewportColorThisFrame(): boolean {
    return this.viewportSnapshots.usedColorThisFrame;
  }

  /** Unbinds cached proxy textures pointing at opaque scene depth/color snapshots. */
  clearViewportDepthBindings(): void {
    this.viewportSnapshots.clearBindings((tex) => this.unbindRenderTargetTexture(tex));
  }

  private ensureViewportDepthBound(plan: DirectNodeSurfacePlan | undefined): void {
    this.viewportSnapshots.ensureBound(plan, this.textures, (tex, id, isDepth) =>
      this.bindRenderTargetTexture(tex, id, isDepth, 1),
    );
  }

  /** Monotonic counter incremented whenever an external RenderTarget texture is bound or unbound. */
  get externalTextureVersion(): number {
    return this.externalTexVersion;
  }

  /** Advances the per-frame deduplication epoch so shared geometries/materials/textures are validated at most once per frame. */
  beginFrameEpoch(): void {
    if (getStaticAuditMode() === 'sample') {
      this.staticMatAuditCursor =
        this.staticMatAuditSeen > 0
          ? (this.staticMatAuditCursor + this.staticMatAuditChecked) % this.staticMatAuditSeen
          : 0;
      this.staticMatAuditSeen = 0;
      this.staticMatAuditChecked = 0;
    }
    this.frameEpoch += 1;
  }

  /** Registers an externally owned GPU TextureId (e.g., an offscreen RenderTarget color or depth texture). */
  bindRenderTargetTexture(
    texture: Texture,
    textureId: TextureId,
    isDepthTexture = false,
    mipLevelCount?: number,
    isReverseZDepth = false,
  ): void {
    const existing = this.textures.get(texture);
    const key = existing?.key ?? `three-rt-tex-${this.nextId++}`;
    this.renderer.registerExternalTexture(key, textureId);
    const entry: DirectTextureEntry = {
      source: texture,
      key,
      textureId,
      version: texture.version,
      external: true,
      isDepthTexture: isDepthTexture || texture instanceof DepthTexture,
      ...(isReverseZDepth ? { isReverseZDepth: true } : {}),
      mipLevelCount,
      lastCheckedEpoch: this.frameEpoch,
      gpuGeneration: this.nextTextureGeneration++,
      samplerKey: this.ensureSamplerKeyForTexture(texture),
      flipY: texture.flipY === true,
    };
    this.textures.set(texture, entry);
    this.evictEnvCubemapEntry(texture);
    this.externalTexVersion += 1;
  }

  private evictEnvCubemapEntry(texture: Texture): void {
    const envEntry = this.envCubemaps.get(texture);
    if (envEntry === undefined) return;
    this.envCubemaps.delete(texture);
    if (envEntry.owned) {
      this.untrackGcSlot(texture, 'env-cube');
      this.renderer.removeTexture(envEntry.key);
    }
  }

  unbindRenderTargetTexture(texture: Texture): void {
    const existing = this.textures.get(texture);
    if (existing === undefined || !existing.external) return;
    this.renderer.unregisterExternalTexture(existing.key);
    this.textures.delete(texture);
    this.evictEnvCubemapEntry(texture);
    this.externalTexVersion += 1;
  }

  ensureSamplerKeyForTexture(texture: Texture | null | undefined): string | undefined {
    if (texture == null) return undefined;
    if (
      typeof this.renderer.getSamplerId !== 'function' ||
      typeof this.renderer.ensureSampler !== 'function'
    ) {
      return undefined;
    }
    const spec = buildSamplerSpecForTexture(texture);
    if (this.renderer.getSamplerId(spec.key) !== undefined) return spec.key;
    const res = this.renderer.ensureSampler(spec.key, spec.desc);
    if (!res.ok) return undefined;
    return spec.key;
  }

  ensureSamplerIdForTexture(texture: Texture | null | undefined): SamplerId | undefined {
    const key = this.ensureSamplerKeyForTexture(texture);
    return key === undefined || typeof this.renderer.getSamplerId !== 'function'
      ? undefined
      : this.renderer.getSamplerId(key);
  }

  ensureSpriteQuadMesh(): DirectMeshEntry | undefined {
    if (this.spriteQuadEntry !== undefined) return this.spriteQuadEntry;
    // Centered unit XY billboard quad: position(3), normal(3), uv(2), tangent(4)
    const vertices = new Float32Array([
      -0.5, -0.5, 0, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0.5, -0.5, 0, 0, 0, 1, 1, 0, 1, 0, 0, 1, 0.5, 0.5,
      0, 0, 0, 1, 1, 1, 1, 0, 0, 1, -0.5, 0.5, 0, 0, 0, 1, 0, 1, 1, 0, 0, 1,
    ]);
    const indices = new Uint16Array([0, 1, 2, 0, 2, 3]);
    const key = `three-sprite-quad-${this.nextId++}`;
    this.spriteQuadEntry = this.registerMesh(
      {
        key,
        vertices,
        indices,
        boundsMin: [-0.5, -0.5, -0.01],
        boundsMax: [0.5, 0.5, 0.01],
        label: 'three.sprite.unit-quad',
      },
      0,
      0,
      0,
      0,
    );
    return this.spriteQuadEntry;
  }

  ensurePointsBillboardMesh(
    owner: object,
    geometry: BufferGeometry,
    worldMatrix: ArrayLike<number>,
    cameraWorld: ArrayLike<number> | undefined,
    cameraProj: ArrayLike<number> | undefined,
    viewportWidth: number,
    viewportHeight: number,
    pixelRatio: number,
    pointSize: number,
    sizeAttenuation: boolean,
    isOrthographic: boolean,
  ): DirectMeshEntry | undefined {
    const existing = this.pointsBillboardMeshes.get(owner);
    const packed = packPointsBillboardVertices(
      geometry,
      worldMatrix,
      cameraWorld,
      cameraProj,
      viewportWidth,
      viewportHeight,
      pixelRatio,
      pointSize,
      sizeAttenuation,
      isOrthographic,
      existing?.vertices,
    );
    if (packed === undefined) return undefined;
    if (existing !== undefined && existing.pointCount === packed.pointCount) {
      const upd = this.renderer.updateMeshVertices(existing.entry.key, packed.vertices, {
        boundsMin: packed.boundsMin,
        boundsMax: packed.boundsMax,
      });
      if (upd.ok && upd.value) {
        existing.vertices = packed.vertices;
        return existing.entry;
      }
    }
    const indices = buildPointsBillboardIndices(packed.pointCount);
    const key = `three-points-billboard-${this.nextId++}`;
    const entry = this.registerMesh(
      {
        key,
        vertices: packed.vertices,
        indices,
        boundsMin: packed.boundsMin,
        boundsMax: packed.boundsMax,
        label: 'three.points.billboard',
      },
      0,
      0,
      0,
      0,
    );
    if (entry === undefined) return undefined;
    if (existing !== undefined) {
      this.renderer.removeMesh(existing.entry.key);
    }
    this.pointsBillboardMeshes.set(owner, {
      entry,
      vertices: packed.vertices,
      pointCount: packed.pointCount,
    });
    let geoOwners = this.pointsOwnersByGeometry.get(geometry);
    if (geoOwners === undefined) {
      geoOwners = new Set<WeakRef<object>>();
      this.pointsOwnersByGeometry.set(geometry, geoOwners);
    }
    geoOwners.add(new WeakRef(owner));
    this.bindGeometryDispose(geometry);
    this.trackGcResource(owner, 'points-billboard', { kind: 'mesh-key', key: entry.key });
    return entry;
  }

  private registerMesh(
    input: KernelStandardMeshInput & { readonly key: string },
    posVersion: number,
    normVersion: number,
    uvVersion: number,
    idxVersion: number,
    drawRangeStart = 0,
    drawRangeCount = Number.POSITIVE_INFINITY,
    sharedAttrs?: readonly unknown[],
    colorVersion = -1,
  ): DirectMeshEntry | undefined {
    if (!this.renderer.ensureMesh(input).ok) return undefined;
    const record = this.renderer.getMeshRecord(input.key);
    if (record === undefined) return undefined;
    const refToken: DirectMeshRefToken = { key: input.key, refCount: 1 };
    return {
      key: input.key,
      record,
      refToken,
      posVersion,
      normVersion,
      uvVersion,
      colorVersion,
      idxVersion,
      drawRangeStart,
      drawRangeCount,
      refCount: 1,
      lastCheckedEpoch: this.frameEpoch,
      ...(record.hasSplitStreams === true && input.vertexStreams !== undefined
        ? { splitStreamCount: input.vertexStreams.length }
        : {}),
      ...(sharedAttrs === undefined ? {} : { sharedAttrs }),
    };
  }

  private findSharedTriangleMesh(
    geometry: BufferGeometry,
    posVer: number,
    normVer: number,
    uvVer: number,
    idxVer: number,
  ): DirectMeshEntry | undefined {
    const attrs = geometry.attributes;
    const pos = attrs.position;
    if (pos === undefined) return undefined;
    const list = this.sharedTriangleMeshes.get(pos);
    if (list === undefined) return undefined;
    for (let i = 0; i < list.length; i++) {
      const entry = list[i] as DirectMeshEntry;
      const sa = entry.sharedAttrs;
      if (
        sa !== undefined &&
        sa[0] === pos &&
        sa[1] === attrs.normal &&
        sa[2] === attrs.uv &&
        sa[3] === attrs.tangent &&
        sa[4] === attrs.color &&
        sa[5] === geometry.index &&
        entry.posVersion === posVer &&
        entry.normVersion === normVer &&
        entry.uvVersion === uvVer &&
        entry.idxVersion === idxVer
      ) {
        return entry;
      }
    }
    return undefined;
  }

  private uploadIndexAttributeDelta(existing: DirectMeshEntry, geometry: BufferGeometry): boolean {
    const idx = geometry.getIndex();
    if (idx === null || idx.count !== existing.record.indexCount) return false;
    const arr = idx.array;
    const isU32 = arr instanceof Uint32Array;
    if ((!isU32 && !(arr instanceof Uint16Array)) || isU32 !== existing.record.isUint32Index) {
      return false;
    }
    const bpe = arr.BYTES_PER_ELEMENT;
    const ranges = (
      idx as unknown as {
        readonly updateRanges?: readonly { readonly start: number; readonly count: number }[];
        clearUpdateRanges?: () => void;
      }
    ).updateRanges;
    if (ranges !== undefined && ranges.length > 0) {
      for (let i = 0; i < ranges.length; i++) {
        const r = ranges[i] as { readonly start: number; readonly count: number };
        if (r.count <= 0) continue;
        const startByte = Math.max(0, (r.start * bpe) & ~3);
        const endByte = Math.min(arr.byteLength, ((r.start + r.count) * bpe + 3) & ~3);
        if (endByte <= startByte) continue;
        const slice = new Uint8Array(arr.buffer, arr.byteOffset + startByte, endByte - startByte);
        const upd = this.renderer.updateMeshIndices(existing.key, slice, startByte);
        if (!upd.ok || !upd.value) return false;
      }
      (idx as unknown as { clearUpdateRanges?: () => void }).clearUpdateRanges?.();
      invokeAttrUploadCallback(idx);
      return true;
    }
    const full = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
    const upd = this.renderer.updateMeshIndices(existing.key, full, 0);
    if (upd.ok && upd.value) {
      invokeAttrUploadCallback(idx);
      return true;
    }
    return false;
  }

  private tryUpdateMeshIndicesOrRangeInPlace(
    existing: DirectMeshEntry,
    geometry: BufferGeometry,
    grouped: boolean,
    idxVer: number,
    drawStart: number,
    drawCount: number,
  ): boolean {
    const rangeChanged =
      existing.drawRangeStart !== drawStart || existing.drawRangeCount !== drawCount;
    if (rangeChanged && (existing.refToken?.refCount ?? existing.refCount) > 1) return false;
    if (existing.idxVersion !== idxVer) {
      if (!this.uploadIndexAttributeDelta(existing, geometry)) return false;
      existing.idxVersion = idxVer;
    }
    if (rangeChanged) {
      const nextSubmeshes = buildGeometrySubmeshes(
        geometry,
        existing.record.vertexCount,
        existing.record.indexCount,
        grouped,
      );
      const subRes = this.renderer.updateMeshSubmeshes(existing.key, nextSubmeshes);
      if (!subRes.ok || !subRes.value) return false;
      existing.drawRangeStart = drawStart;
      existing.drawRangeCount = drawCount;
    }
    existing.lastCheckedEpoch = this.frameEpoch;
    return true;
  }

  private selectPrimitiveMeshMap(
    topology: KernelPrimitiveTopology,
    closeLineLoop: boolean,
    wireframe = false,
  ): WeakMap<BufferGeometry, DirectMeshEntry> {
    const mapKey = wireframe ? `${topology}:wire` : closeLineLoop ? `${topology}:loop` : topology;
    let map = this.primitiveMeshes.get(mapKey);
    if (map === undefined) {
      map = new WeakMap<BufferGeometry, DirectMeshEntry>();
      this.primitiveMeshes.set(mapKey, map);
    }
    return map;
  }

  private selectUvChannelMeshMap(
    skinned: boolean,
    grouped: boolean,
    uvChannel: number,
  ): WeakMap<BufferGeometry, DirectMeshEntry> {
    const mapKey = `${skinned ? 's' : 'r'}:${grouped ? 'g' : 'u'}:uv${uvChannel}`;
    let map = this.uvChannelMeshes.get(mapKey);
    if (map === undefined) {
      map = new WeakMap<BufferGeometry, DirectMeshEntry>();
      this.uvChannelMeshes.set(mapKey, map);
    }
    return map;
  }

  private selectMeshWeakMap(
    skinned: boolean,
    grouped: boolean,
    topology: KernelPrimitiveTopology = 'triangle-list',
    closeLineLoop = false,
    uvChannel = 0,
    wireframe = false,
  ): WeakMap<BufferGeometry, DirectMeshEntry> {
    if (wireframe || topology !== 'triangle-list' || closeLineLoop) {
      return this.selectPrimitiveMeshMap(topology, closeLineLoop, wireframe);
    }
    if (uvChannel > 0) {
      return this.selectUvChannelMeshMap(skinned, grouped, uvChannel);
    }
    if (skinned) return grouped ? this.skinnedGroupedMeshes : this.skinnedMeshes;
    return grouped ? this.groupedMeshes : this.meshes;
  }

  private tryReuseExistingMesh(
    existing: DirectMeshEntry,
    geometry: BufferGeometry,
    grouped: boolean,
    closeLineLoop: boolean,
    posVer: number,
    normVer: number,
    uvVer: number,
    colorVer: number,
    idxVer: number,
    drawStart: number,
    drawCount: number,
    skinned = false,
    wireframe = false,
  ): DirectMeshEntry | undefined {
    const attrs = geometry.attributes as Record<string, ThreeAttribute | undefined>;
    if (
      existing.posVersion !== posVer ||
      existing.normVersion !== normVer ||
      existing.uvVersion !== uvVer ||
      (existing.colorVersion ?? -1) !== colorVer ||
      existing.colorAttr !== attrs.color
    ) {
      return undefined;
    }
    if (skinned && !skinAttributesMatch(existing, attrs)) {
      return undefined;
    }
    if (
      existing.idxVersion === idxVer &&
      existing.drawRangeStart === drawStart &&
      existing.drawRangeCount === drawCount
    ) {
      existing.lastCheckedEpoch = this.frameEpoch;
      return existing;
    }
    if (
      !closeLineLoop &&
      !wireframe &&
      this.tryUpdateMeshIndicesOrRangeInPlace(
        existing,
        geometry,
        grouped,
        idxVer,
        drawStart,
        drawCount,
      )
    ) {
      return existing;
    }
    return undefined;
  }

  private tryAdoptSharedTriangleMesh(
    cache: WeakMap<BufferGeometry, DirectMeshEntry>,
    geometry: BufferGeometry,
    posVer: number,
    normVer: number,
    uvVer: number,
    idxVer: number,
  ): DirectMeshEntry | undefined {
    const shared = this.findSharedTriangleMesh(geometry, posVer, normVer, uvVer, idxVer);
    if (shared === undefined) return undefined;
    if (shared.refToken !== undefined) {
      shared.refToken.refCount += 1;
      shared.refCount = shared.refToken.refCount;
    } else {
      shared.refCount += 1;
    }
    shared.lastCheckedEpoch = this.frameEpoch;
    cache.set(geometry, shared);
    if (shared.refToken !== undefined) {
      this.trackGcResource(geometry, cache, { kind: 'mesh-ref', token: shared.refToken });
    }
    this.bindGeometryDispose(geometry);
    return shared;
  }

  private isShareableTriangleGeometry(
    skinned: boolean,
    grouped: boolean,
    topology: KernelPrimitiveTopology,
    closeLineLoop: boolean,
    drawStart: number,
    drawCount: number,
  ): boolean {
    return (
      !skinned &&
      !grouped &&
      topology === 'triangle-list' &&
      !closeLineLoop &&
      drawStart === 0 &&
      !Number.isFinite(drawCount)
    );
  }

  /**
   * Direct steady-state validation for a previously cached rigid triangle-list `DirectMeshEntry`,
   * avoiding `selectMeshWeakMap` + `WeakMap.get(geometry)` on every frame when the caller already
   * holds the cached entry on `TrackedMeshState.lastMeshEntry`.
   */
  validateCachedSingleMeshEntry(
    existing: DirectMeshEntry,
    geometry: BufferGeometry,
    uvChannel = 0,
    skinned = false,
  ): DirectMeshEntry | undefined {
    if (existing.lastCheckedEpoch === this.frameEpoch) return existing;
    if (existing.lastCheckedEpoch === -1) {
      return this.ensureMesh(geometry, skinned, false, 'triangle-list', false, uvChannel);
    }
    const attrs = geometry.attributes as Record<string, ThreeAttribute | undefined>;
    const posVer = attrVersion(attrs.position);
    const normVer = attrVersion(attrs.normal);
    const uvAttr = uvChannel > 0 ? attrs[`uv${uvChannel}`] : attrs.uv;
    const uvVer = attrVersion(uvAttr);
    const colorAttr = attrs.color;
    const colorVer = colorAttr !== undefined ? attrVersion(colorAttr) : -1;
    const idxVer = attrVersion((geometry.index ?? undefined) as ThreeAttribute | undefined);
    const drawStart = geometry.drawRange.start;
    const drawCount = geometry.drawRange.count;
    if (
      existing.posVersion === posVer &&
      existing.normVersion === normVer &&
      existing.uvVersion === uvVer &&
      (existing.colorVersion ?? -1) === colorVer &&
      existing.colorAttr === colorAttr &&
      existing.idxVersion === idxVer &&
      existing.drawRangeStart === drawStart &&
      existing.drawRangeCount === drawCount &&
      (!skinned || skinAttributesMatch(existing, attrs))
    ) {
      existing.lastCheckedEpoch = this.frameEpoch;
      return existing;
    }
    return this.ensureMesh(geometry, skinned, false, 'triangle-list', false, uvChannel);
  }

  ensureMesh(
    geometry: BufferGeometry,
    skinned: boolean,
    useGroups = false,
    topology: KernelPrimitiveTopology = 'triangle-list',
    closeLineLoop = false,
    uvChannel = 0,
    wireframe = false,
  ): DirectMeshEntry | undefined {
    const grouped =
      !wireframe && topology === 'triangle-list' && useGroups && geometry.groups.length > 0;
    const cache = this.selectMeshWeakMap(
      skinned,
      grouped,
      topology,
      closeLineLoop,
      uvChannel,
      wireframe,
    );
    const existing = cache.get(geometry);
    if (existing !== undefined && existing.lastCheckedEpoch === this.frameEpoch) {
      return existing;
    }
    const attrs = geometry.attributes as Record<string, ThreeAttribute | undefined>;
    const posVer = attrVersion(attrs.position);
    const normVer = attrVersion(
      topology !== 'triangle-list' && attrs.color !== undefined ? attrs.color : attrs.normal,
    );
    const uvAttr = uvChannel > 0 ? attrs[`uv${uvChannel}`] : attrs.uv;
    const uvVer = attrVersion(uvAttr);
    const colorVer = attrs.color !== undefined ? attrVersion(attrs.color) : -1;
    const idxVer = attrVersion((geometry.index ?? undefined) as ThreeAttribute | undefined);
    const drawStart = geometry.drawRange.start;
    const drawCount = geometry.drawRange.count;
    if (existing !== undefined) {
      const reused = this.tryReuseExistingMesh(
        existing,
        geometry,
        grouped,
        closeLineLoop,
        posVer,
        normVer,
        uvVer,
        colorVer,
        idxVer,
        drawStart,
        drawCount,
        skinned,
        wireframe,
      );
      if (reused !== undefined) return reused;
    }
    const shareable =
      !wireframe &&
      uvChannel === 0 &&
      this.isShareableTriangleGeometry(
        skinned,
        grouped,
        topology,
        closeLineLoop,
        drawStart,
        drawCount,
      );
    if (existing === undefined && shareable) {
      const shared = this.tryAdoptSharedTriangleMesh(
        cache,
        geometry,
        posVer,
        normVer,
        uvVer,
        idxVer,
      );
      if (shared !== undefined) return shared;
    }

    return this.uploadMeshEntry(
      cache,
      geometry,
      skinned,
      grouped,
      topology,
      closeLineLoop,
      existing,
      posVer,
      normVer,
      uvVer,
      colorVer,
      idxVer,
      drawStart,
      drawCount,
      shareable,
      uvChannel,
      wireframe,
    );
  }

  ensureBatchedMesh(
    geometry: BufferGeometry,
    submeshes: readonly {
      readonly firstIndex: number;
      readonly indexCount: number;
      readonly baseVertex: number;
      readonly firstVertex: number;
      readonly vertexCount: number;
    }[],
    submeshSig: string,
  ): DirectMeshEntry | undefined {
    const prev = this.batchedMeshes.get(geometry);
    const attrs = geometry.attributes as Record<string, ThreeAttribute | undefined>;
    const posVer = attrVersion(attrs.position);
    const normVer = attrVersion(attrs.normal);
    const uvVer = attrVersion(attrs.uv);
    const idxVer = attrVersion((geometry.index ?? undefined) as ThreeAttribute | undefined);
    if (
      prev !== undefined &&
      prev.submeshSig === submeshSig &&
      prev.entry.posVersion === posVer &&
      prev.entry.normVersion === normVer &&
      prev.entry.uvVersion === uvVer &&
      prev.entry.idxVersion === idxVer
    ) {
      prev.entry.lastCheckedEpoch = this.frameEpoch;
      return prev.entry;
    }
    const packed = packGeometryVertices(
      geometry,
      false,
      'triangle-list',
      undefined,
      0,
      this.renderer.supportsScene4Bgl,
    );
    const indices = extractGeometryIndices(geometry, packed.vertexCount, false);
    const key = `three-batched-${this.nextId++}`;
    const entry = this.registerMesh(
      {
        key,
        vertices: packed.vertices,
        ...splitMeshInputFields(packed),
        skinned: false,
        topology: 'triangle-list',
        indices,
        submeshes: [...submeshes],
        boundsMin: packed.boundsMin,
        boundsMax: packed.boundsMax,
        label: geometry.name || `three.batched.${geometry.id}`,
      },
      posVer,
      normVer,
      uvVer,
      idxVer,
      0,
      Number.POSITIVE_INFINITY,
      undefined,
    );
    if (entry === undefined) return prev?.entry;
    invokePackedMeshUploadCallbacks(geometry, false, 0, true);
    this.releaseReplacedMesh(prev?.entry);
    this.batchedMeshes.set(geometry, { entry, submeshSig });
    if (entry.refToken !== undefined) {
      this.trackGcResource(geometry, this.batchedMeshes, {
        kind: 'mesh-ref',
        token: entry.refToken,
      });
    }
    this.bindGeometryDispose(geometry);
    return entry;
  }

  private tryUpdateVerticesInPlace(
    existing: DirectMeshEntry | undefined,
    packed: ReturnType<typeof packGeometryVertices>,
    indexCount: number,
    posVer: number,
    normVer: number,
    uvVer: number,
    colorVer: number,
    idxVer: number,
    drawStart: number,
    drawCount: number,
  ): DirectMeshEntry | undefined {
    if (
      existing === undefined ||
      existing.idxVersion !== idxVer ||
      existing.drawRangeStart !== drawStart ||
      existing.drawRangeCount !== drawCount ||
      existing.record.vertexCount !== packed.vertexCount ||
      existing.record.indexCount !== indexCount
    ) {
      return undefined;
    }
    const uploadVerts = resolveInPlaceVertexUpdatePayload(existing, packed);
    if (uploadVerts === undefined) return undefined;
    existing.stagingVertices = packed.vertices;
    existing.stagingSplitVertices =
      existing.record.hasSplitStreams === true ? packed.splitVertexData : undefined;
    const upd = this.renderer.updateMeshVertices(existing.key, uploadVerts, packed);
    if (!upd.ok || !upd.value) return undefined;
    existing.posVersion = posVer;
    existing.normVersion = normVer;
    existing.uvVersion = uvVer;
    existing.colorVersion = colorVer;
    existing.lastCheckedEpoch = this.frameEpoch;
    return existing;
  }

  private releaseReplacedMesh(existing: DirectMeshEntry | undefined): void {
    if (existing === undefined) return;
    let remaining: number;
    if (existing.refToken !== undefined) {
      existing.refToken.refCount -= 1;
      remaining = existing.refToken.refCount;
      existing.refCount = remaining;
    } else {
      existing.refCount -= 1;
      remaining = existing.refCount;
    }
    if (remaining <= 0) {
      const posAttr = existing.sharedAttrs?.[0];
      if (posAttr !== undefined && posAttr !== null && typeof posAttr === 'object') {
        const bucket = this.sharedTriangleMeshes.get(posAttr);
        if (bucket !== undefined) {
          const idx = bucket.indexOf(existing);
          if (idx >= 0) bucket.splice(idx, 1);
          if (bucket.length === 0) this.sharedTriangleMeshes.delete(posAttr);
        }
      }
      existing.sharedAttrs = undefined;
      existing.colorAttr = undefined;
      existing.skinIdxAttr = undefined;
      existing.skinWgtAttr = undefined;
      existing.stagingVertices = undefined;
      existing.stagingSplitVertices = undefined;
      existing.lastCheckedEpoch = -1;
      this.renderer.removeMesh(existing.key);
    }
  }

  private recordSharedTriangleMesh(
    posAttr: unknown,
    sharedAttrs: readonly unknown[] | undefined,
    entry: DirectMeshEntry,
  ): void {
    if (
      sharedAttrs === undefined ||
      posAttr === undefined ||
      posAttr === null ||
      typeof posAttr !== 'object'
    ) {
      return;
    }
    const bucket = this.sharedTriangleMeshes.get(posAttr);
    if (bucket !== undefined) bucket.push(entry);
    else this.sharedTriangleMeshes.set(posAttr, [entry]);
  }

  private resolveVertexPackStaging(
    geometry: BufferGeometry,
    existing: DirectMeshEntry | undefined,
    skinned: boolean,
  ): Float32Array | undefined {
    const posAttr = geometry.getAttribute('position') as ThreeAttribute | undefined;
    return (
      existing?.stagingVertices ??
      (existing === undefined &&
      this.renderer.retainsForRecovery === false &&
      posAttr !== undefined &&
      posAttr.count > 0
        ? this.acquireVertexPackScratch(posAttr.count * (skinned ? 20 : 12))
        : undefined)
    );
  }

  private uploadMeshEntry(
    cache: WeakMap<BufferGeometry, DirectMeshEntry>,
    geometry: BufferGeometry,
    skinned: boolean,
    grouped: boolean,
    topology: KernelPrimitiveTopology,
    closeLineLoop: boolean,
    existing: DirectMeshEntry | undefined,
    posVer: number,
    normVer: number,
    uvVer: number,
    colorVer: number,
    idxVer: number,
    drawStart: number,
    drawCount: number,
    shareable: boolean,
    uvChannel = 0,
    wireframe = false,
  ): DirectMeshEntry | undefined {
    if (existing !== undefined) {
      this.geoAttrSigIdByGeoId.delete(geometry.id);
      existing.geoAttrSigId = undefined;
    }
    const reuseVertices = this.resolveVertexPackStaging(geometry, existing, skinned);
    const allowSplit = this.renderer.supportsScene4Bgl && !wireframe && !closeLineLoop;
    const allowCompressed =
      allowSplit &&
      (this.renderer as { readonly supportsCompressedVertexStreams?: boolean })
        .supportsCompressedVertexStreams === true;
    const packed = packGeometryVertices(
      geometry,
      skinned,
      topology,
      reuseVertices,
      uvChannel,
      allowSplit,
      existing?.stagingSplitVertices,
      allowCompressed,
    );
    const indices = extractGeometryIndices(geometry, packed.vertexCount, closeLineLoop, wireframe);
    const indexCount = indices?.length ?? 0;

    const attrsRec = geometry.attributes as Record<string, ThreeAttribute | undefined>;
    const updated = this.tryUpdateVerticesInPlace(
      existing,
      packed,
      indexCount,
      posVer,
      normVer,
      uvVer,
      colorVer,
      idxVer,
      drawStart,
      drawCount,
    );
    if (updated !== undefined) {
      updated.colorAttr = attrsRec.color;
      updated.skinIdxAttr = attrsRec.skinIndex;
      updated.skinIdxVersion = attrVersion(attrsRec.skinIndex);
      updated.skinWgtAttr = attrsRec.skinWeight;
      updated.skinWgtVersion = attrVersion(attrsRec.skinWeight);
      invokePackedMeshUploadCallbacks(geometry, skinned, uvChannel, false);
      return updated;
    }

    const submeshes = buildUploadMeshSubmeshes(
      geometry,
      packed.vertexCount,
      indexCount,
      grouped,
      closeLineLoop,
      wireframe,
    );
    const key = `three-mesh-${this.nextId++}`;
    const attrs = geometry.attributes;
    const sharedAttrs =
      shareable && attrs.position !== undefined
        ? [attrs.position, attrs.normal, attrs.uv, attrs.tangent, attrs.color, geometry.index]
        : undefined;
    const entry = this.registerMesh(
      {
        key,
        vertices: packed.vertices,
        ...splitMeshInputFields(packed),
        skinned,
        topology,
        indices,
        submeshes,
        boundsMin: packed.boundsMin,
        boundsMax: packed.boundsMax,
        label: geometry.name || `three.geo.${geometry.id}`,
      },
      posVer,
      normVer,
      uvVer,
      idxVer,
      drawStart,
      drawCount,
      sharedAttrs,
      colorVer,
    );
    if (entry === undefined) return existing;
    entry.colorAttr = attrsRec.color;
    entry.skinIdxAttr = attrsRec.skinIndex;
    entry.skinIdxVersion = attrVersion(attrsRec.skinIndex);
    entry.skinWgtAttr = attrsRec.skinWeight;
    entry.skinWgtVersion = attrVersion(attrsRec.skinWeight);
    invokePackedMeshUploadCallbacks(geometry, skinned, uvChannel, true);
    if (existing === undefined && this.ledger !== undefined && !this.renderer.supportsScene4Bgl) {
      auditDirectGeometryCold(geometry, this.ledger);
    }
    this.releaseReplacedMesh(existing);
    this.recordSharedTriangleMesh(attrs.position, sharedAttrs, entry);
    cache.set(geometry, entry);
    if (entry.refToken !== undefined) {
      this.trackGcResource(geometry, cache, { kind: 'mesh-ref', token: entry.refToken });
    }
    this.bindGeometryDispose(geometry);
    return entry;
  }

  private isMorphCacheCompatible(
    existing: DirectMorphMeshState,
    geometry: BufferGeometry,
    skinned: boolean,
    grouped: boolean,
    posVer: number,
    normVer: number,
    idxVer: number,
  ): boolean {
    return (
      existing.geometry === geometry &&
      existing.entry.record.skinned === skinned &&
      existing.grouped === grouped &&
      existing.entry.posVersion === posVer &&
      existing.entry.normVersion === normVer &&
      existing.entry.idxVersion === idxVer
    );
  }

  private refreshMorphStaging(
    existing: DirectMorphMeshState,
    geometry: BufferGeometry,
    influences: readonly number[],
    skinned: boolean,
    affectsShadow = true,
  ): DirectMeshEntry | undefined {
    if (morphWeightsMatch(influences, existing.lastWeights)) {
      return existing.entry;
    }
    const stride = skinned ? 20 : 12;
    applyMorphTargetsToStaging(
      geometry,
      influences,
      existing.baseVertices,
      existing.stagingVertices,
      stride,
      existing.entry.record.vertexCount,
    );
    const updated = this.renderer.updateMeshVertices(
      existing.entry.key,
      existing.stagingVertices,
      undefined,
      affectsShadow,
    );
    if (!updated.ok || !updated.value) return undefined;
    if (existing.lastWeights.length !== influences.length)
      existing.lastWeights = new Float64Array(influences.length);
    existing.lastWeights.set(influences);
    return existing.entry;
  }

  private readonly instanceMorphKeys = new WeakMap<object, object[]>();

  ensureInstanceMorphMesh(
    owner: object,
    instanceIndex: number,
    influences: readonly number[],
    geometry: BufferGeometry,
    affectsShadow = true,
  ): DirectMeshEntry | undefined {
    let keys = this.instanceMorphKeys.get(owner);
    if (keys === undefined) {
      keys = [];
      this.instanceMorphKeys.set(owner, keys);
    }
    let keyObj = keys[instanceIndex];
    if (keyObj === undefined) {
      keyObj = {};
      keys[instanceIndex] = keyObj;
    }
    return this.ensureMorphMeshWithInfluences(
      keyObj,
      influences,
      geometry,
      false,
      false,
      `inst.${instanceIndex}`,
      affectsShadow,
    );
  }

  ensureMorphTargetMesh(
    mesh: Mesh,
    geometry: BufferGeometry,
    skinned: boolean,
    useGroups = false,
  ): DirectMeshEntry | undefined {
    const influences = mesh.morphTargetInfluences;
    if (influences === undefined) {
      return this.ensureMesh(geometry, skinned, useGroups);
    }
    return this.ensureMorphMeshWithInfluences(
      mesh,
      influences,
      geometry,
      skinned,
      useGroups,
      String(mesh.id),
      mesh.castShadow,
    );
  }

  private ensureMorphMeshWithInfluences(
    cacheKey: object,
    influences: readonly number[],
    geometry: BufferGeometry,
    skinned: boolean,
    useGroups: boolean,
    labelSuffix: string,
    affectsShadow = true,
  ): DirectMeshEntry | undefined {
    if (!hasAnyMorphTargets(geometry)) {
      return this.ensureMesh(geometry, skinned, useGroups);
    }
    const grouped = useGroups && geometry.groups.length > 0;
    const attrs = geometry.attributes;
    const posVer = attrVersion(attrs.position as ThreeAttribute | undefined);
    const normVer = attrVersion(attrs.normal as ThreeAttribute | undefined);
    const idxVer = attrVersion((geometry.index ?? undefined) as ThreeAttribute | undefined);
    const existing = this.morphMeshes.get(cacheKey as Mesh);
    if (
      existing !== undefined &&
      this.isMorphCacheCompatible(existing, geometry, skinned, grouped, posVer, normVer, idxVer)
    ) {
      const updated = this.refreshMorphStaging(
        existing,
        geometry,
        influences,
        skinned,
        affectsShadow,
      );
      if (updated !== undefined) return updated;
    }

    const packed = packGeometryVertices(geometry, skinned, 'triangle-list', undefined, 0, false);
    const staging = packed.vertices;
    const baseVertices = morphBaseVertices(staging, skinned ? 20 : 12, packed.vertexCount);
    applyMorphTargetsToStaging(
      geometry,
      influences,
      baseVertices,
      staging,
      skinned ? 20 : 12,
      packed.vertexCount,
    );
    const indices = extractGeometryIndices(geometry, packed.vertexCount, false);
    const indexCount = indices?.length ?? 0;
    const submeshes = buildGeometrySubmeshes(geometry, packed.vertexCount, indexCount, grouped);
    const key = `three-morph-mesh-${this.nextId++}`;
    const entry = this.registerMesh(
      {
        key,
        vertices: staging,
        skinned,
        indices,
        submeshes,
        boundsMin: packed.boundsMin,
        boundsMax: packed.boundsMax,
        label: geometry.name || `three.morph.${labelSuffix}`,
      },
      posVer,
      normVer,
      attrVersion(attrs.uv as ThreeAttribute | undefined),
      idxVer,
    );
    if (entry === undefined) return existing?.entry;
    if (existing !== undefined) this.renderer.removeMesh(existing.entry.key);
    this.morphMeshes.set(cacheKey as Mesh, {
      entry,
      baseVertices,
      stagingVertices: staging,
      lastWeights: Float64Array.from(influences),
      geometry,
      grouped,
    });
    this.trackGcResource(cacheKey, 'morph', { kind: 'mesh-key', key: entry.key });
    let geoRefs = this.morphKeysByGeometry.get(geometry);
    if (geoRefs === undefined) {
      geoRefs = new Set<WeakRef<object>>();
      this.morphKeysByGeometry.set(geometry, geoRefs);
    }
    geoRefs.add(new WeakRef(cacheKey));
    this.bindGeometryDispose(geometry);
    return entry;
  }

  registerEnvironmentCubemap(
    source: Texture,
    faceSize: number,
    rgba16fBytes: Uint8Array,
    blurSigma = 0,
  ): ResolvedDirectEnvCubemap | undefined {
    const dim = Math.max(4, Math.floor(faceSize));
    const useNativePrefilter = this.renderer.supportsNativeEnvPrefilter === true;
    const key = `three-env-cube-${this.nextId++}`;
    let outFaceSize: number;
    let outMipCount: number;
    let outData: Uint8Array;
    if (useNativePrefilter) {
      const layout = computeEnvPmremMipCount(dim);
      outFaceSize = layout.faceSize;
      outMipCount = layout.mipCount;
      outData = rgba16fBytes;
    } else {
      const pmrem = prefilterEnvironmentCubemapRgba16f(rgba16fBytes, dim);
      outFaceSize = pmrem.faceSize;
      outMipCount = pmrem.mipCount;
      outData = pmrem.data;
    }
    const res = this.renderer.ensureTexture({
      key,
      width: outFaceSize,
      height: outFaceSize,
      data: outData,
      format: TEXTURE_FORMAT_RGBA16_FLOAT as TextureFormatCode,
      arrayLayerCount: 6,
      mipLevelCount: outMipCount,
      generateMips: false,
      ...(useNativePrefilter
        ? {
            prefilterEnvCubemap: true,
            ...(blurSigma > 0 ? { prefilterBlurSigma: blurSigma } : {}),
          }
        : {}),
      label: `three.env-cube.captured.${source.id}`,
    });
    if (!res.ok) return undefined;
    const cached = this.envCubemaps.get(source);
    if (cached?.owned) {
      this.renderer.removeTexture(cached.key);
    }
    this.envCubemaps.set(source, {
      key,
      textureId: res.value,
      faceSize: outFaceSize,
      mipCount: outMipCount,
      prefiltered: true,
      version: source.version,
      owned: true,
    });
    this.trackGcResource(source, 'env-cube', { kind: 'texture', key });
    this.bindTextureDispose(source);
    return {
      textureId: res.value,
      faceSize: outFaceSize,
      mipCount: outMipCount,
      prefiltered: true,
    };
  }

  ensureEnvironmentCubemap(
    texture: Texture | null | undefined,
  ): ResolvedDirectEnvCubemap | undefined {
    if (texture == null) return undefined;
    const source = filteredEnvironmentSource(texture) ?? texture;
    const cached = this.envCubemaps.get(source);
    if (cached !== undefined && cached.version === source.version) {
      return {
        textureId: cached.textureId,
        faceSize: cached.faceSize,
        mipCount: cached.mipCount,
        prefiltered: cached.prefiltered,
      };
    }
    if (
      source instanceof CubeTexture ||
      (source as { readonly isCubeTexture?: boolean }).isCubeTexture === true
    ) {
      const texEntry = this.ensureTexture(source);
      if (texEntry === undefined) return undefined;
      const faces = source.image as
        | readonly { width?: number; height?: number }[]
        | { width?: number; height?: number }
        | undefined;
      const dim = Math.max(
        1,
        Math.floor(
          Array.isArray(faces)
            ? (faces[0]?.width ?? 1)
            : ((faces as { width?: number } | undefined)?.width ?? 1),
        ),
      );
      const mipCount = texEntry.mipLevelCount ?? Math.floor(Math.log2(dim)) + 1;
      this.envCubemaps.set(source, {
        key: texEntry.key,
        textureId: texEntry.textureId,
        faceSize: dim,
        mipCount,
        prefiltered: false,
        version: source.version,
        owned: false,
      });
      this.bindTextureDispose(source);
      return { textureId: texEntry.textureId, faceSize: dim, mipCount, prefiltered: false };
    }
    const img = source.image as
      | { width?: number; height?: number; data?: ArrayBufferView }
      | null
      | undefined;
    const baked = bakeEquirectCubemapPayload(
      img,
      source.flipY !== false,
      source.colorSpace === SRGBColorSpace,
      this.renderer.supportsNativeEnvPrefilter === true,
    );
    if (baked === undefined) return undefined;
    const key = `three-env-cube-${this.nextId++}`;
    const res = this.renderer.ensureTexture({
      key,
      width: baked.faceSize,
      height: baked.faceSize,
      data: baked.data,
      format: baked.format,
      arrayLayerCount: 6,
      mipLevelCount: baked.mipCount,
      generateMips: !baked.prefiltered,
      ...(baked.prefilterEnvCubemap ? { prefilterEnvCubemap: true } : {}),
      label: `three.env-cube.${source.id}`,
    });
    if (!res.ok) return undefined;
    if (cached?.owned) {
      this.renderer.removeTexture(cached.key);
    }
    this.envCubemaps.set(source, {
      key,
      textureId: res.value,
      faceSize: baked.faceSize,
      mipCount: baked.mipCount,
      prefiltered: baked.prefiltered,
      version: source.version,
      owned: true,
    });
    this.trackGcResource(source, 'env-cube', { kind: 'texture', key });
    this.bindTextureDispose(source);
    return {
      textureId: res.value,
      faceSize: baked.faceSize,
      mipCount: baked.mipCount,
      prefiltered: baked.prefiltered,
    };
  }

  private ensureBlackPlaceholderTexture(texture: Texture): DirectTextureEntry | undefined {
    if (this.unwrittenRenderTargetEntry === undefined) {
      const blackKey = `three-unwritten-rt-${this.nextId++}`;
      const blackRes = this.renderer.ensureTexture({
        key: blackKey,
        width: 1,
        height: 1,
        data: new Uint8Array([0, 0, 0, 0]),
        format: TEXTURE_FORMAT_RGBA8_UNORM as TextureFormatCode,
        generateMips: false,
        label: 'three.placeholder-black',
      });
      if (blackRes.ok) {
        this.unwrittenRenderTargetEntry = {
          source: texture,
          key: blackKey,
          textureId: blackRes.value,
          version: 0,
          external: false,
          isDepthTexture: false,
          lastCheckedEpoch: this.frameEpoch,
          gpuGeneration: 0,
        };
      }
    }
    if (this.unwrittenRenderTargetEntry === undefined) return undefined;
    return {
      ...this.unwrittenRenderTargetEntry,
      source: texture,
      version: texture.version,
      lastCheckedEpoch: this.frameEpoch,
    };
  }

  uploadExternalTexturePixels(
    texture: Texture,
    width: number,
    height: number,
    rgbaBytes: Uint8Array,
    srgb: boolean,
  ): void {
    const existing = this.textures.get(texture);
    const canReuse = existing?.owned === true && typeof this.renderer.updateTexture === 'function';
    const key = canReuse ? existing.key : `three-ext-tex-${this.nextId++}`;
    const format = (
      srgb ? TEXTURE_FORMAT_RGBA8_UNORM_SRGB : TEXTURE_FORMAT_RGBA8_UNORM
    ) as TextureFormatCode;
    const res = this.renderer[canReuse ? 'updateTexture' : 'ensureTexture']({
      key,
      width,
      height,
      data: rgbaBytes,
      format,
      generateMips: false,
      label: texture.name || `three.ext.${texture.id}`,
    });
    if (!res.ok) return;
    if (canReuse && res.value === existing.textureId) {
      this.updateReusedTextureEntry(texture, existing);
      return;
    }
    if (!canReuse && existing !== undefined && (!existing.external || existing.owned === true)) {
      this.renderer.removeTexture(existing.key);
    }
    this.textures.set(texture, {
      source: texture,
      key,
      textureId: res.value,
      version: texture.version,
      external: true,
      owned: true,
      isDepthTexture: false,
      lastCheckedEpoch: this.frameEpoch,
      gpuGeneration: this.nextTextureGeneration++,
      samplerKey: this.ensureSamplerKeyForTexture(texture),
      flipY: texture.flipY === true,
    });
    this.trackGcResource(texture, 'texture', { kind: 'texture', key });
    this.bindTextureDispose(texture);
    this.externalTexVersion += 1;
  }

  private resolveSteadyOrDeferredTexture(
    texture: Texture,
    existing: DirectTextureEntry | undefined,
  ): DirectTextureEntry | undefined {
    if (existing !== undefined && existing.lastCheckedEpoch === this.frameEpoch) {
      return existing;
    }
    if (
      existing !== undefined &&
      (existing.external ||
        existing.version === texture.version ||
        (texture.userData as { _cpuReleased?: boolean } | undefined)?._cpuReleased === true)
    ) {
      existing.version = texture.version;
      existing.lastCheckedEpoch = this.frameEpoch;
      return existing;
    }
    if ((texture as Texture & { source?: { dataReady?: boolean } }).source?.dataReady === false) {
      if (existing !== undefined) {
        if (existing.version !== texture.version) {
          texture.onUpdate?.(texture);
          existing.version = texture.version;
        }
        existing.lastCheckedEpoch = this.frameEpoch;
        return existing;
      }
      return this.ensureBlackPlaceholderTexture(texture);
    }
    if (texture.isRenderTargetTexture === true) {
      return existing ?? this.ensureBlackPlaceholderTexture(texture);
    }
    return undefined;
  }

  ensureTexture(texture: Texture | null | undefined): DirectTextureEntry | undefined {
    if (texture == null) return undefined;
    const existing = this.textures.get(texture);
    validateDirectSampledTextureContract(texture, existing);
    const steady = this.resolveSteadyOrDeferredTexture(texture, existing);
    if (steady !== undefined) return steady;
    const canReuse =
      existing !== undefined &&
      !existing.external &&
      typeof this.renderer.updateTexture === 'function';
    const key = canReuse ? existing.key : `three-tex-${this.nextId++}`;
    const uploadInput = buildDirectTextureUploadInput(texture, key);
    const res =
      uploadInput === undefined
        ? undefined
        : this.renderer[canReuse ? 'updateTexture' : 'ensureTexture'](uploadInput);
    if (res === undefined || !res.ok) {
      recordDirectTextureUploadFailure(this.ledger, texture, res);
      return existing ?? this.ensureBlackPlaceholderTexture(texture);
    }
    texture.onUpdate?.(texture);
    if (this.renderer.supportsNativeEnvPrefilter === true) {
      releaseOneShotUploadedTextureCpu(texture);
    }
    if (canReuse && res.value === existing.textureId) {
      this.updateReusedTextureEntry(texture, existing);
      return existing;
    }
    if (!canReuse && existing !== undefined && !existing.external) {
      this.renderer.removeTexture(existing.key);
    }
    const entry: DirectTextureEntry = {
      source: texture,
      key,
      textureId: res.value,
      version: texture.version,
      external: false,
      isDepthTexture: texture instanceof DepthTexture,
      lastCheckedEpoch: this.frameEpoch,
      gpuGeneration: this.nextTextureGeneration++,
      samplerKey: this.ensureSamplerKeyForTexture(texture),
      flipY: texture.flipY === true,
    };
    this.textures.set(texture, entry);
    this.trackGcResource(texture, 'texture', { kind: 'texture', key });
    this.bindTextureDispose(texture);
    return entry;
  }

  private updateReusedTextureEntry(texture: Texture, existing: DirectTextureEntry): void {
    const nextSamplerKey = this.ensureSamplerKeyForTexture(texture);
    const nextFlipY = texture.flipY === true;
    if (nextSamplerKey !== existing.samplerKey || nextFlipY !== existing.flipY) {
      existing.samplerKey = nextSamplerKey;
      existing.flipY = nextFlipY;
      existing.gpuGeneration = this.nextTextureGeneration++;
    }
    existing.version = texture.version;
    existing.lastCheckedEpoch = this.frameEpoch;
  }

  private internAttrSignature(sig: string): number {
    let id = this.attrSigToId.get(sig);
    if (id === undefined) {
      id = this.nextAttrSigId++;
      this.attrSigToId.set(sig, id);
      this.attrSigStrById[id] = sig;
    }
    return id;
  }

  private getGeometryAttrSignatureId(
    geometry?: BufferGeometry,
    meshEntry?: DirectMeshEntry,
    forceRecompute = false,
  ): number {
    if (geometry === undefined) {
      return this.internAttrSignature(computeGeometryAttrSignature(undefined));
    }
    const strictAudit = isMaterialContractAuditStrict();
    const prevId = meshEntry?.geoAttrSigId ?? this.geoAttrSigIdByGeoId.get(geometry.id);
    if (!forceRecompute && !strictAudit && prevId !== undefined) {
      if (meshEntry !== undefined && meshEntry.geoAttrSigId !== prevId) {
        meshEntry.geoAttrSigId = prevId;
      }
      return prevId;
    }
    const sig = computeGeometryAttrSignature(geometry);
    const sigId = this.internAttrSignature(sig);
    if (strictAudit && !forceRecompute && prevId !== undefined && prevId !== sigId) {
      const owner = describeThreeOwner(geometry);
      const prevSig = this.attrSigStrById[prevId] ?? '';
      const detail = `geometry "${owner}" mutated attribute layout (${prevSig} -> ${sig}) while cached without material.needsUpdate = true`;
      reportMaterialContractAuditViolation(`geo-attr:${geometry.id}:${sig}`, detail);
      this.ledger?.record({
        severity: 'degraded',
        subsystem: 'geometry',
        code: 'material-contract-violation',
        detail,
        owner,
      });
    }
    this.geoAttrSigIdByGeoId.set(geometry.id, sigId);
    this.bindGeometryDispose(geometry);
    if (meshEntry !== undefined) meshEntry.geoAttrSigId = sigId;
    return sigId;
  }

  private getGeometryAttrSignature(geometry?: BufferGeometry, forceRecompute = false): string {
    const id = this.getGeometryAttrSignatureId(geometry, undefined, forceRecompute);
    return this.attrSigStrById[id] ?? '';
  }

  private resolveTrackedUniformNodes(
    plan: DirectNodeSurfacePlan,
  ): readonly TrackedUniformNode[] | undefined {
    const unique = plan.flatUniformPlan?.uniqueUniformNodes;
    if (unique === undefined || unique.length === 0) return undefined;
    const out: TrackedUniformNode[] = new Array(unique.length);
    for (let i = 0; i < unique.length; i++) {
      const spec = unique[i];
      if (spec === undefined) continue;
      const existing = this.trackedUniformNodesByNode.get(spec.node);
      if (existing !== undefined && existing.valueKind === spec.valueKind) {
        if (existing.lastPolledEpoch !== this.frameEpoch) {
          pollTrackedUniformNode(existing, this.frameEpoch);
        }
        out[i] = existing;
      } else {
        const created = createTrackedUniformNode(spec.node, spec.valueKind);
        created.lastPolledEpoch = this.frameEpoch;
        created.lastChangedEpoch = this.frameEpoch;
        if (existing === undefined) {
          this.trackedUniformNodesByNode.set(spec.node, created);
        }
        out[i] = created;
      }
    }
    return out;
  }

  private waveEMaterialBindingsMatch(
    existing: DirectMaterialEntry,
    material: ThreeMaterialLike,
    geometry: BufferGeometry | undefined,
  ): boolean {
    if (existing.waveESignature === undefined) return true;
    return (
      computeWaveEMaterialSignature(this.extMaterialHost, material, geometry) ===
        existing.waveESignature &&
      (existing.waveETexRefs?.every(
        (texture, index) =>
          texture === undefined || texture.version === existing.waveETexVers?.[index],
      ) ??
        true)
    );
  }

  private syncBoundTextures(existing: DirectMaterialEntry, material: ThreeMaterialLike): boolean {
    if (!materialTextureSourcesMatch(existing.textures, material)) return false;
    const list = existing.boundTextures;
    if (list === undefined) return true;
    const extChanged = existing.lastExternalTexVer !== this.externalTexVersion;
    for (let i = 0; i < list.length; i++) {
      const bt = list[i];
      if (bt === undefined) continue;
      if (!matchesBoundTextureReference(bt)) return false;
      if (bt.envSrc !== undefined) {
        if (bt.tex.version !== bt.version || (extChanged && !this.envCubemaps.has(bt.envSrc))) {
          return false;
        }
        continue;
      }
      const tex = bt.tex;
      if (bt.isPrimaryMap && (tex.flipY === true) !== bt.flipY) {
        return false;
      }
      if (
        existing.tslAuxTexDefaultOnly === true &&
        ((tex.flipY === true) !== bt.flipY || !isDefaultTextureUvTransform(tex))
      ) {
        existing.tslAuxTexDefaultOnly = false;
      }
      if (extChanged) {
        const cached = this.textures.get(tex);
        if ((cached?.gpuGeneration ?? 0) !== bt.gpuGen) return false;
      }
      if (tex.version !== bt.version) {
        if (!this.refreshBoundTexture(tex, bt.gpuGen)) return false;
        bt.version = tex.version;
      }
    }
    return true;
  }

  private refreshBoundTexture(tex: Texture, gpuGeneration: number): boolean {
    const uploaded = this.ensureTexture(tex);
    return uploaded?.version === tex.version && uploaded.gpuGeneration === gpuGeneration;
  }

  private static materialVariantSlot(
    skinned: boolean,
    mirrored: boolean,
    cullOverride?: 'back' | 'front',
  ): number {
    const cullIdx = cullOverride === undefined ? 0 : cullOverride === 'back' ? 1 : 2;
    return (cullIdx << 2) | (skinned ? 2 : 0) | (mirrored ? 1 : 0);
  }

  private getTslGeoMaterialCache(
    skinned: boolean,
    geometry: BufferGeometry,
    mirrored = false,
    cullOverride?: 'back' | 'front',
  ): WeakMap<Material, DirectMaterialEntry> {
    const slot = ThreeDirectAssetCache.materialVariantSlot(skinned, mirrored, cullOverride);
    let byGeo = this.tslMaterialsByGeo[slot];
    if (byGeo === undefined) {
      byGeo = new WeakMap<BufferGeometry, WeakMap<Material, DirectMaterialEntry>>();
      this.tslMaterialsByGeo[slot] = byGeo;
    }
    let map = byGeo.get(geometry);
    if (map === undefined) {
      map = new WeakMap<Material, DirectMaterialEntry>();
      byGeo.set(geometry, map);
    }
    return map;
  }

  private selectMaterialCache(
    material: Material,
    skinned: boolean,
    primitiveTopology: KernelPrimitiveTopology,
    geometry?: BufferGeometry,
    mirrored = false,
    cullOverride?: 'back' | 'front',
  ): WeakMap<Material, DirectMaterialEntry> {
    if (primitiveTopology !== 'triangle-list') {
      let map = this.primitiveMaterials.get(primitiveTopology);
      if (map === undefined) {
        map = new WeakMap<Material, DirectMaterialEntry>();
        this.primitiveMaterials.set(primitiveTopology, map);
      }
      return map;
    }
    if (geometry !== undefined && hasAuthoredSurfaceNodes(material)) {
      if (this.tslPerGeoMaterials.has(material)) {
        return this.getTslGeoMaterialCache(skinned, geometry, mirrored, cullOverride);
      }
      const slot = ThreeDirectAssetCache.materialVariantSlot(skinned, mirrored, cullOverride);
      let bySig = this.tslMaterialsByAttr[slot];
      if (bySig === undefined) {
        bySig = new Map<number, WeakMap<Material, DirectMaterialEntry>>();
        this.tslMaterialsByAttr[slot] = bySig;
      }
      const sigId = this.getGeometryAttrSignatureId(geometry);
      let map = bySig.get(sigId);
      if (map === undefined) {
        map = new WeakMap<Material, DirectMaterialEntry>();
        bySig.set(sigId, map);
      }
      return map;
    }
    if (
      geometry !== undefined &&
      (this.tslPerGeoMaterials.has(material) ||
        resolveMultiUvSecondaryAttrName(material as ThreeMaterialLike, geometry) !== undefined ||
        hasWaveESecondaryUvChannel(material as ThreeMaterialLike, geometry) ||
        needsExtraTangentBinding(material as ThreeMaterialLike, geometry))
    ) {
      return this.getTslGeoMaterialCache(skinned, geometry, mirrored, cullOverride);
    }
    if (cullOverride !== undefined) {
      const slot = ThreeDirectAssetCache.materialVariantSlot(skinned, mirrored, cullOverride);
      let map = this.cullOverrideMaterials[slot];
      if (map === undefined) {
        map = new WeakMap<Material, DirectMaterialEntry>();
        this.cullOverrideMaterials[slot] = map;
      }
      return map;
    }
    if (mirrored) return skinned ? this.mirroredSkinnedMaterials : this.mirroredMaterials;
    return skinned ? this.skinnedMaterials : this.materials;
  }

  /**
   * Classifies a cached material entry into 3 tiers for the static-retention contract:
   * - `1`: static-safe (any bound `DataTexture` / `CanvasTexture` is recorded in
   *        `entry.staticMonitoredTextures` and checked via O(1) `.version` compare).
   * - `2`: uniform-only dynamic (`uniform-node` / `frame-time` / `camera-matrix` readers only;
   *        refreshed via fast extra-param packing without full material validation).
   * - `3`: full dynamic (viewport depth/color, lightsOverride, reflectors, storage buffers,
   *        `updateNodes`, or always-dynamic textures like `VideoTexture` / `RenderTargetTexture`).
   *
   * Note: `object-ref` readers write per-object `instanceParams` (not material `extraParams`) and
   * therefore do NOT make a material dynamic.
   */
  classifyStaticMaterial(entry: DirectMaterialEntry, material: Material): 1 | 2 | 3 {
    const cached = entry.staticDynamicFlag;
    if (cached === 1 || cached === 2 || cached === 3) return cached;
    let tier: 1 | 2 | 3 = 1;
    let monitored: { readonly tex: Texture; version: number; gpuGen: number }[] | undefined;

    const inspectTex = (tex: Texture | null | undefined): void => {
      if (tex == null) return;
      if (isAlwaysDynamicTexture(tex)) {
        tier = 3;
        return;
      }
      if (isVersionTrackedDynamicTexture(tex)) {
        monitored = pushMonitoredTexture(
          monitored,
          tex,
          this.textures.get(tex)?.gpuGeneration ?? 0,
        );
      }
    };

    const plan = entry.tslPlan;
    if (plan !== undefined) {
      tier = classifyStaticTslPlan(plan);
      const tslTexRefs = entry.tslTexRefs;
      if (tslTexRefs !== undefined) {
        for (let i = 0; i < tslTexRefs.length; i++) {
          inspectTex(tslTexRefs[i]);
        }
      }
    }

    const m = material as ThreeMaterialLike;
    inspectTex(m.map);
    inspectTex(m.emissiveMap);
    inspectTex(m.roughnessMap);
    inspectTex(m.metalnessMap);
    inspectTex(m.normalMap);
    inspectTex(m.aoMap);
    inspectTex(m.alphaMap);
    inspectTex(m.bumpMap);
    inspectTex(m.lightMap);
    inspectTex(m.envMap);
    inspectTex(m.clearcoatMap);
    inspectTex(m.matcap);
    inspectTex(m.specularIntensityMap);

    entry.staticMonitoredTextures = monitored;
    entry.staticDynamicFlag = tier;
    return tier;
  }

  /**
   * Returns true if the material has dynamic uniforms or always-dynamic textures (tier 2 or 3).
   */
  isDynamicMaterialEntry(entry: DirectMaterialEntry, material: Material): boolean {
    return this.classifyStaticMaterial(entry, material) !== 1;
  }

  hasMonitoredTextureChanged(entry: DirectMaterialEntry): boolean {
    const list = entry.staticMonitoredTextures;
    if (list === undefined) return false;
    for (let i = 0; i < list.length; i++) {
      const mt = list[i];
      if (mt === undefined || mt.tex.version === mt.version) continue;
      const synced = this.ensureTexture(mt.tex);
      if (
        synced === undefined ||
        synced.version !== mt.tex.version ||
        synced.gpuGeneration !== mt.gpuGen
      ) {
        return true;
      }
      mt.version = mt.tex.version;
    }
    return false;
  }

  syncMonitoredTextureVersions(entry: DirectMaterialEntry): void {
    const list = entry.staticMonitoredTextures;
    if (list === undefined) return;
    for (let i = 0; i < list.length; i++) {
      const mt = list[i];
      if (mt !== undefined) {
        mt.version = mt.tex.version;
        mt.gpuGen = this.textures.get(mt.tex)?.gpuGeneration ?? 0;
      }
    }
  }

  /**
   * Fast per-frame uniform refresh for tier-2 static materials (`uniform-node` / `frame-time` /
   * `camera-matrix` only). Uses the scene-level deduplicated `UniformNode` table so shared
   * uniforms are polled at most once per frame across all static and dynamic materials.
   */
  refreshUniformOnlyStaticMaterial(entry: DirectMaterialEntry, material: Material): boolean {
    if (entry.lastCheckedEpoch === -1) return false;
    if (entry.lastMaterialVersion !== material.version) return false;
    if (entry.lastExternalTexVer !== this.externalTexVersion) return false;
    if (this.hasMonitoredTextureChanged(entry)) return false;
    if (entry.lastCheckedEpoch === this.frameEpoch) return true;
    const plan = entry.tslPlan;
    const extra = entry.tslExtraParams;
    if (plan === undefined || extra === undefined) return false;
    const tslState = this.syncTslExtraParams(entry, material, plan, true);
    if (tslState === 'dirty-params' && !this.renderer.updateMaterialExtraParams(entry.key, extra)) {
      return false;
    }
    entry.lastCheckedEpoch = this.frameEpoch;
    return true;
  }

  private tryHitStaticMaterialFastPath(
    existing: DirectMaterialEntry,
    material: Material,
    geometry?: BufferGeometry,
    meshEntry?: DirectMeshEntry,
  ): DirectMaterialEntry | undefined {
    if (!hasAnyStaticMaterials()) return undefined;
    const staticMeta = getStaticMaterialMeta(material);
    if (staticMeta === undefined || !staticMeta.isStatic || staticMeta.dirty) return undefined;
    if (existing.lastMaterialVersion !== material.version) return undefined;
    if (existing.lastExternalTexVer !== this.externalTexVersion) return undefined;
    const tier = this.classifyStaticMaterial(existing, material);
    if (tier === 3) return undefined;
    if (this.hasMonitoredTextureChanged(existing)) return undefined;
    if (existing.tslPlan !== undefined && existing.tslAttrSigId !== undefined) {
      const sigId = this.getGeometryAttrSignatureId(geometry, meshEntry);
      if (sigId !== existing.tslAttrSigId) return undefined;
    }
    if (tier === 2 && !this.refreshUniformOnlyStaticMaterial(existing, material)) {
      return undefined;
    }
    this.auditStaticFastPath(existing, material, staticMeta);
    existing.lastCheckedEpoch = this.frameEpoch;
    return existing;
  }

  private auditStaticFastPath(
    existing: DirectMaterialEntry,
    material: Material,
    staticMeta: StaticMaterialMeta,
  ): void {
    const auditMode = getStaticAuditMode();
    if (auditMode !== 'off' && existing.lastCheckedEpoch !== this.frameEpoch) {
      if (staticMeta.auditSnapshot === undefined) {
        staticMeta.auditSnapshot = captureStaticMaterialAuditSnapshot(material);
      } else if (auditMode === 'strict') {
        const detail = checkStaticMaterialAuditSnapshot(material, staticMeta.auditSnapshot);
        if (detail !== undefined) reportStaticAuditViolation(detail);
      } else {
        const idx = this.staticMatAuditSeen++;
        if (
          idx >= this.staticMatAuditCursor &&
          this.staticMatAuditChecked < getStaticAuditSampleBudget()
        ) {
          this.staticMatAuditChecked += 1;
          const detail = checkStaticMaterialAuditSnapshot(material, staticMeta.auditSnapshot);
          if (detail !== undefined) reportStaticAuditViolation(detail);
        }
      }
    }
  }

  private finalizeStaticMaterialValidated(
    material: Material,
    entry: DirectMaterialEntry | undefined,
  ): DirectMaterialEntry | undefined {
    if (entry !== undefined) {
      this.syncMonitoredTextureVersions(entry);
      if (hasAnyStaticMaterials()) {
        const staticMeta = getStaticMaterialMeta(material);
        if (staticMeta?.isStatic && staticMeta.dirty) {
          entry.staticDynamicFlag = undefined;
          entry.staticMonitoredTextures = undefined;
          staticMeta.dirty = false;
          staticMeta.auditSnapshot =
            getStaticAuditMode() !== 'off'
              ? captureStaticMaterialAuditSnapshot(material)
              : undefined;
        }
      }
    }
    return entry;
  }

  /**
   * Revalidates a caller-cached `DirectMaterialEntry` (same material, geometry, and mirrored flag)
   * without repeating `selectMaterialCache` WeakMap/Map lookups. Falls back to `ensureMaterial`
   * whenever the entry was evicted, its geometry attribute signature changed, or reuse fails.
   */
  validateCachedMaterialEntry(
    existing: DirectMaterialEntry,
    material: Material,
    skinned: boolean,
    primitiveTopology: KernelPrimitiveTopology = 'triangle-list',
    geometry?: BufferGeometry,
    mirrored = false,
    cullOverride?: 'back' | 'front',
    meshEntry?: DirectMeshEntry,
  ): DirectMaterialEntry | undefined {
    if (existing.lastCheckedEpoch === -1) {
      return this.ensureMaterial(
        material,
        skinned,
        primitiveTopology,
        geometry,
        mirrored,
        cullOverride,
      );
    }
    const staticHit = this.tryHitStaticMaterialFastPath(existing, material, geometry, meshEntry);
    if (staticHit !== undefined) return staticHit;
    if (existing.tslPlan !== undefined && existing.tslAttrSigId !== undefined) {
      const sigId = this.getGeometryAttrSignatureId(geometry, meshEntry);
      if (sigId !== existing.tslAttrSigId) {
        return this.ensureMaterial(
          material,
          skinned,
          primitiveTopology,
          geometry,
          mirrored,
          cullOverride,
        );
      }
    }
    if (
      existing.lastCheckedEpoch === this.frameEpoch &&
      existing.lastExternalTexVer === this.externalTexVersion &&
      existing.lastMaterialVersion === material.version
    ) {
      this.ensureViewportDepthBound(existing.tslPlan);
      this.lightsOverride.recordActive(material, existing.tslPlan);
      return existing;
    }
    const m = material as ThreeMaterialLike;
    const reused = this.tryReuseExistingMaterial(
      existing,
      material,
      m,
      skinned,
      primitiveTopology,
      geometry,
      mirrored,
      cullOverride,
    );
    if (reused !== undefined) return this.finalizeStaticMaterialValidated(material, reused);
    return this.finalizeStaticMaterialValidated(
      material,
      this.ensureMaterial(material, skinned, primitiveTopology, geometry, mirrored, cullOverride),
    );
  }

  private auditMaterialContract(
    existing: DirectMaterialEntry,
    material: Material,
    m: ThreeMaterialLike,
    skinned: boolean,
    primitiveTopology: KernelPrimitiveTopology,
    mirrored: boolean,
    cullOverride: 'back' | 'front' | undefined,
  ): boolean {
    const reasons: string[] = [];
    collectUnboundMaterialTextures(existing.textures, m, reasons);
    if (
      !existingMaterialStructureMatches(
        existing,
        m,
        skinned,
        undefined,
        mirrored,
        cullOverride,
        this.preserveOpaqueAlpha,
      )
    ) {
      if (existing.rawSide !== m.side) reasons.push(`side (${existing.rawSide} -> ${m.side})`);
      if (existing.rawShadowSide !== m.shadowSide) {
        reasons.push(`shadowSide (${String(existing.rawShadowSide)} -> ${String(m.shadowSide)})`);
      }
      if (existing.depthWrite !== m.depthWrite) {
        reasons.push(`depthWrite (${existing.depthWrite} -> ${m.depthWrite})`);
      }
      if (existing.depthTest !== m.depthTest) {
        reasons.push(`depthTest (${existing.depthTest} -> ${m.depthTest})`);
      }
      if (existing.transparent !== (m.transparent === true)) {
        reasons.push(`transparent (${existing.transparent} -> ${m.transparent === true})`);
      }
      if (existing.alphaCutoff > 0 !== m.alphaTest > 0) {
        reasons.push(`alphaTest>0 (${existing.alphaCutoff > 0} -> ${m.alphaTest > 0})`);
      }
      if (reasons.length === 0) reasons.push('pipeline/blend/stencil/aux-map structure changed');
    }
    collectTslContractChanges(existing, material, primitiveTopology, reasons);
    if (reasons.length === 0) return true;
    const owner = describeThreeOwner(material);
    const reasonText = reasons.join(', ');
    const detail = `material "${owner}" (version=${material.version}) mutated [${reasonText}] without material.needsUpdate = true`;
    reportMaterialContractAuditViolation(`mat:${material.id}:${reasonText}`, detail);
    this.ledger?.record({
      severity: 'degraded',
      subsystem: 'material-prop',
      code: 'material-contract-violation',
      detail,
      owner,
    });
    return false;
  }

  private validateMaterialMap(material: ThreeMaterialLike): void {
    const map = material.map;
    if (
      map != null &&
      ((map as { readonly isFramebufferTexture?: boolean }).isFramebufferTexture === true ||
        map.isRenderTargetTexture === true)
    ) {
      validateDirectSampledTextureContract(map, this.textures.get(map));
    }
  }

  private tryReuseExistingMaterial(
    existing: DirectMaterialEntry,
    material: Material,
    m: ThreeMaterialLike,
    skinned: boolean,
    primitiveTopology: KernelPrimitiveTopology,
    geometry: BufferGeometry | undefined,
    mirrored: boolean,
    cullOverride: 'back' | 'front' | undefined,
  ): DirectMaterialEntry | undefined {
    this.validateMaterialMap(m);
    if (
      existing.lastMaterialVersion !== material.version ||
      existing.skinned !== skinned ||
      existing.mirroredFrontFace !== mirrored ||
      existing.cullOverride !== cullOverride ||
      (existing.blendState !== undefined &&
        (this.preserveOpaqueAlpha
          ? canBlendReduceOpaqueAlpha(existing.blendState)
          : existing.blendKey.endsWith(':opaque-a')))
    ) {
      return undefined;
    }
    const structureMatches = isMaterialContractAuditStrict()
      ? this.auditMaterialContract(
          existing,
          material,
          m,
          skinned,
          primitiveTopology,
          mirrored,
          cullOverride,
        )
      : existingMaterialStructureMatches(
          existing,
          m,
          skinned,
          undefined,
          mirrored,
          cullOverride,
          this.preserveOpaqueAlpha,
        );
    if (!structureMatches) return undefined;
    if (
      !this.syncBoundTextures(existing, m) ||
      !this.waveEMaterialBindingsMatch(existing, m, geometry) ||
      !tslMaterialRootsMatch(existing, material, primitiveTopology)
    ) {
      return undefined;
    }
    const tslPlan = existing.tslPlan;
    let tslState: 'incompatible' | 'clean' | 'dirty-params' = 'clean';
    if (tslPlan !== undefined) {
      if (needsTslReuseCheck(existing, tslPlan)) {
        tslState = this.checkTslReuseState(existing, material, geometry);
        if (tslState === 'incompatible') return undefined;
      }
    }
    existing.uvChannel = computeMaterialUvChannelFast(m);
    existing.twoPassDoubleSide =
      m.side === DoubleSide && existing.transparent && m.forceSinglePass !== true;
    existing.lastExternalTexVer = this.externalTexVersion;
    existing.lastCheckedEpoch = this.frameEpoch;
    this.syncReusedMaterialParams(
      existing,
      m,
      tslState,
      skinned,
      primitiveTopology,
      mirrored,
      cullOverride,
    );
    this.syncMonitoredTextureVersions(existing);
    return existing;
  }

  private syncReusedMaterialParams(
    existing: DirectMaterialEntry,
    m: ThreeMaterialLike,
    tslState: 'clean' | 'dirty-params',
    skinned: boolean,
    primitiveTopology: KernelPrimitiveTopology,
    mirrored: boolean,
    cullOverride: 'back' | 'front' | undefined,
  ): void {
    if (!existingMaterialScalarsMatch(existing, m)) {
      const refreshTex = this.resolveEffectiveMaterialTextures(
        m,
        existing.textures,
        existing.tslTexRefs,
      );
      this.refreshMaterialScalars(
        existing,
        m,
        skinned,
        primitiveTopology,
        refreshTex,
        mirrored,
        cullOverride,
      );
    } else if (
      tslState === 'dirty-params' &&
      (existing.tslExtraParams === undefined ||
        !this.renderer.updateMaterialExtraParams(existing.key, existing.tslExtraParams))
    ) {
      const refreshTex = this.resolveEffectiveMaterialTextures(
        m,
        existing.textures,
        existing.tslTexRefs,
      );
      this.refreshMaterialScalars(
        existing,
        m,
        skinned,
        primitiveTopology,
        refreshTex,
        mirrored,
        cullOverride,
      );
    }
  }

  ensureMaterial(
    material: Material,
    skinned: boolean,
    primitiveTopology: KernelPrimitiveTopology = 'triangle-list',
    geometry?: BufferGeometry,
    mirrored = false,
    cullOverride?: 'back' | 'front',
  ): DirectMaterialEntry | undefined {
    const cache = this.selectMaterialCache(
      material,
      skinned,
      primitiveTopology,
      geometry,
      mirrored,
      cullOverride,
    );
    const existing = cache.get(material);
    if (existing !== undefined) {
      const staticHit = this.tryHitStaticMaterialFastPath(existing, material, geometry);
      if (staticHit !== undefined) return staticHit;
    }
    if (
      existing !== undefined &&
      existing.lastCheckedEpoch === this.frameEpoch &&
      existing.lastExternalTexVer === this.externalTexVersion &&
      existing.lastMaterialVersion === material.version
    ) {
      this.ensureViewportDepthBound(existing.tslPlan);
      this.lightsOverride.recordActive(material, existing.tslPlan);
      return existing;
    }

    const m = material as ThreeMaterialLike;
    if (existing !== undefined) {
      const reused = this.tryReuseExistingMaterial(
        existing,
        material,
        m,
        skinned,
        primitiveTopology,
        geometry,
        mirrored,
        cullOverride,
      );
      if (reused !== undefined) return this.finalizeStaticMaterialValidated(material, reused);
    }

    return this.finalizeStaticMaterialValidated(
      material,
      this.registerNewMaterialEntry(
        m,
        skinned,
        primitiveTopology,
        this.resolveMaterialTextures(m),
        cache,
        existing,
        geometry,
        mirrored,
        cullOverride,
      ),
    );
  }

  private ensureStorageBuffer(attr: ThreeStorageAttributeLike): BufferId | undefined {
    const assets = this.kernelAssets;
    const arr = attr.array;
    if (assets === undefined || arr === undefined || arr.byteLength === 0) return undefined;
    const existing = this.storageBuffers.get(attr);
    if (existing !== undefined && existing.lastCheckedEpoch === this.frameEpoch) {
      return existing.bufferId;
    }
    const ver = attr.version ?? 0;
    const byteLen = arr.byteLength;
    if (existing !== undefined && existing.byteLength === byteLen) {
      if (existing.version !== ver) {
        this.uploadStorageBufferDelta(assets, existing.bufferId, attr, arr);
        existing.version = ver;
      }
      existing.lastCheckedEpoch = this.frameEpoch;
      return existing.bufferId;
    }
    const allocSize = Math.max(16, (byteLen + 3) & ~3);
    const fullBytes = new Uint8Array(arr.buffer, arr.byteOffset, byteLen);
    const created = assets.createBuffer(
      { size: allocSize, usage: GPU_BUF_STORAGE | GPU_BUF_COPY_DST, label: 'three.tsl.storage' },
      fullBytes,
    );
    if (!created.ok) return existing?.bufferId;
    if (existing !== undefined) {
      assets.destroyBuffer(existing.bufferId);
    }
    attr.clearUpdateRanges?.();
    this.storageBuffers.set(attr, {
      bufferId: created.value,
      byteLength: byteLen,
      version: ver,
      lastCheckedEpoch: this.frameEpoch,
    });
    this.trackGcResource(attr, 'storage-buf', { kind: 'buffer', bufferId: created.value });
    return created.value;
  }

  private uploadStorageBufferDelta(
    assets: KernelAssetApi,
    bufferId: BufferId,
    attr: ThreeStorageAttributeLike,
    arr: ArrayBufferView,
  ): void {
    const ranges = attr.updateRanges;
    if (ranges !== undefined && ranges.length > 0) {
      const bpe = (arr as { readonly BYTES_PER_ELEMENT?: number }).BYTES_PER_ELEMENT ?? 1;
      for (let i = 0; i < ranges.length; i++) {
        const r = ranges[i] as { readonly start: number; readonly count: number };
        if (r.count <= 0) continue;
        const startByte = Math.max(0, (r.start * bpe) & ~3);
        const endByte = Math.min(arr.byteLength, ((r.start + r.count) * bpe + 3) & ~3);
        if (endByte <= startByte) continue;
        const slice = new Uint8Array(arr.buffer, arr.byteOffset + startByte, endByte - startByte);
        assets.writeBuffer(bufferId, startByte, slice);
      }
      attr.clearUpdateRanges?.();
      return;
    }
    assets.writeBuffer(bufferId, 0, new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength));
  }

  private ensureCustomAttrBuffer(
    geometry: BufferGeometry | undefined,
    binding: DirectCustomAttrBinding,
  ): BufferId | undefined {
    const assets = this.kernelAssets;
    if (assets === undefined) return undefined;
    const ownerKey: object = geometry ?? binding;
    const slots = binding.slots;
    let cacheKey = this.customAttrKeyCache.get(binding);
    if (cacheKey === undefined) {
      cacheKey = slots.map((s) => s.name).join('|');
      this.customAttrKeyCache.set(binding, cacheKey);
    }
    let byKey = this.customAttrBuffers.get(ownerKey);
    if (byKey === undefined) {
      byKey = new Map();
      this.customAttrBuffers.set(ownerKey, byKey);
    }
    const existing = byKey.get(cacheKey);
    if (existing !== undefined && existing.lastCheckedEpoch === this.frameEpoch) {
      return existing.bufferId;
    }
    if (existing !== undefined) {
      const changed = computeCustomAttrsVersions(geometry, slots, existing.versions);
      if (!changed) {
        existing.lastCheckedEpoch = this.frameEpoch;
        return existing.bufferId;
      }
      const packed = this.packCustomAttrsScratch(geometry, slots);
      const byteLen = packed.floatCount * 4;
      if (byteLen <= existing.byteLength) {
        assets.writeBuffer(
          existing.bufferId,
          0,
          new Uint8Array(packed.data.buffer, packed.data.byteOffset, byteLen),
        );
        existing.lastCheckedEpoch = this.frameEpoch;
        if (geometry !== undefined) {
          for (const slot of slots) {
            invokeAttrUploadCallback(
              geometry.getAttribute(slot.name) as ThreeAttribute | undefined,
            );
          }
        }
        return existing.bufferId;
      }
      assets.destroyBuffer(existing.bufferId);
    }
    const versions: number[] = [];
    computeCustomAttrsVersions(geometry, slots, versions);
    const packed = this.packCustomAttrsScratch(geometry, slots);
    const byteLen = Math.max(16, packed.floatCount * 4);
    const created = assets.createBuffer(
      { size: byteLen, usage: GPU_BUF_STORAGE | GPU_BUF_COPY_DST, label: 'three.tsl.custom-attrs' },
      new Uint8Array(packed.data.buffer, packed.data.byteOffset, packed.floatCount * 4),
    );
    if (!created.ok) return existing?.bufferId;
    byKey.set(cacheKey, {
      bufferId: created.value,
      byteLength: byteLen,
      slotNames: slots.map((s) => s.name),
      versions,
      lastCheckedEpoch: this.frameEpoch,
    });
    this.trackGcResource(ownerKey, `custom-attr:${cacheKey}`, {
      kind: 'buffer',
      bufferId: created.value,
    });
    if (geometry !== undefined) {
      this.bindGeometryDispose(geometry);
      for (const slot of slots) {
        invokeAttrUploadCallback(geometry.getAttribute(slot.name) as ThreeAttribute | undefined);
      }
    }
    return created.value;
  }

  private buildTslCustomBindings(
    plan: DirectNodeSurfacePlan,
    effectiveTextures: MaterialTextures,
    tslSlots: readonly (Texture | undefined)[],
    samplerKey: string | undefined,
    geometry?: BufferGeometry,
  ): {
    readonly customBindings?: readonly KernelStandardMaterialCustomBinding[] | undefined;
    readonly storageIds?: readonly (BufferId | undefined)[] | undefined;
  } {
    if (plan.customMaterialLayout === undefined) return {};
    const out: KernelStandardMaterialCustomBinding[] = [
      { binding: 1, kind: 'texture', textureKey: effectiveTextures.mapTex?.key },
      { binding: 2, kind: 'sampler', samplerKey },
      { binding: 3, kind: 'texture', textureKey: effectiveTextures.normTex?.key },
      { binding: 4, kind: 'texture', textureKey: effectiveTextures.mrTex?.key },
      { binding: 5, kind: 'texture', textureKey: effectiveTextures.emTex?.key },
      { binding: 6, kind: 'texture', textureKey: effectiveTextures.aoTex?.key },
    ];
    for (let i = 0; i < plan.textureBindings.length; i++) {
      const tb = plan.textureBindings[i];
      if (tb === undefined || tb.slot < 5) continue;
      const entry = this.materialTexture(tslSlots[tb.slot]);
      out.push({
        binding: tb.group1Binding,
        kind: 'texture',
        textureKey: entry?.key,
        ...(tb.wgslType === 'texture_cube<f32>' ? { cubeView: true } : {}),
      });
    }
    if (plan.extraSamplerBindings !== undefined) {
      for (let i = 0; i < plan.extraSamplerBindings.length; i++) {
        const sb = plan.extraSamplerBindings[i];
        if (sb === undefined) continue;
        const smpTex = sb.texSlot >= 0 ? tslSlots[sb.texSlot] : undefined;
        out.push({
          binding: sb.group1Binding,
          kind: 'sampler',
          samplerKey: this.ensureSamplerKeyForTexture(smpTex),
        });
      }
    }
    const storageIds: (BufferId | undefined)[] = [];
    for (let i = 0; i < plan.storageBindings.length; i++) {
      const sb = plan.storageBindings[i];
      if (sb === undefined) continue;
      const bufferId = this.ensureStorageBuffer(sb.attribute);
      storageIds.push(bufferId);
      out.push({
        binding: sb.group1Binding,
        kind: 'buffer',
        ...(bufferId === undefined ? {} : { bufferId }),
      });
    }
    if (plan.customInstAttrBinding !== undefined) {
      const bufferId = this.ensureCustomAttrBuffer(geometry, plan.customInstAttrBinding);
      storageIds.push(bufferId);
      out.push({
        binding: plan.customInstAttrBinding.group1Binding,
        kind: 'buffer',
        ...(bufferId === undefined ? {} : { bufferId }),
      });
    }
    if (plan.customVertAttrBinding !== undefined) {
      const bufferId = this.ensureCustomAttrBuffer(geometry, plan.customVertAttrBinding);
      storageIds.push(bufferId);
      out.push({
        binding: plan.customVertAttrBinding.group1Binding,
        kind: 'buffer',
        ...(bufferId === undefined ? {} : { bufferId }),
      });
    }
    return { customBindings: out, storageIds };
  }

  private tslStorageBuffersUnchanged(
    existing: DirectMaterialEntry,
    geometry?: BufferGeometry,
  ): boolean {
    const plan = existing.tslPlan;
    if (plan === undefined) return true;
    const hasCustomAttrs =
      plan.customInstAttrBinding !== undefined || plan.customVertAttrBinding !== undefined;
    if (plan.storageBindings.length === 0 && !hasCustomAttrs) return true;
    const prev = existing.tslStorageIds;
    let idx = 0;
    for (let i = 0; i < plan.storageBindings.length; i++) {
      const sb = plan.storageBindings[i];
      if (sb === undefined) continue;
      const nextId = this.ensureStorageBuffer(sb.attribute);
      if (prev === undefined || prev[idx++] !== nextId) return false;
    }
    const effectiveGeo = geometry ?? existing.tslCustomAttrGeometry;
    if (plan.customInstAttrBinding !== undefined) {
      const nextId = this.ensureCustomAttrBuffer(effectiveGeo, plan.customInstAttrBinding);
      if (prev === undefined || prev[idx++] !== nextId) return false;
    }
    if (plan.customVertAttrBinding !== undefined) {
      const nextId = this.ensureCustomAttrBuffer(effectiveGeo, plan.customVertAttrBinding);
      if (prev === undefined || prev[idx++] !== nextId) return false;
    }
    return true;
  }

  private lookupOrPrepareTslPlan(
    material: Material,
    skinned: boolean,
    attrSig: string,
    geometry: BufferGeometry | undefined,
  ): DirectNodeSurfacePlan | undefined {
    const planKey = `${skinned ? 's' : 'r'}:${attrSig}`;
    let bySig = this.tslPlanCache.get(material);
    const cached = bySig?.get(planKey);
    if (cached !== undefined && surfaceRootsMatchSnapshot(material, cached.rootsSnapshot)) {
      this.ensureViewportDepthBound(cached);
      return cached;
    }
    const plan = prepareDirectNodeSurface(material, skinned, this.ledger, geometry);
    if (plan !== undefined) {
      this.ensureViewportDepthBound(plan);
      if (bySig === undefined) {
        bySig = new Map();
        this.tslPlanCache.set(material, bySig);
      }
      bySig.set(planKey, plan);
    }
    return plan;
  }

  private registerTslShadowShaderIfNeeded(
    material: Material,
    skinned: boolean,
    plan: DirectNodeSurfacePlan,
    props?: ExtractedMaterialProps,
  ): string | undefined {
    if (plan.shadowShaderKey === undefined || plan.shadowWgsl === undefined) {
      return undefined;
    }
    const matProps =
      props ?? extractMaterialProps(material, false, undefined, this.preserveOpaqueAlpha);
    const mNode = material as { readonly positionNode?: unknown; readonly vertexNode?: unknown };
    const isFragCutoutOnly =
      plan.shadowHasFragment === true && mNode.positionNode == null && mNode.vertexNode == null;

    const shCol =
      isFragCutoutOnly && material.shadowSide === null
        ? matProps.cullMode
        : matProps.shadowCullMode;
    const shadowKey = `${plan.shadowShaderKey}:${shCol}`;
    if (this.registeredTslShaders.has(shadowKey)) return shadowKey;
    const shReg = this.renderer.registerCustomShader(shadowKey, plan.shadowWgsl, {
      skinned,
      colorFormats: [],
      cullMode: shCol,
      vertexEntryPoint: 'vs_shadow',
      ...(plan.shadowHasFragment === true ? { fragmentEntryPoint: 'fs_shadow' } : {}),
      ...(plan.customMaterialLayout === undefined
        ? {}
        : { customMaterialLayout: plan.customMaterialLayout }),
      label: shadowKey,
    });
    if (!shReg.ok) return undefined;
    this.registeredTslShaders.add(shadowKey);
    return shadowKey;
  }

  private registerTslPlanShaders(
    plan: DirectNodeSurfacePlan,
    skinned: boolean,
    material: Material,
    props?: ExtractedMaterialProps,
  ): { readonly shaderKey: string; readonly shadowShaderKey?: string | undefined } | undefined {
    const suffix = props !== undefined ? pipelineStateShaderSuffix(props) : '';
    const shaderKey = suffix.length > 0 ? `${plan.shaderKey}${suffix}` : plan.shaderKey;
    if (!this.registeredTslShaders.has(shaderKey)) {
      const reg = this.renderer.registerCustomShader(shaderKey, plan.wgsl, {
        skinned,
        ...(plan.customMaterialLayout === undefined
          ? {}
          : { customMaterialLayout: plan.customMaterialLayout }),
        ...(props?.blendState === undefined ? {} : { blendState: props.blendState }),
        ...(props?.alphaToCoverage ? { alphaToCoverage: true } : {}),
        ...(props?.colorWrite === false ? { colorWrite: false } : {}),
        ...(props?.depthStencil === undefined ? {} : { depthStencil: props.depthStencil }),
        label: shaderKey,
      });
      if (!reg.ok) {
        this.ledger?.record({
          severity: 'dropped',
          subsystem: 'tsl-material',
          code: 'tsl-shader-register-failed',
          detail: reg.error.message,
          owner: describeThreeOwner(material),
        });
        return undefined;
      }
      this.registeredTslShaders.add(shaderKey);
    }
    const shadowShaderKey = this.registerTslShadowShaderIfNeeded(material, skinned, plan, props);
    registerTslGBufferShaderIfNeeded(
      this.renderer,
      this.registeredTslShaders,
      skinned,
      plan,
      props,
    );
    return { shaderKey, ...(shadowShaderKey === undefined ? {} : { shadowShaderKey }) };
  }

  /**
   * Warm shader/TSL compilation for a detached material without uploading any GPU textures,
   * meshes, or material uniform buffers into VRAM. Used by `warmSubtreeAssets` so background
   * streaming eliminates shader-compilation hitches without pre-uploading off-scene assets.
   */
  warmMaterialShadersOnly(
    material: Material,
    skinned: boolean,
    primitiveTopology: KernelPrimitiveTopology = 'triangle-list',
    geometry?: BufferGeometry,
  ): DirectNodeSurfacePlan | undefined {
    if (primitiveTopology !== 'triangle-list' || !this.renderer.supportsScene4Bgl) {
      return undefined;
    }
    const m = material as ThreeMaterialLike;
    const props = extractMaterialProps(m, false, undefined, this.preserveOpaqueAlpha);
    if (hasAuthoredSurfaceNodes(m)) {
      const attrSig = this.getGeometryAttrSignature(geometry);
      const plan = this.lookupOrPrepareTslPlan(material, skinned, attrSig, geometry);
      if (plan === undefined) return undefined;
      if (this.registerTslPlanShaders(plan, skinned, material, props) === undefined)
        return undefined;
      return plan;
    }
    warmNonTslMaterialShaders(this.extMaterialHost, m, props, skinned, primitiveTopology, geometry);
    return undefined;
  }

  private resolveTslMaterialSetup(
    material: Material,
    skinned: boolean,
    primitiveTopology: KernelPrimitiveTopology,
    props: ExtractedMaterialProps,
    existingPlan?: DirectNodeSurfacePlan,
    existingExtraParams?: Float32Array,
    geometry?: BufferGeometry,
  ):
    | {
        readonly plan: DirectNodeSurfacePlan;
        readonly shaderKey: string;
        readonly shadowShaderKey?: string | undefined;
        readonly extraParams: Float32Array;
        readonly tslTexRefs: readonly (Texture | undefined)[];
      }
    | undefined {
    if (
      primitiveTopology !== 'triangle-list' ||
      !this.renderer.supportsScene4Bgl ||
      !hasAuthoredSurfaceNodes(material)
    ) {
      return undefined;
    }
    const attrSig = this.getGeometryAttrSignature(geometry, true);
    const canReusePlan =
      existingPlan !== undefined &&
      existingPlan.attrSignature === attrSig &&
      surfaceRootsMatchSnapshot(material, existingPlan.rootsSnapshot);
    const plan = canReusePlan
      ? existingPlan
      : this.lookupOrPrepareTslPlan(material, skinned, attrSig, geometry);
    if (plan === undefined) return undefined;
    const registered = this.registerTslPlanShaders(plan, skinned, material, props);
    if (registered === undefined) return undefined;
    const extraParams =
      canReusePlan &&
      existingExtraParams !== undefined &&
      existingExtraParams.length === plan.extraVec4Count * 4
        ? existingExtraParams
        : new Float32Array(plan.extraVec4Count * 4);
    packDirectNodeSurfaceExtraParams(
      material,
      plan,
      this.elapsedSeconds,
      extraParams,
      this.activeCamera,
      this.viewportWidth,
      this.viewportHeight,
      this.viewportRect,
    );
    this.lightsOverride.packOverrideInto(material, plan, extraParams);
    const tslTexRefs = readDirectNodeSurfaceTextures(plan, material);
    return {
      plan,
      shaderKey: registered.shaderKey,
      ...(registered.shadowShaderKey === undefined
        ? {}
        : { shadowShaderKey: registered.shadowShaderKey }),
      extraParams,
      tslTexRefs,
    };
  }

  private resolveEffectiveMaterialTextures(
    m: ThreeMaterialLike,
    fallback: MaterialTextures,
    tslSlots: readonly (Texture | undefined)[] | undefined,
  ): MaterialTextures {
    if (tslSlots === undefined) return fallback;
    const mrRef = m.roughnessMap ?? m.metalnessMap;
    return {
      mapTex: this.materialTexture(tslSlots[0] ?? m.map),
      normTex: this.materialTexture(tslSlots[1] ?? m.normalMap),
      mrTex: this.materialTexture(tslSlots[2] ?? mrRef),
      emTex: this.materialTexture(tslSlots[3] ?? m.emissiveMap),
      aoTex: this.materialTexture(tslSlots[4] ?? m.aoMap),
    };
  }

  private pickPrimaryMaterialTexture(
    m: ThreeMaterialLike,
    tslSlots: readonly (Texture | undefined)[] | undefined,
    primarySamplerSlot?: number,
  ): Texture | null | undefined {
    if (
      primarySamplerSlot !== undefined &&
      primarySamplerSlot >= 0 &&
      tslSlots?.[primarySamplerSlot] !== undefined
    ) {
      return tslSlots[primarySamplerSlot];
    }
    if (tslSlots !== undefined) {
      for (let i = 0; i < tslSlots.length; i++) {
        if (tslSlots[i] !== undefined) return tslSlots[i];
      }
    }
    return primaryMaterialTexture(m);
  }

  private buildTslEntryFields(
    m: ThreeMaterialLike,
    primitiveTopology: KernelPrimitiveTopology,
    tsl:
      | {
          readonly plan: DirectNodeSurfacePlan;
          readonly shaderKey: string;
          readonly extraParams: Float32Array;
          readonly tslTexRefs: readonly (Texture | undefined)[];
        }
      | undefined,
    customBind:
      | {
          readonly customBindings?: readonly KernelStandardMaterialCustomBinding[] | undefined;
          readonly storageIds?: readonly (BufferId | undefined)[] | undefined;
        }
      | undefined,
    geometry?: BufferGeometry,
  ): Partial<DirectMaterialEntry> {
    if (tsl !== undefined) {
      const hasCustomAttrs =
        tsl.plan.customInstAttrBinding !== undefined ||
        tsl.plan.customVertAttrBinding !== undefined;
      const tslAuxTexDefaultOnly = allAuxiliaryTextureUvsAreDefault(
        tsl.plan.flatUniformPlan,
        tsl.tslTexRefs,
        m,
      );
      return {
        tslPlan: tsl.plan,
        tslAttrSigId: this.internAttrSignature(tsl.plan.attrSignature),
        tslShaderKey: tsl.shaderKey,
        tslExtraParams: tsl.extraParams,
        trackedUniformNodes: this.resolveTrackedUniformNodes(tsl.plan),
        lastTslUniformSyncEpoch: this.frameEpoch,
        lastPackedElapsedSeconds: this.elapsedSeconds,
        ...(tslAuxTexDefaultOnly ? { tslAuxTexDefaultOnly: true } : {}),
        tslTexRefs: tsl.tslTexRefs,
        ...(customBind?.storageIds === undefined ? {} : { tslStorageIds: customBind.storageIds }),
        ...(customBind?.customBindings === undefined
          ? {}
          : { tslCustomBindings: customBind.customBindings }),
        ...(hasCustomAttrs && geometry !== undefined ? { tslCustomAttrGeometry: geometry } : {}),
      };
    }
    if (primitiveTopology === 'triangle-list' && hasAuthoredSurfaceNodes(m)) {
      return { tslFailedRootsSnapshot: snapshotSurfaceRoots(m) };
    }
    return {};
  }

  private buildMaterialEntryRecord(
    key: string,
    materialId: DirectMaterialEntry['materialId'],
    m: ThreeMaterialLike,
    props: ExtractedMaterialProps,
    skinned: boolean,
    primitiveTopology: KernelPrimitiveTopology,
    samplerKey: string | undefined,
    textures: MaterialTextures,
    tsl: ReturnType<ThreeDirectAssetCache['resolveTslMaterialSetup']>,
    customBind: ReturnType<ThreeDirectAssetCache['buildTslCustomBindings']> | undefined,
    matEnv: DirectMatEnvSetupLike | undefined,
    geometry?: BufferGeometry,
    customShadowShaderKey?: string,
    cullOverride?: 'back' | 'front',
  ): DirectMaterialEntry {
    const rec = this.renderer.getMaterialRecord(key);
    const tslFields = this.buildTslEntryFields(m, primitiveTopology, tsl, customBind, geometry);
    const boundTextures = buildBoundMaterialTextures(
      m,
      textures,
      tsl?.plan,
      tsl?.tslTexRefs,
      matEnv,
      this.textures,
    );
    const entry: DirectMaterialEntry = {
      key,
      materialId,
      ...props,
      baseColor: [...props.baseColor],
      emissive: [...props.emissive],
      sheenColor: [...props.sheenColor],
      specularColor: [...props.specularColor],
      uvTransform: [...props.uvTransform],
      skinned,
      cullOverride,
      rawSide: m.side,
      rawShadowSide: m.shadowSide,
      lastMaterialVersion: m.version,
      queue: rec?.queue ?? (props.transparent ? 3000 : props.masked ? 2450 : 2000),
      samplerKey,
      canDiscard: rec?.canDiscard ?? (props.masked || props.alphaCutoff > 0 || props.alphaHash),
      tslCanDiscard:
        rec?.canDiscard === true && !props.masked && props.alphaCutoff <= 0 && !props.alphaHash,
      samplerId: samplerKey === undefined ? undefined : this.renderer.getSamplerId(samplerKey),
      textures,
      flipYMap: textures.mapTex?.source.flipY === true,
      lastExternalTexVer: this.externalTexVersion,
      ...(boundTextures === undefined ? {} : { boundTextures }),
      ...tslFields,
      ...(tsl?.plan.deferredGbufferShaderKey === undefined
        ? {}
        : { customDeferredGbufferShaderKey: tsl.plan.deferredGbufferShaderKey }),
      ...(tsl?.plan.screenShadowShaderKey === undefined
        ? {}
        : { customScreenShadowShaderKey: tsl.plan.screenShadowShaderKey }),
      ...(tsl?.plan.depthPrepassShaderKey === undefined
        ? {}
        : { customDepthPrepassShaderKey: tsl.plan.depthPrepassShaderKey }),
      ...(tsl?.plan.forwardOnlyInDeferred ? { forwardOnlyInDeferred: true } : {}),
      ...buildMatEnvEntryFields(matEnv),
      ...(customShadowShaderKey === undefined ? {} : { customShadowShaderKey }),
      lastCheckedEpoch: this.frameEpoch,
      cachedSetupEnvFn: undefined,
      cachedSetupEnvFlags: 0,
      uvSnapTex: null,
      uvSnapNums: undefined,
      matClassBits: computeMaterialClassBits(m, props),
      uvChannel: 0,
      twoPassDoubleSide: false,
      steadyBaseFlags: 0,
      steadySpecialMask: 0,
    };
    syncMaterialDerivedSteadyFields(entry, m);
    snapshotMaterialUvTransformInputs(entry, m);
    return entry;
  }

  private registerNewMaterialEntry(
    m: ThreeMaterialLike,
    skinned: boolean,
    primitiveTopology: KernelPrimitiveTopology,
    textures: MaterialTextures,
    cache: WeakMap<Material, DirectMaterialEntry>,
    existing: DirectMaterialEntry | undefined,
    geometry?: BufferGeometry,
    mirrored = false,
    cullOverride?: 'back' | 'front',
  ): DirectMaterialEntry | undefined {
    const props = extractMaterialProps(m, mirrored, cullOverride, this.preserveOpaqueAlpha);
    if (existing === undefined && this.ledger !== undefined) {
      auditDirectMaterialCold(m, this.ledger);
    }
    const prevPlan = existing?.skinned === skinned ? existing.tslPlan : undefined;
    const prevExtra = existing?.skinned === skinned ? existing.tslExtraParams : undefined;
    const tsl = this.resolveTslMaterialSetup(
      m,
      skinned,
      primitiveTopology,
      props,
      prevPlan,
      prevExtra,
      geometry,
    );
    const tslSlots = tsl?.tslTexRefs;
    const fallbackTex =
      tsl === undefined && m.map == null && hasAuthoredSurfaceNodes(m)
        ? extractFallbackNodeColorTexture(m)
        : undefined;
    const baseTextures =
      fallbackTex !== undefined
        ? { ...textures, mapTex: this.materialTexture(fallbackTex) }
        : textures;
    const effectiveTextures = this.resolveEffectiveMaterialTextures(m, baseTextures, tslSlots);
    const samplerKey = this.ensureSamplerKeyForTexture(
      fallbackTex ?? this.pickPrimaryMaterialTexture(m, tslSlots, tsl?.plan.primarySamplerSlot),
    );
    const customBind =
      tsl !== undefined
        ? this.buildTslCustomBindings(
            tsl.plan,
            effectiveTextures,
            tsl.tslTexRefs,
            samplerKey,
            geometry,
          )
        : undefined;
    const nonTsl =
      tsl === undefined
        ? resolveNonTslMaterialExtensions(
            this.extMaterialHost,
            m,
            props,
            skinned,
            primitiveTopology,
            effectiveTextures,
            samplerKey,
            geometry,
          )
        : undefined;
    const extMat = nonTsl?.extMat;
    const customShadowKey = resolveCustomShadowShaderKey(
      this.extMaterialHost,
      m,
      props,
      skinned,
      primitiveTopology,
      tsl?.shadowShaderKey,
      nonTsl?.shadowKey,
    );
    const key = `three-mat-${this.nextId++}`;
    const input = buildKernelMaterialInput(
      key,
      m,
      props,
      skinned,
      primitiveTopology,
      samplerKey,
      effectiveTextures,
      this.shouldFlipYExternalBaseColor(effectiveTextures.mapTex),
      tsl?.shaderKey ?? extMat?.shaderKey,
      tsl?.extraParams ?? extMat?.extraParams,
      customBind?.customBindings ?? extMat?.customBindings,
      customShadowKey,
      props.transparent ? undefined : tsl?.plan.gbufferShaderKey,
      buildNewEntryCompanionOptions(tsl?.plan, extMat),
    );
    const res = this.renderer.ensureMaterial(input);
    if (!res.ok) return existing;

    if (existing !== undefined) {
      this.renderer.removeMaterial(existing.key);
    }
    const entry = this.buildMaterialEntryRecord(
      key,
      res.value,
      m,
      props,
      skinned,
      primitiveTopology,
      samplerKey,
      textures,
      tsl,
      customBind,
      extMat,
      geometry,
      customShadowKey,
      cullOverride,
    );
    this.storeRegisteredMaterialEntry(
      m,
      skinned,
      cache,
      existing,
      entry,
      tsl,
      geometry,
      mirrored,
      cullOverride,
    );
    return entry;
  }

  private storeRegisteredMaterialEntry(
    material: Material,
    skinned: boolean,
    cache: WeakMap<Material, DirectMaterialEntry>,
    existing: DirectMaterialEntry | undefined,
    entry: DirectMaterialEntry,
    tsl: ReturnType<ThreeDirectAssetCache['resolveTslMaterialSetup']>,
    geometry?: BufferGeometry,
    mirrored = false,
    cullOverride?: 'back' | 'front',
  ): void {
    let targetCache = cache;
    if (
      geometry !== undefined &&
      ((tsl !== undefined &&
        (tsl.plan.customInstAttrBinding !== undefined ||
          tsl.plan.customVertAttrBinding !== undefined)) ||
        resolveMultiUvSecondaryAttrName(material as ThreeMaterialLike, geometry) !== undefined ||
        hasWaveESecondaryUvChannel(material as ThreeMaterialLike, geometry) ||
        needsExtraTangentBinding(material as ThreeMaterialLike, geometry))
    ) {
      this.tslPerGeoMaterials.add(material);
      targetCache = this.getTslGeoMaterialCache(skinned, geometry, mirrored, cullOverride);
      if (targetCache !== cache && existing !== undefined) {
        cache.delete(material);
        if (existing !== entry) existing.lastCheckedEpoch = -1;
      }
    }
    targetCache.set(material, entry);
    this.recordMaterialOwner(material, targetCache, entry, existing);
  }

  private reflectorTexturesMatch(
    existing: DirectMaterialEntry,
    plan: DirectNodeSurfacePlan,
  ): boolean {
    const refs = existing.tslTexRefs;
    if (refs === undefined) return true;
    const bindings = plan.textureBindings;
    for (let i = 0; i < bindings.length; i++) {
      const b = bindings[i];
      if (b?.reflectorBase !== undefined && b.reflectorBase.textureNode.value !== refs[b.slot]) {
        return false;
      }
    }
    return true;
  }

  private syncTslExtraParams(
    existing: DirectMaterialEntry,
    material: Material,
    plan: DirectNodeSurfacePlan,
    dynamicOnly: boolean,
  ): 'clean' | 'dirty-params' {
    const extra = existing.tslExtraParams;
    if (extra === undefined) return 'clean';
    const flat = plan.flatUniformPlan;
    let changed = false;
    if (flat !== undefined && flat.dynamicKindMask !== undefined) {
      const mask = flat.dynamicKindMask;
      if (mask === 0 && plan.lightsOverrideExtraSlot === undefined) {
        return 'clean';
      }
      const uniformChanged = pollMaterialUniformChanges(existing, this.frameEpoch);
      const frameTimeDirty =
        (mask & FLAT_DYN_FRAME_TIME) !== 0 &&
        existing.lastPackedElapsedSeconds !== this.elapsedSeconds;
      const otherDynamic =
        (mask & (FLAT_DYN_CAMERA_MATRIX | FLAT_DYN_OBJECT_REF | FLAT_DYN_UPDATE_NODES)) !== 0;
      if (uniformChanged || frameTimeDirty || otherDynamic) {
        const packDynOnly = dynamicOnly || (mask & FLAT_DYN_UPDATE_NODES) === 0;
        if (
          packDirectNodeSurfaceExtraParams(
            material,
            plan,
            this.elapsedSeconds,
            extra,
            this.activeCamera,
            this.viewportWidth,
            this.viewportHeight,
            this.viewportRect,
            packDynOnly,
          )
        ) {
          changed = true;
        }
        existing.lastTslUniformSyncEpoch = this.frameEpoch;
        existing.lastPackedElapsedSeconds = this.elapsedSeconds;
      }
      if (
        !dynamicOnly &&
        (mask & FLAT_DYN_AUX_READERS) !== 0 &&
        existing.tslAuxTexDefaultOnly !== true
      ) {
        if (
          packDirectNodeSurfaceAuxParams(
            material,
            plan,
            this.elapsedSeconds,
            extra,
            this.activeCamera,
          )
        ) {
          changed = true;
        }
      }
    } else if (
      packDirectNodeSurfaceExtraParams(
        material,
        plan,
        this.elapsedSeconds,
        extra,
        this.activeCamera,
        this.viewportWidth,
        this.viewportHeight,
        this.viewportRect,
        dynamicOnly,
      )
    ) {
      changed = true;
    }
    if (
      plan.lightsOverrideExtraSlot !== undefined &&
      this.lightsOverride.packOverrideInto(material, plan, extra)
    ) {
      changed = true;
    }
    return changed ? 'dirty-params' : 'clean';
  }

  private checkTslReuseState(
    existing: DirectMaterialEntry,
    material: Material,
    geometry?: BufferGeometry,
  ): 'incompatible' | 'clean' | 'dirty-params' {
    const plan = existing.tslPlan;
    if (plan === undefined) return 'clean';
    if (plan.usesViewportDepth === true || plan.usesViewportColor === true) {
      this.ensureViewportDepthBound(plan);
    }
    if (plan.reflectors.length > 0 && !this.reflectorTexturesMatch(existing, plan)) {
      return 'incompatible';
    }
    if (
      (plan.storageBindings.length > 0 ||
        plan.customInstAttrBinding !== undefined ||
        plan.customVertAttrBinding !== undefined) &&
      !this.tslStorageBuffersUnchanged(existing, geometry)
    ) {
      return 'incompatible';
    }
    return this.syncTslExtraParams(existing, material, plan, false);
  }

  private materialTexture(source: Texture | null | undefined): MaterialTexture {
    if (source == null) return undefined;
    return this.ensureTexture(source) ?? { source, version: source.version };
  }

  private resolveMaterialTextures(m: ThreeMaterialLike): MaterialTextures {
    return {
      mapTex: this.materialTexture(m.map),
      normTex: this.materialTexture(m.normalMap),
      mrTex: this.materialTexture(m.roughnessMap ?? m.metalnessMap),
      emTex: this.materialTexture(m.emissiveMap),
      aoTex: this.materialTexture(m.aoMap),
    };
  }

  private repackTslMaterialScalars(existing: DirectMaterialEntry, material: Material): void {
    if (existing.tslPlan !== undefined && existing.tslExtraParams !== undefined) {
      packDirectNodeSurfaceExtraParams(
        material,
        existing.tslPlan,
        this.elapsedSeconds,
        existing.tslExtraParams,
        this.activeCamera,
        this.viewportWidth,
        this.viewportHeight,
        this.viewportRect,
      );
      if (existing.tslPlan.lightsOverrideExtraSlot !== undefined) {
        this.lightsOverride.packOverrideInto(material, existing.tslPlan, existing.tslExtraParams);
      }
      existing.lastTslUniformSyncEpoch = this.frameEpoch;
      existing.lastPackedElapsedSeconds = this.elapsedSeconds;
    }
  }

  private refreshMaterialScalars(
    existing: DirectMaterialEntry,
    material: Material,
    skinned: boolean,
    primitiveTopology: KernelPrimitiveTopology,
    tex: MaterialTextures,
    mirrored = false,
    cullOverride?: 'back' | 'front',
  ): void {
    const props = extractMaterialProps(material, mirrored, cullOverride, this.preserveOpaqueAlpha);
    this.repackTslMaterialScalars(existing, material);
    const alphaMap = (material as ThreeMaterialLike).alphaMap ?? undefined;
    if (alphaMap !== undefined && existing.matEnvCubeExtraParams !== undefined) {
      existing.matEnvCubeExtraParams.set(packAlphaMapUvParams(alphaMap));
    }
    const input = buildKernelMaterialInput(
      existing.key,
      material,
      props,
      skinned,
      primitiveTopology,
      existing.samplerKey,
      tex,
      this.shouldFlipYExternalBaseColor(tex.mapTex),
      existing.tslShaderKey ?? existing.tslPlan?.shaderKey ?? existing.matEnvCubeShaderKey,
      existing.tslExtraParams ?? existing.matEnvCubeExtraParams,
      existing.tslCustomBindings ?? existing.matEnvCubeBindings,
      existing.customShadowShaderKey ?? existing.tslPlan?.shadowShaderKey,
      props.transparent ? undefined : existing.tslPlan?.gbufferShaderKey,
      {
        customDeferredGbufferShaderKey:
          existing.customDeferredGbufferShaderKey ?? existing.tslPlan?.deferredGbufferShaderKey,
        customDepthPrepassShaderKey:
          existing.customDepthPrepassShaderKey ?? existing.tslPlan?.depthPrepassShaderKey,
        customScreenShadowShaderKey:
          existing.customScreenShadowShaderKey ?? existing.tslPlan?.screenShadowShaderKey,
        forwardOnlyInDeferred:
          existing.forwardOnlyInDeferred === true ||
          existing.tslPlan?.forwardOnlyInDeferred === true,
        suppressBuiltInTransmission:
          existing.overridesTransmission === true || existing.tslPlan?.hasNodeTransmission === true,
      },
    );
    const res = this.renderer.ensureMaterial(input);
    if (res.ok) {
      if (res.value !== existing.materialId) {
        existing.materialId = res.value;
      }
      const rec = this.renderer.getMaterialRecord(existing.key);
      if (rec !== undefined) existing.queue = rec.queue;
    }
    applyExtractedMaterialPropsToEntry(existing, props, tex.mapTex?.source.flipY === true);
    syncMaterialDerivedSteadyFields(existing, material as ThreeMaterialLike);
    snapshotMaterialUvTransformInputs(existing, material as ThreeMaterialLike);
    existing.cachedSetupEnvFn = undefined;
    existing.cachedSetupEnvFlags = 0;
  }
}
