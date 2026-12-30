// Shared TemporalUpscaler host-bridge helpers: batch-scoped temporal submission epoch tracker
// and material-domain surface classification / pixel-animation / reactivity extraction.

import type { MaterialAsset } from '@forgeax/engine-types';
import type { BufferId, MeshId, SamplerId, TextureId } from '../kernel-primitives.js';
import type { KernelResourceKey } from '../types.js';
import type {
  SceneVelocityCustomSurfaceSpec,
  SceneVelocityDrawItem,
} from './scene-velocity-feature.js';

export interface HostSubmissionScopedPoolLike {
  beginTouchEpoch(): number;
  advanceFrame(filter?: { readonly epochs?: Iterable<number> }): void;
  discardPendingFrame(filter?: { readonly epochs?: Iterable<number> }): void;
}

export interface HostSubmissionScopedFeatureLike {
  onBeginSubmissionScope?(): number;
  onCommitSubmissionScope?(epochs: ReadonlySet<number>): void;
  onDiscardSubmissionScope?(epochs: ReadonlySet<number>): void;
}

export class HostTemporalSubmissionTracker {
  private readonly extraPools = new Set<HostSubmissionScopedPoolLike>();
  private readonly scopedFeatures = new Set<HostSubmissionScopedFeatureLike>();
  private readonly batchEpochs = new Set<number>();

  trackPool(
    pool: HostSubmissionScopedPoolLike | undefined,
    primaryPool: HostSubmissionScopedPoolLike | undefined,
  ): void {
    if (pool !== undefined && pool !== primaryPool) {
      this.extraPools.add(pool);
    }
  }

  trackFeature(feature: unknown): void {
    if (feature === null || typeof feature !== 'object') return;
    const cand = feature as HostSubmissionScopedFeatureLike;
    if (
      cand.onBeginSubmissionScope !== undefined ||
      cand.onCommitSubmissionScope !== undefined ||
      cand.onDiscardSubmissionScope !== undefined
    ) {
      this.scopedFeatures.add(cand);
    }
  }

  beginSubmission(primaryPool: HostSubmissionScopedPoolLike | undefined): number[] {
    const epochs: number[] = [];
    if (primaryPool !== undefined) epochs.push(primaryPool.beginTouchEpoch());
    for (const pool of this.extraPools) epochs.push(pool.beginTouchEpoch());
    for (const feat of this.scopedFeatures) {
      const e = feat.onBeginSubmissionScope?.();
      if (e !== undefined) epochs.push(e);
    }
    return epochs;
  }

  stageForBatch(epochs: readonly number[]): void {
    for (const e of epochs) this.batchEpochs.add(e);
  }

  commitImmediate(
    primaryPool: HostSubmissionScopedPoolLike | undefined,
    epochs: readonly number[] | undefined,
  ): void {
    if (!epochs || epochs.length === 0) {
      primaryPool?.advanceFrame();
      return;
    }
    const set = new Set(epochs);
    primaryPool?.advanceFrame({ epochs: set });
    for (const pool of this.extraPools) pool.advanceFrame({ epochs: set });
    for (const feat of this.scopedFeatures) feat.onCommitSubmissionScope?.(set);
  }

  discardImmediate(
    primaryPool: HostSubmissionScopedPoolLike | undefined,
    epochs: readonly number[] | undefined,
  ): void {
    if (!epochs || epochs.length === 0) return;
    const set = new Set(epochs);
    primaryPool?.discardPendingFrame({ epochs: set });
    for (const pool of this.extraPools) pool.discardPendingFrame({ epochs: set });
    for (const feat of this.scopedFeatures) feat.onDiscardSubmissionScope?.(set);
  }

  commitBatch(primaryPool: HostSubmissionScopedPoolLike | undefined): void {
    if (this.batchEpochs.size === 0) return;
    const set = new Set(this.batchEpochs);
    this.batchEpochs.clear();
    primaryPool?.advanceFrame({ epochs: set });
    for (const pool of this.extraPools) pool.advanceFrame({ epochs: set });
    for (const feat of this.scopedFeatures) feat.onCommitSubmissionScope?.(set);
  }

