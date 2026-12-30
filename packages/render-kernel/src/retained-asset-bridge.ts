import { tryPatchDenseStaticVertexRanges } from './dense-geometry-packing.js';

// Self-describing retained GPU asset cache & descriptor bridge (zero Three.js dependency).
// Manages per-epoch deduplicated texture, cubemap, geometry, sprite-quad, billboard-points,
// sampler, custom WGSL surface shader, and PBR material variants on a KernelSceneSource.

import type {
  ExtendedTextureSlotName,
  KernelExtendedTextureSlotInput,
  KernelPrimitiveTopology,
  KernelResourceKey,
  KernelSceneSource,
  KernelStandardMaterialCustomBinding,
  KernelStandardMeshInput,
  KernelStandardTextureInput,
} from '@forgeax/engine-shader/kernel-frame';
import {
  bakeEquirectCubemapPayload,
  buildCompleteStandardMaterialInput,
  buildGenericGeometryVersionSignature,
  type ClassifiedMaterialSurface,
  captureGeometryVersionSnapshot,
  captureMaterialTslRootSnapshot,
  captureStandardTextureSlotSnapshot,
  classifyMaterialSurface,
  computeCustomAttrsVersions,
  computeFastStandardTextureSlotMask,
  computeStandardMaterialSignature,
  computeStandardTextureSlotMask,
  computeTextureMipCount2D,
  createIndexedSubmesh,
  doesGeometryVersionSnapshotMatch,
  doesMaterialPropertySnapshotMatchFast,
  doesMaterialTslRootSnapshotMatch,
  doesStandardTextureSlotMatch,
  doVertexOnlyGeometryAttrsMatch,
  ensureShadowCullCustomShader,
  extractAlignedIndexUpdateSlices,
  extractCompressedTextureInput,
  extractStandardTextureInput,
  extractSubmeshGroups,
  finiteNumberOrUndefined,
  type GenericGeometryLike,
  type GenericMaterialBlendLike,
  type GenericTexturePayloadLike,
  type GenericVertexAttributeLike,
  type GeometryVersionSnapshot,
  hasMipmapMinFilter,
  type IndexedSubmeshGroup,
  isPersistedBundleTransparent,
  isZeroStandardTextureRecord,
  type LocalClippingSpec,
  type LooseProps,
  MATERIAL_EXTENDED_TEXTURE_SLOTS,
  MATERIAL_PROP_SNAPSHOT_LENGTH,
  type PackedGeometryStreams,
  type PackGeometryStreamsOptions,
  type PointsBillboardOptions,
  packCustomAttrsToFloat32,
  packGeometryStreams,
  packPointsBillboardQuads,
  packUvTransformMatrix,
  prewarmPersistedSurfaceBundle,
  type ResolvedMaterialBlend,
  type ResolvedMaterialStencil,
  readAttributeVersion,
  readImageSourceDimensions,
  recordExtendedMaterialTextureSlot,
  registerCompiledSurfaceShaders,
  resolveDepthCompareFunction,
  resolveEffectiveEnvMapIntensity,
  resolveMaterialBlendState,
  resolveMaterialShaderKeys,
  resolveMaterialStencilState,
  resolveShadowCullMode,
  resolveTextureSamplerSpec,
  SPRITE_QUAD_VERTICES,
  STANDARD_MATERIAL_TEXTURE_NAMES,
  type StandardTextureSlotSnapshot,
  stripUndefinedProps,
  type WgslCustomAttrBinding,
  writeMaterialPropertySnapshot,
} from './asset-primitives.js';
import {
  TEXTURE_FORMAT_RGBA8_UNORM,
  TEXTURE_FORMAT_RGBA8_UNORM_SRGB,
  TEXTURE_FORMAT_RGBA16_FLOAT,
} from './dynamic-texture.js';
import type { BufferId, MaterialId, MeshId, TextureId } from './handles.js';
import {
  type CompiledKernelSurfacePlan,
  type CompiledUniformTrackSpec,
  type CompiledWgslSurfaceResult,
  type PersistedWgslSurfaceBundle,
  readMaterialPropertyPath,
  type WgslTextureSlot,
} from './wgsl-surface-primitives.js';

export interface DisposableAssetLike {
  addEventListener?(type: 'dispose', callback: () => void): void;
}

export type VersionedTextureLike = {
  readonly uuid: string;
  version: number;
} & DisposableAssetLike &
  Partial<
    Record<'wrapS' | 'wrapT' | 'minFilter' | 'magFilter' | 'anisotropy', number | undefined>
  > & {
    flipY?: boolean | undefined;
    image?: { width?: number | undefined; height?: number | undefined } | undefined;
  };

export type VersionedGeometryLike = {
  readonly uuid: string;
  readonly attributes: Record<string, { version?: number; count?: number; itemSize?: number }>;
  readonly index?: { version?: number; count?: number } | null | undefined;
} & DisposableAssetLike;

export type VersionedMaterialLike = {
  readonly uuid: string;
  version: number;
  readonly type?: string | undefined;
} & DisposableAssetLike &
  Partial<
    Record<
      'map' | 'normalMap' | 'roughnessMap' | 'metalnessMap' | 'emissiveMap' | 'aoMap',
      VersionedTextureLike | null | undefined
    >
  >;

export interface VersionedAssetBackend {
  uploadTexture(
    texture: VersionedTextureLike,
    existingId?: number,
  ): { textureId: number; reallocated: boolean };
  uploadGeometry(geometry: VersionedGeometryLike, existingId?: number): number;
  uploadMaterial(material: VersionedMaterialLike, existingId?: number): number;
  destroyTexture?(id: number): void;
  destroyGeometry?(id: number): void;
  destroyMaterial?(id: number): void;
}

export type KernelAssetBridgeTarget = Pick<
  KernelSceneSource,
  | 'ensureMesh'
  | 'ensureTexture'
  | 'ensureSampler'
  | 'ensureMaterial'
  | 'registerCustomShader'
  | 'removeMesh'
  | 'removeMaterial'
  | 'removeTexture'
> &
  Partial<
    Pick<
      KernelSceneSource,
      | 'assetApi'
      | 'removeCustomShader'
      | 'supportsScene4Bgl'
      | 'supportsSplitVertexStreams'
      | 'updateMeshVertices'
      | 'updateMeshIndices'
      | 'updateMeshSubmeshes'
      | 'getMaterialRecord'
      | 'ensureExternalImageTexture'
      | 'updateMaterialExtraParams'
    > & { updateTexture: KernelSceneSource['ensureTexture'] }
  >;

export interface SurfaceCompilerLike<TTex> {
  compileMaterial(
    material: Record<string, unknown>,
    geometry?: Record<string, unknown>,
  ): CompiledWgslSurfaceResult<TTex>;
  getHydratedPersistedBundles?(): readonly PersistedWgslSurfaceBundle[];
  onTemplatesHydrated?(listener: () => void): () => void;
}

export interface RetainedTextureInputLike extends DisposableAssetLike {
  readonly id: number;
  readonly uuid: string;
  readonly name?: string;
  version: number;
  flipY: boolean;
  generateMipmaps: boolean;
  colorSpace?: string;
  channel: number;
  minFilter: number;
  magFilter: number;
  wrapS: number;
  wrapT: number;
  anisotropy: number;
  image?: unknown;
  mipmaps?: readonly unknown[];
  isRenderTargetTexture?: boolean;
  isCubeTexture?: boolean;
  isFramebufferTexture?: boolean;
  isVideoTexture?: boolean;
  matrixAutoUpdate?: boolean;
  readonly matrix: { readonly elements: ArrayLike<number> };
  updateMatrix?(): void;
  onUpdate?: ((tex: never) => void) | null;
}

export interface RetainedGeometryInputLike extends DisposableAssetLike {
  readonly uuid: string;
  readonly name?: string;
  readonly attributes: Record<string, unknown>;
  readonly groups: readonly unknown[];
  readonly drawRange: { readonly start: number; readonly count: number };
  getAttribute(name: string): unknown;
  getIndex(): unknown;
}

export type RetainedMaterialInputLike = GenericMaterialBlendLike &
  DisposableAssetLike & {
    readonly uuid: string;
    readonly name?: string;
    readonly shadowSide: number | null;
    readonly depthFunc: number;
    readonly alphaToCoverage?: boolean;
    readonly visible?: boolean;
  };

export type { LocalClippingSpec };

export interface EnsureRetainedMaterialOptions<TGeom> {
  readonly skinned?: boolean | undefined;
  readonly topology?: KernelPrimitiveTopology | undefined;
  readonly mirrored?: boolean | undefined;
  readonly cullOverride?: 'back' | 'front' | undefined;
  readonly preserveOpaqueAlpha?: boolean | undefined;
  readonly geometry?: TGeom | undefined;
  readonly sceneEnvironmentIntensity?: number | undefined;
  readonly opaqueDepthTextureId?: TextureId | undefined;
  readonly localClipping?: LocalClippingSpec | undefined;
}

export interface RetainedRuntimeTextureEntry {
  key: string;
  textureId: TextureId;
  version: number;
  gpuGeneration: number;
  samplerKey: string;
  flipY: boolean;
  width: number;
  height: number;
  mipSig?: string;
  wrapS?: number;
  wrapT?: number;
  magFilter?: number;
  minFilter?: number;
  anisotropy?: number;
  generateMipmaps?: boolean;
  mipmapCount?: number;
  owned?: boolean;
  allowFlipRt?: boolean;
  disposed?: boolean | undefined;
  lastCheckedFrame: number;
}

export interface RetainedRuntimeGeometryEntry {
  key: string;
  meshId: MeshId;
  submeshes: readonly IndexedSubmeshGroup[];
  boundsMin: [number, number, number];
  boundsMax: [number, number, number];
  vertexCount: number;
  triangleCount: number;
  hasSplitStreams: boolean;
  indexCount?: number | undefined;
  isUint32Index?: boolean | undefined;
  versions: string;
  verSnap?: GeometryVersionSnapshot | undefined;
  lastCheckedFrame?: number | undefined;
  refCount?: number | undefined;
  stagingVertices?: Float32Array | undefined;
  sharedAttrs?: readonly unknown[] | undefined;
  disposed?: boolean | undefined;
}

export interface RetainedRuntimeMaterialEntry<TTex> {
  key: string;
  materialId: MaterialId;
  version: number;
  sig: string;
  transparent: boolean;
  masked: boolean;
  fog: boolean;
  queue: number;
  uvChannel: number;
  blendState?: GPUBlendState | undefined;
  hasTransmission: boolean;
  hasRoughTransmission: boolean;
  stencilWrite: boolean;
  stencilRef: number;
  tslPlan?: CompiledKernelSurfacePlan<TTex> | undefined;
  extraScratch?: Float32Array | undefined;
  texGens: readonly { tex: TTex; gen: number; rt?: RetainedRuntimeTextureEntry | undefined }[];
  tslTexGens?:
    | readonly { tex: TTex; gen: number; rt?: RetainedRuntimeTextureEntry | undefined }[]
    | undefined;
  boundProps: readonly string[];
  customBufIds?: readonly (BufferId | undefined)[] | undefined;
  propSnap?: Float64Array | undefined;
  stdSlotMask?: number | undefined;
  stdTexSnap?: readonly StandardTextureSlotSnapshot<TTex>[] | undefined;
  tslSamplerKeys?: readonly (string | undefined)[] | undefined;
  tslRootSnap?: readonly unknown[] | undefined;
  lastOpaqueDepthId?: TextureId | undefined;
  matCommitGen?: number | undefined;
  matState?: RetainedMatSyncState | undefined;
  lastCheckedFrame?: number | undefined;
  lastEnvIntensity?: number | undefined;
  boundGeom?: RetainedGeometryInputLike | undefined;
  staticTier?: 1 | 2 | 3 | undefined;
  staticTexVers?: { tex: TTex; ver: number; gen: number }[] | undefined;
  staticTslSlotTexs?: readonly (TTex | null | undefined)[] | undefined;
  staticAttrRefs?:
    | readonly {
        readonly geom: RetainedGeometryInputLike | undefined;
        readonly name: string;
        readonly attr: GenericVertexAttributeLike | null | undefined;
        readonly ver: number;
      }[]
    | undefined;
  customAttrFastRefs?:
    | readonly {
        readonly geom: RetainedGeometryInputLike | undefined;
        readonly name: string;
        readonly attr: GenericVertexAttributeLike | null | undefined;
        readonly ver: number;
      }[]
    | undefined;
  hasCustomAttrs?: boolean | undefined;
  needsPerMeshCheck?: boolean | undefined;
  appliedPackGen?: number | undefined;
  hasLocalClip?: boolean | undefined;
  preserveOpaqueAlpha?: boolean | undefined;
  disposed?: boolean | undefined;
}

export interface TrackedUniformValueSnapshot {
  polledEpoch: number;
  changedEpoch: number;
  kind: number;
  s0: number;
  s1: number;
  s2: number;
  s3: number;
  arr?: Float64Array | undefined;
}

export interface TrackedTexAuxSnapshot {
  tex: unknown;
  flipY: boolean;
  auto: boolean;
  ox: number;
  oy: number;
  rx: number;
  ry: number;
  cx: number;
  cy: number;
  rot: number;
  elems?: Float64Array | undefined;
}

export interface RetainedMatSyncState {
  commitGen: number;
  validCommitGen: number;
  validatedEpoch: number;
  ver: number;
  envInt: number;
  depthId: TextureId | undefined;
  shaderKey: string | undefined;
  packedEpoch: number;
  packedGen: number;
  packedShaderKey: string | undefined;
  packedExtra: Float32Array;
  staticCheckedEpoch: number;
  staticCheckedOk: boolean;
  staticCheckedVer: number;
  staticCheckedEnvInt: number;
  uniformNodeSnaps?: TrackedUniformValueSnapshot[] | undefined;
  texAuxSnaps?: TrackedTexAuxSnapshot[] | undefined;
  matRefSnaps?: TrackedUniformValueSnapshot[] | undefined;
}

export interface RetainedStaticUniformMaterialGroup<TMat, TTex> {
  readonly mat: TMat;
  readonly entries: readonly RetainedRuntimeMaterialEntry<TTex>[];
  readonly attrRefs: readonly {
    readonly geom: RetainedGeometryInputLike | undefined;
    readonly name: string;
    readonly attr: GenericVertexAttributeLike | null | undefined;
    readonly ver: number;
  }[];
  appliedPackGen: number;
  matCommitGen: number;
  matState?: RetainedMatSyncState | undefined;
  needsPerFrameTexSlotPoll?: boolean | undefined;
  requiresRepack?: boolean | undefined;
}

export interface KernelRetainedAssetBridgeHooks<TTex, TMat> {
  readonly surfaceCompiler?: SurfaceCompilerLike<TTex> | undefined;
  readonly maxTextureDimension2D?: number | undefined;
  readonly supportsNativeEnvPrefilter?: boolean | undefined;
  readonly opaqueDepthProvider?: (() => TextureId | undefined) | undefined;
  readonly resolvePreserveOpaqueAlpha?: (() => boolean) | undefined;
  readonly flipYRenderTargetBaseColor?: boolean | undefined;
  readonly resolveEnvironmentSource?: ((texture: TTex) => TTex | undefined) | undefined;
  readonly isStaticMaterial?: ((material: TMat) => boolean) | undefined;
  readonly getStaticMaterialMeta?:
    | ((material: TMat) => { isStatic: boolean; dirty: boolean; version: number } | undefined)
    | undefined;
  readonly auditStaticMaterial?: ((material: TMat) => void) | undefined;
  readonly clearStaticMaterialDirty?: ((material: TMat) => void) | undefined;
  readonly isStrictMaterialAudit?: (() => boolean) | undefined;
  readonly reportMaterialAuditViolation?: ((key: string, detail: string) => void) | undefined;
  readonly onUnsupportedTexture?: ((reason: string) => never) | undefined;
}

const SPRITE_QUAD_INDICES = new Uint16Array([0, 1, 2, 0, 2, 3]);

const isCubeTex = (tex: unknown): boolean =>
  Boolean(tex && typeof tex === 'object' && (tex as { isCubeTexture?: boolean }).isCubeTexture);

function pollArrayLikeSnapshot(
  snap: TrackedUniformValueSnapshot,
  elems: ArrayLike<number>,
): boolean {
  const len = elems.length;
  if (len > 16) {
    snap.kind = -1;
    return true;
  }
  let buf = snap.arr;
  let changed = snap.kind !== 10 + len || buf === undefined;
  if (!buf) {
    buf = new Float64Array(16);
    snap.arr = buf;
  }
  for (let i = 0; i < len; i++) {
    const v = Number(elems[i] ?? 0);
    if (!Object.is(buf[i], v)) {
      buf[i] = v;
      changed = true;
    }
  }
  snap.kind = 10 + len;
  return changed;
}

function pollColorOrVectorSnapshot(
  snap: TrackedUniformValueSnapshot,
  obj: Record<string, unknown>,
): boolean | undefined {
  if (typeof obj.r === 'number' && typeof obj.g === 'number' && typeof obj.b === 'number') {
    const changed =
      snap.kind !== 3 ||
      !Object.is(snap.s0, obj.r) ||
      !Object.is(snap.s1, obj.g) ||
      !Object.is(snap.s2, obj.b);
    if (changed) {
      snap.kind = 3;
      snap.s0 = obj.r;
      snap.s1 = obj.g;
      snap.s2 = obj.b;
    }
    return changed;
  }
  if (typeof obj.x === 'number' && typeof obj.y === 'number') {
    const hasZ = typeof obj.z === 'number';
    const hasW = hasZ && typeof obj.w === 'number';
    const kind = hasW ? 6 : hasZ ? 5 : 4;
    const z = hasZ ? (obj.z as number) : 0;
    const w = hasW ? (obj.w as number) : 0;
    const changed =
      snap.kind !== kind ||
      !Object.is(snap.s0, obj.x) ||
      !Object.is(snap.s1, obj.y) ||
      !Object.is(snap.s2, z) ||
      !Object.is(snap.s3, w);
    if (changed) {
      snap.kind = kind;
      snap.s0 = obj.x;
      snap.s1 = obj.y;
      snap.s2 = z;
      snap.s3 = w;
    }
    return changed;
  }
  return undefined;
}

