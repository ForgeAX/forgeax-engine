// @forgeax/engine-rhi-debug/src/tsr-diagnostics.ts
//
// Headless pixel-level TSR provenance, cross-frame surface-reprojected tracing,
// and final-blend verification with strict `measured` / `derived` / `missing` attribution.

import { halfFloat } from '@forgeax/engine-math';
import { buildFrameModel, type FrameModel, type WorkEntry } from './frame-model';
import { summarizePasses } from './pass-summary';
import { decodeTape, digestBytes as tapeDigest } from './protocol/codec';
import type { Tape } from './protocol/types';
import type { BatchReadRequest, ReplaySession } from './replay/session';
import { decodeTexelRaw } from './texel-decode';
import {
  evaluateTsrTrajectory,
  type TsrDegradationKind,
  type TsrReportedAntialiasMode,
  type TsrTrajectoryEvaluationOptions,
  type TsrTrajectoryFrameInput,
  type TsrTrajectoryReport,
  type TsrWorstRegionSummary,
} from './tsr-motion-metrics';

export type TsrValueProvenance = 'measured' | 'derived' | 'missing';

export type TsrDiagnosticFailureCode =
  | 'none'
  | 'wrong-velocity'
  | 'stale-history'
  | 'rejected-all-history'
  | 'extra-blur'
  | 'overshoot-sharpening'
  | 'missing-history-attribution-limited'
  | 'incomplete-or-mode-mismatch';

export type TsrFirstDeviationStep =
  | 'none'
  | 'history-missing-unseeded'
  | 'input-velocity-or-dilate'
  | 'reprojection-or-disocclusion'
  | 'moire-anti-flicker'
  | 'shading-rejection-or-clamp'
  | 'final-history-blend';