  discardBatch(primaryPool: HostSubmissionScopedPoolLike | undefined): void {
    if (this.batchEpochs.size === 0) return;
    const set = new Set(this.batchEpochs);
    this.batchEpochs.clear();
    primaryPool?.discardPendingFrame({ epochs: set });
    for (const pool of this.extraPools) pool.discardPendingFrame({ epochs: set });
    for (const feat of this.scopedFeatures) feat.onDiscardSubmissionScope?.(set);
  }
}

export interface SceneVelocityMaterialDrawProps {
  readonly reactive: number;
  readonly hasPixelAnimation: boolean;
  readonly materialClass: number;
  readonly forwardOnlyInDeferred: boolean;
  readonly alphaCutoff?: number | undefined;
  readonly baseColorAlpha?: number | undefined;
  readonly alphaMaskTextureId?: TextureId | undefined;
  readonly alphaMaskSamplerId?: SamplerId | undefined;
  readonly alphaTextureChannel?: 0 | 1 | 2 | 3 | undefined;
  readonly uvTransform?: readonly [number, number, number, number, number, number] | undefined;
  readonly flipY?: boolean | undefined;
}

const TEMPORAL_UPSCALER_FORWARD_ONLY_MODELS = new Set<string>([
  'cloth',
  'clear-coat',
  'anisotropy',
  'iridescence',
  'thin-translucent',
  'hair',
  'eye',
  'phong',
  'toon',
  'matcap',
  'unlit',
]);

function readNumericScalar(raw: unknown, fallback: number): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
    const first = (raw as ArrayLike<unknown>)[0];
    if (typeof first === 'number' && Number.isFinite(first)) return first;
  }
  return fallback;
}

function hasAnimatedUvScroll(vals: Readonly<Record<string, unknown>>): boolean {
  for (const key of ['uvSpeed', 'scrollSpeed', 'panSpeed', 'uvScroll', 'flowSpeed']) {
    const v = vals[key];
    if (typeof v === 'number' && Math.abs(v) > 1e-6) return true;
    if (Array.isArray(v) || ArrayBuffer.isView(v)) {
      const arr = v as ArrayLike<unknown>;
      for (let i = 0; i < Math.min(4, arr.length); i++) {
        const c = arr[i];
        if (typeof c === 'number' && Math.abs(c) > 1e-6) return true;
      }
    }
  }
  return false;
}

function materialDefinesDeferredPass(mat: MaterialAsset): boolean {
  const passes = 'passes' in mat ? mat.passes : undefined;
  if (!Array.isArray(passes)) return false;
  for (let i = 0; i < passes.length; i++) {
    const p = passes[i];
    const pName = p?.name?.toLowerCase();
    const lm = (p?.renderState?.tags as Readonly<Record<string, unknown>> | undefined)?.LightMode;
    if (pName === 'deferred' || pName === 'gbuffer' || lm === 'Deferred' || lm === 'GBuffer') {
      return true;
    }
  }
  return false;
}

function hasForwardOnlyPhysicalShadingFeature(
  explicit: unknown,
  sw: Record<string, unknown> | undefined,
  vals: Readonly<Record<string, unknown>>,
): boolean {
  if (sw?.clearcoat === true || sw?.cloth === true || sw?.eye === true) return true;
  if (typeof explicit === 'string' && TEMPORAL_UPSCALER_FORWARD_ONLY_MODELS.has(explicit))
    return true;
  const anisotropyVal = vals.anisotropy ?? vals.anisotropyStrength;
  return (
    readNumericScalar(vals.clearcoat, 0) > 0 ||
    readNumericScalar(vals.clothWeight, 0) > 0 ||
    readNumericScalar(vals.sheen, 0) > 0 ||
    readNumericScalar(vals.transmission, 0) > 0 ||
    Math.abs(readNumericScalar(anisotropyVal, 0)) > 0 ||
    readNumericScalar(vals.iridescence, 0) > 0
  );
}

