// @forgeax/engine-rhi-debug/src/temporal-upscaler-diagnostics.ts
//
// Headless pixel-level TemporalUpscaler provenance, cross-frame surface-reprojected tracing,
// and final-blend verification with strict `measured` / `derived` / `missing` attribution.

import { halfFloat } from '@forgeax/engine-math';
import { buildFrameModel, type FrameModel, type WorkEntry } from './frame-model';
import { summarizePasses } from './pass-summary';
import { decodeTape, digestBytes as tapeDigest } from './protocol/codec';
import type { Tape } from './protocol/types';
import type { BatchReadRequest, ReplaySession } from './replay/session';
import {
  buildTemporalUpscalerStageAudit,
  type TemporalUpscalerStageDownstreamConsumer,
  type TemporalUpscalerStageResourceBinding,
  type TemporalUpscalerStageStepAudit,
  type TemporalUpscalerStageStepId,
} from './temporal-upscaler-diagnostics-stage-audit';
import {
  buildPixelOcclusionReprojectionTrace,
  computeJacobianUpscaleFactor,
  decodeEncodedBoundaryWord,
  decodeEncodedJacobianWord,
  decodeEncodedVelocityWord,
  decodeHoleFillPolarVelocity,
  evaluateAnalyzeAndReconstructLayoutMatch,
  evaluateConsumedMotionFromStage232,
  evaluateReconstructParallaxAcceptance,
  isHistoryPixelWithinOffsetBoundaryCpu,
  prevAtomicBufferIndexCpu,
  replayStage232Buffers,
  TEMPORAL_UPSCALER_DIAG_ENCODED_NO_BOUNDARY,
  TEMPORAL_UPSCALER_DIAG_IDENTITY_JACOBIAN,
  TEMPORAL_UPSCALER_DIAG_RF_FLAG_DISOCCLUDED,
  TEMPORAL_UPSCALER_DIAG_RF_FLAG_HOLE_FILLED,
  TEMPORAL_UPSCALER_DIAG_RF_FLAG_OFFSCREEN,
  TEMPORAL_UPSCALER_DIAG_RF_FLAG_PIXEL_ANIM,
  TEMPORAL_UPSCALER_DIAG_RF_FLAG_RESURRECTED,
  TEMPORAL_UPSCALER_DIAG_RF_FLAG_TRUSTED_JACOBIAN,
  TEMPORAL_UPSCALER_DIAG_ZERO_JACOBIAN,
  type TemporalUpscalerPixelOcclusionReprojectionTrace,
  type TemporalUpscalerStage232BufferReadbacks,
} from './temporal-upscaler-diagnostics-stage232';
import {
  buildPixelStage233Trace,
  type TemporalUpscalerPixelStage233Trace,
  type TemporalUpscalerStage233SnapshotContext,
} from './temporal-upscaler-diagnostics-stage233';
import {
  buildPixelStage234Trace,
  computeDiagHistoryUpdateQuota,
  decodePackedSecondaryQualityWord,
  type TemporalUpscalerDiagHistoryUpdateQuota,
  type TemporalUpscalerDiagUpdateQuality,
  type TemporalUpscalerPixelStage234Trace,
} from './temporal-upscaler-diagnostics-stage234';
import {
  buildPixelStage235Trace,
  decodeThinCoverageByte,
  decodeThinGeometryEncodedByte,
  decodeThinMaterialClassCode,
  decodeThinParamsBuffer,
  replayStage235ThinParams,
  type TemporalUpscalerDecodedThinParams,
  type TemporalUpscalerDiagMaterialClassLabel,
  type TemporalUpscalerPixelStage235FieldProvenance,
  type TemporalUpscalerPixelStage235Trace,
} from './temporal-upscaler-diagnostics-stage235';
import {
  evaluateTemporalUpscalerTrajectory,
  type TemporalUpscalerDegradationKind,
  type TemporalUpscalerReportedAntialiasMode,
  type TemporalUpscalerTrajectoryEvaluationOptions,
  type TemporalUpscalerTrajectoryFrameInput,
  type TemporalUpscalerTrajectoryReport,
  type TemporalUpscalerWorstRegionSummary,
} from './temporal-upscaler-motion-metrics';
import { decodeTexelRaw } from './texel-decode';

export {
  buildPixelStage234Trace,
  buildPixelStage235Trace,
  buildTemporalUpscalerStageAudit,
  computeDiagHistoryUpdateQuota,
  decodePackedSecondaryQualityWord,
  decodeThinCoverageByte,
  decodeThinGeometryEncodedByte,
  decodeThinMaterialClassCode,
  decodeThinParamsBuffer,
  replayStage235ThinParams,
  type TemporalUpscalerDecodedThinParams,
  type TemporalUpscalerDiagHistoryUpdateQuota,
  type TemporalUpscalerDiagMaterialClassLabel,
  type TemporalUpscalerDiagUpdateQuality,
  type TemporalUpscalerPixelStage234Trace,
  type TemporalUpscalerPixelStage235FieldProvenance,
  type TemporalUpscalerPixelStage235Trace,
  type TemporalUpscalerStageDownstreamConsumer,
  type TemporalUpscalerStageResourceBinding,
  type TemporalUpscalerStageStepAudit,
  type TemporalUpscalerStageStepId,
};

export type TemporalUpscalerValueProvenance = 'measured' | 'derived' | 'missing';

export type TemporalUpscalerDiagnosticFailureCode =
  | 'none'
  | 'wrong-velocity'
  | 'stale-history'
  | 'rejected-all-history'
  | 'extra-blur'
  | 'overshoot-sharpening'
  | 'missing-history-attribution-limited'
  | 'incomplete-or-mode-mismatch';

export type TemporalUpscalerFirstDeviationStep =
  | 'none'
  | 'reference-unavailable'
  | 'history-missing-unseeded'
  | 'input-velocity-or-dilate'
  | 'reprojection-or-disocclusion'
  | 'moire-anti-flicker'
  | 'shading-rejection-or-clamp'
  | 'final-history-blend';

export interface TemporalUpscalerAttributedValue<T> {
  readonly value: T | null;
  readonly provenance: TemporalUpscalerValueProvenance;
  readonly workIndex: number | null;
  readonly passLabel: string | null;
  readonly pipelineEntryPoint: string | null;
  readonly resourceId: string | null;
  readonly textureLabel: string | null;
  readonly binding: { readonly group: number; readonly binding: number } | null;
  readonly channels: string;
  readonly reason?: string;
}

/** Optional bounded GPU diagnostic blend record captured directly during diagnostic mode. */
export interface TemporalUpscalerMeasuredBlendPixel {
  readonly currentFilteredRgb: readonly [number, number, number];
  readonly rawHistoryRgb: readonly [number, number, number];
  readonly clampedHistoryRgb: readonly [number, number, number];
  readonly blendedHistoryRgb: readonly [number, number, number];
  readonly normalizedHistoryWeight: number;
  readonly normalizedCurrentWeight: number;
  readonly finalOutputRgb: readonly [number, number, number];
  readonly disoccluded?: boolean;
  readonly historySampleValid?: boolean;
  readonly resurrected?: boolean;
  readonly workIndex?: number;
  readonly resourceId?: string;
  readonly textureLabel?: string;
}

export interface TemporalUpscalerMeasuredBlendFrame {
  readonly width: number;
  readonly height: number;
  readonly regionOrigin?: readonly [number, number];
  readonly regionSize?: readonly [number, number];
  /** Packed 16 floats per pixel in region: [curr(3), rawHist(3), clampHist(3), blendHist(3), wHist, wCurr, out(2..)] or structured map. */
  readonly pixels:
    | ReadonlyMap<string, TemporalUpscalerMeasuredBlendPixel>
    | Readonly<Record<string, TemporalUpscalerMeasuredBlendPixel>>;
}

export interface TemporalUpscalerCapturedFrameEntry extends TemporalUpscalerTrajectoryFrameInput {
  readonly view?: string;
  readonly tapeBytes?: Uint8Array;
  /** True when history resources were intentionally stripped or unseeded in replay/capture. */
  readonly historyStripped?: boolean;
  /** Optional bounded GPU diagnostic blend readback recorded only when diagnostics mode was armed. */
  readonly measuredBlend?: TemporalUpscalerMeasuredBlendFrame;
}

export interface TemporalUpscalerRunBundle {
  readonly runId: string;
  readonly backend: string;
  readonly execution: 'compute' | 'raster';
  readonly defaultView?: string;
  readonly cliRunPath?: string;
  readonly frames: readonly TemporalUpscalerCapturedFrameEntry[];
  readonly evaluationOptions?: TemporalUpscalerTrajectoryEvaluationOptions;
}

export interface TemporalUpscalerRunSummaryOutput {
  readonly kind: 'temporal-upscaler-run-summary';
  readonly runId: string;
  readonly backend: string;
  readonly execution: 'compute' | 'raster';
  readonly view: string;
  readonly antialiasMode: TemporalUpscalerReportedAntialiasMode;
  readonly submittedFrameCount: number;
  readonly frameRange: readonly [number, number] | null;
  readonly failureCode: TemporalUpscalerDiagnosticFailureCode;
  readonly attributionLimited: boolean;
  readonly attributionLimitedFrames: readonly number[];
  readonly firstAnomalyFrame: number | null;
  readonly peakFrame: number | null;
  readonly recoveryFrame: number | null;
  readonly worstRegions: readonly (TemporalUpscalerWorstRegionSummary & {
    readonly replayCommand: string;
    readonly viewLink: string;
  })[];
  readonly trajectoryMetrics: {
    readonly ghostingPeakResidual: number;
    readonly ghostingStatus: TemporalUpscalerTrajectoryReport['ghosting']['status'];
    readonly sharpnessEdgeContrastRatio: number;
    readonly sharpnessThinLineBreakRate: number;
    readonly sharpnessOvershootPeak: number;
    readonly flickerP95Delta: number;
    readonly convergenceAllPassed: boolean;
  };
  readonly digests: {
    readonly referenceDigest: string;
    readonly captures: readonly {
      readonly submittedFrame: number;
      readonly tapeDigest: string | null;
      readonly tapePath: string | null;
      readonly unseededHistory: boolean;
    }[];
  };
  readonly replayCommands: readonly string[];
}

export {
  computeJacobianUpscaleFactor,
  decodeEncodedBoundaryWord,
  decodeEncodedJacobianWord,
  decodeEncodedVelocityWord,
  decodeHoleFillPolarVelocity,
  isHistoryPixelWithinOffsetBoundaryCpu,
  prevAtomicBufferIndexCpu,
  TEMPORAL_UPSCALER_DIAG_ENCODED_NO_BOUNDARY,
  TEMPORAL_UPSCALER_DIAG_IDENTITY_JACOBIAN,
  TEMPORAL_UPSCALER_DIAG_RF_FLAG_DISOCCLUDED,
  TEMPORAL_UPSCALER_DIAG_RF_FLAG_HOLE_FILLED,
  TEMPORAL_UPSCALER_DIAG_RF_FLAG_OFFSCREEN,
  TEMPORAL_UPSCALER_DIAG_RF_FLAG_PIXEL_ANIM,
  TEMPORAL_UPSCALER_DIAG_RF_FLAG_RESURRECTED,
  TEMPORAL_UPSCALER_DIAG_RF_FLAG_TRUSTED_JACOBIAN,
  TEMPORAL_UPSCALER_DIAG_ZERO_JACOBIAN,
  type TemporalUpscalerPixelOcclusionReprojectionTrace,
  type TemporalUpscalerPixelStage233Trace,
  type TemporalUpscalerStage232BufferReadbacks,
  type TemporalUpscalerStage233SnapshotContext,
};
export const TEMPORAL_UPSCALER_FEATURE_FLAG_INPUT_DILATED_PREV = 1;
export const TEMPORAL_UPSCALER_FEATURE_FLAG_REPROJECTION_FIELD = 2;
export const TEMPORAL_UPSCALER_FEATURE_FLAG_THIN_GEOMETRY = 4;
export const TEMPORAL_UPSCALER_FEATURE_FLAG_PIXEL_ANIMATION_CLAMP = 8;

export interface TemporalUpscalerDecodedFeatureFlags {
  readonly rawMask: number;
  readonly inputDilatedPrev: boolean;
  readonly reprojectionFieldEnabled: boolean;
  readonly thinGeometryEnabled: boolean;
  readonly pixelAnimationClampEnabled: boolean;
}

export function decodeTemporalUpscalerFeatureFlagsMask(
  rawMask: number,
): TemporalUpscalerDecodedFeatureFlags {
  const m = rawMask >>> 0;
  return {
    rawMask: m,
    inputDilatedPrev: (m & TEMPORAL_UPSCALER_FEATURE_FLAG_INPUT_DILATED_PREV) !== 0,
    reprojectionFieldEnabled: (m & TEMPORAL_UPSCALER_FEATURE_FLAG_REPROJECTION_FIELD) !== 0,
    thinGeometryEnabled: (m & TEMPORAL_UPSCALER_FEATURE_FLAG_THIN_GEOMETRY) !== 0,
    pixelAnimationClampEnabled: (m & TEMPORAL_UPSCALER_FEATURE_FLAG_PIXEL_ANIMATION_CLAMP) !== 0,
  };
}

export interface TemporalUpscalerTemporalTapFootprint {
  readonly uv: readonly [number, number];
  readonly motionUv: readonly [number, number];
  readonly previousUv: readonly [number, number];
  readonly texelPosition: readonly [number, number];
  readonly baseXY: readonly [number, number];
  readonly nearestXY: readonly [number, number];
  readonly bilinearTapsXY: readonly [
    readonly [number, number],
    readonly [number, number],
    readonly [number, number],
    readonly [number, number],
  ];
}

export interface TemporalUpscalerPixelAddressingTrace {
  readonly rawFeatureFlagsMask: number;
  readonly flags: TemporalUpscalerDecodedFeatureFlags;
  readonly validRects: {
    readonly input: readonly [0, 0, number, number];
    readonly previousInput: readonly [0, 0, number, number];
    readonly previousTemporal: readonly [0, 0, number, number];
    readonly history: readonly [0, 0, number, number];
    readonly output: readonly [0, 0, number, number];
  };
  readonly physicalTextureSizes: {
    readonly scene: readonly [number, number] | null;
    readonly previousTemporal: readonly [number, number] | null;
    readonly previousGuide: readonly [number, number] | null;
    readonly previousMoire: readonly [number, number] | null;
    readonly previousColor: readonly [number, number] | null;
    readonly colorOutput: readonly [number, number] | null;
  };
  readonly appliedPreviousJitterUv: readonly [number, number];
  readonly previousTemporalVelocityScale: readonly [number, number];
  readonly velocityScaleDomain: 'output-extent' | 'previous-temporal-texture-extent';
  readonly analyzeStage: TemporalUpscalerTemporalTapFootprint & {
    readonly previousGuideUv: readonly [number, number];
    readonly previousMoireXY: readonly [number, number] | null;
    readonly historyAccepted: boolean | null;
    readonly historyAcceptedProvenance: TemporalUpscalerValueProvenance;
  };
  readonly reconstructStage: TemporalUpscalerTemporalTapFootprint & {
    readonly parallaxAccepted: boolean | null;
    readonly parallaxAcceptedProvenance: TemporalUpscalerValueProvenance;
  };
  readonly bitMatch: {
    readonly layoutBitMatchesSecondaryCoverageContract: boolean | null;
    readonly previousTemporalPhysicalCoversValidRect: boolean | null;
    readonly analyzeAndReconstructShareLayoutDomain: boolean | null;
  };
}

export interface TemporalUpscalerDecodedParams {
  readonly jitterUv: readonly [number, number];
  readonly previousJitterUv: readonly [number, number];
  readonly inputSize: readonly [number, number];
  readonly previousInputSize: readonly [number, number];
  readonly historyValid: boolean;
  readonly analysisValid: boolean;
  readonly frameIndex: number;
  readonly hasSecondary: boolean;
  readonly hasCoverage: boolean;
  readonly deltaSeconds: number;
  readonly outputSize: readonly [number, number];
  readonly historyScale: number;
  readonly exposure: number;
  readonly previousExposure: number;
  readonly resurrectionAvailable: boolean;
  readonly featureFlagsMask?: number;
  readonly dilatedPrev: boolean;
  readonly reprojectionFieldEnabled: boolean;
  readonly thinGeometryEnabled: boolean;
  readonly pixelAnimationClampEnabled?: boolean;
  readonly depthModel?: readonly [number, number, number, number];
  readonly projectionZ?: readonly [number, number, number, number];
  readonly clipToPrevClip?: readonly number[];
  readonly rotationalClipToPrevClip?: readonly number[];
  readonly atomicInputExtent?: readonly [number, number];
  readonly prevPreExposureRatio?: number;
  readonly resurrectionPreExposureRatio?: number;
  readonly translucencyFlags?: number;
  readonly translucencyValidRect?: readonly [number, number, number, number];
  readonly updateQuality?: TemporalUpscalerDiagUpdateQuality;
  readonly spatialAaQuality?: 0 | 1 | 2;
  readonly spatialAaIterations?: 0 | 3 | 8;
  readonly maxSampleCount?: number;
}