function pollObjectValueSnapshot(
  snap: TrackedUniformValueSnapshot,
  obj: Record<string, unknown>,
): boolean {
  if (typeof obj.r === 'number' && typeof obj.g === 'number' && typeof obj.b === 'number') {
    if (
      snap.kind === 3 &&
      Object.is(snap.s0, obj.r) &&
      Object.is(snap.s1, obj.g) &&
      Object.is(snap.s2, obj.b)
    ) {
      return false;
    }
    snap.kind = 3;
    snap.s0 = obj.r;
    snap.s1 = obj.g;
    snap.s2 = obj.b;
    return true;
  }
  const cv = pollColorOrVectorSnapshot(snap, obj);
  if (cv !== undefined) return cv;
  if (obj.elements && typeof (obj.elements as ArrayLike<number>).length === 'number') {
    return pollArrayLikeSnapshot(snap, obj.elements as ArrayLike<number>);
  }
  if (ArrayBuffer.isView(obj) || Array.isArray(obj)) {
    return pollArrayLikeSnapshot(snap, obj as unknown as ArrayLike<number>);
  }
  snap.kind = -1;
  return true;
}

function pollUniformValueSnapshotChanged(snap: TrackedUniformValueSnapshot, val: unknown): boolean {
  if (typeof val === 'number') {
    if (snap.kind === 1 && Object.is(snap.s0, val)) return false;
    snap.kind = 1;
    snap.s0 = val;
    return true;
  }
  if (typeof val === 'boolean') {
    const b = val ? 1 : 0;
    if (snap.kind === 2 && snap.s0 === b) return false;
    snap.kind = 2;
    snap.s0 = b;
    return true;
  }
  if (val == null) {
    if (snap.kind === 0) return false;
    snap.kind = 0;
    return true;
  }
  if (typeof val === 'object') {
    return pollObjectValueSnapshot(snap, val as Record<string, unknown>);
  }
  snap.kind = -1;
  return true;
}

function createEmptyUniformValueSnapshot(): TrackedUniformValueSnapshot {
  return { polledEpoch: -1, changedEpoch: -1, kind: -2, s0: 0, s1: 0, s2: 0, s3: 0 };
}

function pollTexAuxAutoFields(snap: TrackedTexAuxSnapshot, rec: Record<string, unknown>): boolean {
  const off = rec.offset as { x: number; y: number } | undefined;
  const rep = rec.repeat as { x: number; y: number } | undefined;
  const cen = rec.center as { x: number; y: number } | undefined;
  const ox = off?.x ?? 0;
  const oy = off?.y ?? 0;
  const rx = rep?.x ?? 1;
  const ry = rep?.y ?? 1;
  const cx = cen?.x ?? 0;
  const cy = cen?.y ?? 0;
  const rot = typeof rec.rotation === 'number' ? rec.rotation : 0;
  const changed =
    !Object.is(snap.ox, ox) ||
    !Object.is(snap.oy, oy) ||
    !Object.is(snap.rx, rx) ||
    !Object.is(snap.ry, ry) ||
    !Object.is(snap.cx, cx) ||
    !Object.is(snap.cy, cy) ||
    !Object.is(snap.rot, rot);
  if (changed) {
    snap.ox = ox;
    snap.oy = oy;
    snap.rx = rx;
    snap.ry = ry;
    snap.cx = cx;
    snap.cy = cy;
    snap.rot = rot;
  }
  return changed;
}

function pollTexAuxManualElements(
  snap: TrackedTexAuxSnapshot,
  rec: Record<string, unknown>,
): boolean {
  const elems = (rec.matrix as { elements?: ArrayLike<number> } | undefined)?.elements;
  if (!elems) return false;
  let buf = snap.elems;
  let changed = buf === undefined;
  if (!buf) {
    buf = new Float64Array(9);
    snap.elems = buf;
  }
  for (let i = 0; i < 9; i++) {
    const v = Number(elems[i] ?? 0);
    if (!Object.is(buf[i], v)) {
      buf[i] = v;
      changed = true;
    }
  }
  return changed;
}

function pollTexAuxSnapshotChanged(snap: TrackedTexAuxSnapshot, rawTex: unknown): boolean {
  if (!rawTex || typeof rawTex !== 'object') {
    if (snap.tex === undefined) return false;
    snap.tex = undefined;
    return true;
  }
  const rec = rawTex as Record<string, unknown>;
  const flipY = rec.flipY === true;
  const auto = rec.matrixAutoUpdate === true;
  let changed = snap.tex !== rawTex || snap.flipY !== flipY || snap.auto !== auto;
  snap.tex = rawTex;
  snap.flipY = flipY;
  snap.auto = auto;
  if (auto) {
    if (pollTexAuxAutoFields(snap, rec)) changed = true;
  } else if (pollTexAuxManualElements(snap, rec)) {
    changed = true;
  }
  return changed;
}

function createEmptyTexAuxSnapshot(): TrackedTexAuxSnapshot {
  return {
    tex: null,
    flipY: false,
    auto: true,
    ox: 0,
    oy: 0,
    rx: 1,
    ry: 1,
    cx: 0,
    cy: 0,
    rot: 0,
  };
}

export class KernelRetainedAssetBridge<
  TTex extends RetainedTextureInputLike = RetainedTextureInputLike,
  TGeom extends RetainedGeometryInputLike = RetainedGeometryInputLike,
  TMat extends RetainedMaterialInputLike = RetainedMaterialInputLike,
