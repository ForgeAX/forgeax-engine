import {
  assertMaterialStaticSelection,
  findMaterialPassProgram,
  type MaterialRenderProjection,
  selectMaterialPassProgram,
  VIDEO_SOURCE_PROVIDER_KEY,
} from '@forgeax/engine-assets-runtime';
import {
  runtimeAssetReference,
  runtimeAssetSource,
  runtimeAssets,
} from '@forgeax/engine-assets-runtime/internal';
import { parseKtx2 } from '@forgeax/engine-codec/ktx2';
import { Time, type World } from '@forgeax/engine-ecs';
import {
  copyMeshAttribute,
  decodeTangentFrame32,
  deriveVertexLayoutProjection,
  deriveVertexLayoutProjectionFromMask,
  meshAttributeLayout,
  meshAttributeWindow,
} from '@forgeax/engine-geometry';
import { decodeClusterLodBin } from '@forgeax/engine-pack';
import { AssetGuid } from '@forgeax/engine-pack/guid';
import type { MaterialCookRasterContext } from '@forgeax/engine-pack/material-cook';
import {
  type ActiveMediumSurfaceArtifactCore,
  buildExpandedClusterLodMeshFromDecoded,
  computeRenderMaterialContextShape,
  type ExpandedClusterLodMesh,
  KernelAssetBridgeCore,
  type KernelAssetBridgeHooks,
  type KernelAssetBridgeRegistryLike,
  type KernelBridgeSubmeshMeta,
  type KernelLodChainMeta,
  type KernelResourceKey,
  type KernelSceneSource,
  type MaterialAdmissionRegistryLike,
  MaterialChainSnapshotCache,
  type MaterialSnapshotReaderLike,
  type PublishedCanvasFrameCore,
  packDeformableMeshFromAttributeWindows,
  packKernelMeshFromAttributeWindows,
  type CachedMaterialFacts as RK_CachedMaterialFacts,
  resolveShadowCasterCookedArtifact as RK_resolveShadowCasterCookedArtifact,
  type SubsurfaceProfileEntry,
} from '@forgeax/engine-render-kernel';
import type * as T from '@forgeax/engine-types';
import type { RhiCaps } from '@forgeax/engine-types/internal/rhi';
import {
  getMediumSurfaceCompiler,
  isSingleLayerMediumMaterialAsset,
  MEDIUM_EXTRA_GROUP1_LAYOUT,
  readSingleLayerMediumModuleName,
} from './medium-surface-registry';
export type ActiveMediumSurfaceArtifact = ActiveMediumSurfaceArtifactCore;
export type PublishedCanvasFrameInput = PublishedCanvasFrameCore;
export type EcsMeshSubmeshMeta = KernelBridgeSubmeshMeta;
export type CachedMaterialFacts = RK_CachedMaterialFacts;
export function renderMaterialContext(
  caps: Pick<RhiCaps, 'backendKind' | 'storageBuffer'>,
  limits?: Readonly<{ maxSampledTexturesPerShaderStage?: number }>,
  visibleSurface = false,
): { readonly materialContext?: MaterialCookRasterContext } {
  return computeRenderMaterialContextShape(caps, limits, visibleSurface) as {
    readonly materialContext?: MaterialCookRasterContext;
  };
}
const WEBGPU_STORAGE_DEVICE = renderMaterialContext({ backendKind: 'webgpu', storageBuffer: true })
  .materialContext as MaterialCookRasterContext;
