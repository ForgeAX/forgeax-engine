import type { KernelOwnedAssetApi } from '../kernel-interfaces.js';
import {
  gpuTextureFormatToCode,
  TEXTURE_FORMAT_RGBA8_UNORM,
  TEXTURE_FORMAT_RGBA16_FLOAT,
  type TextureId,
} from '../kernel-primitives.js';
import type { TemporalHistoryCommitContext } from '../temporal-history.js';
import {
  commitTemporalViewHistory,
  type TemporalViewEvaluationInput,
  type TemporalViewHistorySnapshot,
  type TemporalViewResetReason,
} from './taa-feature.js';
import type { TemporalUpscalerHistoryScaleDowngradeReason } from './temporal-upscaler-history-quota.js';

export const TEMPORAL_UPSCALER_SEPARATE_TRANSLUCENCY_EXTRA_KEY =
  'temporalUpscalerSeparateTranslucency';
export const TEMPORAL_UPSCALER_SEPARATE_OPAQUE_COLOR_EXTRA_KEY =
  'temporalUpscalerSeparateOpaqueColor';
export const TEMPORAL_UPSCALER_TRANSLUCENCY_PIXEL_ANIM_EXTRA_KEY =
  'temporalUpscalerTranslucencyPixelAnimation';

const RESURRECTION_SLOT_USAGE = 0x01 | 0x02 | 0x04; // COPY_SRC | COPY_DST | TEXTURE_BINDING
const PERSISTENT_SLOT_COUNT = 2;

export interface TemporalUpscalerResurrectionSlot {
  guideTex: TextureId | undefined;
  colorTex: TextureId | undefined;
  metadataTex: TextureId | undefined;
  width: number;
  height: number;
  guideWidth: number;
  guideHeight: number;
  readonly viewProjection: Float32Array;
  storedAt: number | undefined;
  rollingIndex: number | undefined;
  fromReset: boolean;
  inputWidth: number;
  inputHeight: number;
  exposure: number;
  preExposure: number;
}

export interface TemporalUpscalerStagedResurrectionTextures {
  readonly slotIndex: 0 | 1;
  readonly guideTex: TextureId;
  readonly colorTex: TextureId;
  readonly metadataTex: TextureId;
  readonly width: number;
  readonly height: number;
  readonly guideWidth: number;
  readonly guideHeight: number;
}

export interface TemporalUpscalerResurrectionSlotInspection {
  readonly slotIndex: 0 | 1;
  readonly storedAt: number | undefined;
  readonly rollingIndex?: number | undefined;
  readonly age: number | null;
  readonly width: number;
  readonly height: number;
  readonly guideWidth: number;
  readonly guideHeight: number;
  readonly inputWidth: number;
  readonly inputHeight: number;
  readonly exposure: number;
  readonly preExposure: number;
  readonly fromReset: boolean;
  readonly hasMetadata: boolean;
}