export interface TemporalUpscalerPixelTraceRecord {
  readonly submittedFrame: number;
  readonly view: string;
  readonly outputXY: readonly [number, number];
  readonly dimensions: {
    readonly inputWidth: number;
    readonly inputHeight: number;
    readonly previousInputWidth: number;
    readonly previousInputHeight: number;
    readonly outputWidth: number;
    readonly outputHeight: number;
    readonly historyWidth: number;
    readonly historyHeight: number;
    readonly renderScale: number;
    readonly historyScale: number;
  };
  readonly jitter: {
    readonly currentUv: readonly [number, number];
    readonly currentInputPixels: readonly [number, number];
    readonly previousUv: readonly [number, number];
    readonly previousInputPixels: readonly [number, number];
  };
  readonly velocity: {
    readonly units: 'uv-and-output-pixels';
    readonly dilatedMotionUv: readonly [number, number];
    readonly effectiveMotionUv: readonly [number, number];
    readonly outputPixelVelocity: readonly [number, number];
    readonly outputPixelSpeed: number;
    readonly directionDegrees: number;
    readonly hasDilateOffset: boolean;
    readonly dilateOffset: readonly [number, number];
    readonly jacobian2x2: readonly [number, number, number, number] | null;
    readonly jacobianProvenance?: TemporalUpscalerValueProvenance;
  };
  readonly depth: {
    readonly viewDepth: number;
    readonly validDepth: boolean;
    readonly depthEdge: boolean;
  };
  readonly landing: {
    readonly outputUv: readonly [number, number];
    readonly jitteredInputUv: readonly [number, number];
    readonly inputPixel: readonly [number, number];
    readonly kernelPixel: readonly [number, number];
    readonly dInputKO: readonly [number, number];
    readonly previousUv: readonly [number, number];
    readonly previousOutputXY: readonly [number, number];
    readonly insidePreviousViewport: boolean;
  };
  readonly addressing: TemporalUpscalerPixelAddressingTrace;
  readonly occlusionAndReprojectionField?: TemporalUpscalerPixelOcclusionReprojectionTrace;
  readonly stage231?: TemporalUpscalerPixelAddressingTrace;
  readonly stage232?: TemporalUpscalerPixelOcclusionReprojectionTrace;
  readonly stage233?: TemporalUpscalerPixelStage233Trace;
  readonly stage234?: TemporalUpscalerPixelStage234Trace;
  readonly stage235?: TemporalUpscalerPixelStage235Trace;
  readonly stageAudit?: readonly TemporalUpscalerStageStepAudit[];
  readonly validityAndRejection: {
    readonly historyValidParam: boolean;
    readonly analysisValidParam: boolean;
    readonly disoccluded: boolean;
    readonly resurrected: boolean;
    readonly lowFrequencyRejection: number;
    readonly disableHistoryClamp: number;
    readonly decreaseValidityMultiplier: number;
    readonly spatialAaActive: boolean;
    readonly spatialAaOffset: readonly [number, number];
    readonly reactive: number;
  };
  readonly antiFlicker: {
    readonly moireLuma: number;
    readonly moireGradient: number;
    readonly moireTotalVariation: number;
    readonly moireCount: number;
    readonly moireError: number;
    readonly isMovingMask: number;
    readonly thinGeometryRelaxation: number;
  };
  readonly accumulation: {
    readonly previousValidity: TemporalUpscalerAttributedValue<number>;
    readonly clampedPrevValidity: TemporalUpscalerAttributedValue<number>;
    readonly outputValidity: TemporalUpscalerAttributedValue<number>;
    readonly accumulatedSamples: TemporalUpscalerAttributedValue<number>;
  };
  readonly historySource: {
    readonly kind:
      | 'previous-frame'
      | 'resurrection-snapshot'
      | 'rejected-current-only'
      | 'missing-history';
    readonly sourceSubmittedFrame: number | null;
    readonly resourceId: string | null;
    readonly textureLabel: string | null;
    readonly unseeded: boolean;
  };
  readonly finalBlend: {
    readonly currentFilteredColor: TemporalUpscalerAttributedValue<
      readonly [number, number, number]
    >;
    readonly rawHistoryColor: TemporalUpscalerAttributedValue<
      readonly [number, number, number] | null
    >;
    readonly clampedHistoryColor: TemporalUpscalerAttributedValue<
      readonly [number, number, number] | null
    >;
    readonly blendedHistoryColor: TemporalUpscalerAttributedValue<
      readonly [number, number, number] | null
    >;
    readonly normalizedHistoryWeight: TemporalUpscalerAttributedValue<number | null>;
    readonly normalizedCurrentWeight: TemporalUpscalerAttributedValue<number | null>;
    readonly finalOutputColor: TemporalUpscalerAttributedValue<
      readonly [number, number, number] | null
    >;
    readonly liveObservedOutputColor: readonly [number, number, number] | null;
    readonly referenceColor: readonly [number, number, number] | null;
    readonly outputErrorL1: number | null;
  };
  readonly attributionLimited: boolean;
  readonly attributionLimitedStep: string | null;
  readonly firstDeviation: {
    readonly step: TemporalUpscalerFirstDeviationStep;
    readonly detail: string;
  };
}

export interface TemporalUpscalerPixelTraceOutput {
  readonly kind: 'temporal-upscaler-pixel-trace';
  readonly runId: string;
  readonly backend: string;
  readonly view: string;
  readonly submittedFrame: number;
  readonly outputXY: readonly [number, number];
  readonly failureCode: TemporalUpscalerDiagnosticFailureCode;
  readonly replayCommand: string;
  readonly viewLink: string;
  readonly center: TemporalUpscalerPixelTraceRecord;
  readonly patch: readonly TemporalUpscalerPixelTraceRecord[];
  /** Multi-frame backward trace that follows reprojected surface coordinates each frame. */
  readonly surfaceTrack: readonly {
    readonly submittedFrame: number;
    readonly trackedOutputXY: readonly [number, number];
    readonly stopReason: 'tracked' | 'offscreen' | 'disoccluded' | 'first-frame' | 'missing-frame';
    readonly trace: TemporalUpscalerPixelTraceRecord | null;
  }[];
}

export interface TemporalUpscalerReplayedStageTexels {
  readonly width: number;
  readonly height: number;
  readonly format: string;
  readonly resourceId: string;
  readonly textureLabel: string;
  readonly workIndex: number;
  readonly passLabel: string;
  readonly entryPoint: string;
  readonly binding: { readonly group: number; readonly binding: number } | null;
  readonly unseeded: boolean;
  readonly rgba: Float32Array;
}

export interface TemporalUpscalerFrameDiagnosticGrid {
  readonly params: TemporalUpscalerDecodedParams;
  readonly model: FrameModel;
  readonly unseededIds: ReadonlySet<string>;
  readonly scene: TemporalUpscalerReplayedStageTexels | null;
  readonly dilated: TemporalUpscalerReplayedStageTexels | null;
  readonly dilateEdge: TemporalUpscalerReplayedStageTexels | null;
  readonly reprojectionField: TemporalUpscalerReplayedStageTexels | null;
  readonly inputGcs: TemporalUpscalerReplayedStageTexels | null;
  readonly historyGcs: TemporalUpscalerReplayedStageTexels | null;
  readonly decimate: TemporalUpscalerReplayedStageTexels | null;
  readonly moireHistory: TemporalUpscalerReplayedStageTexels | null;
  readonly moireError: TemporalUpscalerReplayedStageTexels | null;
  readonly decision: TemporalUpscalerReplayedStageTexels | null;
  readonly spatial: TemporalUpscalerReplayedStageTexels | null;
  readonly previousTemporal?: TemporalUpscalerReplayedStageTexels | null;
  readonly previousGuide?: TemporalUpscalerReplayedStageTexels | null;
  readonly previousMoire?: TemporalUpscalerReplayedStageTexels | null;
  readonly previousColor: TemporalUpscalerReplayedStageTexels | null;
  readonly previousMetadata: TemporalUpscalerReplayedStageTexels | null;
  readonly resurrectedColor: TemporalUpscalerReplayedStageTexels | null;
  readonly resurrectedMetadata: TemporalUpscalerReplayedStageTexels | null;
  readonly thinGeometry: TemporalUpscalerReplayedStageTexels | null;
  readonly currentCoverage?: TemporalUpscalerReplayedStageTexels | null;
  readonly previousCoverage?: TemporalUpscalerReplayedStageTexels | null;
  readonly historyCoverageOutput?: TemporalUpscalerReplayedStageTexels | null;
  readonly clampEnergy?: TemporalUpscalerReplayedStageTexels | null;
  readonly clampDelta?: TemporalUpscalerReplayedStageTexels | null;
  readonly colorOutput: TemporalUpscalerReplayedStageTexels | null;
  readonly metadataOutput: TemporalUpscalerReplayedStageTexels | null;
  readonly resolvedOutput: TemporalUpscalerReplayedStageTexels | null;
  readonly stage232?: TemporalUpscalerStage232BufferReadbacks | null;
  readonly previousCommittedProducer?: {
    readonly leanTemporal: boolean;
    readonly hasSecondaryOrCoverage: boolean;
  } | null;
  readonly stage233?: {
    readonly snapshot?: TemporalUpscalerStage233SnapshotContext | null;
    readonly candidateTileTriggeredByTile?: Readonly<Record<string, boolean>>;
  } | null;
  readonly thinParams?: TemporalUpscalerDecodedThinParams | null;
}

const TEMPORAL_UPSCALER_HISTORY_SAMPLE_COUNT = 16.0;

function mapFailureCode(
  degradation: TemporalUpscalerDegradationKind,
  attributionLimited: boolean,
): TemporalUpscalerDiagnosticFailureCode {
  if (degradation === 'incomplete-or-mode-mismatch') return 'incomplete-or-mode-mismatch';
  if (attributionLimited && degradation !== 'healthy') return 'missing-history-attribution-limited';
  if (degradation === 'healthy') {
    return attributionLimited ? 'missing-history-attribution-limited' : 'none';
  }
  return degradation;
}

function hashFloatFrames(frames: readonly TemporalUpscalerCapturedFrameEntry[]): string {
  const summary = frames
    .map((f) => {
      let acc = 0;
      for (let i = 0; i < Math.min(256, f.referenceLinear.length); i++) {
        acc += Math.round((f.referenceLinear[i] ?? 0) * 10000);
      }
      return `${f.submittedFrame}:${f.outputWidth}x${f.outputHeight}:${acc}`;
    })
    .join('|');
  return tapeDigest(new TextEncoder().encode(summary));
}

function buildTraceCliCommand(
  cliRunPath: string,
  view: string,
  frame: number,
  x: number,
  y: number,
): string {
  return `forgeax rhi temporalUpscaler --run ${cliRunPath} --view ${view} --frame ${frame} --x ${x} --y ${y} --track 4 --json`;
}

function buildTraceViewLink(
  runId: string,
  view: string,
  frame: number,
  x: number,
  y: number,
): string {
  return `?run=${encodeURIComponent(runId)}&view=${encodeURIComponent(view)}&frame=${frame}&x=${x}&y=${y}#trace`;
}

function checkFrameUnseededHistory(entry: TemporalUpscalerCapturedFrameEntry): boolean {
  if (entry.historyStripped === true) return true;
  if (entry.tapeBytes === undefined) return false;
  const decoded = decodeTape(entry.tapeBytes);
  if (!decoded.ok) return false;
  const model = buildFrameModel(decoded.value);
  return model.unseededResources.some((u) => {
    const res = model.resources.find((r) => r.resourceId === u.resourceId);
    const label = String(
      (res?.descriptor as { desc?: { label?: string } } | undefined)?.desc?.label ?? '',
    );
    return /temporal-upscaler-(?:history|guide|moire)/i.test(label);
  });
}

export function summarizeTemporalUpscalerRun(
  bundle: TemporalUpscalerRunBundle,
  requestedView?: string,
): TemporalUpscalerRunSummaryOutput {
  const view = requestedView ?? bundle.defaultView ?? 'primary';
  const viewFrames = bundle.frames.filter((f) => (f.view ?? view) === view);
  const report = evaluateTemporalUpscalerTrajectory(viewFrames, bundle.evaluationOptions);
  const cliPath = bundle.cliRunPath ?? `${bundle.runId}.temporal-upscaler-run.json`;

  const captures = viewFrames.map((f) => {
    const digest = f.tapeDigest ?? (f.tapeBytes !== undefined ? tapeDigest(f.tapeBytes) : null);
    return {
      submittedFrame: f.submittedFrame,
      tapeDigest: digest,
      tapePath: f.tapePath ?? null,
      unseededHistory: checkFrameUnseededHistory(f),
    };
  });
  const attributionLimitedFrames = captures
    .filter((c) => c.unseededHistory)
    .map((c) => c.submittedFrame);
  const attributionLimited = attributionLimitedFrames.length > 0;
  const failureCode = mapFailureCode(report.degradation.kind, attributionLimited);

  const worstRegions = report.worstRegions.map((region) => ({
    ...region,
    replayCommand: buildTraceCliCommand(
      cliPath,
      view,
      region.peakFrame,
      region.peakPixel[0],
      region.peakPixel[1],
    ),
    viewLink: buildTraceViewLink(
      bundle.runId,
      view,
      region.peakFrame,
      region.peakPixel[0],
      region.peakPixel[1],
    ),
  }));

  const modes = new Set(viewFrames.map((f) => f.antialiasMode));
  const antialiasMode: TemporalUpscalerReportedAntialiasMode =
    modes.size === 1 ? (viewFrames[0]?.antialiasMode ?? 'temporal-upscaler') : 'fallback';
  const firstFrame = viewFrames[0]?.submittedFrame;
  const lastFrame = viewFrames.at(-1)?.submittedFrame;

  return {
    kind: 'temporal-upscaler-run-summary',
    runId: bundle.runId,
    backend: bundle.backend,
    execution: bundle.execution,
    view,
    antialiasMode,
    submittedFrameCount: viewFrames.length,
    frameRange:
      firstFrame !== undefined && lastFrame !== undefined ? [firstFrame, lastFrame] : null,
    failureCode,
    attributionLimited,
    attributionLimitedFrames,
    firstAnomalyFrame: report.degradation.firstAnomalyFrame,
    peakFrame: report.degradation.peakFrame ?? worstRegions[0]?.peakFrame ?? null,
    recoveryFrame: report.degradation.recoveryFrame ?? worstRegions[0]?.recoveryFrame ?? null,
    worstRegions,
    trajectoryMetrics: {
      ghostingPeakResidual: report.ghosting.peakResidual,
      ghostingStatus: report.ghosting.status,
      sharpnessEdgeContrastRatio: report.sharpness.edgeContrastRatio,
      sharpnessThinLineBreakRate: report.sharpness.thinLineBreakRate,
      sharpnessOvershootPeak: report.sharpness.overshootPeak,
      flickerP95Delta: report.flicker.p95ErrorDelta,
      convergenceAllPassed: report.convergence.every((c) => c.converged),
    },
    digests: {
      referenceDigest: hashFloatFrames(viewFrames),
      captures,
    },
    replayCommands: worstRegions.map((r) => r.replayCommand),
  };
}

function readF32At(f32: Float32Array, idx: number, fallback: number): number {
  const v = f32[idx];
  return v !== undefined && Number.isFinite(v) ? v : fallback;
}

function readPosF32At(f32: Float32Array, idx: number, fallback: number): number {
  const v = readF32At(f32, idx, fallback);
  return v > 0 ? v : fallback;
}

export function decodeTemporalUpscalerParamsBuffer(
  bytes: Uint8Array,
): TemporalUpscalerDecodedParams {
  const padded = new Uint8Array(336);
  padded.set(bytes.subarray(0, Math.min(336, bytes.byteLength)));
  const f32 = new Float32Array(padded.buffer);
  const u32 = new Uint32Array(padded.buffer);
  const rawHistScale = readF32At(f32, 19, 0);
  const decodedFlags = decodeTemporalUpscalerFeatureFlagsMask(u32[78] ?? 0);
  const rawExp = readPosF32At(f32, 22, 1);
  const oneOverPreExp = bytes.byteLength >= 336 ? readPosF32At(f32, 80, 1) : 1;
  return {
    jitterUv: [readF32At(f32, 0, 0), readF32At(f32, 1, 0)],
    previousJitterUv: [readF32At(f32, 2, 0), readF32At(f32, 3, 0)],
    inputSize: [Math.max(1, readF32At(f32, 4, 1)), Math.max(1, readF32At(f32, 5, 1))],
    previousInputSize: [Math.max(1, readF32At(f32, 6, 1)), Math.max(1, readF32At(f32, 7, 1))],
    historyValid: Boolean(u32[8]),
    analysisValid: Boolean(u32[9]),
    frameIndex: u32[10] ?? 0,
    ...decodePackedSecondaryQualityWord(u32[11] ?? 0),
    hasCoverage: Boolean(u32[12]),
    deltaSeconds: readF32At(f32, 13, 1 / 60),
    outputSize: [Math.max(1, readF32At(f32, 14, 1)), Math.max(1, readF32At(f32, 15, 1))],
    historyScale: rawHistScale > 1.01 ? rawHistScale : 1.0,
    exposure: rawExp * oneOverPreExp,
    previousExposure: readPosF32At(f32, 23, 1),
    resurrectionAvailable: Boolean(u32[76]),
    featureFlagsMask: decodedFlags.rawMask,
    dilatedPrev: decodedFlags.inputDilatedPrev,
    reprojectionFieldEnabled: decodedFlags.reprojectionFieldEnabled,
    thinGeometryEnabled: decodedFlags.thinGeometryEnabled,
    pixelAnimationClampEnabled: decodedFlags.pixelAnimationClampEnabled,
    depthModel: [
      readF32At(f32, 16, 0),
      readF32At(f32, 17, 0),
      readF32At(f32, 18, 0),
      readF32At(f32, 19, 0),
    ],
    projectionZ: [
      readF32At(f32, 56, 0),
      readF32At(f32, 57, 0),
      readF32At(f32, 58, 0),
      readF32At(f32, 59, 0),
    ],
    clipToPrevClip: Array.from({ length: 16 }, (_, idx) =>
      readF32At(f32, 24 + idx, idx % 5 === 0 ? 1 : 0),
    ),
    rotationalClipToPrevClip: Array.from({ length: 16 }, (_, idx) =>
      readF32At(f32, 40 + idx, idx % 5 === 0 ? 1 : 0),
    ),
    prevPreExposureRatio: bytes.byteLength >= 336 ? readPosF32At(f32, 81, 1) : 1,
    resurrectionPreExposureRatio: bytes.byteLength >= 336 ? readPosF32At(f32, 82, 1) : 1,
    translucencyFlags: (u32[79] ?? 0) & 0xf,
    translucencyValidRect: [
      ((u32[78] ?? 0) >>> 4) & 0x3fff,
      ((u32[78] ?? 0) >>> 18) & 0x3fff,
      ((u32[79] ?? 0) >>> 4) & 0x3fff || Math.max(1, Math.round(readF32At(f32, 4, 1))),
      ((u32[79] ?? 0) >>> 18) & 0x3fff || Math.max(1, Math.round(readF32At(f32, 5, 1))),
    ],
    ...(bytes.byteLength >= 336 && (u32[83] ?? 0) !== 0
      ? {
          atomicInputExtent: [
            Math.max(1, (u32[83] ?? 0) & 0xffff),
            Math.max(1, ((u32[83] ?? 0) >>> 16) & 0xffff),
          ] as const,
        }
      : {}),
  };
}