export function buildKernelVerticesFromMeshAsset(
  mesh: T.MeshAsset,
  uvChannel: 'uv' | 'uv1' = 'uv',
  options?: {
    readonly preferTangentFrame32?: boolean | undefined;
    readonly includeSplitStreams?: boolean | undefined;
  },
) {
  const res = packKernelMeshFromAttributeWindows(
    mesh,
    (k) => meshAttributeWindow(mesh, k as 'position'),
    (k) => {
      const r = mesh.attributes.tangentFrame ? copyMeshAttribute(mesh, k) : undefined;
      return r instanceof Float32Array ? r : undefined;
    },
    uvChannel,
    options?.preferTangentFrame32 === true,
    options?.includeSplitStreams !== false,
  );
  if (options?.includeSplitStreams === false) {
    const { splitVertexData: _s, vertexStreams: _vs, ...rest } = res;
    return rest;
  }
  return res;
}
export function packDeformableMeshFromAsset(mesh: T.MeshAsset) {
  return packDeformableMeshFromAttributeWindows(
    mesh,
    (k) => meshAttributeWindow(mesh, k as 'position'),
    (k) => {
      const r = mesh.attributes.tangentFrame ? copyMeshAttribute(mesh, k) : undefined;
      return r instanceof Float32Array ? r : undefined;
    },
  );
}
function expandClusterLodMesh(
  asset: T.MeshAsset,
  generation: number,
): ExpandedClusterLodMesh | undefined {
  if (!(asset.clusterLod instanceof Uint8Array)) return undefined;
  const decodedRes = decodeClusterLodBin(asset.clusterLod);
  if (!decodedRes.ok) return undefined;
  return buildExpandedClusterLodMeshFromDecoded(
    asset,
    generation,
    decodedRes.value,
    (mask, expectedStride) => {
      const proj = deriveVertexLayoutProjectionFromMask(mask);
      return proj.ok && proj.value.arrayStride === expectedStride
        ? meshAttributeLayout(proj.value)
        : undefined;
    },
  );
}
function copyRuntimeAsset(owner: object, handle: T.AssetHandle) {
  return runtimeAssets(owner, 'direct-snapshot')?.read<unknown>(handle, 'copy');
}

function borrowRuntimeAsset(owner: object, handle: T.AssetHandle) {
  return runtimeAssets(owner, 'direct-snapshot')?.borrowStored<unknown>(handle);
}