export interface TemporalUpscalerTranslucencyValidRect {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

export interface TemporalUpscalerTranslucencyInspection {
  readonly hasSeparateTranslucency: boolean;
  readonly hasSeparateOpaqueScene: boolean;
  readonly hasTranslucencyPixelAnimation: boolean;
  readonly hasInPlaceTransparentComposite: boolean;
  readonly capabilityStatus:
    | 'separate-translucency-composed-pre-rejection'
    | 'in-place-transparent-no-separate-translucency-target'
    | 'opaque-only';
  readonly validRect: readonly [number, number, number, number];
}

export interface TemporalUpscalerResurrectionRollingSelection {
  readonly period: number;
  readonly rollingIndexCount: number;
  readonly prevFrameRollingIndex: number;
  readonly currentFrameRollingIndex: number;
  readonly resurrectionRollingIndex: number;
  readonly sourceSlot: 0 | 1 | undefined;
  readonly storeDue: boolean;
  readonly storeSlot: 0 | 1;
}

export interface PendingTemporalUpscalerResurrectionStore {
  readonly slot: 0 | 1;
  readonly rollingIndex: number;
  readonly viewProjection: Float32Array;
  readonly inputWidth: number;
  readonly inputHeight: number;
  readonly exposure: number;
  readonly preExposure: number;
  readonly reset: boolean;
  readonly stagedTextures: TemporalUpscalerStagedResurrectionTextures | undefined;
}

export interface PendingTemporalUpscalerFrameCommit {
  readonly touchEpoch: number;
  readonly scopeViewKey: string;
  readonly skipTemporal: boolean;
  readonly frameReset: boolean;
  readonly rollingIndexCount: number;
  readonly currentFrameRollingIndex: number;
  readonly usedSourceSlot: 0 | 1 | null;
  readonly usedSourceStoredAt: number | null;
  readonly currUnjitteredVp: Float32Array;
  readonly evalInput: TemporalViewEvaluationInput | undefined;
  readonly camPos: readonly [number, number, number];
  readonly jitterUv: readonly [number, number];
  readonly inW: number;
  readonly inH: number;
  readonly outW: number;
  readonly outH: number;
  readonly renderScale: number;
  readonly fixedSceneScale: boolean;
  readonly effectiveHistoryScale: 1 | 2;
  readonly effectiveHistoryRatio: number;
  readonly downgradeReason: TemporalUpscalerHistoryScaleDowngradeReason;
  readonly persistentBytes: number;
  readonly hasTranslucentResponse: boolean;
  readonly resetReason: TemporalViewResetReason | undefined;
  readonly currExposure: number;
  readonly currPreExposure: number;
  readonly useEyeAdapt: boolean;
  readonly leanTemporal: boolean;
  readonly flickering: boolean;
  readonly resurrection: boolean;
  readonly thinCoverageCommitted: boolean;
  readonly thinUseLine: boolean;
  readonly thinUseTrans: boolean;
  readonly pendingResurrection: PendingTemporalUpscalerResurrectionStore | undefined;
}

export interface TemporalUpscalerCommittedViewStateTarget {
  readonly viewKey: string;
  readonly resurrectionSlots: [TemporalUpscalerResurrectionSlot, TemporalUpscalerResurrectionSlot];
  readonly temporalHistory: TemporalViewHistorySnapshot;
  resurrectionFrame: number;
  accumulatedFrameCount: number;
  lastFrameRollingIndex: number;
  lastUsedSourceSlot: 0 | 1 | null;
  lastUsedSourceStoredAt: number | null;
  lastCommittedStoreSlot: 0 | 1 | null;
  pendingFrameCommit: PendingTemporalUpscalerFrameCommit | undefined;
  readonly prevUnjitteredVp: Float32Array;
  readonly prevCamPos: [number, number, number];
  readonly prevJitterUv: [number, number];
  hasPrevVp: boolean;
  prevLeanTemporal: boolean | undefined;
  prevInputW: number;
  prevInputH: number;
  prevGuideExposure: number;
  prevPreExposure: number;
  hadGpuExposure: boolean;
  temporalUpscalerFrameIndex: number;
  hasCommittedFrame: boolean;
  committedOutW: number;
  committedOutH: number;
  committedRenderScale: number;
  committedFixedSceneScale: boolean;
  committedHistoryScale: 1 | 2;
  committedHistoryRatio: number;
  committedDowngradeReason: TemporalUpscalerHistoryScaleDowngradeReason;
  committedPersistentBytes: number;
  committedHasTranslucentResponse: boolean;
  hasCommittedCoverage: boolean;
  prevThinUseLine: boolean;
  prevThinUseTrans: boolean;
}

export function normalizeTemporalUpscalerResurrectionPeriod(interval: number): number {
  const clamped = Math.max(1, Math.min(1024, Math.trunc(interval)));
  return Math.max(1, Math.min(1024, clamped | 1));
}

export function computeTemporalUpscalerRollingIndexCount(interval: number): number {
  const period = normalizeTemporalUpscalerResurrectionPeriod(interval);
  return period === 1 ? 4 : PERSISTENT_SLOT_COUNT * period;
}

function persistentRollingToSlot(rollingIndex: number, period: number): 0 | 1 {
  if (period === 1) {
    return (rollingIndex & 1) as 0 | 1;
  }
  return (Math.floor(rollingIndex / period) & 1) as 0 | 1;
}

/**
 * Selects the resurrection source slot and current-frame persistent store slot
 * using the 2-persistent-slot rolling sequence:
 * - Period P = clamp(interval | 1, 1, 1024), RollingIndexCount = 2 * P (62 for P = 31).
 * - While accumulatedFrameCount < RollingIndexCount, resurrection rolling index stays 0 (F0).
 * - Once accumulatedFrameCount >= RollingIndexCount, resurrection rolling index is
 *   (ceil((lastFrameRollingIndex + P) / P) * P) % RollingIndexCount, excluding the immediate
 *   previous frame whenever resurrectionRollingIndex === lastFrameRollingIndex.
 */
export function selectTemporalUpscalerResurrectionRollingFrame(params: {
  readonly enabled: boolean;
  readonly reset: boolean;
  readonly skipTemporal: boolean;
  readonly interval: number;
  readonly accumulatedFrameCount: number;
  readonly lastFrameRollingIndex: number;
  readonly slots: readonly [TemporalUpscalerResurrectionSlot, TemporalUpscalerResurrectionSlot];
  readonly inW: number;
  readonly inH: number;
  readonly histW: number;
  readonly histH: number;
}): TemporalUpscalerResurrectionRollingSelection {
  const period = normalizeTemporalUpscalerResurrectionPeriod(params.interval);
  const rollingIndexCount = computeTemporalUpscalerRollingIndexCount(params.interval);
  if (!params.enabled) {
    return {
      period,
      rollingIndexCount,
      prevFrameRollingIndex: params.lastFrameRollingIndex,
      currentFrameRollingIndex: 0,
      resurrectionRollingIndex: 0,
      sourceSlot: undefined,
      storeDue: false,
      storeSlot: 0,
    };
  }
  if (params.reset) {
    return {
      period,
      rollingIndexCount,
      prevFrameRollingIndex: 0,
      currentFrameRollingIndex: 0,
      resurrectionRollingIndex: 0,
      sourceSlot: undefined,
      storeDue: !params.skipTemporal,
      storeSlot: 0,
    };
  }
  const prevRolling =
    ((params.lastFrameRollingIndex % rollingIndexCount) + rollingIndexCount) % rollingIndexCount;
  const currentRolling = (prevRolling + 1) % rollingIndexCount;
  const resRolling =
    period === 1
      ? (rollingIndexCount +
          prevRolling -
          Math.ceil(Math.max(params.accumulatedFrameCount - 2, 0) / 2) * 2) %
        rollingIndexCount
      : params.accumulatedFrameCount < rollingIndexCount
        ? 0
        : (Math.ceil((prevRolling + period) / period) * period) % rollingIndexCount;
  const isPersistentCurrent =
    period === 1 ? (currentRolling & 1) === 0 : currentRolling % period === 0;
  const nextPersistentRolling =
    period === 1
      ? (currentRolling + (currentRolling & 1)) % rollingIndexCount
      : (Math.ceil((prevRolling + 1) / period) * period) % rollingIndexCount;
  const storeSlot = persistentRollingToSlot(nextPersistentRolling, period);
  const storeDue = !params.skipTemporal && isPersistentCurrent;

  let sourceSlot: 0 | 1 | undefined;
  if (params.accumulatedFrameCount > 0 && resRolling !== prevRolling) {
    const candidateIdx = persistentRollingToSlot(resRolling, period);
    const cand = params.slots[candidateIdx];
    if (
      cand.storedAt !== undefined &&
      cand.inputWidth === params.inW &&
      cand.inputHeight === params.inH &&
      cand.width === params.histW &&
      cand.height === params.histH
    ) {
      sourceSlot = candidateIdx;
    }
  }
  return {
    period,
    rollingIndexCount,
    prevFrameRollingIndex: prevRolling,
    currentFrameRollingIndex: currentRolling,
    resurrectionRollingIndex: resRolling,
    sourceSlot,
    storeDue,
    storeSlot,
  };
}

export function createTemporalUpscalerResurrectionSlot(): TemporalUpscalerResurrectionSlot {
  return {
    guideTex: undefined,
    colorTex: undefined,
    metadataTex: undefined,
    width: 0,
    height: 0,
    guideWidth: 0,
    guideHeight: 0,
    viewProjection: new Float32Array(16),
    storedAt: undefined,
    rollingIndex: undefined,
    fromReset: false,
    inputWidth: 0,
    inputHeight: 0,
    exposure: 1,
    preExposure: 1,
  };
}

export function destroyTemporalUpscalerResurrectionSlot(
  assets: KernelOwnedAssetApi,
  slot: TemporalUpscalerResurrectionSlot,
): void {
  if (slot.guideTex !== undefined) assets.destroyTexture(slot.guideTex);
  if (slot.colorTex !== undefined) assets.destroyTexture(slot.colorTex);
  if (slot.metadataTex !== undefined) assets.destroyTexture(slot.metadataTex);
  slot.guideTex = undefined;
  slot.colorTex = undefined;
  slot.metadataTex = undefined;
  slot.width = 0;
  slot.height = 0;
  slot.guideWidth = 0;
  slot.guideHeight = 0;
  slot.storedAt = undefined;
  slot.rollingIndex = undefined;
}

export function destroyStagedResurrectionTextures(
  assets: KernelOwnedAssetApi,
  staged: TemporalUpscalerStagedResurrectionTextures | undefined,
): void {
  if (staged === undefined) return;
  assets.destroyTexture(staged.guideTex);
  assets.destroyTexture(staged.colorTex);
  assets.destroyTexture(staged.metadataTex);
}

function allocateResurrectionTextureTriple(
  assets: KernelOwnedAssetApi,
  labelSuffix: string,
  hdrFormat: GPUTextureFormat,
  slotIndex: 0 | 1,
  width: number,
  height: number,
  guideWidth: number,
  guideHeight: number,
): TemporalUpscalerStagedResurrectionTextures | undefined {
  const colorFmt = gpuTextureFormatToCode(hdrFormat);
  const colorBpp = hdrFormat === 'rg11b10ufloat' ? 4 : 8;
  const gRes = assets.createTexture(
    {
      width: guideWidth,
      height: guideHeight,
      format: TEXTURE_FORMAT_RGBA16_FLOAT,
      usage: RESURRECTION_SLOT_USAGE,
      label: `temporal-upscaler-resurrection-${labelSuffix}slot${slotIndex}-guide`,
    },
    new Uint8Array(guideWidth * guideHeight * 8),
  );
  const cRes = assets.createTexture(
    {
      width,
      height,
      format: colorFmt,
      usage: RESURRECTION_SLOT_USAGE,
      label: `temporal-upscaler-resurrection-${labelSuffix}slot${slotIndex}-color`,
    },
    new Uint8Array(width * height * colorBpp),
  );
  const mRes = assets.createTexture(
    {
      width,
      height,
      format: TEXTURE_FORMAT_RGBA8_UNORM,
      usage: RESURRECTION_SLOT_USAGE,
      label: `temporal-upscaler-resurrection-${labelSuffix}slot${slotIndex}-metadata`,
    },
    new Uint8Array(width * height * 4),
  );
  if (gRes.ok && cRes.ok && mRes.ok) {
    return {
      slotIndex,
      guideTex: gRes.value,
      colorTex: cRes.value,
      metadataTex: mRes.value,
      width,
      height,
      guideWidth,
      guideHeight,
    };
  }
  if (gRes.ok) assets.destroyTexture(gRes.value);
  if (cRes.ok) assets.destroyTexture(cRes.value);
  if (mRes.ok) assets.destroyTexture(mRes.value);
  return undefined;
}

/**
 * Ensures backing textures for a resurrection slot without destroying an already-committed
 * snapshot during encoding when dimensions change. If a populated slot needs a new size for a
 * pending store, allocates staged replacement textures that swap in only on post-submit commit.
 */
export function ensureTemporalUpscalerResurrectionSlotTextures(
  assets: KernelOwnedAssetApi,
  labelSuffix: string,
  hdrFormat: GPUTextureFormat,
  slot: TemporalUpscalerResurrectionSlot,
  slotIndex: 0 | 1,
  width: number,
  height: number,
  guideWidth: number,
  guideHeight: number,
  preserveCommittedOnMismatch = false,
): TemporalUpscalerStagedResurrectionTextures | undefined {
  if (
    slot.guideTex !== undefined &&
    slot.colorTex !== undefined &&
    slot.metadataTex !== undefined &&
    slot.width === width &&
    slot.height === height &&
    slot.guideWidth === guideWidth &&
    slot.guideHeight === guideHeight
  ) {
    return undefined;
  }
  if (preserveCommittedOnMismatch && slot.storedAt !== undefined) {
    return allocateResurrectionTextureTriple(
      assets,
      labelSuffix,
      hdrFormat,
      slotIndex,
      width,
      height,
      guideWidth,
      guideHeight,
    );
  }
  destroyTemporalUpscalerResurrectionSlot(assets, slot);
  const allocated = allocateResurrectionTextureTriple(
    assets,
    labelSuffix,
    hdrFormat,
    slotIndex,
    width,
    height,
    guideWidth,
    guideHeight,
  );
  if (allocated !== undefined) {
    slot.guideTex = allocated.guideTex;
    slot.colorTex = allocated.colorTex;
    slot.metadataTex = allocated.metadataTex;
    slot.width = width;
    slot.height = height;
    slot.guideWidth = guideWidth;
    slot.guideHeight = guideHeight;
  }
  return undefined;
}

export function pendingCommitMatchesContext(
  commit: PendingTemporalUpscalerFrameCommit,
  ctx?: TemporalHistoryCommitContext,
): boolean {
  if (ctx === undefined || ctx.unscoped) return true;
  if (ctx.epochs.size > 0 && ctx.epochs.has(commit.touchEpoch)) return true;
  if (ctx.epochs.size === 0 && ctx.viewKeys.size > 0 && ctx.viewKeys.has(commit.scopeViewKey)) {
    return true;
  }
  return false;
}

export function discardPendingTemporalUpscalerViewState(
  assets: KernelOwnedAssetApi,
  vs: TemporalUpscalerCommittedViewStateTarget,
  ctx?: TemporalHistoryCommitContext,
): void {
  const commit = vs.pendingFrameCommit;
  if (commit === undefined) return;
  if (!pendingCommitMatchesContext(commit, ctx)) return;
  vs.pendingFrameCommit = undefined;
  destroyStagedResurrectionTextures(assets, commit.pendingResurrection?.stagedTextures);
}

export function commitPendingTemporalUpscalerViewState(
  assets: KernelOwnedAssetApi,
  vs: TemporalUpscalerCommittedViewStateTarget,
  ctx?: TemporalHistoryCommitContext,
  onCommitted?: (commit: PendingTemporalUpscalerFrameCommit) => void,
): number {
  const commit = vs.pendingFrameCommit;
  if (commit === undefined) return 0;
  if (!pendingCommitMatchesContext(commit, ctx)) return 0;
  vs.pendingFrameCommit = undefined;

  if (commit.skipTemporal) {
    destroyStagedResurrectionTextures(assets, commit.pendingResurrection?.stagedTextures);
    return 0;
  }

  vs.hasCommittedFrame = true;
  vs.committedOutW = commit.outW;
  vs.committedOutH = commit.outH;
  vs.committedRenderScale = commit.renderScale;
  vs.committedFixedSceneScale = commit.fixedSceneScale;
  vs.committedHistoryScale = commit.effectiveHistoryScale;
  vs.committedHistoryRatio = commit.effectiveHistoryRatio;
  vs.committedDowngradeReason = commit.downgradeReason;
  vs.committedPersistentBytes = commit.persistentBytes;
  vs.committedHasTranslucentResponse = commit.hasTranslucentResponse;
  vs.hasCommittedCoverage = commit.thinCoverageCommitted;
  if (commit.thinCoverageCommitted) {
    vs.prevThinUseLine = commit.thinUseLine;
    vs.prevThinUseTrans = commit.thinUseTrans;
  }
  onCommitted?.(commit);

  vs.prevUnjitteredVp.set(commit.currUnjitteredVp, 0);
  if (commit.evalInput !== undefined) {
    commitTemporalViewHistory(vs.temporalHistory, commit.evalInput, commit.currUnjitteredVp);
  }
  vs.prevCamPos[0] = commit.camPos[0];
  vs.prevCamPos[1] = commit.camPos[1];
  vs.prevCamPos[2] = commit.camPos[2];
  vs.prevJitterUv[0] = commit.jitterUv[0];
  vs.prevJitterUv[1] = commit.jitterUv[1];
  vs.prevInputW = commit.inW;
  vs.prevInputH = commit.inH;
  vs.prevGuideExposure = commit.currExposure;
  vs.prevPreExposure = commit.currPreExposure;
  vs.hasPrevVp = true;
  vs.prevLeanTemporal = commit.leanTemporal;
  if (commit.useEyeAdapt) vs.hadGpuExposure = true;
  vs.temporalUpscalerFrameIndex += 1;

  if (commit.frameReset && vs.resurrectionFrame > 0) {
    vs.resurrectionFrame = 0;
  }
  const resFrame = vs.resurrectionFrame;
  vs.resurrectionFrame = resFrame + 1;
  vs.accumulatedFrameCount = commit.frameReset
    ? 1
    : Math.min(vs.accumulatedFrameCount + 1, commit.rollingIndexCount);
  vs.lastFrameRollingIndex = commit.currentFrameRollingIndex;
  vs.lastUsedSourceSlot = commit.usedSourceSlot;
  vs.lastUsedSourceStoredAt = commit.usedSourceStoredAt;

  if (commit.frameReset) {
    vs.resurrectionSlots[0].storedAt = undefined;
    vs.resurrectionSlots[0].rollingIndex = undefined;
    vs.resurrectionSlots[1].storedAt = undefined;
    vs.resurrectionSlots[1].rollingIndex = undefined;
  }
  const pending = commit.pendingResurrection;
  if (pending === undefined) {
    vs.lastCommittedStoreSlot = null;
    return 0;
  }
  const slot = vs.resurrectionSlots[pending.slot];
  if (pending.stagedTextures !== undefined) {
    destroyTemporalUpscalerResurrectionSlot(assets, slot);
    slot.guideTex = pending.stagedTextures.guideTex;
    slot.colorTex = pending.stagedTextures.colorTex;
    slot.metadataTex = pending.stagedTextures.metadataTex;
    slot.width = pending.stagedTextures.width;
    slot.height = pending.stagedTextures.height;
    slot.guideWidth = pending.stagedTextures.guideWidth;
    slot.guideHeight = pending.stagedTextures.guideHeight;
  }
  slot.viewProjection.set(pending.viewProjection, 0);
  slot.inputWidth = pending.inputWidth;
  slot.inputHeight = pending.inputHeight;
  slot.exposure = pending.exposure;
  slot.preExposure = pending.preExposure;
  slot.storedAt = resFrame;
  slot.rollingIndex = pending.rollingIndex;
  slot.fromReset = pending.reset;
  vs.lastCommittedStoreSlot = pending.slot;
  return 1;
}

export function packTemporalUpscalerTranslucencyConfigParams(
  paramsU32: Uint32Array,
  inW: number,
  inH: number,
  hasSeparateTranslucency: boolean,
  hasSeparateOpaqueScene: boolean,
  hasTranslucencyPixelAnim: boolean,
  hasInPlaceTransparent: boolean,
  validRect: TemporalUpscalerTranslucencyValidRect | undefined,
): readonly [number, number, number, number] {
  const minX = Math.max(0, Math.min(inW, Math.trunc(validRect?.minX ?? 0)));
  const minY = Math.max(0, Math.min(inH, Math.trunc(validRect?.minY ?? 0)));
  const maxX = Math.max(minX, Math.min(inW, Math.trunc(validRect?.maxX ?? inW)));
  const maxY = Math.max(minY, Math.min(inH, Math.trunc(validRect?.maxY ?? inH)));
  const flags =
    (hasSeparateTranslucency ? 1 : 0) |
    (hasSeparateOpaqueScene ? 2 : 0) |
    (hasTranslucencyPixelAnim ? 4 : 0) |
    (hasInPlaceTransparent ? 8 : 0);
  const lowFlags = (paramsU32[78] ?? 0) & 0xf;
  paramsU32[78] = (lowFlags | ((minX & 0x3fff) << 4) | ((minY & 0x3fff) << 18)) >>> 0;
  paramsU32[79] = (flags | ((maxX & 0x3fff) << 4) | ((maxY & 0x3fff) << 18)) >>> 0;
  return [minX, minY, maxX, maxY];
}

export interface TemporalUpscalerResurrectionInspectViewLike {
  readonly resurrectionFrame: number;
  readonly accumulatedFrameCount: number;
  readonly lastFrameRollingIndex: number;
  readonly lastUsedSourceSlot: 0 | 1 | null;
  readonly lastUsedSourceStoredAt: number | null;
  readonly lastCommittedStoreSlot: 0 | 1 | null;
  readonly hasPrevVp: boolean;
  readonly prevInputW: number;
  readonly prevInputH: number;
  readonly resurrectionSlots: readonly [
    TemporalUpscalerResurrectionSlot,
    TemporalUpscalerResurrectionSlot,
  ];
}

function buildSingleResurrectionSlotInfo(
  slot: TemporalUpscalerResurrectionSlot | undefined,
  slotIndex: 0 | 1,
  resFrame: number,
): TemporalUpscalerResurrectionSlotInspection {
  return {
    slotIndex,
    storedAt: slot?.storedAt,
    rollingIndex: slot?.rollingIndex,
    age: slot?.storedAt === undefined ? null : resFrame - slot.storedAt,
    width: slot?.width ?? 0,
    height: slot?.height ?? 0,
    guideWidth: slot?.guideWidth ?? 0,
    guideHeight: slot?.guideHeight ?? 0,
    inputWidth: slot?.inputWidth ?? 0,
    inputHeight: slot?.inputHeight ?? 0,
    exposure: slot?.exposure ?? 1,
    preExposure: slot?.preExposure ?? 1,
    fromReset: slot?.fromReset ?? false,
    hasMetadata: slot?.metadataTex !== undefined,
  };
}

function resolveInspectionActiveExtents(
  targetVs: TemporalUpscalerResurrectionInspectViewLike | undefined,
  lastOutW: number,
  lastOutH: number,
  renderScale: number,
  effectiveHistoryScale: number,
): {
  readonly inW: number;
  readonly inH: number;
  readonly histW: number;
  readonly histH: number;
} {
  const inW =
    targetVs !== undefined && targetVs.prevInputW > 0
      ? targetVs.prevInputW
      : Math.max(1, Math.round(lastOutW * renderScale));
  const inH =
    targetVs !== undefined && targetVs.prevInputH > 0
      ? targetVs.prevInputH
      : Math.max(1, Math.round(lastOutH * renderScale));
  const histW =
    targetVs?.resurrectionSlots[0].width ||
    targetVs?.resurrectionSlots[1].width ||
    lastOutW * effectiveHistoryScale;
  const histH =
    targetVs?.resurrectionSlots[0].height ||
    targetVs?.resurrectionSlots[1].height ||
    lastOutH * effectiveHistoryScale;
  return { inW, inH, histW, histH };
}

export function buildTemporalUpscalerResurrectionInspection(args: {
  readonly enabled: boolean;
  readonly resurrectionInterval: number;
  readonly hdrFormat: GPUTextureFormat;
  readonly captures: number;
  readonly lastOutW: number;
  readonly lastOutH: number;
  readonly renderScale: number;
  readonly effectiveHistoryScale: number;
  readonly targetVs: TemporalUpscalerResurrectionInspectViewLike | undefined;
  readonly countedViews: readonly TemporalUpscalerResurrectionInspectViewLike[];
}) {
  let snapshots = 0;
  let bytes = 0;
  const colorBpp = args.hdrFormat === 'rg11b10ufloat' ? 4 : 8;
  for (const vs of args.countedViews) {
    for (const slot of vs.resurrectionSlots) {
      if (slot.storedAt !== undefined) snapshots += 1;
      if (slot.width > 0 && slot.height > 0) {
        bytes += slot.width * slot.height * (colorBpp + 4) + slot.guideWidth * slot.guideHeight * 8;
      }
    }
  }
  const { targetVs } = args;
  const resFrame = targetVs?.resurrectionFrame ?? 0;
  const ext = resolveInspectionActiveExtents(
    targetVs,
    args.lastOutW,
    args.lastOutH,
    args.renderScale,
    args.effectiveHistoryScale,
  );
  const nextSel =
    targetVs !== undefined
      ? selectTemporalUpscalerResurrectionRollingFrame({
          enabled: args.enabled,
          reset: !targetVs.hasPrevVp,
          skipTemporal: false,
          interval: args.resurrectionInterval,
          accumulatedFrameCount: targetVs.accumulatedFrameCount,
          lastFrameRollingIndex: targetVs.lastFrameRollingIndex,
          slots: targetVs.resurrectionSlots,
          inW: ext.inW,
          inH: ext.inH,
          histW: ext.histW,
          histH: ext.histH,
        })
      : undefined;
  const activeSourceSlot = nextSel?.sourceSlot ?? null;
  const nextSourceStoredAt =
    activeSourceSlot !== null && targetVs !== undefined
      ? (targetVs.resurrectionSlots[activeSourceSlot].storedAt ?? null)
      : null;
  return {
    enabled: args.enabled,
    snapshots,
    bytes,
    captures: args.captures,
    resurrectionFrame: resFrame,
    accumulatedFrameCount: targetVs?.accumulatedFrameCount ?? 0,
    lastFrameRollingIndex: targetVs?.lastFrameRollingIndex ?? 0,
    rollingIndexCount: computeTemporalUpscalerRollingIndexCount(args.resurrectionInterval),
    lastUsedSourceSlot: targetVs?.lastUsedSourceSlot ?? null,
    lastUsedSourceStoredAt: targetVs?.lastUsedSourceStoredAt ?? null,
    lastCommittedStoreSlot: targetVs?.lastCommittedStoreSlot ?? null,
    activeSourceSlot,
    nextSourceStoredAt,
    nextStoreSlot: nextSel?.storeSlot ?? 0,
    slots: [
      buildSingleResurrectionSlotInfo(targetVs?.resurrectionSlots[0], 0, resFrame),
      buildSingleResurrectionSlotInfo(targetVs?.resurrectionSlots[1], 1, resFrame),
    ] as const,
  };
}
