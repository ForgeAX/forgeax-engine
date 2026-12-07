// Direct-to-RenderKernel asset cache & GPU resource lifecycle coordinator for Three.js.
// Delegates vertex/morph, texture/IBL, and material packing to focused single-authority modules.

import {
  type BufferId,
  buildKernel4BglCustomSurfaceWgsl,
  type KernelAssetApi,
  type KernelCustomMaterialLayoutEntry,
  type KernelPrimitiveTopology,
  type KernelStandardMaterialCustomBinding,
  type KernelStandardMaterialInput,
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
  type Material,
  type Mesh,
  SRGBColorSpace,
  type Texture,
} from 'three/src/Three.Core.js';

import { filteredEnvironmentSource } from '../environment-source';
import {
  buildMaterialExtBindings,
  type CachedGeometryAttrSig,
  CustomShaderRefTracker,
  collectMaterialCustomShaderKeys,
  type DirectGcCleanupRecord,
  DirectLightsNodeOverrideTracker,
  type DirectMeshRefToken,
  DirectViewportSnapshotTracker,
  evictGeometryGpuBuffers,
  evictWeakRefOwnerEntries,
  geoAttrsMatchCache,
  invokeAttrUploadCallback,
  invokePackedMeshUploadCallbacks,
  recordDirectTextureUploadFailure,
  validateDirectSampledTextureContract,
} from './direct-asset-cache-gc';
import { resolveBumpClearcoatMapSetup } from './direct-bump-clearcoat-maps';
import {
  auditDirectGeometryCold,
  auditDirectMaterialCold,
  type DirectCompatibilityLedger,
  describeThreeOwner,
} from './direct-compat-ledger';
import {
  applyMorphTargetsToStaging,
  attrVersion,
  buildGeometrySubmeshes,
  buildPointsBillboardIndices,
  computeCustomAttrsVersions,
  type DirectMeshEntry,
  type DirectMorphMeshState,
  extractGeometryIndices,
  morphBaseVertices,
  morphWeightsMatch,
  packCustomAttrsToFloat32,
  packGeometryVertices,
  packPointsBillboardVertices,
  type ThreeAttribute,
} from './direct-geometry-packing';
import { NORMAL_MATERIAL_SURFACE_WGSL } from './direct-material-blend';
import {
  type DirectMaterialEntry,
  type ExtractedMaterialProps,
  existingMaterialScalarsMatch,
  existingMaterialStructureMatches,
  extractMaterialProps,
  type MaterialTexture,
  type MaterialTextures,
  materialTextureRefsClean,
  primaryMaterialTexture,
  type ThreeMaterialLike,
} from './direct-material-packing';
import {
  ALPHA_MAP_SURFACE_WGSL,
  buildAlphaMapShadowWgsl,
  buildMultiUvMapCustomBindings,
  buildMultiUvMapShaderKey,
  buildMultiUvMapShaderSpec,
  buildStandardShadowCullWgsl,
  MAT_ALPHA_CUSTOM_LAYOUT,
  MAT_ENV_AND_SPEC_CUSTOM_LAYOUT,
  MAT_ENV_CUSTOM_LAYOUT,
  MAT_MATCAP_ALPHA_CUSTOM_LAYOUT,
  MAT_SPEC_INTENSITY_CUSTOM_LAYOUT,
  MATCAP_DEFAULT_SURFACE_WGSL,
  MATCAP_TEX_SURFACE_WGSL,
  MULTI_UV_AO_BINDINGS,
  MULTI_UV_LM_BINDINGS,
  packMultiUvMapExtraParams,
  pipelineStateShaderSuffix,
  resolveMeshPrimaryUvChannel,
  resolveMultiUvSecondaryAttrName,
  resolveTextureSecUvAttr,
  UNBIASED_SHADOW_DEPTH_STENCIL,
} from './direct-multi-uv-maps';
import {
  type DirectCustomAttrBinding,
  type DirectNodeSurfacePlan,
  directNodeSurfaceTexturesMatchInline,
  extractFallbackNodeColorTexture,
  hasAuthoredSurfaceNodes,
  packDirectNodeSurfaceExtraParams,
  prepareDirectNodeSurface,
  readDirectNodeSurfaceTextures,
  readDirectNodeSurfaceTexturesInto,
  snapshotSurfaceRoots,
  surfaceRootsMatchSnapshot,
} from './direct-node-surface';
import {
  bakeEquirectCubemapPayload,
  buildSamplerSpecForTexture,
  type DirectEnvCubemapEntry,
  type DirectTextureEntry,
  extractCompressedTexture,
  extractTexturePayload,
  packTextureUvTransform,
  type ResolvedDirectEnvCubemap,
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
    | Map<string, WeakMap<Material, DirectMaterialEntry>>
    | undefined
  )[] = [];
  private readonly tslMaterialsByGeo: (
    | WeakMap<BufferGeometry, WeakMap<Material, DirectMaterialEntry>>
    | undefined
  )[] = [];
  private readonly tslPerGeoMaterials = new WeakSet<Material>();
  private readonly tslPlanCache = new WeakMap<Material, Map<string, DirectNodeSurfacePlan>>();
  private readonly geoAttrSigCache = new WeakMap<BufferGeometry, CachedGeometryAttrSig>();
  private readonly customAttrKeyCache = new WeakMap<DirectCustomAttrBinding, string>();
  private readonly tslTexScratch: (Texture | undefined)[] = [];
  private readonly registeredTslShaders = new Set<string>();
  private readonly tslPlanFrameCheck = new WeakMap<
    Material,
    Map<
      DirectNodeSurfacePlan,
      {
        epoch: number;
        externalTexVer: number;
        rootsOk: boolean;
        texCount: number;
        texRefs: (Texture | undefined)[];
        texVers: number[];
        extIds: (TextureId | undefined)[];
      }
    >
  >();
  private readonly tslExtraFrameCache = new WeakMap<
    Material,
    Map<string, { epoch: number; rev: number; params: Float32Array }>
  >();
  private readonly storageBuffers = new WeakMap<object, DirectStorageBufferEntry>();
  private readonly customAttrBuffers = new WeakMap<
    object,
    Map<string, DirectCustomAttrBufferEntry>
  >();
  private readonly disposeBoundGeometries = new WeakSet<BufferGeometry>();
  private readonly disposeBoundTextures = new WeakSet<Texture>();
  private readonly disposeBoundMaterials = new WeakSet<Material>();
  private readonly sharedVariantMaterials = new WeakSet<Material>();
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
  private frameEpoch = 0;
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

  constructor(
    renderer: KernelStandardSceneRenderer,
    ledger?: DirectCompatibilityLedger,
    kernelAssets?: KernelAssetApi,
  ) {
    this.renderer = renderer;
    this.ledger = ledger;
    this.kernelAssets = kernelAssets;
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
    this.lightsOverride.clearFrameScratch();
  }

  /** Marks this asset cache disposed so deferred Three.js `'dispose'` events become no-ops. */
  dispose(): void {
    this.disposed = true;
    this.vertexPackScratch = undefined;
    this.customAttrPackScratch = undefined;
    this.activeCamera = undefined;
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
    this.geoAttrSigCache.delete(geometry);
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
    if (list.length > 1) {
      this.sharedVariantMaterials.add(material);
    }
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
    this.tslExtraFrameCache.delete(material);
    this.tslPlanFrameCheck.delete(material);
    const owners = this.materialOwners.get(material);
    if (owners === undefined) return;
    this.materialOwners.delete(material);
    this.sharedVariantMaterials.delete(material);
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
    this.frameEpoch += 1;
  }

  /** Registers an externally owned GPU TextureId (e.g., an offscreen RenderTarget color or depth texture). */
  bindRenderTargetTexture(
    texture: Texture,
    textureId: TextureId,
    isDepthTexture = false,
    mipLevelCount?: number,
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
      mipLevelCount,
      lastCheckedEpoch: this.frameEpoch,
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
    const spec = buildSamplerSpecForTexture(texture);
    if (this.renderer.getSamplerId(spec.key) !== undefined) return spec.key;
    const res = this.renderer.ensureSampler(spec.key, spec.desc);
    if (!res.ok) return undefined;
    return spec.key;
  }

  ensureSamplerIdForTexture(texture: Texture | null | undefined): SamplerId | undefined {
    const key = this.ensureSamplerKeyForTexture(texture);
    return key === undefined ? undefined : this.renderer.getSamplerId(key);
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
    if (
      skinned &&
      (existing.skinIdxAttr !== attrs.skinIndex ||
        existing.skinIdxVersion !== attrVersion(attrs.skinIndex) ||
        existing.skinWgtAttr !== attrs.skinWeight ||
        existing.skinWgtVersion !== attrVersion(attrs.skinWeight))
    ) {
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
    const packed = packGeometryVertices(geometry, false, 'triangle-list');
    const indices = extractGeometryIndices(geometry, packed.vertexCount, false);
    const key = `three-batched-${this.nextId++}`;
    const entry = this.registerMesh(
      {
        key,
        vertices: packed.vertices,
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
    existing.stagingVertices = packed.vertices;
    const upd = this.renderer.updateMeshVertices(existing.key, packed.vertices, packed);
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
    const posAttr = geometry.getAttribute('position') as ThreeAttribute | undefined;
    const reuseVertices =
      existing?.stagingVertices ??
      (existing === undefined &&
      this.renderer.retainsForRecovery === false &&
      posAttr !== undefined &&
      posAttr.count > 0
        ? this.acquireVertexPackScratch(posAttr.count * (skinned ? 20 : 12))
        : undefined);
    const packed = packGeometryVertices(geometry, skinned, topology, reuseVertices, uvChannel);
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

    const submeshes =
      closeLineLoop || wireframe
        ? [
            {
              firstIndex: 0,
              indexCount,
              baseVertex: 0,
              firstVertex: 0,
              vertexCount: packed.vertexCount,
            },
          ]
        : buildGeometrySubmeshes(geometry, packed.vertexCount, indexCount, grouped);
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
    const morphPos = geometry.morphAttributes.position;
    if (morphPos === undefined || morphPos.length === 0) {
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

    const packed = packGeometryVertices(geometry, skinned, 'triangle-list');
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
  ): ResolvedDirectEnvCubemap | undefined {
    const dim = Math.max(4, Math.floor(faceSize));
    const pmrem = prefilterEnvironmentCubemapRgba16f(rgba16fBytes, dim);
    const key = `three-env-cube-${this.nextId++}`;
    const res = this.renderer.ensureTexture({
      key,
      width: pmrem.faceSize,
      height: pmrem.faceSize,
      data: pmrem.data,
      format: TEXTURE_FORMAT_RGBA16_FLOAT as TextureFormatCode,
      arrayLayerCount: 6,
      mipLevelCount: pmrem.mipCount,
      generateMips: false,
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
      faceSize: pmrem.faceSize,
      mipCount: pmrem.mipCount,
      prefiltered: true,
      version: source.version,
      owned: true,
    });
    this.trackGcResource(source, 'env-cube', { kind: 'texture', key });
    this.bindTextureDispose(source);
    return {
      textureId: res.value,
      faceSize: pmrem.faceSize,
      mipCount: pmrem.mipCount,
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
    const key = `three-ext-tex-${this.nextId++}`;
    const format = (
      srgb ? TEXTURE_FORMAT_RGBA8_UNORM_SRGB : TEXTURE_FORMAT_RGBA8_UNORM
    ) as TextureFormatCode;
    const res = this.renderer.ensureTexture({
      key,
      width,
      height,
      data: rgbaBytes,
      format,
      generateMips: false,
      label: texture.name || `three.ext.${texture.id}`,
    });
    if (!res.ok) return;
    if (existing !== undefined && (!existing.external || existing.owned === true)) {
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
    });
    this.trackGcResource(texture, 'texture', { kind: 'texture', key });
    this.bindTextureDispose(texture);
    this.externalTexVersion += 1;
  }

  ensureTexture(texture: Texture | null | undefined): DirectTextureEntry | undefined {
    if (texture == null) return undefined;
    const existing = this.textures.get(texture);
    validateDirectSampledTextureContract(texture, existing);
    if (existing !== undefined && existing.lastCheckedEpoch === this.frameEpoch) {
      return existing;
    }
    if (existing !== undefined && (existing.external || existing.version === texture.version)) {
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
    const compressed = extractCompressedTexture(texture);
    const key = `three-tex-${this.nextId++}`;
    const res =
      compressed !== undefined
        ? this.renderer.ensureTexture({
            key,
            width: compressed.width,
            height: compressed.height,
            data: compressed.bytes,
            format: compressed.format,
            mipLevelCount: compressed.mipLevelCount,
            ...(compressed.arrayLayerCount === undefined
              ? {}
              : { arrayLayerCount: compressed.arrayLayerCount }),
            generateMips: false,
            label: texture.name || `three.ctex.${texture.id}`,
          })
        : (() => {
            const extracted = extractTexturePayload(texture);
            if (extracted === undefined) return undefined;
            return this.renderer.ensureTexture({
              key,
              width: extracted.width,
              height: extracted.height,
              data: extracted.data,
              format: extracted.format,
              arrayLayerCount: extracted.arrayLayerCount,
              ...(extracted.mipLevelCount === undefined
                ? {}
                : { mipLevelCount: extracted.mipLevelCount }),
              generateMips: extracted.generateMips,
              label: texture.name || `three.tex.${texture.id}`,
            });
          })();
    if (res === undefined || !res.ok) {
      recordDirectTextureUploadFailure(this.ledger, texture, res);
      return existing ?? this.ensureBlackPlaceholderTexture(texture);
    }
    texture.onUpdate?.(texture);
    if (existing !== undefined && !existing.external) {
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
    };
    this.textures.set(texture, entry);
    this.trackGcResource(texture, 'texture', { kind: 'texture', key });
    this.bindTextureDispose(texture);
    return entry;
  }

  private getGeometryAttrSignature(geometry?: BufferGeometry): string {
    if (geometry === undefined) return computeGeometryAttrSignature(undefined);
    const attrs = geometry.attributes as Record<string, unknown> | undefined;
    if (attrs === undefined) return computeGeometryAttrSignature(undefined);
    const cached = this.geoAttrSigCache.get(geometry);
    if (cached !== undefined && geoAttrsMatchCache(attrs, cached)) return cached.sig;
    const keys: string[] = [];
    const values: unknown[] = [];
    for (const k in attrs) {
      keys.push(k);
      values.push(attrs[k]);
    }
    const sig = computeGeometryAttrSignature(geometry);
    this.geoAttrSigCache.set(geometry, { keys, values, sig });
    return sig;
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
        bySig = new Map<string, WeakMap<Material, DirectMaterialEntry>>();
        this.tslMaterialsByAttr[slot] = bySig;
      }
      const sig = this.getGeometryAttrSignature(geometry);
      let map = bySig.get(sig);
      if (map === undefined) {
        map = new WeakMap<Material, DirectMaterialEntry>();
        bySig.set(sig, map);
      }
      return map;
    }
    if (
      geometry !== undefined &&
      (this.tslPerGeoMaterials.has(material) ||
        resolveMultiUvSecondaryAttrName(material as ThreeMaterialLike, geometry) !== undefined)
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

  private auxMaterialTexturesPresent(existing: DirectMaterialEntry): boolean {
    if (existing.alphaMap != null && !this.textures.has(existing.alphaMap)) return false;
    if (existing.matcapMap != null && !this.textures.has(existing.matcapMap)) return false;
    if (existing.specIntensityMap != null && !this.textures.has(existing.specIntensityMap)) {
      return false;
    }
    if (existing.lightMap != null && !this.textures.has(existing.lightMap)) {
      return false;
    }
    if (existing.bumpMap != null && !this.textures.has(existing.bumpMap)) return false;
    if (existing.clearcoatMap != null && !this.textures.has(existing.clearcoatMap)) return false;
    if (existing.matEnvMap != null) {
      const src = filteredEnvironmentSource(existing.matEnvMap) ?? existing.matEnvMap;
      if (!this.envCubemaps.has(src)) return false;
    }
    return true;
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
    if (
      existing.tslPlan !== undefined &&
      this.getGeometryAttrSignature(geometry) !== existing.tslPlan.attrSignature
    ) {
      return this.ensureMaterial(
        material,
        skinned,
        primitiveTopology,
        geometry,
        mirrored,
        cullOverride,
      );
    }
    if (
      existing.lastCheckedEpoch === this.frameEpoch &&
      existing.lastExternalTexVer === this.externalTexVersion
    ) {
      this.ensureViewportDepthBound(existing.tslPlan);
      this.lightsOverride.recordActive(material, existing.tslPlan);
      return existing;
    }
    const m = material as ThreeMaterialLike;
    if (m.map != null) validateDirectSampledTextureContract(m.map, this.textures.get(m.map));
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
    if (reused !== undefined) return reused;
    return this.ensureMaterial(
      material,
      skinned,
      primitiveTopology,
      geometry,
      mirrored,
      cullOverride,
    );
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
    outTextures?: { value: MaterialTextures | undefined },
  ): DirectMaterialEntry | undefined {
    const tslState = this.checkTslReuseState(existing, material, primitiveTopology, geometry);
    if (tslState === 'incompatible') return undefined;
    const texRefsClean = materialTextureRefsClean(existing, m, this.externalTexVersion);
    const textures = texRefsClean ? undefined : this.resolveMaterialTextures(m);
    if (outTextures !== undefined) outTextures.value = textures;
    if (
      !(texRefsClean || this.auxMaterialTexturesPresent(existing)) ||
      !existingMaterialStructureMatches(existing, m, skinned, textures, mirrored, cullOverride)
    ) {
      return undefined;
    }
    if (textures !== undefined) existing.textures = textures;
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
    if (
      existing !== undefined &&
      existing.lastCheckedEpoch === this.frameEpoch &&
      existing.lastExternalTexVer === this.externalTexVersion
    ) {
      this.ensureViewportDepthBound(existing.tslPlan);
      this.lightsOverride.recordActive(material, existing.tslPlan);
      return existing;
    }

    const m = material as ThreeMaterialLike;
    if (m.map != null) validateDirectSampledTextureContract(m.map, this.textures.get(m.map));
    const resolvedTex: { value: MaterialTextures | undefined } = { value: undefined };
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
        resolvedTex,
      );
      if (reused !== undefined) return reused;
    }

    return this.registerNewMaterialEntry(
      m,
      skinned,
      primitiveTopology,
      resolvedTex.value ?? this.resolveMaterialTextures(m),
      cache,
      existing,
      geometry,
      mirrored,
      cullOverride,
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
  ): void {
    if (
      plan.shadowShaderKey === undefined ||
      plan.shadowWgsl === undefined ||
      this.registeredTslShaders.has(plan.shadowShaderKey)
    ) {
      return;
    }
    const matProps = extractMaterialProps(material);
    const shCol = material.shadowSide !== null ? matProps.shadowCullMode : matProps.cullMode;
    const shReg = this.renderer.registerCustomShader(plan.shadowShaderKey, plan.shadowWgsl, {
      skinned,
      colorFormats: [],
      cullMode: shCol,
      vertexEntryPoint: 'vs_shadow',
      ...(plan.shadowHasFragment === true ? { fragmentEntryPoint: 'fs_shadow' } : {}),
      ...(plan.customMaterialLayout === undefined
        ? {}
        : { customMaterialLayout: plan.customMaterialLayout }),
      label: plan.shadowShaderKey,
    });
    if (shReg.ok) {
      this.registeredTslShaders.add(plan.shadowShaderKey);
    }
  }

  private registerTslPlanShaders(
    plan: DirectNodeSurfacePlan,
    skinned: boolean,
    material: Material,
    props?: ExtractedMaterialProps,
  ): string | undefined {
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
    this.registerTslShadowShaderIfNeeded(material, skinned, plan);
    return shaderKey;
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
    const props = extractMaterialProps(m, false);
    if (hasAuthoredSurfaceNodes(m)) {
      const attrSig = this.getGeometryAttrSignature(geometry);
      const plan = this.lookupOrPrepareTslPlan(material, skinned, attrSig, geometry);
      if (plan === undefined) return undefined;
      if (this.registerTslPlanShaders(plan, skinned, material, props) === undefined)
        return undefined;
      return plan;
    }
    const isMatcap = m.isMeshMatcapMaterial === true;
    const hasMatcapTex = isMatcap && m.matcap != null;
    const hasAlpha = m.alphaMap != null;
    if (isMatcap || hasAlpha) {
      this.ensureMatcapOrAlphaShader(skinned, isMatcap, hasMatcapTex, hasAlpha, props);
      if (hasAlpha) {
        this.ensureAlphaMapShadowShader(hasMatcapTex, props.shadowCullMode);
      }
      return undefined;
    }
    const hasEnv = m.envMap != null;
    const hasSpec = m.specularIntensityMap != null;
    if (hasEnv || hasSpec) {
      this.ensureMaterialExtShader(skinned, hasEnv, hasSpec, props);
    } else {
      this.resolveBuiltInPipelineShader(props, skinned, primitiveTopology);
    }
    this.resolveCustomShadowShaderKey(m, props, skinned, primitiveTopology, undefined, undefined);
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
        readonly extraParams: Float32Array;
        readonly tslTexRefs: readonly (Texture | undefined)[];
        readonly tslTexVers: readonly number[];
      }
    | undefined {
    if (
      primitiveTopology !== 'triangle-list' ||
      !this.renderer.supportsScene4Bgl ||
      !hasAuthoredSurfaceNodes(material)
    ) {
      return undefined;
    }
    const attrSig = this.getGeometryAttrSignature(geometry);
    const canReusePlan =
      existingPlan !== undefined &&
      existingPlan.attrSignature === attrSig &&
      surfaceRootsMatchSnapshot(material, existingPlan.rootsSnapshot);
    const plan = canReusePlan
      ? existingPlan
      : this.lookupOrPrepareTslPlan(material, skinned, attrSig, geometry);
    if (plan === undefined) return undefined;
    const shaderKey = this.registerTslPlanShaders(plan, skinned, material, props);
    if (shaderKey === undefined) return undefined;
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
    const tslTexVers = tslTexRefs.map((t) => (t !== undefined ? t.version : -1));
    return { plan, shaderKey, extraParams, tslTexRefs, tslTexVers };
  }

  private cachedTextureId(texture: Texture | undefined): TextureId | undefined {
    return texture === undefined ? undefined : this.textures.get(texture)?.textureId;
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
          readonly tslTexVers: readonly number[];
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
      return {
        tslPlan: tsl.plan,
        tslShaderKey: tsl.shaderKey,
        tslExtraParams: tsl.extraParams,
        tslTexRefs: tsl.tslTexRefs,
        tslTexVers: tsl.tslTexVers,
        tslExternalTexIds: tsl.tslTexRefs.map((texture) => this.cachedTextureId(texture)),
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

  private ensureMaterialExtShader(
    skinned: boolean,
    hasEnv: boolean,
    hasSpec: boolean,
    props?: ExtractedMaterialProps,
  ): string | undefined {
    const suffix = skinned ? 'skinned' : 'rigid';
    const pipeSuffix = props !== undefined ? pipelineStateShaderSuffix(props) : '';
    const baseKey =
      hasEnv && hasSpec
        ? `three-mat-env-spec-${suffix}`
        : hasEnv
          ? `three-mat-env-${suffix}`
          : `three-mat-spec-${suffix}`;
    const shaderKey = pipeSuffix.length > 0 ? `${baseKey}${pipeSuffix}` : baseKey;
    if (this.registeredTslShaders.has(shaderKey)) return shaderKey;
    const extraBindingsWgsl =
      hasEnv && hasSpec
        ? '@group(1) @binding(7) var t_mat_env_cube: texture_cube<f32>;\n@group(1) @binding(8) var t_spec_intensity: texture_2d<f32>;'
        : hasEnv
          ? '@group(1) @binding(7) var t_mat_env_cube: texture_cube<f32>;'
          : '@group(1) @binding(7) var t_spec_intensity: texture_2d<f32>;';
    const layout =
      hasEnv && hasSpec
        ? MAT_ENV_AND_SPEC_CUSTOM_LAYOUT
        : hasEnv
          ? MAT_ENV_CUSTOM_LAYOUT
          : MAT_SPEC_INTENSITY_CUSTOM_LAYOUT;
    const wgsl = buildKernel4BglCustomSurfaceWgsl({
      skinned,
      extraVec4Count: 1,
      extraGroup1BindingsWgsl: extraBindingsWgsl,
      fsSurfaceWgsl: hasSpec
        ? '  specular_intensity = max(u_mat.extra[0].w, 0.0) * textureSample(t_spec_intensity, s_albedo, mat_uv).a;'
        : '',
      useMaterialEnvCube: hasEnv,
    });
    const reg = this.renderer.registerCustomShader(shaderKey, wgsl, {
      skinned,
      customMaterialLayout: layout,
      ...(props?.blendState === undefined ? {} : { blendState: props.blendState }),
      ...(props?.alphaToCoverage ? { alphaToCoverage: true } : {}),
      ...(props?.colorWrite === false ? { colorWrite: false } : {}),
      ...(props?.depthStencil === undefined ? {} : { depthStencil: props.depthStencil }),
      label: shaderKey,
    });
    if (!reg.ok) return undefined;
    this.registeredTslShaders.add(shaderKey);
    return shaderKey;
  }

  private ensureMultiUvMapShader(
    secAttrName: string | undefined,
    useSecAo: boolean,
    hasLightMap: boolean,
    useSecLightMap: boolean,
    skinned: boolean,
    props: ExtractedMaterialProps,
  ): string | undefined {
    const shaderKey = buildMultiUvMapShaderKey(
      secAttrName,
      useSecAo,
      hasLightMap,
      useSecLightMap,
      skinned,
      props,
    );
    if (this.registeredTslShaders.has(shaderKey)) return shaderKey;
    const spec = buildMultiUvMapShaderSpec(
      secAttrName !== undefined,
      useSecAo,
      hasLightMap,
      useSecLightMap,
      skinned,
    );
    const reg = this.renderer.registerCustomShader(shaderKey, spec.wgsl, {
      skinned,
      customMaterialLayout: spec.customMaterialLayout,
      ...(props.blendState === undefined ? {} : { blendState: props.blendState }),
      ...(props.alphaToCoverage ? { alphaToCoverage: true } : {}),
      ...(!props.colorWrite ? { colorWrite: false } : {}),
      ...(props.depthStencil === undefined ? {} : { depthStencil: props.depthStencil }),
      label: shaderKey,
    });
    if (!reg.ok) return undefined;
    this.registeredTslShaders.add(shaderKey);
    return shaderKey;
  }

  private resolveSecUvBuffer(
    secAttr: string | undefined,
    hasLightMap: boolean,
    geometry?: BufferGeometry,
  ): BufferId | undefined {
    if (secAttr === undefined || geometry === undefined) return undefined;
    const binding = hasLightMap ? MULTI_UV_LM_BINDINGS[secAttr] : MULTI_UV_AO_BINDINGS[secAttr];
    return binding !== undefined ? this.ensureCustomAttrBuffer(geometry, binding) : undefined;
  }

  private resolveMultiUvMapSetup(
    m: ThreeMaterialLike,
    props: ExtractedMaterialProps,
    skinned: boolean,
    primitiveTopology: KernelPrimitiveTopology,
    effectiveTextures: MaterialTextures,
    samplerKey: string | undefined,
    geometry?: BufferGeometry,
  ):
    | {
        readonly shaderKey: string;
        readonly extraParams: Float32Array;
        readonly customBindings: readonly KernelStandardMaterialCustomBinding[];
        readonly lightMap?: Texture | undefined;
        readonly lightMapVer?: number | undefined;
        readonly lightMapIntensity?: number | undefined;
      }
    | undefined {
    if (primitiveTopology !== 'triangle-list' || !this.renderer.supportsScene4Bgl) {
      return undefined;
    }
    const primaryCh = resolveMeshPrimaryUvChannel(m);
    const aoAttr = resolveTextureSecUvAttr(m.aoMap, primaryCh, geometry);
    const lmTex = m.lightMap ?? undefined;
    const lmEntry = lmTex !== undefined ? this.ensureTexture(lmTex) : undefined;
    const hasLightMap = lmEntry !== undefined;
    const lmAttr = hasLightMap ? resolveTextureSecUvAttr(lmTex, primaryCh, geometry) : undefined;
    const secAttr = aoAttr ?? lmAttr;
    if (!hasLightMap && secAttr === undefined) return undefined;
    const secBufferId = this.resolveSecUvBuffer(secAttr, hasLightMap, geometry);
    const activeSecAttr = secBufferId !== undefined ? secAttr : undefined;
    const useSecAo = activeSecAttr !== undefined && aoAttr === activeSecAttr;
    const useSecLightMap = hasLightMap && activeSecAttr !== undefined && lmAttr === activeSecAttr;
    if (!hasLightMap && !useSecAo) return undefined;
    const shaderKey = this.ensureMultiUvMapShader(
      activeSecAttr,
      useSecAo,
      hasLightMap,
      useSecLightMap,
      skinned,
      props,
    );
    if (shaderKey === undefined) return undefined;
    const { extraParams, lightMapIntensity } = packMultiUvMapExtraParams(
      m,
      useSecAo,
      hasLightMap,
      lmTex,
    );
    const lmSamplerKey =
      hasLightMap && lmTex !== undefined ? this.ensureSamplerKeyForTexture(lmTex) : undefined;
    const customBindings = buildMultiUvMapCustomBindings(
      effectiveTextures,
      samplerKey,
      lmEntry?.key,
      lmSamplerKey,
      secBufferId,
    );
    return {
      shaderKey,
      extraParams,
      customBindings,
      ...(hasLightMap && lmTex !== undefined
        ? { lightMap: lmTex, lightMapVer: lmTex.version, lightMapIntensity }
        : {}),
    };
  }

  private ensureShadowCullShader(cullMode: 'back' | 'front' | 'none'): string | undefined {
    const key = `three-mat-shadow-cull-${cullMode}`;
    if (this.registeredTslShaders.has(key)) return key;
    const reg = this.renderer.registerCustomShader(key, buildStandardShadowCullWgsl(), {
      vertexEntryPoint: 'vs_shadow',
      fragmentEntryPoint: 'fs_shadow',
      colorFormats: [],
      cullMode,
      ...(cullMode === 'front' ? { depthStencil: UNBIASED_SHADOW_DEPTH_STENCIL } : {}),
      label: key,
    });
    if (!reg.ok) return undefined;
    this.registeredTslShaders.add(key);
    return key;
  }

  private ensureAlphaMapShadowShader(
    hasMatcapTex: boolean,
    cullMode: 'back' | 'front' | 'none',
  ): string | undefined {
    const key = hasMatcapTex
      ? `three-mat-matcap-alpha-shadow-${cullMode}`
      : `three-mat-alpha-shadow-${cullMode}`;
    if (this.registeredTslShaders.has(key)) return key;
    const reg = this.renderer.registerCustomShader(key, buildAlphaMapShadowWgsl(), {
      vertexEntryPoint: 'vs_shadow',
      fragmentEntryPoint: 'fs_shadow',
      colorFormats: [],
      cullMode,
      customMaterialLayout: hasMatcapTex ? MAT_MATCAP_ALPHA_CUSTOM_LAYOUT : MAT_ALPHA_CUSTOM_LAYOUT,
      label: key,
    });
    if (!reg.ok) return undefined;
    this.registeredTslShaders.add(key);
    return key;
  }

  private buildMatcapOrAlphaWgsl(
    skinned: boolean,
    isMatcap: boolean,
    hasMatcapTex: boolean,
    hasAlpha: boolean,
  ): {
    readonly wgsl: string;
    readonly layout: readonly KernelCustomMaterialLayoutEntry[] | undefined;
  } {
    const bindings: string[] = [];
    if (hasAlpha) {
      bindings.push(
        '@group(1) @binding(7) var t_alpha_map: texture_2d<f32>;',
        '@group(1) @binding(8) var s_alpha_map: sampler;',
      );
    }
    if (hasMatcapTex) {
      const bTex = hasAlpha ? 9 : 7;
      const bSmp = hasAlpha ? 10 : 8;
      bindings.push(
        `@group(1) @binding(${bTex}) var t_matcap: texture_2d<f32>;`,
        `@group(1) @binding(${bSmp}) var s_matcap: sampler;`,
      );
    }
    const parts: string[] = [];
    if (isMatcap) {
      parts.push(hasMatcapTex ? MATCAP_TEX_SURFACE_WGSL : MATCAP_DEFAULT_SURFACE_WGSL);
    }
    if (hasAlpha) parts.push(ALPHA_MAP_SURFACE_WGSL);
    const layout =
      hasAlpha && hasMatcapTex
        ? MAT_MATCAP_ALPHA_CUSTOM_LAYOUT
        : hasAlpha || hasMatcapTex
          ? MAT_ALPHA_CUSTOM_LAYOUT
          : undefined;
    const wgsl = buildKernel4BglCustomSurfaceWgsl({
      skinned,
      extraVec4Count: 2,
      ...(bindings.length > 0 ? { extraGroup1BindingsWgsl: bindings.join('\n') } : {}),
      fsSurfaceWgsl: parts.join('\n'),
      ...(isMatcap ? { unlit: true } : {}),
    });
    return { wgsl, layout };
  }

  private ensureMatcapOrAlphaShader(
    skinned: boolean,
    isMatcap: boolean,
    hasMatcapTex: boolean,
    hasAlpha: boolean,
    props: ExtractedMaterialProps,
  ): string | undefined {
    const suffix = `${skinned ? 's' : 'r'}:${props.blendKey}:${props.alphaToCoverage ? 'a2c' : 'no'}`;
    const mcTag = isMatcap ? (hasMatcapTex ? 'matcap-tex' : 'matcap-def') : '';
    const kind = mcTag.length > 0 ? (hasAlpha ? `${mcTag}-alpha` : mcTag) : 'alpha';
    const shaderKey = `three-mat-${kind}-${suffix}`;
    if (this.registeredTslShaders.has(shaderKey)) return shaderKey;
    const { wgsl, layout } = this.buildMatcapOrAlphaWgsl(skinned, isMatcap, hasMatcapTex, hasAlpha);
    const reg = this.renderer.registerCustomShader(shaderKey, wgsl, {
      skinned,
      ...(layout === undefined ? {} : { customMaterialLayout: layout }),
      ...(props.blendState === undefined ? {} : { blendState: props.blendState }),
      ...(props.alphaToCoverage ? { alphaToCoverage: true } : {}),
      label: shaderKey,
    });
    if (!reg.ok) return undefined;
    this.registeredTslShaders.add(shaderKey);
    return shaderKey;
  }

  private packAlphaMapUvParams(alphaMap: Texture | undefined): Float32Array {
    const extraParams = new Float32Array(8);
    packTextureUvTransform(alphaMap, extraParams, 1);
    return extraParams;
  }

  private buildMatcapOrAlphaBindings(
    effectiveTextures: MaterialTextures,
    samplerKey: string | undefined,
    alphaMap: Texture | undefined,
    alphaTexKey: string | undefined,
    matcapMap: Texture | undefined,
    matcapTexKey: string | undefined,
  ): KernelStandardMaterialCustomBinding[] | undefined {
    if (alphaTexKey === undefined && matcapTexKey === undefined) return undefined;
    const bindings: KernelStandardMaterialCustomBinding[] = [
      { binding: 1, kind: 'texture', textureKey: effectiveTextures.mapTex?.key },
      { binding: 2, kind: 'sampler', samplerKey },
      { binding: 3, kind: 'texture', textureKey: effectiveTextures.normTex?.key },
      { binding: 4, kind: 'texture', textureKey: effectiveTextures.mrTex?.key },
      { binding: 5, kind: 'texture', textureKey: effectiveTextures.emTex?.key },
      { binding: 6, kind: 'texture', textureKey: effectiveTextures.aoTex?.key },
    ];
    if (alphaTexKey !== undefined) {
      bindings.push(
        { binding: 7, kind: 'texture', textureKey: alphaTexKey },
        {
          binding: 8,
          kind: 'sampler',
          samplerKey: this.ensureSamplerKeyForTexture(alphaMap) ?? samplerKey,
        },
      );
    }
    if (matcapTexKey !== undefined) {
      const slot = alphaTexKey !== undefined ? 9 : 7;
      bindings.push(
        { binding: slot, kind: 'texture', textureKey: matcapTexKey },
        {
          binding: slot + 1,
          kind: 'sampler',
          samplerKey: this.ensureSamplerKeyForTexture(matcapMap) ?? samplerKey,
        },
      );
    }
    return bindings;
  }

  private resolveMatcapOrAlphaSetup(
    m: ThreeMaterialLike,
    props: ExtractedMaterialProps,
    skinned: boolean,
    primitiveTopology: KernelPrimitiveTopology,
    effectiveTextures: MaterialTextures,
    samplerKey: string | undefined,
  ):
    | {
        readonly shaderKey: string;
        readonly shadowShaderKey?: string | undefined;
        readonly extraParams: Float32Array;
        readonly customBindings?: readonly KernelStandardMaterialCustomBinding[] | undefined;
        readonly alphaMap?: Texture | undefined;
        readonly alphaMapVer?: number | undefined;
        readonly matcapMap?: Texture | undefined;
        readonly matcapMapVer?: number | undefined;
      }
    | undefined {
    const isMatcap = m.isMeshMatcapMaterial === true;
    const alphaMap = m.alphaMap ?? undefined;
    if (
      (!isMatcap && alphaMap === undefined) ||
      primitiveTopology !== 'triangle-list' ||
      !this.renderer.supportsScene4Bgl
    ) {
      return undefined;
    }
    const matcapMap = isMatcap ? (m.matcap ?? undefined) : undefined;
    const matcapTex = matcapMap !== undefined ? this.ensureTexture(matcapMap) : undefined;
    const alphaTex = alphaMap !== undefined ? this.ensureTexture(alphaMap) : undefined;
    const hasAlpha = alphaTex !== undefined;
    const hasMatcapTex = matcapTex !== undefined;
    const shaderKey = this.ensureMatcapOrAlphaShader(
      skinned,
      isMatcap,
      hasMatcapTex,
      hasAlpha,
      props,
    );
    if (shaderKey === undefined) return undefined;
    const shadowShaderKey = hasAlpha
      ? this.ensureAlphaMapShadowShader(hasMatcapTex, props.shadowCullMode)
      : undefined;
    const extraParams = this.packAlphaMapUvParams(alphaMap);
    const customBindings = this.buildMatcapOrAlphaBindings(
      effectiveTextures,
      samplerKey,
      alphaMap,
      alphaTex?.key,
      matcapMap,
      matcapTex?.key,
    );
    return {
      shaderKey,
      ...(shadowShaderKey === undefined ? {} : { shadowShaderKey }),
      extraParams,
      ...(customBindings === undefined ? {} : { customBindings }),
      ...(alphaMap !== undefined ? { alphaMap, alphaMapVer: alphaMap.version } : {}),
      ...(matcapMap !== undefined ? { matcapMap, matcapMapVer: matcapMap.version } : {}),
    };
  }

  private resolveMaterialEnvCubeSetup(
    m: ThreeMaterialLike,
    props: ExtractedMaterialProps,
    skinned: boolean,
    primitiveTopology: KernelPrimitiveTopology,
    effectiveTextures: MaterialTextures,
    samplerKey: string | undefined,
  ):
    | {
        readonly shaderKey: string;
        readonly extraParams: Float32Array;
        readonly customBindings: readonly KernelStandardMaterialCustomBinding[];
        readonly envMap?: Texture | undefined;
        readonly envMapVer?: number | undefined;
        readonly specIntensityMap?: Texture | undefined;
        readonly specIntensityMapVer?: number | undefined;
        readonly specIntensityScalar?: number | undefined;
      }
    | undefined {
    const envMap = m.envMap ?? undefined;
    const specMap = m.specularIntensityMap ?? undefined;
    if (
      (envMap === undefined && specMap === undefined) ||
      primitiveTopology !== 'triangle-list' ||
      !this.renderer.supportsScene4Bgl
    ) {
      return undefined;
    }
    const envCube = envMap !== undefined ? this.ensureEnvironmentCubemap(envMap) : undefined;
    const specTex = specMap !== undefined ? this.ensureTexture(specMap) : undefined;
    if (envCube === undefined && specTex === undefined) return undefined;

    const shaderKey = this.ensureMaterialExtShader(
      skinned,
      envCube !== undefined,
      specTex !== undefined,
      props,
    );
    if (shaderKey === undefined) return undefined;

    const customBindings = buildMaterialExtBindings(
      effectiveTextures,
      samplerKey,
      envCube,
      specTex,
    );
    const specScalar = m.specularIntensity ?? 1.0;
    return {
      shaderKey,
      extraParams: new Float32Array([
        envCube !== undefined ? 1.0 : 0.0,
        envCube !== undefined ? Math.max(0, envCube.mipCount - 1) : 0.0,
        envCube?.prefiltered ? 1.0 : 0.0,
        specScalar,
      ]),
      customBindings,
      ...(envCube !== undefined && envMap !== undefined
        ? { envMap, envMapVer: envMap.version }
        : {}),
      ...(specTex !== undefined && specMap !== undefined
        ? {
            specIntensityMap: specMap,
            specIntensityMapVer: specMap.version,
            specIntensityScalar: specScalar,
          }
        : {}),
    };
  }

  private buildMatEnvEntryFields(
    matEnv:
      | {
          readonly shaderKey: string;
          readonly extraParams: Float32Array;
          readonly customBindings?: readonly KernelStandardMaterialCustomBinding[] | undefined;
          readonly envMap?: Texture | undefined;
          readonly envMapVer?: number | undefined;
          readonly specIntensityMap?: Texture | undefined;
          readonly specIntensityMapVer?: number | undefined;
          readonly specIntensityScalar?: number | undefined;
          readonly alphaMap?: Texture | undefined;
          readonly alphaMapVer?: number | undefined;
          readonly matcapMap?: Texture | undefined;
          readonly matcapMapVer?: number | undefined;
          readonly lightMap?: Texture | undefined;
          readonly lightMapVer?: number | undefined;
          readonly lightMapIntensity?: number | undefined;
          readonly bumpMap?: Texture | undefined;
          readonly bumpMapVer?: number | undefined;
          readonly bumpScale?: number | undefined;
          readonly clearcoatMap?: Texture | undefined;
          readonly clearcoatMapVer?: number | undefined;
        }
      | undefined,
  ): Partial<DirectMaterialEntry> {
    if (matEnv === undefined) return {};
    return {
      matEnvCubeShaderKey: matEnv.shaderKey,
      matEnvCubeExtraParams: matEnv.extraParams,
      ...(matEnv.customBindings === undefined ? {} : { matEnvCubeBindings: matEnv.customBindings }),
      ...(matEnv.envMap === undefined
        ? {}
        : { matEnvMap: matEnv.envMap, matEnvMapVer: matEnv.envMapVer }),
      ...(matEnv.specIntensityMap === undefined
        ? {}
        : {
            specIntensityMap: matEnv.specIntensityMap,
            specIntensityMapVer: matEnv.specIntensityMapVer,
            specIntensityScalar: matEnv.specIntensityScalar,
          }),
      ...(matEnv.alphaMap === undefined
        ? {}
        : { alphaMap: matEnv.alphaMap, alphaMapVer: matEnv.alphaMapVer }),
      ...(matEnv.matcapMap === undefined
        ? {}
        : { matcapMap: matEnv.matcapMap, matcapMapVer: matEnv.matcapMapVer }),
      ...(matEnv.lightMap === undefined
        ? {}
        : {
            lightMap: matEnv.lightMap,
            lightMapVer: matEnv.lightMapVer,
            lightMapIntensity: matEnv.lightMapIntensity,
          }),
      ...(matEnv.bumpMap === undefined
        ? {}
        : { bumpMap: matEnv.bumpMap, bumpMapVer: matEnv.bumpMapVer, bumpScale: matEnv.bumpScale }),
      ...(matEnv.clearcoatMap === undefined
        ? {}
        : { clearcoatMap: matEnv.clearcoatMap, clearcoatMapVer: matEnv.clearcoatMapVer }),
    };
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
    matEnv: Parameters<ThreeDirectAssetCache['buildMatEnvEntryFields']>[0],
    geometry?: BufferGeometry,
    customShadowShaderKey?: string,
  ): DirectMaterialEntry {
    const rec = this.renderer.getMaterialRecord(key);
    const tslFields = this.buildTslEntryFields(m, primitiveTopology, tsl, customBind, geometry);
    return {
      key,
      materialId,
      ...props,
      baseColor: [...props.baseColor],
      emissive: [...props.emissive],
      sheenColor: [...props.sheenColor],
      uvTransform: [...props.uvTransform],
      skinned,
      queue: rec?.queue ?? (props.transparent ? 3000 : props.masked ? 2450 : 2000),
      samplerId: samplerKey === undefined ? undefined : this.renderer.getSamplerId(samplerKey),
      textures,
      flipYMap: textures.mapTex?.source.flipY === true,
      lastExternalTexVer: this.externalTexVersion,
      ...tslFields,
      ...this.buildMatEnvEntryFields(matEnv),
      ...(customShadowShaderKey === undefined ? {} : { customShadowShaderKey }),
      lastCheckedEpoch: this.frameEpoch,
    };
  }

  private resolveBuiltInPipelineShader(
    props: ExtractedMaterialProps,
    skinned: boolean,
    primitiveTopology: KernelPrimitiveTopology,
  ): { readonly shaderKey: string; readonly extraParams: Float32Array } | undefined {
    if (primitiveTopology !== 'triangle-list' || !this.renderer.supportsScene4Bgl) {
      return undefined;
    }
    const needsCustom =
      props.isNormalMaterial ||
      props.blendState !== undefined ||
      props.alphaToCoverage ||
      !props.colorWrite ||
      props.depthStencil !== undefined;
    if (!needsCustom) return undefined;
    const shaderKey = `three-mat-pipe:${skinned ? 's' : 'r'}:${props.isNormalMaterial ? 'n' : 'p'}:${props.blendKey}:${props.alphaToCoverage ? 'a2c' : 'no'}:${props.colorWrite ? 'cw' : 'ncw'}:${props.stencilKey}`;
    if (!this.registeredTslShaders.has(shaderKey)) {
      const wgsl = buildKernel4BglCustomSurfaceWgsl({
        skinned,
        extraVec4Count: 0,
        fsSurfaceWgsl: props.isNormalMaterial ? NORMAL_MATERIAL_SURFACE_WGSL : '',
        ...(props.isNormalMaterial ? { unlit: true } : {}),
      });
      const reg = this.renderer.registerCustomShader(shaderKey, wgsl, {
        skinned,
        ...(props.blendState === undefined ? {} : { blendState: props.blendState }),
        ...(props.alphaToCoverage ? { alphaToCoverage: true } : {}),
        ...(!props.colorWrite ? { colorWrite: false } : {}),
        ...(props.depthStencil === undefined ? {} : { depthStencil: props.depthStencil }),
        label: shaderKey,
      });
      if (!reg.ok) return undefined;
      this.registeredTslShaders.add(shaderKey);
    }
    return { shaderKey, extraParams: new Float32Array(0) };
  }

  private resolveNonTslMaterialExtensions(
    m: ThreeMaterialLike,
    props: ExtractedMaterialProps,
    skinned: boolean,
    primitiveTopology: KernelPrimitiveTopology,
    effectiveTextures: MaterialTextures,
    samplerKey: string | undefined,
    geometry?: BufferGeometry,
  ) {
    const matcapAlpha = this.resolveMatcapOrAlphaSetup(
      m,
      props,
      skinned,
      primitiveTopology,
      effectiveTextures,
      samplerKey,
    );
    if (matcapAlpha !== undefined)
      return { extMat: matcapAlpha, shadowKey: matcapAlpha.shadowShaderKey };
    const matEnv = this.resolveMaterialEnvCubeSetup(
      m,
      props,
      skinned,
      primitiveTopology,
      effectiveTextures,
      samplerKey,
    );
    if (matEnv !== undefined) return { extMat: matEnv, shadowKey: undefined };
    const multiUvMap = this.resolveMultiUvMapSetup(
      m,
      props,
      skinned,
      primitiveTopology,
      effectiveTextures,
      samplerKey,
      geometry,
    );
    if (multiUvMap !== undefined) return { extMat: multiUvMap, shadowKey: undefined };
    const bumpCc = resolveBumpClearcoatMapSetup(
      {
        renderer: this.renderer,
        registeredShaders: this.registeredTslShaders,
        ensureTexture: (tex) => this.ensureTexture(tex),
        ensureSamplerKeyForTexture: (tex) => this.ensureSamplerKeyForTexture(tex),
      },
      m,
      props,
      skinned,
      primitiveTopology,
      effectiveTextures,
      samplerKey,
    );
    if (bumpCc !== undefined) return { extMat: bumpCc, shadowKey: undefined };
    const pipeShader = this.resolveBuiltInPipelineShader(props, skinned, primitiveTopology);
    return { extMat: pipeShader, shadowKey: undefined };
  }

  private resolveCustomShadowShaderKey(
    m: ThreeMaterialLike,
    props: ExtractedMaterialProps,
    skinned: boolean,
    primitiveTopology: KernelPrimitiveTopology,
    tslShadowKey: string | undefined,
    extShadowKey: string | undefined,
  ): string | undefined {
    const explicit = tslShadowKey ?? extShadowKey;
    if (explicit !== undefined) return explicit;
    if (
      primitiveTopology !== 'triangle-list' ||
      skinned ||
      !this.renderer.supportsScene4Bgl ||
      props.shadowCullMode === 'none'
    ) {
      return undefined;
    }
    if (m.shadowSide == null && props.shadowCullMode === props.cullMode) {
      return undefined;
    }
    return this.ensureShadowCullShader(props.shadowCullMode);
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
    const props = extractMaterialProps(m, mirrored, cullOverride);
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
        ? this.resolveNonTslMaterialExtensions(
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
    const customShadowKey = this.resolveCustomShadowShaderKey(
      m,
      props,
      skinned,
      primitiveTopology,
      tsl?.plan.shadowShaderKey,
      nonTsl?.shadowKey,
    );
    const key = `three-mat-${this.nextId++}`;
    const input = this.buildMaterialInput(
      key,
      m,
      props,
      skinned,
      primitiveTopology,
      samplerKey,
      effectiveTextures,
      tsl?.shaderKey ?? extMat?.shaderKey,
      tsl?.extraParams ?? extMat?.extraParams,
      customBind?.customBindings ??
        (extMat !== undefined && 'customBindings' in extMat ? extMat.customBindings : undefined),
      customShadowKey,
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
        resolveMultiUvSecondaryAttrName(material as ThreeMaterialLike, geometry) !== undefined)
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

  private getTslPlanFrameSnapshot(material: Material, plan: DirectNodeSurfacePlan) {
    let byPlan = this.tslPlanFrameCheck.get(material);
    let snap = byPlan?.get(plan);
    if (
      snap !== undefined &&
      snap.epoch === this.frameEpoch &&
      snap.externalTexVer === this.externalTexVersion
    ) {
      return snap;
    }
    const rootsOk = surfaceRootsMatchSnapshot(material, plan.rootsSnapshot);
    const texCount = rootsOk
      ? readDirectNodeSurfaceTexturesInto(plan, material, this.tslTexScratch)
      : 0;
    if (snap === undefined) {
      snap = {
        epoch: this.frameEpoch,
        externalTexVer: this.externalTexVersion,
        rootsOk,
        texCount,
        texRefs: new Array(texCount),
        texVers: new Array(texCount),
        extIds: new Array(texCount),
      };
      if (byPlan === undefined) {
        byPlan = new Map();
        this.tslPlanFrameCheck.set(material, byPlan);
      }
      byPlan.set(plan, snap);
    } else {
      snap.epoch = this.frameEpoch;
      snap.externalTexVer = this.externalTexVersion;
      snap.rootsOk = rootsOk;
      snap.texCount = texCount;
      snap.texRefs.length = texCount;
      snap.texVers.length = texCount;
      snap.extIds.length = texCount;
    }
    for (let i = 0; i < texCount; i++) {
      const t = this.tslTexScratch[i];
      snap.texRefs[i] = t;
      snap.texVers[i] = t !== undefined ? t.version : -1;
      snap.extIds[i] = this.cachedTextureId(t);
    }
    return snap;
  }

  private tslSnapshotTexturesMatch(
    existing: DirectMaterialEntry,
    snap: ReturnType<ThreeDirectAssetCache['getTslPlanFrameSnapshot']>,
  ): boolean {
    const refs = existing.tslTexRefs;
    const vers = existing.tslTexVers;
    if (refs === undefined || vers === undefined) return true;
    if (snap.texCount !== refs.length) return false;
    const externalBindingsChanged = existing.lastExternalTexVer !== this.externalTexVersion;
    for (let i = 0; i < snap.texCount; i++) {
      if (snap.texRefs[i] !== refs[i] || snap.texVers[i] !== vers[i]) return false;
      if (externalBindingsChanged && snap.extIds[i] !== existing.tslExternalTexIds?.[i]) {
        return false;
      }
    }
    return true;
  }

  private readonly boundCachedTextureId = (t: Texture | undefined): number | undefined =>
    this.cachedTextureId(t);

  private hasTslBufferBindings(plan: DirectNodeSurfacePlan): boolean {
    return (
      plan.storageBindings.length > 0 ||
      plan.customInstAttrBinding !== undefined ||
      plan.customVertAttrBinding !== undefined
    );
  }

  private checkSingleVariantTslReuse(
    existing: DirectMaterialEntry,
    material: Material,
    plan: DirectNodeSurfacePlan,
    geometry?: BufferGeometry,
  ): 'incompatible' | 'clean' | 'dirty-params' {
    if (!surfaceRootsMatchSnapshot(material, plan.rootsSnapshot)) return 'incompatible';
    const refs = existing.tslTexRefs;
    const vers = existing.tslTexVers;
    if (
      refs !== undefined &&
      vers !== undefined &&
      !directNodeSurfaceTexturesMatchInline(
        plan,
        material,
        refs,
        vers,
        existing.lastExternalTexVer !== this.externalTexVersion,
        existing.tslExternalTexIds,
        this.boundCachedTextureId,
      )
    ) {
      return 'incompatible';
    }
    if (this.hasTslBufferBindings(plan) && !this.tslStorageBuffersUnchanged(existing, geometry)) {
      return 'incompatible';
    }
    const extra = existing.tslExtraParams;
    if (extra !== undefined) {
      const tslChanged = packDirectNodeSurfaceExtraParams(
        material,
        plan,
        this.elapsedSeconds,
        extra,
        this.activeCamera,
        this.viewportWidth,
        this.viewportHeight,
        this.viewportRect,
      );
      const lightsChanged = this.lightsOverride.packOverrideInto(material, plan, extra);
      if (tslChanged || lightsChanged) {
        return 'dirty-params';
      }
    }
    return 'clean';
  }

  private checkTslReuseState(
    existing: DirectMaterialEntry,
    material: Material,
    primitiveTopology: KernelPrimitiveTopology,
    geometry?: BufferGeometry,
  ): 'incompatible' | 'clean' | 'dirty-params' {
    const plan = existing.tslPlan;
    if (plan === undefined) {
      if (primitiveTopology === 'triangle-list' && hasAuthoredSurfaceNodes(material)) {
        if (
          existing.tslFailedRootsSnapshot !== undefined &&
          surfaceRootsMatchSnapshot(material, existing.tslFailedRootsSnapshot)
        ) {
          return 'clean';
        }
        return 'incompatible';
      }
      return 'clean';
    }
    this.ensureViewportDepthBound(plan);
    if (!this.sharedVariantMaterials.has(material)) {
      return this.checkSingleVariantTslReuse(existing, material, plan, geometry);
    }
    const snap = this.getTslPlanFrameSnapshot(material, plan);
    if (
      !snap.rootsOk ||
      !this.tslSnapshotTexturesMatch(existing, snap) ||
      (this.hasTslBufferBindings(plan) && !this.tslStorageBuffersUnchanged(existing, geometry))
    ) {
      return 'incompatible';
    }
    const extra = existing.tslExtraParams;
    if (extra !== undefined && this.packCachedTslExtraParams(existing, material, plan, extra)) {
      return 'dirty-params';
    }
    return 'clean';
  }

  private static syncExtraParamsFromSnapshot(
    existing: DirectMaterialEntry,
    out: Float32Array,
    cached: { readonly rev: number; readonly params: Float32Array },
  ): boolean {
    if (existing.tslExtraParamsRev === cached.rev) return false;
    const src = cached.params;
    if (existing.tslExtraParamsRev === undefined) {
      let changed = false;
      for (let i = 0; i < out.length; i++) {
        const v = src[i] as number;
        if (out[i] !== v) {
          out[i] = v;
          changed = true;
        }
      }
      existing.tslExtraParamsRev = cached.rev;
      return changed;
    }
    out.set(src);
    existing.tslExtraParamsRev = cached.rev;
    return true;
  }

  private packCachedTslExtraParams(
    existing: DirectMaterialEntry,
    material: Material,
    plan: DirectNodeSurfacePlan,
    out: Float32Array,
  ): boolean {
    let byShader = this.tslExtraFrameCache.get(material);
    let cached = byShader?.get(plan.shaderKey);
    if (
      cached !== undefined &&
      cached.epoch === this.frameEpoch &&
      cached.params.length === out.length
    ) {
      return ThreeDirectAssetCache.syncExtraParamsFromSnapshot(existing, out, cached);
    }
    if (cached !== undefined && cached.params.length === out.length) {
      const tslChanged = packDirectNodeSurfaceExtraParams(
        material,
        plan,
        this.elapsedSeconds,
        cached.params,
        this.activeCamera,
        this.viewportWidth,
        this.viewportHeight,
        this.viewportRect,
      );
      const lightsChanged = this.lightsOverride.packOverrideInto(material, plan, cached.params);
      const changed = tslChanged || lightsChanged;
      cached.epoch = this.frameEpoch;
      if (changed) cached.rev += 1;
      return ThreeDirectAssetCache.syncExtraParamsFromSnapshot(existing, out, cached);
    }
    const tslChanged = packDirectNodeSurfaceExtraParams(
      material,
      plan,
      this.elapsedSeconds,
      out,
      this.activeCamera,
      this.viewportWidth,
      this.viewportHeight,
      this.viewportRect,
    );
    const lightsChanged = this.lightsOverride.packOverrideInto(material, plan, out);
    const changed = tslChanged || lightsChanged;
    if (byShader === undefined) {
      byShader = new Map();
      this.tslExtraFrameCache.set(material, byShader);
    }
    cached = { epoch: this.frameEpoch, rev: 1, params: new Float32Array(out) };
    byShader.set(plan.shaderKey, cached);
    existing.tslExtraParamsRev = 1;
    return changed;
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

  private refreshMaterialScalars(
    existing: DirectMaterialEntry,
    material: Material,
    skinned: boolean,
    primitiveTopology: KernelPrimitiveTopology,
    tex: MaterialTextures,
    mirrored = false,
    cullOverride?: 'back' | 'front',
  ): void {
    const props = extractMaterialProps(material, mirrored, cullOverride);
    const alphaMap = (material as ThreeMaterialLike).alphaMap ?? undefined;
    if (alphaMap !== undefined && existing.matEnvCubeExtraParams !== undefined) {
      existing.matEnvCubeExtraParams.set(this.packAlphaMapUvParams(alphaMap));
    }
    const input = this.buildMaterialInput(
      existing.key,
      material,
      props,
      skinned,
      primitiveTopology,
      undefined,
      tex,
      existing.tslShaderKey ?? existing.tslPlan?.shaderKey ?? existing.matEnvCubeShaderKey,
      existing.tslExtraParams ?? existing.matEnvCubeExtraParams,
      existing.tslCustomBindings ?? existing.matEnvCubeBindings,
      existing.customShadowShaderKey ?? existing.tslPlan?.shadowShaderKey,
    );
    this.renderer.ensureMaterial(input);
    existing.baseColor[0] = props.baseColor[0];
    existing.baseColor[1] = props.baseColor[1];
    existing.baseColor[2] = props.baseColor[2];
    existing.baseColor[3] = props.baseColor[3];
    existing.emissive[0] = props.emissive[0];
    existing.emissive[1] = props.emissive[1];
    existing.emissive[2] = props.emissive[2];
    existing.roughness = props.roughness;
    existing.metallic = props.metallic;
    existing.clearcoat = props.clearcoat;
    existing.clearcoatRoughness = props.clearcoatRoughness;
    existing.sheen = props.sheen;
    existing.sheenColor[0] = props.sheenColor[0];
    existing.sheenColor[1] = props.sheenColor[1];
    existing.sheenColor[2] = props.sheenColor[2];
    existing.sheenRoughness = props.sheenRoughness;
    existing.ior = props.ior;
    existing.transmission = props.transmission;
    existing.anisotropy = props.anisotropy;
    existing.anisotropyRotation = props.anisotropyRotation;
    existing.specularIntensity = props.specularIntensity;
    existing.alphaCutoff = props.alphaCutoff;
    existing.normalScale = props.normalScale;
    existing.normalScaleY = props.normalScaleY;
    existing.occlusionStrength = props.occlusionStrength;
    existing.envMapIntensity = props.envMapIntensity;
    existing.fog = props.fog;
    existing.vertexColors = props.vertexColors;
    existing.flatShading = props.flatShading;
    existing.alphaHash = props.alphaHash;
    existing.alphaToCoverage = props.alphaToCoverage;
    existing.premultipliedAlpha = props.premultipliedAlpha;
    existing.noBlending = props.noBlending;
    existing.uvTransform[0] = props.uvTransform[0];
    existing.uvTransform[1] = props.uvTransform[1];
    existing.uvTransform[2] = props.uvTransform[2];
    existing.uvTransform[3] = props.uvTransform[3];
    existing.uvTransform[4] = props.uvTransform[4];
    existing.uvTransform[5] = props.uvTransform[5];
    existing.flipYMap = tex.mapTex?.source.flipY === true;
  }

  private buildMaterialInput(
    key: string,
    material: Material,
    props: ExtractedMaterialProps,
    skinned: boolean,
    primitiveTopology: KernelPrimitiveTopology,
    samplerKey: string | undefined,
    tex: MaterialTextures,
    customShaderKey?: string,
    extraParams?: Float32Array,
    customBindings?: readonly KernelStandardMaterialCustomBinding[],
    customShadowShaderKey?: string,
  ): KernelStandardMaterialInput {
    return {
      key,
      baseColor: props.baseColor,
      emissive: props.emissive,
      roughness: props.roughness,
      metallic: props.metallic,
      clearcoat: props.clearcoat,
      clearcoatRoughness: props.clearcoatRoughness,
      sheen: props.sheen,
      sheenColor: props.sheenColor,
      sheenRoughness: props.sheenRoughness,
      ior: props.ior,
      transmission: props.transmission,
      anisotropy: props.anisotropy,
      anisotropyRotation: props.anisotropyRotation,
      specularIntensity: props.specularIntensity,
      normalScale: props.normalScale,
      normalScaleY: props.normalScaleY,
      occlusionStrength: props.occlusionStrength,
      envMapIntensity: props.envMapIntensity,
      alphaMode: props.transparent ? 'blend' : props.masked ? 'mask' : 'opaque',
      alphaCutoff: props.alphaCutoff,
      ...(!props.transparent && props.stencilWrite && !props.colorWrite ? { queue: 1900 } : {}),
      transparent: props.transparent,
      additive: props.additive,
      unlit: props.unlit,
      fog: props.fog,
      vertexColors: props.vertexColors,
      flatShading: props.flatShading,
      alphaHash: props.alphaHash,
      alphaToCoverage: props.alphaToCoverage,
      premultipliedAlpha: props.premultipliedAlpha,
      noBlending: props.noBlending,
      mirroredFrontFace: props.mirroredFrontFace,
      depthWrite: props.depthWrite,
      depthTest: props.depthTest,
      doubleSided: props.doubleSided,
      cullMode: props.cullMode,
      uvTransform: props.uvTransform,
      skinned,
      ...(customShaderKey === undefined ? {} : { customShaderKey }),
      ...(customShadowShaderKey === undefined ? {} : { customShadowShaderKey }),
      ...(extraParams === undefined ? {} : { extraParams }),
      ...(customBindings === undefined ? {} : { customBindings }),
      ...(primitiveTopology === 'triangle-list' ? {} : { primitiveTopology }),
      ...(samplerKey === undefined ? {} : { samplerKey }),
      ...(this.shouldFlipYExternalBaseColor(tex.mapTex) ? { flipYBaseColor: true } : {}),
      baseColorTextureKey: tex.mapTex?.key,
      normalTextureKey: tex.normTex?.key,
      metallicRoughnessTextureKey: tex.mrTex?.key,
      emissiveTextureKey: tex.emTex?.key,
      occlusionTextureKey: tex.aoTex?.key,
      label: material.name || `three.mat.${material.id}`,
    };
  }
}