function resourceDescriptorInfo(
  model: FrameModel,
  resourceId: string,
): {
  readonly label: string;
  readonly width: number;
  readonly height: number;
  readonly format: string;
  readonly byteSize: number;
} {
  const entry = model.resources.find((r) => r.resourceId === resourceId);
  const desc = (
    entry?.descriptor as {
      desc?: {
        label?: string;
        format?: string;
        size?: number | { width?: number; height?: number } | readonly number[];
      };
    }
  )?.desc;
  let resolvedId = resourceId;
  let targetDesc = desc;
  if (entry?.kind === 'texture-view' || entry?.kind === 'textureView') {
    const descObj = entry.descriptor as {
      sourceHandleId?: string;
      textureHandleId?: string;
    } | null;
    const parentId = descObj?.sourceHandleId ?? descObj?.textureHandleId;
    if (parentId !== undefined) {
      resolvedId = parentId;
      const parent = model.resources.find((r) => r.resourceId === parentId);
      targetDesc =
        (parent?.descriptor as typeof entry.descriptor & { desc?: typeof desc })?.desc ?? desc;
    }
  }
  const sz = targetDesc?.size;
  let width = 1;
  let height = 1;
  let byteSize = 336;
  if (typeof sz === 'number') {
    byteSize = sz;
  } else if (Array.isArray(sz)) {
    width = Number(sz[0] ?? 1);
    height = Number(sz[1] ?? 1);
  } else if (sz && typeof sz === 'object') {
    width = Number((sz as { width?: number }).width ?? 1);
    height = Number((sz as { height?: number }).height ?? 1);
  }
  return {
    label: String(targetDesc?.label ?? desc?.label ?? resolvedId),
    width: Math.max(1, width),
    height: Math.max(1, height),
    format: String(targetDesc?.format ?? 'rgba16float'),
    byteSize,
  };
}

function parentTextureId(model: FrameModel, id: string): string {
  const entry = model.resources.find((r) => r.resourceId === id);
  if (entry?.kind === 'texture-view' || entry?.kind === 'textureView') {
    const descObj = entry.descriptor as {
      sourceHandleId?: string;
      textureHandleId?: string;
    } | null;
    const texId = descObj?.sourceHandleId ?? descObj?.textureHandleId;
    if (texId !== undefined) return texId;
  }
  return id;
}

function findTemporalUpscalerWork(model: FrameModel, entryPrefix: string): WorkEntry | undefined {
  const matches = model.works.filter((w) =>
    w.pipeline.shaders.some(
      (s) => s.entryPoint === entryPrefix || s.entryPoint === `${entryPrefix}_fragment`,
    ),
  );
  return matches.at(-1);
}

function passLabelOfWork(model: FrameModel, work: WorkEntry): string {
  const p = summarizePasses(model).find((ps) => ps.passIndex === work.passIndex);
  return p?.label ?? `pass:${work.passIndex}`;
}

function entryPointOfWork(work: WorkEntry): string {
  return (
    work.pipeline.shaders.find((s) => s.entryPoint !== 'temporal_upscaler_fullscreen')
      ?.entryPoint ?? 'unknown'
  );
}

function decodeRgba16FloatRows(
  bytes: Uint8Array,
  width: number,
  height: number,
  stride: number,
): Float32Array {
  const out = new Float32Array(width * height * 4);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const off = y * stride + x * 8;
      if (off + 8 > bytes.byteLength) continue;
      const dst = (y * width + x) * 4;
      out[dst] = halfFloat.f16ToF32(dv.getUint16(off, true));
      out[dst + 1] = halfFloat.f16ToF32(dv.getUint16(off + 2, true));
      out[dst + 2] = halfFloat.f16ToF32(dv.getUint16(off + 4, true));
      out[dst + 3] = halfFloat.f16ToF32(dv.getUint16(off + 6, true));
    }
  }
  return out;
}

function decodeRgba8Rows(
  bytes: Uint8Array,
  width: number,
  height: number,
  stride: number,
  swapBgra: boolean,
): Float32Array {
  const out = new Float32Array(width * height * 4);
  const rOff = swapBgra ? 2 : 0;
  const bOff = swapBgra ? 0 : 2;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const off = y * stride + x * 4;
      if (off + 4 > bytes.byteLength) continue;
      const dst = (y * width + x) * 4;
      out[dst] = (bytes[off + rOff] ?? 0) / 255;
      out[dst + 1] = (bytes[off + 1] ?? 0) / 255;
      out[dst + 2] = (bytes[off + bOff] ?? 0) / 255;
      out[dst + 3] = (bytes[off + 3] ?? 0) / 255;
    }
  }
  return out;
}

function decodeTextureToFloatRgba(
  bytes: Uint8Array,
  width: number,
  height: number,
  format: string,
  bytesPerRow?: number,
): Float32Array {
  if (format === 'rgba16float') {
    return decodeRgba16FloatRows(bytes, width, height, bytesPerRow ?? width * 8);
  }
  if (format === 'rgba8unorm' || format === 'bgra8unorm' || format === 'rgba8unorm-srgb') {
    return decodeRgba8Rows(
      bytes,
      width,
      height,
      bytesPerRow ?? width * 4,
      format.startsWith('bgra'),
    );
  }
  const out = new Float32Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const px = decodeTexelRaw(bytes, format, width, height, x, y);
      if (px === null) continue;
      const dst = (y * width + x) * 4;
      out[dst] = px[0];
      out[dst + 1] = px[1];
      out[dst + 2] = px[2];
      out[dst + 3] = px[3];
    }
  }
  return out;
}

type GridStageKey = keyof Omit<
  TemporalUpscalerFrameDiagnosticGrid,
  | 'params'
  | 'model'
  | 'unseededIds'
  | 'stage232'
  | 'previousCommittedProducer'
  | 'stage233'
  | 'thinParams'
>;

interface PendingGridSlot {
  readonly key: GridStageKey;
  readonly work: WorkEntry;
  readonly texId: string;
  readonly binding: { readonly group: number; readonly binding: number } | null;
  readonly beforeWork?: boolean;
}

async function readReconstructParams(
  model: FrameModel,
  reconstruct: WorkEntry,
  session: ReplaySession,
): Promise<TemporalUpscalerDecodedParams> {
  const b = reconstruct.bindings.find((x) => x.groupIndex === 0 && x.binding === 13);
  if (b !== undefined) {
    const info = resourceDescriptorInfo(model, String(b.resourceId));
    const offset = (b.bufferOffset ?? 0) + (b.dynamicOffset ?? 0);
    const size = b.bufferSize ?? Math.min(336, Math.max(64, info.byteSize - offset));
    const readRes = await session.readAtWorks([
      {
        resourceId: String(b.resourceId),
        workIndex: reconstruct.workIndex,
        subresource: { offset, size },
      },
    ]);
    if (readRes.ok && readRes.value[0]?.ok) {
      return decodeTemporalUpscalerParamsBuffer(readRes.value[0].value.bytes);
    }
  }
  return decodeTemporalUpscalerParamsBuffer(new Uint8Array(0));
}

function collectPendingTemporalUpscalerGridSlots(
  model: FrameModel,
  reconstruct: WorkEntry,
): PendingGridSlot[] {
  const slots: PendingGridSlot[] = [];
  const pushBinding = (
    key: GridStageKey,
    work: WorkEntry | undefined,
    bindingIndex: number,
    beforeWork = false,
  ) => {
    const b = work?.bindings.find((x) => x.groupIndex === 0 && x.binding === bindingIndex);
    if (!work || !b) return;
    slots.push({
      key,
      work,
      texId: parentTextureId(model, String(b.resourceId)),
      binding: { group: 0, binding: bindingIndex },
      beforeWork,
    });
  };
  const pushOutput = (
    key: GridStageKey,
    work: WorkEntry | undefined,
    sbIdx: number,
    attIdx: number,
  ) => {
    if (!work) return;
    const sb = work.bindings.find(
      (x) =>
        x.groupIndex === 0 &&
        x.binding === sbIdx &&
        (x.access === 'write' || x.access === 'read-write'),
    );
    if (sb) {
      slots.push({
        key,
        work,
        texId: parentTextureId(model, String(sb.resourceId)),
        binding: { group: 0, binding: sbIdx },
      });
      return;
    }
    const attId = work.attachments?.colorViewHandleIds[attIdx];
    if (attId !== undefined && attId !== null) {
      slots.push({ key, work, texId: parentTextureId(model, String(attId)), binding: null });
    }
  };

  pushBinding('scene', reconstruct, 0);
  pushBinding('dilated', reconstruct, 1);
  pushBinding('previousColor', reconstruct, 2, true);
  pushBinding('previousTemporal', reconstruct, 3, true);
  pushBinding('previousMetadata', reconstruct, 4, true);
  pushBinding('decision', reconstruct, 5);
  if (findTemporalUpscalerWork(model, 'temporal_upscaler_spatial') !== undefined) {
    pushBinding('spatial', reconstruct, 8);
  }
  pushBinding('resurrectedColor', reconstruct, 9, true);
  pushBinding('resurrectedMetadata', reconstruct, 10, true);
  pushBinding('dilateEdge', reconstruct, 11);

  pushOutput('dilateEdge', findTemporalUpscalerWork(model, 'temporal_upscaler_dilate'), 4, 1);
  const analyze = findTemporalUpscalerWork(model, 'temporal_upscaler_analyze');
  pushBinding('previousGuide', analyze, 2, true);
  pushBinding('previousMoire', analyze, 3, true);
  pushOutput('inputGcs', analyze, 9, 0);
  pushOutput('historyGcs', analyze, 10, 1);
  pushOutput('decimate', analyze, 12, 3);
  const moireHist = findTemporalUpscalerWork(model, 'temporal_upscaler_moire_history');
  pushOutput('moireHistory', moireHist, 7, 0);
  pushOutput('moireError', moireHist, 8, 1);
  const measureCovWork = findTemporalUpscalerWork(model, 'temporal_upscaler_measure_coverage');
  pushOutput('currentCoverage', measureCovWork, 5, 0);
  const detectThinWork = findTemporalUpscalerWork(model, 'temporal_upscaler_detect_thin_geometry');
  pushBinding('previousCoverage', detectThinWork, 1, true);
  const weightRelaxWork = findTemporalUpscalerWork(model, 'temporal_upscaler_weight_relaxation');
  if (weightRelaxWork) {
    pushOutput('thinGeometry', weightRelaxWork, 5, 0);
    pushOutput('historyCoverageOutput', weightRelaxWork, 6, 1);
  } else if (detectThinWork) {
    pushOutput('thinGeometry', detectThinWork, 9, 0);
    pushOutput('historyCoverageOutput', detectThinWork, 10, 1);
  }
  const measureWork = findTemporalUpscalerWork(model, 'temporal_upscaler_measure');
  pushOutput('clampEnergy', measureWork, 6, 0);
  pushOutput('clampDelta', measureWork, 7, 1);

  pushOutput('colorOutput', reconstruct, 14, 0);
  const verifiedMetaSlot = resolveVerifiedReconstructMetadataSlot(model, reconstruct);
  if (verifiedMetaSlot !== null) {
    slots.push(verifiedMetaSlot);
  }
  pushOutput('resolvedOutput', findTemporalUpscalerWork(model, 'temporal_upscaler_resolve'), 3, 0);
  return slots;
}

function resolveReconstructColorOutputTexId(
  model: FrameModel,
  reconstruct: WorkEntry,
): string | null {
  if (reconstruct.kind === 'dispatchWorkgroups') {
    const sb = reconstruct.bindings.find(
      (x) =>
        x.groupIndex === 0 &&
        x.binding === 14 &&
        (x.access === 'write' || x.access === 'read-write'),
    );
    return sb ? parentTextureId(model, String(sb.resourceId)) : null;
  }
  const attId = reconstruct.attachments?.colorViewHandleIds[0];
  return attId !== undefined && attId !== null ? parentTextureId(model, String(attId)) : null;
}

function isCompatibleMetadataTexture(
  model: FrameModel,
  metaTexId: string,
  colorTexId: string,
  colorW: number,
  colorH: number,
): boolean {
  if (metaTexId === colorTexId) return false;
  const info = resourceDescriptorInfo(model, metaTexId);
  return info.format === 'rgba8unorm' && info.width === colorW && info.height === colorH;
}

function resolveComputeMetadataSlotWithoutSource(
  model: FrameModel,
  reconstruct: WorkEntry,
  colorTexId: string,
  colorW: number,
  colorH: number,
): PendingGridSlot | null {
  const findWriteTex = (idx: number) => {
    const sb = reconstruct.bindings.find(
      (x) =>
        x.groupIndex === 0 &&
        x.binding === idx &&
        (x.access === 'write' || x.access === 'read-write'),
    );
    return sb ? parentTextureId(model, String(sb.resourceId)) : null;
  };
  const t15 = findWriteTex(15);
  const t16 = findWriteTex(16);
  const ok15 = t15 !== null && isCompatibleMetadataTexture(model, t15, colorTexId, colorW, colorH);
  const ok16 = t16 !== null && isCompatibleMetadataTexture(model, t16, colorTexId, colorW, colorH);
  if (ok15 && !ok16 && t15 !== null) {
    return {
      key: 'metadataOutput',
      work: reconstruct,
      texId: t15,
      binding: { group: 0, binding: 15 },
    };
  }
  if (ok16 && !ok15 && t15 !== null && t16 !== null) {
    const t15Info = resourceDescriptorInfo(model, t15);
    const isFloatTemporal =
      (t15Info.format === 'rgba16float' || t15Info.format === 'rgba32float') &&
      t15Info.width === colorW &&
      t15Info.height === colorH;
    if (isFloatTemporal) {
      return {
        key: 'metadataOutput',
        work: reconstruct,
        texId: t16,
        binding: { group: 0, binding: 16 },
      };
    }
  }
  return null;
}

function resolveVerifiedReconstructMetadataSlot(
  model: FrameModel,
  reconstruct: WorkEntry,
): PendingGridSlot | null {
  const colorTexId = resolveReconstructColorOutputTexId(model, reconstruct);
  if (colorTexId === null) return null;
  const colorInfo = resourceDescriptorInfo(model, colorTexId);
  if (reconstruct.kind === 'dispatchWorkgroups') {
    const computeSrc =
      reconstruct.pipeline.shaders.find((s) => s.stage === 'compute')?.source ?? null;
    if (computeSrc === null) {
      return resolveComputeMetadataSlotWithoutSource(
        model,
        reconstruct,
        colorTexId,
        colorInfo.width,
        colorInfo.height,
      );
    }
    const decl =
      /@group\(\s*0\s*\)\s*@binding\(\s*(\d+)\s*\)\s*var\s+metadataOutput\s*:\s*texture_storage_2d<\s*([a-z0-9_]+)\s*,\s*write\s*>/i.exec(
        computeSrc,
      );
    if (!decl || decl[2]?.toLowerCase() !== 'rgba8unorm') return null;
    const bIdx = Number(decl[1]);
    const hasTemporalOut = /@binding\(\s*15\s*\)\s*var\s+temporalOutput\b/.test(computeSrc);
    if ((hasTemporalOut && bIdx !== 16) || (!hasTemporalOut && bIdx !== 15)) return null;
    const sb = reconstruct.bindings.find(
      (x) =>
        x.groupIndex === 0 &&
        x.binding === bIdx &&
        (x.access === 'write' || x.access === 'read-write'),
    );
    if (!sb) return null;
    const texId = parentTextureId(model, String(sb.resourceId));
    if (!isCompatibleMetadataTexture(model, texId, colorTexId, colorInfo.width, colorInfo.height)) {
      return null;
    }
    return {
      key: 'metadataOutput',
      work: reconstruct,
      texId,
      binding: { group: 0, binding: bIdx },
    };
  }
  const fragSrc = reconstruct.pipeline.shaders.find((s) => s.stage === 'fragment')?.source ?? null;
  let locIdx = 2;
  if (fragSrc !== null) {
    const locMatch = /@location\(\s*(\d+)\s*\)\s*metadata\b/.exec(fragSrc);
    if (!locMatch) return null;
    locIdx = Number(locMatch[1]);
  }
  const attId = reconstruct.attachments?.colorViewHandleIds[locIdx];
  if (attId === undefined || attId === null) return null;
  const texId = parentTextureId(model, String(attId));
  if (!isCompatibleMetadataTexture(model, texId, colorTexId, colorInfo.width, colorInfo.height)) {
    return null;
  }
  return { key: 'metadataOutput', work: reconstruct, texId, binding: null };
}

function deduplicateValidTextureSlots(
  model: FrameModel,
  slots: readonly PendingGridSlot[],
): PendingGridSlot[] {
  const byKey = new Map<GridStageKey, PendingGridSlot>();
  for (const s of slots) {
    if (!byKey.has(s.key)) byKey.set(s.key, s);
  }
  return [...byKey.values()].filter((s) => {
    const info = resourceDescriptorInfo(model, s.texId);
    const resEntry = model.resources.find((r) => r.resourceId === s.texId);
    return resEntry?.kind === 'texture' && info.width >= 1 && info.height >= 1;
  });
}

