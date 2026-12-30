import type {
  TemporalUpscalerDecodedParams,
  TemporalUpscalerFrameDiagnosticGrid,
  TemporalUpscalerValueProvenance,
} from './temporal-upscaler-diagnostics';
import {
  TEMPORAL_UPSCALER_DIAG_RF_FLAG_PIXEL_ANIM,
  TEMPORAL_UPSCALER_DIAG_RF_FLAG_RESURRECTED,
} from './temporal-upscaler-diagnostics-stage232';

export interface TemporalUpscalerStage233SnapshotContext {
  readonly activeSourceSlot: 0 | 1 | null;
  readonly snapshotAgeFrames: number | null;
  readonly snapshotStoredAtFrame: number | null;
}

export interface TemporalUpscalerPixelStage233Trace {
  readonly candidateTileOrigin: readonly [number, number];
  readonly candidateTileTriggered: boolean | null;
  readonly candidateTileTriggerProvenance: TemporalUpscalerValueProvenance;
  readonly pixelWinner: 'resurrection' | 'previous-frame' | 'current-only' | 'missing';
  readonly resurrectionDecisionBit: boolean;
  readonly projectionUsed:
    | 'resurrection-clip'
    | 'reprojection-field'
    | 'dilated-motion'
    | 'missing';
  readonly sampledColorSource:
    | 'resurrected-color'
    | 'previous-color'
    | 'current-filtered-only'
    | 'missing';
  readonly snapshotSlotIndex: 0 | 1 | null;
  readonly snapshotAgeFrames: number | null;
  readonly prevPreExposureRatio: number;
  readonly resurrectionPreExposureRatio: number;
  readonly pixelAnimationActive: boolean;
  readonly pixelAnimationSource:
    | 'reprojection-field-bit'
    | 'decimate-mask-bit'
    | 'disabled-by-flag'
    | 'none';
  readonly translucencyInputState:
    | 'separate-translucency-composed'
    | 'in-place-transparent-no-separate-input'
    | 'opaque-only';
  readonly translucencyValidRect: readonly [number, number, number, number];
}

function scanDecisionTileForResurrectionWinner(
  decision: NonNullable<TemporalUpscalerFrameDiagnosticGrid['decision']>,
  tileOriginX: number,
  tileOriginY: number,
  maxTx: number,
  maxTy: number,
): boolean {
  for (let ty = tileOriginY; ty < maxTy; ty++) {
    for (let tx = tileOriginX; tx < maxTx; tx++) {
      const a = decision.rgba[(ty * decision.width + tx) * 4 + 3] ?? 0;
      if ((Math.round(a * 255) & 2) !== 0) return true;
    }
  }
  return false;
}

function resolveCandidateTileTrigger(
  grid: TemporalUpscalerFrameDiagnosticGrid,
  params: TemporalUpscalerDecodedParams,
  tileOriginX: number,
  tileOriginY: number,
  inW: number,
  inH: number,
): { readonly triggered: boolean | null; readonly provenance: TemporalUpscalerValueProvenance } {
  if (!params.resurrectionAvailable || !params.analysisValid) {
    return { triggered: false, provenance: 'derived' };
  }
  if (grid.decision === null || grid.decision.unseeded) {
    return { triggered: null, provenance: 'missing' };
  }
  const anyResWinner = scanDecisionTileForResurrectionWinner(
    grid.decision,
    tileOriginX,
    tileOriginY,
    Math.min(inW, tileOriginX + 16),
    Math.min(inH, tileOriginY + 16),
  );
  if (anyResWinner) {
    return { triggered: true, provenance: 'measured' };
  }
  const explicit = grid.stage233?.candidateTileTriggeredByTile?.[`${tileOriginX},${tileOriginY}`];
  if (explicit !== undefined) {
    return { triggered: explicit, provenance: 'measured' };
  }
  return { triggered: null, provenance: 'missing' };
}

function resolveStage233WinnerAndProjection(
  historyUnseeded: boolean,
  resBit: boolean,
  validHistory: boolean,
  normHistWeight: number | null,
  rfWord: readonly [number, number, number, number] | null,
): {
  readonly pixelWinner: TemporalUpscalerPixelStage233Trace['pixelWinner'];
  readonly projectionUsed: TemporalUpscalerPixelStage233Trace['projectionUsed'];
  readonly sampledColorSource: TemporalUpscalerPixelStage233Trace['sampledColorSource'];
} {
  if (historyUnseeded) {
    return {
      pixelWinner: 'missing',
      projectionUsed: 'missing',
      sampledColorSource: 'missing',
    };
  }
  const hasPrev = validHistory && (normHistWeight === null || normHistWeight > 0);
  const pixelWinner: TemporalUpscalerPixelStage233Trace['pixelWinner'] = resBit
    ? 'resurrection'
    : hasPrev
      ? 'previous-frame'
      : 'current-only';
  const rfResurrected =
    rfWord !== null && ((rfWord[2] ?? 0) & TEMPORAL_UPSCALER_DIAG_RF_FLAG_RESURRECTED) !== 0;
  const projectionUsed: TemporalUpscalerPixelStage233Trace['projectionUsed'] =
    resBit || rfResurrected
      ? 'resurrection-clip'
      : rfWord !== null
        ? 'reprojection-field'
        : 'dilated-motion';
  const sampledColorSource: TemporalUpscalerPixelStage233Trace['sampledColorSource'] =
    pixelWinner === 'resurrection'
      ? 'resurrected-color'
      : pixelWinner === 'previous-frame'
        ? 'previous-color'
        : 'current-filtered-only';
  return { pixelWinner, projectionUsed, sampledColorSource };
}