const ASSET_BRIDGE_HOOKS: KernelAssetBridgeHooks = {
  copyAsset: copyRuntimeAsset,
  borrowAsset: borrowRuntimeAsset,
  expandClusterLodMesh,
  resolveGuid: (owner, guid) => {
    try {
      return runtimeAssetReference(owner, guid);
    } catch {
      return undefined;
    }
  },
  meshRanges: {
    getAttributeWindow: (mesh, key) => meshAttributeWindow(mesh, key),
    deriveVertexLayout: (attrs) => deriveVertexLayoutProjection(attrs),
    decodeTangentFrame32: (packed, out, dst) => decodeTangentFrame32(packed, out, dst),
  },
  selection: {
    assertStaticSelection(staticSwitches, projection, material, asset) {
      assertMaterialStaticSelection(
        staticSwitches,
        projection as MaterialRenderProjection | undefined,
        material,
        asset,
      );
    },
    findPassProgram(projection, passName, context, address, vertexColorAvailable) {
      return findMaterialPassProgram(
        projection as unknown as MaterialRenderProjection,
        passName,
        context as unknown as MaterialCookRasterContext,
        address,
        vertexColorAvailable,
      );
    },
    selectPassProgram(projection, passName, context, address, vertexColorAvailable) {
      return selectMaterialPassProgram(
        projection as unknown as MaterialRenderProjection,
        passName,
        context as unknown as MaterialCookRasterContext,
        address,
        vertexColorAvailable,
      );
    },
  },
  packMeshVertices: (mesh, tf32, includeSplitStreams) =>
    buildKernelVerticesFromMeshAsset(mesh, 'uv', {
      preferTangentFrame32: tf32,
      includeSplitStreams,
    }),
  packMeshVerticesUv1: (mesh) =>
    buildKernelVerticesFromMeshAsset(mesh, 'uv1', { preferTangentFrame32: false }),
  isSingleLayerMedium: isSingleLayerMediumMaterialAsset,
  readSingleLayerMediumModule: readSingleLayerMediumModuleName,
  compileSingleLayerMedium: (asset, rawWgsl, opts) => {
    const compiler = getMediumSurfaceCompiler();
    if (compiler === undefined) {
      throw new Error(
        'compileSingleLayerMedium requires cloudSyncPlugin (@forgeax/engine-render/cloud)',
      );
    }
    return compiler.compileSingleLayerMedium(asset, rawWgsl, opts);
  },
  mediumExtraGroup1Layout: MEDIUM_EXTRA_GROUP1_LAYOUT,
  registerCompiledSurfaceArtifact: (reg, matKey, wgsl, templateId, surfaceMod, isMedium) =>
    getMediumSurfaceCompiler()?.registerCompiledSurfaceArtifact(
      reg,
      matKey,
      wgsl,
      templateId,
      surfaceMod,
      isMedium,
    ),
  async transcodeEncodedTexture(bytes) {
    const { transcodeBasis, transcodeKtx2 } = await import('@forgeax/engine-codec/basis');
    const parsed = parseKtx2(bytes);
    const decoded = parsed.ok
      ? await transcodeKtx2(parsed.value, 'rgba8unorm')
      : await transcodeBasis(bytes, 'rgba8unorm');
    const mip0 = decoded.ok ? decoded.value.mips[0] : undefined;
    return mip0
      ? { width: mip0.width, height: mip0.height, data: new Uint8Array(mip0.data) }
      : undefined;
  },
  resolveVideoSource(world, handle) {
    const w = world as World | undefined;
    if (!w) return undefined;
    const clip = handle as T.AssetHandle<'video'>;
    if (typeof w.hasResource === 'function' && w.hasResource(VIDEO_SOURCE_PROVIDER_KEY)) {
      const d = w.getResource(VIDEO_SOURCE_PROVIDER_KEY).getSource(0 as never, clip);
      if (d !== undefined) return d;
    }
    const raw = (
      w as unknown as {
        readonly resources?: ReadonlyMap<
          { readonly name?: string },
          { getSource?: (e: unknown, c: unknown) => unknown }
        >;
      }
    ).resources;
    if (!raw) return undefined;
    let found: unknown;
    for (const [k, v] of raw) {
      if (k?.name === 'VideoSourceProvider' && typeof v?.getSource === 'function') {
        const c = v.getSource(0 as never, clip);
        if (c !== undefined) found = c;
      }
    }
    return found;
  },
};
const getReg = (w: World): KernelAssetBridgeRegistryLike | undefined => {
  const c = (w as { readonly assets?: unknown }).assets;
  return c &&
    typeof c === 'object' &&
    typeof (c as Partial<KernelAssetBridgeRegistryLike>).snapshot === 'function'
    ? (c as KernelAssetBridgeRegistryLike)
    : undefined;
};
function resolveCacheKey(world: World, h: T.AssetHandle): string | number {
  const owner = (world as { readonly assets?: T.AssetReferenceOwner }).assets;
  if (owner) {
    try {
      const g = runtimeAssetSource(owner, h);
      if (typeof g === 'string' && g.length > 0) return `${g}#${Number(h)}`;
    } catch {}
  }
  return Number(h);
}
function resolveParent(
  world: World,
  reg: MaterialSnapshotReaderLike | undefined,
  p: unknown,
): number | undefined {
  if (typeof p === 'number' && p > 0) return p;
  const gs =
    typeof p === 'string'
      ? p
      : p && typeof p === 'object'
        ? AssetGuid.format(p as T.AssetGuid)
        : '';
  if (gs.length > 0) {
    const f = reg?.findByGuid?.(gs);
    if (f !== undefined && Number(f) > 0) return Number(f);
    const owner = (world as { readonly assets?: T.AssetReferenceOwner }).assets;
    if (owner) {
      try {
        const r = runtimeAssetReference(owner, gs);
        if (r !== undefined && Number(r) > 0) return Number(r);
      } catch {}
    }
  }
  return undefined;
}
function readElapsedSeconds(world: World): number {
  return typeof world.hasResource === 'function' && world.hasResource(Time)
    ? (world.getResource(Time) as { readonly elapsed: number }).elapsed
    : 0;
}
const EMPTY_SUBSURFACE_PROFILES: readonly SubsurfaceProfileEntry[] = Object.freeze([]);
function appendSubsurfaceProfile(
  out: SubsurfaceProfileEntry[] | undefined,
  sub: Omit<SubsurfaceProfileEntry, 'id'> | undefined,
): SubsurfaceProfileEntry[] | undefined {
  if (!sub) return out;
  if (out === undefined) return [{ id: 1, ...sub }];
  if (out.length >= 16) return out;
  for (let i = 0; i < out.length; i++) {
    if ((out[i] as SubsurfaceProfileEntry).key === sub.key) return out;
  }
  out.push({ id: out.length + 1, ...sub });
  return out;
}
export class MaterialRevisionCache extends MaterialChainSnapshotCache {
  constructor() {
    super(copyRuntimeAsset);
  }