function toStageReadRequest(s: PendingGridSlot): BatchReadRequest {
  if (s.beforeWork) {
    return s.work.workIndex > 0
      ? { resourceId: s.texId, workIndex: s.work.workIndex - 1 }
      : { resourceId: s.texId };
  }
  return { resourceId: s.texId, workIndex: s.work.workIndex };
}

export async function replayTemporalUpscalerDiagnosticGrid(
  tape: Tape,
  session: ReplaySession,
): Promise<TemporalUpscalerFrameDiagnosticGrid> {
  const model = buildFrameModel(tape);
  const unseededIds = new Set(model.unseededResources.map((u) => u.resourceId));
  const reconstruct = findTemporalUpscalerWork(model, 'temporal_upscaler_reconstruct');
  if (!reconstruct) throw new Error('Tape contains no temporal_upscaler_reconstruct work item');

  const params = await readReconstructParams(model, reconstruct, session);
  const uniqueSlots = deduplicateValidTextureSlots(
    model,
    collectPendingTemporalUpscalerGridSlots(model, reconstruct),
  );
  const requests = uniqueSlots.map(toStageReadRequest);
  const readOut = requests.length > 0 ? await session.readAtWorks(requests) : null;
  const built: Partial<Record<GridStageKey, TemporalUpscalerReplayedStageTexels>> = {};

  if (readOut?.ok) {
    for (let i = 0; i < uniqueSlots.length; i++) {
      const slot = uniqueSlots[i];
      const item = readOut.value[i];
      if (!slot || !item?.ok) continue;
      const info = resourceDescriptorInfo(model, slot.texId);
      const w = item.value.width ?? info.width;
      const h = item.value.height ?? info.height;
      const fmt = item.value.format ?? info.format;
      built[slot.key] = {
        width: w,
        height: h,
        format: fmt,
        resourceId: slot.texId,
        textureLabel: info.label,
        workIndex: slot.work.workIndex,
        passLabel: passLabelOfWork(model, slot.work),
        entryPoint: entryPointOfWork(slot.work),
        binding: slot.binding,
        unseeded:
          Boolean(slot.beforeWork) &&
          unseededIds.has(slot.texId) &&
          !(
            model.resources
              .find((r) => r.resourceId === slot.texId)
              ?.consumers.some(
                (c) => c.access === 'write' && c.eventIndex < slot.work.eventIndex,
              ) ?? false
          ),
        rgba: decodeTextureToFloatRgba(
          item.value.bytes,
          w,
          h,
          fmt,
          (item.value as { readonly bytesPerRow?: number }).bytesPerRow,
        ),
      };
    }
  }

  const stage232 = await replayStage232Buffers(
    model,
    reconstruct,
    params,
    session,
    decodeTemporalUpscalerParamsBuffer,
  );
  if (stage232.reprojectionFieldStage !== null) {
    built.reprojectionField = stage232.reprojectionFieldStage;
  }
  const thinParams = await replayStage235ThinParams(model, session);
  return finalizeDiagnosticGrid(params, model, unseededIds, built, stage232, thinParams);
}

function orNullStage(
  s: TemporalUpscalerReplayedStageTexels | undefined,
): TemporalUpscalerReplayedStageTexels | null {
  return s === undefined ? null : s;
}

function finalizeDiagnosticGrid(
  params: TemporalUpscalerDecodedParams,
  model: FrameModel,
  unseededIds: ReadonlySet<string>,
  built: Partial<Record<GridStageKey, TemporalUpscalerReplayedStageTexels>>,
  stage232: TemporalUpscalerStage232BufferReadbacks | null = null,
  thinParams: TemporalUpscalerDecodedThinParams | null = null,
): TemporalUpscalerFrameDiagnosticGrid {
  return {
    params,
    model,
    unseededIds,
    scene: orNullStage(built.scene),
    dilated: orNullStage(built.dilated),
    dilateEdge: orNullStage(built.dilateEdge),
    reprojectionField: orNullStage(built.reprojectionField),
    inputGcs: orNullStage(built.inputGcs),
    historyGcs: orNullStage(built.historyGcs),
    decimate: orNullStage(built.decimate),
    moireHistory: orNullStage(built.moireHistory),
    moireError: orNullStage(built.moireError),
    decision: orNullStage(built.decision),
    spatial: orNullStage(built.spatial),
    previousTemporal: orNullStage(built.previousTemporal),
    previousGuide: orNullStage(built.previousGuide),
    previousMoire: orNullStage(built.previousMoire),
    previousColor: orNullStage(built.previousColor),
    previousMetadata: orNullStage(built.previousMetadata),
    resurrectedColor: orNullStage(built.resurrectedColor),
    resurrectedMetadata: orNullStage(built.resurrectedMetadata),
    thinGeometry: orNullStage(built.thinGeometry),
    currentCoverage: orNullStage(built.currentCoverage),
    previousCoverage: orNullStage(built.previousCoverage),
    historyCoverageOutput: orNullStage(built.historyCoverageOutput),
    clampEnergy: orNullStage(built.clampEnergy),
    clampDelta: orNullStage(built.clampDelta),
    colorOutput: orNullStage(built.colorOutput),
    metadataOutput: orNullStage(built.metadataOutput),
    resolvedOutput: orNullStage(built.resolvedOutput),
    stage232,
    thinParams,
  };
}

function loadTexel(
  stage: TemporalUpscalerReplayedStageTexels | null,
  x: number,
  y: number,
): readonly [number, number, number, number] {
  if (!stage || stage.width <= 0 || stage.height <= 0) return [0, 0, 0, 0];
  const cx = Math.min(stage.width - 1, Math.max(0, Math.trunc(x)));
  const cy = Math.min(stage.height - 1, Math.max(0, Math.trunc(y)));
  const base = (cy * stage.width + cx) * 4;
  return [
    stage.rgba[base] ?? 0,
    stage.rgba[base + 1] ?? 0,
    stage.rgba[base + 2] ?? 0,
    stage.rgba[base + 3] ?? 0,
  ];
}

function sampleBilinear(
  stage: TemporalUpscalerReplayedStageTexels | null,
  uvX: number,
  uvY: number,
): readonly [number, number, number, number] {
  if (!stage) return [0, 0, 0, 0];
  const px = uvX * stage.width - 0.5;
  const py = uvY * stage.height - 0.5;
  const x0 = Math.floor(px);
  const y0 = Math.floor(py);
  const fx = px - x0;
  const fy = py - y0;
  const c00 = loadTexel(stage, x0, y0);
  const c10 = loadTexel(stage, x0 + 1, y0);
  const c01 = loadTexel(stage, x0, y0 + 1);
  const c11 = loadTexel(stage, x0 + 1, y0 + 1);
  return [0, 1, 2, 3].map(
    (k) =>
      (c00[k] ?? 0) * (1 - fx) * (1 - fy) +
      (c10[k] ?? 0) * fx * (1 - fy) +
      (c01[k] ?? 0) * (1 - fx) * fy +
      (c11[k] ?? 0) * fx * fy,
  ) as unknown as readonly [number, number, number, number];
}

function sampleCatmull5Rgb(
  stage: TemporalUpscalerReplayedStageTexels | null,
  uvX: number,
  uvY: number,
): readonly [number, number, number] {
  if (!stage) return [0, 0, 0];
  const w = stage.width;
  const h = stage.height;
  const coordX = uvX * w;
  const coordY = uvY * h;
  const origX = Math.floor(coordX - 0.5) + 1.0;
  const origY = Math.floor(coordY - 0.5) + 1.0;
  const fx = coordX - origX;
  const fy = coordY - origY;
  const fx2 = fx * fx;
  const fy2 = fy * fy;
  const t0x = (0.25 * fx2 - 0.0625) * (1.125 - 0.5 * fy2);
  const t0y = (0.25 * fy2 - 0.0625) * (1.125 - 0.5 * fx2);
  const w0x = t0x - 2 * fx * t0x;
  const w3x = t0x + 2 * fx * t0x;
  const w0y = t0y - 2 * fy * t0y;
  const w3y = t0y + 2 * fy * t0y;
  const wc = 1 - w0x - w3x - w0y - w3y;
  const cx = (origX - 0.5) / w;
  const cy = (origY - 0.5) / h;
  const tapX = ((1.25 - fx2) * fx + 0.5) / w;
  const tapY = ((1.25 - fy2) * fy + 0.5) / h;
  const clampU = (u: number) => Math.min((w - 0.5) / w, Math.max(0.5 / w, u));
  const clampV = (v: number) => Math.min((h - 0.5) / h, Math.max(0.5 / h, v));
  const s0 = sampleBilinear(stage, clampU(cx - 1 / w), clampV(cy + tapY));
  const s1 = sampleBilinear(stage, clampU(cx + 2 / w), clampV(cy + tapY));
  const s2 = sampleBilinear(stage, clampU(cx + tapX), clampV(cy + tapY));
  const s3 = sampleBilinear(stage, clampU(cx + tapX), clampV(cy - 1 / h));
  const s4 = sampleBilinear(stage, clampU(cx + tapX), clampV(cy + 2 / h));
  return [
    Math.max(0, s0[0] * w0x + s1[0] * w3x + s2[0] * wc + s3[0] * w0y + s4[0] * w3y),
    Math.max(0, s0[1] * w0x + s1[1] * w3x + s2[1] * wc + s3[1] * w0y + s4[1] * w3y),
    Math.max(0, s0[2] * w0x + s1[2] * w3x + s2[2] * wc + s3[2] * w0y + s4[2] * w3y),
  ];
}

function hdrWeightY(luma4Val: number, exposure: number): number {
  return Math.max(0.0001, 1.0 / (luma4Val * exposure + 4.0));
}

function luma4(rgb: readonly [number, number, number]): number {
  return rgb[0] + 2 * rgb[1] + rgb[2];
}

function sampleWeight(upscaleFactor: number, dx: number, dy: number, minContrib: number): number {
  const x2 = Math.min(1, Math.max(0, upscaleFactor * upscaleFactor * (dx * dx + dy * dy)));
  return Math.min(1, Math.max(0, (0.9 * x2 - 1.9) * x2 + 1.0 + minContrib));
}

function decodeAaOffset(encX: number, encY: number): readonly [number, number] {
  const dec = (e: number) => {
    const q = Math.round(e * 255);
    return q < 0.5 ? 0 : (q - 8) * (0.5 / 7.0);
  };
  return [dec(encX), dec(encY)];
}

function decodeDilateOffsetFromEdgeG(edgeG: number): {
  readonly hasOffset: boolean;
  readonly offset: readonly [number, number];
} {
  const code = Math.round(edgeG * 255);
  if (code < 64) return { hasOffset: false, offset: [0, 0] };
  if (code >= 128 && code <= 143) {
    const packed = code - 128;
    const ox = (packed & 3) - 1;
    const oy = ((packed >> 2) & 3) - 1;
    return { hasOffset: ox !== 0 || oy !== 0, offset: [ox, oy] };
  }
  return { hasOffset: true, offset: [0, 0] };
}

function makeAttributed<T>(
  value: T | null,
  provenance: TemporalUpscalerValueProvenance,
  stage: TemporalUpscalerReplayedStageTexels | null,
  channels: string,
  reason?: string,
): TemporalUpscalerAttributedValue<T> {
  return {
    value,
    provenance,
    workIndex: stage?.workIndex ?? null,
    passLabel: stage?.passLabel ?? null,
    pipelineEntryPoint: stage?.entryPoint ?? null,
    resourceId: stage?.resourceId ?? null,
    textureLabel: stage?.textureLabel ?? null,
    binding: stage?.binding ?? null,
    channels,
    ...(reason === undefined ? {} : { reason }),
  };
}

function filteredInput5Tap(
  scene: TemporalUpscalerReplayedStageTexels | null,
  dKO: readonly [number, number],
  kernelPixel: readonly [number, number],
  kernelFactor: number,
  exposure: number,
  moveFarToCorner = true,
): {
  readonly color: readonly [number, number, number];
  readonly low: readonly [number, number, number];
  readonly high: readonly [number, number, number];
} {
  const c0 = loadTexel(scene, kernelPixel[0], kernelPixel[1]);
  const center: readonly [number, number, number] = [c0[0], c0[1], c0[2]];
  const towardX = Object.is(dKO[0], -0) || dKO[0] < 0 ? -1 : 1;
  const towardY = Object.is(dKO[1], -0) || dKO[1] < 0 ? -1 : 1;
  const sqX = moveFarToCorner && Math.abs(dKO[0]) >= 0.25 ? 1 : -1;
  const sqY = moveFarToCorner && Math.abs(dKO[1]) >= 0.25 ? 1 : -1;
  const duplicated = moveFarToCorner && sqX + sqY === 2;
  const offsets: [number, number][] = [
    [towardX, 0],
    [0, towardY],
    [sqX * towardX, Math.max(0, sqX) * towardY],
  ];
  if (!duplicated) offsets.push([Math.max(0, sqY) * towardX, sqY * towardY]);

  let total =
    sampleWeight(kernelFactor, -dKO[0], -dKO[1], 0.005) * hdrWeightY(luma4(center), exposure);
  let dx = 0;
  let dy = 0;
  let dz = 0;
  const low: [number, number, number] = [center[0], center[1], center[2]];
  const high: [number, number, number] = [center[0], center[1], center[2]];
  for (const [ox, oy] of offsets) {
    const s = loadTexel(scene, kernelPixel[0] + ox, kernelPixel[1] + oy);
    const rgb: readonly [number, number, number] = [s[0], s[1], s[2]];
    const tw =
      sampleWeight(kernelFactor, ox - dKO[0], oy - dKO[1], 0.005) *
      hdrWeightY(luma4(rgb), exposure);
    low[0] = Math.min(low[0], rgb[0]);
    low[1] = Math.min(low[1], rgb[1]);
    low[2] = Math.min(low[2], rgb[2]);
    high[0] = Math.max(high[0], rgb[0]);
    high[1] = Math.max(high[1], rgb[1]);
    high[2] = Math.max(high[2], rgb[2]);
    dx += (rgb[0] - center[0]) * tw;
    dy += (rgb[1] - center[1]) * tw;
    dz += (rgb[2] - center[2]) * tw;
    total += tw;
  }
  return {
    color: [center[0] + dx / total, center[1] + dy / total, center[2] + dz / total],
    low,
    high,
  };
}

interface ExtractedFramePixelResult {
  readonly rgb: readonly [number, number, number] | null;
  readonly unavailableReason: string | null;
}

function classifyPixelFirstDeviation(
  historyMissing: boolean,
  disoccluded: boolean,
  lfr: number,
  disableClamp: number,
  moireError: number,
  speed: number,
  normHistWeight: number | null,
  outputErrorL1: number | null,
  referenceUnavailableReason: string | null = null,
): { readonly step: TemporalUpscalerFirstDeviationStep; readonly detail: string } {
  if (historyMissing) {
    return {
      step: 'history-missing-unseeded',
      detail: 'History texture is unseeded/missing in capture; blend weights cannot be attributed',
    };
  }
  if (outputErrorL1 === null) {
    return {
      step: 'reference-unavailable',
      detail: `Reference comparison unperformed (${referenceUnavailableReason ?? 'referenceLinear missing'}); no match or fault claimed`,
    };
  }
  if (outputErrorL1 < 0.04) {
    return {
      step: 'none',
      detail: 'Output matches spatial supersampled reference within tolerance',
    };
  }
  if (disoccluded && normHistWeight !== null && normHistWeight > 0.15 && disableClamp > 0.2) {
    return {
      step: 'reprojection-or-disocclusion',
      detail: `Candidate replay stage (not proven algorithmic root cause): disoccluded pixel retained unclamped history weight=${normHistWeight.toFixed(3)}`,
    };
  }
  if (moireError > 0.05 && lfr > 0.8 && outputErrorL1 >= 0.08) {
    return {
      step: 'moire-anti-flicker',
      detail: `Candidate replay stage (not proven algorithmic root cause): moire error (${moireError.toFixed(3)}) widened rejection box while output diverged (${outputErrorL1.toFixed(3)})`,
    };
  }
  if (lfr > 0.75 && normHistWeight !== null && normHistWeight > 0.25 && speed > 0.5) {
    return {
      step: 'input-velocity-or-dilate',
      detail: `Candidate replay stage (not proven algorithmic root cause): moving pixel (speed=${speed.toFixed(2)} px) reprojected history without rejection while output diverged (${outputErrorL1.toFixed(3)})`,
    };
  }
  if (lfr < 0.75 || disableClamp > 0.5) {
    return {
      step: 'shading-rejection-or-clamp',
      detail: `Candidate replay stage (not proven algorithmic root cause): rejection/clamp factor (lfr=${lfr.toFixed(3)}, clampOff=${disableClamp.toFixed(3)}) left output error=${outputErrorL1.toFixed(3)}`,
    };
  }
  return {
    step: 'final-history-blend',
    detail: `Candidate replay stage (not proven algorithmic root cause): final output diverged from reference by L1=${outputErrorL1.toFixed(3)}`,
  };
}

function lookupMeasuredBlend(
  frameEntry: TemporalUpscalerCapturedFrameEntry | undefined,
  x: number,
  y: number,
): TemporalUpscalerMeasuredBlendPixel | undefined {
  const mb = frameEntry?.measuredBlend;
  if (!mb) return undefined;
  const key = `${x},${y}`;
  if (mb.pixels instanceof Map) return mb.pixels.get(key);
  return (mb.pixels as Readonly<Record<string, TemporalUpscalerMeasuredBlendPixel>>)[key];
}