function classifyStandardFamilyMaterialForTemporalUpscaler(
  explicit: unknown,
  sw: Record<string, unknown> | undefined,
  vals: Readonly<Record<string, unknown>>,
  hasDeferredPass: boolean,
  finishSurfaceOnly: boolean,
): { readonly materialClass: number; readonly forwardOnlyInDeferred: boolean } {
  const isFoliage = explicit === 'two-sided-foliage' || sw?.twoSidedFoliage === true;
  const isHair = explicit === 'hair' || sw?.hair === true;
  if (finishSurfaceOnly && !isFoliage && !isHair) {
    return { materialClass: 5, forwardOnlyInDeferred: true };
  }
  if (isFoliage) {
    return { materialClass: 3, forwardOnlyInDeferred: !hasDeferredPass || finishSurfaceOnly };
  }
  if (isHair) {
    return { materialClass: 4, forwardOnlyInDeferred: true };
  }
  const fwdByPhysical = hasForwardOnlyPhysicalShadingFeature(explicit, sw, vals);
  return {
    materialClass: 2,
    forwardOnlyInDeferred: !hasDeferredPass || finishSurfaceOnly || fwdByPhysical,
  };
}

export function classifyMaterialForTemporalUpscalerCoverage(
  mat: MaterialAsset | undefined,
  finishSurfaceOnly = false,
): { readonly materialClass: number; readonly forwardOnlyInDeferred: boolean } {
  if (mat === undefined) {
    return { materialClass: 0, forwardOnlyInDeferred: true };
  }
  const passes = 'passes' in mat ? mat.passes : undefined;
  const modName = passes?.[0]?.program?.module ?? '';
  const explicit = (mat as { readonly shadingModel?: unknown }).shadingModel;
  if (modName.includes('unlit') || explicit === 'unlit' || explicit === 'matcap') {
    return { materialClass: 1, forwardOnlyInDeferred: true };
  }
  const sw = (mat as { readonly staticSwitches?: Record<string, unknown> }).staticSwitches;
  const isStandardFamily =
    modName.length === 0 ||
    modName.includes('standard') ||
    modName.includes('pbr') ||
    typeof explicit === 'string' ||
    sw !== undefined;
  if (!isStandardFamily) {
    return { materialClass: 5, forwardOnlyInDeferred: true };
  }
  const vals = (mat.values as Readonly<Record<string, unknown>> | undefined) ?? {};
  const hasDeferredPass = materialDefinesDeferredPass(mat);
  return classifyStandardFamilyMaterialForTemporalUpscaler(
    explicit,
    sw,
    vals,
    hasDeferredPass,
    finishSurfaceOnly,
  );
}

export function computeMaterialHasPixelAnimation(mat: MaterialAsset | undefined): boolean {
  if (mat === undefined) return false;
  const vals = (mat.values as Readonly<Record<string, unknown>> | undefined) ?? {};
  const explicit = vals.hasPixelAnimation ?? vals.pixelAnimation ?? vals.temporalPixelAnimation;
  if (explicit !== undefined && explicit !== null) {
    return readNumericScalar(explicit, 0) > 0.5;
  }
  return hasAnimatedUvScroll(vals);
}

export function computeMaterialVelocityReactivity(mat: MaterialAsset | undefined): number {
  if (mat === undefined) return 0;
  const vals = (mat.values as Readonly<Record<string, unknown>> | undefined) ?? {};
  const hasExplicitReactive =
    (vals.reactive !== undefined && vals.reactive !== null) ||
    (vals.temporalReactive !== undefined && vals.temporalReactive !== null);
  if (hasExplicitReactive) {
    const explicit = Math.max(
      readNumericScalar(vals.reactive, 0),
      readNumericScalar(vals.temporalReactive, 0),
    );
    return Math.max(0, Math.min(1, explicit));
  }
  if (hasAnimatedUvScroll(vals)) {
    return 0.85;
  }
  return 0;
}