function resolveStage233PixelAnimAndTranslucency(
  params: TemporalUpscalerDecodedParams,
  decimateBits: number,
  rfWord: readonly [number, number, number, number] | null,
): {
  readonly pixelAnimationActive: boolean;
  readonly pixelAnimationSource: TemporalUpscalerPixelStage233Trace['pixelAnimationSource'];
  readonly translucencyInputState: TemporalUpscalerPixelStage233Trace['translucencyInputState'];
} {
  const rfAnim =
    rfWord !== null && ((rfWord[2] ?? 0) & TEMPORAL_UPSCALER_DIAG_RF_FLAG_PIXEL_ANIM) !== 0;
  const decAnim = (decimateBits & 4) !== 0;
  const clampEnabled = params.pixelAnimationClampEnabled !== false;
  const hasAnimSignal = rfAnim || decAnim;
  const pixelAnimationSource: TemporalUpscalerPixelStage233Trace['pixelAnimationSource'] =
    !hasAnimSignal
      ? 'none'
      : !clampEnabled
        ? 'disabled-by-flag'
        : rfAnim
          ? 'reprojection-field-bit'
          : 'decimate-mask-bit';
  const trFlags = params.translucencyFlags ?? 0;
  const translucencyInputState: TemporalUpscalerPixelStage233Trace['translucencyInputState'] =
    (trFlags & 1) !== 0
      ? 'separate-translucency-composed'
      : (trFlags & 8) !== 0
        ? 'in-place-transparent-no-separate-input'
        : 'opaque-only';
  return {
    pixelAnimationActive: clampEnabled && hasAnimSignal,
    pixelAnimationSource,
    translucencyInputState,
  };
}

export function buildPixelStage233Trace(
  grid: TemporalUpscalerFrameDiagnosticGrid,
  params: TemporalUpscalerDecodedParams,
  inPxX: number,
  inPxY: number,
  decisionBits: number,
  decimateBits: number,
  rfWord: readonly [number, number, number, number] | null,
  historyUnseeded: boolean,
  validHistory: boolean,
  normHistWeight: number | null,
): TemporalUpscalerPixelStage233Trace {
  const tileOriginX = Math.floor(inPxX / 16) * 16;
  const tileOriginY = Math.floor(inPxY / 16) * 16;
  const inW = Math.max(1, Math.round(params.inputSize[0]));
  const inH = Math.max(1, Math.round(params.inputSize[1]));
  const resBit = params.analysisValid && params.resurrectionAvailable && (decisionBits & 2) !== 0;
  const tile = resolveCandidateTileTrigger(grid, params, tileOriginX, tileOriginY, inW, inH);
  const win = resolveStage233WinnerAndProjection(
    historyUnseeded,
    resBit,
    validHistory,
    normHistWeight,
    rfWord,
  );
  const animTr = resolveStage233PixelAnimAndTranslucency(params, decimateBits, rfWord);

  return {
    candidateTileOrigin: [tileOriginX, tileOriginY],
    candidateTileTriggered: tile.triggered,
    candidateTileTriggerProvenance: tile.provenance,
    pixelWinner: win.pixelWinner,
    resurrectionDecisionBit: resBit,
    projectionUsed: win.projectionUsed,
    sampledColorSource: win.sampledColorSource,
    snapshotSlotIndex: grid.stage233?.snapshot?.activeSourceSlot ?? null,
    snapshotAgeFrames: grid.stage233?.snapshot?.snapshotAgeFrames ?? null,
    prevPreExposureRatio: params.prevPreExposureRatio ?? 1.0,
    resurrectionPreExposureRatio: params.resurrectionPreExposureRatio ?? 1.0,
    pixelAnimationActive: animTr.pixelAnimationActive,
    pixelAnimationSource: animTr.pixelAnimationSource,
    translucencyInputState: animTr.translucencyInputState,
    translucencyValidRect: params.translucencyValidRect ?? [0, 0, inW, inH],
  };
}