  private lastReg: unknown;
  read(world: World, handle: T.AssetHandle): CachedMaterialFacts | undefined {
    const reg = getReg(world);
    if (reg !== this.lastReg) {
      this.clear();
      this.lastReg = reg;
    }
    return this.readWithOwner(reg, handle, world, resolveCacheKey, resolveParent);
  }
  collectSubsurfaceProfiles(
    world: World,
    handles: Iterable<number>,
  ): readonly SubsurfaceProfileEntry[] {
    let out: SubsurfaceProfileEntry[] | undefined;
    if (Array.isArray(handles)) {
      for (let i = 0; i < handles.length; i++) {
        out = appendSubsurfaceProfile(
          out,
          this.read(world, handles[i] as T.AssetHandle)?.subsurface,
        );
      }
      return out === undefined ? EMPTY_SUBSURFACE_PROFILES : out;
    }
    for (const h of handles) {
      out = appendSubsurfaceProfile(out, this.read(world, h as T.AssetHandle)?.subsurface);
    }
    return out === undefined ? EMPTY_SUBSURFACE_PROFILES : out;
  }
}
export class EcsAssetBridge extends KernelAssetBridgeCore {
  expandClusterLodMesh = expandClusterLodMesh;
  readonly materialCache = new MaterialRevisionCache();
  constructor(
    source: KernelSceneSource,
    deviceOrRegistry?: MaterialCookRasterContext | unknown,
    _gpuTextureSync?: unknown,
    explicitDevice?: MaterialCookRasterContext,
  ) {
    const device =
      explicitDevice ??
      (deviceOrRegistry && typeof deviceOrRegistry === 'object' && 'backend' in deviceOrRegistry
        ? (deviceOrRegistry as MaterialCookRasterContext)
        : WEBGPU_STORAGE_DEVICE);
    super(source, device, ASSET_BRIDGE_HOOKS);
  }
  ensureMesh(world: World, handle: T.AssetHandle): boolean {
    return this.syncCoreMesh(getReg(world), handle).needReupsert;
  }
  ensureMeshKey(world: World, handle: T.AssetHandle): KernelResourceKey | undefined {
    return this.ensureCoreMeshKey(getReg(world), handle);
  }
  syncMeshForDraw(world: World, handle: T.AssetHandle, drawMaterial?: T.AssetHandle) {
    const material = drawMaterial
      ? () => (this.ensureMaterial(world, drawMaterial) ? Number(drawMaterial) : undefined)
      : undefined;
    return this.syncCoreMesh(getReg(world), handle, material);
  }
  /**
   * Prepare the drawn layout of one rigid mesh and one explicit surface in the active World.
   * The caller retains both handles. This neither spawns an entity nor compiles a draw pipeline.
   */
  prepareMeshForMaterial(
    world: World,
    mesh: T.AssetHandle<'mesh'>,
    material: T.AssetHandle<'material'>,
  ): boolean {
    const reg = getReg(world);
    const key = Number(mesh);
    const mat = Number(material);
    if (!this.ensureMaterial(world, material) || this.isLightFunctionMaterial(mat)) return false;
    if (!this.syncCoreMesh(reg, mesh, () => mat).ok || this.getMaterialSlotFailure(mat, key, false))
      return false;
    if (!this.ensureMeshCompatibleMaterial(mat, key)) return false;
    return this.tryResolveCoreSubmeshMeshKey(reg, key, key, mat) !== undefined;
  }
  resolveMaterialTexture(
    world: World,
    val: T.MaterialValue | null | undefined,
    matKey: number,
  ): KernelResourceKey | undefined {
    this.setActiveWorld(world);
    return this.resolveTex(getReg(world), val, matKey);
  }
  ensureTexture(world: World, handle: T.AssetHandle): KernelResourceKey | undefined {
    this.setActiveWorld(world);
    return this.ensureCoreTexture(getReg(world), handle);
  }
  ensureMaterial(world: World, handle: T.AssetHandle): boolean {
    this.setActiveWorld(world);
    return this.ensureCoreMaterial(
      getReg(world),
      handle,
      this.materialCache.read(world, handle),
      readElapsedSeconds(world),
    );
  }
  ensureMaterialKey(world: World, handle: T.AssetHandle): KernelResourceKey | undefined {
    this.setActiveWorld(world);
    return this.ensureCoreMaterialKey(
      getReg(world),
      handle,
      this.materialCache.read(world, handle),
      readElapsedSeconds(world),
    );
  }
  resolveMeshLodChain(world: World, meshKey: number): KernelLodChainMeta | undefined {
    const reg = getReg(world);
    return this.resolveCoreMeshLodChain(reg, meshKey, (ref) => resolveParent(world, reg, ref));
  }
  resolveSubmeshMeshKey(
    world: World,
    meshKey: number,
    effectiveMeshKey: KernelResourceKey,
    rawMatKey: number,
    requireResident = false,
  ): KernelResourceKey {
    const key = this.resolveCoreSubmeshMeshKey(getReg(world), meshKey, effectiveMeshKey, rawMatKey);
    // Explicit lookups historically fall back to the original key. A draw or
    // preparation request requires the matching layout to be resident.
    return requireResident || key !== 0 ? key : effectiveMeshKey;
  }
  ensureMeshLodChain(world: World, meshKey: number): void {
    const reg = getReg(world);
    this.ensureCoreMeshLodChain(reg, meshKey, (ref) => resolveParent(world, reg, ref));
  }
  private activeFactsWorld: World | undefined;
  private readonly readActiveFacts = (h: T.AssetHandle): CachedMaterialFacts | undefined => {
    const w = this.activeFactsWorld;
    return w === undefined ? undefined : this.materialCache.read(w, h);
  };
  syncTrackedRevisions(world: World, elapsedSeconds?: number): ReadonlySet<number> | undefined {
    this.setActiveWorld(world);
    const prevWorld = this.activeFactsWorld;
    this.activeFactsWorld = world;
    try {
      return this.syncCoreTrackedRevisions(
        getReg(world),
        this.readActiveFacts,
        elapsedSeconds ?? readElapsedSeconds(world),
      );
    } finally {
      this.activeFactsWorld = prevWorld;
    }
  }
  syncSubsurfaceProfileSlots(world: World, keys: readonly number[]): boolean {
    this.setActiveWorld(world);
    const prevWorld = this.activeFactsWorld;
    this.activeFactsWorld = world;
    try {
      return this.syncCoreSubsurfaceProfileSlots(
        getReg(world),
        keys,
        this.readActiveFacts,
        readElapsedSeconds(world),
      );
    } finally {
      this.activeFactsWorld = prevWorld;
    }
  }
  override clear(): void {
    this.materialCache.clear();
    super.clear();
  }
}
export { EcsAssetBridge as EcsAssetSync };
export function resolveShadowCasterCookedArtifact(
  registry: MaterialAdmissionRegistryLike | undefined,
  key: number,
  asset: T.MaterialAsset,
  device: MaterialCookRasterContext,
) {
  return RK_resolveShadowCasterCookedArtifact(
    registry,
    key,
    asset,
    device,
    ASSET_BRIDGE_HOOKS.selection,
  );
}
export { expandClusterLodMesh as decodeAndExpandClusterLodMesh };