export interface TsrAttributedValue<T> {
  readonly value: T | null;
  readonly provenance: TsrValueProvenance;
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
export interface TsrMeasuredBlendPixel {
  readonly currentFilteredRgb: readonly [number, number, number];
  readonly rawHistoryRgb: readonly [number, number, number];
  readonly clampedHistoryRgb: readonly [number, number, number];
  readonly blendedHistoryRgb: readonly [number, number, number];
  readonly normalizedHistoryWeight: number;
  readonly normalizedCurrentWeight: number;
  readonly finalOutputRgb: readonly [number, number, number];
  readonly workIndex?: number;
  readonly resourceId?: string;
  readonly textureLabel?: string;
}

export interface TsrMeasuredBlendFrame {
  readonly width: number;
  readonly height: number;
  readonly regionOrigin?: readonly [number, number];
  readonly regionSize?: readonly [number, number];
  /** Packed 16 floats per pixel in region: [curr(3), rawHist(3), clampHist(3), blendHist(3), wHist, wCurr, out(2..)] or structured map. */
  readonly pixels:
    | ReadonlyMap<string, TsrMeasuredBlendPixel>
    | Readonly<Record<string, TsrMeasuredBlendPixel>>;
}

export interface TsrCapturedFrameEntry extends TsrTrajectoryFrameInput {
  readonly view?: string;
  readonly tapeBytes?: Uint8Array;
  /** True when history resources were intentionally stripped or unseeded in replay/capture. */
  readonly historyStripped?: boolean;
  /** Optional bounded GPU diagnostic blend readback recorded only when diagnostics mode was armed. */
  readonly measuredBlend?: TsrMeasuredBlendFrame;
}

export interface TsrRunBundle {
  readonly runId: string;
  readonly backend: string;
  readonly execution: 'compute' | 'raster';
  readonly defaultView?: string;
  readonly cliRunPath?: string;
  readonly frames: readonly TsrCapturedFrameEntry[];
  readonly evaluationOptions?: TsrTrajectoryEvaluationOptions;
}

export interface TsrRunSummaryOutput {
  readonly kind: 'tsr-run-summary';
  readonly runId: string;
  readonly backend: string;
  readonly execution: 'compute' | 'raster';
  readonly view: string;
  readonly antialiasMode: TsrReportedAntialiasMode;
  readonly submittedFrameCount: number;
  readonly frameRange: readonly [number, number] | null;
  readonly failureCode: TsrDiagnosticFailureCode;
  readonly attributionLimited: boolean;
  readonly attributionLimitedFrames: readonly number[];
  readonly firstAnomalyFrame: number | null;
  readonly peakFrame: number | null;
  readonly recoveryFrame: number | null;
  readonly worstRegions: readonly (TsrWorstRegionSummary & {
    readonly replayCommand: string;
    readonly viewLink: string;
  })[];
  readonly trajectoryMetrics: {
    readonly ghostingPeakResidual: number;
    readonly ghostingStatus: TsrTrajectoryReport['ghosting']['status'];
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

export interface TsrDecodedParams {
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
  readonly dilatedPrev: boolean;
  readonly reprojectionFieldEnabled: boolean;
  readonly thinGeometryEnabled: boolean;
  readonly depthModel?: readonly [number, number, number, number];
}

export interface TsrPixelTraceRecord {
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
    readonly jacobianProvenance?: TsrValueProvenance;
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
    readonly previousValidity: TsrAttributedValue<number>;
    readonly clampedPrevValidity: TsrAttributedValue<number>;
    readonly outputValidity: TsrAttributedValue<number>;
    readonly accumulatedSamples: TsrAttributedValue<number>;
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
    readonly currentFilteredColor: TsrAttributedValue<readonly [number, number, number]>;
    readonly rawHistoryColor: TsrAttributedValue<readonly [number, number, number] | null>;
    readonly clampedHistoryColor: TsrAttributedValue<readonly [number, number, number] | null>;
    readonly blendedHistoryColor: TsrAttributedValue<readonly [number, number, number] | null>;
    readonly normalizedHistoryWeight: TsrAttributedValue<number | null>;
    readonly normalizedCurrentWeight: TsrAttributedValue<number | null>;
    readonly finalOutputColor: TsrAttributedValue<readonly [number, number, number] | null>;
    readonly liveObservedOutputColor: readonly [number, number, number] | null;
    readonly referenceColor: readonly [number, number, number] | null;
    readonly outputErrorL1: number | null;
  };
  readonly attributionLimited: boolean;
  readonly attributionLimitedStep: string | null;
  readonly firstDeviation: {
    readonly step: TsrFirstDeviationStep;
    readonly detail: string;
  };
}

export interface TsrPixelTraceOutput {
  readonly kind: 'tsr-pixel-trace';
  readonly runId: string;
  readonly backend: string;
  readonly view: string;
  readonly submittedFrame: number;
  readonly outputXY: readonly [number, number];
  readonly failureCode: TsrDiagnosticFailureCode;
  readonly replayCommand: string;
  readonly viewLink: string;
  readonly center: TsrPixelTraceRecord;
  readonly patch: readonly TsrPixelTraceRecord[];
  /** Multi-frame backward trace that follows reprojected surface coordinates each frame. */
  readonly surfaceTrack: readonly {
    readonly submittedFrame: number;
    readonly trackedOutputXY: readonly [number, number];
    readonly stopReason: 'tracked' | 'offscreen' | 'disoccluded' | 'first-frame' | 'missing-frame';
    readonly trace: TsrPixelTraceRecord | null;
  }[];
}

export interface TsrReplayedStageTexels {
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

export interface TsrFrameDiagnosticGrid {
  readonly params: TsrDecodedParams;
  readonly model: FrameModel;
  readonly unseededIds: ReadonlySet<string>;
  readonly scene: TsrReplayedStageTexels | null;
  readonly dilated: TsrReplayedStageTexels | null;
  readonly dilateEdge: TsrReplayedStageTexels | null;
  readonly reprojectionField: TsrReplayedStageTexels | null;
  readonly inputGcs: TsrReplayedStageTexels | null;
  readonly historyGcs: TsrReplayedStageTexels | null;
  readonly decimate: TsrReplayedStageTexels | null;
  readonly moireHistory: TsrReplayedStageTexels | null;
  readonly moireError: TsrReplayedStageTexels | null;
  readonly decision: TsrReplayedStageTexels | null;
  readonly spatial: TsrReplayedStageTexels | null;
  readonly previousColor: TsrReplayedStageTexels | null;
  readonly previousMetadata: TsrReplayedStageTexels | null;
  readonly resurrectedColor: TsrReplayedStageTexels | null;
  readonly resurrectedMetadata: TsrReplayedStageTexels | null;
  readonly thinGeometry: TsrReplayedStageTexels | null;
  readonly colorOutput: TsrReplayedStageTexels | null;
  readonly metadataOutput: TsrReplayedStageTexels | null;
  readonly resolvedOutput: TsrReplayedStageTexels | null;
}

const TSR_HISTORY_SAMPLE_COUNT = 16.0;
const TSR_REJECTED_SAMPLE_COUNT = 2.0;
const TSR_VELOCITY_SAMPLE_COUNT = 4.0;

function mapFailureCode(
  degradation: TsrDegradationKind,
  attributionLimited: boolean,
): TsrDiagnosticFailureCode {
  if (degradation === 'incomplete-or-mode-mismatch') return 'incomplete-or-mode-mismatch';
  if (attributionLimited && degradation !== 'healthy') return 'missing-history-attribution-limited';
  if (degradation === 'healthy') {
    return attributionLimited ? 'missing-history-attribution-limited' : 'none';
  }
  return degradation;
}

function hashFloatFrames(frames: readonly TsrCapturedFrameEntry[]): string {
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
  return `forgeax rhi tsr --run ${cliRunPath} --view ${view} --frame ${frame} --x ${x} --y ${y} --track 4 --json`;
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

function checkFrameUnseededHistory(entry: TsrCapturedFrameEntry): boolean {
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
    return /tsr-(?:history|guide|moire)/i.test(label);
  });
}

export function summarizeTsrRun(bundle: TsrRunBundle, requestedView?: string): TsrRunSummaryOutput {
  const view = requestedView ?? bundle.defaultView ?? 'primary';
  const viewFrames = bundle.frames.filter((f) => (f.view ?? view) === view);
  const report = evaluateTsrTrajectory(viewFrames, bundle.evaluationOptions);
  const cliPath = bundle.cliRunPath ?? `${bundle.runId}.tsr-run.json`;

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
  const antialiasMode: TsrReportedAntialiasMode =
    modes.size === 1 ? (viewFrames[0]?.antialiasMode ?? 'tsr') : 'fallback';
  const firstFrame = viewFrames[0]?.submittedFrame;
  const lastFrame = viewFrames.at(-1)?.submittedFrame;

  return {
    kind: 'tsr-run-summary',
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

export function decodeTsrParamsBuffer(bytes: Uint8Array): TsrDecodedParams {
  const padded = new Uint8Array(336);
  padded.set(bytes.subarray(0, Math.min(336, bytes.byteLength)));
  const f32 = new Float32Array(padded.buffer);
  const u32 = new Uint32Array(padded.buffer);
  const rawHistScale = readF32At(f32, 19, 0);
  const flags = u32[78] ?? 0;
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
    hasSecondary: Boolean(u32[11]),
    hasCoverage: Boolean(u32[12]),
    deltaSeconds: readF32At(f32, 13, 1 / 60),
    outputSize: [Math.max(1, readF32At(f32, 14, 1)), Math.max(1, readF32At(f32, 15, 1))],
    historyScale: rawHistScale > 1.01 ? rawHistScale : 1.0,
    exposure: rawExp * oneOverPreExp,
    previousExposure: readPosF32At(f32, 23, 1),
    resurrectionAvailable: Boolean(u32[76]),
    dilatedPrev: (flags & 1) !== 0,
    reprojectionFieldEnabled: (flags & 2) !== 0,
    thinGeometryEnabled: (flags & 4) !== 0,
    depthModel: [
      readF32At(f32, 16, 0),
      readF32At(f32, 17, 0),
      readF32At(f32, 18, 0),
      readF32At(f32, 19, 0),
    ],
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

function findTsrWork(model: FrameModel, entryPrefix: string): WorkEntry | undefined {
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
    work.pipeline.shaders.find((s) => s.entryPoint !== 'tsr_fullscreen')?.entryPoint ?? 'unknown'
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

type GridStageKey = keyof Omit<TsrFrameDiagnosticGrid, 'params' | 'model' | 'unseededIds'>;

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
): Promise<TsrDecodedParams> {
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
      return decodeTsrParamsBuffer(readRes.value[0].value.bytes);
    }
  }
  return decodeTsrParamsBuffer(new Uint8Array(0));
}

function collectPendingTsrGridSlots(model: FrameModel, reconstruct: WorkEntry): PendingGridSlot[] {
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
  pushBinding('previousMetadata', reconstruct, 4, true);
  pushBinding('decision', reconstruct, 5);
  pushBinding('spatial', reconstruct, 8);
  pushBinding('resurrectedColor', reconstruct, 9, true);
  pushBinding('resurrectedMetadata', reconstruct, 10, true);
  pushBinding('dilateEdge', reconstruct, 11);

  pushOutput('dilateEdge', findTsrWork(model, 'tsr_dilate'), 4, 1);
  const analyze = findTsrWork(model, 'tsr_analyze');
  pushOutput('inputGcs', analyze, 9, 0);
  pushOutput('historyGcs', analyze, 10, 1);
  pushOutput('decimate', analyze, 12, 3);
  const moireHist = findTsrWork(model, 'tsr_moire_history');
  pushOutput('moireHistory', moireHist, 7, 0);
  pushOutput('moireError', moireHist, 8, 1);

  const isLeanCompute =
    reconstruct.kind === 'dispatchWorkgroups' &&
    !reconstruct.bindings.some(
      (b) => b.groupIndex === 0 && b.binding === 16 && b.access === 'write',
    );
  pushOutput('colorOutput', reconstruct, 14, 0);
  pushOutput('metadataOutput', reconstruct, isLeanCompute ? 15 : 16, 2);
  pushOutput('resolvedOutput', findTsrWork(model, 'tsr_resolve'), 3, 0);
  return slots;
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

export async function replayTsrDiagnosticGrid(
  tape: Tape,
  session: ReplaySession,
): Promise<TsrFrameDiagnosticGrid> {
  const model = buildFrameModel(tape);
  const unseededIds = new Set(model.unseededResources.map((u) => u.resourceId));
  const reconstruct = findTsrWork(model, 'tsr_reconstruct');
  if (!reconstruct) throw new Error('Tape contains no tsr_reconstruct work item');

  const params = await readReconstructParams(model, reconstruct, session);
  const uniqueSlots = deduplicateValidTextureSlots(
    model,
    collectPendingTsrGridSlots(model, reconstruct),
  );
  const requests = uniqueSlots.map(toStageReadRequest);
  const readOut = requests.length > 0 ? await session.readAtWorks(requests) : null;
  const built: Partial<Record<GridStageKey, TsrReplayedStageTexels>> = {};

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
        unseeded: unseededIds.has(slot.texId),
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

  return finalizeDiagnosticGrid(params, model, unseededIds, built);
}

function orNullStage(s: TsrReplayedStageTexels | undefined): TsrReplayedStageTexels | null {
  return s === undefined ? null : s;
}

function finalizeDiagnosticGrid(
  params: TsrDecodedParams,
  model: FrameModel,
  unseededIds: ReadonlySet<string>,
  built: Partial<Record<GridStageKey, TsrReplayedStageTexels>>,
): TsrFrameDiagnosticGrid {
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
    previousColor: orNullStage(built.previousColor),
    previousMetadata: orNullStage(built.previousMetadata),
    resurrectedColor: orNullStage(built.resurrectedColor),
    resurrectedMetadata: orNullStage(built.resurrectedMetadata),
    thinGeometry: orNullStage(built.thinGeometry),
    colorOutput: orNullStage(built.colorOutput),
    metadataOutput: orNullStage(built.metadataOutput),
    resolvedOutput: orNullStage(built.resolvedOutput),
  };
}

function loadTexel(
  stage: TsrReplayedStageTexels | null,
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
  stage: TsrReplayedStageTexels | null,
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
  stage: TsrReplayedStageTexels | null,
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
  provenance: TsrValueProvenance,
  stage: TsrReplayedStageTexels | null,
  channels: string,
  reason?: string,
): TsrAttributedValue<T> {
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
  scene: TsrReplayedStageTexels | null,
  dKO: readonly [number, number],
  kernelPixel: readonly [number, number],
  kernelFactor: number,
  exposure: number,
): {
  readonly color: readonly [number, number, number];
  readonly low: readonly [number, number, number];
  readonly high: readonly [number, number, number];
} {
  const c0 = loadTexel(scene, kernelPixel[0], kernelPixel[1]);
  const center: readonly [number, number, number] = [c0[0], c0[1], c0[2]];
  const towardX = dKO[0] < 0 ? -1 : 1;
  const towardY = dKO[1] < 0 ? -1 : 1;
  const sqX = Math.abs(dKO[0]) >= 0.25 ? 1 : -1;
  const sqY = Math.abs(dKO[1]) >= 0.25 ? 1 : -1;
  const duplicated = sqX + sqY === 2;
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

function classifyPixelFirstDeviation(
  historyMissing: boolean,
  disoccluded: boolean,
  lfr: number,
  disableClamp: number,
  moireError: number,
  speed: number,
  normHistWeight: number | null,
  outputErrorL1: number | null,
): { readonly step: TsrFirstDeviationStep; readonly detail: string } {
  if (historyMissing) {
    return {
      step: 'history-missing-unseeded',
      detail: 'History texture is unseeded/missing in capture; blend weights cannot be attributed',
    };
  }
  if (outputErrorL1 === null || outputErrorL1 < 0.04) {
    return {
      step: 'none',
      detail: 'Output matches spatial supersampled reference within tolerance',
    };
  }
  if (disoccluded && normHistWeight !== null && normHistWeight > 0.15 && disableClamp > 0.2) {
    return {
      step: 'reprojection-or-disocclusion',
      detail: `Disoccluded pixel retained unclamped history weight=${normHistWeight.toFixed(3)}`,
    };
  }
  if (moireError > 0.05 && lfr > 0.8 && outputErrorL1 >= 0.08) {
    return {
      step: 'moire-anti-flicker',
      detail: `Moire error (${moireError.toFixed(3)}) widened rejection box while output diverged (${outputErrorL1.toFixed(3)})`,
    };
  }
  if (lfr > 0.75 && normHistWeight !== null && normHistWeight > 0.25 && speed > 0.5) {
    return {
      step: 'input-velocity-or-dilate',
      detail: `Moving pixel (speed=${speed.toFixed(2)} px) reprojected mismatched history without rejection`,
    };
  }
  if (lfr < 0.25 || (normHistWeight !== null && normHistWeight > 0.2)) {
    return {
      step: 'shading-rejection-or-clamp',
      detail: `Rejection/clamp factor (lfr=${lfr.toFixed(3)}, clampOff=${disableClamp.toFixed(3)}) left output error=${outputErrorL1.toFixed(3)}`,
    };
  }
  return {
    step: 'final-history-blend',
    detail: `Final output diverged from reference by L1=${outputErrorL1.toFixed(3)}`,
  };
}

function lookupMeasuredBlend(
  frameEntry: TsrCapturedFrameEntry | undefined,
  x: number,
  y: number,
): TsrMeasuredBlendPixel | undefined {
  const mb = frameEntry?.measuredBlend;
  if (!mb) return undefined;
  const key = `${x},${y}`;
  if (mb.pixels instanceof Map) return mb.pixels.get(key);
  return (mb.pixels as Readonly<Record<string, TsrMeasuredBlendPixel>>)[key];
}

function extractFramePixelRgb(
  buf: Float32Array | readonly number[] | undefined,
  channels: number,
  outW: number,
  cx: number,
  cy: number,
): readonly [number, number, number] | null {
  if (buf === undefined) return null;
  const idx = (cy * outW + cx) * channels;
  return [buf[idx] ?? 0, buf[idx + 1] ?? 0, buf[idx + 2] ?? 0];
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
  grid: TsrFrameDiagnosticGrid,
  anchorX: number,
  anchorY: number,
  nx: number,
  ny: number,
  tup: readonly [number, number, number, number],
): boolean {
  if (nx === anchorX && ny === anchorY) return false;
  if (tup[2] < 0 || tup[3] >= 2.0) return false;
  return loadTexel(grid.dilateEdge, nx, ny)[1] < 0.5;
}

function cpuComputeBilateralJacobianAxes(
  grid: TsrFrameDiagnosticGrid,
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
  grid: TsrFrameDiagnosticGrid,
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
  grid: TsrFrameDiagnosticGrid,
  inW: number,
  inH: number,
  inPxX: number,
  inPxY: number,
  curUvX: number,
  curUvY: number,
  dilatedTuple: readonly [number, number, number, number],
  dilateOffset: readonly [number, number],
): {
  readonly jacobian: readonly [number, number, number, number] | null;
  readonly jacobianProvenance: TsrValueProvenance;
  readonly effMotionX: number;
  readonly effMotionY: number;
} {
  if (!grid.params.reprojectionFieldEnabled) {
    return {
      jacobian: null,
      jacobianProvenance: 'derived',
      effMotionX: dilatedTuple[0],
      effMotionY: dilatedTuple[1],
    };
  }
  if (grid.dilated === null || grid.dilateEdge === null) {
    return {
      jacobian: null,
      jacobianProvenance: 'missing',
      effMotionX: dilatedTuple[0],
      effMotionY: dilatedTuple[1],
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
  if (anc.geomTuple[2] < 0 || anc.geomTuple[3] >= 2.0) {
    return {
      jacobian: [0, 0, 0, 0],
      jacobianProvenance: 'derived',
      effMotionX: anc.geomTuple[0],
      effMotionY: anc.geomTuple[1],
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
  };
}

function resolvePixelRejectionFlags(
  params: TsrDecodedParams,
  insidePrev: boolean,
  decTuple: readonly [number, number, number, number],
  histGcsTuple: readonly [number, number, number, number],
  dilatedTuple: readonly [number, number, number, number],
) {
  const decisionBits = Math.round(decTuple[3] * 255);
  const resurrected =
    params.analysisValid && params.resurrectionAvailable && (decisionBits & 2) !== 0;
  const disoccluded = !resurrected && (!insidePrev || histGcsTuple[3] < 0.5);
  const lfr = params.analysisValid ? decTuple[0] : 1.0;
  const disableClamp = params.analysisValid && !disoccluded ? decTuple[1] : 0.0;
  const decreaseValidity = disoccluded ? 1.0 : params.analysisValid ? decTuple[2] : 0.0;
  const motionInvalid = dilatedTuple[3] >= 2.0;
  const reactive = Math.min(1, Math.max(0, dilatedTuple[3] - (motionInvalid ? 2.0 : 0.0)));
  return { decisionBits, resurrected, disoccluded, lfr, disableClamp, decreaseValidity, reactive };
}

function computePixelSharedHeader(
  grid: TsrFrameDiagnosticGrid,
  submittedFrame: number,
  view: string,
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
  const cx = Math.min(outW - 1, Math.max(0, Math.trunc(x)));
  const cy = Math.min(outH - 1, Math.max(0, Math.trunc(y)));
  const histX = Math.min(histW - 1, Math.floor(((cx + 0.5) * histW) / outW));
  const histY = Math.min(histH - 1, Math.floor(((cy + 0.5) * histH) / outH));
  const uvX = (histX + 0.5) / histW;
  const uvY = (histY + 0.5) / histH;
  const curUvX = uvX + params.jitterUv[0];
  const curUvY = uvY + params.jitterUv[1];
  const inPxX = Math.min(inW - 1, Math.max(0, Math.floor(curUvX * inW)));
  const inPxY = Math.min(inH - 1, Math.max(0, Math.floor(curUvY * inH)));

  const dilatedTuple = loadTexel(grid.dilated, inPxX, inPxY);
  const edgeTuple = loadTexel(grid.dilateEdge, inPxX, inPxY);
  const decTuple = loadTexel(grid.decision, inPxX, inPxY);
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
  );

  const prevUvX = uvX - motion.effMotionX;
  const prevUvY = uvY - motion.effMotionY;
  const insidePrev = prevUvX >= 0 && prevUvX < 1 && prevUvY >= 0 && prevUvY < 1;
  const prevOutX = Math.min(outW - 1, Math.max(0, Math.floor(prevUvX * outW)));
  const prevOutY = Math.min(outH - 1, Math.max(0, Math.floor(prevUvY * outH)));
  const { decisionBits, resurrected, disoccluded, lfr, disableClamp, decreaseValidity, reactive } =
    resolvePixelRejectionFlags(params, insidePrev, decTuple, histGcsTuple, dilatedTuple);

  const aaOffset = decodeAaOffset(spatialTuple[0], spatialTuple[1]);
  const aaLerp =
    insidePrev && !disoccluded && params.historyValid ? Math.min(1, Math.max(0, 1 - lfr * 4)) : 1;
  const outPosInX = curUvX * inW + aaOffset[0] * aaLerp;
  const outPosInY = curUvY * inH + aaOffset[1] * aaLerp;
  const kernelPxX = Math.min(inW - 1, Math.max(0, Math.floor(outPosInX)));
  const kernelPxY = Math.min(inH - 1, Math.max(0, Math.floor(outPosInY)));
  const dKO: readonly [number, number] = [
    Math.min(0.5, Math.max(-0.5, outPosInX - (kernelPxX + 0.5))),
    Math.min(0.5, Math.max(-0.5, outPosInY - (kernelPxY + 0.5))),
  ];
  const outVelX = motion.effMotionX * outW;
  const outVelY = motion.effMotionY * outH;
  const outSpeed = Math.hypot(outVelX, outVelY);
  const validDepth = dilatedTuple[2] >= 0;

  return {
    cx,
    cy,
    histX,
    histY,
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
    spatialZ: spatialTuple[2],
    moireErrorVal: moireErrTuple[0],
    effMotionX: motion.effMotionX,
    effMotionY: motion.effMotionY,
    outSpeed,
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
      validityAndRejection: {
        historyValidParam: params.historyValid,
        analysisValidParam: params.analysisValid,
        disoccluded,
        resurrected,
        lowFrequencyRejection: lfr,
        disableHistoryClamp: disableClamp,
        decreaseValidityMultiplier: decreaseValidity,
        spatialAaActive: (decisionBits & 1) !== 0,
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
  grid: TsrFrameDiagnosticGrid,
  hdr: ReturnType<typeof computePixelSharedHeader>,
  histTex: TsrReplayedStageTexels | null,
  histMetaTex: TsrReplayedStageTexels | null,
  finalOutStage: TsrReplayedStageTexels | null,
  liveOutRgb: readonly [number, number, number] | null,
  refRgb: readonly [number, number, number] | null,
  outputErrorL1: number | null,
): TsrPixelTraceRecord {
  const filt = filteredInput5Tap(
    grid.scene,
    hdr.dKO,
    [hdr.kernelPxX, hdr.kernelPxY],
    1.0,
    grid.params.exposure,
  );
  const missingReason = 'history-resource-unseeded-or-stripped';
  return {
    ...hdr.baseRecord,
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
    firstDeviation: classifyPixelFirstDeviation(
      true,
      hdr.disoccluded,
      hdr.lfr,
      hdr.disableClamp,
      hdr.moireErrorVal,
      hdr.outSpeed,
      null,
      outputErrorL1,
    ),
  };
}

function evaluateDerivedHistoryBlend(
  grid: TsrFrameDiagnosticGrid,
  hdr: ReturnType<typeof computePixelSharedHeader>,
  histTex: TsrReplayedStageTexels | null,
  histMetaTex: TsrReplayedStageTexels | null,
) {
  const h = 1.0 / TSR_HISTORY_SAMPLE_COUNT;
  const inputToHistory = hdr.histW / hdr.inW;
  const validHistory =
    grid.params.historyValid &&
    hdr.insidePrev &&
    (!hdr.disoccluded || hdr.resurrected) &&
    hdr.reactive < 1.0;
  const prevValidity = validHistory
    ? sampleBilinear(histMetaTex, hdr.prevUvX, hdr.prevUvY)[0]
    : 0.0;
  const blendFactor = validHistory ? 1.0 - hdr.lfr : 1.0;
  const prevWeightMult = (1.0 - blendFactor) / Math.max(blendFactor, 1e-20);
  const clampedPrev = Math.min(
    prevValidity,
    1.0 - (1.0 - TSR_REJECTED_SAMPLE_COUNT * h) * Math.max(hdr.decreaseValidity, hdr.reactive),
  );
  const coarseCurrent = sampleWeight(1.0, hdr.dKO[0], hdr.dKO[1], 0.0) * h;
  const idealCurrent = sampleWeight(inputToHistory, hdr.dKO[0], hdr.dKO[1], 0.0) * h;
  const refHyst =
    clampedPrev + idealCurrent > 0 ? idealCurrent / (clampedPrev + idealCurrent) : 1.0;
  const coarseRej = Math.min(coarseCurrent * prevWeightMult, 1.0);
  const coarseRef = Math.min(coarseCurrent * ((1 - refHyst) / Math.max(refHyst, 1e-20)), 1.0);
  const refining = Math.min(
    coarseRej < coarseRef ? 0.0 : 1.0,
    Math.min(1, Math.max(0, clampedPrev * TSR_HISTORY_SAMPLE_COUNT)),
  );
  const kernelLerp =
    validHistory && !hdr.disoccluded ? Math.min(1, Math.max(0, hdr.lfr * 16 - 13)) * refining : 0.0;
  const kernelFactor = (1.0 - 0.5 * hdr.spatialZ) * (1 - kernelLerp) + inputToHistory * kernelLerp;
  const filtered = filteredInput5Tap(
    grid.scene,
    hdr.dKO,
    [hdr.kernelPxX, hdr.kernelPxY],
    kernelFactor,
    grid.params.exposure,
  );
  const alignFactor = 1.0 * (1 - kernelLerp) + inputToHistory * kernelLerp;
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
    const amp = Math.min(1, Math.max(0, 1 - TSR_VELOCITY_SAMPLE_COUNT * h));
    const histL = luma4(blendedHistRgb);
    const currL = luma4(filtered.color);
    const stab = Math.abs(currL - histL) / Math.max(Math.max(currL, histL), 1e-4);
    const histSpeed = Math.hypot(hdr.effMotionX * hdr.histW, hdr.effMotionY * hdr.histH);
    prevWeight = Math.min(prevWeight, Math.max(1 - amp * Math.min(1, histSpeed), stab));
    const blendHist = prevWeight * hdrWeightY(histL, grid.params.exposure);
    const blendCurr = currentWeight * hdrWeightY(currL, grid.params.exposure);
    const total = blendHist + blendCurr;
    if (total > 0) {
      normCurrW = blendCurr / total;
      normHistW = blendHist / total;
    }
  }
  return {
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

function buildSeededHistoryPixelTrace(
  grid: TsrFrameDiagnosticGrid,
  hdr: ReturnType<typeof computePixelSharedHeader>,
  submittedFrame: number,
  histTex: TsrReplayedStageTexels | null,
  histMetaTex: TsrReplayedStageTexels | null,
  finalOutStage: TsrReplayedStageTexels | null,
  replayedOutRgb: readonly [number, number, number],
  measuredBlend: TsrMeasuredBlendPixel | undefined,
  liveOutRgb: readonly [number, number, number] | null,
  refRgb: readonly [number, number, number] | null,
  outputErrorL1: number | null,
): TsrPixelTraceRecord {
  const blend = evaluateDerivedHistoryBlend(grid, hdr, histTex, histMetaTex);
  const metaOutTuple = loadTexel(grid.metadataOutput, hdr.histX, hdr.histY);
  const outValidity =
    grid.metadataOutput !== null
      ? metaOutTuple[0]
      : Math.ceil(255 * (blend.currentWeight + blend.prevWeight)) / 255;
  const blendProv: TsrValueProvenance = measuredBlend !== undefined ? 'measured' : 'derived';
  const effNormHistW = measuredBlend ? measuredBlend.normalizedHistoryWeight : blend.normHistW;
  const effNormCurrW = measuredBlend ? measuredBlend.normalizedCurrentWeight : blend.normCurrW;
  const historyKind: TsrPixelTraceRecord['historySource']['kind'] =
    !blend.validHistory || effNormHistW <= 0
      ? 'rejected-current-only'
      : hdr.resurrected
        ? 'resurrection-snapshot'
        : 'previous-frame';

  return {
    ...hdr.baseRecord,
    accumulation: {
      previousValidity: makeAttributed(
        blend.prevValidity,
        histMetaTex ? 'measured' : 'derived',
        histMetaTex,
        'r',
      ),
      clampedPrevValidity: makeAttributed(blend.clampedPrev, 'derived', histMetaTex, 'r'),
      outputValidity: makeAttributed(
        outValidity,
        grid.metadataOutput !== null ? 'measured' : 'derived',
        grid.metadataOutput,
        'r',
      ),
      accumulatedSamples: makeAttributed(
        outValidity * TSR_HISTORY_SAMPLE_COUNT,
        'derived',
        grid.metadataOutput,
        'r*16',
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
    attributionLimited: false,
    attributionLimitedStep: null,
    firstDeviation: classifyPixelFirstDeviation(
      false,
      hdr.disoccluded,
      hdr.lfr,
      hdr.disableClamp,
      hdr.moireErrorVal,
      hdr.outSpeed,
      effNormHistW,
      outputErrorL1,
    ),
  };
}

export function traceSinglePixelOnGrid(
  grid: TsrFrameDiagnosticGrid,
  frameEntry: TsrCapturedFrameEntry | undefined,
  submittedFrame: number,
  view: string,
  x: number,
  y: number,
): TsrPixelTraceRecord {
  const hdr = computePixelSharedHeader(grid, submittedFrame, view, x, y);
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
  const liveOutRgb = extractFramePixelRgb(frameEntry?.outputLinear, ch, hdr.outW, hdr.cx, hdr.cy);
  const refRgb = extractFramePixelRgb(frameEntry?.referenceLinear, ch, hdr.outW, hdr.cx, hdr.cy);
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
    );
  }
  const measuredBlend = lookupMeasuredBlend(frameEntry, hdr.cx, hdr.cy);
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
  );
}

export interface TraceTsrPixelOptions {
  readonly view?: string;
  readonly submittedFrame: number;
  readonly outputXY: readonly [number, number];
  readonly patchRadius?: number;
  readonly trackFrames?: number;
  readonly openGridForFrame: (
    frame: number,
    entry: TsrCapturedFrameEntry | undefined,
  ) => Promise<TsrFrameDiagnosticGrid | null>;
}

export async function traceTsrPixel(
  bundle: TsrRunBundle,
  options: TraceTsrPixelOptions,
): Promise<TsrPixelTraceOutput> {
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

  const patch: TsrPixelTraceRecord[] = [];
  const r = Math.min(4, Math.max(0, Math.trunc(options.patchRadius ?? 0)));
  const outW = center.dimensions.outputWidth;
  const outH = center.dimensions.outputHeight;
  for (let dy = -r; dy <= r; dy++) {
    for (let dx = -r; dx <= r; dx++) {
      const px = x + dx;
      const py = y + dy;
      if (px < 0 || px >= outW || py < 0 || py >= outH) continue;
      patch.push(traceSinglePixelOnGrid(grid, targetEntry, options.submittedFrame, view, px, py));
    }
  }

  // Backward cross-frame surface tracking: updates (curX, curY) via reprojected landing previousUv!
  const maxBack = Math.min(16, Math.max(0, Math.trunc(options.trackFrames ?? 3)));
  const surfaceTrack: TsrPixelTraceOutput['surfaceTrack'][number][] = [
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

  const cliPath = bundle.cliRunPath ?? `${bundle.runId}.tsr-run.json`;
  const summary = summarizeTsrRun(bundle, view);
  return {
    kind: 'tsr-pixel-trace',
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
