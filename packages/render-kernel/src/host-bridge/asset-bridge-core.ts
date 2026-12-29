import type {
  KernelResourceKey,
  KernelSceneSource,
  KernelStandardMaterialCustomBinding,
  KernelStandardMaterialInput,
  KernelStandardMeshInput,
} from '@forgeax/engine-shader/kernel-srp';
import type * as T from '@forgeax/engine-types';
import type { KernelMeshVertexStreamDesc, KernelSamplerDesc } from '../contract.js';
import type { TextureId } from '../handles.js';
import { WGSL_KERNEL_4BGL_PBR } from '../pipeline/shaders.js';
import type { ExpandedClusterLodMesh } from './cluster-lod-helper.js';
import { resolveRenderTargetMaterialSource } from './contracts/target-contracts.js';
import {
  isSingleLayerWaterMaterialAsset,
  KernelCustomSurfaceSync,
  type ResolvedCustomSurfaceVelocityProgram,
  resolveCustomSurfaceVelocityProgram,
  type ShaderSourceProviderLike,
} from './custom-surface-sync.js';
import {
  EcsExternalTextureSync,
  type ExternalTextureSyncHostAdapter,
  extractExternalTextureSource,
  type KernelExternalTextureResolver,
  type MaterialImageDependencies,
  trackImageConsumer,
} from './external-texture-sync.js';
import {
  EcsGpuTextureSync,
  type GpuTextureBakeHostAdapter,
  type GpuTextureBakeRegistryLike,
} from './gpu-texture-sync.js';
import type { KernelLodChainMeta } from './lod-tracker.js';
import {
  getMaterialProjectionSafe,
  hasUntrackedSnapshotOverride,
  type MaterialAdmissionRegistryLike,
  type MaterialAdmissionShaderRegistryLike,
  type MaterialCookRasterContextLike,
  type MaterialProjectionLike,
  type MaterialSelectionHooks,
  MaterialSlotValidationCache,
  resolvePassCookedArtifactKey,
  resolveShadowCasterCookedArtifact,
  selectForwardPassIndices,
  type TrackedCustomParamMaterialState,
  type UncookedMaterialFailure,
  validateDeviceMaterialAdmission,
} from './material-admission.js';
import { EcsMaterialVariantsSync, extractMaterialStencilMeta } from './material-variants-sync.js';
import {
  type AssetChangeLike,
  type AssetObserverLike,
  align4IndexSlice,
  buildTrackedMeshSignature,
  classifyMeshDelta,
  type EcsMeshSyncStats,
  INCREMENTAL_MAX_DISJOINT_WRITES,
  INCREMENTAL_VERTEX_DENSE_RATIO,
  type MeshRangeLayoutHooks,
  type MeshSyncFallbackReason,
  mergePendingAssetChange,
  patchTrackedMeshVertexRanges,
  type TrackedMeshBufferState,
} from './mesh-ranges.js';
import {
  buildAssetBridgeMeshInput,
  buildSamplerDescFromAsset,
  type CachedMaterialFacts,
  type CanvasTextureSource,
  type CopyBridgeAsset,
  computeScrolledUvTransform,
  decodeKernelMaterialInput,
  deriveShadowVertexBufferLayouts,
  extractCanvasTextureSource,
  isDecodedMaterialUnlit,
  linearizeMaterialValues,
  packMaterialScalarParams,
  primaryUvTextureCandidate,
  readCanvasTextureState,
  renderTextureSourceKey,
  selectForwardMaterialPass,
  type TextureUvScrollSpec,
} from './scene-helpers.js';
import {
  reuploadDecodedTrackedTexture,
  type TrackedTextureLayoutMeta,
  tryUpdateTrackedTextureInPlace,
} from './texture-ranges.js';
import {
  buildLegacyVertexColorCompanionMesh,
  meshStreamUvMask,
  packLegacyVcSplitDirect,
} from './vertex-streams.js';
import { isLegacyFiveSlotMaterialInput } from './wave-e-material-extract.js';
export type ActiveMediumSurfaceArtifactCore = Readonly<
  Record<'materialKey' | 'materialHandle', number>
> & {
  readonly [P in 'wgsl' | 'receiptIdentity' | 'specializationKey']?: string | undefined;
} & {
  readonly receiptGeneration?: number | undefined;
  readonly customBindings?: readonly KernelStandardMaterialCustomBinding[] | undefined;
};
export type PublishedCanvasFrameCore = {
  readonly id?: string;
  readonly key?: string;
  readonly version: number;
  readonly flipY?: boolean;
  readonly disposed?: boolean;
  readonly frame?: VideoFrame;
  readonly width?: number;
  readonly height?: number;
  readonly data?: Uint8Array;
  readonly srgb?: boolean;
};
interface TrackedCanvasTextureCore {
  key: KernelResourceKey;
  readonly source: CanvasTextureSource;
  readonly sourceKey: string;
  version: number;
  width: number;
  height: number;
  external: boolean;
  materialKeys: Set<number>;
  readonly retiredBindings: Set<Set<number>>;
  cleanupAbort?: (() => void) | undefined;
}
export interface StreamedMeshBridge {
  admit(key: number, asset: T.MeshAsset, root: Uint8Array, split: boolean): T.MeshAsset | undefined;
  unloadMesh(key: number): boolean;
  resolveActiveMeshKey(key: number): string | undefined;
  getActiveSubmeshMeta(key: number): readonly KernelBridgeSubmeshMeta[] | undefined;
}

export type KernelBridgeSubmeshMeta = {
  readonly [P in 'firstIndex' | 'materialSlotIndex']?: number;
} & {
  readonly indexCount: number;
  readonly indexed: boolean;
  readonly firstElement: number;
  readonly elementCount: number;
  readonly materialSlot: number;
};
export type AssetSnapResult<V> = { readonly ok: true; readonly value: V } | { readonly ok: false };
export interface AssetSnapshotReaderLike {
  read<V>(id: number): AssetSnapResult<V>;
  version?(id: number): AssetSnapResult<number>;
  dispose(): void;
}
export interface KernelAssetBridgeRegistryLike extends MaterialAdmissionRegistryLike {
  findByGuid?(guid: string): T.AssetHandle | undefined;
  revision?(h: T.AssetHandle): AssetSnapResult<number>;
  liveParamGeneration?(h: T.AssetHandle): number;
  snapshot(h: T.AssetHandle): AssetSnapResult<AssetSnapshotReaderLike>;
  observe?(): AssetSnapResult<AssetObserverLike>;
  shaderRegistry?: ShaderSourceProviderLike & MaterialAdmissionShaderRegistryLike;
}
export interface PackedMeshVerticesInput {
  readonly vertices: Float32Array;
  readonly skinned: boolean;
  readonly singleJointMax?: number | undefined;
  readonly splitVertexData?: Float32Array;
  readonly vertexStreams?: readonly KernelMeshVertexStreamDesc[];
  readonly packedFiveStreams?: { readonly vertexLayoutId: number; readonly bufferUsage: number };
}
export interface KernelAssetBridgeHooks {
  readonly copyAsset?: CopyBridgeAsset;
  readonly borrowAsset?: CopyBridgeAsset;
  readonly selection: MaterialSelectionHooks;
  readonly resolveGuid?:
    | ((owner: T.AssetReferenceOwner, guid: string) => T.AssetHandle | undefined)
    | undefined;
  readonly meshRanges?: MeshRangeLayoutHooks | undefined;
  readonly expandClusterLodMesh?:
    | ((asset: T.MeshAsset, generation: number) => ExpandedClusterLodMesh | undefined)
    | undefined;
  readonly packMeshVertices: (
    mesh: T.MeshAsset,
    preferTangentFrame32: boolean,
    includeSplitStreams?: boolean,
  ) => PackedMeshVerticesInput;
  readonly packMeshVerticesUv1?: ((mesh: T.MeshAsset) => PackedMeshVerticesInput) | undefined;
  readonly isSingleLayerMedium: (asset: T.MaterialAsset) => boolean;
  readonly readSingleLayerMediumModule: (asset: T.MaterialAsset) => string | undefined;
  readonly compileSingleLayerMedium: (
    asset: T.MaterialAsset,
    wgsl: string,
    opts?: import('./custom-surface-sync.js').CustomSurfaceMediumCompileOptions,
  ) => string;
  readonly mediumExtraGroup1Layout?:
    | readonly import('../contract.js').KernelCustomMaterialLayoutEntry[]
    | undefined;
  readonly registerCompiledSurfaceArtifact?: (
    reg: KernelAssetBridgeRegistryLike | undefined,
    materialKey: number,
    wgsl: string,
    templateIdentity: string,
    surfaceModule: string,
    isMedium: boolean,
  ) => ActiveMediumSurfaceArtifactCore | undefined;
  readonly transcodeEncodedTexture?: (
    bytes: Uint8Array,
  ) => Promise<
    { readonly width: number; readonly height: number; readonly data: Uint8Array } | undefined
  >;
  readonly resolveVideoSource?: (world: unknown, handle: T.AssetHandle) => unknown;
}
interface DecodedVideoPixelsCore {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
  readonly stamp: number;
}
interface TrackedVideoTextureCore {
  readonly key: number;
  readonly handle: T.AssetHandle;
  uploadedStamp: number;
  pendingStamp: number;
  decoded: DecodedVideoPixelsCore | undefined;
  hasPlaceholder: boolean;
  version: number;
  texKey: string;
}
function unpackTightRgba(
  buf: Uint8Array,
  width: number,
  height: number,
  offset: number,
  stride: number,
  swapRB: boolean,
  opaqueA: boolean,
): Uint8Array {
  const tight = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const rs = offset + y * stride;
    const ds = y * width * 4;
    for (let x = 0; x < width; x++) {
      const si = rs + x * 4;
      const di = ds + x * 4;
      tight[di] = buf[swapRB ? si + 2 : si] ?? 0;
      tight[di + 1] = buf[si + 1] ?? 0;
      tight[di + 2] = buf[swapRB ? si : si + 2] ?? 0;
      tight[di + 3] = opaqueA ? 255 : (buf[si + 3] ?? 255);
    }
  }
  return tight;
}
async function copyWebCodecsVideoFrame(
  cloned: VideoFrame,
  stamp: number,
): Promise<DecodedVideoPixelsCore | undefined> {
  try {
    const width = Math.max(1, (cloned.displayWidth || cloned.codedWidth || 0) | 0);
    const height = Math.max(1, (cloned.displayHeight || cloned.codedHeight || 0) | 0);
    try {
      const buf = new Uint8Array(cloned.allocationSize({ format: 'RGBA' }));
      const layouts = await cloned.copyTo(buf, { format: 'RGBA' });
      const data = unpackTightRgba(
        buf,
        width,
        height,
        layouts[0]?.offset ?? 0,
        layouts[0]?.stride ?? width * 4,
        false,
        false,
      );
      return { width, height, data, stamp };
    } catch {
      const fmt = cloned.format ?? 'RGBA';
      const buf = new Uint8Array(cloned.allocationSize());
      const layouts = await cloned.copyTo(buf);
      const data = unpackTightRgba(
        buf,
        width,
        height,
        layouts[0]?.offset ?? 0,
        layouts[0]?.stride ?? width * 4,
        fmt === 'BGRA' || fmt === 'BGRX',
        fmt === 'RGBX' || fmt === 'BGRX',
      );
      return { width, height, data, stamp };
    }
  } catch {
    return undefined;
  } finally {
    cloned.close();
  }
}
function readHtmlVideoPixelsSync(source: unknown): DecodedVideoPixelsCore | undefined {
  if (!source || typeof OffscreenCanvas === 'undefined') return undefined;
  const s = source as {
    readonly videoWidth?: number;
    readonly videoHeight?: number;
    readonly currentTime?: number;
  };
  const width = (s.videoWidth ?? 0) | 0;
  const height = (s.videoHeight ?? 0) | 0;
  if (width <= 0 || height <= 0) return undefined;
  try {
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d');
    if (!ctx) return undefined;
    ctx.drawImage(source as CanvasImageSource, 0, 0, width, height);
    const img = ctx.getImageData(0, 0, width, height);
    return {
      width,
      height,
      data: new Uint8Array(img.data.buffer, img.data.byteOffset, img.data.byteLength),
      stamp: Number(s.currentTime ?? 0),
    };
  } catch {
    return undefined;
  }
}
// These dependencies describe the complete material, including every forward
// pass. Nothing here is visible to the next live update before acceptance.
interface MaterialAdmission extends MaterialImageDependencies {
  textures?: Set<number>;
  profile?: { readonly key: number; readonly slot: number };
  medium?: ActiveMediumSurfaceArtifactCore;
  model?: { name: string; own: readonly KernelStandardMaterialCustomBinding[] | undefined };
  stencil?: number;
  uv1?: boolean;
}
const EMPTY_FLOAT32_ARRAY = new Float32Array(0);

function readAssetReadOnly<V>(
  borrowAsset: CopyBridgeAsset | undefined,
  copyAsset: CopyBridgeAsset | undefined,
  reg: KernelAssetBridgeRegistryLike,
  h: T.AssetHandle,
): { readonly value: V; readonly borrowed: boolean } | undefined {
  const borrowed = borrowAsset?.(reg, h);
  if (borrowed !== undefined) {
    return borrowed.ok ? { value: borrowed.value as V, borrowed: true } : undefined;
  }
  const copy = copyAsset?.(reg, h);
  if (copy !== undefined) {
    return copy.ok ? { value: copy.value as V, borrowed: false } : undefined;
  }
  const s = reg.snapshot(h);
  if (!s.ok) return undefined;
  try {
    const r = s.value.read<V>(Number(h));
    return r.ok ? { value: r.value, borrowed: false } : undefined;
  } finally {
    s.value.dispose();
  }
}
function readAssetOnce<V>(
  borrowAsset: CopyBridgeAsset | undefined,
  copyAsset: CopyBridgeAsset | undefined,
  reg: KernelAssetBridgeRegistryLike,
  h: T.AssetHandle,
): V | undefined {
  return readAssetReadOnly<V>(borrowAsset, copyAsset, reg, h)?.value;
}
function cloneLodLevels(lods: readonly T.MeshLodLevel[]): readonly T.MeshLodLevel[] {
  return lods.map((lvl) => ({
    screenSize: lvl.screenSize,
    mesh: lvl.mesh instanceof Uint8Array ? (lvl.mesh.slice() as T.AssetGuid) : lvl.mesh,
  }));
}
interface MeshLegacyVcMeta {
  readonly rev: number;
  readonly hasUv1: boolean;
  readonly tables?: ExpandedClusterLodMesh['tables'] | undefined;
  readonly companionOnly?: boolean;
  readonly positionKey?: string | undefined;
}
function extractTexHandle(v: T.MaterialValue | null | undefined): T.AssetHandle | undefined {
  if (typeof v === 'number' && v > 0) return v as unknown as T.AssetHandle;
  const t =
    v && typeof v === 'object' && 'texture' in v
      ? (v as T.MaterialTextureValue).texture
      : undefined;
  return typeof t === 'number' && t > 0 ? (t as unknown as T.AssetHandle) : undefined;
}

import type { MeshRangeTopology } from './mesh-ranges.js';