function extractFramePixelRgb(
  buf: Float32Array | readonly number[] | undefined,
  channels: number,
  outW: number,
  outH: number,
  cx: number,
  cy: number,
  label: string,
): ExtractedFramePixelResult {
  if (buf === undefined) {
    return { rgb: null, unavailableReason: `${label} not provided` };
  }
  if (channels < 3 || outW <= 0 || outH <= 0 || cx < 0 || cy < 0 || cx >= outW || cy >= outH) {
    return {
      rgb: null,
      unavailableReason: `${label} invalid dimensions/coordinates (${outW}x${outH}x${channels} @ ${cx},${cy})`,
    };
  }
  const requiredLength = outW * outH * channels;
  const idx = (cy * outW + cx) * channels;
  if (buf.length < requiredLength || idx + 2 >= buf.length) {
    return {
      rgb: null,
      unavailableReason: `${label} truncated (length=${buf.length} < expected=${requiredLength})`,
    };
  }
  const r = buf[idx];
  const g = buf[idx + 1];
  const b = buf[idx + 2];
  if (
    r === undefined ||
    g === undefined ||
    b === undefined ||
    !Number.isFinite(r) ||
    !Number.isFinite(g) ||
    !Number.isFinite(b)
  ) {
    return {
      rgb: null,
      unavailableReason: `${label} contains non-finite value at (${cx},${cy})`,
    };
  }
  return { rgb: [r, g, b], unavailableReason: null };
}

function cpuDeviceZAtDepth(depth: number, dm: readonly [number, number, number, number]): number {
  return dm[2] > 0 ? Math.min(1, Math.max(0, 1 - depth / dm[2])) : 1 / depth;
}

function cpuCommonDeviceZ(
  packed: readonly [number, number, number, number],
  dm: readonly [number, number, number, number],
): number {
  if (packed[2] < 0) return 0;
  return cpuDeviceZAtDepth(Math.max(2 ** packed[2] - 1, 1e-6), dm);
}

function cpuCommonPixelDeviceZError(
  packed: readonly [number, number, number, number],
  dm: readonly [number, number, number, number],
): number {
  if (packed[2] < 0) return 0;
  const depth = Math.max(2 ** packed[2] - 1, 1e-6);
  const radius = dm[0] * depth + dm[1];
  return Math.abs(cpuDeviceZAtDepth(depth + radius * 2, dm) - cpuDeviceZAtDepth(depth, dm));
}

function cpuEvalBilateralPair(
  zc: number,
  zPos: number,
  zNeg: number,
  okPos: boolean,
  okNeg: boolean,
  finalDeriv: number,
): { readonly wPos: number; readonly wNeg: number; readonly valid: boolean } {
  const variation = okPos && okNeg ? Math.abs(zc - (zPos + zNeg) * 0.5) : 1e6;
  const wPos = okPos
    ? Math.min(1, Math.max(0, 1.5 - Math.min(Math.abs(zPos - zc), variation) / finalDeriv))
    : 0;
  const wNeg = okNeg
    ? Math.min(1, Math.max(0, 1.5 - Math.min(Math.abs(zNeg - zc), variation) / finalDeriv))
    : 0;
  const sumW = wPos + wNeg;
  if (sumW <= 1e-5) return { wPos: 0, wNeg: 0, valid: false };
  return { wPos: wPos / sumW, wNeg: wNeg / sumW, valid: true };
}

function cpuNeighborOk(
  grid: TemporalUpscalerFrameDiagnosticGrid,
  anchorX: number,
  anchorY: number,
  nx: number,
  ny: number,
  tup: readonly [number, number, number, number],
): boolean {
  if (nx === anchorX && ny === anchorY) return false;
  const baseW = tup[3] >= 4.0 ? tup[3] - 4.0 : tup[3];
  if (tup[2] < 0 || baseW >= 2.0) return false;
  return loadTexel(grid.dilateEdge, nx, ny)[1] < 0.5;
}

function cpuComputeBilateralJacobianAxes(
  grid: TemporalUpscalerFrameDiagnosticGrid,
  inW: number,
  inH: number,
  anchorX: number,
  anchorY: number,
  centerTuple: readonly [number, number, number, number],
  dirE: readonly [number, number],
  dirS: readonly [number, number],
): {
  readonly jE: readonly [number, number];
  readonly jS: readonly [number, number];
  readonly valid: boolean;
} {
  const dm = grid.params.depthModel ?? [0, 0, 0, 1];
  const zc = cpuCommonDeviceZ(centerTuple, dm);
  const vcX = centerTuple[0] * inW;
  const vcY = centerTuple[1] * inH;
  const zErr = Math.max(
    cpuCommonPixelDeviceZError(centerTuple, dm) * Math.hypot(dirE[0], dirE[1]),
    1e-6,
  );
  const clampX = (v: number) => Math.min(Math.max(0, inW - 1), Math.max(0, v));
  const clampY = (v: number) => Math.min(Math.max(0, inH - 1), Math.max(0, v));
  const pEx = clampX(anchorX + dirE[0]);
  const pEy = clampY(anchorY + dirE[1]);
  const pWx = clampX(anchorX - dirE[0]);
  const pWy = clampY(anchorY - dirE[1]);
  const pSx = clampX(anchorX + dirS[0]);
  const pSy = clampY(anchorY + dirS[1]);
  const pNx = clampX(anchorX - dirS[0]);
  const pNy = clampY(anchorY - dirS[1]);

  const tE = loadTexel(grid.dilated, pEx, pEy);
  const tW = loadTexel(grid.dilated, pWx, pWy);
  const tS = loadTexel(grid.dilated, pSx, pSy);
  const tN = loadTexel(grid.dilated, pNx, pNy);
  const okE = cpuNeighborOk(grid, anchorX, anchorY, pEx, pEy, tE);
  const okW = cpuNeighborOk(grid, anchorX, anchorY, pWx, pWy, tW);
  const okS = cpuNeighborOk(grid, anchorX, anchorY, pSx, pSy, tS);
  const okN = cpuNeighborOk(grid, anchorX, anchorY, pNx, pNy, tN);

  const zE = okE ? cpuCommonDeviceZ(tE, dm) : zc;
  const zW = okW ? cpuCommonDeviceZ(tW, dm) : zc;
  const zS = okS ? cpuCommonDeviceZ(tS, dm) : zc;
  const zN = okN ? cpuCommonDeviceZ(tN, dm) : zc;
  const minDerivE = Math.min(
    okE && okW ? Math.abs(zE - zW) : 1e6,
    okE ? Math.abs(zE - zc) : 1e6,
    okW ? Math.abs(zW - zc) : 1e6,
  );
  const minDerivS = Math.min(
    okS && okN ? Math.abs(zS - zN) : 1e6,
    okS ? Math.abs(zS - zc) : 1e6,
    okN ? Math.abs(zN - zc) : 1e6,
  );
  const finalDerivE = Math.max(
    Math.min(Math.max(minDerivE, zErr), Math.max(minDerivS, 8 * zErr)),
    1e-6,
  );
  const finalDerivS = Math.max(
    Math.min(Math.max(minDerivS, zErr), Math.max(minDerivE, 8 * zErr)),
    1e-6,
  );

  const axisE = cpuEvalBilateralPair(zc, zE, zW, okE, okW, finalDerivE);
  const axisS = cpuEvalBilateralPair(zc, zS, zN, okS, okN, finalDerivS);
  if (!axisE.valid && !axisS.valid) return { jE: [0, 0], jS: [0, 0], valid: false };
  return {
    jE: [
      (tE[0] * inW - vcX) * axisE.wPos + (vcX - tW[0] * inW) * axisE.wNeg,
      (tE[1] * inH - vcY) * axisE.wPos + (vcY - tW[1] * inH) * axisE.wNeg,
    ],
    jS: [
      (tS[0] * inW - vcX) * axisS.wPos + (vcX - tN[0] * inW) * axisS.wNeg,
      (tS[1] * inH - vcY) * axisS.wPos + (vcY - tN[1] * inH) * axisS.wNeg,
    ],
    valid: true,
  };
}

function resolveReprojectionAnchor(
  grid: TemporalUpscalerFrameDiagnosticGrid,
  inW: number,
  inH: number,
  inPxX: number,
  inPxY: number,
  rawDkoX: number,
  rawDkoY: number,
  dilatedTuple: readonly [number, number, number, number],
  dilateOffset: readonly [number, number],
): {
  readonly anchorX: number;
  readonly anchorY: number;
  readonly geomTuple: readonly [number, number, number, number];
  readonly coordX: number;
  readonly coordY: number;
} {
  if (dilateOffset[0] === 0 && dilateOffset[1] === 0) {
    return {
      anchorX: inPxX,
      anchorY: inPxY,
      geomTuple: dilatedTuple,
      coordX: rawDkoX,
      coordY: rawDkoY,
    };
  }
  const clampX = (v: number) => Math.min(Math.max(0, inW - 1), Math.max(0, v));
  const clampY = (v: number) => Math.min(Math.max(0, inH - 1), Math.max(0, v));
  const backX = clampX(inPxX - dilateOffset[0]);
  const backY = clampY(inPxY - dilateOffset[1]);
  const backEdge = loadTexel(grid.dilateEdge, backX, backY);
  const backTuple = loadTexel(grid.dilated, backX, backY);
  const dotVal = rawDkoX * dilateOffset[0] + rawDkoY * dilateOffset[1];
  const useBack =
    dotVal < -0.125 &&
    backEdge[1] < 0.5 &&
    (backTuple[2] < 0 || (dilatedTuple[2] >= 0 && backTuple[2] > dilatedTuple[2]));
  if (useBack) {
    return {
      anchorX: backX,
      anchorY: backY,
      geomTuple: backTuple,
      coordX: rawDkoX + dilateOffset[0],
      coordY: rawDkoY + dilateOffset[1],
    };
  }
  return {
    anchorX: clampX(inPxX + dilateOffset[0]),
    anchorY: clampY(inPxY + dilateOffset[1]),
    geomTuple: dilatedTuple,
    coordX: rawDkoX - dilateOffset[0],
    coordY: rawDkoY - dilateOffset[1],
  };
}

function evaluateReprojectionMotion(
  grid: TemporalUpscalerFrameDiagnosticGrid,
  inW: number,
  inH: number,
  inPxX: number,
  inPxY: number,
  curUvX: number,
  curUvY: number,
  dilatedTuple: readonly [number, number, number, number],
  dilateOffset: readonly [number, number],
  histW = inW,
): {
  readonly jacobian: readonly [number, number, number, number] | null;
  readonly jacobianProvenance: TemporalUpscalerValueProvenance;
  readonly effMotionX: number;
  readonly effMotionY: number;
  readonly boundaryDilateOffset: readonly [number, number];
  readonly shiftedInputPixel: readonly [number, number];
  readonly upscaleCorrection: number;
  readonly rfWord: readonly [number, number, number, number] | null;
} {
  const fromBuf = evaluateConsumedMotionFromStage232(
    grid,
    inW,
    inH,
    inPxX,
    inPxY,
    curUvX,
    curUvY,
    histW,
    dilatedTuple,
  );
  if (fromBuf !== null) {
    return fromBuf;
  }
  if (!grid.params.reprojectionFieldEnabled) {
    return {
      jacobian: null,
      jacobianProvenance: 'derived',
      effMotionX: dilatedTuple[0],
      effMotionY: dilatedTuple[1],
      boundaryDilateOffset: [0, 0],
      shiftedInputPixel: [inPxX, inPxY],
      upscaleCorrection: 1.0,
      rfWord: null,
    };
  }
  if (grid.dilated === null || grid.dilateEdge === null) {
    return {
      jacobian: null,
      jacobianProvenance: 'missing',
      effMotionX: dilatedTuple[0],
      effMotionY: dilatedTuple[1],
      boundaryDilateOffset: [0, 0],
      shiftedInputPixel: [inPxX, inPxY],
      upscaleCorrection: 1.0,
      rfWord: null,
    };
  }
  const rawDkoX = Math.min(0.5, Math.max(-0.5, curUvX * inW - (inPxX + 0.5)));
  const rawDkoY = Math.min(0.5, Math.max(-0.5, curUvY * inH - (inPxY + 0.5)));
  const anc = resolveReprojectionAnchor(
    grid,
    inW,
    inH,
    inPxX,
    inPxY,
    rawDkoX,
    rawDkoY,
    dilatedTuple,
    dilateOffset,
  );
  const ancBaseW = anc.geomTuple[3] >= 4.0 ? anc.geomTuple[3] - 4.0 : anc.geomTuple[3];
  if (anc.geomTuple[2] < 0 || ancBaseW >= 2.0) {
    return {
      jacobian: [0, 0, 0, 0],
      jacobianProvenance: 'derived',
      effMotionX: anc.geomTuple[0],
      effMotionY: anc.geomTuple[1],
      boundaryDilateOffset: [anc.anchorX - inPxX, anc.anchorY - inPxY],
      shiftedInputPixel: [anc.anchorX, anc.anchorY],
      upscaleCorrection: 1.0,
      rfWord: null,
    };
  }
  const anchorTuple = loadTexel(grid.dilated, anc.anchorX, anc.anchorY);
  const card = cpuComputeBilateralJacobianAxes(
    grid,
    inW,
    inH,
    anc.anchorX,
    anc.anchorY,
    anchorTuple,
    [1, 0],
    [0, 1],
  );
  let jx0 = card.jE[0];
  let jx1 = card.jE[1];
  let jy0 = card.jS[0];
  let jy1 = card.jS[1];
  if (!card.valid) {
    const diag = cpuComputeBilateralJacobianAxes(
      grid,
      inW,
      inH,
      anc.anchorX,
      anc.anchorY,
      anchorTuple,
      [1, 1],
      [-1, 1],
    );
    if (diag.valid) {
      jx0 = (diag.jE[0] - diag.jS[0]) * 0.5;
      jx1 = (diag.jE[1] - diag.jS[1]) * 0.5;
      jy0 = (diag.jE[0] + diag.jS[0]) * 0.5;
      jy1 = (diag.jE[1] + diag.jS[1]) * 0.5;
    } else {
      jx0 = 0;
      jx1 = 0;
      jy0 = 0;
      jy1 = 0;
    }
  }
  const clamp2 = (v: number) => Math.min(2, Math.max(-2, v));
  const jacobian: readonly [number, number, number, number] = [
    clamp2(jx0),
    clamp2(jx1),
    clamp2(jy0),
    clamp2(jy1),
  ];
  return {
    jacobian,
    jacobianProvenance: 'derived',
    effMotionX:
      anc.geomTuple[0] + (jacobian[0] * anc.coordX + jacobian[2] * anc.coordY) / Math.max(1, inW),
    effMotionY:
      anc.geomTuple[1] + (jacobian[1] * anc.coordX + jacobian[3] * anc.coordY) / Math.max(1, inH),
    boundaryDilateOffset: [anc.anchorX - inPxX, anc.anchorY - inPxY],
    shiftedInputPixel: [anc.anchorX, anc.anchorY],
    upscaleCorrection: 1.0 / Math.max(computeJacobianUpscaleFactor(jacobian), 1.0),
    rfWord: null,
  };
}

function resolveRawFlagsFromParams(params: TemporalUpscalerDecodedParams): number {
  if (params.featureFlagsMask !== undefined) return params.featureFlagsMask >>> 0;
  let mask = 0;
  if (params.dilatedPrev) mask |= TEMPORAL_UPSCALER_FEATURE_FLAG_INPUT_DILATED_PREV;
  if (params.reprojectionFieldEnabled) mask |= TEMPORAL_UPSCALER_FEATURE_FLAG_REPROJECTION_FIELD;
  if (params.thinGeometryEnabled) mask |= TEMPORAL_UPSCALER_FEATURE_FLAG_THIN_GEOMETRY;
  if (params.pixelAnimationClampEnabled !== false)
    mask |= TEMPORAL_UPSCALER_FEATURE_FLAG_PIXEL_ANIMATION_CLAMP;
  return mask;
}

function stageSizeTuple(
  stage: TemporalUpscalerReplayedStageTexels | null | undefined,
): readonly [number, number] | null {
  return stage ? [stage.width, stage.height] : null;
}

function evaluateTemporalTapFootprint(
  uv: readonly [number, number],
  motionUv: readonly [number, number],
  appliedPrevJitter: readonly [number, number],
  prevExtent: readonly [number, number],
): TemporalUpscalerTemporalTapFootprint {
  const prevUvX = uv[0] - motionUv[0];
  const prevUvY = uv[1] - motionUv[1];
  const posX = (prevUvX + appliedPrevJitter[0]) * prevExtent[0] - 0.5;
  const posY = (prevUvY + appliedPrevJitter[1]) * prevExtent[1] - 0.5;
  const baseX = Math.floor(posX);
  const baseY = Math.floor(posY);
  const nearX = posX - baseX >= 0.5 ? 1 : 0;
  const nearY = posY - baseY >= 0.5 ? 1 : 0;
  const clampX = (v: number) => Math.min(Math.max(0, prevExtent[0] - 1), Math.max(0, v));
  const clampY = (v: number) => Math.min(Math.max(0, prevExtent[1] - 1), Math.max(0, v));
  return {
    uv,
    motionUv,
    previousUv: [prevUvX, prevUvY],
    texelPosition: [posX, posY],
    baseXY: [baseX, baseY],
    nearestXY: [clampX(baseX + nearX), clampY(baseY + nearY)],
    bilinearTapsXY: [
      [clampX(baseX), clampY(baseY)],
      [clampX(baseX + 1), clampY(baseY)],
      [clampX(baseX), clampY(baseY + 1)],
      [clampX(baseX + 1), clampY(baseY + 1)],
    ],
  };
}

function evaluateRand3dPcg16XY(px: number, py: number, pz: number): readonly [number, number] {
  const imul = Math.imul;
  let vx = (imul(px | 0, 1664525) + 1013904223) >>> 0;
  let vy = (imul(py | 0, 1664525) + 1013904223) >>> 0;
  let vz = (imul(pz | 0, 1664525) + 1013904223) >>> 0;
  vx = (vx + imul(vy, vz)) >>> 0;
  vy = (vy + imul(vz, vx)) >>> 0;
  vz = (vz + imul(vx, vy)) >>> 0;
  vx = (vx + imul(vy, vz)) >>> 0;
  vy = (vy + imul(vz, vx)) >>> 0;
  return [(vx >>> 16) / 65536, (vy >>> 16) / 65536];
}