export function extractVelocityMaterialBaseProps(
  mat: MaterialAsset | undefined,
  finishSurfaceOnly = false,
  classifyCoverage = true,
): SceneVelocityMaterialDrawProps {
  const { materialClass, forwardOnlyInDeferred } = classifyCoverage
    ? classifyMaterialForTemporalUpscalerCoverage(mat, finishSurfaceOnly)
    : { materialClass: 0, forwardOnlyInDeferred: false };
  if (mat === undefined) {
    return {
      reactive: 0,
      hasPixelAnimation: false,
      materialClass,
      forwardOnlyInDeferred,
    };
  }
  const vals = (mat.values as Readonly<Record<string, unknown>> | undefined) ?? {};
  const alphaMode = (mat as { readonly alphaMode?: unknown }).alphaMode;
  const rawCutoff = readNumericScalar(vals.alphaCutoff, 0);
  const alphaCutoff =
    alphaMode === 'mask' ? (rawCutoff > 0 ? rawCutoff : 0.5) : rawCutoff > 0 ? rawCutoff : 0;
  const colorVal = vals.baseColor ?? vals.baseColorFactor ?? vals.color;
  let baseColorAlpha = 1;
  if (Array.isArray(colorVal) || ArrayBuffer.isView(colorVal)) {
    const a = (colorVal as ArrayLike<unknown>)[3];
    if (typeof a === 'number' && Number.isFinite(a)) baseColorAlpha = a;
  }
  return {
    reactive: computeMaterialVelocityReactivity(mat),
    hasPixelAnimation: computeMaterialHasPixelAnimation(mat),
    materialClass,
    forwardOnlyInDeferred,
    ...(alphaCutoff > 0 ? { alphaCutoff, baseColorAlpha } : {}),
  };
}

const VELOCITY_SKIN_ID_MAT4 = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

export interface PreparedSkinVelocityDrawLike {
  readonly currJointsBuf: BufferId;
  readonly sceneJointOffset?: number;
  readonly prevJointsBuf: BufferId;
  readonly jointCount: number;
  readonly moved: boolean;
}

export interface VelocityCustomSurfaceResolution {
  readonly spec?: SceneVelocityCustomSurfaceSpec | undefined;
  readonly materialReplaced: boolean;
  readonly hasAnimatedMotion: boolean;
}

export interface VelocityEntityExtraContext<TEntry> {
  readonly outsideView?:
    | ((eNum: number, entry: TEntry, model: Float32Array) => boolean)
    | undefined;
  readonly writeAllStaticVelocity?: boolean;
  readonly shouldSkipEntity?: (eNum: number, entry: TEntry) => boolean;
  readonly resolveOpaqueSubmeshRanges?: (
    eNum: number,
    entry: TEntry,
    currModel?: Float32Array,
    isSkinned?: boolean,
  ) =>
    | readonly {
        readonly firstIndex: number;
        readonly indexCount: number;
        readonly objectId?: number | undefined;
        readonly cullMode?: GPUCullMode | undefined;
      }[]
    | undefined;
  readonly hasUntrackedDisplacement?: (eNum: number, entry: TEntry) => boolean;
  readonly admittedCull?: (entity: number, submesh: number) => GPUCullMode | undefined;
  readonly getCullMode?: (eNum: number, entry: TEntry) => 'back' | 'front' | 'none' | undefined;
  readonly resolveVelocityMaterial?: (
    eNum: number,
    entry: TEntry,
  ) => SceneVelocityMaterialDrawProps | undefined;
  readonly resolveGpuDrivenLodChain?: (
    eNum: number,
    entry: TEntry,
  ) =>
    | { readonly allMeshKeys: readonly number[]; readonly activeMeshKeys: ReadonlySet<number> }
    | undefined;
}

export type VelocityMeshRecordInput = Readonly<
  Record<'meshId' | 'vertexCount' | 'indexCount', number>