export function explainClusterLodDecodeFallbackReason(asset: T.MeshAsset): string | undefined {
  if (!(asset.clusterLod instanceof Uint8Array)) return undefined;
  if (asset.submeshes.length < 1) return 'cluster-lod-empty-submeshes';
  for (let i = 0; i < asset.submeshes.length; i++) {
    const sub = asset.submeshes[i];
    if (sub === undefined || (sub.topology !== undefined && sub.topology !== 'triangle-list')) {
      return 'cluster-lod-non-triangle-list';
    }
  }
  const decodedRes = decodeClusterLodBin(asset.clusterLod);
  if (!decodedRes.ok) return decodedRes.error.code;
  const decoded = decodedRes.value;
  const projRes = deriveVertexLayoutProjectionFromMask(decoded.header.attributeMask);
  if (!projRes.ok || projRes.value.arrayStride !== decoded.header.vertexStrideBytes) {
    return 'cluster-lod-unsupported-vertex-layout';
  }
  if (decoded.vertexBytes.byteLength % 4 !== 0) return 'cluster-lod-unaligned-vertex-bytes';
  if (asset.submeshes.length > 1 && decoded.fallbackSubmeshes.length !== asset.submeshes.length) {
    return 'cluster-lod-submesh-count-mismatch';
  }
  return undefined;
}