function resolvePreviousTemporalAddressingDomain(
  grid: TemporalUpscalerFrameDiagnosticGrid,
  outW: number,
  outH: number,
  histW: number,
  histH: number,
) {
  const { params } = grid;
  const flags = decodeTemporalUpscalerFeatureFlagsMask(resolveRawFlagsFromParams(params));
  const prevInW = Math.max(1, Math.round(params.previousInputSize[0]));
  const prevInH = Math.max(1, Math.round(params.previousInputSize[1]));
  const prevTempPhysical = stageSizeTuple(grid.previousTemporal);
  const fallbackW = flags.inputDilatedPrev ? outW : histW;
  const fallbackH = flags.inputDilatedPrev ? outH : histH;
  const prevTexW = prevTempPhysical ? prevTempPhysical[0] : fallbackW;
  const prevTexH = prevTempPhysical ? prevTempPhysical[1] : fallbackH;
  const prevTempValidW = flags.inputDilatedPrev ? prevInW : prevTexW;
  const prevTempValidH = flags.inputDilatedPrev ? prevInH : prevTexH;
  const appliedPrevJitter: readonly [number, number] = flags.inputDilatedPrev
    ? params.previousJitterUv
    : [0, 0];
  const velScale: readonly [number, number] = flags.inputDilatedPrev
    ? [outW, outH]
    : [prevTexW, prevTexH];
  const physicalCoversValid =
    prevTempPhysical !== null
      ? prevTempPhysical[0] >= prevTempValidW && prevTempPhysical[1] >= prevTempValidH
      : null;
  return {
    flags,
    prevInW,
    prevInH,
    prevTempPhysical,
    prevTempValidW,
    prevTempValidH,
    appliedPrevJitter,
    velScale,
    physicalCoversValid,
  };
}

function evaluatePreviousMoirePixelXY(
  params: TemporalUpscalerDecodedParams,
  moirePhysical: readonly [number, number] | null,
  outW: number,
  outH: number,
  prevInW: number,
  prevInH: number,
  inPxX: number,
  inPxY: number,
  analyzePreviousUv: readonly [number, number],
): readonly [number, number] | null {
  if (!params.analysisValid) return null;
  const mW = moirePhysical ? moirePhysical[0] : outW;
  const mH = moirePhysical ? moirePhysical[1] : outH;
  const rnd = evaluateRand3dPcg16XY(inPxX, inPxY, params.frameIndex % 8);
  const maxValidX = Math.min(Math.max(0, prevInW - 1), Math.max(0, mW - 1));
  const maxValidY = Math.min(Math.max(0, prevInH - 1), Math.max(0, mH - 1));
  return [
    Math.min(maxValidX, Math.max(0, Math.trunc(analyzePreviousUv[0] * prevInW + rnd[0] - 0.5))),
    Math.min(maxValidY, Math.max(0, Math.trunc(analyzePreviousUv[1] * prevInH + rnd[1] - 0.5))),
  ];
}

function resolveAnalyzeAcceptanceState(
  grid: TemporalUpscalerFrameDiagnosticGrid,
  histGcsAlpha: number,
): { readonly accepted: boolean | null; readonly provenance: TemporalUpscalerValueProvenance } {
  const hasEvidence =
    grid.params.historyValid && grid.historyGcs !== null && !grid.historyGcs.unseeded;
  return {
    accepted: hasEvidence ? histGcsAlpha >= 0.5 : null,
    provenance: hasEvidence ? 'measured' : 'missing',
  };
}

function buildPixelAddressingTrace(
  grid: TemporalUpscalerFrameDiagnosticGrid,
  inW: number,
  inH: number,
  outW: number,
  outH: number,
  histW: number,
  histH: number,
  inPxX: number,
  inPxY: number,
  reconUv: readonly [number, number],
  dilatedMotionUv: readonly [number, number],
  reconMotionUv: readonly [number, number],
  histGcsAlpha: number,
  viewDepth: number,
  validDepth: boolean,
  motionValid: boolean,
  depthEdge: boolean,
  resurrected: boolean,
  rfWord: readonly [number, number, number, number] | null,
  measuredBlend?: TemporalUpscalerMeasuredBlendPixel | undefined,
): TemporalUpscalerPixelAddressingTrace {
  const { params } = grid;
  const dom = resolvePreviousTemporalAddressingDomain(grid, outW, outH, histW, histH);
  const validSize: readonly [number, number] = [dom.prevTempValidW, dom.prevTempValidH];
  const analyzeUv: readonly [number, number] = [(inPxX + 0.5) / inW, (inPxY + 0.5) / inH];
  const analyzeFoot = evaluateTemporalTapFootprint(
    analyzeUv,
    dilatedMotionUv,
    dom.appliedPrevJitter,
    validSize,
  );
  const reconFoot = evaluateTemporalTapFootprint(
    reconUv,
    reconMotionUv,
    dom.appliedPrevJitter,
    validSize,
  );
  const guidePhysical = stageSizeTuple(grid.previousGuide);
  const guideExtent: readonly [number, number] = guidePhysical ?? [outW, outH];
  const moirePhysical = stageSizeTuple(grid.previousMoire);
  const previousMoireXY = evaluatePreviousMoirePixelXY(
    params,
    moirePhysical,
    outW,
    outH,
    dom.prevInW,
    dom.prevInH,
    inPxX,
    inPxY,
    analyzeFoot.previousUv,
  );
  const analyzeAcc = resolveAnalyzeAcceptanceState(grid, histGcsAlpha);
  const reconParallax = evaluateReconstructParallaxAcceptance(
    grid,
    reconUv,
    reconFoot.previousUv,
    reconMotionUv,
    dom.appliedPrevJitter,
    validSize,
    dom.velScale,
    viewDepth,
    validDepth,
    motionValid,
    depthEdge,
    resurrected,
    rfWord,
    measuredBlend,
  );
  let layoutContractOk: boolean | null = null;
  if (grid.previousCommittedProducer !== undefined && grid.previousCommittedProducer !== null) {
    const prevProd = grid.previousCommittedProducer;
    layoutContractOk =
      dom.flags.inputDilatedPrev === prevProd.leanTemporal &&
      (!prevProd.hasSecondaryOrCoverage || !dom.flags.inputDilatedPrev);
  } else if (!params.historyValid) {
    layoutContractOk = !(params.hasSecondary || params.hasCoverage) || !dom.flags.inputDilatedPrev;
  } else if (grid.previousTemporal && !grid.previousTemporal.unseeded) {
    if ((params.hasSecondary || params.hasCoverage) && dom.flags.inputDilatedPrev) {
      layoutContractOk = false;
    } else if (histW > outW || histH > outH) {
      const expectsOutExtent = dom.flags.inputDilatedPrev;
      const matchesOut =
        grid.previousTemporal.width === outW && grid.previousTemporal.height === outH;
      const matchesHist =
        grid.previousTemporal.width === histW && grid.previousTemporal.height === histH;
      layoutContractOk = expectsOutExtent ? matchesOut : matchesHist;
    } else {
      layoutContractOk = null;
    }
  }
  return {
    rawFeatureFlagsMask: dom.flags.rawMask,
    flags: dom.flags,
    validRects: {
      input: [0, 0, inW, inH],
      previousInput: [0, 0, dom.prevInW, dom.prevInH],
      previousTemporal: [0, 0, dom.prevTempValidW, dom.prevTempValidH],
      history: [0, 0, histW, histH],
      output: [0, 0, outW, outH],
    },
    physicalTextureSizes: {
      scene: stageSizeTuple(grid.scene),
      previousTemporal: dom.prevTempPhysical,
      previousGuide: guidePhysical,
      previousMoire: moirePhysical,
      previousColor: stageSizeTuple(grid.previousColor),
      colorOutput: stageSizeTuple(grid.colorOutput),
    },
    appliedPreviousJitterUv: dom.appliedPrevJitter,
    previousTemporalVelocityScale: dom.velScale,
    velocityScaleDomain: dom.flags.inputDilatedPrev
      ? 'output-extent'
      : 'previous-temporal-texture-extent',
    analyzeStage: {
      ...analyzeFoot,
      previousGuideUv: [
        (analyzeFoot.previousUv[0] * dom.prevInW) / Math.max(1, guideExtent[0]),
        (analyzeFoot.previousUv[1] * dom.prevInH) / Math.max(1, guideExtent[1]),
      ],
      previousMoireXY,
      historyAccepted: analyzeAcc.accepted,
      historyAcceptedProvenance: analyzeAcc.provenance,
    },
    reconstructStage: {
      ...reconFoot,
      parallaxAccepted: reconParallax.accepted,
      parallaxAcceptedProvenance: reconParallax.provenance,
    },
    bitMatch: {
      layoutBitMatchesSecondaryCoverageContract: layoutContractOk,
      previousTemporalPhysicalCoversValidRect: dom.physicalCoversValid,
      analyzeAndReconstructShareLayoutDomain: evaluateAnalyzeAndReconstructLayoutMatch(grid),
    },
  };
}

function decodeDilatedTemporalDecisionAux(
  params: TemporalUpscalerDecodedParams,
  decTuple: readonly [number, number, number, number],
  rawW: number,
  validD: boolean,
  disoccluded: boolean,
  rfWord: readonly [number, number, number, number] | null,
) {
  const lfr = params.analysisValid ? decTuple[0] : 1.0;
  const hasAnimLane = rawW >= 4.0;
  const rfHasAnim =
    rfWord !== null && (rfWord[2] & TEMPORAL_UPSCALER_DIAG_RF_FLAG_PIXEL_ANIM) !== 0;
  const hasPixelAnim =
    params.pixelAnimationClampEnabled !== false && (rfHasAnim || (validD && hasAnimLane));
  const disableClamp = params.analysisValid && !disoccluded && !hasPixelAnim ? decTuple[1] : 0.0;
  const decreaseValidity = disoccluded ? 1.0 : params.analysisValid ? decTuple[2] : 0.0;
  const wNoAnim = hasAnimLane ? rawW - 4.0 : rawW;
  const motionInvalid = wNoAnim >= 2.0;
  const reactive = Math.min(1, Math.max(0, wNoAnim - (motionInvalid ? 2.0 : 0.0)));
  return { lfr, disableClamp, decreaseValidity, motionInvalid, reactive };
}

function resolvePixelRejectionFlags(
  grid: TemporalUpscalerFrameDiagnosticGrid,
  params: TemporalUpscalerDecodedParams,
  insidePrev: boolean,
  prevUv: readonly [number, number],
  effMotion: readonly [number, number],
  decTuple: readonly [number, number, number, number],
  dilatedTuple: readonly [number, number, number, number],
  depthEdge: boolean,
  rfWord: readonly [number, number, number, number] | null,
  measuredBlend: TemporalUpscalerMeasuredBlendPixel | undefined,
) {
  const decisionBits = Math.round(decTuple[3] * 255);
  const resurrected =
    measuredBlend?.resurrected ??
    (params.analysisValid && params.resurrectionAvailable && (decisionBits & 2) !== 0);
  const outW = Math.max(1, Math.round(params.outputSize[0]));
  const outH = Math.max(1, Math.round(params.outputSize[1]));
  const histW = grid.colorOutput ? grid.colorOutput.width : Math.round(outW * params.historyScale);
  const histH = grid.colorOutput ? grid.colorOutput.height : Math.round(outH * params.historyScale);
  const dom = resolvePreviousTemporalAddressingDomain(grid, outW, outH, histW, histH);
  const validD = dilatedTuple[2] >= 0;
  const viewD = validD ? Math.max(0, 2 ** dilatedTuple[2] - 1) : 0;
  const reconPar = evaluateReconstructParallaxAcceptance(
    grid,
    [prevUv[0] + effMotion[0], prevUv[1] + effMotion[1]],
    prevUv,
    effMotion,
    dom.appliedPrevJitter,
    [dom.prevTempValidW, dom.prevTempValidH],
    dom.velScale,
    viewD,
    validD,
    (dilatedTuple[3] >= 4.0 ? dilatedTuple[3] - 4.0 : dilatedTuple[3]) < 2.0,
    depthEdge,
    resurrected,
    rfWord,
    measuredBlend,
  );
  const parallaxEvidenceMissing = insidePrev && !resurrected && reconPar.accepted === null;
  const parallaxDisoccluded = reconPar.accepted !== null ? !reconPar.accepted : false;
  const disoccluded = !resurrected && (!insidePrev || parallaxDisoccluded);
  // The input filter consumes atomic visibility independently of the history tap test.
  const inputDisoccluded =
    disoccluded ||
    (params.reprojectionFieldEnabled &&
      !resurrected &&
      rfWord !== null &&
      (rfWord[2] & TEMPORAL_UPSCALER_DIAG_RF_FLAG_DISOCCLUDED) !== 0);
  const aux = decodeDilatedTemporalDecisionAux(
    params,
    decTuple,
    dilatedTuple[3],
    validD,
    disoccluded,
    rfWord,
  );
  const { lfr, disableClamp, decreaseValidity, reactive } = aux;
  return {
    decisionBits,
    resurrected,
    disoccluded,
    inputDisoccluded,
    parallaxEvidenceMissing,
    lfr,
    disableClamp,
    decreaseValidity,
    reactive,
  };
}

function resolvePixelSharedDomainCoords(
  grid: TemporalUpscalerFrameDiagnosticGrid,
  x: number,
  y: number,
) {
  const { params } = grid;
  const outW = Math.round(params.outputSize[0]);
  const outH = Math.round(params.outputSize[1]);
  const inW = Math.round(params.inputSize[0]);
  const inH = Math.round(params.inputSize[1]);
  const histW = grid.colorOutput ? grid.colorOutput.width : Math.round(outW * params.historyScale);
  const histH = grid.colorOutput ? grid.colorOutput.height : Math.round(outH * params.historyScale);
  const rawX = Math.trunc(x);
  const rawY = Math.trunc(y);
  const outputInBounds = rawX >= 0 && rawY >= 0 && rawX < outW && rawY < outH;
  const unclampedHistX = Math.floor(((rawX + 0.5) * histW) / Math.max(1, outW));
  const unclampedHistY = Math.floor(((rawY + 0.5) * histH) / Math.max(1, outH));
  return {
    outW,
    outH,
    inW,
    inH,
    histW,
    histH,
    outputInBounds,
    unclampedHistX,
    unclampedHistY,
    cx: Math.min(outW - 1, Math.max(0, rawX)),
    cy: Math.min(outH - 1, Math.max(0, rawY)),
    histX: Math.min(histW - 1, Math.max(0, unclampedHistX)),
    histY: Math.min(histH - 1, Math.max(0, unclampedHistY)),
  };
}