> & {
  readonly isUint32Index: boolean;
  readonly skinned?: boolean;
  readonly hasSplitStreams?: boolean;
  readonly hasExternalVb?: boolean;
  readonly vertexStrideBytes?: number;
};

function resolveVelocityVb0Stride(rec: VelocityMeshRecordInput): number | undefined {
  const s =
    rec.hasSplitStreams === true && rec.hasExternalVb !== true ? 12 : (rec.vertexStrideBytes ?? 12);
  return s > 12 ? s : undefined;
}

function velocityMatricesDiffer1e5(a: Float32Array, b: Float32Array, floats: number): boolean {
  for (let i = 0; i < floats; i++) {
    if (Math.abs((a[i] ?? 0) - (b[i] ?? 0)) > 1e-5) return true;
  }
  return false;
}

export function isNonOpaqueVelocityMaterial(mat: unknown): boolean {
  if (!mat || typeof mat !== 'object') return false;
  const m = mat as Readonly<Record<string, unknown>>;
  const p0 = (m.passes as readonly Readonly<Record<string, unknown>>[] | undefined)?.[0];
  const rs = p0?.renderState as Readonly<Record<string, unknown>> | undefined;
  const q = [m.queue, p0?.queue, rs?.queue].find((v): v is number => typeof v === 'number');
  if (q !== undefined && q >= 3000) return true;
  if (m.alphaMode === 'blend' || m.alphaMode === 'premultiplied') return true;
  if (rs && (rs.depthWriteEnabled === false || rs.blend !== undefined)) return true;
  const vals = (m.values as Record<string, unknown> | undefined) ?? {};
  const sw = m.staticSwitches as Readonly<Record<string, unknown>> | undefined;
  if (
    m.alphaMode === 'mask' ||
    sw?.alphaClipping === true ||
    (typeof vals.alphaCutoff === 'number' && vals.alphaCutoff > 0)
  ) {
    return true;
  }
  return typeof vals.transmission === 'number' && vals.transmission > 0;
}

// Build the item in place. It becomes read-only once recorded for the view.
type MutableVelocityDraw = {
  -readonly [K in keyof SceneVelocityDrawItem]: SceneVelocityDrawItem[K];
};

function writeVelocityMaterial(
  draw: MutableVelocityDraw,
  mat: SceneVelocityMaterialDrawProps,
): void {
  if (mat.hasPixelAnimation) draw.hasPixelAnimation = true;
  draw.materialClass = mat.materialClass;
  draw.forwardOnlyInDeferred = mat.forwardOnlyInDeferred;
  if (mat.alphaCutoff !== undefined) draw.alphaCutoff = mat.alphaCutoff;
  if (mat.baseColorAlpha !== undefined) draw.baseColorAlpha = mat.baseColorAlpha;
  if (mat.alphaMaskTextureId !== undefined) draw.alphaMaskTextureId = mat.alphaMaskTextureId;
  if (mat.alphaMaskSamplerId !== undefined) draw.alphaSamplerId = mat.alphaMaskSamplerId;
  if (mat.alphaTextureChannel !== undefined) draw.alphaTextureChannel = mat.alphaTextureChannel;
}