> {
  private readonly mockBackend?: VersionedAssetBackend | undefined;
  protected readonly kt?: KernelAssetBridgeTarget | undefined;
  private readonly hooks?: KernelRetainedAssetBridgeHooks<TTex, TMat> | undefined;
  private readonly maxDim: number;
  private readonly nativeEnv: boolean;
  private readonly flipYRt: boolean;
  epoch = 0;

  get currentEpoch(): number {
    return this.epoch;
  }
  private nextId = 1;
  usedViewportDepthThisFrame = false;
  private gbufferActive = false;
  private readonly sharedTriMeshes = new WeakMap<object, RetainedRuntimeGeometryEntry[]>();
  private readonly mTex = new Map<
    VersionedTextureLike,
    {
      textureId: number;
      version: number;
      gpuGeneration: number;
      sk: string;
      uploadCount: number;
      frame: number;
    }
  >();
  private readonly mGeo = new Map<
    VersionedGeometryLike,
    { meshId: number; sig: string; uploadCount: number }
  >();
  private readonly mMat = new Map<
    VersionedMaterialLike,
    { materialId: number; sig: string; rebuildCount: number }
  >();
  private readonly rTex = new Map<TTex, RetainedRuntimeTextureEntry>();
  private readonly extTex = new Map<TTex, RetainedRuntimeTextureEntry>();
  private readonly envMap = new Map<
    TTex,
    {
      key: string;
      textureId: TextureId;
      version: number;
      mipCount: number;
      prefiltered: boolean;
      blurSigma: number;
    }
  >();
  private static readonly sharedCapEnv = new WeakMap<
    object,
    { faceSize: number; bytes: Uint8Array; blurSigma: number; version: number }
  >();
  private readonly rGeo = new Map<TGeom, Map<string, RetainedRuntimeGeometryEntry>>();
  private readonly rMat = new Map<TMat, Map<string, RetainedRuntimeMaterialEntry<TTex>>>();
  private readonly ptsBb = new WeakMap<object, RetainedRuntimeGeometryEntry>();
  private readonly smps = new Set<string>();
  private readonly shds = new Set<string>();
  private readonly prewarmedTemplates = new Set<string>();
  private prewarmedBundlesRef?: readonly PersistedWgslSurfaceBundle[] | undefined;
  private prewarmedGbufBit = -1;
  private unsubHydration?: (() => void) | undefined;
  private readonly disp = new WeakSet<object>();
  private readonly customAttrBufs = new Map<
    object,
    Map<
      string,
      {
        bufferId: BufferId;
        byteLength: number;
        versions: number[];
        lastCheckedFrame: number;
      }
    >
  >();
  private readonly matUsesGeoAttrs = new WeakMap<
    TMat,
    { ver: number; uses: boolean; roots: readonly unknown[] | undefined }
  >();
  private readonly geoCustomAttrCache = new WeakMap<
    object,
    { epoch: number; count: number; hasCustom: boolean }
  >();
  private readonly customBindingKeyCache = new WeakMap<WgslCustomAttrBinding, string>();
  private readonly matSyncState = new WeakMap<TMat, RetainedMatSyncState>();
  private readonly uniformNodeTrackers = new WeakMap<object, TrackedUniformValueSnapshot>();
  private extraPackScratch: Float32Array<ArrayBufferLike> = new Float32Array(16);
  private customAttrScratch = new Float32Array(0);
  private readonly revalOpts: {
    geometry: TGeom | undefined;
    sceneEnvironmentIntensity: number;
    preserveOpaqueAlpha: boolean;
    opaqueDepthTextureId?: TextureId | undefined;
  } = {
    geometry: undefined,
    sceneEnvironmentIntensity: 1,
    preserveOpaqueAlpha: false,
  };
  private spQuad?: RetainedRuntimeGeometryEntry | undefined;
  private blkRt?: { key: string; textureId: TextureId } | undefined;

  constructor(
    backendOrTarget: VersionedAssetBackend | KernelAssetBridgeTarget,
    hooks?: KernelRetainedAssetBridgeHooks<TTex, TMat>,
  ) {
    if ('uploadTexture' in backendOrTarget) this.mockBackend = backendOrTarget;
    else this.kt = backendOrTarget;
    this.hooks = hooks;
    this.maxDim = hooks?.maxTextureDimension2D ?? 16384;
    this.nativeEnv = hooks?.supportsNativeEnvPrefilter === true;
    this.flipYRt = hooks?.flipYRenderTargetBaseColor === true;
    if (this.kt && hooks?.surfaceCompiler?.onTemplatesHydrated) {
      this.unsubHydration = hooks.surfaceCompiler.onTemplatesHydrated(() => {
        this.prewarmPersistedSurfaceShaders(this.hooks?.resolvePreserveOpaqueAlpha?.() ?? false);
      });
    }
  }

  beginFrame(): void {
    this.epoch += 1;
    this.usedViewportDepthThisFrame = false;
    this.revalOpts.geometry = undefined;
  }

  setGBufferActive(active: boolean): void {
    if (!active || this.gbufferActive) return;
    this.gbufferActive = true;
    for (const [mat, byVariant] of this.rMat) {
      let evicted = false;
      for (const [vk, entry] of byVariant) {
        if (entry.tslPlan && !entry.transparent && entry.tslPlan.gbufferWgsl !== undefined) {
          entry.disposed = true;
          entry.lastCheckedFrame = -1;
          byVariant.delete(vk);
          evicted = true;
        }
      }
      if (evicted) {
        const st = this.matSyncState.get(mat);
        if (st) st.commitGen += 1;
      }
    }
  }

  ensureTexture(tex: VersionedTextureLike) {
    const backend = this.mockBackend as VersionedAssetBackend;
    const existing = this.mTex.get(tex);
    if (existing && existing.frame === this.epoch) return existing;
    const sk = `${tex.wrapS ?? 0}:${tex.wrapT ?? 0}:${tex.minFilter ?? 0}:${tex.magFilter ?? 0}:${tex.anisotropy ?? 1}:${tex.flipY !== false}:${tex.image?.width ?? 0}:${tex.image?.height ?? 0}`;
    if (!existing) {
      const entry = {
        textureId: backend.uploadTexture(tex).textureId,
        version: tex.version,
        gpuGeneration: 1,
        sk,
        uploadCount: 1,
        frame: this.epoch,
      };
      this.mTex.set(tex, entry);
      tex.addEventListener?.('dispose', () => {
        if (this.mTex.delete(tex)) backend.destroyTexture?.(entry.textureId);
      });
      return entry;
    }
    existing.frame = this.epoch;
    if (existing.version !== tex.version || existing.sk !== sk) {
      const { reallocated } = backend.uploadTexture(tex, existing.textureId);
      existing.version = tex.version;
      existing.uploadCount += 1;
      if (existing.sk !== sk || reallocated) existing.gpuGeneration += 1;
      existing.sk = sk;
    }
    return existing;
  }

  private upsertVersionedAsset<TKey extends DisposableAssetLike, TEntry extends { sig: string }>(
    cache: Map<TKey, TEntry>,
    item: TKey,
    sig: string,
    create: () => TEntry,
    update: (entry: TEntry) => void,
    destroy?: (entry: TEntry) => void,
  ): TEntry {
    const existing = cache.get(item);
    if (!existing) {
      const entry = create();
      cache.set(item, entry);
      item.addEventListener?.('dispose', () => {
        if (cache.delete(item)) destroy?.(entry);
      });
      return entry;
    }
    if (existing.sig !== sig) update(existing);
    return existing;
  }

  ensureGeometry(geom: VersionedGeometryLike) {
    const backend = this.mockBackend as VersionedAssetBackend;
    const attrPart = Object.keys(geom.attributes)
      .sort()
      .map(
        (key) => `${key}@${geom.attributes[key]?.version ?? 0}:${geom.attributes[key]?.count ?? 0}`,
      );
    const idxPart = geom.index
      ? `idx@${geom.index.version ?? 0}:${geom.index.count ?? 0}`
      : 'noidx';
    const sig = [...attrPart, idxPart].join('|');
    return this.upsertVersionedAsset(
      this.mGeo,
      geom,
      sig,
      () => ({ meshId: backend.uploadGeometry(geom), sig, uploadCount: 1 }),
      (entry) => {
        entry.meshId = backend.uploadGeometry(geom, entry.meshId);
        entry.sig = sig;
        entry.uploadCount += 1;
      },
      (entry) => backend.destroyGeometry?.(entry.meshId),
    );
  }

  ensureMaterial(mat: VersionedMaterialLike) {
    const backend = this.mockBackend as VersionedAssetBackend;
    const texSlots = STANDARD_MATERIAL_TEXTURE_NAMES.map((slot) =>
      mat[slot]
        ? `${slot}:${mat[slot]?.uuid}@g${this.ensureTexture(mat[slot] as VersionedTextureLike).gpuGeneration}`
        : `${slot}:none`,
    ).join(',');
    const sig = `${mat.version}|${texSlots}`;
    return this.upsertVersionedAsset(
      this.mMat,
      mat,
      sig,
      () => ({ materialId: backend.uploadMaterial(mat), sig, rebuildCount: 1 }),
      (entry) => {
        entry.materialId = backend.uploadMaterial(mat, entry.materialId);
        entry.sig = sig;
        entry.rebuildCount += 1;
      },
      (entry) => backend.destroyMaterial?.(entry.materialId),
    );
  }

  registerExternalTargetTexture(
    tex: TTex,
    key: string,
    textureId: TextureId,
    allowFlip = true,
  ): void {
    const prev = this.extTex.get(tex);
    if (prev && prev.key === key && prev.textureId === textureId) {
      prev.samplerKey = this.ensureSampler(tex).key;
      prev.flipY = allowFlip && (tex.flipY || this.flipYRt);
      prev.lastCheckedFrame = this.epoch;
      return;
    }
    this.extTex.set(tex, {
      key,
      textureId,
      version: tex.version,
      gpuGeneration: this.nextId++,
      samplerKey: this.ensureSampler(tex).key,
      flipY: allowFlip && (tex.flipY || this.flipYRt),
      allowFlipRt: allowFlip,
      width: 1,
      height: 1,
      lastCheckedFrame: this.epoch,
    });
  }

  unregisterExternalTargetTexture = (tex: TTex): void => {
    this.extTex.delete(tex);
  };

  uploadExternalTexturePixels(
    tex: TTex,
    width: number,
    height: number,
    rgbaBytes: Uint8Array,
    srgb: boolean,
  ): void {
    const kt = this.kt;
    if (!kt) return;
    const existing = this.extTex.get(tex);
    const canReuse = existing?.owned === true && typeof kt.updateTexture === 'function';
    const key = canReuse ? existing.key : `three-ext-tex-${this.nextId++}`;
    const payload: KernelStandardTextureInput = {
      key,
      width,
      height,
      data: rgbaBytes,
      format: srgb ? TEXTURE_FORMAT_RGBA8_UNORM_SRGB : TEXTURE_FORMAT_RGBA8_UNORM,
      generateMips: false,
      label: tex.name || `three.ext.${tex.id}`,
    };
    const res =
      canReuse && kt.updateTexture ? kt.updateTexture(payload) : kt.ensureTexture(payload);
    if (!res.ok) return;
    const samplerKey = this.ensureSampler(tex).key;
    const flipY = tex.flipY === true;
    if (canReuse && existing && res.value === existing.textureId) {
      if (existing.samplerKey !== samplerKey || existing.flipY !== flipY) {
        existing.samplerKey = samplerKey;
        existing.flipY = flipY;
        existing.gpuGeneration = this.nextId++;
      }
      existing.version = tex.version;
      existing.width = width;
      existing.height = height;
      existing.lastCheckedFrame = this.epoch;
      return;
    }
    if (existing?.owned === true) kt.removeTexture(existing.key);
    this.extTex.set(tex, {
      key,
      textureId: res.value,
      version: tex.version,
      gpuGeneration: this.nextId++,
      samplerKey,
      flipY,
      owned: true,
      allowFlipRt: false,
      width,
      height,
      lastCheckedFrame: this.epoch,
    });
    this.bindDisposeOnce(tex, () => {
      const cur = this.extTex.get(tex);
      if (cur?.owned && this.extTex.delete(tex)) this.kt?.removeTexture(cur.key);
    });
  }

  registerCapturedEnvironmentCubemap(
    tex: TTex,
    faceSize: number,
    bytes: Uint8Array,
    blurSigma = 0,
  ): void {
    KernelRetainedAssetBridge.sharedCapEnv.set(tex, {
      faceSize,
      bytes,
      blurSigma,
      version: (KernelRetainedAssetBridge.sharedCapEnv.get(tex)?.version ?? 0) + 1,
    });
    this.envMap.delete(tex);
  }

  private ensureSampler(tex: TTex) {
    const spec = resolveTextureSamplerSpec(tex);
    if (!this.smps.has(spec.key) && this.kt?.ensureSampler(spec.key, spec.desc).ok) {
      this.smps.add(spec.key);
    }
    return spec;
  }

  private bindDisposeOnce(target: DisposableAssetLike, callback: () => void): void {
    if (!this.disp.has(target)) {
      this.disp.add(target);
      target.addEventListener?.('dispose', callback);
    }
  }

  private uploadTexturePayload(
    kt: KernelAssetBridgeTarget,
    tex: TTex,
    key: string,
    inPlace: boolean,
  ) {
    const payload =
      extractCompressedTextureInput(
        tex as unknown as GenericTexturePayloadLike,
        key,
        this.maxDim,
      ) ?? extractStandardTextureInput(tex as unknown as GenericTexturePayloadLike, key);
    if (!payload) return undefined;
    if (inPlace && !kt.updateTexture) kt.removeTexture(key);
    const res = inPlace && kt.updateTexture ? kt.updateTexture(payload) : kt.ensureTexture(payload);
    return res.ok ? { textureId: res.value, recreated: false } : undefined;
  }

  private failUnsupportedTexture(reason: string): never {
    if (this.hooks?.onUnsupportedTexture) return this.hooks.onUnsupportedTexture(reason);
    throw new Error(reason);
  }

  private ensureBlackPlaceholderTexture(tex: TTex): RetainedRuntimeTextureEntry | undefined {
    if (!this.blkRt && this.kt) {
      const key = `three-unwritten-rt-${this.nextId++}`;
      const res = this.kt.ensureTexture({
        key,
        width: 1,
        height: 1,
        data: new Uint8Array(4),
        format: TEXTURE_FORMAT_RGBA8_UNORM,
        generateMips: false,
        label: key,
      });
      if (res.ok) this.blkRt = { key, textureId: res.value };
    }
    return this.blkRt
      ? {
          key: this.blkRt.key,
          textureId: this.blkRt.textureId,
          version: tex.version,
          gpuGeneration: 0,
          samplerKey: this.ensureSampler(tex).key,
          flipY: tex.flipY,
          width: 1,
          height: 1,
          lastCheckedFrame: this.epoch,
        }
      : undefined;
  }

  private resolveSpecialTexture(tex: TTex): RetainedRuntimeTextureEntry | null | undefined {
    if (tex.isFramebufferTexture === true && !this.extTex.has(tex)) {
      this.failUnsupportedTexture('Texture shape/source kind is unsupported: FramebufferTexture');
    }
    const ext = this.extTex.get(tex);
    if (ext) {
      if (!ext.owned && !tex.generateMipmaps && hasMipmapMinFilter(Number(tex.minFilter))) {
        this.failUnsupportedTexture(
          'RenderTarget mipmap filtering requires generateMipmaps = true',
        );
      }
      ext.samplerKey = this.ensureSampler(tex).key;
      ext.flipY = ext.allowFlipRt !== false ? tex.flipY || this.flipYRt : tex.flipY === true;
      return ext;
    }
    if (tex.isRenderTargetTexture !== true) return undefined;
    return this.ensureBlackPlaceholderTexture(tex) ?? null;
  }

  private isUnchangedStandardTextureFast(
    tex: TTex,
    existing: RetainedRuntimeTextureEntry,
  ): boolean {
    return (
      existing.version === tex.version &&
      !tex.isVideoTexture &&
      existing.flipY === tex.flipY &&
      existing.wrapS === tex.wrapS &&
      existing.wrapT === tex.wrapT &&
      existing.magFilter === tex.magFilter &&
      existing.minFilter === tex.minFilter &&
      existing.anisotropy === tex.anisotropy &&
      existing.generateMipmaps === tex.generateMipmaps &&
      existing.mipmapCount === (tex.mipmaps?.length ?? 0) &&
      (tex as unknown as { source?: { dataReady?: boolean } }).source?.dataReady !== false
    );
  }

  ensureRuntimeTexture(tex?: TTex | null): RetainedRuntimeTextureEntry | undefined {
    if (!tex || !this.kt) return undefined;
    const existing = this.rTex.get(tex);
    if (existing) {
      if (existing.lastCheckedFrame === this.epoch) return existing;
      if (this.isUnchangedStandardTextureFast(tex, existing)) {
        existing.lastCheckedFrame = this.epoch;
        return existing;
      }
    }
    const special = this.resolveSpecialTexture(tex);
    if (special !== undefined) return special ?? undefined;
    return this.syncStandardRuntimeTexture(this.kt, tex, existing);
  }

  private tryResolveDeferredOrReleasedTexture(
    tex: TTex,
    existing: RetainedRuntimeTextureEntry | undefined,
    samplerKey: string,
  ): RetainedRuntimeTextureEntry | null | undefined {
    const cpuReleased =
      (tex as unknown as { userData?: { _cpuReleased?: boolean } }).userData?._cpuReleased === true;
    if (existing && cpuReleased) {
      existing.samplerKey = samplerKey;
      existing.lastCheckedFrame = this.epoch;
      return existing;
    }
    const dataReady = (tex as unknown as { source?: { dataReady?: boolean } }).source?.dataReady;
    if (dataReady === false) {
      if (!existing) return this.ensureBlackPlaceholderTexture(tex) ?? null;
      if (existing.version !== tex.version) {
        tex.onUpdate?.(tex as never);
        existing.version = tex.version;
      }
      existing.samplerKey = samplerKey;
      existing.lastCheckedFrame = this.epoch;
      return existing;
    }
    if (
      !existing &&
      !tex.image &&
      (tex.mipmaps?.length ?? 0) === 0 &&
      !(tex as unknown as { isCompressedTexture?: boolean }).isCompressedTexture
    ) {
      return this.ensureBlackPlaceholderTexture(tex) ?? null;
    }
    return undefined;
  }

  private syncStandardRuntimeTexture(
    kt: KernelAssetBridgeTarget,
    tex: TTex,
    existing: RetainedRuntimeTextureEntry | undefined,
  ): RetainedRuntimeTextureEntry | undefined {
    const samplerKey = this.ensureSampler(tex).key;
    const deferred = this.tryResolveDeferredOrReleasedTexture(tex, existing, samplerKey);
    if (deferred !== undefined) return deferred ?? undefined;
    const img = tex.image as Record<string, unknown> | null | undefined;
    const { width, height } = readImageSourceDimensions(img);
    const mipSig = `${tex.generateMipmaps ? 1 : 0}:${tex.mipmaps?.length ?? 0}`;
    const mipChanged = Boolean(existing && existing.mipSig !== mipSig);
    const structuralChange =
      !existing ||
      mipChanged ||
      existing.samplerKey !== samplerKey ||
      existing.flipY !== tex.flipY ||
      existing.width !== width ||
      existing.height !== height;
    if (existing && !structuralChange && existing.version === tex.version && !tex.isVideoTexture) {
      existing.lastCheckedFrame = this.epoch;
      return existing;
    }
    return this.commitRuntimeTexture(
      kt,
      tex,
      existing,
      samplerKey,
      width,
      height,
      structuralChange,
      mipSig,
      mipChanged,
    );
  }

  private commitRuntimeTexture(
    kt: KernelAssetBridgeTarget,
    tex: TTex,
    existing: RetainedRuntimeTextureEntry | undefined,
    samplerKey: string,
    width: number,
    height: number,
    structuralChange: boolean,
    mipSig: string,
    mipChanged: boolean,
  ): RetainedRuntimeTextureEntry | undefined {
    if (existing && mipChanged) kt.removeTexture(existing.key);
    const key = existing && !mipChanged ? existing.key : `three-tex-${this.nextId++}`;
    const uploaded = this.uploadTexturePayload(
      kt,
      tex,
      key,
      Boolean(existing && !structuralChange),
    );
    if (!uploaded) return existing ?? this.ensureBlackPlaceholderTexture(tex);
    tex.onUpdate?.(tex as never);
    const fields: RetainedRuntimeTextureEntry = {
      key,
      textureId: uploaded.textureId,
      version: tex.version,
      samplerKey,
      flipY: tex.flipY,
      width,
      height,
      mipSig,
      wrapS: tex.wrapS,
      wrapT: tex.wrapT,
      magFilter: tex.magFilter,
      minFilter: tex.minFilter,
      anisotropy: tex.anisotropy,
      generateMipmaps: tex.generateMipmaps,
      mipmapCount: tex.mipmaps?.length ?? 0,
      lastCheckedFrame: this.epoch,
      gpuGeneration:
        existing && !structuralChange && uploaded.textureId === existing.textureId
          ? existing.gpuGeneration
          : this.nextId++,
    };
    if (!existing) {
      this.rTex.set(tex, fields);
      this.bindDisposeOnce(tex, () => {
        const current = this.rTex.get(tex);
        if (current && this.rTex.delete(tex)) {
          current.disposed = true;
          current.lastCheckedFrame = -1;
          this.kt?.removeTexture(current.key);
        }
      });
      return fields;
    }
    return Object.assign(existing, fields);
  }

  private saveEnvEntry(
    tex: TTex,
    key: string,
    textureId: TextureId,
    version: number,
    mipCount: number,
    prefiltered: boolean,
    blurSigma: number,
    owned: boolean,
  ) {
    const prev = this.envMap.get(tex);
    if (prev && prev.key !== key) this.kt?.removeTexture(prev.key);
    const entry = { key, textureId, version, mipCount, prefiltered, blurSigma };
    this.envMap.set(tex, entry);
    if (owned) {
      this.bindDisposeOnce(tex, () => {
        this.envMap.delete(tex);
        this.kt?.removeTexture(key);
      });
    }
    return entry;
  }

  ensureEnvironmentCubemap(rawTex?: TTex | null, sigma = 0) {
    const tex = rawTex ? (this.hooks?.resolveEnvironmentSource?.(rawTex) ?? rawTex) : undefined;
    if (!tex || !this.kt) return undefined;
    const captured = KernelRetainedAssetBridge.sharedCapEnv.get(tex);
    const version = captured ? captured.version : tex.version;
    const effSigma = captured ? captured.blurSigma || sigma : sigma;
    const cached = this.envMap.get(tex);
    if (cached && cached.version === version && Math.abs(cached.blurSigma - effSigma) < 1e-5) {
      return cached;
    }
    if (!captured && isCubeTex(tex)) {
      const rt = this.ensureRuntimeTexture(tex);
      const mips = rt ? computeTextureMipCount2D(rt.width, rt.height) : 1;
      return rt
        ? this.saveEnvEntry(tex, rt.key, rt.textureId, version, mips, false, 0, false)
        : undefined;
    }
    return this.uploadEnvironmentCubemap(this.kt, tex, version, effSigma, captured);
  }

  private uploadEnvironmentCubemap(
    kt: KernelAssetBridgeTarget,
    tex: TTex,
    version: number,
    sigma: number,
    captured?: { faceSize: number; bytes: Uint8Array },
  ) {
    const baked = captured
      ? undefined
      : bakeEquirectCubemapPayload(
          tex.image as { width?: number; height?: number; data?: ArrayBufferView } | null,
          tex.flipY !== false,
          tex.colorSpace === 'srgb',
          this.nativeEnv,
        );
    const faceSize = captured ? captured.faceSize : baked?.faceSize;
    const data = captured ? captured.bytes : baked?.data;
    if (!faceSize || !data) return undefined;
    const mips = this.nativeEnv
      ? computeTextureMipCount2D(faceSize, faceSize)
      : captured
        ? 1
        : (baked?.mipCount ?? 1);
    const key = `three-env-${this.nextId++}`;
    const res = kt.ensureTexture(
      stripUndefinedProps<KernelStandardTextureInput>({
        key,
        width: faceSize,
        height: faceSize,
        data,
        format: baked ? baked.format : TEXTURE_FORMAT_RGBA16_FLOAT,
        arrayLayerCount: 6,
        mipLevelCount: mips,
        generateMips: Boolean(captured && !this.nativeEnv),
        prefilterEnvCubemap: this.nativeEnv || undefined,
        prefilterBlurSigma: this.nativeEnv && sigma > 0 ? sigma : undefined,
        label: key,
      }),
    );
    return res.ok
      ? this.saveEnvEntry(
          tex,
          key,
          res.value,
          version,
          mips,
          !captured || this.nativeEnv,
          sigma,
          !captured,
        )
      : undefined;
  }

  private tryUpdateVerticesInPlace(
    existing: RetainedRuntimeGeometryEntry | undefined,
    vertices: Float32Array,
    vertexCount: number,
    boundsMin: [number, number, number],
    boundsMax: [number, number, number],
  ): boolean {
    if (
      !existing ||
      (existing.refCount ?? 1) > 1 ||
      existing.hasSplitStreams ||
      existing.vertexCount !== vertexCount ||
      !this.kt?.updateMeshVertices
    ) {
      return false;
    }
    const updated = this.kt.updateMeshVertices(existing.key, vertices, { boundsMin, boundsMax });
    if (!updated.ok || !updated.value) return false;
    existing.boundsMin = boundsMin;
    existing.boundsMax = boundsMax;
    existing.stagingVertices = vertices;
    return true;
  }

  private fireGeometryUploadCallbacks(geom: TGeom): void {
    for (const attr of Object.values(geom.attributes)) {
      (attr as { onUploadCallback?: () => void } | undefined)?.onUploadCallback?.();
    }
    (geom.getIndex() as { onUploadCallback?: () => void } | null)?.onUploadCallback?.();
  }

  private registerMeshEntry(
    input: LooseProps<KernelStandardMeshInput>,
    submeshes: readonly IndexedSubmeshGroup[],
    boundsMin: [number, number, number],
    boundsMax: [number, number, number],
    vertexCount: number,
    triangleSourceCount: number,
    hasSplitStreams: boolean,
    versions: string,
  ): RetainedRuntimeGeometryEntry | undefined {
    const res = this.kt?.ensureMesh(stripUndefinedProps<KernelStandardMeshInput>(input));
    if (!res?.ok) return undefined;
    return {
      key: String(input.key),
      meshId: res.value,
      submeshes,
      boundsMin,
      boundsMax,
      vertexCount,
      triangleCount: Math.floor(triangleSourceCount / 3),
      hasSplitStreams,
      indexCount: input.indices?.length ?? 0,
      isUint32Index: input.indices instanceof Uint32Array,
      versions,
      lastCheckedFrame: this.epoch,
    };
  }

  private evaluateGeometryVersionState(
    existing: RetainedRuntimeGeometryEntry | undefined,
    geoLike: Parameters<typeof buildGenericGeometryVersionSignature>[0],
    pos: GenericVertexAttributeLike,
    options: PackGeometryStreamsOptions,
    hasMorph: boolean,
  ): { hit: boolean; versionSig: string; verSnap?: GeometryVersionSnapshot | undefined } {
    if (existing && existing.lastCheckedFrame === this.epoch && !hasMorph) {
      return { hit: true, versionSig: existing.versions, verSnap: existing.verSnap };
    }
    if (!hasMorph && !options.customGroups) {
      if (
        existing?.verSnap &&
        doesGeometryVersionSnapshotMatch(geoLike, pos, options.skinned === true, existing.verSnap)
      ) {
        existing.lastCheckedFrame = this.epoch;
        return { hit: true, versionSig: '', verSnap: existing.verSnap };
      }
      return {
        hit: false,
        versionSig: '',
        verSnap: captureGeometryVersionSnapshot(geoLike, pos, options.skinned === true),
      };
    }
    const versionSig = buildGenericGeometryVersionSignature(geoLike, pos, options);
    if (existing && existing.versions === versionSig) {
      existing.lastCheckedFrame = this.epoch;
      return { hit: true, versionSig };
    }
    return { hit: false, versionSig };
  }

  private uploadChangedIndexSlicesInPlace(
    kt: KernelAssetBridgeTarget,
    meshKey: string,
    indexAttr: GenericVertexAttributeLike | null,
    prevSnap: GeometryVersionSnapshot,
    prevIdxCount: number,
    isUint32Index: boolean,
  ): boolean {
    const idxChanged =
      indexAttr !== prevSnap.idxAttr || (indexAttr?.version ?? -1) !== prevSnap.idxVer;
    if (!idxChanged) return (indexAttr ? indexAttr.count : 0) === prevIdxCount;
    if (!indexAttr || prevIdxCount <= 0 || !kt.updateMeshIndices) return false;
    const slices = extractAlignedIndexUpdateSlices(indexAttr, prevIdxCount, isUint32Index);
    if (!slices) return false;
    for (const slice of slices) {
      const res = kt.updateMeshIndices(meshKey, slice.bytes, slice.byteOffset);
      if (!res.ok || !res.value) return false;
    }
    (indexAttr as { clearUpdateRanges?: () => void }).clearUpdateRanges?.();
    (indexAttr as { onUploadCallback?: () => void }).onUploadCallback?.();
    return true;
  }

  private areSubmeshesIdentical(
    prev: readonly IndexedSubmeshGroup[],
    next: readonly IndexedSubmeshGroup[],
  ): boolean {
    if (prev.length !== next.length) return false;
    for (let i = 0; i < prev.length; i++) {
      const a = prev[i];
      const b = next[i];
      if (
        !a ||
        !b ||
        a.firstIndex !== b.firstIndex ||
        a.indexCount !== b.indexCount ||
        a.baseVertex !== b.baseVertex ||
        a.firstVertex !== b.firstVertex ||
        a.vertexCount !== b.vertexCount ||
        a.materialIndex !== b.materialIndex
      ) {
        return false;
      }
    }
    return true;
  }

  private canUpdateIndicesOrSubmeshesInPlace(
    existing: RetainedRuntimeGeometryEntry | undefined,
    hasMorph: boolean,
    options: PackGeometryStreamsOptions,
  ): existing is RetainedRuntimeGeometryEntry {
    if (!existing?.verSnap || (existing.refCount ?? 1) > 1) return false;
    return !hasMorph && !options.customGroups && !options.wireframe && !options.lineLoop;
  }

  private tryUpdateIndicesOrSubmeshesInPlace(
    geom: TGeom,
    pos: GenericVertexAttributeLike,
    options: PackGeometryStreamsOptions,
    hasMorph: boolean,
    existing: RetainedRuntimeGeometryEntry | undefined,
    verState: { versionSig: string; verSnap?: GeometryVersionSnapshot | undefined },
  ): boolean {
    if (!this.kt || !this.canUpdateIndicesOrSubmeshesInPlace(existing, hasMorph, options)) {
      return false;
    }
    const prevSnap = existing.verSnap as GeometryVersionSnapshot;
    const geoLike = geom as unknown as Parameters<typeof doVertexOnlyGeometryAttrsMatch>[0] &
      GenericGeometryLike;
    if (!doVertexOnlyGeometryAttrsMatch(geoLike, pos, options.skinned === true, prevSnap)) {
      return false;
    }
    const prevIdxCount = existing.indexCount ?? 0;
    const nextSubmeshes = extractSubmeshGroups(geoLike, existing.vertexCount, prevIdxCount);
    const submeshesChanged = !this.areSubmeshesIdentical(existing.submeshes, nextSubmeshes);
    if (submeshesChanged && !this.kt.updateMeshSubmeshes) return false;
    if (
      !this.uploadChangedIndexSlicesInPlace(
        this.kt,
        existing.key,
        geoLike.getIndex(),
        prevSnap,
        prevIdxCount,
        existing.isUint32Index === true,
      )
    ) {
      return false;
    }
    if (submeshesChanged && this.kt.updateMeshSubmeshes) {
      const subRes = this.kt.updateMeshSubmeshes(existing.key, nextSubmeshes);
      if (!subRes.ok || !subRes.value) return false;
    }
    const sub0 = nextSubmeshes[0];
    const sub0Count = (prevIdxCount > 0 ? sub0?.indexCount : sub0?.vertexCount) ?? 0;
    existing.submeshes = nextSubmeshes;
    existing.triangleCount = Math.floor(sub0Count / 3);
    existing.versions = verState.versionSig;
    existing.verSnap = verState.verSnap;
    existing.lastCheckedFrame = this.epoch;
    return true;
  }

  revalidateRuntimeGeometry(
    geom: TGeom,
    existing: RetainedRuntimeGeometryEntry,
    skinned = false,
  ): RetainedRuntimeGeometryEntry | undefined {
    if (existing.disposed) return undefined;
    if (existing.lastCheckedFrame === this.epoch) return existing;
    const rawAttrs = (
      geom as unknown as {
        readonly attributes?: Readonly<Record<string, GenericVertexAttributeLike | undefined>>;
      }
    ).attributes;
    const pos = rawAttrs
      ? rawAttrs.position
      : (geom.getAttribute('position') as GenericVertexAttributeLike | undefined);
    if (!pos || pos.count <= 0 || !existing.verSnap) return undefined;
    const geoLike = geom as unknown as Parameters<typeof doesGeometryVersionSnapshotMatch>[0];
    if (doesGeometryVersionSnapshotMatch(geoLike, pos, skinned, existing.verSnap)) {
      existing.lastCheckedFrame = this.epoch;
      return existing;
    }
    return undefined;
  }

  private releaseMeshEntry(entry: RetainedRuntimeGeometryEntry): void {
    const nextRefs = (entry.refCount ?? 1) - 1;
    entry.refCount = nextRefs;
    if (nextRefs > 0 || entry.disposed) return;
    entry.disposed = true;
    entry.lastCheckedFrame = -1;
    const posObj = entry.sharedAttrs?.[0];
    if (posObj && typeof posObj === 'object') {
      const bucket = this.sharedTriMeshes.get(posObj);
      if (bucket) {
        const idx = bucket.indexOf(entry);
        if (idx >= 0) bucket.splice(idx, 1);
      }
    }
    entry.stagingVertices = undefined;
    entry.sharedAttrs = undefined;
    this.kt?.removeMesh(entry.key);
  }

  private bindGeometryVariantEntry(
    geom: TGeom,
    variantKey: string,
    byVariant: Map<string, RetainedRuntimeGeometryEntry> | undefined,
    entry: RetainedRuntimeGeometryEntry,
  ): void {
    let variants = byVariant;
    if (!variants) {
      variants = new Map();
      this.rGeo.set(geom, variants);
      this.bindDisposeOnce(geom, () => {
        const all = this.rGeo.get(geom);
        if (all) {
          this.rGeo.delete(geom);
          for (const variant of all.values()) this.releaseMeshEntry(variant);
        }
      });
    }
    variants.set(variantKey, entry);
  }

  private resolveShareableGeometryAttrs(
    geom: TGeom,
    pos: GenericVertexAttributeLike,
    options: PackGeometryStreamsOptions,
    hasMorph: boolean,
  ): readonly unknown[] | undefined {
    const geoRec = geom as unknown as GenericGeometryLike;
    if (
      options.skinned ||
      hasMorph ||
      (options.topology ?? 'triangle-list') !== 'triangle-list' ||
      options.lineLoop ||
      options.wireframe ||
      (options.uvChannel ?? 0) !== 0 ||
      options.morphKey ||
      options.customGroups ||
      geoRec.groups.length > 0 ||
      geoRec.drawRange.start !== 0 ||
      Number.isFinite(geoRec.drawRange.count)
    ) {
      return undefined;
    }
    return [
      pos,
      geom.getAttribute('normal'),
      geom.getAttribute('uv'),
      geom.getAttribute('tangent'),
      geom.getAttribute('color'),
      geom.getAttribute('uv1'),
      geoRec.getIndex(),
    ];
  }

  private doesSharedCandidateMatch(
    cand: RetainedRuntimeGeometryEntry | undefined,
    geoLike: Parameters<typeof doesGeometryVersionSnapshotMatch>[0],
    pos: GenericVertexAttributeLike,
    sharedAttrs: readonly unknown[],
    versionSig: string,
  ): cand is RetainedRuntimeGeometryEntry {
    const sa = cand?.sharedAttrs;
    if (!cand || cand.disposed || !sa || cand.versions !== versionSig) return false;
    for (let k = 0; k < 7; k++) {
      if (sa[k] !== sharedAttrs[k]) return false;
    }
    return !cand.verSnap || doesGeometryVersionSnapshotMatch(geoLike, pos, false, cand.verSnap);
  }

  private tryAdoptSharedTriangleMesh(
    geom: TGeom,
    geoLike: Parameters<typeof doesGeometryVersionSnapshotMatch>[0],
    pos: GenericVertexAttributeLike,
    sharedAttrs: readonly unknown[],
    variantKey: string,
    byVariant: Map<string, RetainedRuntimeGeometryEntry> | undefined,
    versionSig: string,
  ): RetainedRuntimeGeometryEntry | undefined {
    const list = this.sharedTriMeshes.get(pos as unknown as object);
    if (!list) return undefined;
    for (let i = 0; i < list.length; i++) {
      const cand = list[i];
      if (!this.doesSharedCandidateMatch(cand, geoLike, pos, sharedAttrs, versionSig)) continue;
      cand.refCount = (cand.refCount ?? 1) + 1;
      cand.lastCheckedFrame = this.epoch;
      this.bindGeometryVariantEntry(geom, variantKey, byVariant, cand);
      this.fireGeometryUploadCallbacks(geom);
      return cand;
    }
    return undefined;
  }

  private tryPatchVerticesInPlace(
    geom: TGeom,
    pos: GenericVertexAttributeLike,
    options: PackGeometryStreamsOptions,
    hasMorph: boolean,
    existing: RetainedRuntimeGeometryEntry | undefined,
    verState: { versionSig: string; verSnap?: GeometryVersionSnapshot | undefined },
  ): boolean {
    if (
      !this.kt?.updateMeshVertices ||
      !existing?.stagingVertices ||
      existing.hasSplitStreams ||
      !this.canUpdateIndicesOrSubmeshesInPlace(existing, hasMorph, options)
    ) {
      return false;
    }
    const geoLike = geom as unknown as Parameters<typeof tryPatchDenseStaticVertexRanges>[4];
    const patched = tryPatchDenseStaticVertexRanges(
      existing.stagingVertices,
      existing.vertexCount,
      existing.boundsMin,
      existing.boundsMax,
      geoLike,
      pos,
      existing.verSnap as GeometryVersionSnapshot,
      options,
    );
    if (!patched) return false;
    const upd = this.kt.updateMeshVertices(existing.key, existing.stagingVertices, patched);
    if (!upd.ok || !upd.value) return false;
    existing.boundsMin = patched.boundsMin;
    existing.boundsMax = patched.boundsMax;
    existing.versions = verState.versionSig;
    existing.verSnap = verState.verSnap;
    existing.lastCheckedFrame = this.epoch;
    this.fireGeometryUploadCallbacks(geom);
    return true;
  }

  ensureRuntimeGeometry(
    geom: TGeom,
    options: PackGeometryStreamsOptions = {},
  ): RetainedRuntimeGeometryEntry | undefined {
    const pos = geom.getAttribute('position') as GenericVertexAttributeLike | undefined;
    if (!this.kt || !pos || pos.count <= 0) return undefined;
    const variantKey = `${options.skinned ? 1 : 0}:${options.topology ?? 'triangle-list'}:${options.uvChannel ?? 0}:${options.lineLoop ? 1 : 0}:${options.wireframe ? 1 : 0}${options.morphKey ? `:${options.morphKey}` : ''}`;
    const byVariant = this.rGeo.get(geom);
    const existing = byVariant?.get(variantKey);
    const hasMorph = Boolean(options.morphInfluences && options.morphInfluences.length > 0);
    const geoLike = geom as unknown as Parameters<typeof buildGenericGeometryVersionSignature>[0];
    const verState = this.evaluateGeometryVersionState(existing, geoLike, pos, options, hasMorph);
    if (verState.hit) return existing;
    if (this.tryUpdateIndicesOrSubmeshesInPlace(geom, pos, options, hasMorph, existing, verState)) {
      return existing;
    }
    if (this.tryPatchVerticesInPlace(geom, pos, options, hasMorph, existing, verState)) {
      return existing;
    }
    const sharedAttrs = !existing
      ? this.resolveShareableGeometryAttrs(geom, pos, options, hasMorph)
      : undefined;
    if (sharedAttrs) {
      const adopted = this.tryAdoptSharedTriangleMesh(
        geom,
        geoLike,
        pos,
        sharedAttrs,
        variantKey,
        byVariant,
        verState.versionSig,
      );
      if (adopted) return adopted;
    }
    const packed = packGeometryStreams(geom as unknown as GenericGeometryLike, {
      ...options,
      supportsSplitStreams: this.kt.supportsSplitVertexStreams === true,
    });
    if (!packed) return existing;
    return this.commitOrUpdatePackedGeometry(
      geom,
      pos as unknown as object,
      variantKey,
      byVariant,
      existing,
      packed,
      options,
      verState,
      sharedAttrs,
    );
  }

  private commitOrUpdatePackedGeometry(
    geom: TGeom,
    posKey: object,
    variantKey: string,
    byVariant: Map<string, RetainedRuntimeGeometryEntry> | undefined,
    existing: RetainedRuntimeGeometryEntry | undefined,
    packed: NonNullable<ReturnType<typeof packGeometryStreams>>,
    options: PackGeometryStreamsOptions,
    verState: { versionSig: string; verSnap?: GeometryVersionSnapshot | undefined },
    sharedAttrs: readonly unknown[] | undefined,
  ): RetainedRuntimeGeometryEntry | undefined {
    if (
      !packed.splitVertexData &&
      this.tryUpdateVerticesInPlace(
        existing,
        packed.vertices,
        packed.vertexCount,
        packed.boundsMin,
        packed.boundsMax,
      )
    ) {
      Object.assign(existing as RetainedRuntimeGeometryEntry, {
        submeshes: packed.submeshes,
        versions: verState.versionSig,
        verSnap: verState.verSnap,
      });
      this.fireGeometryUploadCallbacks(geom);
      return existing;
    }
    const committed = this.commitGeometryVariant(
      geom,
      variantKey,
      byVariant,
      existing,
      packed,
      options,
      verState.versionSig,
    );
    if (committed) {
      committed.verSnap = verState.verSnap;
      if (sharedAttrs) {
        committed.sharedAttrs = sharedAttrs;
        const bucket = this.sharedTriMeshes.get(posKey);
        if (bucket) bucket.push(committed);
        else this.sharedTriMeshes.set(posKey, [committed]);
      }
    }
    return committed ?? existing;
  }

  private commitGeometryVariant(
    geom: TGeom,
    variantKey: string,
    byVariant: Map<string, RetainedRuntimeGeometryEntry> | undefined,
    existing: RetainedRuntimeGeometryEntry | undefined,
    packed: PackedGeometryStreams,
    options: PackGeometryStreamsOptions,
    versionSig: string,
  ): RetainedRuntimeGeometryEntry | undefined {
    const key = `three-geo-${this.nextId++}`;
    const indexLen = packed.indices?.length ?? 0;
    const entry = this.registerMeshEntry(
      {
        key,
        vertices: packed.vertices,
        skinned: options.skinned,
        indices: packed.indices,
        topology: options.topology,
        submeshes: packed.submeshes,
        boundsMin: packed.boundsMin,
        boundsMax: packed.boundsMax,
        splitVertexData: packed.splitVertexData,
        vertexStreams: packed.vertexStreams,
        label: geom.name || key,
      },
      packed.submeshes,
      packed.boundsMin,
      packed.boundsMax,
      packed.vertexCount,
      indexLen > 0 ? indexLen : packed.vertexCount,
      Boolean(packed.splitVertexData),
      versionSig,
    );
    // Keep the bound revision live if the backend rejects its replacement.
    if (!entry) return undefined;
    entry.refCount = 1;
    this.bindGeometryVariantEntry(geom, variantKey, byVariant, entry);
    if (existing) this.releaseMeshEntry(existing);
    this.fireGeometryUploadCallbacks(geom);
    return entry;
  }

  ensureSpriteQuadMesh(): RetainedRuntimeGeometryEntry | undefined {
    if (this.spQuad) return this.spQuad;
    this.spQuad = this.registerMeshEntry(
      {
        key: 'three-sprite-quad',
        vertices: SPRITE_QUAD_VERTICES,
        indices: SPRITE_QUAD_INDICES,
        topology: 'triangle-list',
        boundsMin: [-0.5, -0.5, -0.01],
        boundsMax: [0.5, 0.5, 0.01],
        label: 'three.sprite.quad',
      },
      [createIndexedSubmesh(0, 6, 0, 4)],
      [-0.5, -0.5, -0.01],
      [0.5, 0.5, 0.01],
      4,
      6,
      false,
      'static',
    );
    return this.spQuad;
  }

  ensurePointsBillboardMesh(
    owner: object,
    geom: TGeom,
    options: PointsBillboardOptions,
  ): RetainedRuntimeGeometryEntry | undefined {
    const packed = this.kt
      ? packPointsBillboardQuads(geom as unknown as GenericGeometryLike, options)
      : undefined;
    if (!this.kt || !packed) return undefined;
    const existing = this.ptsBb.get(owner);
    const vertexCount = packed.vertices.length / 12;
    if (
      this.tryUpdateVerticesInPlace(
        existing,
        packed.vertices,
        vertexCount,
        packed.boundsMin,
        packed.boundsMax,
      )
    ) {
      return existing;
    }
    const key = existing?.key ?? `three-pts-bb-${this.nextId++}`;
    const entry = this.registerMeshEntry(
      {
        key,
        vertices: packed.vertices,
        indices: packed.indices,
        topology: 'triangle-list',
        boundsMin: packed.boundsMin,
        boundsMax: packed.boundsMax,
        label: 'three.points.billboard',
      },
      [createIndexedSubmesh(0, packed.indices.length, 0, vertexCount)],
      packed.boundsMin,
      packed.boundsMax,
      vertexCount,
      packed.indices.length,
      false,
      'dynamic',
    );
    if (!entry) return existing;
    this.ptsBb.set(owner, entry);
    return entry;
  }

  private releaseGeometryCustomAttrBuffers(geom: TGeom): void {
    const byKey = this.customAttrBufs.get(geom);
    if (!byKey) return;
    this.customAttrBufs.delete(geom);
    const api = this.kt?.assetApi;
    if (api) {
      for (const entry of byKey.values()) api.destroyBuffer(entry.bufferId);
    }
  }

  private ensureCustomAttrBuffer(
    geom: TGeom | undefined,
    binding: WgslCustomAttrBinding,
  ): BufferId | undefined {
    const api = this.kt?.assetApi;
    if (!api) return undefined;
    const owner: object = geom ?? binding;
    let cacheKey = this.customBindingKeyCache.get(binding);
    if (cacheKey === undefined) {
      cacheKey =
        binding.slots.length === 1
          ? (binding.slots[0]?.name ?? '')
          : binding.slots.map((s) => s.name).join('|');
      this.customBindingKeyCache.set(binding, cacheKey);
    }
    let byKey = this.customAttrBufs.get(owner);
    if (!byKey) {
      byKey = new Map();
      this.customAttrBufs.set(owner, byKey);
      if (geom) this.bindDisposeOnce(geom, () => this.releaseGeometryCustomAttrBuffers(geom));
    }
    const existing = byKey.get(cacheKey);
    if (existing && existing.lastCheckedFrame === this.epoch) return existing.bufferId;
    const geoLike = geom as unknown as GenericGeometryLike | undefined;
    if (existing) {
      if (!computeCustomAttrsVersions(geoLike, binding.slots, existing.versions)) {
        existing.lastCheckedFrame = this.epoch;
        return existing.bufferId;
      }
      const packed = packCustomAttrsToFloat32(geoLike, binding.slots, this.customAttrScratch);
      if (packed.data.length <= 262144) this.customAttrScratch = packed.data;
      const byteLen = packed.floatCount * 4;
      if (byteLen <= existing.byteLength) {
        api.writeBuffer(
          existing.bufferId,
          0,
          new Uint8Array(packed.data.buffer, packed.data.byteOffset, byteLen),
        );
        existing.lastCheckedFrame = this.epoch;
        return existing.bufferId;
      }
      api.destroyBuffer(existing.bufferId);
    }
    const versions: number[] = [];
    computeCustomAttrsVersions(geoLike, binding.slots, versions);
    const packed = packCustomAttrsToFloat32(geoLike, binding.slots, this.customAttrScratch);
    if (packed.data.length <= 262144) this.customAttrScratch = packed.data;
    const byteLen = Math.max(16, packed.floatCount * 4);
    const created = api.createBuffer(
      { size: byteLen, usage: 0x0080 | 0x0008, label: 'three.tsl.custom-attrs' },
      new Uint8Array(packed.data.buffer, packed.data.byteOffset, packed.floatCount * 4),
    );
    if (!created.ok) return undefined;
    byKey.set(cacheKey, {
      bufferId: created.value,
      byteLength: byteLen,
      versions,
      lastCheckedFrame: this.epoch,
    });
    return created.value;
  }

  private resolveTslSlotLiveTexture(
    slot: WgslTextureSlot<TTex>,
    matRec: Record<string, unknown>,
  ): TTex | null | undefined {
    const owner = (slot.explicitMaterial ?? matRec) as Record<string, unknown>;
    return (
      slot.materialRefProperty
        ? readMaterialPropertyPath(owner, slot.materialRefProperty)
        : (slot.textureNode?.value ?? slot.texture)
    ) as TTex | null | undefined;
  }

  private resolveTslBindings(
    matRec: Record<string, unknown>,
    plan: CompiledKernelSurfacePlan<TTex>,
    opaqueDepth?: TextureId,
    geom?: TGeom,
  ) {
    const bindings: KernelStandardMaterialCustomBinding[] = [];
    const texGens: {
      tex: TTex;
      gen: number;
      ver?: number | undefined;
      rt?: RetainedRuntimeTextureEntry | undefined;
    }[] = [];
    const customBufIds: (BufferId | undefined)[] = [];
    const resolvedOpaqueDepth =
      opaqueDepth ?? (plan.usesViewportDepth ? this.hooks?.opaqueDepthProvider?.() : undefined);
    for (const slot of plan.samplerSlots) {
      if (
        !this.smps.has(slot.samplerKey) &&
        this.kt?.ensureSampler(slot.samplerKey, slot.desc).ok
      ) {
        this.smps.add(slot.samplerKey);
      }
      bindings.push({
        binding: slot.group1Binding,
        kind: 'sampler',
        samplerKey: slot.samplerKey,
      });
    }
    for (const slot of plan.textureSlots) {
      if (slot.isViewportDepth) {
        this.usedViewportDepthThisFrame = true;
        if (resolvedOpaqueDepth !== undefined) {
          bindings.push({
            binding: slot.group1Binding,
            kind: 'texture',
            textureId: resolvedOpaqueDepth,
          });
        }
        continue;
      }
      const liveTex = this.resolveTslSlotLiveTexture(slot, matRec);
      const rt = this.ensureRuntimeTexture(liveTex);
      if (rt && liveTex) {
        texGens.push({
          tex: liveTex,
          gen: rt.gpuGeneration,
          ver: liveTex.version,
          rt: this.rTex.get(liveTex) === rt ? rt : undefined,
        });
        bindings.push(
          stripUndefinedProps<KernelStandardMaterialCustomBinding>({
            binding: slot.group1Binding,
            kind: 'texture',
            textureKey: rt.key,
            cubeView: isCubeTex(liveTex) ? true : undefined,
          }),
        );
        if (slot.samplerGroup1Binding !== undefined) {
          bindings.push({
            binding: slot.samplerGroup1Binding,
            kind: 'sampler',
            samplerKey: rt.samplerKey,
          });
        }
      }
    }
    if (plan.customInstAttrBinding) {
      const bufferId = this.ensureCustomAttrBuffer(geom, plan.customInstAttrBinding);
      customBufIds.push(bufferId);
      bindings.push({
        binding: plan.customInstAttrBinding.group1Binding,
        kind: 'buffer',
        ...(bufferId !== undefined ? { bufferId } : {}),
      });
    }
    if (plan.customVertAttrBinding) {
      const bufferId = this.ensureCustomAttrBuffer(geom, plan.customVertAttrBinding);
      customBufIds.push(bufferId);
      bindings.push({
        binding: plan.customVertAttrBinding.group1Binding,
        kind: 'buffer',
        ...(bufferId !== undefined ? { bufferId } : {}),
      });
    }
    const tslSamplerKeys = texGens.map(
      ({ tex }) => this.rTex.get(tex)?.samplerKey ?? this.extTex.get(tex)?.samplerKey,
    );
    return { bindings, texGens, tslSamplerKeys, customBufIds, resolvedOpaqueDepth };
  }

  private resolveExtendedTextureUvChannel(
    tex: TTex,
    prop: string,
    hasUv1: boolean,
    geom?: TGeom,
  ): { readonly channel: number; readonly geoHasChannel: boolean } {
    const channel =
      tex.channel > 0 ? tex.channel : (prop === 'aoMap' || prop === 'lightMap') && hasUv1 ? 1 : 0;
    const geoHasChannel = !geom || channel === 0 || Boolean(geom.getAttribute(`uv${channel}`));
    return { channel, geoHasChannel };
  }

  private collectStandardTextures(
    matRec: Record<string, unknown>,
    flags: ClassifiedMaterialSurface,
    geom?: TGeom,
  ) {
    const texKeyProps: Record<string, KernelResourceKey> = {};
    const extendedMaps: Partial<Record<ExtendedTextureSlotName, KernelExtendedTextureSlotInput>> =
      {};
    const texGens: { tex: TTex; gen: number; rt?: RetainedRuntimeTextureEntry | undefined }[] = [];
    const stdTexSnap: StandardTextureSlotSnapshot<TTex>[] = [];
    const boundProps: string[] = [];
    const sigParts: string[] = [];
    let primaryTex: TTex | undefined;
    let primarySlot: ExtendedTextureSlotName | undefined;
    let primaryUvChannel = 0;
    const assignSlot = (field: string, prop: string, tex?: TTex | null) => {
      const rt = this.ensureRuntimeTexture(tex);
      if (rt && tex) {
        texKeyProps[field] = rt.key;
        const stdRt = this.rTex.get(tex) === rt ? rt : undefined;
        texGens.push({ tex, gen: rt.gpuGeneration, rt: stdRt });
        stdTexSnap.push(
          captureStandardTextureSlotSnapshot(prop, tex, rt.gpuGeneration, rt.samplerKey, stdRt),
        );
        boundProps.push(prop);
        primaryTex ??= tex;
      }
    };
    const roughMap = matRec.roughnessMap as TTex | null | undefined;
    const metalMap = matRec.metalnessMap as TTex | null | undefined;
    if (roughMap && roughMap === metalMap) {
      assignSlot('metallicRoughnessTextureKey', 'roughnessMap', roughMap);
    } else {
      assignSlot('roughnessTextureKey', 'roughnessMap', roughMap);
      assignSlot('metallicTextureKey', 'metalnessMap', metalMap);
    }
    const hasUv1 = Boolean(geom?.getAttribute('uv1'));
    const tier0Ok = flags.shadingModel === 'standard' || flags.shadingModel === 'unlit';
    for (const [prop, keyField, slotName] of MATERIAL_EXTENDED_TEXTURE_SLOTS) {
      const tex = matRec[prop] as TTex | null | undefined;
      const rt = this.ensureRuntimeTexture(tex);
      if (!tex || !rt) continue;
      texKeyProps[keyField] ??= rt.key;
      const stdRt = this.rTex.get(tex) === rt ? rt : undefined;
      texGens.push({ tex, gen: rt.gpuGeneration, rt: stdRt });
      stdTexSnap.push(
        captureStandardTextureSlotSnapshot(prop, tex, rt.gpuGeneration, rt.samplerKey, stdRt),
      );
      boundProps.push(prop);
      if (prop !== 'matcap' && !primaryTex) {
        primaryTex = tex;
        primarySlot = slotName;
      }
      const { channel, geoHasChannel } = this.resolveExtendedTextureUvChannel(
        tex,
        prop,
        hasUv1,
        geom,
      );
      if (tex === primaryTex) primaryUvChannel = channel;
      recordExtendedMaterialTextureSlot(
        tex,
        rt,
        prop,
        slotName,
        geoHasChannel ? channel : 0,
        geoHasChannel ? primaryUvChannel : 0,
        this.kt?.supportsSplitVertexStreams === true,
        tex === primaryTex && tier0Ok,
        this.extTex.has(tex),
        sigParts,
        extendedMaps,
      );
    }
    return {
      texKeyProps,
      extendedMaps,
      texGens,
      stdTexSnap,
      stdSlotMask: computeStandardTextureSlotMask(matRec),
      boundProps,
      primaryTex,
      primarySlot,
      primaryUvChannel,
      extSig: sigParts.join(';'),
    };
  }

  warmMaterialShadersOnly(
    mat: TMat,
    skinned = false,
    topology: KernelPrimitiveTopology = 'triangle-list',
    geom?: TGeom,
    mirrored = false,
    preserveOpaqueAlpha = false,
  ): void {
    if (!this.kt || topology !== 'triangle-list') return;
    const shadowCull = resolveShadowCullMode(mat, mirrored);
    if (mat.shadowSide != null) {
      ensureShadowCullCustomShader(this.kt, this.shds, shadowCull, skinned);
    }
    const plan = this.hooks?.surfaceCompiler?.compileMaterial(
      mat as unknown as Record<string, unknown>,
      geom as unknown as Record<string, unknown> | undefined,
    )?.kernelPlan;
    if (!plan) return;
    const blend = resolveMaterialBlendState(mat, preserveOpaqueAlpha);
    const flags = classifyMaterialSurface(
      mat,
      mat as unknown as Record<string, unknown>,
      blend.usesBlending,
      mirrored,
    );
    registerCompiledSurfaceShaders(
      this.kt,
      this.shds,
      plan,
      skinned,
      flags.cullMode,
      shadowCull,
      blend,
      resolveMaterialStencilState(mat),
      mat.alphaToCoverage === true,
      flags.colorWrite,
      this.gbufferActive && !flags.transparent,
    );
  }

  prewarmPersistedSurfaceShaders(preserveOpaqueAlpha = false): number {
    if (!this.kt || this.kt.supportsScene4Bgl === false) return 0;
    const bundles = this.hooks?.surfaceCompiler?.getHydratedPersistedBundles?.();
    if (!bundles || bundles.length === 0) return 0;
    const gbufBit = this.gbufferActive ? 1 : 0;
    if (this.prewarmedBundlesRef === bundles && this.prewarmedGbufBit === gbufBit) return 0;
    this.prewarmedBundlesRef = bundles;
    this.prewarmedGbufBit = gbufBit;
    let added = 0;
    for (const shCull of ['front', 'back'] as const) {
      const before = this.shds.size;
      ensureShadowCullCustomShader(this.kt, this.shds, shCull, false);
      added += this.shds.size - before;
    }
    for (const bundle of bundles) {
      const key = bundle.shaderKey;
      if (!key) continue;
      const isTrans = isPersistedBundleTransparent(bundle);
      const dedupKey = isTrans ? `${key}@t` : `${key}@o:${gbufBit}`;
      if (this.prewarmedTemplates.has(dedupKey)) continue;
      this.prewarmedTemplates.add(dedupKey);
      added += prewarmPersistedSurfaceBundle(
        this.kt,
        this.shds,
        bundle,
        preserveOpaqueAlpha,
        this.gbufferActive,
      );
    }
    return added;
  }

  private isDynamicSubtreeTexture(tex: TTex): boolean {
    return Boolean(
      tex.isVideoTexture ||
        tex.isRenderTargetTexture ||
        tex.isFramebufferTexture ||
        this.extTex.has(tex),
    );
  }

  getRuntimeTextureGeneration(tex: TTex): number | undefined {
    return (this.rTex.get(tex) ?? this.extTex.get(tex))?.gpuGeneration;
  }

  collectMaterialTextures(mat: TMat, out: Set<TTex>): void {
    const byVariant = this.rMat.get(mat);
    if (!byVariant) return;
    for (const entry of byVariant.values()) {
      for (const { tex } of entry.texGens) out.add(tex);
    }
  }

  hasMaterialCustomAttrBindings(mat: TMat): boolean {
    const byVariant = this.rMat.get(mat);
    if (!byVariant) return false;
    for (const entry of byVariant.values()) {
      if (entry.tslPlan?.customInstAttrBinding || entry.tslPlan?.customVertAttrBinding) {
        return true;
      }
    }
    return false;
  }

  private captureStaticCustomAttrRefs(
    plan: CompiledKernelSurfacePlan<TTex> | undefined,
    geom: RetainedGeometryInputLike | undefined,
  ): RetainedRuntimeMaterialEntry<TTex>['staticAttrRefs'] {
    const instSlots = plan?.customInstAttrBinding?.slots;
    const vertSlots = plan?.customVertAttrBinding?.slots;
    if (!instSlots?.length && !vertSlots?.length) return undefined;
    const refs: {
      readonly geom: RetainedGeometryInputLike | undefined;
      readonly name: string;
      readonly attr: GenericVertexAttributeLike | null | undefined;
      readonly ver: number;
    }[] = [];
    for (const group of [instSlots, vertSlots]) {
      if (!group) continue;
      for (const slot of group) {
        const attr = (
          slot.inlineAttribute !== undefined ? slot.inlineAttribute : geom?.getAttribute(slot.name)
        ) as GenericVertexAttributeLike | null | undefined;
        refs.push({
          geom: slot.inlineAttribute !== undefined ? undefined : geom,
          name: slot.name,
          attr,
          ver: readAttributeVersion(attr),
        });
      }
    }
    return refs;
  }

  private captureStaticTslSlotTextures(
    plan: CompiledKernelSurfacePlan<TTex> | undefined,
    matRec: Record<string, unknown> | undefined,
  ): readonly (TTex | null | undefined)[] | undefined {
    if (!plan || !matRec || plan.textureSlots.length === 0) return undefined;
    const texs: (TTex | null | undefined)[] = [];
    for (const slot of plan.textureSlots) {
      if (!slot.isViewportDepth) texs.push(this.resolveTslSlotLiveTexture(slot, matRec));
    }
    return texs;
  }

  classifyStaticMaterialEntry(
    entry: RetainedRuntimeMaterialEntry<TTex>,
    matRec?: Record<string, unknown>,
  ): 1 | 2 | 3 {
    if (entry.staticTier !== undefined) return entry.staticTier;
    const plan = entry.tslPlan;
    const needsGeo = Boolean(plan?.customInstAttrBinding || plan?.customVertAttrBinding);
    if (
      entry.hasLocalClip ||
      plan?.usesViewportDepth ||
      (needsGeo && !entry.boundGeom) ||
      entry.texGens.some(({ tex }) => this.isDynamicSubtreeTexture(tex))
    ) {
      entry.staticTier = 3;
      return 3;
    }
    entry.staticTexVers = entry.texGens.map(({ tex, gen }) => ({ tex, ver: tex.version, gen }));
    entry.staticTslSlotTexs = this.captureStaticTslSlotTextures(plan, matRec);
    entry.staticAttrRefs = this.captureStaticCustomAttrRefs(plan, entry.boundGeom);
    const hasRefSlot = Boolean(
      plan?.textureSlots.some((s) => !s.isViewportDepth && s.materialRefProperty !== undefined),
    );
    const tier: 1 | 2 = plan?.requiresPerFrameCpuRepack || hasRefSlot ? 2 : 1;
    entry.staticTier = tier;
    return tier;
  }

  private areStaticAttrRefsListUnchanged(
    refs: RetainedRuntimeMaterialEntry<TTex>['staticAttrRefs'],
  ): boolean {
    if (!refs || refs.length === 0) return true;
    for (let i = 0; i < refs.length; i++) {
      const ref = refs[i] as NonNullable<typeof refs>[0];
      const rawAttrs = (
        ref.geom as
          | { readonly attributes?: Readonly<Record<string, GenericVertexAttributeLike>> }
          | undefined
      )?.attributes;
      const liveAttr = ref.geom
        ? ((rawAttrs ? rawAttrs[ref.name] : ref.geom.getAttribute(ref.name)) as
            | GenericVertexAttributeLike
            | null
            | undefined)
        : ref.attr;
      if (liveAttr !== ref.attr || readAttributeVersion(liveAttr) !== ref.ver) return false;
    }
    return true;
  }

  private areStaticCustomAttrsUnchanged(entry: RetainedRuntimeMaterialEntry<TTex>): boolean {
    return this.areStaticAttrRefsListUnchanged(entry.staticAttrRefs);
  }

  private areStaticTslSlotIdentitiesUnchanged(
    entry: RetainedRuntimeMaterialEntry<TTex>,
    matRec: Record<string, unknown>,
  ): boolean {
    const plan = entry.tslPlan;
    const expected = entry.staticTslSlotTexs;
    if (!plan || !expected) return true;
    let idx = 0;
    for (const slot of plan.textureSlots) {
      if (slot.isViewportDepth) continue;
      if (this.resolveTslSlotLiveTexture(slot, matRec) !== expected[idx++]) return false;
    }
    return idx === expected.length;
  }

  private areStaticMaterialTexturesUnchanged(
    entry: RetainedRuntimeMaterialEntry<TTex>,
    matRec: Record<string, unknown>,
  ): boolean {
    if (!this.areStaticTslSlotIdentitiesUnchanged(entry, matRec)) return false;
    const list = entry.staticTexVers;
    if (!list || list.length === 0) return true;
    for (let i = 0; i < list.length; i++) {
      const item = list[i] as { tex: TTex; ver: number; gen: number };
      if (this.extTex.has(item.tex)) return false;
      if (item.tex.version === item.ver && (this.rTex.has(item.tex) || item.gen === 0)) continue;
      const rt = this.ensureRuntimeTexture(item.tex);
      if (!rt || rt.version !== item.tex.version || rt.gpuGeneration !== item.gen) {
        return false;
      }
      item.ver = item.tex.version;
    }
    return true;
  }

  private areStaticEntryTexturesUnchanged(
    entry: RetainedRuntimeMaterialEntry<TTex>,
    matRec: Record<string, unknown>,
  ): boolean {
    return (
      this.areStaticCustomAttrsUnchanged(entry) &&
      this.areStaticMaterialTexturesUnchanged(entry, matRec)
    );
  }

  classifyStaticSubtreeMaterial(
    mat: TMat,
    geo?: TGeom,
  ): {
    readonly tier: 1 | 2 | 3;
    readonly entries: readonly RetainedRuntimeMaterialEntry<TTex>[];
  } {
    const byVariant = this.rMat.get(mat);
    if (!byVariant || byVariant.size === 0) return { tier: 3, entries: [] };
    const matRec = mat as unknown as Record<string, unknown>;
    const filterByGeo = Boolean(geo && this.hasMaterialCustomAttrBindings(mat));
    const matched: RetainedRuntimeMaterialEntry<TTex>[] = [];
    let maxTier: 1 | 2 | 3 = 1;
    for (const entry of byVariant.values()) {
      if (filterByGeo && entry.boundGeom && entry.boundGeom !== geo) continue;
      const entryTier = this.classifyStaticMaterialEntry(entry, matRec);
      if (entryTier === 3) return { tier: 3, entries: [] };
      if (entryTier === 2) maxTier = 2;
      matched.push(entry);
    }
    if (matched.length === 0) return { tier: 3, entries: [] };
    return { tier: maxTier, entries: maxTier === 2 ? matched : [] };
  }

  isStaticSubtreeMaterialExempt(mat: TMat): boolean {
    return this.classifyStaticSubtreeMaterial(mat).tier === 1;
  }

  checkMonitoredStaticTexture(item: { tex: TTex; ver: number; gen?: number | undefined }): boolean {
    if (item.tex.version === item.ver) return true;
    const rt = this.ensureRuntimeTexture(item.tex);
    if (!rt || (item.gen !== undefined && rt.gpuGeneration !== item.gen)) return false;
    item.ver = item.tex.version;
    return true;
  }

  private collectTier2GroupStaticTextures(
    entry: RetainedRuntimeMaterialEntry<TTex>,
    monitoredTexSet: Set<TTex>,
  ): boolean {
    const hasRefTex = Boolean(
      entry.tslPlan?.textureSlots.some(
        (slot) => !slot.isViewportDepth && slot.materialRefProperty !== undefined,
      ),
    );
    const texVers = entry.staticTexVers;
    if (hasRefTex || !texVers) return true;
    let needsPoll = false;
    for (let j = 0; j < texVers.length; j++) {
      const item = texVers[j] as { tex: TTex; ver: number; gen: number };
      if (this.extTex.has(item.tex) || (!this.rTex.has(item.tex) && item.gen !== 0)) {
        needsPoll = true;
      } else {
        monitoredTexSet.add(item.tex);
      }
    }
    return needsPoll;
  }

  prepareStaticUniformMaterialGroup(
    mat: TMat,
    entries: readonly RetainedRuntimeMaterialEntry<TTex>[],
    attrRefs: RetainedStaticUniformMaterialGroup<TMat, TTex>['attrRefs'],
    monitoredTexSet: Set<TTex>,
  ): RetainedStaticUniformMaterialGroup<TMat, TTex> {
    let needsPerFrameTexSlotPoll = false;
    for (let i = 0; i < entries.length; i++) {
      if (
        this.collectTier2GroupStaticTextures(
          entries[i] as RetainedRuntimeMaterialEntry<TTex>,
          monitoredTexSet,
        )
      ) {
        needsPerFrameTexSlotPoll = true;
      }
    }
    return {
      mat,
      entries,
      attrRefs,
      appliedPackGen: -1,
      matCommitGen: -1,
      matState: this.getOrCreateMatSyncState(mat),
      needsPerFrameTexSlotPoll,
      requiresRepack: entries[0]?.tslPlan?.requiresPerFrameCpuRepack === true,
    };
  }

  private validateStaticTier2MaterialForEpoch(
    mat: TMat,
    sampleEntry: RetainedRuntimeMaterialEntry<TTex>,
    sceneEnvIntensity: number,
    preState?: RetainedMatSyncState,
    skipTexSlotPoll = false,
  ): RetainedMatSyncState | undefined {
    const state = preState ?? this.getOrCreateMatSyncState(mat);
    if (
      state.staticCheckedEpoch === this.epoch &&
      state.staticCheckedVer === mat.version &&
      state.staticCheckedEnvInt === sceneEnvIntensity
    ) {
      return state.staticCheckedOk ? state : undefined;
    }
    const matRec = mat as unknown as Record<string, unknown>;
    const plan = sampleEntry.tslPlan;
    const texOk =
      skipTexSlotPoll && this.extTex.size === 0
        ? true
        : this.areStaticMaterialTexturesUnchanged(sampleEntry, matRec);
    const ok =
      !sampleEntry.disposed &&
      sampleEntry.version === mat.version &&
      sampleEntry.lastEnvIntensity === sceneEnvIntensity &&
      plan !== undefined &&
      texOk;
    state.staticCheckedEpoch = this.epoch;
    state.staticCheckedVer = mat.version;
    state.staticCheckedEnvInt = sceneEnvIntensity;
    state.staticCheckedOk = ok;
    if (!ok || !plan) return undefined;
    if (plan.requiresPerFrameCpuRepack) {
      this.evaluatePackedExtraForEpoch(mat, matRec, plan, state);
    }
    return state;
  }

  private applyUniformGroupEntries(
    group: RetainedStaticUniformMaterialGroup<TMat, TTex>,
    sceneEnvIntensity: number,
    state: RetainedMatSyncState,
    targetPackGen: number,
  ): boolean {
    const matRec = group.mat as unknown as Record<string, unknown>;
    for (let i = 0; i < group.entries.length; i++) {
      const entry = group.entries[i] as RetainedRuntimeMaterialEntry<TTex>;
      if (
        entry.disposed ||
        entry.version !== group.mat.version ||
        entry.lastEnvIntensity !== sceneEnvIntensity ||
        !entry.tslPlan
      ) {
        return false;
      }
      if (entry.tslPlan.requiresPerFrameCpuRepack) {
        this.syncMaterialExtraParams(group.mat, matRec, entry, entry.tslPlan, false, state);
      }
      entry.lastCheckedFrame = this.epoch;
    }
    group.appliedPackGen = targetPackGen;
    group.matCommitGen = state.commitGen;
    return true;
  }

  refreshUniformOnlyStaticMaterialGroup(
    group: RetainedStaticUniformMaterialGroup<TMat, TTex>,
    sceneEnvIntensity: number,
  ): boolean {
    const first = group.entries[0];
    if (!first) return false;
    let ms = group.matState;
    if (!ms) {
      ms = this.getOrCreateMatSyncState(group.mat);
      group.matState = ms;
    }
    const plan = first.tslPlan;
    if (
      ms.staticCheckedEpoch === this.epoch &&
      ms.staticCheckedVer === group.mat.version &&
      ms.staticCheckedEnvInt === sceneEnvIntensity
    ) {
      if (!ms.staticCheckedOk) return false;
      const fastGen = plan?.requiresPerFrameCpuRepack ? ms.packedGen : 0;
      if (
        group.attrRefs.length === 0 &&
        group.matCommitGen === ms.commitGen &&
        group.appliedPackGen === fastGen
      ) {
        return true;
      }
    }
    const state = this.validateStaticTier2MaterialForEpoch(
      group.mat,
      first,
      sceneEnvIntensity,
      ms,
      group.needsPerFrameTexSlotPoll === false,
    );
    if (
      !state ||
      (group.attrRefs.length > 0 && !this.areStaticAttrRefsListUnchanged(group.attrRefs))
    ) {
      return false;
    }
    const targetPackGen = plan?.requiresPerFrameCpuRepack ? state.packedGen : 0;
    if (group.matCommitGen === state.commitGen && group.appliedPackGen === targetPackGen) {
      return true;
    }
    return this.applyUniformGroupEntries(group, sceneEnvIntensity, state, targetPackGen);
  }

  refreshUniformOnlySubtreeMaterial(
    mat: TMat,
    entry: RetainedRuntimeMaterialEntry<TTex>,
    sceneEnvIntensity: number,
  ): boolean {
    if (
      !entry.disposed &&
      entry.lastCheckedFrame === this.epoch &&
      entry.version === mat.version &&
      entry.lastEnvIntensity === sceneEnvIntensity
    ) {
      return true;
    }
    const matRec = mat as unknown as Record<string, unknown>;
    if (
      entry.disposed ||
      entry.version !== mat.version ||
      entry.lastEnvIntensity !== sceneEnvIntensity ||
      !entry.tslPlan ||
      !this.areStaticEntryTexturesUnchanged(entry, matRec)
    ) {
      return false;
    }
    if (entry.tslPlan.requiresPerFrameCpuRepack) {
      this.syncMaterialExtraParams(mat, matRec, entry, entry.tslPlan);
    }
    entry.lastCheckedFrame = this.epoch;
    return true;
  }

  private hasNonStandardGeometryAttrs(geom: TGeom): boolean {
    const cached = this.geoCustomAttrCache.get(geom);
    if (cached && cached.epoch === this.epoch) return cached.hasCustom;
    let count = 0;
    let hasCustom = false;
    for (const name in geom.attributes) {
      count += 1;
      if (
        !hasCustom &&
        name !== 'position' &&
        name !== 'normal' &&
        name !== 'tangent' &&
        name !== 'uv' &&
        name !== 'uv1' &&
        name !== 'uv2' &&
        name !== 'uv3' &&
        name !== 'uv4' &&
        name !== 'uv5' &&
        name !== 'uv6' &&
        name !== 'uv7' &&
        name !== 'color' &&
        name !== 'skinIndex' &&
        name !== 'skinWeight'
      ) {
        hasCustom = true;
      }
    }
    this.geoCustomAttrCache.set(geom, { epoch: this.epoch, count, hasCustom });
    return hasCustom;
  }

  private doesMaterialUseGeometryAttrs(
    mat: TMat,
    matRec: Record<string, unknown>,
    topology: KernelPrimitiveTopology,
    geom?: TGeom,
  ): boolean {
    if (
      topology !== 'triangle-list' ||
      !geom ||
      !this.hooks?.surfaceCompiler ||
      !this.hasNonStandardGeometryAttrs(geom)
    ) {
      return false;
    }
    const cached = this.matUsesGeoAttrs.get(mat);
    if (
      cached &&
      cached.ver === mat.version &&
      doesMaterialTslRootSnapshotMatch(matRec, cached.roots)
    ) {
      return cached.uses;
    }
    const plan = this.hooks.surfaceCompiler.compileMaterial(
      matRec,
      geom as unknown as Record<string, unknown>,
    )?.kernelPlan;
    const uses = Boolean(plan?.customInstAttrBinding || plan?.customVertAttrBinding);
    this.matUsesGeoAttrs.set(mat, {
      ver: mat.version,
      uses,
      roots: captureMaterialTslRootSnapshot(matRec),
    });
    return uses;
  }

  private isCleanStaticMaterial(mat: TMat): boolean {
    if (this.hooks?.getStaticMaterialMeta) {
      const meta = this.hooks.getStaticMaterialMeta(mat);
      return Boolean(meta?.isStatic && !meta.dirty);
    }
    return Boolean(this.hooks?.isStaticMaterial?.(mat));
  }

  private clearEntryStaticCache(entry: RetainedRuntimeMaterialEntry<TTex>): void {
    entry.staticTier = undefined;
    entry.staticTexVers = undefined;
    entry.staticTslSlotTexs = undefined;
    entry.staticAttrRefs = undefined;
  }

  private finalizeDirtyStaticMaterial(
    mat: TMat,
    entry: RetainedRuntimeMaterialEntry<TTex> | undefined,
  ): void {
    if (!entry || !this.hooks?.clearStaticMaterialDirty) return;
    const meta = this.hooks.getStaticMaterialMeta?.(mat);
    if (meta?.isStatic && meta.dirty) {
      this.clearEntryStaticCache(entry);
      this.hooks.clearStaticMaterialDirty(mat);
    }
  }

  private tryStaticMaterialFastPath(
    existing: RetainedRuntimeMaterialEntry<TTex> | undefined,
    mat: TMat,
    geom?: TGeom,
  ): boolean {
    if (!existing || existing.version !== mat.version) return false;
    if (existing.hasCustomAttrs && geom !== undefined && existing.boundGeom !== geom) {
      return false;
    }
    if (!this.isCleanStaticMaterial(mat)) return false;
    const matRec = mat as unknown as Record<string, unknown>;
    const tier = this.classifyStaticMaterialEntry(existing, matRec);
    if (tier === 3 || !this.areStaticCustomAttrsUnchanged(existing)) return false;
    const state = this.getOrCreateMatSyncState(mat);
    const envInt = existing.lastEnvIntensity ?? NaN;
    if (
      state.staticCheckedEpoch === this.epoch &&
      state.staticCheckedVer === mat.version &&
      Object.is(state.staticCheckedEnvInt, envInt)
    ) {
      if (!state.staticCheckedOk) return false;
    } else {
      const ok = this.areStaticMaterialTexturesUnchanged(existing, matRec);
      state.staticCheckedEpoch = this.epoch;
      state.staticCheckedVer = mat.version;
      state.staticCheckedEnvInt = envInt;
      state.staticCheckedOk = ok;
      if (!ok) return false;
      this.hooks?.auditStaticMaterial?.(mat);
    }
    if (existing.lastCheckedFrame !== this.epoch) {
      if (tier === 2 && existing.tslPlan?.requiresPerFrameCpuRepack) {
        this.syncMaterialExtraParams(mat, matRec, existing, existing.tslPlan);
      }
      existing.lastCheckedFrame = this.epoch;
    }
    return true;
  }

  private auditStrictMaterialSlots(
    existing: RetainedRuntimeMaterialEntry<TTex> | undefined,
    mat: TMat,
    matRec: Record<string, unknown>,
  ): void {
    if (!existing || existing.version !== mat.version || !this.hooks?.isStrictMaterialAudit?.()) {
      return;
    }
    for (const [prop] of MATERIAL_EXTENDED_TEXTURE_SLOTS) {
      if (matRec[prop] && !existing.boundProps.includes(prop)) {
        this.hooks.reportMaterialAuditViolation?.(
          `${mat.uuid}:${prop}`,
          `Material "${mat.name || mat.uuid}" added "${prop}" without needsUpdate`,
        );
      }
    }
  }

  private isSameEpochMaterialHit(
    existing: RetainedRuntimeMaterialEntry<TTex> | undefined,
    mat: TMat,
    options: EnsureRetainedMaterialOptions<TGeom>,
  ): boolean {
    if (
      !existing ||
      existing.lastCheckedFrame !== this.epoch ||
      existing.version !== mat.version ||
      this.hooks?.getStaticMaterialMeta?.(mat)?.dirty === true
    ) {
      return false;
    }
    if (
      existing.lastEnvIntensity !== (options.sceneEnvironmentIntensity ?? 1) ||
      options.opaqueDepthTextureId !== undefined
    ) {
      return false;
    }
    const plan = existing.tslPlan;
    if (
      (plan?.customInstAttrBinding || plan?.customVertAttrBinding) &&
      (!options.geometry || existing.boundGeom !== options.geometry)
    ) {
      return false;
    }
    if (plan?.usesViewportDepth) this.usedViewportDepthThisFrame = true;
    return true;
  }

  private resolveMaterialLocalClipping(
    matRec: Record<string, unknown>,
    optClip?: LocalClippingSpec,
  ): LocalClippingSpec | undefined {
    if (optClip && optClip.planes.length > 0) return optClip;
    const rawPlanes = matRec.clippingPlanes as
      | readonly { normal: { x: number; y: number; z: number }; constant: number }[]
      | null
      | undefined;
    if (!Array.isArray(rawPlanes) || rawPlanes.length === 0) return undefined;
    return {
      planes: rawPlanes.map((p) => [p.normal.x, p.normal.y, p.normal.z, p.constant] as const),
      intersection: matRec.clipIntersection === true,
      clipShadows: matRec.clipShadows === true,
    };
  }

  private buildMaterialVariantKey(
    mat: TMat,
    matRec: Record<string, unknown>,
    skinned: boolean,
    topology: KernelPrimitiveTopology,
    mirrored: boolean,
    missingNormals: boolean,
    options: EnsureRetainedMaterialOptions<TGeom>,
    localClip: LocalClippingSpec | undefined,
  ): string {
    const geom = options.geometry;
    const hasUv1 = Boolean(geom?.getAttribute('uv1'));
    const geoScope =
      geom && this.doesMaterialUseGeometryAttrs(mat, matRec, topology, geom) ? `:${geom.uuid}` : '';
    return `${skinned ? 1 : 0}:${topology}:${mirrored ? 1 : 0}:${options.cullOverride ?? 'auto'}:${options.preserveOpaqueAlpha ? 1 : 0}:${missingNormals ? 1 : 0}:${hasUv1 ? 1 : 0}${geoScope}${localClip ? ':lc' : ''}`;
  }

  ensureRuntimeMaterial(
    mat: TMat,
    options: EnsureRetainedMaterialOptions<TGeom> = {},
  ): RetainedRuntimeMaterialEntry<TTex> | undefined {
    if (!this.kt) return undefined;
    const skinned = options.skinned === true;
    const topology = options.topology ?? 'triangle-list';
    const mirrored = options.mirrored === true;
    const geom = options.geometry;
    const matRec = mat as unknown as Record<string, unknown>;
    const localClip = this.resolveMaterialLocalClipping(matRec, options.localClipping);
    const missingNormals =
      topology === 'triangle-list' && Boolean(geom && !geom.getAttribute('normal'));
    const variantKey = this.buildMaterialVariantKey(
      mat,
      matRec,
      skinned,
      topology,
      mirrored,
      missingNormals,
      options,
      localClip,
    );
    const byVariant = this.rMat.get(mat);
    const existing = byVariant?.get(variantKey);
    const canFastReuse = !localClip && !existing?.hasLocalClip;
    if (canFastReuse && this.isSameEpochMaterialHit(existing, mat, options)) {
      return existing as RetainedRuntimeMaterialEntry<TTex>;
    }
    if (canFastReuse && this.tryStaticMaterialFastPath(existing, mat, geom)) {
      return existing as RetainedRuntimeMaterialEntry<TTex>;
    }
    this.auditStrictMaterialSlots(existing, mat, matRec);
    if (canFastReuse && this.tryFastReuseUnchangedMaterial(existing, mat, matRec, options)) {
      return existing as RetainedRuntimeMaterialEntry<TTex>;
    }
    return this.evaluateAndCommitMaterial(
      mat,
      matRec,
      variantKey,
      byVariant,
      existing,
      skinned,
      topology,
      mirrored,
      missingNormals,
      options,
      localClip,
    );
  }

  private resolveCachedStandardTextureFast(
    tex: TTex,
    cachedRt: RetainedRuntimeTextureEntry | undefined,
  ): RetainedRuntimeTextureEntry | undefined {
    if (cachedRt && !cachedRt.disposed) {
      if (cachedRt.lastCheckedFrame === this.epoch) return cachedRt;
      if (this.isUnchangedStandardTextureFast(tex, cachedRt)) {
        cachedRt.lastCheckedFrame = this.epoch;
        return cachedRt;
      }
    }
    return this.ensureRuntimeTexture(tex);
  }

  private doStandardTextureSnapshotsMatch(
    existing: RetainedRuntimeMaterialEntry<TTex>,
    matRec: Record<string, unknown>,
  ): boolean {
    const expectedMask = existing.stdSlotMask;
    const snaps = existing.stdTexSnap;
    if (expectedMask === undefined || snaps === undefined) return false;
    const strictAudit = this.hooks?.isStrictMaterialAudit?.() === true;
    const snapLen = snaps.length;
    if (
      !strictAudit &&
      snapLen === 0 &&
      expectedMask === 0 &&
      isZeroStandardTextureRecord(matRec)
    ) {
      return true;
    }
    const liveMask = strictAudit
      ? computeStandardTextureSlotMask(matRec)
      : computeFastStandardTextureSlotMask(matRec, expectedMask);
    if (liveMask !== expectedMask) return false;
    const epoch = this.epoch;
    for (let i = 0; i < snapLen; i++) {
      const snap = snaps[i] as StandardTextureSlotSnapshot<TTex, RetainedRuntimeTextureEntry>;
      if (matRec[snap.prop] !== snap.tex) return false;
      const cachedRt = snap.rt;
      if (cachedRt !== undefined && !cachedRt.disposed && cachedRt.lastCheckedFrame === epoch) {
        if (
          !doesStandardTextureSlotMatch(snap.tex, cachedRt.gpuGeneration, cachedRt.samplerKey, snap)
        ) {
          return false;
        }
      } else if (!this.doesSlowStandardTextureSnapMatch(snap)) {
        return false;
      }
    }
    return true;
  }

  private isUnuploadedPendingTexture(tex: TTex, gen: number, cachedRt: unknown): boolean {
    return gen === 0 && cachedRt === undefined && !this.rTex.has(tex) && !this.extTex.has(tex);
  }

  private doesSlowStandardTextureSnapMatch(
    snap: StandardTextureSlotSnapshot<TTex, RetainedRuntimeTextureEntry>,
  ): boolean {
    const cachedRt = snap.rt;
    if (
      (snap.tex.version ?? -1) === snap.texVer &&
      this.isUnuploadedPendingTexture(snap.tex, snap.gen, cachedRt)
    ) {
      return doesStandardTextureSlotMatch(snap.tex, 0, this.ensureSampler(snap.tex).key, snap);
    }
    const rt = this.resolveCachedStandardTextureFast(snap.tex, cachedRt);
    if (!rt) return false;
    if (cachedRt === undefined) (snap as { rt?: RetainedRuntimeTextureEntry }).rt = rt;
    return doesStandardTextureSlotMatch(snap.tex, rt.gpuGeneration, rt.samplerKey, snap);
  }

  private doCustomAttrBuffersMatch(
    existing: RetainedRuntimeMaterialEntry<TTex>,
    plan: CompiledKernelSurfacePlan<TTex>,
    geom?: TGeom,
  ): boolean {
    if (
      existing.boundGeom === geom &&
      existing.customAttrFastRefs !== undefined &&
      this.areStaticAttrRefsListUnchanged(existing.customAttrFastRefs)
    ) {
      return true;
    }
    const prevIds = existing.customBufIds;
    let idx = 0;
    if (plan.customInstAttrBinding) {
      if (this.ensureCustomAttrBuffer(geom, plan.customInstAttrBinding) !== prevIds?.[idx++]) {
        return false;
      }
    }
    if (plan.customVertAttrBinding) {
      if (this.ensureCustomAttrBuffer(geom, plan.customVertAttrBinding) !== prevIds?.[idx++]) {
        return false;
      }
    }
    if (idx !== (prevIds?.length ?? 0)) return false;
    existing.customAttrFastRefs = this.captureStaticCustomAttrRefs(plan, geom);
    return true;
  }

  private getOrCreateMatSyncState(mat: TMat) {
    let state = this.matSyncState.get(mat);
    if (!state) {
      state = {
        commitGen: 1,
        validCommitGen: 0,
        validatedEpoch: -1,
        ver: -1,
        envInt: NaN,
        depthId: undefined,
        shaderKey: undefined,
        packedEpoch: -1,
        packedGen: 0,
        packedShaderKey: undefined,
        packedExtra: new Float32Array(16),
        staticCheckedEpoch: -1,
        staticCheckedOk: false,
        staticCheckedVer: -1,
        staticCheckedEnvInt: NaN,
      };
      this.matSyncState.set(mat, state);
    }
    return state;
  }

  private getOrCreateUniformNodeSnap(node: object): TrackedUniformValueSnapshot {
    let snap = this.uniformNodeTrackers.get(node);
    if (!snap) {
      snap = createEmptyUniformValueSnapshot();
      this.uniformNodeTrackers.set(node, snap);
    }
    return snap;
  }

  private pollUniformNodesChanged(nodes: readonly object[], state: RetainedMatSyncState): boolean {
    if (nodes.length === 0) return false;
    let snaps = state.uniformNodeSnaps;
    if (!snaps || snaps.length !== nodes.length) {
      snaps = nodes.map((n) => this.getOrCreateUniformNodeSnap(n));
      state.uniformNodeSnaps = snaps;
    }
    const epoch = this.epoch;
    let changed = false;
    for (let i = 0; i < nodes.length; i++) {
      const snap = snaps[i] as TrackedUniformValueSnapshot;
      if (snap.polledEpoch === epoch) {
        if (snap.changedEpoch === epoch) changed = true;
        continue;
      }
      snap.polledEpoch = epoch;
      const node = nodes[i] as { value?: unknown };
      if (pollUniformValueSnapshotChanged(snap, node.value)) {
        snap.changedEpoch = epoch;
        changed = true;
      }
    }
    return changed;
  }

  private pollTexAuxInputsChanged(
    matRec: Record<string, unknown>,
    texAux: CompiledUniformTrackSpec['texAuxReaders'],
    state: RetainedMatSyncState,
  ): boolean {
    if (texAux.length === 0) return false;
    let changed = false;
    let snaps = state.texAuxSnaps;
    if (!snaps || snaps.length !== texAux.length) {
      snaps = Array.from({ length: texAux.length }, () => createEmptyTexAuxSnapshot());
      state.texAuxSnaps = snaps;
      changed = true;
    }
    for (let i = 0; i < texAux.length; i++) {
      const read = texAux[i] as (m: Record<string, unknown>) => unknown;
      if (pollTexAuxSnapshotChanged(snaps[i] as TrackedTexAuxSnapshot, read(matRec))) {
        changed = true;
      }
    }
    return changed;
  }

  private pollMatRefInputsChanged(
    matRec: Record<string, unknown>,
    matRefs: CompiledUniformTrackSpec['matRefReaders'],
    state: RetainedMatSyncState,
  ): boolean {
    if (matRefs.length === 0) return false;
    let changed = false;
    let snaps = state.matRefSnaps;
    if (!snaps || snaps.length !== matRefs.length) {
      snaps = Array.from({ length: matRefs.length }, () => createEmptyUniformValueSnapshot());
      state.matRefSnaps = snaps;
      changed = true;
    }
    for (let i = 0; i < matRefs.length; i++) {
      const read = matRefs[i] as (m: Record<string, unknown>) => unknown;
      if (pollUniformValueSnapshotChanged(snaps[i] as TrackedUniformValueSnapshot, read(matRec))) {
        changed = true;
      }
    }
    return changed;
  }

  private pollTrackedExtraInputsChanged(
    matRec: Record<string, unknown>,
    spec: CompiledUniformTrackSpec,
    state: RetainedMatSyncState,
  ): boolean {
    let changed =
      spec.uniformNodes.length > 0 && this.pollUniformNodesChanged(spec.uniformNodes, state);
    if (
      spec.texAuxReaders.length > 0 &&
      this.pollTexAuxInputsChanged(matRec, spec.texAuxReaders, state)
    ) {
      changed = true;
    }
    if (
      spec.matRefReaders.length > 0 &&
      this.pollMatRefInputsChanged(matRec, spec.matRefReaders, state)
    ) {
      changed = true;
    }
    return changed;
  }

  private repackAndDiffExtraParams(
    matRec: Record<string, unknown>,
    plan: CompiledKernelSurfacePlan<TTex>,
    state: RetainedMatSyncState,
  ): Float32Array {
    const minLen = Math.max(4, plan.extraVec4Count * 4);
    if (this.extraPackScratch.length < minLen) {
      this.extraPackScratch = new Float32Array(Math.max(16, minLen));
    }
    const next = plan.packExtraUniforms(matRec, this.extraPackScratch);
    let changed =
      state.packedGen === 0 ||
      state.packedShaderKey !== plan.shaderKey ||
      state.packedExtra.length !== next.length;
    if (!changed) {
      for (let i = 0; i < next.length; i++) {
        if (!Object.is(state.packedExtra[i], next[i])) {
          changed = true;
          break;
        }
      }
    }
    if (changed) {
      if (state.packedExtra.length !== next.length) {
        state.packedExtra = new Float32Array(next.length);
      }
      state.packedExtra.set(next);
      state.packedGen += 1;
    }
    state.packedEpoch = this.epoch;
    state.packedShaderKey = plan.shaderKey;
    return state.packedExtra;
  }

  private evaluatePackedExtraForEpoch(
    mat: TMat,
    matRec: Record<string, unknown>,
    plan: CompiledKernelSurfacePlan<TTex>,
    preState?: RetainedMatSyncState,
  ): Float32Array {
    const state = preState ?? this.getOrCreateMatSyncState(mat);
    if (state.packedEpoch === this.epoch && state.packedShaderKey === plan.shaderKey) {
      return state.packedExtra;
    }
    const trackSpec = plan.uniformTrackSpec;
    if (trackSpec?.allTrackable) {
      if (state.packedShaderKey !== plan.shaderKey) {
        state.uniformNodeSnaps = undefined;
        state.texAuxSnaps = undefined;
        state.matRefSnaps = undefined;
      }
      const inputsChanged = this.pollTrackedExtraInputsChanged(matRec, trackSpec, state);
      if (!inputsChanged && state.packedGen > 0 && state.packedShaderKey === plan.shaderKey) {
        state.packedEpoch = this.epoch;
        return state.packedExtra;
      }
    }
    return this.repackAndDiffExtraParams(matRec, plan, state);
  }

  private syncMaterialExtraParams(
    mat: TMat,
    matRec: Record<string, unknown>,
    existing: RetainedRuntimeMaterialEntry<TTex>,
    plan: CompiledKernelSurfacePlan<TTex>,
    forceUpload = false,
    preState?: RetainedMatSyncState,
  ): void {
    if (!this.kt?.updateMaterialExtraParams) return;
    const state = preState ?? existing.matState ?? this.getOrCreateMatSyncState(mat);
    const packed = this.evaluatePackedExtraForEpoch(mat, matRec, plan, state);
    const packedGen = state.packedGen;
    if (!forceUpload && existing.appliedPackGen === packedGen) return;
    const prev = existing.extraScratch;
    let same = !forceUpload && prev !== undefined && prev.length === packed.length;
    if (same && prev) {
      for (let i = 0; i < packed.length; i++) {
        if (!Object.is(prev[i], packed[i])) {
          same = false;
          break;
        }
      }
    }
    existing.appliedPackGen = packedGen;
    if (same) return;
    const copy = prev && prev.length === packed.length ? prev : new Float32Array(packed.length);
    copy.set(packed);
    existing.extraScratch = copy;
    this.kt.updateMaterialExtraParams(existing.key, copy);
  }

  private doTslTexturesOnlyMatch(
    existing: RetainedRuntimeMaterialEntry<TTex>,
    plan: CompiledKernelSurfacePlan<TTex>,
    matRec: Record<string, unknown>,
    options: EnsureRetainedMaterialOptions<TGeom>,
  ): boolean {
    const resolvedDepth =
      options.opaqueDepthTextureId ??
      (plan.usesViewportDepth ? this.hooks?.opaqueDepthProvider?.() : undefined);
    if (plan.usesViewportDepth) this.usedViewportDepthThisFrame = true;
    if (resolvedDepth !== existing.lastOpaqueDepthId) return false;
    const prevTslGens = existing.tslTexGens ?? existing.texGens;
    let texIdx = 0;
    for (const slot of plan.textureSlots) {
      if (slot.isViewportDepth) continue;
      const prev = prevTslGens[texIdx] as
        | { tex: TTex; gen: number; ver?: number; rt?: RetainedRuntimeTextureEntry }
        | undefined;
      const step = this.matchSingleTslTextureSlot(existing, slot, texIdx, prev, matRec);
      if (step < 0) return false;
      texIdx += step;
    }
    return texIdx === prevTslGens.length;
  }

  private matchSingleTslTextureSlot(
    existing: RetainedRuntimeMaterialEntry<TTex>,
    slot: CompiledKernelSurfacePlan<TTex>['textureSlots'][number],
    texIdx: number,
    prev: { tex: TTex; gen: number; ver?: number; rt?: RetainedRuntimeTextureEntry } | undefined,
    matRec: Record<string, unknown>,
  ): -1 | 0 | 1 {
    const liveTex = this.resolveTslSlotLiveTexture(slot, matRec);
    if (
      liveTex &&
      prev?.tex === liveTex &&
      prev.ver === liveTex.version &&
      this.isUnuploadedPendingTexture(liveTex, prev.gen, prev.rt)
    ) {
      return existing.tslSamplerKeys?.[texIdx] === this.ensureSampler(liveTex).key ? 1 : -1;
    }
    const rt =
      liveTex && prev?.tex === liveTex
        ? this.resolveCachedStandardTextureFast(liveTex, prev.rt)
        : this.ensureRuntimeTexture(liveTex);
    if (!rt || !liveTex) return prev && prev.tex === liveTex ? -1 : 0;
    if (
      !prev ||
      prev.tex !== liveTex ||
      prev.gen !== rt.gpuGeneration ||
      existing.tslSamplerKeys?.[texIdx] !== rt.samplerKey
    ) {
      return -1;
    }
    return 1;
  }

  private isSharedMaterialEpochValidated(
    existing: RetainedRuntimeMaterialEntry<TTex>,
    mat: TMat,
    sceneEnv: number,
    options: EnsureRetainedMaterialOptions<TGeom>,
  ): boolean {
    const state = existing.matState ?? this.getOrCreateMatSyncState(mat);
    return (
      state.validatedEpoch === this.epoch &&
      state.ver === mat.version &&
      state.envInt === sceneEnv &&
      state.depthId === options.opaqueDepthTextureId &&
      state.shaderKey === existing.tslPlan?.shaderKey &&
      existing.matCommitGen !== undefined &&
      existing.matCommitGen === state.validCommitGen
    );
  }

  private isExtraParamsCurrentForEpoch(
    existing: RetainedRuntimeMaterialEntry<TTex>,
    state: RetainedMatSyncState,
    shaderKey: string,
  ): boolean {
    return (
      state.packedEpoch === this.epoch &&
      state.packedShaderKey === shaderKey &&
      existing.appliedPackGen === state.packedGen
    );
  }

  private finalizeFastMaterialReuse(
    existing: RetainedRuntimeMaterialEntry<TTex>,
    mat: TMat,
    matRec: Record<string, unknown>,
    sceneEnv: number,
    options: EnsureRetainedMaterialOptions<TGeom>,
    recordValidatedState: boolean,
  ): boolean {
    let state = existing.matState;
    if (!state) {
      state = this.getOrCreateMatSyncState(mat);
      existing.matState = state;
    }
    const plan = existing.tslPlan;
    if (plan) {
      if (plan.usesViewportDepth) this.usedViewportDepthThisFrame = true;
      if (existing.hasCustomAttrs) {
        if (!this.doCustomAttrBuffersMatch(existing, plan, options.geometry)) return false;
        if (options.geometry) existing.boundGeom = options.geometry;
      }
      if (
        plan.requiresPerFrameCpuRepack &&
        !this.isExtraParamsCurrentForEpoch(existing, state, plan.shaderKey)
      ) {
        this.syncMaterialExtraParams(mat, matRec, existing, plan, false, state);
      }
    }
    if (recordValidatedState) {
      existing.matCommitGen = state.commitGen;
      state.validatedEpoch = this.epoch;
      state.ver = mat.version;
      state.envInt = sceneEnv;
      state.depthId = options.opaqueDepthTextureId;
      state.shaderKey = plan?.shaderKey;
      state.validCommitGen = state.commitGen;
      this.finalizeDirtyStaticMaterial(mat, existing);
    }
    existing.lastCheckedFrame = this.epoch;
    existing.lastEnvIntensity = sceneEnv;
    return true;
  }

  private tryFastReuseUnchangedMaterial(
    existing: RetainedRuntimeMaterialEntry<TTex> | undefined,
    mat: TMat,
    matRec: Record<string, unknown>,
    options: EnsureRetainedMaterialOptions<TGeom>,
  ): boolean {
    if (!existing || existing.version !== mat.version || !existing.propSnap) return false;
    const sceneEnv = options.sceneEnvironmentIntensity ?? 1;
    if (
      existing.matState?.validatedEpoch === this.epoch &&
      this.isSharedMaterialEpochValidated(existing, mat, sceneEnv, options)
    ) {
      return this.finalizeFastMaterialReuse(existing, mat, matRec, sceneEnv, options, false);
    }
    if (!doesMaterialTslRootSnapshotMatch(matRec, existing.tslRootSnap)) return false;
    const envIntensity = resolveEffectiveEnvMapIntensity(matRec);
    if (!doesMaterialPropertySnapshotMatchFast(mat, matRec, envIntensity, existing.propSnap)) {
      return false;
    }
    if (!this.doStandardTextureSnapshotsMatch(existing, matRec)) return false;
    const plan = existing.tslPlan;
    if (plan) {
      if (!this.doTslTexturesOnlyMatch(existing, plan, matRec, options)) return false;
    } else if (options.opaqueDepthTextureId !== existing.lastOpaqueDepthId) {
      return false;
    }
    return this.finalizeFastMaterialReuse(existing, mat, matRec, sceneEnv, options, true);
  }

  private canReuseMaterialInSameEpoch(
    existing: RetainedRuntimeMaterialEntry<TTex>,
    mat: TMat,
    geom: TGeom,
    sceneEnvIntensity: number,
    staticMeta: { isStatic: boolean; dirty: boolean } | undefined,
  ): boolean {
    return (
      existing.lastCheckedFrame === this.epoch &&
      existing.version === mat.version &&
      existing.lastEnvIntensity === sceneEnvIntensity &&
      (!existing.hasCustomAttrs || existing.boundGeom === geom) &&
      staticMeta?.dirty !== true
    );
  }

  revalidateRuntimeMaterial(
    mat: TMat,
    existing: RetainedRuntimeMaterialEntry<TTex>,
    geom: TGeom,
    sceneEnvIntensity: number,
    preserveOpaqueAlpha: boolean,
  ): RetainedRuntimeMaterialEntry<TTex> | undefined {
    if (
      existing.disposed ||
      existing.hasLocalClip ||
      Boolean(existing.preserveOpaqueAlpha) !== preserveOpaqueAlpha
    ) {
      return undefined;
    }
    const hooks = this.hooks;
    const staticMeta = hooks?.getStaticMaterialMeta?.(mat);
    if (
      existing.lastCheckedFrame === this.epoch &&
      this.canReuseMaterialInSameEpoch(existing, mat, geom, sceneEnvIntensity, staticMeta)
    ) {
      if (existing.tslPlan?.usesViewportDepth) this.usedViewportDepthThisFrame = true;
      return existing;
    }
    const checkStatic =
      hooks?.getStaticMaterialMeta !== undefined
        ? staticMeta?.isStatic && !staticMeta.dirty
        : hooks?.isStaticMaterial !== undefined;
    if (checkStatic && this.tryStaticMaterialFastPath(existing, mat, geom)) {
      existing.lastEnvIntensity = sceneEnvIntensity;
      return existing;
    }
    const matRec = mat as unknown as Record<string, unknown>;
    if (hooks?.isStrictMaterialAudit?.()) this.auditStrictMaterialSlots(existing, mat, matRec);
    const opts = this.revalOpts;
    opts.geometry = geom;
    opts.sceneEnvironmentIntensity = sceneEnvIntensity;
    opts.preserveOpaqueAlpha = preserveOpaqueAlpha;
    const reused = this.tryFastReuseUnchangedMaterial(existing, mat, matRec, opts);
    opts.geometry = undefined;
    return reused ? existing : undefined;
  }

  private didMaterialBindingsChange(
    existing: RetainedRuntimeMaterialEntry<TTex> | undefined,
    texGens: readonly { tex: TTex; gen: number }[],
    nextBufs: readonly (BufferId | undefined)[] | undefined,
  ): boolean {
    if (!existing) return false;
    const prevBufs = existing.customBufIds ?? [];
    const curBufs = nextBufs ?? [];
    if (prevBufs.length !== curBufs.length || prevBufs.some((id, idx) => id !== curBufs[idx])) {
      return true;
    }
    return (
      existing.texGens.length !== texGens.length ||
      existing.texGens.some(
        (entry, idx) => entry.tex !== texGens[idx]?.tex || entry.gen !== texGens[idx]?.gen,
      )
    );
  }

  private evaluateAndCommitMaterial(
    mat: TMat,
    matRec: Record<string, unknown>,
    variantKey: string,
    byVariant: Map<string, RetainedRuntimeMaterialEntry<TTex>> | undefined,
    existing: RetainedRuntimeMaterialEntry<TTex> | undefined,
    skinned: boolean,
    topology: KernelPrimitiveTopology,
    mirrored: boolean,
    missingNormals: boolean,
    options: EnsureRetainedMaterialOptions<TGeom>,
    localClip?: LocalClippingSpec,
  ): RetainedRuntimeMaterialEntry<TTex> | undefined {
    const kt = this.kt as KernelAssetBridgeTarget;
    const blend = resolveMaterialBlendState(mat, options.preserveOpaqueAlpha === true);
    const stencil = resolveMaterialStencilState(mat);
    const flags = classifyMaterialSurface(
      mat,
      matRec,
      blend.usesBlending,
      mirrored,
      options.cullOverride,
    );
    const shadowCull = resolveShadowCullMode(mat, mirrored);
    const depthCompare = resolveDepthCompareFunction(mat.depthFunc);
    const envIntensity = resolveEffectiveEnvMapIntensity(matRec);
    const tslCompiled =
      topology === 'triangle-list'
        ? this.hooks?.surfaceCompiler?.compileMaterial(
            matRec,
            options.geometry as unknown as Record<string, unknown> | undefined,
          )
        : undefined;
    const plan = tslCompiled?.kernelPlan;
    const stdTex = this.collectStandardTextures(matRec, flags, options.geometry);
    const tslBind = plan
      ? this.resolveTslBindings(matRec, plan, options.opaqueDepthTextureId, options.geometry)
      : undefined;
    const texGens = tslBind
      ? stdTex.texGens.length > 0
        ? [...stdTex.texGens, ...tslBind.texGens]
        : tslBind.texGens
      : stdTex.texGens;
    const bufSalt = tslBind?.customBufIds.length ? `|cb:${tslBind.customBufIds.join(',')}` : '';
    const clipSalt = localClip
      ? `|lc:${localClip.intersection ? 1 : 0}:${localClip.clipShadows ? 1 : 0}:${localClip.planes.map((p) => p.join(',')).join(';')}`
      : '';
    const sig = `${computeStandardMaterialSignature(
      mat,
      matRec,
      variantKey,
      blend,
      stencil,
      flags,
      shadowCull,
      depthCompare,
      envIntensity,
      stdTex?.extSig,
      tslCompiled?.cacheKey,
      tslBind?.resolvedOpaqueDepth ?? options.opaqueDepthTextureId,
      texGens,
    )}${bufSalt}${clipSalt}`;
    if (existing && existing.sig === sig) {
      if (plan?.requiresPerFrameCpuRepack) {
        this.syncMaterialExtraParams(mat, matRec, existing, plan);
      }
      this.clearEntryStaticCache(existing);
      if (options.geometry) existing.boundGeom = options.geometry;
      const state = this.getOrCreateMatSyncState(mat);
      if (state.validatedEpoch !== this.epoch) state.commitGen += 1;
      if (state.validatedEpoch === this.epoch) state.validCommitGen = state.commitGen;
      existing.matCommitGen = state.commitGen;
      existing.propSnap ??= new Float64Array(MATERIAL_PROP_SNAPSHOT_LENGTH);
      writeMaterialPropertySnapshot(mat, matRec, envIntensity, existing.propSnap);
      existing.stdSlotMask = stdTex.stdSlotMask;
      existing.stdTexSnap = stdTex.stdTexSnap;
      existing.tslTexGens = tslBind?.texGens;
      existing.tslSamplerKeys = tslBind?.tslSamplerKeys;
      existing.tslRootSnap = captureMaterialTslRootSnapshot(matRec);
      existing.lastOpaqueDepthId = tslBind?.resolvedOpaqueDepth ?? options.opaqueDepthTextureId;
      existing.lastCheckedFrame = this.epoch;
      existing.lastEnvIntensity = options.sceneEnvironmentIntensity ?? 1;
      this.finalizeDirtyStaticMaterial(mat, existing);
      return existing;
    }
    const genChanged = this.didMaterialBindingsChange(existing, texGens, tslBind?.customBufIds);
    return this.commitMaterialVariant(
      kt,
      mat,
      matRec,
      variantKey,
      byVariant,
      existing,
      genChanged,
      skinned,
      topology,
      mirrored,
      missingNormals,
      blend,
      stencil,
      flags,
      shadowCull,
      depthCompare,
      envIntensity,
      plan,
      stdTex,
      tslBind,
      texGens,
      sig,
      options.sceneEnvironmentIntensity ?? 1,
      options.preserveOpaqueAlpha === true,
      options.geometry,
      localClip,
    );
  }

  private commitMaterialVariant(
    kt: KernelAssetBridgeTarget,
    mat: TMat,
    matRec: Record<string, unknown>,
    variantKey: string,
    byVariant: Map<string, RetainedRuntimeMaterialEntry<TTex>> | undefined,
    existing: RetainedRuntimeMaterialEntry<TTex> | undefined,
    genChanged: boolean,
    skinned: boolean,
    topology: KernelPrimitiveTopology,
    mirrored: boolean,
    missingNormals: boolean,
    blend: ResolvedMaterialBlend,
    stencil: ResolvedMaterialStencil,
    flags: ClassifiedMaterialSurface,
    shadowCull: FaceCullModeAlias,
    depthCompare: GPUCompareFunction,
    envIntensity: number,
    plan: CompiledKernelSurfacePlan<TTex> | undefined,
    stdTex:
      | ReturnType<KernelRetainedAssetBridge<TTex, TGeom, TMat>['collectStandardTextures']>
      | undefined,
    tslBind:
      | ReturnType<KernelRetainedAssetBridge<TTex, TGeom, TMat>['resolveTslBindings']>
      | undefined,
    texGens: readonly { tex: TTex; gen: number }[],
    sig: string,
    sceneEnvIntensity: number,
    preserveOpaqueAlpha: boolean,
    boundGeom: TGeom | undefined,
    localClip?: LocalClippingSpec,
  ): RetainedRuntimeMaterialEntry<TTex> | undefined {
    if (existing) {
      existing.disposed = true;
      existing.lastCheckedFrame = -1;
      const st = this.matSyncState.get(mat);
      if (st) st.commitGen += 1;
      if (genChanged) kt.removeMaterial(existing.key);
    }
    const extraParams = plan
      ? new Float32Array(plan.packExtraUniforms(matRec, this.extraPackScratch))
      : undefined;
    const key = existing && !genChanged ? existing.key : `three-mat-${this.nextId++}`;
    const preferWaveESynthesis = this.shouldPreferWaveEMaterialSynthesis(
      kt,
      mat,
      flags,
      topology,
      skinned,
      stdTex,
    );
    const customShaders = resolveMaterialShaderKeys(
      kt,
      this.shds,
      mat.shadowSide != null,
      mat.alphaToCoverage === true,
      flags,
      skinned,
      shadowCull,
      blend,
      stencil,
      plan,
      { topology, preferWaveESynthesis, registerGBuffer: this.gbufferActive },
    );
    const input = this.buildMaterialStandardInput(
      key,
      mat,
      matRec,
      flags,
      skinned,
      mirrored,
      topology,
      blend,
      depthCompare,
      envIntensity,
      missingNormals,
      shadowCull,
      stencil,
      plan,
      stdTex,
      tslBind,
      customShaders,
      extraParams,
      localClip,
    );
    const res = kt.ensureMaterial(input);
    if (!res.ok) return existing;
    return this.saveMaterialEntry(
      mat,
      variantKey,
      byVariant,
      this.createCommittedMaterialEntry(
        kt,
        key,
        res.value,
        mat,
        matRec,
        sig,
        skinned,
        flags,
        blend,
        stencil,
        envIntensity,
        plan,
        extraParams,
        stdTex,
        tslBind,
        texGens,
        sceneEnvIntensity,
        preserveOpaqueAlpha,
        boundGeom,
        existing !== undefined,
        localClip,
      ),
    );
  }

  private shouldPreferWaveEMaterialSynthesis(
    kt: KernelAssetBridgeTarget,
    mat: TMat,
    flags: ClassifiedMaterialSurface,
    topology: KernelPrimitiveTopology,
    skinned: boolean,
    stdTex:
      | ReturnType<KernelRetainedAssetBridge<TTex, TGeom, TMat>['collectStandardTextures']>
      | undefined,
  ): boolean {
    const hasExtMaps = Boolean(stdTex && Object.keys(stdTex.extendedMaps).length > 0);
    return (
      !flags.unlit &&
      topology === 'triangle-list' &&
      (flags.shadingModel !== 'standard' ||
        hasExtMaps ||
        Boolean(kt.supportsSplitVertexStreams && mat.vertexColors && !skinned))
    );
  }

  private buildMaterialStandardInput(
    key: string,
    mat: TMat,
    matRec: Record<string, unknown>,
    flags: ClassifiedMaterialSurface,
    skinned: boolean,
    mirrored: boolean,
    topology: KernelPrimitiveTopology,
    blend: ResolvedMaterialBlend,
    depthCompare: GPUCompareFunction,
    envIntensity: number,
    missingNormals: boolean,
    shadowCull: FaceCullModeAlias,
    stencil: ResolvedMaterialStencil,
    plan: CompiledKernelSurfacePlan<TTex> | undefined,
    stdTex:
      | ReturnType<KernelRetainedAssetBridge<TTex, TGeom, TMat>['collectStandardTextures']>
      | undefined,
    tslBind:
      | ReturnType<KernelRetainedAssetBridge<TTex, TGeom, TMat>['resolveTslBindings']>
      | undefined,
    customShaders: ReturnType<typeof resolveMaterialShaderKeys>,
    extraParams: Float32Array | undefined,
    localClip: LocalClippingSpec | undefined,
  ) {
    const primaryTex = stdTex?.primaryTex;
    const primaryRt = primaryTex ? this.ensureRuntimeTexture(primaryTex) : undefined;
    const skipPrimaryUv = Boolean(stdTex?.primarySlot && stdTex.extendedMaps[stdTex.primarySlot]);
    return buildCompleteStandardMaterialInput(
      key,
      mat,
      matRec,
      flags,
      skinned,
      mirrored,
      topology,
      blend,
      depthCompare,
      envIntensity,
      missingNormals,
      {
        texKeyProps: stdTex?.texKeyProps,
        extendedMaps: plan ? undefined : stdTex?.extendedMaps,
        primaryUvMatrix:
          primaryTex && !skipPrimaryUv ? packUvTransformMatrix(primaryTex) : undefined,
        primarySamplerKey: primaryRt?.samplerKey,
        flipYBaseColor: Boolean(primaryRt?.flipY && primaryTex && this.extTex.has(primaryTex)),
        shadowCullMode: customShaders.customShadowShaderKey !== undefined ? shadowCull : undefined,
        hasCompiledSurfacePlan: plan !== undefined,
        customShaders,
        extraParams,
        stencil,
        customBindings: tslBind?.bindings,
        localClipping: localClip,
      },
    );
  }

  private resolveCommittedMatGen(mat: TMat, isExistingMutation: boolean): number {
    const syncState = this.getOrCreateMatSyncState(mat);
    if (
      (isExistingMutation || (syncState.ver !== -1 && syncState.ver !== mat.version)) &&
      syncState.validatedEpoch !== this.epoch
    ) {
      syncState.commitGen += 1;
    }
    return syncState.validatedEpoch === this.epoch && syncState.ver === mat.version
      ? syncState.validCommitGen || syncState.commitGen
      : syncState.commitGen;
  }

  private createCommittedMaterialEntry(
    kt: KernelAssetBridgeTarget,
    key: string,
    materialId: MaterialId,
    mat: TMat,
    matRec: Record<string, unknown>,
    sig: string,
    skinned: boolean,
    flags: ClassifiedMaterialSurface,
    blend: ResolvedMaterialBlend,
    stencil: ResolvedMaterialStencil,
    envIntensity: number,
    plan: CompiledKernelSurfacePlan<TTex> | undefined,
    extraParams: Float32Array | undefined,
    stdTex:
      | ReturnType<KernelRetainedAssetBridge<TTex, TGeom, TMat>['collectStandardTextures']>
      | undefined,
    tslBind:
      | ReturnType<KernelRetainedAssetBridge<TTex, TGeom, TMat>['resolveTslBindings']>
      | undefined,
    texGens: readonly { tex: TTex; gen: number }[],
    sceneEnvIntensity: number,
    preserveOpaqueAlpha: boolean,
    boundGeom: TGeom | undefined,
    isExistingMutation: boolean,
    localClip: LocalClippingSpec | undefined,
  ): RetainedRuntimeMaterialEntry<TTex> {
    const propSnap = new Float64Array(MATERIAL_PROP_SNAPSHOT_LENGTH);
    writeMaterialPropertySnapshot(mat, matRec, envIntensity, propSnap);
    const matCommitGen = this.resolveCommittedMatGen(mat, isExistingMutation);
    const defaultQueue = skinned && !flags.transparent ? (flags.masked ? 2490 : 2451) : flags.queue;
    const hasCustomAttrs = Boolean(plan?.customInstAttrBinding || plan?.customVertAttrBinding);
    return {
      key,
      materialId,
      version: mat.version,
      sig,
      transparent: flags.transparent,
      masked: flags.masked,
      fog: matRec.fog !== false,
      queue: kt.getMaterialRecord?.(key)?.queue ?? defaultQueue,
      uvChannel: stdTex?.primaryUvChannel ?? 0,
      blendState: blend.blendState,
      hasTransmission: flags.hasTrans,
      hasRoughTransmission:
        flags.hasTrans && (finiteNumberOrUndefined(matRec.roughness) ?? 1) > 0.02,
      stencilWrite: stencil.stencilWrite,
      stencilRef: stencil.stencilRef,
      tslPlan: plan,
      extraScratch: extraParams,
      texGens,
      tslTexGens: tslBind?.texGens,
      boundProps: stdTex?.boundProps ?? [],
      customBufIds: tslBind?.customBufIds,
      propSnap,
      stdSlotMask: stdTex?.stdSlotMask,
      stdTexSnap: stdTex?.stdTexSnap,
      tslSamplerKeys: tslBind?.tslSamplerKeys,
      tslRootSnap: captureMaterialTslRootSnapshot(matRec),
      lastOpaqueDepthId: tslBind?.resolvedOpaqueDepth,
      matCommitGen,
      matState: this.getOrCreateMatSyncState(mat),
      boundGeom,
      customAttrFastRefs: this.captureStaticCustomAttrRefs(plan, boundGeom),
      hasCustomAttrs,
      needsPerMeshCheck:
        Boolean(localClip || hasCustomAttrs || plan?.usesViewportDepth) || undefined,
      lastCheckedFrame: this.epoch,
      lastEnvIntensity: sceneEnvIntensity,
      hasLocalClip: localClip ? true : undefined,
      preserveOpaqueAlpha: preserveOpaqueAlpha || undefined,
    };
  }

  private saveMaterialEntry(
    mat: TMat,
    variantKey: string,
    byVariant: Map<string, RetainedRuntimeMaterialEntry<TTex>> | undefined,
    entry: RetainedRuntimeMaterialEntry<TTex>,
  ): RetainedRuntimeMaterialEntry<TTex> {
    let variants = byVariant;
    if (!variants) {
      variants = new Map();
      this.rMat.set(mat, variants);
      this.bindDisposeOnce(mat, () => {
        const st = this.matSyncState.get(mat);
        if (st) st.commitGen += 1;
        const all = this.rMat.get(mat);
        if (all) {
          this.rMat.delete(mat);
          for (const variant of all.values()) {
            variant.disposed = true;
            variant.lastCheckedFrame = -1;
            this.kt?.removeMaterial(variant.key);
          }
        }
      });
    }
    variants.set(variantKey, entry);
    this.finalizeDirtyStaticMaterial(mat, entry);
    return entry;
  }

  hasUploadedTexture = (tex?: TTex | null): boolean =>
    Boolean(tex && (this.rTex.has(tex) || this.extTex.has(tex) || this.envMap.has(tex)));

  hasUploadedGeometry = (geom?: TGeom | null): boolean => Boolean(geom && this.rGeo.has(geom));

  trimUnusedShaderPrograms(): void {
    if (this.rMat.size !== 0 || !this.kt?.removeCustomShader) return;
    for (const key of this.shds) this.kt.removeCustomShader(key);
    this.shds.clear();
    this.prewarmedTemplates.clear();
  }

  dispose(): void {
    this.revalOpts.geometry = undefined;
    if (this.kt) {
      for (const all of this.rMat.values()) {
        for (const entry of all.values()) {
          entry.disposed = true;
          entry.lastCheckedFrame = -1;
          this.kt.removeMaterial(entry.key);
        }
      }
      for (const all of this.rGeo.values()) {
        for (const entry of all.values()) {
          if (!entry.disposed) {
            entry.disposed = true;
            entry.lastCheckedFrame = -1;
            this.kt.removeMesh(entry.key);
          }
        }
      }
      if (this.spQuad) this.kt.removeMesh(this.spQuad.key);
      if (this.blkRt) this.kt.removeTexture(this.blkRt.key);
      for (const entry of this.rTex.values()) this.kt.removeTexture(entry.key);
      for (const entry of this.envMap.values()) this.kt.removeTexture(entry.key);
      if (this.kt.assetApi) {
        for (const byKey of this.customAttrBufs.values()) {
          for (const entry of byKey.values()) this.kt.assetApi.destroyBuffer(entry.bufferId);
        }
      }
    }
    this.unsubHydration?.();
    this.unsubHydration = undefined;
    this.customAttrBufs.clear();
    for (const cache of [
      this.rMat,
      this.rGeo,
      this.rTex,
      this.extTex,
      this.envMap,
      this.smps,
      this.shds,
      this.prewarmedTemplates,
      this.mTex,
      this.mGeo,
      this.mMat,
    ]) {
      cache.clear();
    }
    this.prewarmedBundlesRef = undefined;
    this.prewarmedGbufBit = -1;
    this.spQuad = undefined;
    this.blkRt = undefined;
  }
}

type FaceCullModeAlias = Parameters<typeof resolveMaterialShaderKeys>[6];