const KNOWN_MESH_TOPOS = new Set<MeshRangeTopology>([
  'triangle-list',
  'triangle-strip',
  'line-list',
  'line-strip',
  'point-list',
]);
function normalizeMeshTopo(raw: string | undefined): MeshRangeTopology | undefined {
  return raw !== undefined && KNOWN_MESH_TOPOS.has(raw as MeshRangeTopology)
    ? (raw as MeshRangeTopology)
    : undefined;
}
interface MeshFormatVariantEntry {
  readonly rev: number;
  readonly bits: number;
  readonly topo: MeshRangeTopology | undefined;
  readonly key: KernelResourceKey;
}
interface MeshVariantSpec {
  readonly isSkinned: boolean;
  readonly wantTf32: boolean;
  readonly wantVc: boolean;
  readonly wantInterleavedVc: boolean;
  readonly nonTriTopo: MeshRangeTopology | undefined;
  readonly same: boolean;
}
function aabbArraysDiffer(a: Float32Array, b: Float32Array): boolean {
  for (let i = 0; i < 6; i++) if (a[i] !== b[i]) return true;
  return false;
}
function scanVerticesAabb(verts: Float32Array, n: number, stride: number): Float32Array {
  let [minX, minY, minZ] = [Infinity, Infinity, Infinity];
  let [maxX, maxY, maxZ] = [-Infinity, -Infinity, -Infinity];
  for (let v = 0; v < n; v++) {
    const base = v * stride;
    const [x, y, z] = [verts[base] ?? 0, verts[base + 1] ?? 0, verts[base + 2] ?? 0];
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    minZ = Math.min(minZ, z);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
    maxZ = Math.max(maxZ, z);
  }
  return Number.isFinite(minX)
    ? new Float32Array([minX, minY, minZ, maxX, maxY, maxZ])
    : new Float32Array([-0.5, -0.5, -0.5, 0.5, 0.5, 0.5]);
}
function float32Equal(a: Float32Array, b: Float32Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
export class KernelAssetBridgeCore {
  private readonly customSurface = new KernelCustomSurfaceSync();
  private readonly materialVariantsSync = new EcsMaterialVariantsSync();
  private readonly slotValidationCache = new MaterialSlotValidationCache();
  private readonly customParamMaterials = new Map<number, TrackedCustomParamMaterialState>();
  private readonly customParamLiveGenerations = new Map<number, number>();
  private readonly scrollingMaterials = new Map<number, TextureUvScrollSpec>();
  private readonly textureEmbeddedSamplers = new Map<
    number,
    { readonly key: KernelResourceKey; readonly desc: KernelSamplerDesc }
  >();
  private readonly samplerDescs = new Map<number, KernelSamplerDesc>();
  private readonly uv1Materials = new Set<number>();
  private readonly meshUvMasks = new Map<number, number>();
  private readonly meshHasUv1 = new Set<number>();
  private readonly uv1MeshVariants = new Set<string>();
  private readonly meshLegacyVcMeta = new Map<number, MeshLegacyVcMeta>();
  private readonly registeredLegacyVcMeshes = new Set<string>();
  private readonly externalTextureSync: EcsExternalTextureSync;
  private gpuTextureSync: EcsGpuTextureSync | undefined;
  private fallbackShaderRegistry: ShaderSourceProviderLike | undefined;
  private readonly manual = {
    meshes: new Set<KernelResourceKey>(),
    mats: new Set<KernelResourceKey>(),
    texs: new Set<KernelResourceKey>(),
  };
  private readonly revs = {
    mesh: new Map<number, number>(),
    mat: new Map<number, number>(),
    tex: new Map<number, number>(),
  };
  private readonly meshMeta = {
    aabbs: new Map<number, Float32Array>(),
    subs: new Map<number, readonly KernelBridgeSubmeshMeta[]>(),
    defs: new Map<number, readonly (T.AssetHandle | undefined)[]>(),
    lods: new Map<number, readonly T.MeshLodLevel[]>(),
    hyst: new Map<number, number>(),
    vcols: new Map<number, boolean>(),
    skinned: new Map<number, boolean>(),
    clusterLod: new Set<number>(),
  };
  protected readonly meshVertexColorFlags = this.meshMeta.vcols;
  private readonly flags = {
    trans: new Set<number>(),
    transGlass: new Set<number>(),
    transBack: new Set<number>(),
    roughTrans: new Set<number>(),
    unlit: new Set<number>(),
    lit: new Set<number>(),
    lightFn: new Set<number>(),
    uploaded: new Set<number>(),
    replaced: new Set<number>(),
    noShadowCaster: new Set<number>(),
  };
  private readonly uncookedFailures = new Map<number, UncookedMaterialFailure>();
  private readonly cookedProjections = new Map<
    number,
    {
      readonly asset: T.MaterialAsset;
      readonly projection: MaterialProjectionLike;
      readonly guid: string | undefined;
      readonly hasNativeCustomShader: boolean;
    }
  >();
  private readonly mediumArts = new Map<number, ActiveMediumSurfaceArtifactCore>();
  private canvasGeneration = 0;
  private readonly retiredImages = new Map<Set<number>, () => void>();
  private readonly materialImages = new Map<number, Set<Set<number>>>();
  private readonly pendingMaterialAdmissions = new Set<number>();
  private readonly texMats = new Map<number, Set<number>>();
  private readonly matTexs = new Map<number, Set<number>>();
  private readonly prewarmedShadows = new Set<string>();
  private rtResolver: ((target: unknown) => KernelResourceKey | undefined) | undefined;
  private readonly canvasTextures = new Map<string, TrackedCanvasTextureCore>();
  private readonly publishedCanvasFrames = new Map<string, PublishedCanvasFrameCore>();
  private readonly materialBaseInputs = new Map<number, KernelStandardMaterialInput>();
  private readonly extraPassKeys = new Map<number, readonly KernelResourceKey[]>();
  private readonly stencilMaterialRefs = new Map<number, number>();
  private readonly pendingParamVariants = new Set<number>();
  private readonly customMeshVariants = new Map<
    number,
    Map<number, Partial<KernelStandardMaterialInput> & { key: string }>
  >();
  private readonly meshFormatVariants = new Map<number, MeshFormatVariantEntry[]>();
  private readonly subsurfaceProfileSlots = new Map<number, number>();
  private readonly materialSubsurfaceSlots = new Map<
    number,
    { readonly key: number; readonly slot: number }
  >();
  private mediumCustomBindings: readonly KernelStandardMaterialCustomBinding[] | undefined;
  private readonly surfaceModelMaterials = new Map<string, Set<number>>();
  private readonly surfaceModelBindings = new Map<
    string,
    readonly KernelStandardMaterialCustomBinding[]
  >();
  private readonly materialSurfaceStates = new Map<
    number,
    {
      readonly model: string;
      readonly own: readonly KernelStandardMaterialCustomBinding[] | undefined;
    }
  >();

  registerSurfaceModelProvider(
    provider: import('./custom-surface-sync.js').CustomSurfaceModelProvider,
  ): void {
    this.customSurface.registerSurfaceModelProvider(provider);
  }
  hasSurfaceModelMaterials(model: string): boolean {
    return (this.surfaceModelMaterials.get(model)?.size ?? 0) > 0;
  }
  private readonly decodedKtx2 = new Map<
    number,
    {
      readonly rev: number;
      readonly width: number;
      readonly height: number;
      readonly data: Uint8Array;
    }
  >();
  private pendingKtx2 = new Set<string>();
  private readonly placeholderEncodedTextures = new Map<number, number>();
  private readonly videoTextures = new Map<number, TrackedVideoTextureCore>();
  private unresolvedVideoErrorCount = 0;
  private activeWorld: unknown;
  private mediumArt: ActiveMediumSurfaceArtifactCore | undefined;
  private assetObserver: AssetObserverLike | undefined;
  private observedRegistry: KernelAssetBridgeRegistryLike | undefined;
  private readonly pendingMeshChanges = new Map<number, AssetChangeLike>();
  private readonly pendingTextureChanges = new Map<number, AssetChangeLike>();
  private preparedMeshChanges: Set<number> | undefined;
  private readonly trackedMeshStates = new Map<number, TrackedMeshBufferState>();
  private readonly trackedTextureMeta = new Map<number, TrackedTextureLayoutMeta>();
  private readonly meshSyncCounters: {
    incrementalUpdates: number;
    fullUploads: number;
    unchangedChecks: number;
    packedVertexBytes: number;
    uploadedVertexBytes: number;
    uploadedIndexBytes: number;
    companionFullUploads: number;
    companionPackedVertexBytes: number;
    companionUploadedVertexBytes: number;
    companionUploadedIndexBytes: number;
    rangeWriteCount: number;
    lastFallbackReason: MeshSyncFallbackReason | undefined;
  } = {
    incrementalUpdates: 0,
    fullUploads: 0,
    unchangedChecks: 0,
    packedVertexBytes: 0,
    uploadedVertexBytes: 0,
    uploadedIndexBytes: 0,
    companionFullUploads: 0,
    companionPackedVertexBytes: 0,
    companionUploadedVertexBytes: 0,
    companionUploadedIndexBytes: 0,
    rangeWriteCount: 0,
    lastFallbackReason: undefined,
  };
  constructor(
    private readonly source: KernelSceneSource,
    private readonly device: MaterialCookRasterContextLike,
    private readonly hooks: KernelAssetBridgeHooks,
  ) {
    this.externalTextureSync = new EcsExternalTextureSync(source, undefined, this.retireImage);
  }
  getDeviceContext = (): MaterialCookRasterContextLike => this.device;
  setFallbackShaderRegistry = (reg: unknown) => {
    this.fallbackShaderRegistry = reg as ShaderSourceProviderLike | undefined;
  };
  markManualMesh = (k: KernelResourceKey) => void this.manual.meshes.add(k);
  markManualMaterial = (k: KernelResourceKey) => void this.manual.mats.add(k);
  markManualTexture = (k: KernelResourceKey) => {
    this.manual.texs.add(k);
    if (typeof k === 'number') {
      this.trackedTextureMeta.delete(k);
      this.pendingTextureChanges.delete(k);
    }
  };
  getTrackedTextureMeta = (k: number): TrackedTextureLayoutMeta | undefined =>
    this.trackedTextureMeta.get(k);
  setRenderTargetTextureResolver = (
    fn: ((target: unknown) => KernelResourceKey | undefined) | undefined,
  ) => {
    this.rtResolver = fn;
  };
  setExternalTextureHost = (host: ExternalTextureSyncHostAdapter | undefined) => {
    this.externalTextureSync.setHost(host);
  };
  setGpuTextureHost = (host: GpuTextureBakeHostAdapter | undefined) => {
    this.gpuTextureSync?.dispose();
    this.gpuTextureSync = host
      ? new EcsGpuTextureSync(
          this.hooks.resolveGuid && !host.resolveGuid
            ? { ...host, resolveGuid: this.hooks.resolveGuid }
            : host,
        )
      : undefined;
  };
  prepareTextureBakes = () => void this.gpuTextureSync?.prepareFrame();
  notifyFrameSubmitted = () => void this.gpuTextureSync?.notifyFrameSubmitted();
  resolveGeneratedTexture = (
    registry: unknown,
    handle: T.AssetHandle,
  ):
    | {
        readonly textureId: TextureId;
        readonly revision: number;
        readonly width: number;
        readonly height: number;
      }
    | undefined =>
    this.gpuTextureSync?.resolveGeneratedTextureInfo(
      registry as GpuTextureBakeRegistryLike,
      handle,
    );
  setExternalTextureResolver = (r: unknown) => {
    this.externalTextureSync.setResolver(r as KernelExternalTextureResolver | undefined);
  };
  private streamed?: StreamedMeshBridge;
  setStreamingBridge(bridge: StreamedMeshBridge): void {
    this.streamed = bridge;
  }
  private failedRoots?: Set<number>;
  beginMeshSync(): void {
    this.failedRoots?.clear();
  }
  getMeshLocalAabb = (k: number) => this.meshMeta.aabbs.get(k);
  resolveResidentMeshKey(key: number, positionOnly: boolean): KernelResourceKey {
    const color = this.meshLegacyVcMeta.get(key);
    // Both split layouts share the 12-byte position stream and index data.
    // Instance velocity history is tied to the first mesh ID for this revision.
    return color && (positionOnly || color.companionOnly) ? (color.positionKey ?? key) : key;
  }
  getMeshSubmeshMeta = (k: number) =>
    this.streamed?.getActiveSubmeshMeta(k) ?? this.meshMeta.subs.get(k);
  getMeshDefaultMaterials = (k: number) => this.meshMeta.defs.get(k);
  meshHasVertexColors = (k: number): boolean => this.meshMeta.vcols.get(k) === true;
  hasClusterLodMesh = (k: number): boolean => this.meshMeta.clusterLod.has(k);
  getActiveStencilRef(): number | undefined {
    for (const ref of this.stencilMaterialRefs.values()) return ref;
    return undefined;
  }
  isClusterLodEligibleMaterial(rawMatKey: number): boolean {
    const input = this.materialBaseInputs.get(rawMatKey);
    if (input === undefined) return false;
    if (this.flags.trans.has(rawMatKey) || this.mediumArts.has(rawMatKey)) return false;
    if (
      input.customShaderKey !== undefined &&
      !String(input.customShaderKey).startsWith('__wave_e_')
    ) {
      return false;
    }
    return (
      (input.alphaMode ?? 'opaque') === 'opaque' &&
      (input.alphaCutoff ?? 0) <= 0 &&
      input.alphaHash !== true &&
      input.alphaToCoverage !== true
    );
  }
  get hasAnyClusterLodMeshes(): boolean {
    return this.meshMeta.clusterLod.size > 0;
  }
  isLightFunctionMaterial = (k: number): boolean => this.flags.lightFn.has(k);
  materialHasShadowCasterPass = (k: number): boolean => !this.flags.noShadowCaster.has(k);
  get hasNoShadowCasterMaterials(): boolean {
    return this.flags.noShadowCaster.size > 0;
  }
  get hasExtraPassMaterials(): boolean {
    return this.extraPassKeys.size > 0;
  }
  needsSubmeshMeshKeyResolution(meshKey: number, effectiveMeshKey: KernelResourceKey): boolean {
    if (effectiveMeshKey !== meshKey || meshKey <= 0) return false;
    if (this.streamed !== undefined) return true;
    if (this.uv1Materials.size > 0 && this.meshHasUv1.has(meshKey)) return true;
    return this.meshLegacyVcMeta.has(meshKey);
  }
  isPendingMaterialAdmission = (k: number): boolean => this.pendingMaterialAdmissions.has(k);
  isMissingMaterialAsset = (k: number): boolean => this.revs.mat.get(k) === -1;
  hasTransmissiveMaterials = () => this.flags.trans.size > 0;
  hasTransmissiveGlassMaterials = () => this.flags.transGlass.size > 0;
  hasTransmissionBackMaterials = () => this.flags.transBack.size > 0;
  hasRoughTransmissiveMaterials = () => this.flags.roughTrans.size > 0;
  hasUnlitOnlyMaterials = () => this.flags.unlit.size > 0 && this.flags.lit.size === 0;
  setActiveWorld(world: unknown): void {
    this.activeWorld = world;
  }
  consumeUnresolvedVideoErrorCount(): number {
    const c = this.unresolvedVideoErrorCount;
    this.unresolvedVideoErrorCount = 0;
    return c;
  }
  hasPendingEncodedTextures(): boolean {
    return this.pendingKtx2.size > 0 || this.placeholderEncodedTextures.size > 0;
  }
  hasSingleLayerMediumMaterials = () => this.mediumArts.size > 0;
  getActiveMediumSurfaceArtifact = () => this.mediumArt;
  getActiveMediumSurfaceArtifacts = (): readonly ActiveMediumSurfaceArtifactCore[] => [
    ...this.mediumArts.values(),
  ];
  getMaterialSlotFailure(
    worldOrMatKey: unknown,
    matKeyOrMeshKey: number,
    meshKeyOrIsSkinned: number | boolean,
    maybeIsSkinned?: boolean,
  ): UncookedMaterialFailure | undefined {
    let matKey: number;
    let meshKey: number;
    let isSkinned: boolean;
    if (typeof meshKeyOrIsSkinned === 'boolean') {
      matKey = Number(worldOrMatKey);
      meshKey = matKeyOrMeshKey;
      isSkinned = meshKeyOrIsSkinned;
    } else {
      matKey = matKeyOrMeshKey;
      meshKey = meshKeyOrIsSkinned;
      isSkinned = Boolean(maybeIsSkinned);
    }
    const base = this.uncookedFailures.get(matKey);
    if (base !== undefined) return base;
    if (this.materialSurfaceStates.has(matKey)) return undefined;
    const cooked = this.cookedProjections.get(matKey);
    if (cooked === undefined) return undefined;
    const rev = this.revs.mat.get(matKey) ?? 0;
    const geometry = isSkinned || this.meshMeta.skinned.get(meshKey) === true ? 'skinned' : 'mesh';
    return this.slotValidationCache.resolve(
      matKey,
      rev,
      cooked.projection,
      cooked.guid,
      cooked.asset,
      this.device,
      geometry,
      this.meshHasVertexColors(meshKey),
      this.hooks.selection,
      cooked.hasNativeCustomShader,
    );
  }
  replaceSyntheticMesh(key: KernelResourceKey, asset: T.MeshAsset): boolean {
    const b = this.hooks.packMeshVertices(asset, false);
    return this.source.ensureMesh(buildAssetBridgeMeshInput(key, asset, b, false).meshInput).ok;
  }
  removeSyntheticMesh = (key: KernelResourceKey) =>
    void (this.source as { removeMesh?: (k: KernelResourceKey) => void }).removeMesh?.(key);
  private timeAnimatedUpdated = false;
  consumeTimeAnimatedUpdated(): boolean {
    const v = this.timeAnimatedUpdated;
    this.timeAnimatedUpdated = false;
    return v;
  }
  consumeReplacedMaterialKeys(): ReadonlySet<number> | undefined {
    if (!this.flags.replaced.size) return undefined;
    const cp = new Set(this.flags.replaced);
    this.flags.replaced.clear();
    return cp;
  }
  getMeshSyncStats = (): EcsMeshSyncStats => ({ ...this.meshSyncCounters });
  resetMeshSyncStats(): void {
    this.meshSyncCounters.incrementalUpdates = 0;
    this.meshSyncCounters.fullUploads = 0;
    this.meshSyncCounters.unchangedChecks = 0;
    this.meshSyncCounters.packedVertexBytes = 0;
    this.meshSyncCounters.uploadedVertexBytes = 0;
    this.meshSyncCounters.uploadedIndexBytes = 0;
    this.meshSyncCounters.companionFullUploads = 0;
    this.meshSyncCounters.companionPackedVertexBytes = 0;
    this.meshSyncCounters.companionUploadedVertexBytes = 0;
    this.meshSyncCounters.companionUploadedIndexBytes = 0;
    this.meshSyncCounters.rangeWriteCount = 0;
    this.meshSyncCounters.lastFallbackReason = undefined;
  }
  getExtraPassMaterialKeys = (k: number): readonly KernelResourceKey[] | undefined =>
    this.extraPassKeys.get(k);
  private ensureMeshObserver(reg: KernelAssetBridgeRegistryLike | undefined): void {
    if (reg === this.observedRegistry) return;
    if (this.observedRegistry !== undefined) {
      for (const mk of [...this.revs.mesh.keys()]) this.retireCoreMesh(mk);
      for (const mk of [...this.revs.mat.keys()]) {
        this.clearMaterialState(mk, false);
        this.flags.lightFn.delete(mk);
        this.uncookedFailures.delete(mk);
        this.revs.mat.delete(mk);
      }
      for (const tk of this.placeholderEncodedTextures.keys()) {
        if (!this.revs.tex.has(tk) && !this.manual.texs.has(tk)) this.source.removeTexture?.(tk);
        this.unlinkTex(tk);
      }
      this.resetEncodedTextures();
      for (const tk of [...this.revs.tex.keys()]) {
        if (!this.manual.texs.has(tk)) this.source.removeTexture?.(tk);
        this.revs.tex.delete(tk);
        this.unlinkTex(tk);
      }
    }
    this.assetObserver?.dispose();
    this.assetObserver = undefined;
    this.pendingMeshChanges.clear();
    this.pendingTextureChanges.clear();
    this.trackedTextureMeta.clear();
    this.preparedMeshChanges = undefined;
    this.observedRegistry = reg;
    if (reg && typeof reg.observe === 'function') {
      const obs = reg.observe();
      if (obs.ok) this.assetObserver = obs.value;
    }
  }
  private drainMeshObserver(reg: KernelAssetBridgeRegistryLike | undefined): void {
    this.ensureMeshObserver(reg);
    if (!this.assetObserver) return;
    const batch = this.assetObserver.read();
    if (!batch.ok) return;
    for (const ch of batch.value.changes) {
      const k = Number(ch.handle);
      if (!(k > 0)) continue;
      if (ch.stableKind === 'texture' || (ch.stableKind === undefined && this.revs.tex.has(k))) {
        // Ignore changes for non-resident texture handles and drop stale records once removed
        // so `pendingTextureChanges` stays bounded to live resident textures.
        if (ch.removed || !this.revs.tex.has(k)) {
          this.pendingTextureChanges.delete(k);
          continue;
        }
        const prev = this.pendingTextureChanges.get(k);
        this.pendingTextureChanges.set(k, prev ? mergePendingAssetChange(prev, ch) : ch);
        continue;
      }
      if (ch.stableKind !== undefined && ch.stableKind !== 'mesh') continue;
      // Ignore changes for non-resident handles (e.g. cancelled streaming preloads) and drop
      // stale records once removed so `pendingMeshChanges` stays bounded to live resident meshes.
      if (ch.removed || !this.revs.mesh.has(k)) {
        this.pendingMeshChanges.delete(k);
        continue;
      }
      const prev = this.pendingMeshChanges.get(k);
      this.pendingMeshChanges.set(k, prev ? mergePendingAssetChange(prev, ch) : ch);
    }
    batch.value.accept();
  }
  resolveCustomVelocityProgram(
    reg: KernelAssetBridgeRegistryLike | undefined,
    matAsset: T.MaterialAsset | undefined,
  ): ResolvedCustomSurfaceVelocityProgram | undefined {
    const sr = reg?.shaderRegistry ?? this.fallbackShaderRegistry;
    return resolveCustomSurfaceVelocityProgram(matAsset, sr);
  }
  retireCoreMesh(key: number): void {
    if (!this.revs.mesh.has(key) || this.manual.meshes.has(key)) return;
    if (!this.meshLegacyVcMeta.get(key)?.companionOnly) this.source.removeMesh?.(key);
    if (this.meshMeta.clusterLod.delete(key)) this.streamed?.unloadMesh(key);
    this.revs.mesh.delete(key);
    this.preparedMeshChanges?.delete(key);
    this.trackedMeshStates.delete(key);
    this.pendingMeshChanges.delete(key);
    this.meshMeta.aabbs.delete(key);
    this.meshMeta.subs.delete(key);
    this.meshMeta.defs.delete(key);
    this.meshMeta.lods.delete(key);
    this.meshMeta.hyst.delete(key);
    this.meshMeta.vcols.delete(key);
    this.meshMeta.skinned.delete(key);
    this.meshUvMasks.delete(key);
    this.meshHasUv1.delete(key);
    this.meshLegacyVcMeta.delete(key);
    this.retireMeshCompanions(key);
  }
  private retireMeshCompanions(key: number): boolean {
    let retired = false;
    const rm = (this.source as { removeMesh?: (k: KernelResourceKey) => void }).removeMesh;
    const vcPrefix = `legacyvc:${key}:`;
    for (const vcKey of [...this.registeredLegacyVcMeshes]) {
      if (!vcKey.startsWith(vcPrefix)) continue;
      rm?.call(this.source, vcKey);
      this.registeredLegacyVcMeshes.delete(vcKey);
      retired = true;
    }
    const uv1Prefix = `uv1:${key}:`;
    for (const uv1Key of [...this.uv1MeshVariants]) {
      if (!uv1Key.startsWith(uv1Prefix)) continue;
      rm?.call(this.source, uv1Key);
      this.uv1MeshVariants.delete(uv1Key);
      retired = true;
    }
    return retired;
  }
  private uploadIncrementalVertexRanges(
    key: number,
    tracked: TrackedMeshBufferState,
    patched: ReturnType<typeof patchTrackedMeshVertexRanges>,
    boundsChanged: boolean,
    boundsArg: {
      readonly boundsMin: readonly [number, number, number];
      readonly boundsMax: readonly [number, number, number];
    },
  ):
    | { readonly ok: true; readonly uploadedBytes: number; readonly writes: number }
    | { readonly ok: false; readonly reason: MeshSyncFallbackReason } {
    const rangeSrc = this.source as KernelSceneSource & {
      updateMeshVertexRange?(
        k: KernelResourceKey,
        byteOffset: number,
        bytes: Uint8Array,
        bounds?: typeof boundsArg,
      ): { readonly ok: boolean; readonly value?: boolean };
      setMeshBounds?(
        k: KernelResourceKey,
        bMin: readonly [number, number, number],
        bMax: readonly [number, number, number],
      ): void;
    };
    if (patched.dirtyByteRanges.length === 0) {
      if (boundsChanged) rangeSrc.setMeshBounds?.(key, boundsArg.boundsMin, boundsArg.boundsMax);
      return { ok: true, uploadedBytes: 0, writes: 0 };
    }
    const totalVbBytes = tracked.uploadVertices.byteLength;
    const isDense =
      patched.dirtyBytes > totalVbBytes * INCREMENTAL_VERTEX_DENSE_RATIO ||
      patched.dirtyByteRanges.length > INCREMENTAL_MAX_DISJOINT_WRITES;
    if (!isDense && typeof rangeSrc.updateMeshVertexRange === 'function') {
      const vbBytes = new Uint8Array(
        tracked.uploadVertices.buffer,
        tracked.uploadVertices.byteOffset,
        tracked.uploadVertices.byteLength,
      );
      let uploadedBytes = 0;
      for (let i = 0; i < patched.dirtyByteRanges.length; i++) {
        const r = patched.dirtyByteRanges[i];
        if (!r) continue;
        const isLast = i === patched.dirtyByteRanges.length - 1;
        const slice = vbBytes.subarray(r.byteOffset, r.byteOffset + r.byteLength);
        const upd = rangeSrc.updateMeshVertexRange(
          key,
          r.byteOffset,
          slice,
          isLast ? boundsArg : undefined,
        );
        if (!upd.ok || !upd.value) return { ok: false, reason: 'update-rejected' };
        uploadedBytes += r.byteLength;
      }
      return { ok: true, uploadedBytes, writes: patched.dirtyByteRanges.length };
    }
    if (typeof this.source.updateMeshVertices !== 'function') {
      return { ok: false, reason: 'unsupported-range-upload' };
    }
    const upd = this.source.updateMeshVertices(key, tracked.uploadVertices, boundsArg);
    if (!upd.ok || !upd.value) return { ok: false, reason: 'update-rejected' };
    if (isDense) this.meshSyncCounters.lastFallbackReason = 'dense-edit';
    return { ok: true, uploadedBytes: totalVbBytes, writes: 1 };
  }
  private uploadIncrementalIndexRanges(
    key: number,
    asset: T.MeshAsset,
    indexByteRanges: readonly { readonly byteOffset: number; readonly byteLength: number }[],
  ):
    | { readonly ok: true; readonly uploadedBytes: number; readonly writes: number }
    | { readonly ok: false; readonly reason: MeshSyncFallbackReason } {
    if (indexByteRanges.length === 0) return { ok: true, uploadedBytes: 0, writes: 0 };
    const rangeSrc = this.source as KernelSceneSource & {
      updateMeshIndices?(
        k: KernelResourceKey,
        indexBytes: Uint8Array,
        byteOffset?: number,
      ): { readonly ok: boolean; readonly value?: boolean };
    };
    const indices = asset.indices;
    if (!indices || typeof rangeSrc.updateMeshIndices !== 'function') {
      return { ok: false, reason: 'index-update-unsupported' };
    }
    let uploadedBytes = 0;
    for (const r of indexByteRanges) {
      const slice = align4IndexSlice(indices, r.byteOffset, r.byteLength);
      const upd = rangeSrc.updateMeshIndices(key, slice, r.byteOffset);
      if (!upd.ok || !upd.value) return { ok: false, reason: 'update-rejected' };
      uploadedBytes += slice.byteLength;
    }
    return { ok: true, uploadedBytes, writes: indexByteRanges.length };
  }
  private tryUpdateCoreMeshInPlace(
    key: number,
    rev: number,
    asset: T.MeshAsset,
    change: AssetChangeLike | undefined,
  ):
    | { readonly applied: true; readonly needReupsert: boolean }
    | { readonly applied: false; readonly reason: MeshSyncFallbackReason } {
    const rangeHooks = this.hooks.meshRanges;
    if (!this.assetObserver || !rangeHooks) return { applied: false, reason: 'no-observer' };
    if (!change) return { applied: false, reason: 'history-lost' };
    const tracked = this.trackedMeshStates.get(key);
    if (!tracked) return { applied: false, reason: 'uninitialized' };
    const topo = normalizeMeshTopo(asset.submeshes?.[0]?.topology);
    const classified = classifyMeshDelta(asset, change, tracked.signature, topo, rangeHooks);
    if (!classified.ok) return { applied: false, reason: classified.reason };
    const hasIdxUpdater =
      typeof (this.source as { updateMeshIndices?: unknown }).updateMeshIndices === 'function';
    if (classified.indexByteRanges.length > 0 && !hasIdxUpdater) {
      return { applied: false, reason: 'index-update-unsupported' };
    }
    const patched = patchTrackedMeshVertexRanges(
      tracked,
      asset,
      classified.attributeIntervals,
      rangeHooks,
    );
    const nextAabb = this.computeIncrementalAabb(asset, tracked);
    const boundsChanged = aabbArraysDiffer(tracked.localAabb, nextAabb);
    const boundsArg = {
      boundsMin: [nextAabb[0] ?? -0.5, nextAabb[1] ?? -0.5, nextAabb[2] ?? -0.5] as const,
      boundsMax: [nextAabb[3] ?? 0.5, nextAabb[4] ?? 0.5, nextAabb[5] ?? 0.5] as const,
    };
    const vbRes = this.uploadIncrementalVertexRanges(
      key,
      tracked,
      patched,
      boundsChanged,
      boundsArg,
    );
    if (!vbRes.ok) return { applied: false, reason: vbRes.reason };
    const ibRes = this.uploadIncrementalIndexRanges(key, asset, classified.indexByteRanges);
    if (!ibRes.ok) return { applied: false, reason: ibRes.reason };
    this.revs.mesh.set(key, rev);
    tracked.localAabb.set(nextAabb);
    this.meshMeta.aabbs.set(key, nextAabb);
    if (this.meshLegacyVcMeta.has(key)) {
      this.meshLegacyVcMeta.set(key, { rev, hasUv1: asset.attributes?.uv1 !== undefined });
    }
    const companionRetired = this.retireMeshCompanions(key);
    this.meshSyncCounters.incrementalUpdates += 1;
    this.meshSyncCounters.packedVertexBytes += patched.packedBytes;
    this.meshSyncCounters.uploadedVertexBytes += vbRes.uploadedBytes;
    this.meshSyncCounters.uploadedIndexBytes += ibRes.uploadedBytes;
    this.meshSyncCounters.rangeWriteCount += vbRes.writes + ibRes.writes;
    return { applied: true, needReupsert: boundsChanged || companionRetired };
  }
  private computeIncrementalAabb(
    asset: T.MeshAsset,
    tracked: TrackedMeshBufferState,
  ): Float32Array {
    if (asset.aabb && asset.aabb.length >= 6) {
      return Float32Array.from(asset.aabb.slice(0, 6));
    }
    const stride =
      tracked.signature.vertexStrideFloats ??
      (tracked.signature.useSplitStreams ? 3 : tracked.signature.skinned ? 20 : 12);
    return scanVerticesAabb(tracked.uploadVertices, tracked.signature.vertexCount, stride);
  }
  syncCoreMesh(
    reg: KernelAssetBridgeRegistryLike | undefined,
    handle: T.AssetHandle,
    materialForDraw?: () => number | undefined,
  ): { readonly ok: boolean; readonly needReupsert: boolean; readonly retry?: boolean } {
    const result = this.syncSingleMesh(reg, handle, materialForDraw);
    // A prewarm can observe a replacement before the next scene sync. Existing
    // rows still reference the retired revision until the bridge republishes it.
    if (result.retry || (result.ok && result.needReupsert)) {
      this.preparedMeshChanges ??= new Set();
      this.preparedMeshChanges.add(Number(handle));
    }
    return result;
  }
  ensureCoreMesh(reg: KernelAssetBridgeRegistryLike | undefined, handle: T.AssetHandle): boolean {
    return this.syncSingleMesh(reg, handle).ok;
  }
  ensureCoreMeshKey(
    reg: KernelAssetBridgeRegistryLike | undefined,
    handle: T.AssetHandle,
  ): KernelResourceKey | undefined {
    const key = Number(handle);
    if (!(key > 0)) return undefined;
    this.ensureCoreMesh(reg, handle);
    return this.manual.meshes.has(key) || (this.revs.mesh.get(key) ?? -1) >= 0 ? key : undefined;
  }
  private recordMeshStreams(
    key: number,
    input: KernelStandardMeshInput,
    skinned: boolean,
    useSplit: boolean,
  ) {
    const tail = input.uniformUvTail;
    const streams = tail ? [tail.stream] : input.vertexStreams;
    const mask = meshStreamUvMask(streams);
    if (mask) this.meshUvMasks.set(key, mask);
    else this.meshUvMasks.delete(key);
    if (tail) return { splitActive: false, uploadVertices: tail.data, vertexStreams: streams };
    // A conventional skinned row stays interleaved even with a UV tail.
    const splitActive =
      useSplit && !skinned && Boolean(input.splitVertexData && input.vertexStreams?.length);
    const streamBacked = splitActive || (skinned && input.vertexStreams?.[0]?.arrayStride === 80);
    return {
      splitActive,
      uploadVertices: streamBacked ? (input.splitVertexData ?? input.vertices) : input.vertices,
      vertexStreams: streamBacked ? input.vertexStreams : undefined,
    };
  }
  private recordMeshRevision(
    key: number,
    rev: number,
    asset: T.MeshAsset,
    packed: ReturnType<KernelAssetBridgeHooks['packMeshVertices']>,
    built: ReturnType<typeof buildAssetBridgeMeshInput>,
    useSplit: boolean,
    tf32: boolean,
    tables?: ExpandedClusterLodMesh['tables'],
    firstColor?: { key: string; input: KernelStandardMeshInput },
    borrowed = false,
  ): void {
    const companionOnly = firstColor !== undefined;
    const previous = this.revs.mesh.get(key);
    if (previous !== undefined && previous !== rev) this.retireMeshCompanions(key);
    const hasVc = Boolean(asset.attributes?.color);
    const hasUv1 = asset.attributes?.uv1 !== undefined;
    const ownedAabb = built.aabb.slice();
    this.revs.mesh.set(key, rev);
    this.meshMeta.aabbs.set(key, ownedAabb);
    this.meshMeta.vcols.set(key, hasVc);
    this.meshMeta.skinned.set(key, packed.skinned);
    if (hasUv1) this.meshHasUv1.add(key);
    else this.meshHasUv1.delete(key);
    if (hasVc && !packed.skinned) {
      this.meshLegacyVcMeta.set(key, {
        rev,
        hasUv1,
        tables,
        companionOnly,
        positionKey:
          previous === rev ? this.meshLegacyVcMeta.get(key)?.positionKey : firstColor?.key,
      });
    } else {
      this.meshLegacyVcMeta.delete(key);
    }
    if (built.subMetas) this.meshMeta.subs.set(key, built.subMetas);
    else this.meshMeta.subs.delete(key);
    if (built.defMats) this.meshMeta.defs.set(key, built.defMats);
    else this.meshMeta.defs.delete(key);
    if (asset.lods?.length) {
      this.meshMeta.lods.set(key, cloneLodLevels(asset.lods));
      this.meshMeta.hyst.set(key, asset.lodHysteresis ?? 0.08);
    } else {
      this.meshMeta.lods.delete(key);
      this.meshMeta.hyst.delete(key);
    }
    const { splitActive, uploadVertices, vertexStreams } = this.recordMeshStreams(
      key,
      firstColor?.input ?? built.meshInput,
      packed.skinned,
      useSplit,
    );
    if (companionOnly) {
      // No numeric GPU buffer exists to receive range writes. A later ordinary
      // consumer installs the full layout and range tracking for this revision.
      this.trackedMeshStates.delete(key);
      return;
    }
    this.trackMeshRangeState(
      key,
      asset,
      packed.skinned,
      hasVc,
      splitActive,
      tf32,
      borrowed,
      built.meshInput.vertexStrideFloats,
      uploadVertices,
      vertexStreams,
      ownedAabb,
    );
    this.countFullMeshUpload(built.meshInput, asset, uploadVertices, false);
  }
  private trackMeshRangeState(
    key: number,
    asset: T.MeshAsset,
    skinned: boolean,
    hasVc: boolean,
    splitActive: boolean,
    tf32: boolean,
    borrowed: boolean,
    vertexStrideFloats: number | undefined,
    uploadVertices: Float32Array,
    vertexStreams: readonly KernelMeshVertexStreamDesc[] | undefined,
    ownedAabb: Float32Array,
  ): void {
    const rangeHooks = this.hooks.meshRanges;
    if (!rangeHooks) return;
    const aliasedCanonical =
      !splitActive && !skinned && !hasVc && uploadVertices === asset.vertices;
    const trackedUploadVertices =
      borrowed && aliasedCanonical ? uploadVertices.slice() : uploadVertices;
    const sig = buildTrackedMeshSignature(asset, rangeHooks, {
      skinned,
      vertexStrideFloats,
      hasVertexColors: hasVc,
      topology: normalizeMeshTopo(asset.submeshes?.[0]?.topology),
      useSplitStreams: splitActive,
      preferTangentFrame32: tf32,
      canonicalInterleavedAlias: aliasedCanonical && !borrowed,
    });
    if (sig) {
      this.trackedMeshStates.set(key, {
        signature: sig,
        uploadVertices: trackedUploadVertices,
        vertexStreams,
        localAabb: ownedAabb.slice(),
      });
    } else {
      this.trackedMeshStates.delete(key);
    }
  }
  private countFullMeshUpload(
    input: KernelStandardMeshInput,
    asset: T.MeshAsset,
    vertices: Float32Array,
    companion: boolean,
  ): void {
    const stats = this.meshSyncCounters;
    const packed = vertices === asset.vertices ? 0 : vertices.byteLength;
    const indices = input.indices?.byteLength ?? 0;
    stats.fullUploads += 1;
    stats.packedVertexBytes += packed;
    stats.uploadedVertexBytes += vertices.byteLength;
    stats.uploadedIndexBytes += indices;
    if (companion) {
      stats.companionFullUploads += 1;
      stats.companionPackedVertexBytes += packed;
      stats.companionUploadedVertexBytes += vertices.byteLength;
      stats.companionUploadedIndexBytes += indices;
    }
  }
  private ensureCompanionMesh(input: KernelStandardMeshInput, asset: T.MeshAsset): boolean {
    if (!this.source.ensureMesh(input).ok) return false;
    // Both builders omit split streams when the source requires interleaved vertices.
    const vertices =
      input.vertexStreams?.length && input.splitVertexData ? input.splitVertexData : input.vertices;
    this.countFullMeshUpload(input, asset, vertices, true);
    return true;
  }
  private static readonly MESH_RESIDENT_OK = { ok: true, needReupsert: false } as const;
  private ensureResidentLayout(
    reg: KernelAssetBridgeRegistryLike | undefined,
    key: number,
    materialForDraw?: (() => number | undefined) | 'tracked',
  ) {
    const color = this.meshLegacyVcMeta.get(key);
    const companionOnly = color?.companionOnly === true;
    this.pendingMeshChanges.delete(key);
    this.meshSyncCounters.unchangedChecks += 1;
    if (
      companionOnly &&
      (!materialForDraw || !this.prefersColorLayout(color.hasUv1, materialForDraw))
    ) {
      const ok = this.ensureBaseLayout(reg, key);
      return { ok, needReupsert: false, retry: !ok };
    }
    return KernelAssetBridgeCore.MESH_RESIDENT_OK;
  }
  private needsFullMeshLayout(key: number, asset: T.MeshAsset, companionOnly: boolean): boolean {
    return companionOnly || asset.clusterLod !== undefined || this.meshMeta.clusterLod.has(key);
  }
  private syncSingleMesh(
    reg: KernelAssetBridgeRegistryLike | undefined,
    handle: T.AssetHandle,
    materialForDraw?: (() => number | undefined) | 'tracked',
  ): { readonly ok: boolean; readonly needReupsert: boolean; readonly retry?: boolean } {
    const key = Number(handle);
    if (!(key > 0) || !reg) {
      return { ok: key > 0 && this.manual.meshes.has(key), needReupsert: false };
    }
    if (this.manual.meshes.has(key)) return KernelAssetBridgeCore.MESH_RESIDENT_OK;
    if (this.failedRoots?.has(key)) return { ok: false, needReupsert: false };
    this.ensureMeshObserver(reg);
    const rr = reg.revision?.(handle);
    if (!rr?.ok) return { ok: false, needReupsert: false };
    const rev = rr.value;
    const prevRev = this.revs.mesh.get(key);
    if (prevRev === rev) return this.ensureResidentLayout(reg, key, materialForDraw);
    this.drainMeshObserver(reg);
    const companionOnly = this.meshLegacyVcMeta.get(key)?.companionOnly === true;
    const change = this.pendingMeshChanges.get(key);
    this.pendingMeshChanges.delete(key);
    const read = readAssetReadOnly<T.MeshAsset>(
      this.hooks.borrowAsset,
      this.hooks.copyAsset,
      reg,
      handle,
    );
    const asset = read?.value;
    const borrowed = read?.borrowed === true;
    if (!asset || asset.kind !== 'mesh') return { ok: false, needReupsert: false };
    if (
      asset.clusterLod === undefined &&
      asset.clusterLodRootPack instanceof Uint8Array &&
      this.streamed
    ) {
      return this.admitRootRevision(
        this.streamed,
        reg,
        handle,
        key,
        rev,
        asset,
        asset.clusterLodRootPack,
        prevRev !== undefined,
        borrowed,
      );
    }
    if (prevRev !== undefined && this.streamed?.resolveActiveMeshKey(key) !== undefined) {
      this.streamed.unloadMesh(key);
    }
    if (prevRev !== undefined) {
      const inc = this.needsFullMeshLayout(key, asset, companionOnly)
        ? ({ applied: false, reason: 'topology-or-layout-change' } as const)
        : this.tryUpdateCoreMeshInPlace(key, rev, asset, change);
      if (inc.applied) return { ok: true, needReupsert: inc.needReupsert };
      this.meshSyncCounters.lastFallbackReason = inc.reason;
      if (!companionOnly) this.source.removeMesh?.(key);
    } else {
      this.meshSyncCounters.lastFallbackReason = 'initial';
    }
    const result = this.uploadMeshRevision(
      key,
      rev,
      asset,
      prevRev !== undefined,
      materialForDraw,
      borrowed,
    );
    return result.ok ? result : { ...result, retry: true };
  }

  private resolveOwnedMeshCopy(
    reg: KernelAssetBridgeRegistryLike,
    handle: T.AssetHandle,
    fallback: T.MeshAsset,
    borrowed: boolean,
  ): T.MeshAsset {
    if (!borrowed) return fallback;
    const copied = this.hooks.copyAsset?.(reg, handle);
    const val = copied?.ok ? (copied.value as T.MeshAsset | undefined) : undefined;
    return val?.kind === 'mesh' ? val : fallback;
  }

  private admitRootRevision(
    streamed: StreamedMeshBridge,
    reg: KernelAssetBridgeRegistryLike,
    handle: T.AssetHandle,
    key: number,
    rev: number,
    asset: T.MeshAsset,
    rootPack: Uint8Array,
    needReupsert: boolean,
    borrowed: boolean,
  ) {
    const split =
      (this.source as { readonly supportsSplitVertexStreams?: boolean })
        .supportsSplitVertexStreams !== false;
    // Streamed root admission retains the base template across frames; never pass a borrowed MeshAsset.
    const ownedAsset = this.resolveOwnedMeshCopy(reg, handle, asset, borrowed);
    const ownedRootPack =
      ownedAsset !== asset && ownedAsset.clusterLodRootPack instanceof Uint8Array
        ? ownedAsset.clusterLodRootPack
        : borrowed
          ? rootPack.slice()
          : rootPack;
    const root = streamed.admit(key, ownedAsset, ownedRootPack, split);
    if (!root) {
      this.failedRoots ??= new Set();
      this.failedRoots.add(key);
      return { ok: false, needReupsert: false };
    }
    if (needReupsert && !this.meshLegacyVcMeta.get(key)?.companionOnly) this.source.removeMesh(key);
    const packed = this.hooks.packMeshVertices(root, false);
    const built = buildAssetBridgeMeshInput(
      key,
      root,
      packed,
      split,
      this.source.supportsScene4Bgl === false,
    );
    this.recordMeshRevision(key, rev, root, packed, built, split, false);
    this.meshMeta.clusterLod.add(key);
    return { ok: true, needReupsert };
  }

  private canUseColorLayoutOnly(
    asset: T.MeshAsset,
    upload: T.MeshAsset,
    materialForDraw: (() => number | undefined) | 'tracked',
  ): boolean {
    const a = upload.attributes;
    if (
      this.source.supportsScene4Bgl === false ||
      this.source.supportsSplitVertexStreams !== true ||
      !a.color ||
      a.tangentFrame ||
      a.skinIndex ||
      a.skinWeight ||
      asset.morphTargets?.length ||
      asset.lods?.length ||
      asset.clusterLodRootPack ||
      asset.submeshes.some((s) => s.topology !== 'triangle-list' || s.materialSlot !== 0)
    )
      return false;
    return this.prefersColorLayout(Boolean(a.uv1), materialForDraw);
  }
  private prefersColorLayout(
    hasUv1: boolean,
    materialForDraw: (() => number | undefined) | 'tracked',
  ): boolean {
    if (materialForDraw === 'tracked') return true;
    const key = materialForDraw();
    if (!key || (hasUv1 && this.uv1Materials.has(key))) return false;
    const input = this.materialBaseInputs.get(key);
    return input !== undefined && isLegacyFiveSlotMaterialInput(key, input);
  }
  private tryPackLegacyVcDirect(
    uploadAsset: T.MeshAsset,
  ): ReturnType<typeof packLegacyVcSplitDirect> {
    if (
      this.source.supportsScene4Bgl === false ||
      this.source.supportsSplitVertexStreams !== true
    ) {
      return undefined;
    }
    const rangeHooks = this.hooks.meshRanges;
    if (!rangeHooks) return undefined;
    return packLegacyVcSplitDirect(uploadAsset, (k) =>
      rangeHooks.getAttributeWindow(uploadAsset, k as keyof T.MeshAsset['attributes']),
    );
  }
  private uploadColorLayoutDirect(
    key: string,
    asset: T.MeshAsset,
    direct: NonNullable<ReturnType<typeof packLegacyVcSplitDirect>>,
    tables?: ExpandedClusterLodMesh['tables'],
  ): ReturnType<typeof buildAssetBridgeMeshInput> | undefined {
    const built = buildAssetBridgeMeshInput(
      key,
      asset,
      {
        vertices: EMPTY_FLOAT32_ARRAY,
        vertexCount: direct.vertexCount,
        skinned: false,
        splitVertexData: direct.splitVertexData,
        vertexStreams: direct.vertexStreams,
      },
      true,
    );
    if (!this.ensureCompanionMesh(built.meshInput, asset)) return undefined;
    if (tables && !this.source.registerMeshClusterLod?.(key, tables).ok) {
      this.source.removeMesh?.(key);
      return undefined;
    }
    return built;
  }
  private uploadColorLayout(
    key: string,
    asset: T.MeshAsset,
    input: KernelStandardMeshInput,
    tables?: ExpandedClusterLodMesh['tables'],
  ): KernelStandardMeshInput | undefined {
    const getWin = this.hooks.meshRanges
      ? (k: string) =>
          this.hooks.meshRanges?.getAttributeWindow(asset, k as keyof T.MeshAsset['attributes'])
      : undefined;
    const companion = buildLegacyVertexColorCompanionMesh(key, input, getWin);
    if (!this.ensureCompanionMesh(companion, asset)) return undefined;
    // A cluster controller is keyed by the drawn layout, not the asset handle.
    if (tables && !this.source.registerMeshClusterLod?.(key, tables).ok) {
      this.source.removeMesh?.(key);
      return undefined;
    }
    return companion;
  }
  private uploadColorOnlyRevision(
    key: number,
    rev: number,
    uploadAsset: T.MeshAsset,
    needReupsert: boolean,
    tables: ExpandedClusterLodMesh['tables'] | undefined,
    borrowed: boolean,
  ): { readonly ok: boolean; readonly needReupsert: boolean } {
    const vcKey = `legacyvc:${key}:r${rev}`;
    const direct = this.tryPackLegacyVcDirect(uploadAsset);
    if (direct !== undefined) {
      const builtDirect = this.uploadColorLayoutDirect(vcKey, uploadAsset, direct, tables);
      if (!builtDirect) return { ok: false, needReupsert: false };
      this.recordMeshRevision(
        key,
        rev,
        uploadAsset,
        { vertices: EMPTY_FLOAT32_ARRAY, skinned: false },
        builtDirect,
        false,
        false,
        tables,
        { key: vcKey, input: builtDirect.meshInput },
        borrowed,
      );
    } else {
      const packed = this.hooks.packMeshVertices(uploadAsset, false, false);
      const built = buildAssetBridgeMeshInput(key, uploadAsset, packed, false);
      const color = this.uploadColorLayout(vcKey, uploadAsset, built.meshInput, tables);
      if (!color) return { ok: false, needReupsert: false };
      this.recordMeshRevision(
        key,
        rev,
        uploadAsset,
        packed,
        built,
        false,
        false,
        tables,
        { key: vcKey, input: color },
        borrowed,
      );
    }
    this.registeredLegacyVcMeshes.add(vcKey);
    if (tables) this.meshMeta.clusterLod.add(key);
    else this.meshMeta.clusterLod.delete(key);
    return { ok: true, needReupsert };
  }
  private uploadMeshRevision(
    key: number,
    rev: number,
    asset: T.MeshAsset,
    needReupsert: boolean,
    materialForDraw?: (() => number | undefined) | 'tracked',
    borrowed = false,
  ) {
    const clExpanded =
      asset.clusterLod !== undefined ? this.hooks.expandClusterLodMesh?.(asset, rev) : undefined;
    const uploadAsset = clExpanded !== undefined ? clExpanded.expandedAsset : asset;
    if (materialForDraw && this.canUseColorLayoutOnly(asset, uploadAsset, materialForDraw)) {
      return this.uploadColorOnlyRevision(
        key,
        rev,
        uploadAsset,
        needReupsert,
        clExpanded?.tables,
        borrowed,
      );
    }
    return {
      ok: this.uploadBaseLayout(key, rev, uploadAsset, clExpanded?.tables, borrowed),
      needReupsert,
    };
  }
  private ensureBaseLayout(reg: KernelAssetBridgeRegistryLike | undefined, key: number): boolean {
    const src = this.meshLegacyVcMeta.get(key);
    if (!src?.companionOnly) return true;
    if (!reg) return false;
    const read = readAssetReadOnly<T.MeshAsset>(
      this.hooks.borrowAsset,
      this.hooks.copyAsset,
      reg,
      key as unknown as T.AssetHandle,
    );
    const asset = read?.value;
    if (!asset || asset.kind !== 'mesh') return false;
    const clExpanded =
      asset.clusterLod !== undefined
        ? this.hooks.expandClusterLodMesh?.(asset, src.rev)
        : undefined;
    const uploadAsset = clExpanded !== undefined ? clExpanded.expandedAsset : asset;
    const tables = src.tables ?? clExpanded?.tables;
    return this.uploadBaseLayout(key, src.rev, uploadAsset, tables, read.borrowed);
  }
  private uploadBaseLayout(
    key: number,
    rev: number,
    uploadAsset: T.MeshAsset,
    tables?: ExpandedClusterLodMesh['tables'],
    borrowed = false,
  ): boolean {
    const useSplit =
      (this.source as { readonly supportsSplitVertexStreams?: boolean })
        .supportsSplitVertexStreams !== false;
    const tf32 =
      useSplit &&
      uploadAsset.attributes.tangentFrame !== undefined &&
      WGSL_KERNEL_4BGL_PBR.includes('@location(14)');
    const packed = this.hooks.packMeshVertices(uploadAsset, tf32);
    const built = buildAssetBridgeMeshInput(
      key,
      uploadAsset,
      packed,
      useSplit,
      this.source.supportsScene4Bgl === false,
    );
    if (!this.source.ensureMesh(built.meshInput).ok) return false;
    if (
      tables &&
      this.revs.mesh.get(key) === rev &&
      this.meshLegacyVcMeta.get(key)?.companionOnly
    ) {
      // The companion already owns this hierarchy. A failed second registration
      // must leave its cluster routing and the ability to retry intact.
      if (!this.source.registerMeshClusterLod?.(key, tables).ok) {
        const input = built.meshInput;
        this.countFullMeshUpload(
          input,
          uploadAsset,
          input.splitVertexData ?? input.vertices,
          false,
        );
        this.source.removeMesh(key);
        return false;
      }
    } else {
      this.syncUploadedClusterLod(key, tables);
    }
    this.recordMeshRevision(
      key,
      rev,
      uploadAsset,
      packed,
      built,
      useSplit,
      tf32,
      this.meshMeta.clusterLod.has(key) ? tables : undefined,
      undefined,
      borrowed,
    );
    return true;
  }
  private syncUploadedClusterLod(
    key: number,
    tables: import('@forgeax/engine-shader/kernel-srp').ClusterLodAssetTables | undefined,
  ): void {
    const src = this.source as {
      registerMeshClusterLod?: (k: KernelResourceKey, t: unknown) => { readonly ok: boolean };
      unregisterMeshClusterLod?: (k: KernelResourceKey) => void;
    };
    if (tables !== undefined) {
      if (src.registerMeshClusterLod?.(key, tables).ok) this.meshMeta.clusterLod.add(key);
      else this.meshMeta.clusterLod.delete(key);
    } else if (this.meshMeta.clusterLod.delete(key)) {
      src.unregisterMeshClusterLod?.(key);
    }
  }
  hasMeshLodChain = (k: number): boolean => this.meshMeta.lods.has(k);
  resolveCoreMeshLodChain(
    reg: KernelAssetBridgeRegistryLike | undefined,
    meshKey: number,
    resolveRef: (ref: unknown) => number | undefined,
  ): KernelLodChainMeta | undefined {
    const [lods, localAabb] = [this.meshMeta.lods.get(meshKey), this.meshMeta.aabbs.get(meshKey)];
    if (!lods?.length || !localAabb || !reg) return undefined;
    const levels = lods.map((lvl) => {
      const lh = resolveRef(lvl.mesh);
      const ok =
        lh !== undefined && lh > 0 && this.ensureCoreMesh(reg, lh as unknown as T.AssetHandle);
      return { screenSize: lvl.screenSize, meshKey: ok ? lh : undefined };
    });
    return { localAabb, hysteresis: this.meshMeta.hyst.get(meshKey) ?? 0.08, levels };
  }
  ensureCoreMeshLodChain(
    reg: KernelAssetBridgeRegistryLike | undefined,
    meshKey: number,
    resolveRef: (ref: unknown) => number | undefined,
  ): void {
    const lods = this.meshMeta.lods.get(meshKey);
    if (!lods?.length || !reg) return;
    for (const lvl of lods) {
      const lh = resolveRef(lvl.mesh);
      if (lh !== undefined && lh > 0) this.ensureCoreMesh(reg, lh as unknown as T.AssetHandle);
    }
  }
  ensureCoreTexture(
    reg: KernelAssetBridgeRegistryLike | undefined,
    handle: T.AssetHandle,
  ): KernelResourceKey | undefined {
    return this.ensureTextureRevision(reg, handle, false).key;
  }
  private ensureTextureRevision(
    reg: KernelAssetBridgeRegistryLike | undefined,
    handle: T.AssetHandle,
    duringSweep: boolean,
  ): { readonly key: KernelResourceKey | undefined; readonly recreated: boolean } {
    const key = Number(handle);
    if (!(key > 0)) return { key: undefined, recreated: false };
    if (this.manual.texs.has(key)) return { key, recreated: false };
    if (!reg) return { key: undefined, recreated: false };
    this.drainMeshObserver(reg);
    const rr = reg.revision?.(handle);
    const rev = rr?.ok ? rr.value : 0;
    const previous = this.revs.tex.get(key);
    if (previous === rev) {
      this.pendingTextureChanges.delete(key);
      return { key, recreated: false };
    }
    // A second material can look up this texture between decode and the next sweep.
    // Publishing here would retire the handle still bound by earlier materials and
    // consume the dirty revision before the sweep can rebuild their bindings.
    if (!duringSweep && previous === -1 && this.placeholderEncodedTextures.get(key) === rev) {
      return { key, recreated: false };
    }
    const texChange = this.pendingTextureChanges.get(key);
    this.pendingTextureChanges.delete(key);
    const read = readAssetReadOnly<T.TextureAsset | T.GpuTextureAsset | { readonly kind: string }>(
      this.hooks.borrowAsset,
      this.hooks.copyAsset,
      reg,
      handle,
    );
    const asset = read?.value;
    if (!asset) {
      this.trackedTextureMeta.delete(key);
      return { key: undefined, recreated: false };
    }
    if (asset.kind === 'gpu-texture') {
      this.trackedTextureMeta.delete(key);
      return {
        key: this.gpuTextureSync?.ensureGeneratedTexture(
          reg as unknown as GpuTextureBakeRegistryLike,
          handle,
          asset as T.GpuTextureAsset,
        ),
        recreated: previous !== undefined,
      };
    }
    if (asset.kind === 'video') {
      this.trackedTextureMeta.delete(key);
      return { key: this.ensureVideoTextureCore(key, handle), recreated: previous !== undefined };
    }
    if (asset.kind !== 'texture') {
      this.trackedTextureMeta.delete(key);
      return { key: undefined, recreated: false };
    }
    const texAsset = asset as T.TextureAsset;
    if (texAsset.encoding !== undefined) {
      this.trackedTextureMeta.delete(key);
      return { key: this.ensureEncodedKtx2Core(key, rev, texAsset), recreated: true };
    }
    const borrowed = read?.borrowed === true;
    if (
      previous !== undefined &&
      previous >= 0 &&
      texChange !== undefined &&
      tryUpdateTrackedTextureInPlace(
        this.source,
        this.trackedTextureMeta,
        this.revs.tex,
        key,
        rev,
        texAsset,
        texChange,
        borrowed,
      )
    ) {
      return { key, recreated: false };
    }
    return reuploadDecodedTrackedTexture(
      this.source,
      this.trackedTextureMeta,
      this.revs.tex,
      this.placeholderEncodedTextures,
      this.decodedKtx2,
      (k, r, a) => this.syncTextureEmbeddedSampler(k, r, a),
      key,
      rev,
      previous,
      texAsset,
      borrowed,
    );
  }
  private syncTextureEmbeddedSampler(key: number, rev: number, asset: T.TextureAsset): void {
    const emb = (asset as { readonly sampler?: Partial<T.SamplerAsset> | undefined }).sampler;
    if (!emb || typeof emb !== 'object') {
      this.textureEmbeddedSamplers.delete(key);
      return;
    }
    const smpKey = `tex_smp:${key}:r${rev}`;
    const desc: KernelSamplerDesc = buildSamplerDescFromAsset(emb as T.SamplerAsset);
    if (this.source.ensureSampler?.(smpKey, desc).ok) {
      this.textureEmbeddedSamplers.set(key, { key: smpKey, desc });
    }
  }
  private ensureVideoTextureCore(
    key: number,
    handle: T.AssetHandle,
  ): KernelResourceKey | undefined {
    let tracked = this.videoTextures.get(key);
    if (!tracked) {
      tracked = {
        key,
        handle,
        uploadedStamp: Number.NaN,
        pendingStamp: Number.NaN,
        decoded: undefined,
        hasPlaceholder: false,
        version: 0,
        texKey: `video:${key}:v0`,
      };
      this.videoTextures.set(key, tracked);
    }
    const src = this.hooks.resolveVideoSource?.(this.activeWorld, handle);
    if (src === undefined && tracked.decoded === undefined && Number.isNaN(tracked.uploadedStamp)) {
      this.unresolvedVideoErrorCount += 1;
    }
    if (typeof VideoFrame !== 'undefined' && src instanceof VideoFrame) {
      this.scheduleVideoDecode(tracked, src);
    } else {
      const syncPx = readHtmlVideoPixelsSync(src);
      if (syncPx !== undefined) tracked.decoded = syncPx;
    }
    if (tracked.decoded !== undefined) return this.uploadVideoPixels(tracked, tracked.decoded);
    if (!tracked.hasPlaceholder && Number.isNaN(tracked.uploadedStamp)) {
      const okPh = this.source.ensureTexture({
        key: tracked.texKey,
        width: 1,
        height: 1,
        data: new Uint8Array([255, 255, 255, 255]),
        format: 'rgba8unorm-srgb',
        srgb: true,
      }).ok;
      if (okPh) tracked.hasPlaceholder = true;
    }
    return tracked.hasPlaceholder || !Number.isNaN(tracked.uploadedStamp)
      ? tracked.texKey
      : undefined;
  }
  private scheduleVideoDecode(tracked: TrackedVideoTextureCore, frame: VideoFrame): void {
    const stamp = frame.timestamp ?? 0;
    if (
      tracked.uploadedStamp === stamp ||
      tracked.pendingStamp === stamp ||
      tracked.decoded?.stamp === stamp
    )
      return;
    let cloned: VideoFrame;
    try {
      cloned = frame.clone();
    } catch {
      return;
    }
    tracked.pendingStamp = stamp;
    void copyWebCodecsVideoFrame(cloned, stamp).then((decoded) => {
      if (tracked.pendingStamp === stamp) tracked.pendingStamp = Number.NaN;
      if (decoded !== undefined) tracked.decoded = decoded;
    });
  }
  private uploadVideoPixels(
    tracked: TrackedVideoTextureCore,
    px: DecodedVideoPixelsCore,
  ): KernelResourceKey | undefined {
    if (tracked.uploadedStamp === px.stamp) return tracked.texKey;
    if (!Number.isNaN(tracked.uploadedStamp) || tracked.hasPlaceholder)
      this.source.removeTexture?.(tracked.texKey);
    tracked.version += 1;
    tracked.texKey = `video:${tracked.key}:v${tracked.version}`;
    const okUp = this.source.ensureTexture({
      key: tracked.texKey,
      width: px.width,
      height: px.height,
      data: px.data,
      format: 'rgba8unorm-srgb',
      srgb: true,
    }).ok;
    if (!okUp) return undefined;
    tracked.uploadedStamp = px.stamp;
    tracked.hasPlaceholder = false;
    return tracked.texKey;
  }
  private refreshVideoTexturesCore(): number[] | undefined {
    if (this.videoTextures.size === 0) return undefined;
    let updated: number[] | undefined;
    this.videoTextures.forEach((tracked) => {
      const prev = tracked.uploadedStamp;
      this.ensureVideoTextureCore(tracked.key, tracked.handle);
      if (tracked.uploadedStamp !== prev) {
        updated ??= [];
        updated.push(tracked.key);
      }
    });
    return updated;
  }
  private resetEncodedTextures(): void {
    this.decodedKtx2.clear();
    // A renderer or registry reset may reuse both a handle and its revision.
    // Keep old callbacks confined to their original group of in-flight jobs.
    this.pendingKtx2 = new Set();
    this.placeholderEncodedTextures.clear();
  }
  private ensureEncodedKtx2Core(
    key: number,
    rev: number,
    asset: T.TextureAsset,
  ): number | undefined {
    const cached = this.decodedKtx2.get(key);
    if (cached !== undefined && cached.rev === rev) {
      this.source.removeTexture?.(key);
      const srgb = asset.colorSpace === 'srgb';
      const okUp = this.source.ensureTexture({
        key,
        width: cached.width,
        height: cached.height,
        data: cached.data,
        format: srgb ? 'rgba8unorm-srgb' : 'rgba8unorm',
        srgb,
      }).ok;
      if (!okUp) return undefined;
      this.revs.tex.set(key, rev);
      this.placeholderEncodedTextures.delete(key);
      return key;
    }
    this.placeholderEncodedTextures.set(key, rev);
    const jobKey = `${key}:${rev}`;
    const transcode = this.hooks.transcodeEncodedTexture;
    const jobs = this.pendingKtx2;
    if (transcode && !jobs.has(jobKey)) {
      jobs.add(jobKey);
      const bytes = asset.data.slice();
      void transcode(bytes)
        .then((mip0) => {
          if (
            !mip0 ||
            jobs !== this.pendingKtx2 ||
            this.placeholderEncodedTextures.get(key) !== rev
          )
            return;
          this.decodedKtx2.set(key, {
            rev,
            width: mip0.width,
            height: mip0.height,
            data: mip0.data,
          });
          // Keep the placeholder in the revision sweep. A material may take a
          // live-parameter fast path and never request its textures a second time.
          // The sweep uploads the decoded pixels and rebuilds dependent samplers.
          this.revs.tex.set(key, -1);
        })
        .finally(() => {
          jobs.delete(jobKey);
        });
    }
    if (!this.revs.tex.has(key)) {
      this.source.ensureTexture({
        key,
        width: 1,
        height: 1,
        data: new Uint8Array([255, 255, 255, 255]),
        format: 'rgba8unorm-srgb',
        srgb: true,
      });
    }
    return key;
  }
  private linkMatTex(matKey: number, texKey: number): void {
    let ms = this.texMats.get(texKey);
    if (!ms) {
      ms = new Set();
      this.texMats.set(texKey, ms);
    }
    ms.add(matKey);
    let ts = this.matTexs.get(matKey);
    if (!ts) {
      ts = new Set();
      this.matTexs.set(matKey, ts);
    }
    ts.add(texKey);
  }
  private unlinkMatTexs(matKey: number): void {
    for (const tk of this.matTexs.get(matKey) ?? []) {
      const ms = this.texMats.get(tk);
      ms?.delete(matKey);
      if (ms?.size === 0) this.texMats.delete(tk);
    }
    this.matTexs.delete(matKey);
  }
  private unlinkTex(texKey: number): void {
    for (const mk of this.texMats.get(texKey) ?? []) this.matTexs.get(mk)?.delete(texKey);
    this.texMats.delete(texKey);
  }
  resolveTex(
    reg: KernelAssetBridgeRegistryLike | undefined,
    v: T.MaterialValue | null | undefined,
    matKey: number | MaterialAdmission,
  ): KernelResourceKey | undefined {
    const h = extractTexHandle(v);
    if (h !== undefined) {
      const tk = this.ensureCoreTexture(reg, h);
      if (typeof matKey === 'number') this.linkMatTex(matKey, Number(h));
      else {
        matKey.textures ??= new Set();
        matKey.textures.add(Number(h));
      }
      return tk;
    }
    if (!v || typeof v !== 'object') return undefined;
    if (this.rtResolver && 'source' in v) {
      const rtBinding = resolveRenderTargetMaterialSource(
        (v as { readonly source?: unknown }).source as never,
      );
      if (rtBinding !== undefined) return this.rtResolver(rtBinding.target);
    }
    const canvasSource = extractCanvasTextureSource(v);
    if (canvasSource !== undefined) return this.ensureCanvasTextureCore(canvasSource, matKey);
    const extSource = extractExternalTextureSource(v);
    if (extSource !== undefined)
      return this.externalTextureSync.ensureOrdinaryTexture(extSource, matKey);
    return undefined;
  }
  private clearMaterialState(key: number, replacing: boolean): void {
    const hadUploaded = this.flags.uploaded.delete(key);
    if (hadUploaded) this.source.removeMaterial?.(key);
    if (hadUploaded || replacing) this.flags.replaced.add(key);
    this.flags.unlit.delete(key);
    this.flags.lit.delete(key);
    this.flags.trans.delete(key);
    this.flags.transGlass.delete(key);
    this.flags.transBack.delete(key);
    this.flags.roughTrans.delete(key);
    this.materialBaseInputs.delete(key);
    for (const ek of this.extraPassKeys.get(key) ?? []) this.source.removeMaterial?.(ek);
    this.extraPassKeys.delete(key);
    this.stencilMaterialRefs.delete(key);
    this.materialSubsurfaceSlots.delete(key);
    this.trackSurfaceModelMaterial(key, undefined, undefined);
    this.retireMeshFormatVariants(key);
    this.mediumArts.delete(key);
    if (this.mediumArt?.materialKey === key) this.mediumArt = undefined;
    this.pendingMaterialAdmissions.delete(key);
    this.publishImageSubscriptions(key);
    this.customParamMaterials.delete(key);
    this.customParamLiveGenerations.delete(key);
    this.scrollingMaterials.delete(key);
    this.uv1Materials.delete(key);
    this.slotValidationCache.invalidateMaterial(key);
    this.cookedProjections.delete(key);
    this.unlinkMatTexs(key);
  }
  private resolveLegacyOrMediumShader(
    key: number,
    asset: T.MaterialAsset,
    vals: Record<string, T.MaterialValue>,
    isMed: boolean,
    reg: KernelAssetBridgeRegistryLike | undefined,
  ): {
    readonly registrationRejected?: true;
    readonly customShaderKey?: KernelResourceKey;
    readonly extraParams?: Float32Array;
  } {
    const mod = selectForwardMaterialPass(asset)?.program?.module ?? '';
    const lookupMod = (isMed ? this.hooks.readSingleLayerMediumModule(asset) : undefined) ?? mod;
    if (!lookupMod || (!isMed && lookupMod.startsWith('forgeax::'))) return {};
    const art = reg?.shaderRegistry?.findMaterialArtifact?.(lookupMod);
    const artSrc = art?.ok ? (art.value?.wgsl ?? art.value?.source) : undefined;
    let customShaderKey: KernelResourceKey | undefined;
    if (typeof artSrc === 'string') {
      const sKey = isMed ? `medium:${lookupMod}:${key}` : `custom:${lookupMod}`;
      const wgsl = isMed ? this.hooks.compileSingleLayerMedium(asset, artSrc) : artSrc;
      if (!this.source.registerCustomShader(sKey, wgsl).ok) return { registrationRejected: true };
      customShaderKey = sKey;
    }
    const scNames = customShaderKey
      ? (asset.parameters ?? [])
          .filter(
            (p) => p.type === 'f32' || p.type === 'vec2' || p.type === 'vec3' || p.type === 'vec4',
          )
          .map((p) => p.name)
      : [];
    if (!customShaderKey) return {};
    if (!scNames.length) return { customShaderKey };
    const extraParams = new Float32Array(Math.ceil((scNames.length * 4) / 4) * 4);
    packMaterialScalarParams(vals, scNames, extraParams);
    return { customShaderKey, extraParams };
  }
  private mergeModelCustomBindings(
    own: readonly KernelStandardMaterialCustomBinding[] | undefined,
    extra: readonly KernelStandardMaterialCustomBinding[] | undefined,
  ): KernelStandardMaterialCustomBinding[] | undefined {
    if (!extra?.length) return own === undefined ? undefined : [...own];
    if (!own?.length) return [...extra];
    const merged = [...own];
    for (const item of extra) {
      const idx = merged.findIndex((b) => b.binding === item.binding);
      if (idx < 0) {
        merged.push(item);
        continue;
      }
      const cur = merged[idx];
      const hasOwn =
        cur !== undefined &&
        ((cur.kind === 'texture' &&
          (cur.textureKey !== undefined || cur.textureId !== undefined)) ||
          (cur.kind === 'sampler' &&
            (cur.samplerKey !== undefined || cur.samplerId !== undefined)) ||
          (cur.kind === 'buffer' && cur.bufferId !== undefined) ||
          (cur.kind === 'external-texture' && cur.externalId !== undefined));
      if (!hasOwn) merged[idx] = item;
    }
    return merged;
  }
  private trackSurfaceModelMaterial(
    key: number,
    model: string | undefined,
    own: readonly KernelStandardMaterialCustomBinding[] | undefined,
  ): void {
    const prev = this.materialSurfaceStates.get(key);
    if (prev !== undefined && prev.model !== model) {
      const set = this.surfaceModelMaterials.get(prev.model);
      set?.delete(key);
      if (set?.size === 0) this.surfaceModelMaterials.delete(prev.model);
    }
    if (model === undefined) {
      this.materialSurfaceStates.delete(key);
      return;
    }
    let set = this.surfaceModelMaterials.get(model);
    if (set === undefined) {
      set = new Set<number>();
      this.surfaceModelMaterials.set(model, set);
    }
    set.add(key);
    this.materialSurfaceStates.set(key, { model, own });
  }
  private resolveCustomSurfaceBindings(
    reg: KernelAssetBridgeRegistryLike | undefined,
    draft: MaterialAdmission,
    vals: Record<string, T.MaterialValue>,
    surf: import('./custom-surface-sync.js').CustomSurfaceResolution,
    trackPrimary = true,
  ): KernelStandardMaterialCustomBinding[] | undefined {
    let out: KernelStandardMaterialCustomBinding[] | undefined;
    for (const p of surf.customTextureParams ?? []) {
      const textureKey = this.resolveTex(reg, vals[p.name], draft);
      out ??= [];
      out.push({
        binding: p.binding,
        kind: 'texture',
        ...(textureKey === undefined ? {} : { textureKey }),
        ...(p.cubeView === true ? { cubeView: true } : {}),
      });
    }
    for (const p of surf.customSamplerParams ?? []) {
      const rawSmp = (vals[p.name] as { readonly sampler?: unknown } | undefined)?.sampler;
      const sh =
        typeof rawSmp === 'number' && rawSmp > 0 ? (rawSmp as unknown as T.AssetHandle) : undefined;
      const samplerKey = sh !== undefined ? this.ensureSamplerHandle(reg, sh)?.key : undefined;
      out ??= [];
      out.push({
        binding: p.binding,
        kind: 'sampler',
        ...(samplerKey === undefined ? {} : { samplerKey }),
      });
    }
    if (trackPrimary && surf.surfaceModel !== undefined)
      draft.model = { name: surf.surfaceModel, own: out };
    const modelBindings =
      surf.surfaceModel === undefined
        ? undefined
        : this.surfaceModelBindings.get(surf.surfaceModel);
    return this.mergeModelCustomBindings(out, modelBindings);
  }
  private applyMaterialStencilOverlay(
    draft: MaterialAdmission,
    asset: T.MaterialAsset,
    input: KernelStandardMaterialInput,
  ): KernelStandardMaterialInput {
    const meta = extractMaterialStencilMeta(asset);
    if (meta === undefined) {
      return input;
    }
    draft.stencil = meta.stencilRef;
    if (!meta.isTestOverlay) return { ...input, stencilRef: meta.stencilRef };
    return {
      ...input,
      stencilRef: meta.stencilRef,
      transparent: true,
      alphaMode: input.alphaCutoff && input.alphaCutoff > 0 ? 'mask' : 'blend',
      queue: Math.max(input.queue ?? 0, 3000),
      ...(!input.transparent ? { noBlending: true } : {}),
    };
  }
  private buildBackdropCompanionFields(
    needBackdrop: boolean,
    isMedium: boolean,
    q0: number,
  ): Partial<KernelStandardMaterialInput> {
    if (!needBackdrop) return {};
    return {
      transparent: true,
      alphaMode: 'blend' as const,
      noBlending: false,
      ...(isMedium ? { depthWrite: true } : {}),
      // Route SingleLayerMedium to its dedicated post-backdrop queue (4003) so planar
      // reflection captures can exclude water/medium surfaces without excluding refractive
      // glass (`3002` -> `4002`). Explicit queue 3001 stays in the transmission-back pass
      // so nested inner transmissive layers capture into the second backdrop copy.
      queue: !isMedium && q0 === 3001 ? 3001 : Math.max(q0, isMedium ? 4003 : 3002),
    };
  }
  private buildCustomSurfaceRtFields(
    surf: import('./custom-surface-sync.js').CustomSurfaceResolution,
  ): Partial<KernelStandardMaterialInput> {
    return {
      ...(surf.customCardCaptureShaderKey === undefined
        ? {}
        : { customCardCaptureShaderKey: surf.customCardCaptureShaderKey }),
      ...(surf.customRtHitEvalShaderKey === undefined
        ? {}
        : { customRtHitEvalShaderKey: surf.customRtHitEvalShaderKey }),
      ...(surf.customRtHitEvalExtraBindings === undefined
        ? {}
        : { customRtHitEvalExtraBindings: surf.customRtHitEvalExtraBindings }),
      ...(surf.customRtWpoDeformShaderKey === undefined
        ? {}
        : { customRtWpoDeformShaderKey: surf.customRtWpoDeformShaderKey }),
      ...(surf.skinned === true ? { skinned: true } : {}),
      ...(surf.rigidOpaqueSurface ? { rigidOpaqueSurface: true } : {}),
      ...(surf.forwardOnlyInDeferred === true ? { forwardOnlyInDeferred: true } : {}),
      ...(surf.visibilitySurfaceSpec === undefined
        ? {}
        : { visibilitySurfaceSpec: surf.visibilitySurfaceSpec }),
    };
  }
  private buildCustomSurfaceShaderCompanionFields(
    surf: import('./custom-surface-sync.js').CustomSurfaceResolution,
  ): Partial<KernelStandardMaterialInput> {
    return {
      ...(surf.customShadowShaderKey === undefined
        ? {}
        : { customShadowShaderKey: surf.customShadowShaderKey }),
      ...(surf.customDepthPrepassShaderKey === undefined
        ? {}
        : { customDepthPrepassShaderKey: surf.customDepthPrepassShaderKey }),
      ...(surf.customScreenShadowShaderKey === undefined
        ? {}
        : { customScreenShadowShaderKey: surf.customScreenShadowShaderKey }),
      ...(surf.customGBufferShaderKey === undefined
        ? {}
        : { customGBufferShaderKey: surf.customGBufferShaderKey }),
      ...(surf.customDeferredGbufferCompactShaderKey === undefined
        ? {}
        : { customDeferredGbufferCompactShaderKey: surf.customDeferredGbufferCompactShaderKey }),
      ...(surf.customDeferredGbufferShaderKey === undefined
        ? {}
        : { customDeferredGbufferShaderKey: surf.customDeferredGbufferShaderKey }),
      ...(surf.compactDeferredShaderKey === undefined
        ? {}
        : { compactDeferredShaderKey: surf.compactDeferredShaderKey }),
    };
  }
  private buildCustomSurfaceOverrideFields(
    overrides: NonNullable<
      import('./custom-surface-sync.js').CustomSurfaceResolution['materialOverrides']
    >,
  ): Partial<KernelStandardMaterialInput> {
    return {
      ...(overrides.transparent === undefined ? {} : { transparent: overrides.transparent }),
      ...(overrides.alphaMode === undefined ? {} : { alphaMode: overrides.alphaMode }),
      ...(overrides.blendMode === undefined ? {} : { blendMode: overrides.blendMode }),
      ...(overrides.noBlending === undefined ? {} : { noBlending: overrides.noBlending }),
      ...(overrides.depthWrite === undefined ? {} : { depthWrite: overrides.depthWrite }),
      ...(overrides.queue === undefined ? {} : { queue: overrides.queue }),
    };
  }
  private buildResolvedCustomSurfaceResult(
    reg: KernelAssetBridgeRegistryLike | undefined,
    draft: MaterialAdmission,
    asset: T.MaterialAsset,
    vals: Record<string, T.MaterialValue>,
    surf: import('./custom-surface-sync.js').CustomSurfaceResolution,
    passIdx = 0,
  ): {
    readonly customShaderKey: KernelResourceKey;
    readonly extraParams: Float32Array;
    readonly customBindings?: readonly KernelStandardMaterialCustomBinding[];
    readonly companionFields: Partial<KernelStandardMaterialInput>;
    readonly preserveAuthoredAlpha?: boolean;
  } {
    const customBindings = this.resolveCustomSurfaceBindings(reg, draft, vals, surf, passIdx === 0);
    const pass0 =
      passIdx > 0 && 'passes' in asset ? asset.passes?.[passIdx] : selectForwardMaterialPass(asset);
    const q0 = (pass0 as { readonly queue?: number } | undefined)?.queue ?? 0;
    const isMedium = surf.isSingleLayerMedium === true;
    const needBackdrop = isMedium || surf.requiresSceneBackdrop === true;
    const backdropFields = this.buildBackdropCompanionFields(needBackdrop, isMedium, q0);
    const companionFields: Partial<KernelStandardMaterialInput> = {
      // The uniform's mask bit also gates authored thresholds in the G-buffer.
      ...(surf.rigidAlphaClip ? { alphaMode: 'mask' as const } : {}),
      ...this.buildCustomSurfaceShaderCompanionFields(surf),
      ...this.buildCustomSurfaceRtFields(surf),
      ...(surf.materialOverrides !== undefined
        ? this.buildCustomSurfaceOverrideFields(surf.materialOverrides)
        : backdropFields),
    };
    return {
      customShaderKey: surf.customShaderKey,
      extraParams: surf.extraParams,
      ...(customBindings?.length ? { customBindings } : {}),
      companionFields,
      ...(surf.preserveAuthoredAlpha === true ? { preserveAuthoredAlpha: true } : {}),
    };
  }
  private resolveCustomMaterialShader(
    reg: KernelAssetBridgeRegistryLike | undefined,
    elapsedSeconds: number,
    key: number,
    draft: MaterialAdmission,
    asset: T.MaterialAsset,
    vals: Record<string, T.MaterialValue>,
    isMed: boolean,
    proj: MaterialProjectionLike | undefined,
    passIdx = 0,
  ): {
    readonly registrationRejected?: true;
    readonly customShaderKey?: KernelResourceKey;
    readonly extraParams?: Float32Array;
    readonly customBindings?: readonly KernelStandardMaterialCustomBinding[];
    readonly companionFields?: Partial<KernelStandardMaterialInput>;
    readonly preserveAuthoredAlpha?: boolean;
  } {
    const passMod =
      (passIdx > 0 && 'passes' in asset
        ? asset.passes?.[passIdx]
        : selectForwardMaterialPass(asset)
      )?.program?.module ?? '';
    const variantSurf =
      passIdx === 0
        ? this.materialVariantsSync.resolve(
            this.source,
            asset,
            isDecodedMaterialUnlit(asset, passMod),
          )
        : undefined;
    if (variantSurf !== undefined)
      return this.buildResolvedCustomSurfaceResult(reg, draft, asset, vals, variantSurf, passIdx);
    if (this.customSurface.hasCustomPass(asset, passIdx, this.hooks)) {
      const templateSources = proj?.sourceTemplate?.sources;
      const eagerKey =
        proj?.sourceTemplate !== undefined
          ? undefined
          : resolvePassCookedArtifactKey(
              reg,
              key,
              asset,
              passIdx,
              this.device,
              this.hooks.selection,
            );
      let surf = this.customSurface.resolvePass(
        this.source,
        asset,
        passIdx,
        reg?.shaderRegistry,
        this.fallbackShaderRegistry,
        eagerKey,
        elapsedSeconds,
        templateSources,
        vals,
        this.hooks,
      );
      if (surf === undefined && proj?.sourceTemplate !== undefined) {
        const fbKey = resolvePassCookedArtifactKey(
          reg,
          key,
          asset,
          passIdx,
          this.device,
          this.hooks.selection,
        );
        if (fbKey !== undefined)
          surf = this.customSurface.resolvePass(
            this.source,
            asset,
            passIdx,
            reg?.shaderRegistry,
            this.fallbackShaderRegistry,
            fbKey,
            elapsedSeconds,
            templateSources,
            vals,
            this.hooks,
          );
      }
      if (surf === null) return { registrationRejected: true };
      if (surf !== undefined) {
        if (
          passIdx === 0 &&
          surf.compiledWgsl !== undefined &&
          proj?.specializationKey !== undefined
        ) {
          const art = this.hooks.registerCompiledSurfaceArtifact?.(
            reg,
            key,
            surf.compiledWgsl,
            proj.specializationKey,
            surf.surfaceModule ?? asset.surface?.module ?? 'surface',
            surf.isSingleLayerMedium === true,
          );
          if (surf.isSingleLayerMedium === true && art !== undefined) {
            draft.medium = art;
          }
        }
        return this.buildResolvedCustomSurfaceResult(reg, draft, asset, vals, surf, passIdx);
      }
    }
    return this.resolveLegacyOrMediumShader(key, asset, vals, isMed, reg);
  }
  private readCookedProjection(
    reg: KernelAssetBridgeRegistryLike | undefined,
    key: number,
    asset: T.MaterialAsset,
  ): MaterialProjectionLike | undefined {
    let proj: MaterialProjectionLike | undefined;
    try {
      proj = getMaterialProjectionSafe(reg, key, asset);
    } catch {
      proj = undefined;
    }
    return proj;
  }
  // Each set belongs to one concrete binding. A rejected replacement keeps the
  // previous draw alive, even if another consumer has advanced several versions.
  private readonly retireImage = (users: Set<number>, release: () => void): void => {
    for (const key of users) {
      if (this.revs.mat.has(key)) this.pendingMaterialAdmissions.add(key);
      // Direct numeric lookups do not own a retained material binding.
      if (!this.materialImages.get(key)?.has(users)) users.delete(key);
    }
    if (users.size) this.retiredImages.set(users, release);
    else release();
  };
  private publishImageSubscriptions(key: number, next?: Set<Set<number>>) {
    for (const current of this.materialImages.get(key) ?? []) {
      if (next?.has(current)) continue;
      current.delete(key);
      if (current.size === 0) {
        this.retiredImages.get(current)?.();
        this.retiredImages.delete(current);
      }
    }
    if (next) {
      for (const keys of next) keys.add(key);
      this.materialImages.set(key, next);
    } else this.materialImages.delete(key);
  }
  private publishMaterialDependencies(
    key: number,
    draft: MaterialAdmission,
    scroll: TextureUvScrollSpec | undefined,
  ) {
    this.pendingMaterialAdmissions.delete(key);
    this.publishImageSubscriptions(key, draft.consumers);
    this.unlinkMatTexs(key);
    for (const texture of draft.textures ?? []) this.linkMatTex(key, texture);
    if (draft.uv1) this.uv1Materials.add(key);
    else this.uv1Materials.delete(key);
    if (scroll) this.scrollingMaterials.set(key, scroll);
    else this.scrollingMaterials.delete(key);
    if (draft.stencil !== undefined) this.stencilMaterialRefs.set(key, draft.stencil);
    else this.stencilMaterialRefs.delete(key);
    if (draft.profile) this.materialSubsurfaceSlots.set(key, draft.profile);
    else this.materialSubsurfaceSlots.delete(key);
    this.trackSurfaceModelMaterial(key, draft.model?.name, draft.model?.own);
    if (draft.medium) {
      this.mediumArts.set(key, draft.medium);
      this.mediumArt = draft.medium;
    } else {
      this.mediumArts.delete(key);
      if (this.mediumArt?.materialKey === key) this.mediumArt = undefined;
    }
  }
  private recordCookedProjection(
    reg: KernelAssetBridgeRegistryLike | undefined,
    key: number,
    asset: T.MaterialAsset,
    proj: MaterialProjectionLike | undefined,
    hasNativeCustomShader = false,
  ) {
    const nativeWebGpu4BglTemplate =
      hasNativeCustomShader &&
      proj?.sourceTemplate !== undefined &&
      this.device.backend !== 'webgl2' &&
      this.device.capability !== 'uniform-fallback';
    if (
      this.materialSurfaceStates.has(key) ||
      isSingleLayerWaterMaterialAsset(asset) ||
      nativeWebGpu4BglTemplate
    ) {
      this.cookedProjections.delete(key);
      return;
    }
    if (proj !== undefined && typeof proj.materialGuid === 'string') {
      const guid =
        proj.materialGuid.length > 0 ? proj.materialGuid : reg?.guidOf?.(key as T.AssetHandle);
      this.cookedProjections.set(key, {
        asset,
        projection: proj,
        guid,
        hasNativeCustomShader,
      });
    } else {
      this.cookedProjections.delete(key);
    }
  }
  private ensureSamplerHandle(
    reg: KernelAssetBridgeRegistryLike | undefined,
    sh: T.AssetHandle,
  ): { readonly key: KernelResourceKey; readonly desc: KernelSamplerDesc } | undefined {
    if (!reg) return undefined;
    const num = Number(sh);
    if (!(num > 0)) return undefined;
    const sp = readAssetOnce<T.SamplerAsset>(this.hooks.borrowAsset, this.hooks.copyAsset, reg, sh);
    if (!sp) return undefined;
    const sk = `samp:${num}`;
    const desc: KernelSamplerDesc = buildSamplerDescFromAsset(sp);
    if (!this.source.ensureSampler(sk, desc).ok) return undefined;
    this.samplerDescs.set(num, desc);
    return { key: sk, desc };
  }
  private resolveMaterialSamplerKey(
    reg: KernelAssetBridgeRegistryLike | undefined,
    vals: Record<string, T.MaterialValue>,
  ): KernelResourceKey | undefined {
    for (const slot of [
      vals.baseColorTexture,
      vals.texture,
      vals.displacementTexture,
      vals.normalTexture,
      vals.bumpTexture,
      vals.metallicRoughnessTexture,
      vals.occlusionTexture,
    ]) {
      const raw = (slot as { readonly sampler?: unknown } | undefined)?.sampler;
      if (typeof raw === 'number' && raw > 0) {
        return this.ensureSamplerHandle(reg, raw as unknown as T.AssetHandle)?.key;
      }
    }
    return undefined;
  }
  private updateShadowCasterFlag(key: number, asset: T.MaterialAsset): void {
    const passes = 'passes' in asset ? asset.passes : undefined;
    if (!Array.isArray(passes) || passes.length === 0) {
      this.flags.noShadowCaster.delete(key);
      return;
    }
    const has = passes.some((p) => {
      const tags = p.renderState?.tags as Readonly<Record<string, unknown>> | undefined;
      return (
        p.name === 'ShadowCaster' ||
        (p as { passKind?: unknown }).passKind === 'shadow-caster' ||
        tags?.LightMode === 'ShadowCaster'
      );
    });
    if (has) this.flags.noShadowCaster.delete(key);
    else this.flags.noShadowCaster.add(key);
  }
  private updateMaterialClassificationFlags(
    key: number,
    dec: ReturnType<typeof decodeKernelMaterialInput>,
    isMed: boolean,
    compFields: Partial<KernelStandardMaterialInput> | undefined,
  ): void {
    const requiresBackdrop =
      isMed || (compFields?.alphaMode === 'blend' && (compFields.queue ?? 0) >= 3002);
    if (dec.unlit) {
      this.flags.unlit.add(key);
      this.flags.lit.delete(key);
    } else {
      this.flags.lit.add(key);
      this.flags.unlit.delete(key);
    }
    if (dec.transmission > 0 || requiresBackdrop) {
      this.flags.trans.add(key);
      if (dec.transmission > 0 && !isMed) this.flags.transGlass.add(key);
      else this.flags.transGlass.delete(key);
      const effQ = compFields?.queue ?? dec.input.queue;
      if (!isMed && effQ === 3001) this.flags.transBack.add(key);
      else this.flags.transBack.delete(key);
      if (dec.transmission > 0 && dec.roughness > 0.04) this.flags.roughTrans.add(key);
      else this.flags.roughTrans.delete(key);
    } else {
      this.flags.trans.delete(key);
      this.flags.transGlass.delete(key);
      this.flags.transBack.delete(key);
      this.flags.roughTrans.delete(key);
    }
  }
  private applyStandaloneSingleLayerWaterPreviewFallback(
    reg: KernelAssetBridgeRegistryLike | undefined,
    draft: MaterialAdmission,
    vals: Record<string, T.MaterialValue>,
    input: KernelStandardMaterialInput,
  ): KernelStandardMaterialInput {
    const readVec3 = (
      raw: unknown,
      fallback: readonly [number, number, number],
    ): readonly [number, number, number] => {
      if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
        const arr = raw as ArrayLike<number>;
        const x = Number(arr[0]);
        const y = Number(arr[1]);
        const z = Number(arr[2]);
        if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) return [x, y, z];
      }
      return fallback;
    };
    const readNum = (raw: unknown, fallback: number): number =>
      typeof raw === 'number' && Number.isFinite(raw) ? raw : fallback;
    const absorptionDist = readVec3(vals.absorptionDistanceM, [0.1, 1.5, 3.5]);
    const absorptionScale = Math.max(0.05, readNum(vals.absorptionScale, 8.0));
    const scatterCol = readVec3(vals.scatteringColor, [1.0, 1.0, 1.0]);
    const scatterScale = Math.max(0.0, readNum(vals.scatteringScalePerM, 0.05));
    const albedoTint = readVec3(vals.waterAlbedo, [0.85, 0.85, 0.85]);
    const roughness = Math.min(1, Math.max(0.02, readNum(vals.waterRoughness, 0.04)));
    // Evaluate single-layer Beer-Lambert absorption + in-scattering at a 1.5 m canonical sphere depth
    // so lake, ocean, river, custom, and far-mesh thumbnails remain visually distinct and physically shaded.
    const depthM = 1.5;
    const shadeChannel = (i: 0 | 1 | 2) => {
      const sigmaA = 1.0 / Math.max(0.05, absorptionDist[i] * absorptionScale);
      const sigmaS = Math.max(0, scatterCol[i]) * scatterScale;
      const sigmaT = Math.max(1e-4, sigmaA + sigmaS);
      const transmittance = Math.exp(-sigmaT * depthM);
      const inScatter = (sigmaS / sigmaT) * (1.0 - transmittance);
      return Math.min(1, Math.max(0.02, transmittance * 0.22 * albedoTint[i] + inScatter * 0.85));
    };
    const waterNormalKey =
      this.resolveTex(reg, vals.waterNormalTexture, draft) ??
      this.resolveTex(reg, vals.normalTexture, draft) ??
      input.normalTextureKey;
    return {
      ...input,
      baseColor: [shadeChannel(0), shadeChannel(1), shadeChannel(2), 1.0],
      roughness,
      metallic: 0.0,
      ior: 1.333,
      clearcoat: 0.9,
      clearcoatRoughness: Math.max(0.02, roughness),
      ...(waterNormalKey === undefined ? {} : { normalTextureKey: waterNormalKey }),
      transparent: false,
      alphaMode: 'opaque',
      cullMode: 'none',
      doubleSided: true,
      queue: 2000,
    };
  }
  private assembleFinalMaterialInput(
    baseInput: KernelStandardMaterialInput,
    isMed: boolean,
    extOverride: ReturnType<EcsExternalTextureSync['resolveExternalSlotOverride']>,
    custom: ReturnType<KernelAssetBridgeCore['resolveCustomMaterialShader']>,
  ): KernelStandardMaterialInput {
    const compFields: Partial<KernelStandardMaterialInput> | undefined =
      custom.preserveAuthoredAlpha === true && !baseInput.transparent
        ? { ...custom.companionFields, noBlending: true }
        : custom.companionFields;
    const merged: KernelStandardMaterialInput =
      extOverride || compFields ? { ...baseInput, ...compFields, ...extOverride } : baseInput;
    if (!isMed || !this.mediumCustomBindings?.length) return merged;
    const medSlots = new Set(this.mediumCustomBindings.map((b) => b.binding));
    const nonMed = (merged.customBindings ?? []).filter((b) => !medSlots.has(b.binding));
    return { ...merged, customBindings: [...nonMed, ...this.mediumCustomBindings] };
  }
  private resolveCoreMaterialCustomAndUv1(
    reg: KernelAssetBridgeRegistryLike | undefined,
    elapsedSeconds: number,
    key: number,
    draft: MaterialAdmission,
    asset: T.MaterialAsset,
    vals: Record<string, T.MaterialValue>,
    isMed: boolean,
    proj: ReturnType<KernelAssetBridgeCore['readCookedProjection']>,
  ) {
    const primaryUv =
      asset.values !== undefined ? primaryUvTextureCandidate(asset.values) : undefined;
    const primaryUvSet =
      primaryUv && typeof primaryUv === 'object' && 'coordinates' in primaryUv
        ? (primaryUv as { readonly coordinates?: { readonly set?: number } }).coordinates?.set
        : undefined;
    draft.uv1 = primaryUvSet === 1;
    const extOverride = this.externalTextureSync.resolveExternalSlotOverride(asset, draft);
    if (extOverride === null) {
      const custom: ReturnType<KernelAssetBridgeCore['resolveCustomMaterialShader']> = {
        registrationRejected: true,
      };
      return { extOverride: undefined, custom };
    }
    const custom: ReturnType<KernelAssetBridgeCore['resolveCustomMaterialShader']> = extOverride
      ? {
          ...(extOverride.customShaderKey !== undefined
            ? { customShaderKey: extOverride.customShaderKey }
            : {}),
          ...(extOverride.customBindings !== undefined
            ? { customBindings: extOverride.customBindings }
            : {}),
        }
      : this.resolveCustomMaterialShader(reg, elapsedSeconds, key, draft, asset, vals, isMed, proj);
    return { extOverride, custom };
  }
  private syncExtraForwardPasses(
    reg: KernelAssetBridgeRegistryLike | undefined,
    key: number,
    draft: MaterialAdmission,
    asset: T.MaterialAsset,
    vals: Record<string, T.MaterialValue>,
    elapsedSeconds: number,
    proj: MaterialProjectionLike | undefined,
    extOverride: ReturnType<EcsExternalTextureSync['resolveExternalSlotOverride']>,
    custom: ReturnType<KernelAssetBridgeCore['resolveCustomMaterialShader']>,
    finalInput: KernelStandardMaterialInput,
  ): boolean {
    if (custom.registrationRejected) return false;
    const fwdPasses = selectForwardPassIndices(asset);
    if (fwdPasses.length <= 1) return this.source.ensureMaterial(finalInput).ok;
    const previous = this.extraPassKeys.get(key);
    // Stage the complete set under inactive keys. Never replace the live pass
    // of a shared surface until the primary and all its passes are accepted.
    const extraKeys: KernelResourceKey[] = [];
    const pQueue = finalInput.queue ?? (finalInput.transparent ? 3000 : 2000);
    const smpKey = this.resolveMaterialSamplerKey(reg, vals);
    for (let i = 1; i < fwdPasses.length; i++) {
      const pIdx = fwdPasses[i];
      if (pIdx !== undefined) {
        const slot = `matpass:${key}:${i}`;
        const pKey = previous?.includes(slot) ? `${slot}:next` : slot;
        const pIn = this.buildSingleExtraForwardPassInput(
          reg,
          key,
          draft,
          asset,
          vals,
          elapsedSeconds,
          proj,
          extOverride,
          custom,
          smpKey,
          pQueue,
          i,
          pIdx,
          pKey,
        );
        if (!pIn || !this.source.ensureMaterial(pIn).ok) return this.discardStagedPasses(extraKeys);
        extraKeys.push(pKey);
      }
    }
    if (!this.source.ensureMaterial(finalInput).ok) return this.discardStagedPasses(extraKeys);
    this.extraPassKeys.set(key, extraKeys);
    return true;
  }
  private releasePreviousPasses(
    key: number,
    previousPasses: readonly KernelResourceKey[] | undefined,
  ) {
    if (previousPasses) {
      if (this.extraPassKeys.get(key) === previousPasses) this.extraPassKeys.delete(key);
      for (const extra of previousPasses) this.source.removeMaterial?.(extra);
    }
  }
  private discardStagedPasses(keys: readonly KernelResourceKey[]): false {
    for (const staged of keys) this.source.removeMaterial?.(staged);
    return false;
  }
  private buildSingleExtraForwardPassInput(
    reg: KernelAssetBridgeRegistryLike | undefined,
    key: number,
    draft: MaterialAdmission,
    asset: T.MaterialAsset,
    vals: Record<string, T.MaterialValue>,
    elapsedSeconds: number,
    proj: MaterialProjectionLike | undefined,
    extOverride: ReturnType<EcsExternalTextureSync['resolveExternalSlotOverride']>,
    custom: ReturnType<KernelAssetBridgeCore['resolveCustomMaterialShader']>,
    smpKey: KernelResourceKey | undefined,
    pQueue: number,
    passOrder: number,
    pIdx: number,
    pKey: string,
  ): KernelStandardMaterialInput | undefined {
    const pCust = extOverride
      ? custom
      : this.resolveCustomMaterialShader(
          reg,
          elapsedSeconds,
          key,
          draft,
          asset,
          vals,
          false,
          proj,
          pIdx,
        );
    if (pCust.registrationRejected) return undefined;
    const pDec = decodeKernelMaterialInput({
      key: pKey,
      passIndex: pIdx,
      asset,
      vals,
      isMed: false,
      resolveTex: (v) => this.resolveTex(reg, v, draft),
      resolveSmp: (sh, tk) =>
        sh !== undefined
          ? this.ensureSamplerHandle(reg, sh)
          : typeof tk === 'number'
            ? this.textureEmbeddedSamplers.get(tk)
            : undefined,
      samplerKey: smpKey,
      elapsedSeconds,
      customShaderKey: pCust.customShaderKey,
      extraParams: pCust.extraParams,
      customBindings: pCust.customBindings,
      resolveCompactSubsurfaceProfileId: (sk) => this.resolveSubsurfaceProfileSlot(draft, sk),
    });
    const rawIn = this.assembleFinalMaterialInput(pDec.input, false, extOverride, pCust);
    const rq = rawIn.queue ?? (rawIn.transparent ? 3000 : 2000);
    return rawIn.transparent && rq <= pQueue ? { ...rawIn, queue: pQueue + passOrder } : rawIn;
  }
  ensureCoreMaterialKey(
    reg: KernelAssetBridgeRegistryLike | undefined,
    handle: T.AssetHandle,
    facts: CachedMaterialFacts | undefined,
    elapsedSeconds: number,
  ): KernelResourceKey | undefined {
    const key = Number(handle);
    if (!(key > 0)) return undefined;
    this.ensureCoreMaterial(reg, handle, facts, elapsedSeconds);
    return this.manual.mats.has(key) || this.materialBaseInputs.has(key) ? key : undefined;
  }
  ensureCoreMaterial(
    reg: KernelAssetBridgeRegistryLike | undefined,
    handle: T.AssetHandle,
    facts: CachedMaterialFacts | undefined,
    elapsedSeconds: number,
  ): boolean {
    const key = Number(handle);
    if (!(key > 0)) return false;
    if (this.manual.mats.has(key)) return true;
    if (reg) this.ensureMeshObserver(reg);
    const prevRev = this.revs.mat.get(key);
    if (!facts) {
      if (reg) this.revs.mat.set(key, -1);
      return false;
    }
    if (prevRev === facts.revision && !this.pendingMaterialAdmissions.has(key))
      return !this.uncookedFailures.has(key);
    const asset = facts.asset;
    if (asset.domain === 'light-function') {
      this.clearMaterialState(key, prevRev !== undefined);
      this.uncookedFailures.delete(key);
      this.flags.lightFn.add(key);
      this.revs.mat.set(key, facts.revision);
      return false;
    }
    this.flags.lightFn.delete(key);
    const failure = validateDeviceMaterialAdmission(
      reg,
      key,
      facts.revision,
      asset,
      this.device,
      this.hooks.selection,
    );
    if (failure !== undefined) {
      this.clearMaterialState(key, prevRev !== undefined);
      this.uncookedFailures.set(key, failure);
      this.revs.mat.set(key, facts.revision);
      return false;
    }
    this.uncookedFailures.delete(key);
    const [vals, isMed] = [linearizeMaterialValues(asset), this.hooks.isSingleLayerMedium(asset)];
    const draft: MaterialAdmission = {};
    if (isMed) draft.medium = { materialKey: key, materialHandle: key };
    const proj = this.readCookedProjection(reg, key, asset);
    const { extOverride, custom } = this.resolveCoreMaterialCustomAndUv1(
      reg,
      elapsedSeconds,
      key,
      draft,
      asset,
      vals,
      isMed,
      proj,
    );
    const dec = decodeKernelMaterialInput({
      key,
      asset,
      vals,
      isMed,
      resolveTex: (v) => this.resolveTex(reg, v, draft),
      resolveSmp: (sh, texKey) =>
        sh !== undefined
          ? this.ensureSamplerHandle(reg, sh)
          : typeof texKey === 'number'
            ? this.textureEmbeddedSamplers.get(texKey)
            : undefined,
      samplerKey: this.resolveMaterialSamplerKey(reg, vals),
      elapsedSeconds,
      customShaderKey: custom.customShaderKey,
      extraParams: custom.extraParams,
      customBindings: custom.customBindings,
      resolveCompactSubsurfaceProfileId: (sssKey) =>
        this.resolveSubsurfaceProfileSlot(draft, sssKey),
    });
    const baseWithStencil = this.applyMaterialStencilOverlay(draft, asset, dec.input);
    const assembledInput = this.assembleFinalMaterialInput(
      baseWithStencil,
      isMed,
      extOverride,
      custom,
    );
    const finalInput =
      isSingleLayerWaterMaterialAsset(asset) && draft.model === undefined
        ? this.applyStandaloneSingleLayerWaterPreviewFallback(reg, draft, vals, assembledInput)
        : assembledInput;
    if (finalInput.compactSubsurfaceProfileId === undefined) {
      delete draft.profile;
    }
    const previousPasses = this.extraPassKeys.get(key);
    if (
      !this.syncExtraForwardPasses(
        reg,
        key,
        draft,
        asset,
        vals,
        elapsedSeconds,
        proj,
        extOverride,
        custom,
        finalInput,
      )
    ) {
      this.pendingMaterialAdmissions.add(key);
      if (prevRev === undefined) this.revs.mat.set(key, -1);
      return false;
    }
    this.releasePreviousPasses(key, previousPasses);
    this.publishMaterialDependencies(key, draft, dec.scrollSpec);
    this.recordCookedProjection(reg, key, asset, proj, finalInput.customShaderKey !== undefined);
    this.materialBaseInputs.set(key, finalInput);
    this.slotValidationCache.invalidateMaterial(key);
    this.retireMeshFormatVariants(key);
    this.updateShadowCasterFlag(key, asset);
    this.updateMaterialClassificationFlags(key, dec, isMed, custom.companionFields);
    this.prewarmShadowCaster(reg, key, asset);
    if (finalInput.customShaderKey !== undefined && (finalInput.extraParams?.length ?? 0) > 0) {
      this.customParamMaterials.set(key, {
        shaderKey: finalInput.customShaderKey,
        usesTime: this.customSurface.usesTimeSlot(finalInput.customShaderKey),
        syncedRevision: facts.revision,
        syncedLiveParamGen: this.readMaterialLiveParamGen(reg, key),
        linearValues: vals,
      });
    } else {
      this.customParamMaterials.delete(key);
    }
    if (prevRev !== undefined) this.flags.replaced.add(key);
    this.flags.uploaded.add(key);
    this.revs.mat.set(key, facts.revision);
    return true;
  }
  markCustomMaterialParamsDirty(handle: T.AssetHandle | number): void {
    const key = Number(handle);
    this.customParamLiveGenerations.set(key, (this.customParamLiveGenerations.get(key) ?? 0) + 1);
  }
  private readMaterialLiveParamGen(
    reg: KernelAssetBridgeRegistryLike | undefined,
    key: number,
  ): number {
    return (
      (reg?.liveParamGeneration?.(key as unknown as T.AssetHandle) ?? 0) +
      (this.customParamLiveGenerations.get(key) ?? 0)
    );
  }
  private prewarmShadowCaster(
    reg: KernelAssetBridgeRegistryLike | undefined,
    key: number,
    asset: T.MaterialAsset,
  ): void {
    const art = resolveShadowCasterCookedArtifact(
      reg,
      key,
      asset,
      this.device,
      this.hooks.selection,
    );
    if (!art) return;
    const dedupe = `${art.key}:${art.vertexEntry}`;
    if (this.prewarmedShadows.has(dedupe)) return;
    const r = this.source.registerCustomShader(`ecs.shadow:${dedupe}`, art.source, {
      vertexEntryPoint: art.vertexEntry,
      colorFormats: [],
      layoutFamilyId: 0,
      vertexBufferLayouts: deriveShadowVertexBufferLayouts(art.source, art.vertexEntry),
      prewarmDepthOnly: true,
      label: `cooked.shadow-caster.${art.key}`,
    });
    if (r.ok) this.prewarmedShadows.add(dedupe);
  }
  private syncTextureRevisions(reg: KernelAssetBridgeRegistryLike): number[] | undefined {
    if (this.revs.tex.size === 0) return undefined;
    let replaced: number[] | undefined;
    let retired: number[] | undefined;
    this.revs.tex.forEach((prev, tk) => {
      const rr = reg.revision?.(tk as unknown as T.AssetHandle);
      if (!rr?.ok) {
        retired ??= [];
        retired.push(tk);
      } else if (rr.value !== prev) {
        const res = this.ensureTextureRevision(reg, tk as unknown as T.AssetHandle, true);
        if (res.recreated) {
          replaced ??= [];
          replaced.push(tk);
        }
      }
    });
    if (retired !== undefined) {
      for (let i = 0; i < retired.length; i++) {
        const tk = retired[i] as number;
        this.source.removeTexture?.(tk);
        this.revs.tex.delete(tk);
        this.trackedTextureMeta.delete(tk);
        this.pendingTextureChanges.delete(tk);
        this.placeholderEncodedTextures.delete(tk);
        this.decodedKtx2.delete(tk);
        this.unlinkTex(tk);
      }
    }
    return replaced;
  }
  private rebuildSamplingMaterials(
    reg: KernelAssetBridgeRegistryLike,
    replacedTexs: readonly number[] | undefined,
    readFacts: (h: T.AssetHandle) => CachedMaterialFacts | undefined,
    elapsedSeconds: number,
  ): void {
    if (!replacedTexs?.length) return;
    const samplers = new Set<number>();
    for (const tk of replacedTexs) for (const mk of this.texMats.get(tk) ?? []) samplers.add(mk);
    for (const mk of samplers) {
      if (!this.revs.mat.has(mk)) continue;
      this.pendingMaterialAdmissions.add(mk);
      const h = mk as unknown as T.AssetHandle;
      this.ensureCoreMaterial(reg, h, readFacts(h), elapsedSeconds);
    }
  }
  private refreshCustomVariants(
    mk: number,
    input: KernelStandardMaterialInput,
    paramsOnly: boolean,
  ): boolean {
    const variants = this.customMeshVariants.get(mk);
    if (!variants) return true;
    for (const fields of variants.values()) {
      if (
        paramsOnly &&
        input.extraParams &&
        this.source.updateMaterialExtraParams(fields.key, input.extraParams)
      )
        continue;
      if (!this.source.ensureMaterial({ ...input, ...fields }).ok) return false;
    }
    return true;
  }
  private applyCustomMaterialRepackedParams(mk: number, nextExtra: Float32Array): boolean {
    const base = this.materialBaseInputs.get(mk);
    if (!base) return false;
    const prevExtra = base.extraParams;
    if (
      prevExtra !== undefined &&
      !this.pendingParamVariants.has(mk) &&
      float32Equal(prevExtra, nextExtra)
    )
      return true;
    const next = { ...base, extraParams: nextExtra };
    const inPlace =
      prevExtra?.length === nextExtra.length &&
      this.source.updateMaterialExtraParams(mk, nextExtra);
    if (!inPlace && !this.source.ensureMaterial(next).ok) return false;
    // A partially accepted update also invalidates the equality shortcut
    // when a live parameter is restored to its old value before the retry.
    this.materialBaseInputs.set(mk, next);
    if (!this.refreshCustomVariants(mk, next, inPlace)) {
      this.pendingParamVariants.add(mk);
      return false;
    }
    this.pendingParamVariants.delete(mk);
    return true;
  }
  private syncCustomMaterialLiveParams(
    reg: KernelAssetBridgeRegistryLike,
    elapsedSeconds: number,
  ): void {
    if (this.customParamMaterials.size === 0) return;
    const untracked = hasUntrackedSnapshotOverride(reg as { readonly snapshot: unknown });
    for (const [mk, state] of this.customParamMaterials) {
      if (!this.materialBaseInputs.has(mk) || this.pendingMaterialAdmissions.has(mk)) continue;
      const curRev = this.revs.mat.get(mk) ?? state.syncedRevision;
      const curGen = this.readMaterialLiveParamGen(reg, mk);
      const dirty =
        curRev !== state.syncedRevision || curGen !== state.syncedLiveParamGen || untracked;
      if (!dirty && !state.usesTime) continue;
      let values = state.linearValues;
      if (dirty) {
        const asset = readAssetOnce<T.MaterialAsset>(
          undefined,
          this.hooks.copyAsset,
          reg,
          mk as unknown as T.AssetHandle,
        );
        if (!asset || asset.kind !== 'material') continue;
        values = linearizeMaterialValues(asset);
      }
      const next = this.customSurface.repackExtraParams(state.shaderKey, values, elapsedSeconds);
      if (!next || !this.applyCustomMaterialRepackedParams(mk, next)) continue;
      // Keep the previous generation on rejection, including variant writes.
      // The next sync will retry even if no component or asset is edited.
      state.syncedRevision = curRev;
      state.syncedLiveParamGen = curGen;
      state.linearValues = values;
      if (state.usesTime) this.timeAnimatedUpdated = true;
    }
  }
  private syncScrollingMaterialsCore(elapsedSeconds: number): void {
    if (this.scrollingMaterials.size === 0) return;
    for (const [key, spec] of this.scrollingMaterials) {
      const baseInput = this.materialBaseInputs.get(key);
      if (!baseInput) continue;
      const uvTransform = computeScrolledUvTransform(spec, elapsedSeconds);
      const updated: KernelStandardMaterialInput = { ...baseInput, uvTransform };
      if (this.source.ensureMaterial(updated).ok) {
        this.materialBaseInputs.set(key, updated);
        this.refreshCustomVariants(key, updated, false);
      }
    }
  }
  private tryEnsureUv1SubmeshVariant(
    reg: KernelAssetBridgeRegistryLike | undefined,
    meshKey: number,
  ): KernelResourceKey | undefined {
    const rev = this.revs.mesh.get(meshKey) ?? 0;
    const uv1Key = `uv1:${meshKey}:r${rev}`;
    if (this.uv1MeshVariants.has(uv1Key)) return uv1Key;
    if (!reg || !this.hooks.packMeshVerticesUv1) return undefined;
    const meshAsset = readAssetOnce<T.MeshAsset>(
      this.hooks.borrowAsset,
      this.hooks.copyAsset,
      reg,
      meshKey as unknown as T.AssetHandle,
    );
    if (meshAsset?.kind !== 'mesh' || meshAsset.attributes.uv1 === undefined) return undefined;
    const useSplit =
      (this.source as { readonly supportsSplitVertexStreams?: boolean })
        .supportsSplitVertexStreams !== false;
    const builtUv1 = buildAssetBridgeMeshInput(
      uv1Key,
      meshAsset,
      this.hooks.packMeshVerticesUv1(meshAsset),
      useSplit,
    );
    if (!this.ensureCompanionMesh(builtUv1.meshInput, meshAsset)) return undefined;
    this.uv1MeshVariants.add(uv1Key);
    return uv1Key;
  }
  resolveCoreSubmeshMeshKey(
    reg: KernelAssetBridgeRegistryLike | undefined,
    meshKey: number,
    effectiveMeshKey: KernelResourceKey,
    rawMatKey: number,
  ): KernelResourceKey {
    const resolved = this.tryResolveCoreSubmeshMeshKey(reg, meshKey, effectiveMeshKey, rawMatKey);
    if (resolved !== undefined) return resolved;
    // A busy device can refuse a companion even though the base mesh is
    // resident. Revisit its consumers without waiting for another asset edit.
    this.preparedMeshChanges ??= new Set();
    this.preparedMeshChanges.add(meshKey);
    return 0;
  }
  private resolveLegacyVcCompanion(
    reg: KernelAssetBridgeRegistryLike | undefined,
    meshKey: number,
    src: MeshLegacyVcMeta,
  ): KernelResourceKey | undefined {
    const vcKey = `legacyvc:${meshKey}:r${src.rev}`;
    if (this.registeredLegacyVcMeshes.has(vcKey)) return vcKey;
    if (!reg) return undefined;
    const read = readAssetReadOnly<T.MeshAsset>(
      this.hooks.borrowAsset,
      this.hooks.copyAsset,
      reg,
      meshKey as unknown as T.AssetHandle,
    );
    const asset = read?.value;
    if (!asset || asset.kind !== 'mesh') return undefined;
    const clExpanded =
      asset.clusterLod !== undefined
        ? this.hooks.expandClusterLodMesh?.(asset, src.rev)
        : undefined;
    const uploadAsset = clExpanded !== undefined ? clExpanded.expandedAsset : asset;
    const tables = src.tables ?? clExpanded?.tables;
    const direct = this.tryPackLegacyVcDirect(uploadAsset);
    if (direct !== undefined) {
      if (!this.uploadColorLayoutDirect(vcKey, uploadAsset, direct, tables)) return undefined;
      this.registeredLegacyVcMeshes.add(vcKey);
      return vcKey;
    }
    const input = buildAssetBridgeMeshInput(
      meshKey,
      uploadAsset,
      this.hooks.packMeshVertices(uploadAsset, false, false),
      false,
    ).meshInput;
    if (!this.uploadColorLayout(vcKey, uploadAsset, input, tables)) return undefined;
    this.registeredLegacyVcMeshes.add(vcKey);
    return vcKey;
  }
  protected tryResolveCoreSubmeshMeshKey(
    reg: KernelAssetBridgeRegistryLike | undefined,
    meshKey: number,
    effectiveMeshKey: KernelResourceKey,
    rawMatKey: number,
  ): KernelResourceKey | undefined {
    if (effectiveMeshKey !== meshKey || meshKey <= 0) return effectiveMeshKey;
    const published = this.streamed?.resolveActiveMeshKey(meshKey);
    if (published !== undefined) return published;
    if (rawMatKey > 0 && this.uv1Materials.has(rawMatKey) && this.meshHasUv1.has(meshKey)) {
      const uv1 = this.tryEnsureUv1SubmeshVariant(reg, meshKey);
      return uv1;
    }
    const splitSupported =
      (this.source as { readonly supportsSplitVertexStreams?: boolean })
        .supportsSplitVertexStreams === true;
    if (
      splitSupported &&
      this.meshMeta.vcols.get(meshKey) === true &&
      this.meshMeta.skinned.get(meshKey) !== true &&
      isLegacyFiveSlotMaterialInput(rawMatKey, this.materialBaseInputs.get(rawMatKey))
    ) {
      const src = this.meshLegacyVcMeta.get(meshKey);
      if (src !== undefined) {
        return this.resolveLegacyVcCompanion(reg, meshKey, src);
      }
    }
    return this.ensureBaseLayout(reg, meshKey) ? effectiveMeshKey : undefined;
  }
  private syncMeshRevisions(
    reg: KernelAssetBridgeRegistryLike,
    changed: Set<number> | undefined,
  ): Set<number> | undefined {
    if (this.revs.mesh.size === 0) return changed;
    let meshRetire: number[] | undefined;
    let meshDirty: number[] | undefined;
    this.revs.mesh.forEach((prev, mk) => {
      const rr = reg.revision?.(mk as unknown as T.AssetHandle);
      if (!rr?.ok) {
        meshRetire ??= [];
        meshRetire.push(mk);
      } else if (rr.value === prev) {
        this.pendingMeshChanges.delete(mk);
        this.meshSyncCounters.unchangedChecks += 1;
      } else {
        meshDirty ??= [];
        meshDirty.push(mk);
      }
    });
    if (meshRetire !== undefined) {
      for (let i = 0; i < meshRetire.length; i++) this.retireCoreMesh(meshRetire[i] as number);
    }
    if (meshDirty !== undefined) {
      for (let i = 0; i < meshDirty.length; i++) {
        const mk = meshDirty[i] as number;
        const synced = this.syncSingleMesh(
          reg,
          mk as unknown as T.AssetHandle,
          this.meshLegacyVcMeta.get(mk)?.companionOnly ? 'tracked' : undefined,
        );
        if (synced.ok && synced.needReupsert) {
          changed ??= new Set();
          changed.add(mk);
        }
      }
    }
    return changed;
  }
  private syncMaterialRevisions(
    reg: KernelAssetBridgeRegistryLike,
    readFacts: (h: T.AssetHandle) => CachedMaterialFacts | undefined,
    elapsedSeconds: number,
  ): void {
    if (this.revs.mat.size === 0) return;
    let matRetire: number[] | undefined;
    let matRetry: number[] | undefined;
    let matDirty: number[] | undefined;
    this.revs.mat.forEach((prev, mk) => {
      const rr = reg.revision?.(mk as unknown as T.AssetHandle);
      if (!rr?.ok) {
        matRetire ??= [];
        matRetire.push(mk, prev);
      } else if (rr.value === prev && !this.pendingMaterialAdmissions.has(mk)) {
        if (this.uncookedFailures.has(mk)) {
          matRetry ??= [];
          matRetry.push(mk, prev);
        }
      } else {
        matDirty ??= [];
        matDirty.push(mk);
      }
    });
    if (matRetire !== undefined) {
      for (let i = 0; i < matRetire.length; i += 2) {
        const mk = matRetire[i] as number;
        const prev = matRetire[i + 1] as number;
        this.clearMaterialState(mk, prev >= 0);
        this.flags.lightFn.delete(mk);
        this.uncookedFailures.delete(mk);
        this.revs.mat.delete(mk);
      }
    }
    if (matRetry !== undefined) {
      this.retryUncookedMaterials(reg, matRetry, readFacts, elapsedSeconds);
    }
    if (matDirty !== undefined) {
      // A new asset revision may replace the pass set, defines, resource
      // layout or raster state while retaining the same surface module.
      // Only an explicit live-parameter generation can skip admission.
      // ensureCoreMaterial records the revision and schedules affected rows
      // only after the device accepts the replacement. Keep the old revision
      // tracked so a rejected upload is retried on the next frame.
      for (let i = 0; i < matDirty.length; i++) {
        const h = matDirty[i] as unknown as T.AssetHandle;
        this.ensureCoreMaterial(reg, h, readFacts(h), elapsedSeconds);
      }
    }
  }
  private retryUncookedMaterials(
    reg: KernelAssetBridgeRegistryLike,
    matRetry: readonly number[],
    readFacts: (h: T.AssetHandle) => CachedMaterialFacts | undefined,
    elapsedSeconds: number,
  ): void {
    for (let i = 0; i < matRetry.length; i += 2) {
      const mk = matRetry[i] as number;
      const prev = matRetry[i + 1] as number;
      const h = mk as unknown as T.AssetHandle;
      const facts = readFacts(h);
      if (
        facts &&
        validateDeviceMaterialAdmission(
          reg,
          mk,
          prev,
          facts.asset,
          this.device,
          this.hooks.selection,
        ) === undefined
      ) {
        this.revs.mat.delete(mk);
        this.ensureCoreMaterial(reg, h, facts, elapsedSeconds);
        this.flags.replaced.add(mk);
      }
    }
  }
  syncCoreTrackedRevisions(
    reg: KernelAssetBridgeRegistryLike | undefined,
    readFacts: (h: T.AssetHandle) => CachedMaterialFacts | undefined,
    elapsedSeconds: number,
  ): ReadonlySet<number> | undefined {
    this.externalTextureSync.syncOrdinaryTextures();
    if (!reg) return undefined;
    this.gpuTextureSync?.syncRevisions(reg as unknown as GpuTextureBakeRegistryLike);
    this.drainMeshObserver(reg);
    let changed = this.preparedMeshChanges;
    this.preparedMeshChanges = undefined;
    changed = this.syncMeshRevisions(reg, changed);
    if (this.canvasTextures.size > 0) {
      for (const tr of this.canvasTextures.values()) this.refreshSingleCanvasCore(tr);
    }
    const replacedTexs = this.syncTextureRevisions(reg);
    this.syncMaterialRevisions(reg, readFacts, elapsedSeconds);
    this.syncCustomMaterialLiveParams(reg, elapsedSeconds);
    this.syncScrollingMaterialsCore(elapsedSeconds);
    const updatedVids = this.refreshVideoTexturesCore();
    const allReplacedTexs = updatedVids?.length
      ? replacedTexs
        ? [...replacedTexs, ...updatedVids]
        : updatedVids
      : replacedTexs;
    this.rebuildSamplingMaterials(reg, allReplacedTexs, readFacts, elapsedSeconds);
    return changed;
  }
  private isExtImgSrc(s: unknown): boolean {
    return (
      s != null &&
      ((typeof HTMLCanvasElement !== 'undefined' && s instanceof HTMLCanvasElement) ||
        (typeof OffscreenCanvas !== 'undefined' && s instanceof OffscreenCanvas) ||
        (typeof VideoFrame !== 'undefined' && s instanceof VideoFrame) ||
        (typeof ImageBitmap !== 'undefined' && s instanceof ImageBitmap))
    );
  }
  private replaceCanvasBinding(
    tracked: TrackedCanvasTextureCore,
    key: KernelResourceKey,
    external: boolean,
  ): void {
    const old = tracked.key;
    if (old !== key) {
      const users = tracked.materialKeys;
      tracked.retiredBindings.add(users);
      this.retireImage(users, () => {
        tracked.retiredBindings.delete(users);
        if (old !== '') this.source.removeTexture?.(old);
      });
      tracked.materialKeys = new Set();
    }
    tracked.key = key;
    tracked.external = external;
  }
  private releaseCanvas(tracked: TrackedCanvasTextureCore): void {
    tracked.cleanupAbort?.();
    this.canvasTextures.delete(tracked.sourceKey);
    // A resize may keep the last accepted binding alive. Disposal ends ownership
    // of every generation, including those still bound after a rejected resize.
    for (const users of [...tracked.retiredBindings, tracked.materialKeys]) {
      for (const key of users) {
        if (!this.revs.mat.has(key) || !this.materialImages.get(key)?.has(users)) continue;
        this.clearMaterialState(key, true);
        // No usable binding remains if the device rejects the fallback.
        this.revs.mat.set(key, -1);
        this.pendingMaterialAdmissions.add(key);
      }
    }
    this.replaceCanvasBinding(tracked, '', false);
  }
  private uploadCanvasSourceCore(
    tracked: TrackedCanvasTextureCore,
    extSrc: unknown,
    width: number,
    height: number,
    flipY: boolean,
    version: number,
    fallbackCanvas?: HTMLCanvasElement | OffscreenCanvas,
  ): void {
    const sameExtent = tracked.width === width && tracked.height === height;
    const prefix = `canvas:${tracked.sourceKey}`;
    const ensureExt = (
      this.source as unknown as {
        ensureExternalImageTexture?: (i: Record<string, unknown>) => {
          ok: boolean;
          value?: { recreated: boolean };
        };
      }
    ).ensureExternalImageTexture;
    if (this.isExtImgSrc(extSrc) && typeof ensureExt === 'function') {
      // The renderer replaces an existing key destructively on resize.
      const texKey =
        tracked.external && sameExtent ? tracked.key : `${prefix}:g${++this.canvasGeneration}`;
      const r = ensureExt.call(this.source, {
        key: texKey,
        source: extSrc,
        width,
        height,
        format: 'rgba8unorm-srgb',
        flipY,
        premultipliedAlpha: false,
        label: 'dynamic-texture',
      });
      if (r.ok) {
        if (tracked.key === texKey && r.value?.recreated) {
          for (const key of tracked.materialKeys) this.pendingMaterialAdmissions.add(key);
        }
        this.replaceCanvasBinding(tracked, texKey, true);
        [tracked.version, tracked.width, tracked.height] = [version, width, height];
        return;
      }
    }
    const ctx2d = fallbackCanvas?.getContext?.('2d') as
      | CanvasRenderingContext2D
      | OffscreenCanvasRenderingContext2D
      | null
      | undefined;
    const img = ctx2d?.getImageData?.(0, 0, width, height);
    if (!img) return;
    const nextKey = `${prefix}:g${++this.canvasGeneration}`;
    const srcBytes = new Uint8Array(img.data.buffer, img.data.byteOffset, img.data.byteLength);
    let data = srcBytes;
    if (flipY && height > 1) {
      data = new Uint8Array(srcBytes.length);
      const stride = width * 4;
      for (let y = 0; y < height; y++)
        data.set(srcBytes.subarray((height - 1 - y) * stride, (height - y) * stride), y * stride);
    }
    if (
      !this.source.ensureTexture({
        key: nextKey,
        width,
        height,
        data,
        format: 'rgba8unorm-srgb',
        srgb: true,
      }).ok
    )
      return;
    this.replaceCanvasBinding(tracked, nextKey, false);
    [tracked.version, tracked.width, tracked.height] = [version, width, height];
  }
  private ensureCanvasTextureCore(
    canvasSource: CanvasTextureSource,
    matKey: number | MaterialImageDependencies,
  ): KernelResourceKey | undefined {
    const sourceKey = renderTextureSourceKey(canvasSource);
    const pub = this.publishedCanvasFrames.get(sourceKey);
    if (pub?.disposed) return undefined;
    let tr = this.canvasTextures.get(sourceKey);
    if (!tr) {
      const st = pub ? undefined : readCanvasTextureState(canvasSource);
      if (!pub && (!st || st.lifetime.signal.aborted)) return undefined;
      const created: TrackedCanvasTextureCore = {
        key: '',
        source: canvasSource,
        sourceKey,
        version: -1,
        width: 0,
        height: 0,
        external: false,
        materialKeys: new Set(),
        retiredBindings: new Set(),
      };
      if (st) {
        const onAbort = () => this.releaseCanvas(created);
        st.lifetime.signal.addEventListener('abort', onAbort, { once: true });
        created.cleanupAbort = () => st.lifetime.signal.removeEventListener('abort', onAbort);
      }
      this.canvasTextures.set(sourceKey, created);
      tr = created;
    }
    this.refreshSingleCanvasCore(tr);
    trackImageConsumer(tr.materialKeys, matKey);
    return tr.key === '' ? undefined : tr.key;
  }
  private refreshSingleCanvasCore(tr: TrackedCanvasTextureCore): void {
    const pub = this.publishedCanvasFrames.get(tr.sourceKey);
    if (pub) {
      if (pub.disposed) {
        this.releaseCanvas(tr);
        return;
      }
      if (pub.version === tr.version || !pub.frame) return;
      const w = pub.frame.displayWidth || pub.frame.codedWidth;
      const h = pub.frame.displayHeight || pub.frame.codedHeight;
      if (w > 0 && h > 0)
        this.uploadCanvasSourceCore(tr, pub.frame, w, h, Boolean(pub.flipY), pub.version);
      return;
    }
    const st = readCanvasTextureState(tr.source);
    if (!st) {
      this.releaseCanvas(tr);
      return;
    }
    if (st.version === tr.version) return;
    const w = st.snapshot?.width ?? st.canvas.width;
    const h = st.snapshot?.height ?? st.canvas.height;
    if (w > 0 && h > 0)
      this.uploadCanvasSourceCore(
        tr,
        st.snapshot?.frame ?? st.canvas,
        w,
        h,
        st.flipY,
        st.version,
        st.canvas,
      );
  }
  syncPublishedCanvasFrames(frames: readonly PublishedCanvasFrameCore[] | undefined): void {
    for (const row of frames ?? []) {
      if (row.key && row.data && row.width && row.height) {
        this.source.ensureTexture({
          key: row.key,
          width: row.width,
          height: row.height,
          data: row.data,
          srgb: row.srgb !== false,
        });
        continue;
      }
      const id = row.id ?? row.key;
      if (!id) continue;
      const prev = this.publishedCanvasFrames.get(id);
      if (row.disposed) {
        if (prev?.frame && prev.frame !== row.frame) prev.frame.close();
        this.publishedCanvasFrames.set(id, {
          id,
          flipY: Boolean(row.flipY),
          version: row.version,
          disposed: true,
        });
        const tr = this.canvasTextures.get(id);
        if (tr) this.releaseCanvas(tr);
      } else if (row.frame) {
        if (prev?.frame && prev.frame !== row.frame) prev.frame.close();
        this.publishedCanvasFrames.set(id, row);
      } else if (prev) {
        this.publishedCanvasFrames.set(id, {
          ...prev,
          flipY: Boolean(row.flipY),
          version: row.version,
          disposed: false,
        });
      } else {
        this.publishedCanvasFrames.set(id, row);
      }
    }
  }
  setSurfaceModelBindings(
    model: string,
    bindings: readonly KernelStandardMaterialCustomBinding[] | undefined,
  ): void {
    if (bindings === undefined) this.surfaceModelBindings.delete(model);
    else this.surfaceModelBindings.set(model, bindings);
    const keys = this.surfaceModelMaterials.get(model);
    if (!keys || keys.size === 0) return;
    for (const key of keys) {
      const base = this.materialBaseInputs.get(key);
      const st = this.materialSurfaceStates.get(key);
      if (!base || !st) continue;
      const merged = this.mergeModelCustomBindings(st.own, bindings);
      const { customBindings: _old, ...rest } = base;
      const updated: KernelStandardMaterialInput =
        merged && merged.length > 0 ? { ...rest, customBindings: merged } : rest;
      if (this.source.ensureMaterial(updated).ok) {
        this.materialBaseInputs.set(key, updated);
        this.retireMeshFormatVariants(key);
      }
    }
  }
  setMediumCustomBindings(
    bindings: readonly KernelStandardMaterialCustomBinding[] | undefined,
  ): void {
    this.mediumCustomBindings = bindings;
    if (!bindings || this.mediumArts.size === 0) return;
    const medSlots = new Set(bindings.map((b) => b.binding));
    for (const key of this.mediumArts.keys()) {
      const base = this.materialBaseInputs.get(key);
      if (!base) continue;
      const nonMed = (base.customBindings ?? []).filter((b) => !medSlots.has(b.binding));
      const updated: KernelStandardMaterialInput = {
        ...base,
        customBindings: [...nonMed, ...bindings],
      };
      if (this.source.ensureMaterial(updated).ok) {
        this.materialBaseInputs.set(key, updated);
        this.refreshCustomVariants(key, updated, false);
      }
    }
  }
  private retireMeshFormatVariants(matKey: number): void {
    this.pendingParamVariants.delete(matKey);
    const custom = this.customMeshVariants.get(matKey);
    if (custom) {
      for (const fields of custom.values()) this.source.removeMaterial?.(fields.key);
      this.customMeshVariants.delete(matKey);
    }
    const list = this.meshFormatVariants.get(matKey);
    if (list !== undefined) {
      for (let i = 0; i < list.length; i++) {
        this.source.removeMaterial?.((list[i] as MeshFormatVariantEntry).key);
      }
      this.meshFormatVariants.delete(matKey);
    }
  }
  private resolveSubsurfaceProfileSlot(draft: MaterialAdmission, profileKey: number): number {
    const slot = this.subsurfaceProfileSlots.get(profileKey) ?? 1;
    draft.profile = { key: profileKey, slot };
    return slot;
  }
  syncCoreSubsurfaceProfileSlots(
    reg: KernelAssetBridgeRegistryLike | undefined,
    keys: readonly number[],
    readFacts: (h: T.AssetHandle) => CachedMaterialFacts | undefined,
    elapsedSeconds: number,
  ): boolean {
    let same = keys.length === this.subsurfaceProfileSlots.size;
    if (same) {
      for (let i = 0; i < keys.length; i++) {
        if (this.subsurfaceProfileSlots.get(keys[i] as number) !== i + 1) {
          same = false;
          break;
        }
      }
    }
    if (!same) {
      this.subsurfaceProfileSlots.clear();
      for (let i = 0; i < keys.length; i++) {
        this.subsurfaceProfileSlots.set(keys[i] as number, i + 1);
      }
    }
    if (this.materialSubsurfaceSlots.size === 0 || same) return false;
    let dirty: number[] | undefined;
    this.materialSubsurfaceSlots.forEach((tracked, mk) => {
      const nextSlot = this.subsurfaceProfileSlots.get(tracked.key) ?? 1;
      if (nextSlot !== tracked.slot && this.revs.mat.has(mk)) {
        dirty ??= [];
        dirty.push(mk);
      }
    });
    if (dirty === undefined) return false;
    let changed = false;
    for (let i = 0; i < dirty.length; i++) {
      const mk = dirty[i] as number;
      this.pendingMaterialAdmissions.add(mk);
      const h = mk as unknown as T.AssetHandle;
      if (this.ensureCoreMaterial(reg, h, readFacts(h), elapsedSeconds)) changed = true;
    }
    return changed;
  }
  isNonSurfaceMeshTopology(meshKey: number): boolean {
    const topo = this.trackedMeshStates.get(meshKey)?.signature.topology;
    return topo !== undefined && topo !== 'triangle-list' && topo !== 'triangle-strip';
  }
  private flipMirrorCull(
    cull: 'back' | 'front' | 'none' | undefined,
    doubleSided: boolean | undefined,
  ): 'back' | 'front' | 'none' {
    if (doubleSided === true || cull === 'none') return 'none';
    return cull === 'front' ? 'back' : 'front';
  }
  private retryMaterialVariant(key: number): 0 {
    // The mesh/material index wakes every affected row on the next sync.
    // Zero is the existing no-draw sentinel used by material admission.
    this.flags.replaced.add(key);
    return 0;
  }
  private ensureCustomVariant(
    baseInput: KernelStandardMaterialInput,
    baseMatKey: number,
    rev: number,
    mirrored: boolean,
    mask: number,
    wantVc: boolean,
    wantInterleavedVc: boolean,
  ): KernelResourceKey {
    // Live parameter revisions reuse these entries. Full material publication
    // retires every variant together with its base shader and texture bindings.
    const format = mask | Number(mirrored) | (wantVc ? 256 : 0) | (wantInterleavedVc ? 512 : 0);
    const variants = this.customMeshVariants.get(baseMatKey);
    const hit = variants?.get(format);
    if (hit) return hit.key;
    const vcChanged = wantVc !== Boolean(baseInput.vertexColors);
    const ivcChanged = wantInterleavedVc !== Boolean(baseInput.interleavedVertexColors);
    const vcSuffix = vcChanged ? `:vc${Number(wantVc)}` : '';
    const ivcSuffix = ivcChanged ? `:ivc${Number(wantInterleavedVc)}` : '';
    const vk = `meshfmt:${baseMatKey}:r${rev}${mask ? `:uv${mask}` : ''}${vcSuffix}${ivcSuffix}${mirrored ? ':mr1' : ''}`;
    const fields =
      mask && baseInput.customShaderKey !== undefined
        ? this.customSurface.resolveMeshUvs(this.source, baseInput.customShaderKey, mask)
        : undefined;
    if (mask && !fields) return this.retryMaterialVariant(baseMatKey);
    const overrides: Partial<KernelStandardMaterialInput> & { key: string } = {
      key: vk,
      ...fields,
      ...(vcChanged ? { vertexColors: wantVc } : {}),
      ...(ivcChanged ? { interleavedVertexColors: wantInterleavedVc } : {}),
      ...(mirrored ? { frontFace: baseInput.frontFace === 'cw' ? 'ccw' : 'cw' } : {}),
    };
    if (!this.source.ensureMaterial({ ...baseInput, ...overrides }).ok)
      return this.retryMaterialVariant(baseMatKey);
    if (variants) variants.set(format, overrides);
    else this.customMeshVariants.set(baseMatKey, new Map([[format, overrides]]));
    return vk;
  }
  private formatMeshVariantKey(
    baseMatKey: number,
    rev: number,
    spec: MeshVariantSpec,
    mirrored: boolean,
  ): string {
    const topoSuffix = spec.nonTriTopo ? `:${spec.nonTriTopo}` : '';
    const mirrorSuffix = mirrored ? ':mr1' : '';
    return `meshfmt:${baseMatKey}:r${rev}:tf${Number(spec.wantTf32)}:vc${Number(spec.wantVc)}:ivc${Number(spec.wantInterleavedVc)}:sk${Number(spec.isSkinned)}${topoSuffix}${mirrorSuffix}`;
  }
  private buildMeshVariantInput(
    baseInput: KernelStandardMaterialInput,
    vk: string,
    spec: MeshVariantSpec,
    mirrored: boolean,
  ): KernelStandardMaterialInput {
    const mirrorFields: Partial<KernelStandardMaterialInput> = mirrored
      ? {
          cullMode: this.flipMirrorCull(baseInput.cullMode, baseInput.doubleSided),
          mirroredFrontFace: true,
          ...(baseInput.shadowCullMode === undefined
            ? {}
            : { shadowCullMode: this.flipMirrorCull(baseInput.shadowCullMode, false) }),
        }
      : {};
    return {
      ...baseInput,
      key: vk,
      ...(spec.isSkinned ? { skinned: true } : {}),
      ...(spec.wantTf32 ? { tangentFrame32: true } : {}),
      ...(spec.wantVc ? { vertexColors: true } : {}),
      ...(spec.wantInterleavedVc ? { interleavedVertexColors: true } : {}),
      ...(spec.nonTriTopo ? { primitiveTopology: spec.nonTriTopo } : {}),
      ...mirrorFields,
    };
  }
  private ensureCustomMeshMaterial(
    baseInput: KernelStandardMaterialInput,
    baseMatKey: number,
    rev: number,
    meshKey: KernelResourceKey,
    isInterleavedDynamic: boolean,
    mirrored: boolean,
    forceVc: boolean,
  ): KernelResourceKey {
    const numKey = typeof meshKey === 'number' ? meshKey : 0;
    const shaderKey = baseInput.customShaderKey as KernelResourceKey;
    const mask =
      !isInterleavedDynamic && numKey > 0
        ? (this.meshUvMasks.get(numKey) ?? 0) & this.customSurface.meshUvMask(shaderKey)
        : 0;
    const wantVc = forceVc || (numKey > 0 && this.meshMeta.vcols.get(numKey) === true);
    const wantInterleavedVc = isInterleavedDynamic && wantVc;
    const vcChanged =
      Boolean(baseInput.vertexColors) !== wantVc ||
      Boolean(baseInput.interleavedVertexColors) !== wantInterleavedVc;
    return mask || mirrored || vcChanged
      ? this.ensureCustomVariant(
          baseInput,
          baseMatKey,
          rev,
          mirrored,
          mask,
          wantVc,
          wantInterleavedVc,
        )
      : baseMatKey;
  }
  private matchesStandardMeshVariant(
    baseInput: KernelStandardMaterialInput,
    isSkinned: boolean,
    wantTf32: boolean,
    wantVc: boolean,
    wantInterleavedVc: boolean,
    nonTriTopo: MeshRangeTopology | undefined,
  ): boolean {
    return (
      Boolean(baseInput.skinned) === isSkinned &&
      Boolean(baseInput.tangentFrame32) === wantTf32 &&
      Boolean(baseInput.vertexColors) === wantVc &&
      Boolean(baseInput.interleavedVertexColors) === wantInterleavedVc &&
      (nonTriTopo === undefined || baseInput.primitiveTopology === nonTriTopo)
    );
  }
  private meshFormatBits(
    isSkinned: boolean,
    wantTf32: boolean,
    wantVc: boolean,
    wantInterleavedVc: boolean,
    mirrored: boolean,
  ): number {
    return (
      (isSkinned ? 1 : 0) |
      (wantTf32 ? 2 : 0) |
      (wantVc ? 4 : 0) |
      (wantInterleavedVc ? 8 : 0) |
      (mirrored ? 16 : 0)
    );
  }
  private findMeshFormatVariant(
    list: readonly MeshFormatVariantEntry[] | undefined,
    rev: number,
    bits: number,
    nonTriTopo: MeshRangeTopology | undefined,
  ): KernelResourceKey | undefined {
    if (list === undefined) return undefined;
    for (let i = 0; i < list.length; i++) {
      const entry = list[i] as MeshFormatVariantEntry;
      if (entry.rev === rev && entry.bits === bits && entry.topo === nonTriTopo) {
        return entry.key;
      }
    }
    return undefined;
  }
  private ensureStandardMeshMaterial(
    baseInput: KernelStandardMaterialInput,
    baseMatKey: number,
    rev: number,
    meshKey: KernelResourceKey,
    isInterleavedDynamic: boolean,
    mirrored: boolean,
    forceVc: boolean,
  ): KernelResourceKey {
    const numKey = typeof meshKey === 'number' ? meshKey : 0;
    const tracked = numKey > 0 ? this.trackedMeshStates.get(numKey) : undefined;
    const sig = tracked?.signature;
    const isSkinned = !isInterleavedDynamic && this.meshMeta.skinned.get(numKey) === true;
    const wantTf32 =
      !isInterleavedDynamic &&
      baseInput.unlit !== true &&
      Boolean(sig?.preferTangentFrame32 && sig.useSplitStreams);
    const wantVc = forceVc || (numKey > 0 && this.meshMeta.vcols.get(numKey) === true);
    const wantInterleavedVc = isInterleavedDynamic && wantVc;
    const nonTriTopo =
      sig?.topology !== undefined && sig.topology !== 'triangle-list' ? sig.topology : undefined;
    if (
      !mirrored &&
      this.matchesStandardMeshVariant(
        baseInput,
        isSkinned,
        wantTf32,
        wantVc,
        wantInterleavedVc,
        nonTriTopo,
      )
    ) {
      return baseMatKey;
    }
    const bits = this.meshFormatBits(isSkinned, wantTf32, wantVc, wantInterleavedVc, mirrored);
    const list = this.meshFormatVariants.get(baseMatKey);
    const hit = this.findMeshFormatVariant(list, rev, bits, nonTriTopo);
    if (hit !== undefined) return hit;
    const spec = { isSkinned, wantTf32, wantVc, wantInterleavedVc, nonTriTopo, same: false };
    const vk = this.formatMeshVariantKey(baseMatKey, rev, spec, mirrored);
    const res = this.source.ensureMaterial(
      this.buildMeshVariantInput(baseInput, vk, spec, mirrored),
    );
    if (!res.ok) return this.retryMaterialVariant(baseMatKey);
    const entry: MeshFormatVariantEntry = { rev, bits, topo: nonTriTopo, key: vk };
    if (list !== undefined) list.push(entry);
    else this.meshFormatVariants.set(baseMatKey, [entry]);
    return vk;
  }
  ensureMeshCompatibleMaterial(
    baseMatKey: number,
    meshKey: KernelResourceKey,
    isInterleavedDynamic = false,
    mirrored = false,
    forceVc = false,
  ): KernelResourceKey {
    const baseInput = this.materialBaseInputs.get(baseMatKey);
    if (!baseInput) return baseMatKey;
    const rev = this.revs.mat.get(baseMatKey) ?? 0;
    if (baseInput.customShaderKey !== undefined) {
      return this.ensureCustomMeshMaterial(
        baseInput,
        baseMatKey,
        rev,
        meshKey,
        isInterleavedDynamic,
        mirrored,
        forceVc,
      );
    }
    return this.ensureStandardMeshMaterial(
      baseInput,
      baseMatKey,
      rev,
      meshKey,
      isInterleavedDynamic,
      mirrored,
      forceVc,
    );
  }
  clear(): void {
    this.assetObserver?.dispose();
    this.assetObserver = undefined;
    this.observedRegistry = undefined;
    this.pendingMeshChanges.clear();
    this.pendingTextureChanges.clear();
    this.trackedMeshStates.clear();
    this.trackedTextureMeta.clear();
    this.resetMeshSyncStats();
    this.customSurface.clear();
    this.gpuTextureSync?.dispose();
    this.externalTextureSync.clear();
    this.revs.mesh.clear();
    this.preparedMeshChanges = undefined;
    this.revs.mat.clear();
    this.stencilMaterialRefs.clear();
    this.revs.tex.clear();
    this.texMats.clear();
    this.matTexs.clear();
    this.meshMeta.aabbs.clear();
    this.meshMeta.subs.clear();
    this.meshMeta.defs.clear();
    this.meshMeta.lods.clear();
    this.meshMeta.hyst.clear();
    this.meshMeta.vcols.clear();
    this.meshMeta.skinned.clear();
    this.meshMeta.clusterLod.clear();
    this.flags.trans.clear();
    this.flags.transGlass.clear();
    this.flags.transBack.clear();
    this.flags.roughTrans.clear();
    this.flags.unlit.clear();
    this.flags.lit.clear();
    this.flags.lightFn.clear();
    this.flags.uploaded.clear();
    this.flags.replaced.clear();
    this.flags.noShadowCaster.clear();
    this.uncookedFailures.clear();
    this.materialBaseInputs.clear();
    this.extraPassKeys.clear();
    this.meshFormatVariants.clear();
    this.pendingParamVariants.clear();
    this.customMeshVariants.clear();
    this.subsurfaceProfileSlots.clear();
    this.materialSubsurfaceSlots.clear();
    this.mediumCustomBindings = undefined;
    this.surfaceModelMaterials.clear();
    this.surfaceModelBindings.clear();
    this.materialSurfaceStates.clear();
    this.resetEncodedTextures();
    this.videoTextures.clear();
    this.unresolvedVideoErrorCount = 0;
    for (const tr of this.canvasTextures.values()) this.releaseCanvas(tr);
    this.canvasTextures.clear();
    for (const pub of this.publishedCanvasFrames.values()) pub.frame?.close();
    this.publishedCanvasFrames.clear();
    this.activeWorld = undefined;
    this.cookedProjections.clear();
    this.mediumArts.clear();
    this.mediumArt = undefined;
    this.prewarmedShadows.clear();
    this.pendingMaterialAdmissions.clear();
    for (const release of this.retiredImages.values()) release();
    this.retiredImages.clear();
    this.materialImages.clear();
    this.materialVariantsSync.clear();
    this.slotValidationCache.clear();
    this.customParamMaterials.clear();
    this.customParamLiveGenerations.clear();
    this.scrollingMaterials.clear();
    this.textureEmbeddedSamplers.clear();
    this.samplerDescs.clear();
    this.uv1Materials.clear();
    this.meshUvMasks.clear();
    this.meshHasUv1.clear();
    this.uv1MeshVariants.clear();
    this.meshLegacyVcMeta.clear();
    this.registeredLegacyVcMeshes.clear();
  }
}
export { bindRendererTextureHosts } from './texture-ranges.js';