export function assembleVelocityDrawItem(
  rec: VelocityMeshRecordInput,
  currModel: Float32Array,
  prevModel: Float32Array,
  moved: boolean,
  useEntityWorld: boolean,
  skinDraw: PreparedSkinVelocityDrawLike | undefined,
  customVel: VelocityCustomSurfaceResolution | undefined,
  renderLayers: number | undefined,
  objectId?: number | undefined,
  cullMode?: 'back' | 'front' | 'none' | undefined,
  untrackedDisp = false,
  matProps?: SceneVelocityMaterialDrawProps | undefined,
  skinInLocalSpace = false,
): SceneVelocityDrawItem {
  // Local and affine bindings keep the entity model. World-space joints use
  // identity or the matching view translation for each velocity frame.
  const useId = Boolean(skinDraw) && !useEntityWorld;
  const vertexStrideBytes = resolveVelocityVb0Stride(rec);
  const writeVelocity =
    moved ||
    untrackedDisp ||
    matProps?.hasPixelAnimation === true ||
    skinDraw?.moved === true ||
    customVel?.materialReplaced === true ||
    customVel?.hasAnimatedMotion === true;
  const draw: MutableVelocityDraw = {
    meshId: rec.meshId as MeshId,
    vertexCount: rec.vertexCount,
    indexBuf: undefined,
    indexCount: rec.indexCount,
    isUint32: rec.isUint32Index,
    currModel: useId ? VELOCITY_SKIN_ID_MAT4 : currModel,
    prevModel: useId ? VELOCITY_SKIN_ID_MAT4 : prevModel,
    writeVelocity,
    motionValid: !untrackedDisp && customVel?.materialReplaced !== true,
    reactive: matProps?.reactive ?? 0,
  };
  if (vertexStrideBytes !== undefined) draw.vertexStrideBytes = vertexStrideBytes;
  if (matProps) writeVelocityMaterial(draw, matProps);
  if (objectId !== undefined) draw.objectId = objectId;
  if (renderLayers !== undefined) draw.renderLayers = renderLayers;
  if (cullMode !== undefined) draw.cullMode = cullMode;
  if (customVel?.spec !== undefined) draw.customSurfaceVelocity = customVel.spec;
  if (skinDraw) {
    draw.sceneJointOffset = skinDraw.sceneJointOffset;
    draw.currJointsBuf = skinDraw.currJointsBuf;
    draw.prevJointsBuf = skinDraw.prevJointsBuf;
    draw.jointCount = skinDraw.jointCount;
    if (skinInLocalSpace) draw.skinInLocalSpace = true;
  }
  return draw;
}

export function appendLodChainVelocityDraws(
  draws: SceneVelocityDrawItem[],
  lodChain: {
    readonly allMeshKeys: readonly KernelResourceKey[];
    readonly activeMeshKeys: ReadonlySet<KernelResourceKey>;
  },
  scopeKey: (k: KernelResourceKey) => KernelResourceKey,
  getMeshRec: (k: KernelResourceKey) => VelocityMeshRecordInput | undefined,
  currModel: Float32Array,
  prevModel: Float32Array,
  movedOrAll: boolean,
  renderLayers: number | undefined,
  cullMode: 'none' | 'front' | 'back' | undefined,
  matProps?: SceneVelocityMaterialDrawProps | undefined,
): void {
  for (const mk of lodChain.allMeshKeys) {
    const lRec = getMeshRec(scopeKey(mk)) ?? getMeshRec(mk);
    if (!lRec) continue;
    const baseItem = assembleVelocityDrawItem(
      lRec,
      currModel,
      prevModel,
      movedOrAll,
      false,
      undefined,
      undefined,
      renderLayers,
      undefined,
      cullMode,
      false,
      matProps,
    );
    draws.push({
      ...baseItem,
      instanceCount: lodChain.activeMeshKeys.has(mk) ? 1 : 0,
      useIndirect: true,
    });
  }
}

/** A separate destination borrows its pose storage until this frame is settled.
 * The standalone one-map API continues to return independent snapshots. */
export function stepEntityVelocityPose(
  velocityPrev: Map<number, Float32Array>,
  eNum: number,
  curr: Float32Array,
  prepared?: Map<number, Float32Array>,
): { readonly currModel: Float32Array; readonly prevModel: Float32Array; readonly moved: boolean } {
  const prev = velocityPrev.get(eNum);
  const moved = prev !== undefined && velocityMatricesDiffer1e5(curr, prev, 16);
  if (prepared) {
    let currModel = prepared.get(eNum);
    if (currModel) currModel.set(curr);
    else {
      currModel = new Float32Array(curr);
      prepared.set(eNum, currModel);
    }
    return { currModel, prevModel: prev ?? currModel, moved };
  }
  const prevModel = new Float32Array(prev ?? curr);
  if (prev) prev.set(curr);
  else velocityPrev.set(eNum, new Float32Array(curr));
  return { currModel: new Float32Array(curr), prevModel, moved };
}