function computePixelSharedHeader(
  grid: TemporalUpscalerFrameDiagnosticGrid,
  submittedFrame: number,
  view: string,
  x: number,
  y: number,
  measuredBlend?: TemporalUpscalerMeasuredBlendPixel | undefined,
) {
  const { params } = grid;
  const {
    outW,
    outH,
    inW,
    inH,
    histW,
    histH,
    outputInBounds,
    unclampedHistX,
    unclampedHistY,
    cx,
    cy,
    histX,
    histY,
  } = resolvePixelSharedDomainCoords(grid, x, y);
  const uvX = (histX + 0.5) / histW;
  const uvY = (histY + 0.5) / histH;
  const curUvX = uvX + params.jitterUv[0];
  const curUvY = uvY + params.jitterUv[1];
  const inPxX = Math.min(inW - 1, Math.max(0, Math.floor(curUvX * inW)));
  const inPxY = Math.min(inH - 1, Math.max(0, Math.floor(curUvY * inH)));

  const dilatedTuple = loadTexel(grid.dilated, inPxX, inPxY);
  const edgeTuple = loadTexel(grid.dilateEdge, inPxX, inPxY);
  const decTuple = loadTexel(grid.decision, inPxX, inPxY);
  const decimateTuple = loadTexel(grid.decimate, inPxX, inPxY);
  const decimateBits = Math.round(decimateTuple[2] * 255);
  const histGcsTuple = loadTexel(grid.historyGcs, inPxX, inPxY);
  const moireHistTuple = loadTexel(grid.moireHistory, inPxX, inPxY);
  const moireErrTuple = loadTexel(grid.moireError, inPxX, inPxY);
  const spatialTuple = loadTexel(grid.spatial, inPxX, inPxY);
  const dilateOffInfo = decodeDilateOffsetFromEdgeG(edgeTuple[1]);
  const motion = evaluateReprojectionMotion(
    grid,
    inW,
    inH,
    inPxX,
    inPxY,
    curUvX,
    curUvY,
    dilatedTuple,
    dilateOffInfo.offset,
    histW,
  );

  const prevUvX = uvX - motion.effMotionX;
  const prevUvY = uvY - motion.effMotionY;
  const insidePrev = prevUvX >= 0 && prevUvX < 1 && prevUvY >= 0 && prevUvY < 1;
  const prevOutX = Math.min(outW - 1, Math.max(0, Math.floor(prevUvX * outW)));
  const prevOutY = Math.min(outH - 1, Math.max(0, Math.floor(prevUvY * outH)));
  const {
    decisionBits,
    resurrected,
    disoccluded,
    inputDisoccluded,
    parallaxEvidenceMissing,
    lfr,
    disableClamp,
    decreaseValidity,
    reactive,
  } = resolvePixelRejectionFlags(
    grid,
    params,
    insidePrev,
    [prevUvX, prevUvY],
    [motion.effMotionX, motion.effMotionY],
    decTuple,
    dilatedTuple,
    edgeTuple[2] > 0.5,
    motion.rfWord,
    measuredBlend,
  );

  const enableRejectionAa =
    (params.updateQuality ?? 'epic') !== 'low' && (params.spatialAaIterations ?? 8) > 0;
  const aaOffset: readonly [number, number] = enableRejectionAa
    ? decodeAaOffset(spatialTuple[0], spatialTuple[1])
    : [0, 0];
  const aaLerp =
    insidePrev && !inputDisoccluded && params.historyValid
      ? Math.min(1, Math.max(0, 1 - lfr * 4))
      : 1;
  const outPosInX = curUvX * inW + aaOffset[0] * aaLerp;
  const outPosInY = curUvY * inH + aaOffset[1] * aaLerp;
  const kernelPxX = Math.min(inW - 1, Math.max(0, Math.floor(outPosInX)));
  const kernelPxY = Math.min(inH - 1, Math.max(0, Math.floor(outPosInY)));
  const dKO: readonly [number, number] = [
    Math.min(0.5, Math.max(-0.5, outPosInX - (Math.floor(outPosInX) + 0.5))),
    Math.min(0.5, Math.max(-0.5, outPosInY - (Math.floor(outPosInY) + 0.5))),
  ];
  const outVelX = motion.effMotionX * outW;
  const outVelY = motion.effMotionY * outH;
  const outSpeed = Math.hypot(outVelX, outVelY);
  const validDepth = dilatedTuple[2] >= 0;

  const viewDepthVal = validDepth ? Math.max(0, 2 ** dilatedTuple[2] - 1) : 0;
  const addressingTrace = buildPixelAddressingTrace(
    grid,
    inW,
    inH,
    outW,
    outH,
    histW,
    histH,
    inPxX,
    inPxY,
    [uvX, uvY],
    [dilatedTuple[0], dilatedTuple[1]],
    [motion.effMotionX, motion.effMotionY],
    histGcsTuple[3],
    viewDepthVal,
    validDepth,
    (dilatedTuple[3] >= 4.0 ? dilatedTuple[3] - 4.0 : dilatedTuple[3]) < 2.0,
    edgeTuple[2] > 0.5,
    resurrected,
    motion.rfWord,
    measuredBlend,
  );
  const stage232Trace = buildPixelOcclusionReprojectionTrace(
    grid,
    inW,
    inH,
    histW,
    inPxX,
    inPxY,
    motion.shiftedInputPixel,
    motion.boundaryDilateOffset,
    [prevUvX, prevUvY],
    motion.upscaleCorrection,
    addressingTrace.analyzeStage.previousGuideUv,
    addressingTrace.analyzeStage.previousMoireXY,
  );

  return {
    cx,
    cy,
    histX,
    histY,
    outputInBounds,
    unclampedHistX,
    unclampedHistY,
    outW,
    outH,
    inW,
    inH,
    histW,
    histH,
    prevUvX,
    prevUvY,
    insidePrev,
    kernelPxX,
    kernelPxY,
    dKO,
    spatialZ: enableRejectionAa ? spatialTuple[2] : 0,
    upscaleCorrection: motion.upscaleCorrection,
    moireErrorVal: moireErrTuple[0],
    effMotionX: motion.effMotionX,
    effMotionY: motion.effMotionY,
    outSpeed,
    decisionBits,
    decimateBits,
    inPxX,
    inPxY,
    rfWord: motion.rfWord,
    inputDisoccluded,
    parallaxEvidenceMissing,
    resurrected,
    disoccluded,
    lfr,
    disableClamp,
    decreaseValidity,
    reactive,
    baseRecord: {
      submittedFrame,
      view,
      outputXY: [cx, cy] as const,
      dimensions: {
        inputWidth: inW,
        inputHeight: inH,
        previousInputWidth: Math.round(params.previousInputSize[0]),
        previousInputHeight: Math.round(params.previousInputSize[1]),
        outputWidth: outW,
        outputHeight: outH,
        historyWidth: histW,
        historyHeight: histH,
        renderScale: inW / outW,
        historyScale: histW / outW,
      },
      jitter: {
        currentUv: params.jitterUv,
        currentInputPixels: [params.jitterUv[0] * inW, params.jitterUv[1] * inH] as const,
        previousUv: params.previousJitterUv,
        previousInputPixels: [
          params.previousJitterUv[0] * params.previousInputSize[0],
          params.previousJitterUv[1] * params.previousInputSize[1],
        ] as const,
      },
      velocity: {
        units: 'uv-and-output-pixels' as const,
        dilatedMotionUv: [dilatedTuple[0], dilatedTuple[1]] as const,
        effectiveMotionUv: [motion.effMotionX, motion.effMotionY] as const,
        outputPixelVelocity: [outVelX, outVelY] as const,
        outputPixelSpeed: outSpeed,
        directionDegrees: (Math.atan2(outVelY, outVelX) * 180) / Math.PI,
        hasDilateOffset: dilateOffInfo.hasOffset,
        dilateOffset: dilateOffInfo.offset,
        jacobian2x2: motion.jacobian,
        jacobianProvenance: motion.jacobianProvenance,
      },
      depth: {
        viewDepth: validDepth ? Math.max(0, 2 ** dilatedTuple[2] - 1) : 0,
        validDepth,
        depthEdge: edgeTuple[2] > 0.5,
      },
      landing: {
        outputUv: [uvX, uvY] as const,
        jitteredInputUv: [curUvX, curUvY] as const,
        inputPixel: [inPxX, inPxY] as const,
        kernelPixel: [kernelPxX, kernelPxY] as const,
        dInputKO: dKO,
        previousUv: [prevUvX, prevUvY] as const,
        previousOutputXY: [prevOutX, prevOutY] as const,
        insidePreviousViewport: insidePrev,
      },
      addressing: addressingTrace,
      occlusionAndReprojectionField: stage232Trace,
      validityAndRejection: {
        historyValidParam: params.historyValid,
        analysisValidParam: params.analysisValid,
        disoccluded,
        resurrected,
        lowFrequencyRejection: lfr,
        disableHistoryClamp: disableClamp,
        decreaseValidityMultiplier: decreaseValidity,
        spatialAaActive: enableRejectionAa && (decisionBits & 1) !== 0,
        spatialAaOffset: aaOffset,
        reactive,
      },
      antiFlicker: {
        moireLuma: moireHistTuple[0],
        moireGradient: moireHistTuple[1] * (255 / 127) - 1,
        moireTotalVariation: moireHistTuple[2],
        moireCount: moireHistTuple[3] * 20,
        moireError: moireErrTuple[0],
        isMovingMask: edgeTuple[3],
        thinGeometryRelaxation: params.thinGeometryEnabled ? moireErrTuple[1] : 0,
      },
    },
  };
}

function buildUnseededHistoryPixelTrace(
  grid: TemporalUpscalerFrameDiagnosticGrid,
  hdr: ReturnType<typeof computePixelSharedHeader>,
  histTex: TemporalUpscalerReplayedStageTexels | null,
  histMetaTex: TemporalUpscalerReplayedStageTexels | null,
  finalOutStage: TemporalUpscalerReplayedStageTexels | null,
  liveOutRgb: readonly [number, number, number] | null,
  refRgb: readonly [number, number, number] | null,
  outputErrorL1: number | null,
  referenceUnavailableReason: string | null,
): TemporalUpscalerPixelTraceRecord {
  const uq = grid.params.updateQuality ?? 'epic';
  const filt = filteredInput5Tap(
    grid.scene,
    hdr.dKO,
    [hdr.kernelPxX, hdr.kernelPxY],
    1.0,
    grid.params.exposure,
    uq === 'high' || uq === 'epic',
  );
  const missingReason = 'history-resource-unseeded-or-stripped';
  const stage233 = buildPixelStage233Trace(
    grid,
    grid.params,
    hdr.inPxX,
    hdr.inPxY,
    hdr.decisionBits,
    hdr.decimateBits,
    hdr.rfWord,
    true,
    false,
    null,
  );
  const stage234 = buildPixelStage234Trace({
    params: grid.params,
    inW: hdr.inW,
    outW: hdr.outW,
    histW: hdr.histW,
    historyUnseeded: true,
    kernelLerpFactor: 0,
    hdrNormalizedCurrentShare: null,
    colorShareProvenance: 'missing',
    unweightedValiditySum: null,
    measuredValidityR: null,
  });
  const stage235 = buildPixelStage235Trace({
    params: grid.params,
    thinParams: grid.thinParams,
    inPxX: hdr.inPxX,
    inPxY: hdr.inPxY,
    dilatedStage: grid.dilated,
    decimateStage: grid.decimate,
    currentCoverageStage: grid.currentCoverage,
    previousCoverageStage: grid.previousCoverage,
    historyCoverageOutputStage: grid.historyCoverageOutput,
    thinGeometryStage: grid.thinGeometry,
    clampEnergyStage: grid.clampEnergy,
    clampDeltaStage: grid.clampDelta,
  });
  const unseededFirstDev = classifyPixelFirstDeviation(
    true,
    hdr.disoccluded,
    hdr.lfr,
    hdr.disableClamp,
    hdr.moireErrorVal,
    hdr.outSpeed,
    null,
    outputErrorL1,
    referenceUnavailableReason,
  );
  const unseededAudit = buildTemporalUpscalerStageAudit({
    grid,
    stage231: hdr.baseRecord.addressing,
    stage232: hdr.baseRecord.occlusionAndReprojectionField,
    stage233,
    stage234,
    stage235,
    historyUnseeded: true,
    blendProvenance: 'missing',
    firstDeviation: unseededFirstDev,
  });
  return {
    ...hdr.baseRecord,
    stage231: hdr.baseRecord.addressing,
    ...(hdr.baseRecord.occlusionAndReprojectionField === undefined
      ? {}
      : { stage232: hdr.baseRecord.occlusionAndReprojectionField }),
    stage233,
    stage234,
    stage235,
    stageAudit: unseededAudit,
    accumulation: {
      previousValidity: makeAttributed<number>(null, 'missing', histMetaTex, 'r', missingReason),
      clampedPrevValidity: makeAttributed<number>(null, 'missing', histMetaTex, 'r', missingReason),
      outputValidity: makeAttributed<number>(
        null,
        'missing',
        grid.metadataOutput,
        'r',
        missingReason,
      ),
      accumulatedSamples: makeAttributed<number>(
        null,
        'missing',
        grid.metadataOutput,
        'r',
        missingReason,
      ),
    },
    historySource: {
      kind: 'missing-history',
      sourceSubmittedFrame: null,
      resourceId: histTex ? histTex.resourceId : null,
      textureLabel: histTex ? histTex.textureLabel : null,
      unseeded: true,
    },
    finalBlend: {
      currentFilteredColor: makeAttributed(filt.color, 'derived', grid.scene, 'rgb'),
      rawHistoryColor: makeAttributed(null, 'missing', histTex, 'rgb', missingReason),
      clampedHistoryColor: makeAttributed(null, 'missing', histTex, 'rgb', missingReason),
      blendedHistoryColor: makeAttributed(null, 'missing', histTex, 'rgb', missingReason),
      normalizedHistoryWeight: makeAttributed(
        null,
        'missing',
        grid.colorOutput,
        'scalar',
        missingReason,
      ),
      normalizedCurrentWeight: makeAttributed(
        null,
        'missing',
        grid.colorOutput,
        'scalar',
        missingReason,
      ),
      finalOutputColor:
        liveOutRgb !== null
          ? makeAttributed(liveOutRgb, 'measured', finalOutStage, 'rgb')
          : makeAttributed(null, 'missing', finalOutStage, 'rgb', missingReason),
      liveObservedOutputColor: liveOutRgb,
      referenceColor: refRgb,
      outputErrorL1,
    },
    attributionLimited: true,
    attributionLimitedStep: 'history-reprojection-and-final-blend',
    firstDeviation: unseededFirstDev,
  };
}

function evaluateDerivedHistoryBlend(
  grid: TemporalUpscalerFrameDiagnosticGrid,
  hdr: ReturnType<typeof computePixelSharedHeader>,
  histTex: TemporalUpscalerReplayedStageTexels | null,
  histMetaTex: TemporalUpscalerReplayedStageTexels | null,
) {
  const quota = computeDiagHistoryUpdateQuota(
    hdr.histW,
    hdr.outW,
    grid.params.maxSampleCount ?? TEMPORAL_UPSCALER_HISTORY_SAMPLE_COUNT,
  );
  const h = quota.hysteresisH;
  const effRatio = Math.max(1.0, hdr.histW / Math.max(1, hdr.inW));
  const validHistory =
    grid.params.historyValid &&
    hdr.insidePrev &&
    (!hdr.disoccluded || hdr.resurrected) &&
    hdr.reactive < 1.0;
  const prevValidity = validHistory
    ? sampleBilinear(histMetaTex, hdr.prevUvX, hdr.prevUvY)[0]
    : 0.0;
  const minRejLfr = Math.min(hdr.lfr, hdr.upscaleCorrection);
  const blendFactor = validHistory ? 1.0 - minRejLfr : 1.0;
  const prevWeightMult = (1.0 - blendFactor) / Math.max(blendFactor, 1e-20);
  const clampedPrev = Math.min(
    prevValidity,
    1.0 - quota.rejectionFactor * Math.max(hdr.decreaseValidity, hdr.reactive),
  );
  const coarseCurrent = sampleWeight(1.0, hdr.dKO[0], hdr.dKO[1], 0.0) * h;
  const idealCurrent = sampleWeight(effRatio, hdr.dKO[0], hdr.dKO[1], 0.0) * h;
  const refHyst =
    clampedPrev + idealCurrent > 0 ? idealCurrent / (clampedPrev + idealCurrent) : 1.0;
  const coarseRej = Math.min(coarseCurrent * prevWeightMult, 1.0);
  const coarseRef = Math.min(coarseCurrent * ((1 - refHyst) / Math.max(refHyst, 1e-20)), 1.0);
  const refining = Math.min(
    coarseRej < coarseRef ? 0.0 : 1.0,
    Math.min(1, Math.max(0, clampedPrev * quota.sampleQuotaN)),
  );
  const kernelLerp =
    validHistory && !hdr.inputDisoccluded
      ? Math.min(1, Math.max(0, hdr.lfr * 16 - 13)) * refining
      : 0.0;
  const kernelFactor = (1.0 - 0.5 * hdr.spatialZ) * (1 - kernelLerp) + effRatio * kernelLerp;
  const uq = grid.params.updateQuality ?? 'epic';
  const filtered = filteredInput5Tap(
    grid.scene,
    hdr.dKO,
    [hdr.kernelPxX, hdr.kernelPxY],
    kernelFactor,
    grid.params.exposure,
    uq === 'high' || uq === 'epic',
  );
  const alignFactor = 1.0 * (1 - kernelLerp) + effRatio * kernelLerp;
  const currentWeight = sampleWeight(alignFactor, hdr.dKO[0], hdr.dKO[1], 0.0) * h;
  let prevWeight = Math.min(
    (currentWeight > 0 ? currentWeight : coarseCurrent) * prevWeightMult,
    clampedPrev,
  );
  prevWeight = Math.min(prevWeight, 1.0 - currentWeight);

  let rawHistRgb: readonly [number, number, number] = [0, 0, 0];
  let clampedHistRgb: readonly [number, number, number] = [0, 0, 0];
  let blendedHistRgb: readonly [number, number, number] = [0, 0, 0];
  let normHistW = 0.0;
  let normCurrW = 1.0;

  if (validHistory && prevWeight > 0) {
    rawHistRgb = sampleCatmull5Rgb(histTex, hdr.prevUvX, hdr.prevUvY);
    clampedHistRgb = [
      Math.min(filtered.high[0], Math.max(filtered.low[0], rawHistRgb[0])),
      Math.min(filtered.high[1], Math.max(filtered.low[1], rawHistRgb[1])),
      Math.min(filtered.high[2], Math.max(filtered.low[2], rawHistRgb[2])),
    ];
    const bClamp = (1 - hdr.disableClamp) * hdrWeightY(luma4(clampedHistRgb), grid.params.exposure);
    const bRaw = hdr.disableClamp * hdrWeightY(luma4(rawHistRgb), grid.params.exposure);
    const bSum = bClamp + bRaw;
    const rawFrac = bSum > 0 ? bRaw / bSum : 0;
    blendedHistRgb = [
      clampedHistRgb[0] + (rawHistRgb[0] - clampedHistRgb[0]) * rawFrac,
      clampedHistRgb[1] + (rawHistRgb[1] - clampedHistRgb[1]) * rawFrac,
      clampedHistRgb[2] + (rawHistRgb[2] - clampedHistRgb[2]) * rawFrac,
    ];
    const histL = luma4(blendedHistRgb);
    const currL = luma4(filtered.color);
    const stab = Math.abs(currL - histL) / Math.max(Math.max(currL, histL), 1e-4);
    const histSpeed = Math.hypot(hdr.effMotionX * hdr.histW, hdr.effMotionY * hdr.histH);
    const speedNorm = Math.min(1, histSpeed * quota.invVelocityThreshold);
    prevWeight = Math.min(prevWeight, Math.max(1 - quota.velocityClampAmplitude * speedNorm, stab));
    const blendHist = prevWeight * hdrWeightY(histL, grid.params.exposure);
    const blendCurr = currentWeight * hdrWeightY(currL, grid.params.exposure);
    const total = blendHist + blendCurr;
    if (total > 0) {
      normCurrW = blendCurr / total;
      normHistW = blendHist / total;
    }
  }
  return {
    quota,
    kernelLerp,
    validHistory,
    prevValidity,
    clampedPrev,
    currentWeight,
    prevWeight,
    filteredColor: filtered.color,
    rawHistRgb,
    clampedHistRgb,
    blendedHistRgb,
    normHistW,
    normCurrW,
  };
}