export function resolveMaterialVelocityCullMode(
  mat: MaterialAsset | undefined,
): 'back' | 'front' | 'none' | undefined {
  if (!mat) return undefined;
  const rs = mat.passes?.[0]?.renderState as
    | { readonly cullMode?: 'back' | 'front' | 'none' }
    | undefined;
  if (rs?.cullMode) return rs.cullMode;
  const vals = mat.values as { readonly doubleSided?: boolean; readonly side?: number } | undefined;
  if (vals?.doubleSided === true || vals?.side === 2) return 'none';
  return vals?.side === 1 ? 'front' : 'back';
}

export function buildBridgeVelocityEntityExtra<
  TEntry extends { readonly meshHandle: number; readonly materialHandles: readonly number[] },
>(opts: {
  readonly writeAllStaticVelocity: boolean;
  readonly emitMaterialClassification?: boolean | undefined;
  readonly outsideView?: VelocityEntityExtraContext<TEntry>['outsideView'];
  readonly isNonSurfaceMesh: (meshHandle: number) => boolean;
  readonly readMaterial: (matHandle: number) => MaterialAsset | undefined;
  readonly isSingleLayerMedium: (mat: MaterialAsset) => boolean;
  readonly admittedCull?: (entity: number, submesh: number) => GPUCullMode | undefined;
  readonly resolveOpaqueSubmeshRanges?: VelocityEntityExtraContext<TEntry>['resolveOpaqueSubmeshRanges'];
  readonly hasUntrackedDisp: (vals: Readonly<Record<string, unknown>> | undefined) => boolean;
  readonly hasFinishHook: (mat: MaterialAsset | undefined) => boolean;
  readonly resolveLodChain: (
    eNum: number,
    meshHandle: number,
  ) =>
    | { readonly allMeshKeys: readonly number[]; readonly activeMeshKeys: ReadonlySet<number> }
    | undefined;
}): VelocityEntityExtraContext<TEntry> {
  return {
    writeAllStaticVelocity: opts.writeAllStaticVelocity,
    outsideView: opts.outsideView,
    shouldSkipEntity: (_eNum, entry) => {
      if (opts.isNonSurfaceMesh(entry.meshHandle)) return true;
      if (opts.resolveOpaqueSubmeshRanges !== undefined) return false;
      const mh = entry.materialHandles[0] ?? 0;
      if (!(mh > 0)) return false;
      const m = opts.readMaterial(mh);
      return (m !== undefined && opts.isSingleLayerMedium(m)) || isNonOpaqueVelocityMaterial(m);
    },
    ...(opts.resolveOpaqueSubmeshRanges !== undefined
      ? { resolveOpaqueSubmeshRanges: opts.resolveOpaqueSubmeshRanges }
      : {}),
    hasUntrackedDisplacement: (_eNum, entry) =>
      entry.materialHandles.some(
        (mh) =>
          mh > 0 &&
          opts.hasUntrackedDisp(
            opts.readMaterial(mh)?.values as Readonly<Record<string, unknown>> | undefined,
          ),
      ),
    ...(opts.admittedCull === undefined ? {} : { admittedCull: opts.admittedCull }),
    getCullMode: (_eNum, entry) => {
      const mh = entry.materialHandles[0] ?? 0;
      return mh > 0 ? resolveMaterialVelocityCullMode(opts.readMaterial(mh)) : undefined;
    },
    resolveVelocityMaterial: (_eNum, entry) => {
      const mh = entry.materialHandles[0] ?? 0;
      const m = mh > 0 ? opts.readMaterial(mh) : undefined;
      const classify = opts.emitMaterialClassification === true;
      return extractVelocityMaterialBaseProps(
        m,
        classify ? opts.hasFinishHook(m) : false,
        classify,
      );
    },
    resolveGpuDrivenLodChain: (eNum, entry) => opts.resolveLodChain(eNum, entry.meshHandle),
  };
}