function readVerifiedMeasuredMetadataValidityR(
  grid: TemporalUpscalerFrameDiagnosticGrid,
  histW: number,
  histH: number,
  histX: number,
  histY: number,
): number | null {
  const meta = grid.metadataOutput;
  if (meta === null || meta.format !== 'rgba8unorm') return null;
  if (meta.width !== histW || meta.height !== histH) return null;
  if (
    grid.colorOutput !== null &&
    (grid.colorOutput.width !== meta.width ||
      grid.colorOutput.height !== meta.height ||
      grid.colorOutput.resourceId === meta.resourceId)
  ) {
    return null;
  }
  if (
    !Number.isInteger(histX) ||
    !Number.isInteger(histY) ||
    histX < 0 ||
    histY < 0 ||
    histX >= meta.width ||
    histY >= meta.height
  ) {
    return null;
  }
  const idx = (histY * meta.width + histX) * 4;
  if (idx < 0 || idx >= meta.rgba.length) return null;
  const val = meta.rgba[idx];
  return val !== undefined && Number.isFinite(val) ? val : null;
}

function resolveSeededBlendSummary(
  resurrected: boolean,
  blend: ReturnType<typeof evaluateDerivedHistoryBlend>,
  verifiedMetaOutR: number | null,
  measuredBlend: TemporalUpscalerMeasuredBlendPixel | undefined,
) {
  const outValidity = verifiedMetaOutR;
  const blendProv: TemporalUpscalerValueProvenance =
    measuredBlend !== undefined ? 'measured' : 'derived';
  const effNormHistW = measuredBlend ? measuredBlend.normalizedHistoryWeight : blend.normHistW;
  const effNormCurrW = measuredBlend ? measuredBlend.normalizedCurrentWeight : blend.normCurrW;
  const historyKind: TemporalUpscalerPixelTraceRecord['historySource']['kind'] =
    !blend.validHistory || effNormHistW <= 0
      ? 'rejected-current-only'
      : resurrected
        ? 'resurrection-snapshot'
        : 'previous-frame';
  return { outValidity, blendProv, effNormHistW, effNormCurrW, historyKind };
}

function buildSeededHistoryPixelTrace(
  grid: TemporalUpscalerFrameDiagnosticGrid,
  hdr: ReturnType<typeof computePixelSharedHeader>,
  submittedFrame: number,
  histTex: TemporalUpscalerReplayedStageTexels | null,
  histMetaTex: TemporalUpscalerReplayedStageTexels | null,
  finalOutStage: TemporalUpscalerReplayedStageTexels | null,
  replayedOutRgb: readonly [number, number, number],
  measuredBlend: TemporalUpscalerMeasuredBlendPixel | undefined,
  liveOutRgb: readonly [number, number, number] | null,
  refRgb: readonly [number, number, number] | null,
  outputErrorL1: number | null,
  referenceUnavailableReason: string | null,
): TemporalUpscalerPixelTraceRecord {
  const blend = evaluateDerivedHistoryBlend(grid, hdr, histTex, histMetaTex);
  const verifiedMetaOutR = readVerifiedMeasuredMetadataValidityR(
    grid,
    hdr.histW,
    hdr.histH,
    hdr.outputInBounds ? hdr.unclampedHistX : -1,
    hdr.outputInBounds ? hdr.unclampedHistY : -1,
  );
  const { outValidity, blendProv, effNormHistW, effNormCurrW, historyKind } =
    resolveSeededBlendSummary(hdr.resurrected, blend, verifiedMetaOutR, measuredBlend);
  const stage233 = buildPixelStage233Trace(
    grid,
    grid.params,
    hdr.inPxX,
    hdr.inPxY,
    hdr.decisionBits,
    hdr.decimateBits,
    hdr.rfWord,
    false,
    blend.validHistory,
    effNormHistW,
  );
  const stage234 = buildPixelStage234Trace({
    params: grid.params,
    inW: hdr.inW,
    outW: hdr.outW,
    histW: hdr.histW,
    historyUnseeded: false,
    kernelLerpFactor: blend.kernelLerp,
    hdrNormalizedCurrentShare: effNormCurrW,
    colorShareProvenance: blendProv,
    unweightedValiditySum: blend.currentWeight + blend.prevWeight,
    measuredValidityR: verifiedMetaOutR,
  });

  const stage235 = buildPixelStage235Trace({
    params: grid.params,
    thinParams: grid.thinParams,
    inPxX: hdr.inPxX,
    inPxY: hdr.inPxY,
    dilatedStage: grid.dilated,
    decimateStage: grid.decimate,
    currentCoverageStage: grid.currentCoverage,
    previousCoverageStage: grid.previousCoverage,
    historyCoverageOutputStage: grid.historyCoverageOutput,
    thinGeometryStage: grid.thinGeometry,
    clampEnergyStage: grid.clampEnergy,
    clampDeltaStage: grid.clampDelta,
  });
  const seededFirstDev = classifyPixelFirstDeviation(
    false,
    hdr.disoccluded,
    hdr.lfr,
    hdr.disableClamp,
    hdr.moireErrorVal,
    hdr.outSpeed,
    effNormHistW,
    outputErrorL1,
    referenceUnavailableReason,
  );
  const seededAudit = buildTemporalUpscalerStageAudit({
    grid,
    stage231: hdr.baseRecord.addressing,
    stage232: hdr.baseRecord.occlusionAndReprojectionField,
    stage233,
    stage234,
    stage235,
    historyUnseeded: false,
    blendProvenance: blendProv,
    firstDeviation: seededFirstDev,
  });
  return {
    ...hdr.baseRecord,
    stage231: hdr.baseRecord.addressing,
    ...(hdr.baseRecord.occlusionAndReprojectionField === undefined
      ? {}
      : { stage232: hdr.baseRecord.occlusionAndReprojectionField }),
    stage233,
    stage234,
    stage235,
    stageAudit: seededAudit,
    accumulation: {
      previousValidity: makeAttributed(
        blend.prevValidity,
        histMetaTex ? 'measured' : 'derived',
        histMetaTex,
        'r',
      ),
      clampedPrevValidity: makeAttributed(blend.clampedPrev, 'derived', histMetaTex, 'r'),
      outputValidity:
        outValidity !== null
          ? makeAttributed(outValidity, 'measured', grid.metadataOutput, 'r')
          : makeAttributed<number>(
              null,
              'missing',
              null,
              'r',
              'metadata-output-missing-or-mismatched',
            ),
      accumulatedSamples:
        outValidity !== null
          ? makeAttributed(
              outValidity * blend.quota.sampleQuotaN,
              'derived',
              grid.metadataOutput,
              `r*${blend.quota.sampleQuotaN}`,
            )
          : makeAttributed<number>(
              null,
              'missing',
              null,
              `r*${blend.quota.sampleQuotaN}`,
              'metadata-output-missing-or-mismatched',
            ),
    },
    historySource: {
      kind: historyKind,
      sourceSubmittedFrame:
        historyKind === 'previous-frame' && submittedFrame > 0 ? submittedFrame - 1 : null,
      resourceId: histTex ? histTex.resourceId : null,
      textureLabel: histTex ? histTex.textureLabel : null,
      unseeded: false,
    },
    finalBlend: {
      currentFilteredColor: makeAttributed(
        measuredBlend ? measuredBlend.currentFilteredRgb : blend.filteredColor,
        blendProv,
        grid.scene,
        'rgb',
      ),
      rawHistoryColor: makeAttributed(
        measuredBlend ? measuredBlend.rawHistoryRgb : blend.rawHistRgb,
        blendProv,
        histTex,
        'rgb',
      ),
      clampedHistoryColor: makeAttributed(
        measuredBlend ? measuredBlend.clampedHistoryRgb : blend.clampedHistRgb,
        blendProv,
        histTex,
        'rgb',
      ),
      blendedHistoryColor: makeAttributed(
        measuredBlend ? measuredBlend.blendedHistoryRgb : blend.blendedHistRgb,
        blendProv,
        histTex,
        'rgb',
      ),
      normalizedHistoryWeight: makeAttributed(effNormHistW, blendProv, grid.colorOutput, 'scalar'),
      normalizedCurrentWeight: makeAttributed(effNormCurrW, blendProv, grid.colorOutput, 'scalar'),
      finalOutputColor: makeAttributed(
        measuredBlend ? measuredBlend.finalOutputRgb : replayedOutRgb,
        'measured',
        finalOutStage,
        'rgb',
      ),
      liveObservedOutputColor: liveOutRgb,
      referenceColor: refRgb,
      outputErrorL1,
    },
    attributionLimited: hdr.parallaxEvidenceMissing,
    attributionLimitedStep: hdr.parallaxEvidenceMissing
      ? 'reconstruct-parallax-evidence-missing'
      : null,
    firstDeviation: seededFirstDev,
  };
}

export function traceSinglePixelOnGrid(
  grid: TemporalUpscalerFrameDiagnosticGrid,
  frameEntry: TemporalUpscalerCapturedFrameEntry | undefined,
  submittedFrame: number,
  view: string,
  x: number,
  y: number,
): TemporalUpscalerPixelTraceRecord {
  const outWGuess = Math.max(1, Math.round(grid.params.outputSize[0]));
  const outHGuess = Math.max(1, Math.round(grid.params.outputSize[1]));
  const cxGuess = Math.min(outWGuess - 1, Math.max(0, Math.trunc(x)));
  const cyGuess = Math.min(outHGuess - 1, Math.max(0, Math.trunc(y)));
  const measuredBlend = lookupMeasuredBlend(frameEntry, cxGuess, cyGuess);
  const hdr = computePixelSharedHeader(grid, submittedFrame, view, x, y, measuredBlend);
  const histTex = hdr.resurrected ? grid.resurrectedColor : grid.previousColor;
  const histMetaTex = hdr.resurrected ? grid.resurrectedMetadata : grid.previousMetadata;
  const historySlotMissing = grid.params.historyValid && (histTex === null || histMetaTex === null);
  const historyUnseeded =
    frameEntry?.historyStripped === true ||
    historySlotMissing ||
    Boolean(histTex?.unseeded) ||
    Boolean(histMetaTex?.unseeded);

  const useResolvedOutput = grid.resolvedOutput !== null;
  const finalOutStage = useResolvedOutput ? grid.resolvedOutput : grid.colorOutput;
  const outSampleX = useResolvedOutput ? hdr.cx : hdr.histX;
  const outSampleY = useResolvedOutput ? hdr.cy : hdr.histY;
  const replayedOutTuple = loadTexel(finalOutStage, outSampleX, outSampleY);
  const replayedOutRgb: readonly [number, number, number] = [
    replayedOutTuple[0],
    replayedOutTuple[1],
    replayedOutTuple[2],
  ];
  const ch = frameEntry?.channels ?? 4;
  const liveOutSample = extractFramePixelRgb(
    frameEntry?.outputLinear,
    ch,
    hdr.outW,
    hdr.outH,
    hdr.cx,
    hdr.cy,
    'outputLinear',
  );
  const refSample = extractFramePixelRgb(
    frameEntry?.referenceLinear,
    ch,
    hdr.outW,
    hdr.outH,
    hdr.cx,
    hdr.cy,
    'referenceLinear',
  );
  const liveOutRgb = liveOutSample.rgb;
  const refRgb = refSample.rgb;
  const effOut = historyUnseeded && liveOutRgb !== null ? liveOutRgb : replayedOutRgb;
  const outputErrorL1 =
    refRgb !== null
      ? (Math.abs(effOut[0] - refRgb[0]) +
          Math.abs(effOut[1] - refRgb[1]) +
          Math.abs(effOut[2] - refRgb[2])) /
        3
      : null;

  if (historyUnseeded) {
    return buildUnseededHistoryPixelTrace(
      grid,
      hdr,
      histTex,
      histMetaTex,
      finalOutStage,
      liveOutRgb,
      refRgb,
      outputErrorL1,
      refSample.unavailableReason,
    );
  }
  return buildSeededHistoryPixelTrace(
    grid,
    hdr,
    submittedFrame,
    histTex,
    histMetaTex,
    finalOutStage,
    replayedOutRgb,
    measuredBlend,
    liveOutRgb,
    refRgb,
    outputErrorL1,
    refSample.unavailableReason,
  );
}

export interface TraceTemporalUpscalerPixelOptions {
  readonly view?: string;
  readonly submittedFrame: number;
  readonly outputXY: readonly [number, number];
  readonly patchRadius?: number;
  readonly trackFrames?: number;
  readonly openGridForFrame: (
    frame: number,
    entry: TemporalUpscalerCapturedFrameEntry | undefined,
  ) => Promise<TemporalUpscalerFrameDiagnosticGrid | null>;
}

function collectPatchPixelTraces(
  grid: TemporalUpscalerFrameDiagnosticGrid,
  targetEntry: TemporalUpscalerCapturedFrameEntry | undefined,
  submittedFrame: number,
  view: string,
  x: number,
  y: number,
  patchRadius: number | undefined,
  outW: number,
  outH: number,
): TemporalUpscalerPixelTraceRecord[] {
  const patch: TemporalUpscalerPixelTraceRecord[] = [];
  const r = Math.min(4, Math.max(0, Math.trunc(patchRadius ?? 0)));
  for (let dy = -r; dy <= r; dy++) {
    for (let dx = -r; dx <= r; dx++) {
      const px = x + dx;
      const py = y + dy;
      if (px >= 0 && px < outW && py >= 0 && py < outH) {
        patch.push(traceSinglePixelOnGrid(grid, targetEntry, submittedFrame, view, px, py));
      }
    }
  }
  return patch;
}

export async function traceTemporalUpscalerPixel(
  bundle: TemporalUpscalerRunBundle,
  options: TraceTemporalUpscalerPixelOptions,
): Promise<TemporalUpscalerPixelTraceOutput> {
  const view = options.view ?? bundle.defaultView ?? 'primary';
  const viewFrames = bundle.frames.filter((f) => (f.view ?? view) === view);
  const byFrame = new Map(viewFrames.map((f) => [f.submittedFrame, f]));
  const targetEntry = byFrame.get(options.submittedFrame);
  const grid = await options.openGridForFrame(options.submittedFrame, targetEntry);
  if (!grid) {
    throw new Error(
      `Missing diagnostic capture or replay grid for submittedFrame=${options.submittedFrame}`,
    );
  }

  const [x, y] = options.outputXY;
  const center = traceSinglePixelOnGrid(grid, targetEntry, options.submittedFrame, view, x, y);

  const patch = collectPatchPixelTraces(
    grid,
    targetEntry,
    options.submittedFrame,
    view,
    x,
    y,
    options.patchRadius,
    center.dimensions.outputWidth,
    center.dimensions.outputHeight,
  );

  // Backward cross-frame surface tracking: updates (curX, curY) via reprojected landing previousUv!
  const maxBack = Math.min(16, Math.max(0, Math.trunc(options.trackFrames ?? 3)));
  const surfaceTrack: TemporalUpscalerPixelTraceOutput['surfaceTrack'][number][] = [
    {
      submittedFrame: options.submittedFrame,
      trackedOutputXY: center.outputXY,
      stopReason: 'tracked',
      trace: center,
    },
  ];

  let currTrace = center;
  for (let step = 1; step <= maxBack; step++) {
    const prevFrameNum = options.submittedFrame - step;
    if (prevFrameNum < 0) {
      surfaceTrack.push({
        submittedFrame: prevFrameNum,
        trackedOutputXY: currTrace.outputXY,
        stopReason: 'first-frame',
        trace: null,
      });
      break;
    }
    if (!currTrace.landing.insidePreviousViewport) {
      surfaceTrack.push({
        submittedFrame: prevFrameNum,
        trackedOutputXY: currTrace.landing.previousOutputXY,
        stopReason: 'offscreen',
        trace: null,
      });
      break;
    }
    if (
      currTrace.attributionLimited &&
      currTrace.attributionLimitedStep === 'reconstruct-parallax-evidence-missing'
    ) {
      surfaceTrack.push({
        submittedFrame: prevFrameNum,
        trackedOutputXY: currTrace.landing.previousOutputXY,
        stopReason: 'missing-frame',
        trace: null,
      });
      break;
    }
    if (currTrace.validityAndRejection.disoccluded) {
      surfaceTrack.push({
        submittedFrame: prevFrameNum,
        trackedOutputXY: currTrace.landing.previousOutputXY,
        stopReason: 'disoccluded',
        trace: null,
      });
      break;
    }
    const prevEntry = byFrame.get(prevFrameNum);
    const prevGrid = await options.openGridForFrame(prevFrameNum, prevEntry);
    if (!prevGrid) {
      surfaceTrack.push({
        submittedFrame: prevFrameNum,
        trackedOutputXY: currTrace.landing.previousOutputXY,
        stopReason: 'missing-frame',
        trace: null,
      });
      break;
    }
    const [nextX, nextY] = currTrace.landing.previousOutputXY;
    const prevTrace = traceSinglePixelOnGrid(prevGrid, prevEntry, prevFrameNum, view, nextX, nextY);
    surfaceTrack.push({
      submittedFrame: prevFrameNum,
      trackedOutputXY: [nextX, nextY],
      stopReason: 'tracked',
      trace: prevTrace,
    });
    currTrace = prevTrace;
  }

  const cliPath = bundle.cliRunPath ?? `${bundle.runId}.temporal-upscaler-run.json`;
  const summary = summarizeTemporalUpscalerRun(bundle, view);
  return {
    kind: 'temporal-upscaler-pixel-trace',
    runId: bundle.runId,
    backend: bundle.backend,
    view,
    submittedFrame: options.submittedFrame,
    outputXY: center.outputXY,
    failureCode: center.attributionLimited
      ? 'missing-history-attribution-limited'
      : summary.failureCode,
    replayCommand: buildTraceCliCommand(
      cliPath,
      view,
      options.submittedFrame,
      center.outputXY[0],
      center.outputXY[1],
    ),
    viewLink: buildTraceViewLink(
      bundle.runId,
      view,
      options.submittedFrame,
      center.outputXY[0],
      center.outputXY[1],
    ),
    center,
    patch,
    surfaceTrack,
  };
}
