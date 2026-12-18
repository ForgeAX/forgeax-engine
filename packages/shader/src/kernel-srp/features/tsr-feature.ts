import {
  deriveGroup0LayoutFromWgsl,
  WGSL_TSR_TRANSLUCENT_RESPONSE_COMPUTE,
  WGSL_TSR_TRANSLUCENT_RESPONSE_FRAGMENT,
} from '../../kernel/index.js';
import { getRegisteredSceneVelocitySource } from './scene-velocity-feature';
// UE 5.8.1 15-Pass Temporal Super Resolution (TSR) KernelRenderFeature for
// `@forgeax/engine-render-kernel`. Consumes the single-authority WGSL stages
// directly from `@forgeax/engine-shader`:
//   1. tsr_measure_opaque     (pre-fog flickering luma guide)
//   2. tsr_dilate             (Reverse-Z closest-depth velocity dilation + moving mask)
//   3. tsr_analyze            (DecimateHistory: GCS input/history, moire reprojection, decimate)
//   4. tsr_resurrect_guide    (DecimateHistory persistent snapshot guide reprojection)
//   5. tsr_moire_clamp        (ComputeMoireError stage 1)
//   6. tsr_moire_measure      (ComputeMoireError stage 2)
//   7. tsr_moire_update       (ComputeMoireError stage 3)
//   8. tsr_moire_history      (ComputeMoireError stage 4 -> moireWrite + moireError)
//   9. tsr_clamp              (AnnihilateMutually3x3 for current history)
//  10. tsr_measure            (MeasureRejection for current history)
//  11. tsr_clamp              (AnnihilateMutually3x3 for resurrected snapshot)
//  12. tsr_resurrect_measure  (MeasureRejection for resurrected snapshot)
//  13. tsr_reject             (TSRRejectShading -> guideWrite + rejection decision)
//  14. tsr_spatial            (TSRSpatialAntiAliasing)
//  15. tsr_reconstruct        (Lean 16x8 TSRUpdateHistory -> color + stability [+ optional half HDR])
//  +   tsr-resurrection-store (persistent 2-slot ring snapshot every 31 frames)

import {
  TSR_ANALYZE_FRAGMENT_WGSL,
  TSR_ANALYZE_WGSL,
  TSR_CLAMP_FRAGMENT_WGSL,
  TSR_CLAMP_WGSL,
  TSR_DILATE_FRAGMENT_VELOCITY_WGSL,
  TSR_DILATE_VELOCITY_WGSL,
  TSR_MEASURE_FRAGMENT_WGSL,
  TSR_MEASURE_WGSL,
  TSR_MOIRE_CLAMP_FRAGMENT_WGSL,
  TSR_MOIRE_CLAMP_WGSL,
  TSR_MOIRE_HISTORY_FRAGMENT_WGSL,
  TSR_MOIRE_HISTORY_WGSL,
  TSR_MOIRE_MEASURE_FRAGMENT_WGSL,
  TSR_MOIRE_MEASURE_WGSL,
  TSR_MOIRE_UPDATE_FRAGMENT_WGSL,
  TSR_MOIRE_UPDATE_WGSL,
  TSR_OPAQUE_FRAGMENT_WGSL,
  TSR_OPAQUE_WGSL,
  TSR_RECONSTRUCT_FRAGMENT_WGSL,
  TSR_RECONSTRUCT_HALF_WGSL,
  TSR_RECONSTRUCT_LEAN_HALF_WGSL,
  TSR_RECONSTRUCT_LEAN_WGSL,
  TSR_RECONSTRUCT_WGSL,
  TSR_REJECT_FRAGMENT_WGSL,
  TSR_REJECT_WGSL,
  TSR_RESOLVE_FRAGMENT_WGSL,
  TSR_RESOLVE_WGSL,
  TSR_RESURRECT_CLAMP_FRAGMENT_WGSL,
  TSR_RESURRECT_CLAMP_WGSL,
  TSR_RESURRECT_GUIDE_FRAGMENT_WGSL,
  TSR_RESURRECT_GUIDE_WGSL,
  TSR_RESURRECT_MEASURE_FRAGMENT_WGSL,
  TSR_RESURRECT_MEASURE_WGSL,
  TSR_SPATIAL_FRAGMENT_WGSL,
  TSR_SPATIAL_WGSL,
} from '../../tsr-source.js';
import type {
  KernelGraphBufferHandle,
  KernelGraphTextureHandle,
  KernelGraphTextureRef,
  KernelOwnedAssetApi,
  KernelPipelineTargets,
  KernelRenderFeature,
  KernelRenderFeatureStage,
} from '../kernel-interfaces.js';
import type {
  BindingSetId,
  BufferId,
  SamplerId,
  ShaderProgramId,
  TextureId,
} from '../kernel-primitives.js';
import {
  type KernelError,
  kernelErr,
  ok,
  type Result,
  TEXTURE_FORMAT_R32_UINT,
  TEXTURE_FORMAT_RGBA8_UNORM,
  TEXTURE_FORMAT_RGBA16_FLOAT,
} from '../kernel-primitives.js';
import { kernelMat4Invert, resolveRenderScaledExtent } from '../math.js';
import { TemporalHistoryPool, type TemporalHistorySlot } from '../temporal-history.js';
import type { KernelStandardCameraInput, KernelStandardPipelineFrame } from '../types.js';
import {
  SCENE_COVERAGE_EXTRA_KEY,
  SCENE_SECONDARY_REACTIVITY_EXTRA_KEY,
  SCENE_VELOCITY_EXTRA_KEY,
  SCENE_VELOCITY_VIEW_BYTES,
} from './scene-velocity-feature.js';
import {
  commitTemporalViewHistory,
  createTemporalViewHistorySnapshot,
  deriveTemporalViewEvaluationInput,
  evaluateTemporalViewResetReason,
  type TaaSceneVelocitySource,
  type TemporalViewEvaluationInput,
  type TemporalViewHistorySnapshot,
  type TemporalViewResetReason,
} from './taa-feature.js';

import {
  computeTsrHistoryBudget,
  type DecodedTsrDiagnosticAtlas,
  type DecodedTsrDiagnosticPixel,
  decodeTsrDiagnosticAtlas,
  type TsrDiagnosticAttributedValue,
  type TsrDiagnosticCaptureConfig,
  TsrDiagnosticCaptureController,
  type TsrDiagnosticCaptureStatus,
  type TsrDiagnosticFieldSource,
  type TsrDiagnosticFieldStatus,
  type TsrDiagnosticFrameTicket,
  type TsrDiagnosticRegion,
  type TsrHistoryBudgetInspection,
} from './tsr-feature-diagnostics.js';

export {
  computeTsrHistoryBudget,
  type DecodedTsrDiagnosticAtlas,
  type DecodedTsrDiagnosticPixel,
  decodeTsrDiagnosticAtlas,
  type TsrDiagnosticAttributedValue,
  type TsrDiagnosticCaptureConfig,
  type TsrDiagnosticCaptureStatus,
  type TsrDiagnosticFieldSource,
  type TsrDiagnosticFieldStatus,
  type TsrDiagnosticFrameTicket,
  type TsrDiagnosticRegion,
  type TsrHistoryBudgetInspection,
};

const TSR_OPAQUE_GUIDE_EXTRA_SLOT = 'tsrOpaqueGuide';

export { TSR_OPAQUE_GUIDE_EXTRA_SLOT as TSR_OPAQUE_GUIDE_EXTRA_KEY };
export const TSR_RASTER_ATTACHMENT_BYTES_PER_SAMPLE = 32;
const AUTO_EXPOSURE_CANDIDATE_SLOT = 'auto-exposure-candidate';

export interface TsrRasterCapabilityInput {
  readonly rgba16floatRenderable?: boolean | undefined;
  readonly maxColorAttachments?: number | undefined;
  readonly maxColorAttachmentBytesPerSample?: number | undefined;
}

export interface TsrCapabilityInput extends TsrRasterCapabilityInput {
  readonly compute?: boolean | undefined;
  readonly storageTexture?: boolean | undefined;
}

/** True when the device supports compute + storage-texture TSR. */
export function usesTsrCompute(caps: {
  readonly compute?: boolean | undefined;
  readonly storageTexture?: boolean | undefined;
}): boolean {
  return caps.compute === true && caps.storageTexture === true;
}

/** Authoritative raster capability pre-check (`9f09ae2490~1:tsr/capabilities.ts`). */
export function supportsTsrRaster(caps: TsrRasterCapabilityInput): boolean {
  return (
    caps.rgba16floatRenderable === true &&
    (caps.maxColorAttachments ?? 0) >= 4 &&
    (caps.maxColorAttachmentBytesPerSample ?? TSR_RASTER_ATTACHMENT_BYTES_PER_SAMPLE) >=
      TSR_RASTER_ATTACHMENT_BYTES_PER_SAMPLE
  );
}

/** True when the device supports either compute TSR or raster fallback TSR. */
export function supportsTsrCapabilities(caps: TsrCapabilityInput): boolean {
  return usesTsrCompute(caps) || supportsTsrRaster(caps);
}

/**
 * Automatic view material texture mip bias (`9f09ae2490~1:temporal/view.ts:53-58`,
 * UE 5.8.1 SceneVisibility.cpp:5336-5351 with Offset=-0.3, Min=-2, Quantization=1024):
 * `-0.296875` at 100%, `-1.296875` at 50% DRS.
 */
export function temporalMaterialTextureMipBias(renderScale: number): number {
  const resolutionFraction = Math.max(1e-4, renderScale);
  const bias = -Math.max(-Math.log2(resolutionFraction), 0) - 0.3;
  const clamped = Math.min(Math.max(Math.max(bias, -2), -4), 4);
  const step = 8 / 1024;
  return Math.ceil(clamped / step) * step;
}

const FIRST_PRIMES = [2, 3, 5, 7, 11, 13, 17, 19, 23, 29, 31, 37, 41, 43, 47, 53, 59, 61] as const;

const TSR_PARAMS_BYTES = 336;
const TSR_RESURRECTION_INTERVAL = 31;
const TSR_RESURRECTION_MIN_AGE = 2;
const TAA_FLICKER_PERIOD = 2;
const TAA_FLICKER_FRAME_RATE_CAP = 60;
const TAA_FLICKER_MAX_PARALLAX_VELOCITY = 10;
const TAA_FLICKER_MIN_BLEND = 0.05;
const STORAGE_HISTORY_USAGE = 0x01 | 0x02 | 0x04 | 0x08 | 0x10;
const RASTER_HISTORY_USAGE = 0x01 | 0x02 | 0x04 | 0x10;
const RESURRECTION_SLOT_USAGE = 0x01 | 0x02 | 0x04;
const GPU_BUF_COPY_SRC = 0x04;
const GPU_BUF_COPY_DST = 0x08;
const GPU_BUF_UNIFORM = 0x40;

// Translucent & secondary-reactivity rejection pass (consumes opaque luma delta + SSR/Water SLW reactivity).

function resolveTsrExposure(
  camera: KernelStandardCameraInput,
  exposureHint: number,
  hasAutoExposureCandidate: boolean,
): { readonly useEyeAdapt: boolean; readonly fallbackExp: number } {
  const aeMode = camera.autoExposure?.mode;
  const isAuto = aeMode !== undefined && aeMode !== 'manual';
  const fallbackExp = isAuto
    ? (camera.autoExposure?.fallback ?? camera.exposure ?? exposureHint)
    : (camera.exposure ?? exposureHint);
  return {
    useEyeAdapt: isAuto && hasAutoExposureCandidate,
    fallbackExp: Math.max(0.001, fallbackExp),
  };
}

export function tsrHalton(index: number, base: number): number {
  let result = 0;
  let f = 1 / base;
  let i = Math.max(1, index | 0);
  while (i > 0) {
    result += f * (i % base);
    i = Math.floor(i / base);
    f /= base;
  }
  return result;
}

export { resolveRenderScaledExtent };

/** Matches `packages/render/src/temporal/view.ts::temporalJitterSampleCount('tsr', scale)`. */
export function tsrJitterSampleCount(renderScale: number): number {
  const frac = Math.max(0.5, Math.min(1.0, renderScale));
  const target = Math.round(8 * Math.max(1, 1 / (frac * frac)));
  for (const p of FIRST_PRIMES) {
    if (p >= target) return p;
  }
  return 61;
}

/** Computes Halton(2, 3) subpixel jitter in input pixels `[-0.5, +0.5]` and NDC `[-1/W, +1/W]`. */
export function computeTsrJitter(
  frameIndex: number,
  renderWidth: number,
  renderHeight: number,
  renderScale: number,
  outNdc: [number, number],
  outPixels?: [number, number],
  usePrimePeriod = true,
): void {
  const frac = Math.max(0.5, Math.min(1.0, renderScale));
  const period = usePrimePeriod
    ? tsrJitterSampleCount(frac)
    : Math.round(8 * Math.max(1, 1 / (frac * frac)));
  const sampleIdx = (frameIndex % period) + 1;
  const jxPx = tsrHalton(sampleIdx, 2) - 0.5;
  const jyPx = tsrHalton(sampleIdx, 3) - 0.5;
  if (outPixels !== undefined) {
    outPixels[0] = jxPx;
    outPixels[1] = jyPx;
  }
  // WebGPU NDC: +X right, +Y up (inverse of pixel +Y down)
  outNdc[0] = (jxPx * 2) / Math.max(1, renderWidth);
  outNdc[1] = (-jyPx * 2) / Math.max(1, renderHeight);
}

/** Reusable zero-allocation scratch state for `applyTsrJitterToCamera`. */
export interface TsrCameraJitterScratch {
  readonly unjitteredViewProj: Float32Array;
  readonly jitteredViewProj: Float32Array;
  readonly jitteredProj: Float32Array;
  readonly jitterNdc: [number, number];
  readonly cameraOut: Record<string, unknown>;
}

export function createTsrCameraJitterScratch(): TsrCameraJitterScratch {
  return {
    unjitteredViewProj: new Float32Array(16),
    jitteredViewProj: new Float32Array(16),
    jitteredProj: new Float32Array(16),
    jitterNdc: [0, 0],
    cameraOut: {},
  };
}

const defaultTsrCameraJitterScratch = createTsrCameraJitterScratch();

function applyJitterToClipMat4(
  src: ArrayLike<number>,
  dst: Float32Array,
  jx: number,
  jy: number,
): void {
  dst.set(src, 0);
  for (let col = 0; col < 4; col++) {
    const base = col * 4;
    const wRow = dst[base + 3] ?? 0;
    dst[base] = (dst[base] ?? 0) + jx * wRow;
    dst[base + 1] = (dst[base + 1] ?? 0) + jy * wRow;
  }
}

/**
 * Applies subpixel Halton(2,3) jitter to a camera's projection & viewProj matrices
 * (preserving `unjitteredViewProj` and `jitterNdc` for TAA, TSR & Lumen HWRT reprojection).
 * Zero per-frame heap allocations: reuses `out` or the module scratch buffer and result record.
 */
export function applyTsrJitterToCamera(
  camera: KernelStandardCameraInput,
  frameIndex: number,
  renderWidth: number,
  renderHeight: number,
  renderScale: number,
  usePrimePeriod = true,
  out?: TsrCameraJitterScratch,
): KernelStandardCameraInput {
  const scratch = out ?? defaultTsrCameraJitterScratch;
  const ndc = scratch.jitterNdc;
  computeTsrJitter(
    frameIndex,
    renderWidth,
    renderHeight,
    renderScale,
    ndc,
    undefined,
    usePrimePeriod,
  );
  const jx = ndc[0];
  const jy = ndc[1];
  scratch.unjitteredViewProj.set(camera.viewProj, 0);
  applyJitterToClipMat4(camera.viewProj, scratch.jitteredViewProj, jx, jy);

  const hasProj = camera.proj !== undefined && camera.proj.length >= 16;
  if (hasProj && camera.proj !== undefined) {
    applyJitterToClipMat4(camera.proj, scratch.jitteredProj, jx, jy);
  }

  const target = scratch.cameraOut;
  for (const key in target) {
    if (Object.hasOwn(target, key) && !Object.hasOwn(camera, key)) {
      delete target[key];
    }
  }
  const srcRecord = camera as unknown as Record<string, unknown>;
  for (const key in srcRecord) {
    if (Object.hasOwn(srcRecord, key)) {
      target[key] = srcRecord[key];
    }
  }
  target.viewProj = scratch.jitteredViewProj;
  target.unjitteredViewProj = scratch.unjitteredViewProj;
  target.jitterNdc = ndc;
  if (hasProj) {
    target.proj = scratch.jitteredProj;
  } else if (camera.proj === undefined) {
    delete target.proj;
  }
  return target as unknown as KernelStandardCameraInput;
}

function mat4Identity(out: Float32Array): Float32Array {
  out.fill(0);
  out[0] = 1;
  out[5] = 1;
  out[10] = 1;
  out[15] = 1;
  return out;
}

function mat4Multiply(out: Float32Array, a: ArrayLike<number>, b: ArrayLike<number>): Float32Array {
  for (let col = 0; col < 4; col++) {
    const b0 = b[col * 4] ?? 0;
    const b1 = b[col * 4 + 1] ?? 0;
    const b2 = b[col * 4 + 2] ?? 0;
    const b3 = b[col * 4 + 3] ?? 0;
    for (let row = 0; row < 4; row++) {
      out[col * 4 + row] =
        (a[row] ?? 0) * b0 +
        (a[4 + row] ?? 0) * b1 +
        (a[8 + row] ?? 0) * b2 +
        (a[12 + row] ?? 0) * b3;
    }
  }
  return out;
}

function clipToClip(
  out: Float32Array,
  invBuf: Float32Array,
  tmpBuf: Float32Array,
  current: ArrayLike<number> | undefined,
  other: ArrayLike<number> | undefined,
  translation?: readonly [number, number, number],
): Float32Array {
  if (current === undefined || other === undefined || !kernelMat4Invert(current, invBuf)) {
    return mat4Identity(out);
  }
  if (translation !== undefined) {
    // T(t) * invBuf: add t * row3 of invBuf into rows 0, 1, 2
    const tx = translation[0];
    const ty = translation[1];
    const tz = translation[2];
    for (let col = 0; col < 4; col++) {
      const base = col * 4;
      const w = invBuf[base + 3] ?? 0;
      tmpBuf[base] = (invBuf[base] ?? 0) + tx * w;
      tmpBuf[base + 1] = (invBuf[base + 1] ?? 0) + ty * w;
      tmpBuf[base + 2] = (invBuf[base + 2] ?? 0) + tz * w;
      tmpBuf[base + 3] = w;
    }
    return mat4Multiply(out, other, tmpBuf);
  }
  return mat4Multiply(out, other, invBuf);
}

function computeFlickerTerms(deltaSeconds: number, width: number) {
  const refreshToCap = deltaSeconds > 0 ? deltaSeconds * TAA_FLICKER_FRAME_RATE_CAP : 1;
  const period = TAA_FLICKER_PERIOD / Math.max(refreshToCap, 1);
  return {
    invThreshold: 1 - (1 - TAA_FLICKER_MIN_BLEND) ** period,
    invMaxParallax: 1 / (refreshToCap * TAA_FLICKER_MAX_PARALLAX_VELOCITY * (width / 1920)),
  };
}

interface ResurrectionSlot {
  guideTex: TextureId | undefined;
  colorTex: TextureId | undefined;
  width: number;
  height: number;
  guideWidth: number;
  guideHeight: number;
  readonly viewProjection: Float32Array;
  storedAt: number | undefined;
  fromReset: boolean;
  inputWidth: number;
  inputHeight: number;
  exposure: number;
  preExposure: number;
}

function makeResurrectionSlot(): ResurrectionSlot {
  return {
    guideTex: undefined,
    colorTex: undefined,
    width: 0,
    height: 0,
    guideWidth: 0,
    guideHeight: 0,
    viewProjection: new Float32Array(16),
    storedAt: undefined,
    fromReset: false,
    inputWidth: 0,
    inputHeight: 0,
    exposure: 1,
    preExposure: 1,
  };
}

function resurrectionAge(frame: number, slot: ResurrectionSlot): number {
  return slot.storedAt === undefined ? Number.POSITIVE_INFINITY : frame - slot.storedAt;
}

function pickStoreSlot(frame: number, slots: readonly [ResurrectionSlot, ResurrectionSlot]): 0 | 1 {
  return resurrectionAge(frame, slots[0]) >= resurrectionAge(frame, slots[1]) ? 0 : 1;
}

function pickSourceSlot(
  frame: number,
  slots: readonly [ResurrectionSlot, ResurrectionSlot],
  inW: number,
  inH: number,
  reset: boolean,
): 0 | 1 | undefined {
  if (reset) return undefined;
  let source: 0 | 1 | undefined;
  for (const idx of [0, 1] as const) {
    const slot = slots[idx];
    if (
      slot.storedAt === undefined ||
      resurrectionAge(frame, slot) < TSR_RESURRECTION_MIN_AGE ||
      slot.inputWidth !== inW ||
      slot.inputHeight !== inH
    ) {
      continue;
    }
    if (source === undefined) {
      source = idx;
      continue;
    }
    const prev = slots[source];
    if (prev.fromReset && !slot.fromReset) {
      source = idx;
    } else if (
      prev.fromReset === slot.fromReset &&
      resurrectionAge(frame, slot) > resurrectionAge(frame, prev)
    ) {
      source = idx;
    }
  }
  return source;
}

function isStoreDue(
  frame: number,
  slots: readonly [ResurrectionSlot, ResurrectionSlot],
  reset: boolean,
  interval: number,
): boolean {
  if (reset) return true;
  const newest = Math.min(resurrectionAge(frame, slots[0]), resurrectionAge(frame, slots[1]));
  return newest >= interval;
}

interface PendingResurrectionStore {
  readonly slot: 0 | 1;
  readonly viewProjection: Float32Array;
  readonly inputWidth: number;
  readonly inputHeight: number;
  readonly exposure: number;
  readonly preExposure: number;
  readonly reset: boolean;
}

export interface TsrResurrectionInspection {
  readonly enabled: boolean;
  /** Snapshots that currently hold a frame. */
  readonly snapshots: number;
  /** Bytes held by the snapshot textures. */
  readonly bytes: number;
  readonly captures: number;
}

export interface TsrKernelFeatureOptions {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  readonly hdrFormat?: GPUTextureFormat | undefined;
  readonly historyPool?: TemporalHistoryPool | undefined;
  /** Internal render scale in `[0.5, 1.0]` (default `1.0`). */
  readonly renderScale?: number | undefined;
  /** Maximum accumulated sample count (default `16`). */
  readonly historySamples?: number | undefined;
  /** YCoCg neighborhood clamp gamma (default `1.35`). */
  readonly varianceGamma?: number | undefined;
  /** Exposure hint when camera exposure is unspecified (default `1.0`). */
  readonly exposureHint?: number | undefined;
  /** Whether persistent resurrection snapshots are enabled (default `true`). */
  readonly resurrection?: boolean | undefined;
  /** Committed frames between persistent resurrection snapshots (UE5 prime default `31`). */
  readonly resurrectionInterval?: number | undefined;
  /** Optional provider returning the GPU Auto-Exposure candidate buffer (`vec4<f32>`). */
  readonly eyeAdaptationSource?: (() => BufferId | undefined) | undefined;
  /** Optional provider returning the authoritative `View` 1408B UBO from `scene-velocity-feature`. */
  readonly sceneVelocityProvider?: (() => TaaSceneVelocitySource | undefined) | undefined;
  /** When true, emit fused half-res HDR output from `tsr_reconstruct` into `targets.extras['post-scene-color-half']`. */
  readonly emitHalfOutput?: boolean | undefined;
  /** When false (e.g. WebGL2), runs the 15-pass raster fragment TSR fallback instead of compute + storage textures. */
  readonly supportsCompute?: boolean | undefined;
  /** Raster fallback capability gate: device supports rendering to `rgba16float` targets. */
  readonly rgba16floatRenderable?: boolean | undefined;
  /** Raster fallback capability gate: device max MRT color attachments (TSR requires `>= 4`). */
  readonly maxColorAttachments?: number | undefined;
  /** Raster fallback capability gate: device max color attachment bytes per sample (TSR requires `>= 32`). */
  readonly maxColorAttachmentBytesPerSample?: number | undefined;
  /** Enables local 2x2 velocity Jacobian & subpixel dilation boundary offset (default `true`). */
  readonly reprojectionField?: boolean | undefined;
  /** Enables compute thin-geometry ridge relaxation (default `false`; disabled on raster/reduced Web platforms). */
  readonly thinGeometryDetection?: boolean | undefined;
  /** Enables pixel-animation clamping & 3x3 filtered translucent rejection share (default `true`). */
  readonly pixelAnimationClamping?: boolean | undefined;
  /** Output-domain history resolution multiplier (`1` = 100% default, `2` = 200% / 4x pixels with `tsr-resolve`). */
  readonly historyScale?: 1 | 2 | undefined;
  /** Optional host callback invoked when history scale or diagnostic pass topology changes. */
  readonly onGraphInvalidate?: (() => void) | undefined;
  readonly enabled?: boolean | undefined;
}

export interface TsrKernelFeatureHandle {
  /** Post-opaque feature capturing `tsr-opaque-guide` before SSR, reflections, fog, water, and translucency. */
  readonly opaqueFeature: KernelRenderFeature<KernelStandardPipelineFrame>;
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  setRenderScale(scale: number): void;
  getRenderScale(): number;
  setExposureHint(exposure: number): void;
  setEyeAdaptationSource(source: (() => BufferId | undefined) | undefined): void;
  setSceneVelocityProvider(provider: (() => TaaSceneVelocitySource | undefined) | undefined): void;
  setEmitHalfOutput(emit: boolean): boolean;
  setActiveViewKey(viewKey: string): void;
  setReprojectionField(enabled: boolean): void;
  getReprojectionField(): boolean;
  setThinGeometryDetection(enabled: boolean): void;
  getThinGeometryDetection(): boolean;
  setPixelAnimationClamping(enabled: boolean): void;
  getPixelAnimationClamping(): boolean;
  setHistoryScale(scale: 1 | 2): boolean;
  getHistoryScale(): 1 | 2;
  inspectHistoryBudget(
    outputWidth?: number,
    outputHeight?: number,
    renderScaleOverride?: number,
  ): TsrHistoryBudgetInspection;
  armDiagnosticCapture(config: TsrDiagnosticCaptureConfig): boolean;
  clearDiagnosticCapture(): boolean;
  recycleDiagnosticCapture(): number;
  getDiagnosticCaptureStatus(): TsrDiagnosticCaptureStatus;
  inspectResurrection(): TsrResurrectionInspection;
  getLastResetReason(): TemporalViewResetReason | undefined;
  /** Counts currently allocated persistent TSR history & resurrection textures across views. */
  getResidentHistoryTextureCount(): number;
  /** Releases all persistent TSR history, resurrection, and diagnostic textures while keeping shaders ready for re-enable. */
  releaseHistory(viewKey?: string): number;
  resetHistory(): void;
  dispose(): void;
}

function registerTsrShaders(
  assets: KernelOwnedAssetApi,
  name: string,
  useCompute: boolean,
  hdrFormat: GPUTextureFormat,
): Result<
  {
    readonly opaque: ShaderProgramId;
    readonly dilate: ShaderProgramId;
    readonly analyze: ShaderProgramId;
    readonly resurrectGuide: ShaderProgramId;
    readonly moireClamp: ShaderProgramId;
    readonly moireMeasure: ShaderProgramId;
    readonly moireUpdate: ShaderProgramId;
    readonly moireHistory: ShaderProgramId;
    readonly clamp: ShaderProgramId;
    readonly measure: ShaderProgramId;
    readonly resurrectClamp: ShaderProgramId;
    readonly resurrectMeasure: ShaderProgramId;
    readonly reject: ShaderProgramId;
    readonly spatial: ShaderProgramId;
    readonly reconstruct: ShaderProgramId;
    readonly reconstructHalf: ShaderProgramId;
    readonly reconstructFull: ShaderProgramId;
    readonly reconstructFullHalf: ShaderProgramId;
    readonly all: readonly ShaderProgramId[];
  },
  KernelError
> {
  const computeSpecs = [
    ['opaque', TSR_OPAQUE_WGSL, 'tsr_measure_opaque'],
    ['dilate', TSR_DILATE_VELOCITY_WGSL, 'tsr_dilate'],
    ['analyze', TSR_ANALYZE_WGSL, 'tsr_analyze'],
    ['resurrectGuide', TSR_RESURRECT_GUIDE_WGSL, 'tsr_resurrect_guide'],
    ['moireClamp', TSR_MOIRE_CLAMP_WGSL, 'tsr_moire_clamp'],
    ['moireMeasure', TSR_MOIRE_MEASURE_WGSL, 'tsr_moire_measure'],
    ['moireUpdate', TSR_MOIRE_UPDATE_WGSL, 'tsr_moire_update'],
    ['moireHistory', TSR_MOIRE_HISTORY_WGSL, 'tsr_moire_history'],
    ['clamp', TSR_CLAMP_WGSL, 'tsr_clamp'],
    ['measure', TSR_MEASURE_WGSL, 'tsr_measure'],
    ['resurrectClamp', TSR_RESURRECT_CLAMP_WGSL, 'tsr_clamp'],
    ['resurrectMeasure', TSR_RESURRECT_MEASURE_WGSL, 'tsr_resurrect_measure'],
    ['reject', TSR_REJECT_WGSL, 'tsr_reject'],
    ['spatial', TSR_SPATIAL_WGSL, 'tsr_spatial'],
    ['reconstruct', TSR_RECONSTRUCT_LEAN_WGSL, 'tsr_reconstruct'],
    ['reconstructHalf', TSR_RECONSTRUCT_LEAN_HALF_WGSL, 'tsr_reconstruct'],
    ['reconstructFull', TSR_RECONSTRUCT_WGSL, 'tsr_reconstruct'],
    ['reconstructFullHalf', TSR_RECONSTRUCT_HALF_WGSL, 'tsr_reconstruct'],
  ] as const;

  const rasterSpecs: readonly (readonly [string, string, string, readonly GPUTextureFormat[]])[] = [
    ['opaque', TSR_OPAQUE_FRAGMENT_WGSL, 'tsr_measure_opaque_fragment', ['rgba8unorm']],
    [
      'dilate',
      TSR_DILATE_FRAGMENT_VELOCITY_WGSL,
      'tsr_dilate_fragment',
      ['rgba16float', 'rgba8unorm'],
    ],
    [
      'analyze',
      TSR_ANALYZE_FRAGMENT_WGSL,
      'tsr_analyze_fragment',
      ['rgba16float', 'rgba16float', 'rgba16float', 'rgba8unorm'],
    ],
    [
      'resurrectGuide',
      TSR_RESURRECT_GUIDE_FRAGMENT_WGSL,
      'tsr_resurrect_guide_fragment',
      ['rgba16float'],
    ],
    ['moireClamp', TSR_MOIRE_CLAMP_FRAGMENT_WGSL, 'tsr_moire_clamp_fragment', ['rgba16float']],
    [
      'moireMeasure',
      TSR_MOIRE_MEASURE_FRAGMENT_WGSL,
      'tsr_moire_measure_fragment',
      ['rgba16float'],
    ],
    ['moireUpdate', TSR_MOIRE_UPDATE_FRAGMENT_WGSL, 'tsr_moire_update_fragment', ['rgba16float']],
    [
      'moireHistory',
      TSR_MOIRE_HISTORY_FRAGMENT_WGSL,
      'tsr_moire_history_fragment',
      ['rgba16float', 'rgba16float'],
    ],
    ['clamp', TSR_CLAMP_FRAGMENT_WGSL, 'tsr_clamp_fragment', ['rgba16float', 'rgba16float']],
    ['measure', TSR_MEASURE_FRAGMENT_WGSL, 'tsr_measure_fragment', ['rgba16float', 'rgba16float']],
    [
      'resurrectClamp',
      TSR_RESURRECT_CLAMP_FRAGMENT_WGSL,
      'tsr_clamp_fragment',
      ['rgba16float', 'rgba16float'],
    ],
    [
      'resurrectMeasure',
      TSR_RESURRECT_MEASURE_FRAGMENT_WGSL,
      'tsr_resurrect_measure_fragment',
      ['rgba16float', 'rgba16float'],
    ],
    ['reject', TSR_REJECT_FRAGMENT_WGSL, 'tsr_reject_fragment', ['rgba16float', 'rgba8unorm']],
    ['spatial', TSR_SPATIAL_FRAGMENT_WGSL, 'tsr_spatial_fragment', ['rgba8unorm']],
    [
      'reconstruct',
      TSR_RECONSTRUCT_FRAGMENT_WGSL,
      'tsr_reconstruct_fragment',
      [hdrFormat, 'rgba16float', 'rgba8unorm'],
    ],
  ];

  const created: ShaderProgramId[] = [];
  const map: Record<string, ShaderProgramId> = {};
  if (useCompute) {
    for (const [key, code, entry] of computeSpecs) {
      const res = assets.registerShaderProgram({
        code,
        computeEntryPoint: entry,
        layoutFamilyId: 0,
        bindGroupLayouts: [deriveGroup0LayoutFromWgsl(code)],
        label: `${name}.${key}`,
      });
      if (!res.ok) {
        for (const id of created) assets.destroyShaderProgram(id);
        return res;
      }
      created.push(res.value);
      map[key] = res.value;
    }
  } else {
    for (const [key, code, entry, colorFormats] of rasterSpecs) {
      const res = assets.registerShaderProgram({
        code,
        vertexEntryPoint: 'tsr_fullscreen',
        fragmentEntryPoint: entry,
        layoutFamilyId: 0,
        bindGroupLayouts: [deriveGroup0LayoutFromWgsl(code)],
        colorFormats,
        label: `${name}.${key}.raster`,
      });
      if (!res.ok) {
        for (const id of created) assets.destroyShaderProgram(id);
        return res;
      }
      created.push(res.value);
      map[key] = res.value;
    }
    const rasterReconstruct = map.reconstruct ?? (0 as ShaderProgramId);
    map.reconstructHalf = rasterReconstruct;
    map.reconstructFull = rasterReconstruct;
    map.reconstructFullHalf = rasterReconstruct;
  }
  const req = (k: string): ShaderProgramId => map[k] ?? (0 as ShaderProgramId);
  return ok({
    opaque: req('opaque'),
    dilate: req('dilate'),
    analyze: req('analyze'),
    resurrectGuide: req('resurrectGuide'),
    moireClamp: req('moireClamp'),
    moireMeasure: req('moireMeasure'),
    moireUpdate: req('moireUpdate'),
    moireHistory: req('moireHistory'),
    clamp: req('clamp'),
    measure: req('measure'),
    resurrectClamp: req('resurrectClamp'),
    resurrectMeasure: req('resurrectMeasure'),
    reject: req('reject'),
    spatial: req('spatial'),
    reconstruct: req('reconstruct'),
    reconstructHalf: req('reconstructHalf'),
    reconstructFull: req('reconstructFull'),
    reconstructFullHalf: req('reconstructFullHalf'),
    all: created,
  });
}

function findPublishedAutoExposureCandidate(
  targets: KernelPipelineTargets,
): KernelGraphBufferHandle | undefined {
  const direct = targets.extraBuffers?.[AUTO_EXPOSURE_CANDIDATE_SLOT];
  if (direct !== undefined) return direct;
  const legacy = (targets.extras as Readonly<Record<string, unknown>> | undefined)?.[
    AUTO_EXPOSURE_CANDIDATE_SLOT
  ];
  if (
    legacy !== undefined &&
    legacy !== null &&
    typeof legacy === 'object' &&
    (legacy as { readonly kind?: string }).kind === 'graph-buffer'
  ) {
    return legacy as KernelGraphBufferHandle;
  }
  return undefined;
}

function resolveTsrSecondaryReactivity(
  targets: KernelPipelineTargets,
): KernelGraphTextureHandle | undefined {
  return (
    targets.extras?.['secondary-reactivity'] ??
    targets.extras?.ssrSecondaryReactivity ??
    targets.extras?.[SCENE_SECONDARY_REACTIVITY_EXTRA_KEY]
  );
}

function packTsrProjectionZ(
  paramsF32: Float32Array,
  proj: Float32Array | undefined,
  near: number,
  far: number,
  isOrtho: boolean,
): void {
  if (proj !== undefined && proj.length >= 16) {
    paramsF32[56] = proj[10] ?? 0;
    paramsF32[57] = proj[14] ?? 0;
    paramsF32[58] = proj[11] ?? 0;
    paramsF32[59] = proj[15] ?? 1;
    return;
  }
  if (!isOrtho && (!Number.isFinite(far) || far <= 0)) {
    // Infinite Reverse-Z perspective: clip.z = near, clip.w = -viewZ.
    paramsF32[56] = 0;
    paramsF32[57] = near;
    paramsF32[58] = -1;
    paramsF32[59] = 0;
    return;
  }
  const safeFar = Number.isFinite(far) ? far : near + 1000;
  const denom = Math.max(safeFar - near, 1e-5);
  if (isOrtho) {
    paramsF32[56] = 1 / denom;
    paramsF32[57] = safeFar / denom;
    paramsF32[58] = 0;
    paramsF32[59] = 1;
  } else {
    paramsF32[56] = near / denom;
    paramsF32[57] = (safeFar * near) / denom;
    paramsF32[58] = -1;
    paramsF32[59] = 0;
  }
}

function installTsrExposureCopyPasses(
  builder: Parameters<KernelRenderFeature<KernelStandardPipelineFrame>['install']>[0],
  handles: {
    readonly aeCandidate: KernelGraphBufferHandle;
    readonly tsrParams: KernelGraphBufferHandle;
    readonly exposureHistory: KernelGraphBufferHandle;
  },
  getState: (frame: KernelStandardPipelineFrame) => {
    readonly useEyeAdapt: boolean;
    readonly hadGpuExposure: boolean;
    readonly reset: boolean;
    readonly resSource: 0 | 1 | undefined;
    readonly resStoreDue: boolean;
    readonly resStoreSlot: 0 | 1;
  },
): Result<void, KernelError> {
  // Byte offsets inside TsrParams (320B): flicker.z = 88, flicker.w = 92, resurrection.y = 308.
  // exposureHistoryBuf (16B): [0: prevExp, 4: resSlot0Exp, 8: resSlot1Exp, 12: pad].
  const passes = [
    builder.addCopyBufferPass('tsr-exposure-sync-current', {
      source: handles.aeCandidate,
      sourceOffset: 0,
      destination: handles.tsrParams,
      destinationOffset: 22 * 4,
      byteLength: 4,
      when: (frame) => getState(frame).useEyeAdapt,
    }),
    builder.addCopyBufferPass('tsr-exposure-sync-previous', {
      source: handles.exposureHistory,
      sourceOffset: 0,
      destination: handles.tsrParams,
      destinationOffset: 23 * 4,
      byteLength: 4,
      when: (frame) => {
        const st = getState(frame);
        return !st.reset && (st.useEyeAdapt || st.hadGpuExposure);
      },
    }),
    builder.addCopyBufferPass('tsr-exposure-sync-previous-reset', {
      source: handles.aeCandidate,
      sourceOffset: 0,
      destination: handles.tsrParams,
      destinationOffset: 23 * 4,
      byteLength: 4,
      when: (frame) => {
        const st = getState(frame);
        return st.reset && st.useEyeAdapt;
      },
    }),
    builder.addCopyBufferPass('tsr-exposure-sync-resurrection-0', {
      source: handles.exposureHistory,
      sourceOffset: 4,
      destination: handles.tsrParams,
      destinationOffset: 77 * 4,
      byteLength: 4,
      when: (frame) => {
        const st = getState(frame);
        return st.resSource === 0 && (st.useEyeAdapt || st.hadGpuExposure);
      },
    }),
    builder.addCopyBufferPass('tsr-exposure-sync-resurrection-1', {
      source: handles.exposureHistory,
      sourceOffset: 8,
      destination: handles.tsrParams,
      destinationOffset: 77 * 4,
      byteLength: 4,
      when: (frame) => {
        const st = getState(frame);
        return st.resSource === 1 && (st.useEyeAdapt || st.hadGpuExposure);
      },
    }),
    builder.addCopyBufferPass('tsr-exposure-history-shift', {
      source: handles.tsrParams,
      sourceOffset: 22 * 4,
      destination: handles.exposureHistory,
      destinationOffset: 0,
      byteLength: 4,
      when: (frame) => {
        const st = getState(frame);
        return st.useEyeAdapt || st.hadGpuExposure;
      },
    }),
    builder.addCopyBufferPass('tsr-exposure-resurrection-store-0', {
      source: handles.tsrParams,
      sourceOffset: 22 * 4,
      destination: handles.exposureHistory,
      destinationOffset: 4,
      byteLength: 4,
      when: (frame) => {
        const st = getState(frame);
        return st.resStoreDue && st.resStoreSlot === 0 && (st.useEyeAdapt || st.hadGpuExposure);
      },
    }),
    builder.addCopyBufferPass('tsr-exposure-resurrection-store-1', {
      source: handles.tsrParams,
      sourceOffset: 22 * 4,
      destination: handles.exposureHistory,
      destinationOffset: 8,
      byteLength: 4,
      when: (frame) => {
        const st = getState(frame);
        return st.resStoreDue && st.resStoreSlot === 1 && (st.useEyeAdapt || st.hadGpuExposure);
      },
    }),
  ];
  for (const r of passes) {
    if (!r.ok) return r;
  }
  return ok(undefined);
}

function checkTsrRasterSupport(
  options: TsrKernelFeatureOptions,
  hdrFormat: GPUTextureFormat,
): Result<void, KernelError> {
  const rasterSupported = supportsTsrRaster({
    rgba16floatRenderable: options.rgba16floatRenderable ?? hdrFormat === 'rgba16float',
    maxColorAttachments: options.maxColorAttachments ?? 4,
    maxColorAttachmentBytesPerSample:
      options.maxColorAttachmentBytesPerSample ?? TSR_RASTER_ATTACHMENT_BYTES_PER_SAMPLE,
  });
  if (rasterSupported) return ok(undefined);
  return kernelErr(
    'kernel-capability-unsupported',
    'createTsrKernelFeature',
    'rgba16floatRenderable && maxColorAttachments >= 4 && maxColorAttachmentBytesPerSample >= 32',
    'TSR raster fallback requires rgba16float renderability and 4 MRT color attachments (>= 32 B/sample); fall back to TAA or FXAA',
  );
}

interface TsrFrameParamsPackContext {
  readonly paramsBytes: Uint8Array;
  readonly paramsF32: Float32Array;
  readonly paramsU32: Uint32Array;
  readonly f32BitsF: Float32Array;
  readonly f32BitsU: Uint32Array;
  readonly matScratchA: Float32Array;
  readonly matScratchB: Float32Array;
  readonly matScratchC: Float32Array;
  readonly currUnjitteredVp: Float32Array;
}

interface TsrFrameParamsViewState {
  readonly prevInputW: number;
  readonly prevInputH: number;
  readonly prevJitterUv: readonly [number, number];
  readonly tsrFrameIndex: number;
  readonly prevGuideExposure: number;
  readonly prevPreExposure: number;
  readonly prevUnjitteredVp: Float32Array;
  readonly prevCamPos: readonly [number, number, number];
  readonly resurrectionSlots: readonly [
    {
      readonly viewProjection: Float32Array;
      readonly exposure: number;
      readonly preExposure: number;
    },
    {
      readonly viewProjection: Float32Array;
      readonly exposure: number;
      readonly preExposure: number;
    },
  ];
}

function positivePreExposure(v: number | undefined): number {
  return v !== undefined && Number.isFinite(v) && v > 0 ? v : 1.0;
}

function packTsrPreExposureCore(
  paramsF32: Float32Array,
  frame: KernelStandardPipelineFrame,
  vs: TsrFrameParamsViewState,
  historyValid: boolean,
): void {
  const currPreExp = positivePreExposure(frame.preExposure);
  const prevPreExp = historyValid && vs.prevPreExposure > 0 ? vs.prevPreExposure : currPreExp;
  paramsF32[80] = 1.0 / currPreExp;
  paramsF32[81] = currPreExp / prevPreExp;
  paramsF32[82] = 1.0;
  paramsF32[83] = 0.0;
}

function resolveTsrResurrectionPreExpCorr(
  framePreExposure: number | undefined,
  slotPreExposure: number,
): number {
  return slotPreExposure > 0 ? positivePreExposure(framePreExposure) / slotPreExposure : 1.0;
}

function packTsrFrameParamsCore(
  ctx: TsrFrameParamsPackContext,
  frame: KernelStandardPipelineFrame,
  vs: TsrFrameParamsViewState,
  frameInW: number,
  frameInH: number,
  frameOutW: number,
  frameOutH: number,
  historyValid: boolean,
  hasSecondary: boolean,
  hasCoverage: boolean,
  fallbackExp: number,
  flagsMask: number,
  hasTransparent = false,
): void {
  const { paramsBytes, paramsF32, paramsU32 } = ctx;
  const cam = frame.camera;
  const jxUv = cam.jitterNdc !== undefined ? cam.jitterNdc[0] * 0.5 : 0;
  const jyUv = cam.jitterNdc !== undefined ? -cam.jitterNdc[1] * 0.5 : 0;
  const analysisValid = historyValid && vs.prevInputW === frameInW && vs.prevInputH === frameInH;
  const deltaSeconds = Math.max(0.001, Math.min(0.25, frame.deltaSeconds ?? 1 / 60));

  paramsBytes.fill(0);
  paramsF32[0] = jxUv;
  paramsF32[1] = jyUv;
  paramsF32[2] = historyValid ? vs.prevJitterUv[0] : 0;
  paramsF32[3] = historyValid ? vs.prevJitterUv[1] : 0;
  paramsF32[4] = frameInW;
  paramsF32[5] = frameInH;
  paramsF32[6] = vs.prevInputW > 0 ? vs.prevInputW : frameInW;
  paramsF32[7] = vs.prevInputH > 0 ? vs.prevInputH : frameInH;
  paramsU32[8] = historyValid ? 1 : 0;
  paramsU32[9] = analysisValid ? 1 : 0;
  paramsU32[10] = vs.tsrFrameIndex >>> 0;
  paramsU32[11] = hasSecondary ? 1 : 0;
  paramsU32[12] = hasCoverage ? 1 : 0;
  paramsF32[13] = deltaSeconds;
  paramsF32[14] = frameOutW;
  paramsF32[15] = frameOutH;

  const flicker = computeFlickerTerms(deltaSeconds, frameInW);
  paramsF32[20] = flicker.invThreshold;
  paramsF32[21] = flicker.invMaxParallax;
  paramsF32[22] = fallbackExp;
  paramsF32[23] = historyValid ? vs.prevGuideExposure : fallbackExp;
  paramsU32[78] = flagsMask >>> 0;
  paramsU32[79] = hasTransparent ? 1 : 0;
  packTsrPreExposureCore(paramsF32, frame, vs, historyValid);
}

function packTsrFrameParamsMatrices(
  ctx: TsrFrameParamsPackContext,
  frame: KernelStandardPipelineFrame,
  vs: TsrFrameParamsViewState,
  frameInW: number,
  historyValid: boolean,
  frameResSource: 0 | 1 | undefined,
): void {
  const {
    paramsF32,
    paramsU32,
    f32BitsF,
    f32BitsU,
    matScratchA,
    matScratchB,
    matScratchC,
    currUnjitteredVp,
  } = ctx;
  const cam = frame.camera;
  const proj = cam.proj;
  const proj0 = proj?.[0] ?? 0;
  const isOrtho =
    cam.projection === 'orthographic' || (proj !== undefined && (proj[15] ?? 0) > 0.5);
  const halfExtent = proj !== undefined && Math.abs(proj0) > 1e-6 ? 1 / proj0 : 1;
  const near = cam.near ?? 0.1;
  const far = cam.far ?? 100;
  paramsF32[16] = isOrtho ? 0 : halfExtent / frameInW;
  paramsF32[17] = isOrtho ? halfExtent / frameInW : 0;
  paramsF32[18] = isOrtho ? (Number.isFinite(far) ? far : near + 1000) : 0;
  paramsF32[19] = 0;

  const prevVpRef = historyValid ? vs.prevUnjitteredVp : currUnjitteredVp;
  paramsF32.set(clipToClip(matScratchA, matScratchB, matScratchC, currUnjitteredVp, prevVpRef), 24);
  const dx = historyValid ? vs.prevCamPos[0] - cam.position[0] : 0;
  const dy = historyValid ? vs.prevCamPos[1] - cam.position[1] : 0;
  const dz = historyValid ? vs.prevCamPos[2] - cam.position[2] : 0;
  paramsF32.set(
    clipToClip(matScratchA, matScratchB, matScratchC, currUnjitteredVp, prevVpRef, [dx, dy, dz]),
    40,
  );

  packTsrProjectionZ(paramsF32, proj, near, far, isOrtho);

  if (frameResSource !== undefined) {
    const slot = vs.resurrectionSlots[frameResSource];
    paramsF32.set(
      clipToClip(matScratchA, matScratchB, matScratchC, currUnjitteredVp, slot.viewProjection),
      60,
    );
    paramsU32[76] = 1;
    f32BitsF[0] = slot.exposure;
    paramsU32[77] = f32BitsU[0] ?? 0;
    paramsF32[82] = resolveTsrResurrectionPreExpCorr(frame.preExposure, slot.preExposure);
  } else {
    paramsF32.set(mat4Identity(matScratchA), 60);
    paramsU32[76] = 0;
    paramsU32[77] = 0;
    paramsF32[82] = 1.0;
  }
}

function createLazyTsrResolveRegistrar(
  assets: KernelOwnedAssetApi,
  name: string,
  useCompute: boolean,
  hdrFormat: GPUTextureFormat,
): {
  ensure(): Result<ShaderProgramId, KernelError>;
  dispose(): void;
} {
  let resolveShader: ShaderProgramId | undefined;
  return {
    ensure(): Result<ShaderProgramId, KernelError> {
      if (resolveShader !== undefined) return ok(resolveShader);
      const res = useCompute
        ? assets.registerShaderProgram({
            code: TSR_RESOLVE_WGSL,
            computeEntryPoint: 'tsr_resolve',
            layoutFamilyId: 0,
            bindGroupLayouts: [deriveGroup0LayoutFromWgsl(TSR_RESOLVE_WGSL)],
            label: `${name}.resolve`,
          })
        : assets.registerShaderProgram({
            code: TSR_RESOLVE_FRAGMENT_WGSL,
            vertexEntryPoint: 'tsr_fullscreen',
            fragmentEntryPoint: 'tsr_resolve_fragment',
            layoutFamilyId: 0,
            bindGroupLayouts: [deriveGroup0LayoutFromWgsl(TSR_RESOLVE_FRAGMENT_WGSL)],
            colorFormats: [hdrFormat],
            label: `${name}.resolve.raster`,
          });
      if (res.ok) resolveShader = res.value;
      return res;
    },
    dispose(): void {
      if (resolveShader !== undefined) {
        assets.destroyShaderProgram(resolveShader);
        resolveShader = undefined;
      }
    },
  };
}

function buildTsrFeatureFlagsMask(
  leanTemporal: boolean,
  reprojectionFieldEnabled: boolean,
  useCompute: boolean,
  thinGeometryEnabled: boolean,
  pixelAnimationClampEnabled: boolean,
): number {
  let mask = 0;
  if (leanTemporal) mask |= 1;
  if (reprojectionFieldEnabled) mask |= 2;
  if (useCompute && thinGeometryEnabled) mask |= 4;
  if (pixelAnimationClampEnabled) mask |= 8;
  return mask;
}

function resolveTsrStageExtent(
  spec: { readonly outputDomain?: boolean; readonly historyDomain?: boolean },
  inW: number,
  inH: number,
  outW: number,
  outH: number,
  histW: number,
  histH: number,
): readonly [number, number] {
  if (spec.historyDomain) return [histW, histH];
  if (spec.outputDomain) return [outW, outH];
  return [inW, inH];
}

function isTsrSlotHistoryValid(
  stripHistory: boolean,
  resetReason: TemporalViewResetReason | undefined,
  colorSlot: TemporalHistorySlot | undefined,
  hasPrevVp: boolean,
): boolean {
  if (stripHistory || resetReason !== undefined || !hasPrevVp) return false;
  return colorSlot?.historyValid === true;
}

function createLazyTsrTranslucentRegistrar(
  assets: KernelOwnedAssetApi,
  name: string,
  useCompute: boolean,
): {
  ensure(): Result<ShaderProgramId, KernelError>;
  dispose(): void;
} {
  let shader: ShaderProgramId | undefined;
  return {
    ensure(): Result<ShaderProgramId, KernelError> {
      if (shader !== undefined) return ok(shader);
      const res = useCompute
        ? assets.registerShaderProgram({
            code: WGSL_TSR_TRANSLUCENT_RESPONSE_COMPUTE,
            computeEntryPoint: 'tsr_translucent_response',
            layoutFamilyId: 0,
            bindGroupLayouts: [deriveGroup0LayoutFromWgsl(WGSL_TSR_TRANSLUCENT_RESPONSE_COMPUTE)],
            label: `${name}.translucentResponse`,
          })
        : assets.registerShaderProgram({
            code: WGSL_TSR_TRANSLUCENT_RESPONSE_FRAGMENT,
            vertexEntryPoint: 'tsr_fullscreen',
            fragmentEntryPoint: 'tsr_translucent_response_fragment',
            layoutFamilyId: 0,
            bindGroupLayouts: [deriveGroup0LayoutFromWgsl(WGSL_TSR_TRANSLUCENT_RESPONSE_FRAGMENT)],
            colorFormats: ['rgba16float', 'rgba8unorm', 'rgba8unorm'],
            label: `${name}.translucentResponse.raster`,
          });
      if (res.ok) shader = res.value;
      return res;
    },
    dispose(): void {
      if (shader !== undefined) {
        assets.destroyShaderProgram(shader);
        shader = undefined;
      }
    },
  };
}

function resolveTsrInitialRuntimeConfig(options: TsrKernelFeatureOptions, useCompute: boolean) {
  return {
    name: options.name ?? 'kernel.tsr',
    stage: (options.stage ?? 'before-post') as KernelRenderFeatureStage,
    hdrFormat: (options.hdrFormat ?? 'rgba16float') as GPUTextureFormat,
    renderScale: Math.max(0.5, Math.min(1.0, options.renderScale ?? 1.0)),
    exposureHint: Math.max(0.1, options.exposureHint ?? 1.0),
    resurrection: options.resurrection ?? true,
    resurrectionInterval: Math.max(
      2,
      Math.trunc(options.resurrectionInterval ?? TSR_RESURRECTION_INTERVAL),
    ),
    reprojectionField: options.reprojectionField !== false,
    thinGeometry: Boolean(options.thinGeometryDetection) && useCompute,
    pixelAnimationClamp: options.pixelAnimationClamping !== false,
    historyScale: ((options.historyScale ?? 1) === 2 ? 2 : 1) as 1 | 2,
  };
}

export function createTsrKernelFeature(
  assets: KernelOwnedAssetApi,
  options: TsrKernelFeatureOptions = {},
): Result<TsrKernelFeatureHandle, KernelError> {
  const useCompute = options.supportsCompute !== false;
  const initCfg = resolveTsrInitialRuntimeConfig(options, useCompute);
  const { name, stage, hdrFormat, resurrection, resurrectionInterval } = initCfg;
  if (!useCompute) {
    const rasterCheck = checkTsrRasterSupport(options, hdrFormat);
    if (!rasterCheck.ok) return rasterCheck;
  }
  const historyUsage = useCompute ? STORAGE_HISTORY_USAGE : RASTER_HISTORY_USAGE;
  const ownsPool = options.historyPool === undefined;
  const historyPool = options.historyPool ?? new TemporalHistoryPool(assets);

  const shadersRes = registerTsrShaders(assets, name, useCompute, hdrFormat);
  if (!shadersRes.ok) {
    if (ownsPool) historyPool.dispose();
    return shadersRes;
  }
  const shaders = shadersRes.value;
  const translucentRegistrar = createLazyTsrTranslucentRegistrar(assets, name, useCompute);
  const resolveRegistrar = createLazyTsrResolveRegistrar(assets, name, useCompute, hdrFormat);

  const samplerRes = assets.createSampler({
    magFilter: 'linear',
    minFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
    label: `${name}.linear`,
  });
  if (!samplerRes.ok) {
    for (const id of shaders.all) assets.destroyShaderProgram(id);
    if (ownsPool) historyPool.dispose();
    return samplerRes;
  }
  const linearSampler: SamplerId = samplerRes.value;
  const diagnosticController = new TsrDiagnosticCaptureController(assets, name, useCompute);

  let sceneVelocityProvider = options.sceneVelocityProvider;
  let eyeAdaptationSource = options.eyeAdaptationSource;
  let emitHalfOutput = Boolean(options.emitHalfOutput);
  let renderScale = initCfg.renderScale;
  let exposureHint = initCfg.exposureHint;
  let reprojectionFieldEnabled = initCfg.reprojectionField;
  let thinGeometryEnabled = initCfg.thinGeometry;
  let pixelAnimationClampEnabled = initCfg.pixelAnimationClamp;
  let historyScale: 1 | 2 = initCfg.historyScale;
  let lastOutW = 128;
  let lastOutH = 128;
  let lastPersistentBytes = 0;
  let lastLeanTemporal = useCompute;
  let lastHasTranslucentResponse = false;
  let resurrectionCaptures = 0;
  let activeViewKey = '';
  let lastResetReason: TemporalViewResetReason | undefined;

  let dummyEyeAdaptBuf: BufferId | undefined;
  const ensureDummyEyeAdaptBuf = (): BufferId => {
    if (dummyEyeAdaptBuf !== undefined) return dummyEyeAdaptBuf;
    const res = assets.createBuffer(
      {
        size: 16,
        usage: GPU_BUF_UNIFORM | GPU_BUF_COPY_DST | GPU_BUF_COPY_SRC,
        label: `${name}.dummy-eye-adapt`,
      },
      new Uint8Array(new Float32Array([1, 0, 0.18, 0]).buffer),
    );
    dummyEyeAdaptBuf = res.ok ? res.value : (0 as BufferId);
    return dummyEyeAdaptBuf;
  };
  const resolveEyeAdaptRaw = (): BufferId | undefined => {
    const buf = eyeAdaptationSource?.();
    return buf !== undefined && buf !== 0 ? buf : undefined;
  };
  const resolveEyeAdaptBuf = (): BufferId => resolveEyeAdaptRaw() ?? ensureDummyEyeAdaptBuf();

  interface TsrViewState {
    readonly viewKey: string;
    readonly colorKey: string;
    readonly stabKey: string;
    readonly dilatedKey: string;
    readonly guideKey: string;
    readonly moireKey: string;
    readonly responseKey: string;
    readonly labelSuffix: string;
    readonly resurrectionSlots: [ResurrectionSlot, ResurrectionSlot];
    readonly temporalHistory: TemporalViewHistorySnapshot;
    resurrectionFrame: number;
    pendingResurrection: PendingResurrectionStore | undefined;
    readonly prevUnjitteredVp: Float32Array;
    readonly prevCamPos: [number, number, number];
    readonly prevJitterUv: [number, number];
    hasPrevVp: boolean;
    prevInputW: number;
    prevInputH: number;
    prevGuideExposure: number;
    prevPreExposure: number;
    hadGpuExposure: boolean;
    tsrFrameIndex: number;
    opaqueParamsBuf: BufferId | undefined;
    tsrParamsBuf: BufferId | undefined;
    exposureHistoryBuf: BufferId | undefined;
  }

  const viewStates = new Map<string, TsrViewState>();

  const getViewState = (viewKey: string): TsrViewState => {
    let st = viewStates.get(viewKey);
    if (st !== undefined) return st;
    const suffix = viewKey.length > 0 && viewKey !== 'default' ? `${viewKey}-` : '';
    const keyPrefix = viewKey.length > 0 ? `${name}.${viewKey}` : name;
    st = {
      viewKey,
      colorKey: `${keyPrefix}.color-history`,
      stabKey: `${keyPrefix}.stab-history`,
      dilatedKey: `${keyPrefix}.dilated-history`,
      guideKey: `${keyPrefix}.guide-history`,
      moireKey: `${keyPrefix}.moire-history`,
      responseKey: `${keyPrefix}.response-history`,
      labelSuffix: suffix,
      resurrectionSlots: [makeResurrectionSlot(), makeResurrectionSlot()],
      temporalHistory: createTemporalViewHistorySnapshot(),
      resurrectionFrame: 0,
      pendingResurrection: undefined,
      prevUnjitteredVp: new Float32Array(16),
      prevCamPos: [0, 0, 0],
      prevJitterUv: [0, 0],
      hasPrevVp: false,
      prevInputW: 0,
      prevInputH: 0,
      prevGuideExposure: 1,
      prevPreExposure: 1,
      hadGpuExposure: false,
      tsrFrameIndex: 0,
      opaqueParamsBuf: undefined,
      tsrParamsBuf: undefined,
      exposureHistoryBuf: undefined,
    };
    viewStates.set(viewKey, st);
    return st;
  };

  const ensureViewGpuBuffers = (
    vs: TsrViewState,
  ): {
    readonly opaqueParamsBuf: BufferId;
    readonly tsrParamsBuf: BufferId;
    readonly exposureHistoryBuf: BufferId;
  } => {
    // Strictly UNIFORM | COPY_DST | COPY_SRC (no STORAGE flag) so addCopyBufferPass works on WebGPU & WebGL2.
    if (vs.opaqueParamsBuf === undefined) {
      const res = assets.createBuffer(
        {
          size: 16,
          usage: GPU_BUF_UNIFORM | GPU_BUF_COPY_DST | GPU_BUF_COPY_SRC,
          label: `${name}.${vs.labelSuffix}opaque-params`,
        },
        new Uint8Array(new Float32Array([1, 0, 0, 0]).buffer),
      );
      vs.opaqueParamsBuf = res.ok ? res.value : (0 as BufferId);
    }
    if (vs.tsrParamsBuf === undefined) {
      const res = assets.createBuffer(
        {
          size: TSR_PARAMS_BYTES,
          usage: GPU_BUF_UNIFORM | GPU_BUF_COPY_DST | GPU_BUF_COPY_SRC,
          label: `${name}.${vs.labelSuffix}params`,
        },
        new Uint8Array(TSR_PARAMS_BYTES),
      );
      vs.tsrParamsBuf = res.ok ? res.value : (0 as BufferId);
    }
    if (vs.exposureHistoryBuf === undefined) {
      const res = assets.createBuffer(
        {
          size: 16,
          usage: GPU_BUF_COPY_DST | GPU_BUF_COPY_SRC,
          label: `${name}.${vs.labelSuffix}exposure-history`,
        },
        new Uint8Array(new Float32Array([1, 1, 1, 1]).buffer),
      );
      vs.exposureHistoryBuf = res.ok ? res.value : (0 as BufferId);
    }
    return {
      opaqueParamsBuf: vs.opaqueParamsBuf,
      tsrParamsBuf: vs.tsrParamsBuf,
      exposureHistoryBuf: vs.exposureHistoryBuf,
    };
  };

  // Fallback zeroed r32uint velocity texture when scene-velocity-feature is not installed
  let fallbackVelTex: TextureId | undefined;
  let fallbackVelW = 0;
  let fallbackVelH = 0;
  // Shared 1x1 converged-validity texture for resurrected history metadata (1.0 in R)
  let resurrectionValidityTex: TextureId | undefined;

  const ensureResurrectionValidityTex = (): TextureId => {
    if (resurrectionValidityTex !== undefined) return resurrectionValidityTex;
    const res = assets.createTexture(
      {
        width: 1,
        height: 1,
        format: TEXTURE_FORMAT_RGBA8_UNORM,
        usage: 0x02 | 0x04, // COPY_DST | TEXTURE_BINDING
        label: `${name}.resurrection-validity`,
      },
      new Uint8Array([255, 0, 0, 255]),
    );
    resurrectionValidityTex = res.ok ? res.value : undefined;
    return resurrectionValidityTex ?? (0 as never);
  };

  const countViewHistoryTextures = (vs: TsrViewState): number => {
    let n = 0;
    for (const k of [
      vs.colorKey,
      vs.stabKey,
      vs.dilatedKey,
      vs.guideKey,
      vs.moireKey,
      vs.responseKey,
    ]) {
      if (historyPool.peek(k) !== undefined) n += 2;
    }
    for (const slot of vs.resurrectionSlots) {
      if (slot.guideTex !== undefined) n += 1;
      if (slot.colorTex !== undefined) n += 1;
    }
    return n;
  };

  const releaseViewHistoryTextures = (vs: TsrViewState): number => {
    const before = countViewHistoryTextures(vs);
    for (const k of [
      vs.colorKey,
      vs.stabKey,
      vs.dilatedKey,
      vs.guideKey,
      vs.moireKey,
      vs.responseKey,
    ]) {
      historyPool.release(k);
    }
    destroyResurrectionSlot(vs.resurrectionSlots[0]);
    destroyResurrectionSlot(vs.resurrectionSlots[1]);
    vs.pendingResurrection = undefined;
    vs.temporalHistory.hasSubmitted = false;
    vs.hasPrevVp = false;
    vs.hadGpuExposure = false;
    return before;
  };

  const destroyResurrectionSlot = (slot: ResurrectionSlot) => {
    if (slot.guideTex !== undefined) assets.destroyTexture(slot.guideTex);
    if (slot.colorTex !== undefined) assets.destroyTexture(slot.colorTex);
    slot.guideTex = undefined;
    slot.colorTex = undefined;
    slot.width = 0;
    slot.height = 0;
    slot.guideWidth = 0;
    slot.guideHeight = 0;
    slot.storedAt = undefined;
  };

  const ensureResurrectionSlot = (
    vs: TsrViewState,
    slotIndex: 0 | 1,
    width: number,
    height: number,
    guideWidth: number,
    guideHeight: number,
  ): void => {
    const slot = vs.resurrectionSlots[slotIndex];
    if (
      slot.guideTex !== undefined &&
      slot.colorTex !== undefined &&
      slot.width === width &&
      slot.height === height &&
      slot.guideWidth === guideWidth &&
      slot.guideHeight === guideHeight
    ) {
      return;
    }
    destroyResurrectionSlot(slot);
    const guideZeros = new Uint8Array(guideWidth * guideHeight * 8);
    const colorZeros = new Uint8Array(width * height * 8);
    const gRes = assets.createTexture(
      {
        width: guideWidth,
        height: guideHeight,
        format: TEXTURE_FORMAT_RGBA16_FLOAT,
        usage: RESURRECTION_SLOT_USAGE,
        label: `tsr-resurrection-${vs.labelSuffix}slot${slotIndex}-guide`,
      },
      guideZeros,
    );
    const cRes = assets.createTexture(
      {
        width,
        height,
        format: TEXTURE_FORMAT_RGBA16_FLOAT,
        usage: RESURRECTION_SLOT_USAGE,
        label: `tsr-resurrection-${vs.labelSuffix}slot${slotIndex}-color`,
      },
      colorZeros,
    );
    if (gRes.ok && cRes.ok) {
      slot.guideTex = gRes.value;
      slot.colorTex = cRes.value;
      slot.width = width;
      slot.height = height;
      slot.guideWidth = guideWidth;
      slot.guideHeight = guideHeight;
    } else {
      if (gRes.ok) assets.destroyTexture(gRes.value);
      if (cRes.ok) assets.destroyTexture(cRes.value);
    }
  };

  const ensureFallbackVelTex = (width: number, height: number): TextureId => {
    if (fallbackVelTex !== undefined && fallbackVelW === width && fallbackVelH === height) {
      return fallbackVelTex;
    }
    if (fallbackVelTex !== undefined) assets.destroyTexture(fallbackVelTex);
    const res = assets.createTexture(
      {
        width,
        height,
        format: TEXTURE_FORMAT_R32_UINT,
        usage: 0x02 | 0x04, // COPY_DST | TEXTURE_BINDING
        label: `${name}.fallback-velocity`,
      },
      new Uint8Array(width * height * 4),
    );
    fallbackVelTex = res.ok ? res.value : undefined;
    fallbackVelW = width;
    fallbackVelH = height;
    return fallbackVelTex ?? (0 as never);
  };

  // Scratch buffers for 320B TsrParams, 16B opaqueParams, exposure history seed, and fallback 1408B View UBO
  const paramsBuf = new ArrayBuffer(TSR_PARAMS_BYTES);
  const paramsF32 = new Float32Array(paramsBuf);
  const paramsU32 = new Uint32Array(paramsBuf);
  const paramsBytes = new Uint8Array(paramsBuf);
  const opaqueF32 = new Float32Array(4);
  const opaqueBytes = new Uint8Array(opaqueF32.buffer);
  const seedHistoryF32 = new Float32Array(4);
  const seedHistoryBytes = new Uint8Array(seedHistoryF32.buffer);
  const fallbackViewF32 = new Float32Array(SCENE_VELOCITY_VIEW_BYTES / 4);
  const fallbackViewBytes = new Uint8Array(fallbackViewF32.buffer);
  const matScratchA = new Float32Array(16);
  const matScratchB = new Float32Array(16);
  const matScratchC = new Float32Array(16);
  const frameCurrUnjitteredVpScratch = new Float32Array(16);
  const f32BitsF = new Float32Array(1);
  const f32BitsU = new Uint32Array(f32BitsF.buffer);

  // Installs `tsr-measure-opaque` plus `addCopyBufferPass` exposure sync (identical on WebGPU & WebGL2).
  const installOpaqueMeasurePasses = (
    builder: Parameters<KernelRenderFeature<KernelStandardPipelineFrame>['install']>[0],
    targets: KernelPipelineTargets,
    srcColor: KernelGraphTextureHandle,
    opaqueGuide: KernelGraphTextureHandle,
    labelPrefix: string,
  ): Result<void, KernelError> => {
    let opaqueInW = 1;
    let opaqueInH = 1;
    let opaqueBg: BindingSetId = 0 as BindingSetId;
    let opaquePreparedFor: KernelStandardPipelineFrame | undefined;
    let opaqueUseEyeAdapt = false;

    const publishedAeHandle = findPublishedAutoExposureCandidate(targets);
    let aeCandidateHandle: KernelGraphBufferHandle;
    if (publishedAeHandle !== undefined) {
      aeCandidateHandle = publishedAeHandle;
    } else {
      const aeRes = builder.importBuffer(
        `${labelPrefix}.auto-exposure-candidate`,
        () =>
          targets.extraBufferResolvers?.[AUTO_EXPOSURE_CANDIDATE_SLOT]?.() ?? resolveEyeAdaptBuf(),
      );
      if (!aeRes.ok) return aeRes;
      aeCandidateHandle = aeRes.value;
    }
    const opaqueParamsRes = builder.importBuffer(
      `${labelPrefix}.opaque-params`,
      () => ensureViewGpuBuffers(getViewState(activeViewKey)).opaqueParamsBuf,
    );
    if (!opaqueParamsRes.ok) return opaqueParamsRes;
    const opaqueParamsHandle = opaqueParamsRes.value;

    const prepareOpaqueParamsBuffer = (frame: KernelStandardPipelineFrame): void => {
      if (opaquePreparedFor === frame) return;
      opaquePreparedFor = frame;
      const outW = Math.max(1, frame.width | 0);
      const outH = Math.max(1, frame.height | 0);
      const effScale = Math.max(0.5, Math.min(1.0, frame.renderScale ?? renderScale));
      const inExt = resolveRenderScaledExtent(outW, outH, effScale);
      opaqueInW = inExt.width;
      opaqueInH = inExt.height;
      const vs = getViewState(activeViewKey);
      const bufs = ensureViewGpuBuffers(vs);
      const hasAeCandidate =
        publishedAeHandle !== undefined ||
        targets.extraBufferResolvers?.[AUTO_EXPOSURE_CANDIDATE_SLOT] !== undefined ||
        resolveEyeAdaptRaw() !== undefined;
      const { useEyeAdapt, fallbackExp } = resolveTsrExposure(
        frame.camera,
        exposureHint,
        hasAeCandidate,
      );
      opaqueUseEyeAdapt = useEyeAdapt;
      opaqueF32[0] = fallbackExp;
      opaqueF32[1] =
        frame.oneOverPreExposure !== undefined &&
        Number.isFinite(frame.oneOverPreExposure) &&
        frame.oneOverPreExposure > 0
          ? frame.oneOverPreExposure
          : 1.0;
      opaqueF32[2] = 0;
      opaqueF32[3] = 0;
      assets.writeBuffer(bufs.opaqueParamsBuf, 0, opaqueBytes);
    };

    const copyPassRes = builder.addCopyBufferPass('tsr-opaque-exposure-sync', {
      source: aeCandidateHandle,
      sourceOffset: 0,
      destination: opaqueParamsHandle,
      destinationOffset: 0,
      byteLength: 4,
      when(frame) {
        prepareOpaqueParamsBuffer(frame);
        return opaqueUseEyeAdapt;
      },
    });
    if (!copyPassRes.ok) return copyPassRes;

    const prepareOpaqueBindings = (
      frame: KernelStandardPipelineFrame,
      res: Parameters<NonNullable<Parameters<typeof builder.addRasterPass>[1]['prepare']>>[1],
    ): void => {
      prepareOpaqueParamsBuffer(frame);
      const bufs = ensureViewGpuBuffers(getViewState(activeViewKey));
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, srcColor);
      if (useCompute) {
        res.bindTexture(b, 1, opaqueGuide);
        b.bindBuffer(2, bufs.opaqueParamsBuf);
      } else {
        b.bindBuffer(1, bufs.opaqueParamsBuf);
      }
      opaqueBg = b.finish();
    };

    return useCompute
      ? builder.addComputePass('tsr-measure-opaque', {
          textureReads: [srcColor],
          textureWrites: [opaqueGuide],
          bufferReads: [opaqueParamsHandle],
          prepare: prepareOpaqueBindings,
          encode(pass) {
            pass.dispatch(
              shaders.opaque,
              opaqueBg,
              0,
              0,
              Math.ceil(opaqueInW / 8),
              Math.ceil(opaqueInH / 8),
              1,
            );
          },
        })
      : builder.addRasterPass('tsr-measure-opaque', {
          reads: [srcColor],
          bufferReads: [opaqueParamsHandle],
          colorAttachments: [
            { target: opaqueGuide, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
          ],
          prepare: prepareOpaqueBindings,
          encode(pass) {
            pass.setViewport(0, 0, opaqueInW, opaqueInH, 0, 1);
            pass.setScissor(0, 0, opaqueInW, opaqueInH);
            pass.drawFullscreen(shaders.opaque, opaqueBg);
          },
        });
  };

  // Post-opaque feature (`after-opaque`): captures `tsr-opaque-guide` after GI/SSS/Deferred Lighting
  // and strictly before SSR, reflections, atmosphere, fog, clouds, water, and translucency.
  const opaqueFeature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: `${name}.opaque`,
    stage: 'after-opaque',
    after: ['baked-field', 'kernel.subsurface-scatter', 'lumen-hwrt', 'kernel.atmosphere-sky'],
    before: [
      'kernel.ssr',
      'kernel.planar-reflection',
      'kernel.atmosphere-sky.aerial',
      'kernel.opaque-fog',
      'kernel.volumetric-cloud',
      'kernel.water-advanced',
      'kernel.volumetric-fog',
    ],
    enabled: options.enabled ?? true,
    install(builder, targets) {
      if (targets.sceneDepth === undefined) return ok(undefined);
      const srcColor = targets.currentColor ?? targets.sceneColor;
      const scale = targets.sceneScale;
      const opaqueGuideRes = builder.createTexture('tsr-opaque-guide', {
        format: 'rgba8unorm',
        ...(scale !== undefined && scale !== 1 ? { scale } : {}),
      });
      if (!opaqueGuideRes.ok) return opaqueGuideRes;
      const opaqueGuide = opaqueGuideRes.value;
      targets.setExtra?.(TSR_OPAQUE_GUIDE_EXTRA_SLOT, opaqueGuide);
      return installOpaqueMeasurePasses(builder, targets, srcColor, opaqueGuide, `${name}.opaque`);
    },
  };

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name,
    stage,
    after: ['kernel.gtao', 'kernel.ssgi'],
    before: ['kernel.auto-exposure.half', 'kernel.auto-exposure', 'kernel.camera-post-effects'],
    enabled: options.enabled ?? true,
    install(builder, targets) {
      if (targets.sceneDepth === undefined) return ok(undefined);
      const srcColor = targets.currentColor ?? targets.sceneColor;
      const depthSource =
        targets.resolvedDepth ??
        targets.extras?.resolvedDepth ??
        targets.extras?.gbufDepth ??
        targets.sceneDepth;
      const depthView = builder.view(depthSource, { aspect: 'depth-only' });
      const sceneVelHandle = targets.extras?.[SCENE_VELOCITY_EXTRA_KEY];
      const coverageHandle = targets.extras?.[SCENE_COVERAGE_EXTRA_KEY];
      const secondaryHandle = resolveTsrSecondaryReactivity(targets);
      const hasCoverage = coverageHandle !== undefined;
      const hasSecondary = secondaryHandle !== undefined;
      const leanTemporal = useCompute && !hasCoverage && !hasSecondary;
      const hasTransparent = targets.hasTransparent === true;
      const hasTranslucentResponse = hasTransparent || hasSecondary;
      diagnosticController.markGraphRebuilt();
      lastLeanTemporal = leanTemporal;
      lastHasTranslucentResponse = hasTranslucentResponse;
      const installedHistoryScale: 1 | 2 = historyScale;
      let resolveProgram: ShaderProgramId | undefined;
      if (installedHistoryScale === 2) {
        const rsRes = resolveRegistrar.ensure();
        if (!rsRes.ok) return rsRes;
        resolveProgram = rsRes.value;
      }
      let translucentResponseProgram: ShaderProgramId | undefined;
      if (hasTranslucentResponse) {
        const trRes = translucentRegistrar.ensure();
        if (!trRes.ok) return trRes;
        translucentResponseProgram = trRes.value;
      }

      let colorSlot: TemporalHistorySlot | undefined;
      let stabSlot: TemporalHistorySlot | undefined;
      let dilatedSlot: TemporalHistorySlot | undefined;
      let guideSlot: TemporalHistorySlot | undefined;
      let moireSlot: TemporalHistorySlot | undefined;
      let responseSlot: TemporalHistorySlot | undefined;

      // Per-frame cached values prepared once before `tsr-exposure-sync` / `tsr-dilate`
      let frameViewState: TsrViewState = getViewState(activeViewKey);
      let frameInW = 1;
      let frameInH = 1;
      let frameOutW = 1;
      let frameOutH = 1;
      let frameHistW = 1;
      let frameHistH = 1;
      let frameViewSlice: { readonly offset: number; readonly length: number } = {
        offset: 0,
        length: SCENE_VELOCITY_VIEW_BYTES,
      };
      let frameResSource: 0 | 1 | undefined;
      let frameResStoreDue = false;
      let frameResStoreSlot: 0 | 1 = 0;
      let frameReset = true;
      let frameCurrExposure = 1;
      let frameUseEyeAdapt = false;
      let frameEvalInput: TemporalViewEvaluationInput | undefined;
      let framePreparedFor: KernelStandardPipelineFrame | undefined;
      let frameParamsBufPreparedFor: KernelStandardPipelineFrame | undefined;
      let frameViewPreparedFor: KernelStandardPipelineFrame | undefined;

      const ensureSlots = (frame: KernelStandardPipelineFrame): void => {
        if (framePreparedFor === frame) return;
        const vs = getViewState(activeViewKey);
        frameViewState = vs;
        const outW = Math.max(1, frame.width | 0);
        const outH = Math.max(1, frame.height | 0);
        const effScale = Math.max(0.5, Math.min(1.0, frame.renderScale ?? renderScale));
        const inExt = resolveRenderScaledExtent(outW, outH, effScale);
        const inW = inExt.width;
        const inH = inExt.height;
        const histW = outW * installedHistoryScale;
        const histH = outH * installedHistoryScale;
        frameInW = inW;
        frameInH = inH;
        frameOutW = outW;
        frameOutH = outH;
        frameHistW = histW;
        frameHistH = histH;
        lastOutW = outW;
        lastOutH = outH;

        const viewId =
          activeViewKey.length > 0 ? activeViewKey : (frame.camera.viewHistoryKey ?? 'default');
        const evalInput = deriveTemporalViewEvaluationInput(frame, outW, outH, viewId);
        frameEvalInput = evalInput;
        const resetReason = evaluateTemporalViewResetReason(evalInput, vs.temporalHistory);
        lastResetReason = resetReason;
        if (resetReason !== undefined && resetReason !== 'first-frame') {
          historyPool.invalidate(vs.colorKey);
          historyPool.invalidate(vs.stabKey);
          historyPool.invalidate(vs.dilatedKey);
          historyPool.invalidate(vs.guideKey);
          historyPool.invalidate(vs.moireKey);
          historyPool.invalidate(vs.responseKey);
          // UE 5.8 bCameraCut / temporal reset: invalidate resurrection snapshots immediately
          // so pre-cut camera frames can never resurrect onto the new view.
          vs.resurrectionSlots[0].storedAt = undefined;
          vs.resurrectionSlots[1].storedAt = undefined;
          vs.pendingResurrection = undefined;
          vs.hasPrevVp = false;
        }

        const cRes = historyPool.acquire(vs.colorKey, {
          width: histW,
          height: histH,
          format: hdrFormat,
          usage: historyUsage,
          labelPrefix: `${vs.labelSuffix}tsr-history-color-`,
          seedZeros: true,
        });
        const sRes = historyPool.acquire(vs.stabKey, {
          width: histW,
          height: histH,
          format: TEXTURE_FORMAT_RGBA8_UNORM,
          usage: historyUsage,
          labelPrefix: `${vs.labelSuffix}tsr-history-stability-`,
          seedZeros: true,
        });
        const [dilTargetW, dilTargetH] = resolveTsrStageExtent(
          { historyDomain: !leanTemporal, outputDomain: leanTemporal },
          inW,
          inH,
          outW,
          outH,
          histW,
          histH,
        );
        const dRes = historyPool.acquire(vs.dilatedKey, {
          width: dilTargetW,
          height: dilTargetH,
          format: TEXTURE_FORMAT_RGBA16_FLOAT,
          usage: historyUsage,
          labelPrefix: `${vs.labelSuffix}tsr-history-dilated-`,
          seedZeros: true,
        });
        const gRes = historyPool.acquire(vs.guideKey, {
          width: outW,
          height: outH,
          format: TEXTURE_FORMAT_RGBA16_FLOAT,
          usage: historyUsage,
          labelPrefix: `${vs.labelSuffix}tsr-guide-`,
          seedZeros: true,
        });
        const mRes = historyPool.acquire(vs.moireKey, {
          width: outW,
          height: outH,
          format: TEXTURE_FORMAT_RGBA16_FLOAT,
          usage: historyUsage,
          labelPrefix: `${vs.labelSuffix}tsr-moire-`,
          seedZeros: true,
        });
        const rRes = hasTranslucentResponse
          ? historyPool.acquire(vs.responseKey, {
              width: outW,
              height: outH,
              format: TEXTURE_FORMAT_RGBA8_UNORM,
              usage: historyUsage,
              labelPrefix: `${vs.labelSuffix}tsr-response-`,
              seedZeros: true,
            })
          : undefined;
        colorSlot = cRes.ok ? cRes.value : undefined;
        stabSlot = sRes.ok ? sRes.value : undefined;
        dilatedSlot = dRes.ok ? dRes.value : undefined;
        guideSlot = gRes.ok ? gRes.value : undefined;
        moireSlot = mRes.ok ? mRes.value : undefined;
        responseSlot = rRes?.ok ? rRes.value : undefined;

        if (resurrection) {
          ensureResurrectionSlot(vs, 0, histW, histH, inW, inH);
          ensureResurrectionSlot(vs, 1, histW, histH, inW, inH);
        }

        lastPersistentBytes = computeTsrHistoryBudget({
          outputWidth: outW,
          outputHeight: outH,
          renderScale: effScale,
          historyScale: installedHistoryScale,
          useCompute,
          hdrFormat,
          leanTemporal,
          hasTranslucentResponse,
          resurrection,
          diagnosticAllocatedBytes: diagnosticController.getAllocatedBytes(),
        }).totalPersistentBytes;

        const historyValid = isTsrSlotHistoryValid(
          diagnosticController.shouldStripHistory(),
          resetReason,
          colorSlot,
          vs.hasPrevVp,
        );
        frameReset = !historyValid;
        frameResSource = resurrection
          ? pickSourceSlot(vs.resurrectionFrame, vs.resurrectionSlots, inW, inH, frameReset)
          : undefined;
        frameResStoreDue =
          resurrection &&
          isStoreDue(vs.resurrectionFrame, vs.resurrectionSlots, frameReset, resurrectionInterval);
        frameResStoreSlot = pickStoreSlot(vs.resurrectionFrame, vs.resurrectionSlots);
        framePreparedFor = frame;
      };

      const importTex = (
        label: string,
        format: GPUTextureFormat,
        resolve: (f: KernelStandardPipelineFrame) => TextureId,
      ) =>
        builder.importTexture(label, { format }, (f) => {
          ensureSlots(f);
          return resolve(f);
        });

      const importBatch = <K extends string>(
        specs: ReadonlyArray<
          readonly [K, string, GPUTextureFormat, (f: KernelStandardPipelineFrame) => TextureId]
        >,
      ): Result<Record<K, KernelGraphTextureHandle>, KernelError> => {
        const out = {} as Record<K, KernelGraphTextureHandle>;
        for (const [key, label, fmt, resolve] of specs) {
          const r = importTex(label, fmt, resolve);
          if (!r.ok) return r;
          out[key] = r.value;
        }
        return ok(out);
      };

      const createTransientBatch = <K extends string>(
        specs: ReadonlyArray<readonly [K, string, GPUTextureFormat]>,
      ): Result<Record<K, KernelGraphTextureHandle>, KernelError> => {
        const out = {} as Record<K, KernelGraphTextureHandle>;
        for (const [key, label, fmt] of specs) {
          const r = builder.createTexture(label, { format: fmt });
          if (!r.ok) return r;
          out[key] = r.value;
        }
        return ok(out);
      };

      const resSourceIdx = () => frameResSource ?? frameResStoreSlot;
      const importedRes = importBatch([
        [
          'histColorRead',
          `${name}.hist-color-read`,
          hdrFormat,
          () => colorSlot?.read ?? (0 as never),
        ],
        [
          'histColorWrite',
          `${name}.hist-color-write`,
          hdrFormat,
          () => colorSlot?.write ?? (0 as never),
        ],
        [
          'histStabRead',
          `${name}.hist-stab-read`,
          'rgba8unorm',
          () => stabSlot?.read ?? (0 as never),
        ],
        [
          'histStabWrite',
          `${name}.hist-stab-write`,
          'rgba8unorm',
          () => stabSlot?.write ?? (0 as never),
        ],
        [
          'dilatedRead',
          `${name}.dilated-read`,
          'rgba16float',
          () => dilatedSlot?.read ?? (0 as never),
        ],
        [
          'dilatedWrite',
          `${name}.dilated-write`,
          'rgba16float',
          () => dilatedSlot?.write ?? (0 as never),
        ],
        ['guideRead', `${name}.guide-read`, 'rgba16float', () => guideSlot?.read ?? (0 as never)],
        [
          'guideWrite',
          `${name}.guide-write`,
          'rgba16float',
          () => guideSlot?.write ?? (0 as never),
        ],
        ['moireRead', `${name}.moire-read`, 'rgba16float', () => moireSlot?.read ?? (0 as never)],
        [
          'moireWrite',
          `${name}.moire-write`,
          'rgba16float',
          () => moireSlot?.write ?? (0 as never),
        ],
        [
          'resGuideSrc',
          `${name}.res-source-guide`,
          'rgba16float',
          () =>
            frameViewState.resurrectionSlots[resSourceIdx()].guideTex ??
            guideSlot?.read ??
            (0 as never),
        ],
        [
          'resColorSrc',
          `${name}.res-source-color`,
          'rgba16float',
          () =>
            frameViewState.resurrectionSlots[resSourceIdx()].colorTex ??
            colorSlot?.read ??
            (0 as never),
        ],
        [
          'resStabSrc',
          `${name}.res-source-stab`,
          'rgba8unorm',
          () => ensureResurrectionValidityTex(),
        ],
        [
          'resGuideDst',
          `${name}.res-store-guide`,
          'rgba16float',
          () => frameViewState.resurrectionSlots[frameResStoreSlot].guideTex ?? (0 as never),
        ],
        [
          'resColorDst',
          `${name}.res-store-color`,
          'rgba16float',
          () => frameViewState.resurrectionSlots[frameResStoreSlot].colorTex ?? (0 as never),
        ],
      ]);
      if (!importedRes.ok) return importedRes;
      const {
        histColorRead,
        histColorWrite,
        histStabRead,
        histStabWrite,
        dilatedRead,
        dilatedWrite,
        guideRead,
        guideWrite,
        moireRead,
        moireWrite,
        resGuideSrc,
        resColorSrc,
        resStabSrc,
        resGuideDst,
        resColorDst,
      } = importedRes.value;

      const resolveOptionalTranslucentHandles = (): Result<
        {
          readonly responseRead?: KernelGraphTextureHandle | undefined;
          readonly responseWrite?: KernelGraphTextureHandle | undefined;
          readonly decisionRaw?: KernelGraphTextureHandle | undefined;
          readonly guideRaw?: KernelGraphTextureHandle | undefined;
        },
        KernelError
      > => {
        if (!hasTranslucentResponse) return ok({});
        const rImp = importBatch([
          [
            'responseRead',
            `${name}.response-read`,
            'rgba8unorm',
            () => responseSlot?.read ?? (0 as never),
          ],
          [
            'responseWrite',
            `${name}.response-write`,
            'rgba8unorm',
            () => responseSlot?.write ?? (0 as never),
          ],
        ]);
        if (!rImp.ok) return rImp;
        const rTr = createTransientBatch([
          ['decisionRaw', 'tsr-rejection-raw', 'rgba8unorm'],
          ['guideRaw', 'tsr-guide-raw', 'rgba16float'],
        ]);
        if (!rTr.ok) return rTr;
        return ok({ ...rImp.value, ...rTr.value });
      };
      const trHandlesRes = resolveOptionalTranslucentHandles();
      if (!trHandlesRes.ok) return trHandlesRes;
      const { responseRead, responseWrite, decisionRaw, guideRaw } = trHandlesRes.value;

      const resolveVelAndOpaqueGuide = (): Result<
        {
          readonly velInputHandle: KernelGraphTextureHandle;
          readonly opaqueGuide: KernelGraphTextureHandle;
          readonly halfColorTex?: KernelGraphTextureHandle | undefined;
          readonly dilatedCurrent: KernelGraphTextureHandle;
        },
        KernelError
      > => {
        let velHandle: KernelGraphTextureHandle;
        if (sceneVelHandle !== undefined) {
          velHandle = sceneVelHandle;
        } else {
          const fbRes = importTex(`${name}.fallback-vel`, 'r32uint', () =>
            ensureFallbackVelTex(frameInW, frameInH),
          );
          if (!fbRes.ok) return fbRes;
          velHandle = fbRes.value;
        }
        let opGuide: KernelGraphTextureHandle;
        const preOpaqueGuide = targets.extras?.[TSR_OPAQUE_GUIDE_EXTRA_SLOT];
        if (preOpaqueGuide !== undefined) {
          opGuide = preOpaqueGuide;
        } else {
          const scale = targets.sceneScale;
          const opaqueGuideRes = builder.createTexture('tsr-opaque-guide', {
            format: 'rgba8unorm',
            ...(scale !== undefined && scale !== 1 ? { scale } : {}),
          });
          if (!opaqueGuideRes.ok) return opaqueGuideRes;
          opGuide = opaqueGuideRes.value;
          const inlineOpaqueRes = installOpaqueMeasurePasses(
            builder,
            targets,
            srcColor,
            opGuide,
            `${name}.inline-opaque`,
          );
          if (!inlineOpaqueRes.ok) return inlineOpaqueRes;
        }
        let halfTex: KernelGraphTextureHandle | undefined;
        if (emitHalfOutput && useCompute && installedHistoryScale === 1) {
          const halfRes = builder.createTexture('tsr-half-color', {
            format: hdrFormat,
            scale: 0.5,
          });
          if (!halfRes.ok) return halfRes;
          halfTex = halfRes.value;
          targets.setExtra?.('post-scene-color-half', halfTex);
        }
        let dilCurr: KernelGraphTextureHandle = dilatedWrite;
        if (!leanTemporal) {
          const dcRes = builder.createTexture('tsr-dilated-current', { format: 'rgba16float' });
          if (!dcRes.ok) return dcRes;
          dilCurr = dcRes.value;
        }
        return ok({
          velInputHandle: velHandle,
          opaqueGuide: opGuide,
          halfColorTex: halfTex,
          dilatedCurrent: dilCurr,
        });
      };
      const auxRes = resolveVelAndOpaqueGuide();
      if (!auxRes.ok) return auxRes;
      const { velInputHandle, opaqueGuide, halfColorTex, dilatedCurrent } = auxRes.value;

      const transientRes = createTransientBatch([
        ['dilateEdge', 'tsr-dilate-edge', 'rgba8unorm'],
        ['decimate', 'tsr-decimate', 'rgba8unorm'],
        ['inputGcs', 'tsr-input-gcs', 'rgba16float'],
        ['historyGcs', 'tsr-reprojected-gcs', 'rgba16float'],
        ['resurrected', 'tsr-resurrected', 'rgba16float'],
        ['reprojectedMoire', 'tsr-reprojected-moire', 'rgba16float'],
        ['moireField', 'tsr-flicker-field', 'rgba16float'],
        ['moireRaw', 'tsr-flicker-raw', 'rgba16float'],
        ['moireUpdate', 'tsr-flicker-update', 'rgba16float'],
        ['moireError', 'tsr-flicker-error', 'rgba16float'],
        ['clampedInput', 'tsr-clamped-input', 'rgba16float'],
        ['clampedHistory', 'tsr-clamped-history', 'rgba16float'],
        ['clampEnergy', 'tsr-clamp-energy', 'rgba16float'],
        ['clampDelta', 'tsr-clamp-delta', 'rgba16float'],
        ['resClampedInput', 'tsr-resurrected-clamped-input', 'rgba16float'],
        ['resClampedHistory', 'tsr-resurrected-clamped-history', 'rgba16float'],
        ['resClampEnergy', 'tsr-resurrected-clamp-energy', 'rgba16float'],
        ['resClampDelta', 'tsr-resurrected-clamp-delta', 'rgba16float'],
        ['decision', 'tsr-rejection', 'rgba8unorm'],
        ['spatial', 'tsr-spatial', 'rgba8unorm'],
      ]);
      if (!transientRes.ok) return transientRes;
      const {
        dilateEdge,
        decimate,
        inputGcs,
        historyGcs,
        resurrected,
        reprojectedMoire,
        moireField,
        moireRaw,
        moireUpdate,
        moireError,
        clampedInput,
        clampedHistory,
        clampEnergy,
        clampDelta,
        resClampedInput,
        resClampedHistory,
        resClampEnergy,
        resClampDelta,
        decision,
        spatial,
      } = transientRes.value;

      const publishedAeHandle = findPublishedAutoExposureCandidate(targets);
      const importTsrBuffers = (): Result<
        {
          readonly aeCandidateHandle: KernelGraphBufferHandle;
          readonly tsrParamsBufHandle: KernelGraphBufferHandle;
          readonly exposureHistBufHandle: KernelGraphBufferHandle;
        },
        KernelError
      > => {
        let aeHandle: KernelGraphBufferHandle;
        if (publishedAeHandle !== undefined) {
          aeHandle = publishedAeHandle;
        } else {
          const aeRes = builder.importBuffer(
            `${name}.auto-exposure-candidate`,
            () =>
              targets.extraBufferResolvers?.[AUTO_EXPOSURE_CANDIDATE_SLOT]?.() ??
              resolveEyeAdaptBuf(),
          );
          if (!aeRes.ok) return aeRes;
          aeHandle = aeRes.value;
        }
        const pRes = builder.importBuffer(
          `${name}.params-buf`,
          () => ensureViewGpuBuffers(getViewState(activeViewKey)).tsrParamsBuf,
        );
        if (!pRes.ok) return pRes;
        const hRes = builder.importBuffer(
          `${name}.exposure-history-buf`,
          () => ensureViewGpuBuffers(getViewState(activeViewKey)).exposureHistoryBuf,
        );
        if (!hRes.ok) return hRes;
        return ok({
          aeCandidateHandle: aeHandle,
          tsrParamsBufHandle: pRes.value,
          exposureHistBufHandle: hRes.value,
        });
      };
      const bufsRes = importTsrBuffers();
      if (!bufsRes.ok) return bufsRes;
      const { aeCandidateHandle, tsrParamsBufHandle, exposureHistBufHandle } = bufsRes.value;

      const framePackCtx: TsrFrameParamsPackContext = {
        paramsBytes,
        paramsF32,
        paramsU32,
        f32BitsF,
        f32BitsU,
        matScratchA,
        matScratchB,
        matScratchC,
        currUnjitteredVp: frameCurrUnjitteredVpScratch,
      };
      const prepareFrameParamsBuffer = (frame: KernelStandardPipelineFrame): void => {
        ensureSlots(frame);
        if (frameParamsBufPreparedFor === frame) return;
        frameParamsBufPreparedFor = frame;
        const vs = frameViewState;
        const cam = frame.camera;
        const unjitVp = cam.unjitteredViewProj ?? cam.viewProj;
        frameCurrUnjitteredVpScratch.set(unjitVp, 0);
        const historyValid = !frameReset;
        const hasAeCandidate =
          publishedAeHandle !== undefined ||
          targets.extraBufferResolvers?.[AUTO_EXPOSURE_CANDIDATE_SLOT] !== undefined ||
          resolveEyeAdaptRaw() !== undefined;
        const { useEyeAdapt, fallbackExp } = resolveTsrExposure(cam, exposureHint, hasAeCandidate);
        frameUseEyeAdapt = useEyeAdapt;
        frameCurrExposure = fallbackExp;

        const flagsMask = buildTsrFeatureFlagsMask(
          leanTemporal,
          reprojectionFieldEnabled,
          useCompute,
          thinGeometryEnabled,
          pixelAnimationClampEnabled,
        );
        packTsrFrameParamsCore(
          framePackCtx,
          frame,
          vs,
          frameInW,
          frameInH,
          frameOutW,
          frameOutH,
          historyValid,
          hasSecondary,
          hasCoverage,
          fallbackExp,
          flagsMask,
          hasTransparent,
        );
        packTsrFrameParamsMatrices(framePackCtx, frame, vs, frameInW, historyValid, frameResSource);
        paramsF32[19] = installedHistoryScale;

        const bufs = ensureViewGpuBuffers(vs);
        assets.writeBuffer(bufs.tsrParamsBuf, 0, paramsBytes);
        if (useEyeAdapt && !vs.hadGpuExposure) {
          seedHistoryF32[0] = vs.prevGuideExposure;
          seedHistoryF32[1] = vs.resurrectionSlots[0].exposure;
          seedHistoryF32[2] = vs.resurrectionSlots[1].exposure;
          seedHistoryF32[3] = 1;
          assets.writeBuffer(bufs.exposureHistoryBuf, 0, seedHistoryBytes);
          vs.hadGpuExposure = true;
        }
      };

      const prepareSharedParams = (
        frame: KernelStandardPipelineFrame,
        res: Parameters<NonNullable<Parameters<typeof builder.addComputePass>[1]['prepare']>>[1],
      ): void => {
        prepareFrameParamsBuffer(frame);
        if (frameViewPreparedFor === frame) return;
        frameViewPreparedFor = frame;
        const vs = frameViewState;
        const cam = frame.camera;
        const historyValid = !frameReset;
        const proj = cam.proj;
        const isOrtho =
          cam.projection === 'orthographic' || (proj !== undefined && (proj[15] ?? 0) > 0.5);
        const near = cam.near ?? 0.1;
        const far = cam.far ?? 100;
        const prevVpRef = historyValid ? vs.prevUnjitteredVp : frameCurrUnjitteredVpScratch;

        const velSource = sceneVelocityProvider?.() ?? getRegisteredSceneVelocitySource(targets);
        if (velSource !== undefined) {
          frameViewSlice = res.writeUniform(velSource.getVelocityViewBytes());
        } else {
          fallbackViewF32.fill(0);
          fallbackViewF32.set(cam.viewProj, 0);
          kernelMat4Invert(cam.viewProj, matScratchA);
          fallbackViewF32.set(matScratchA, 44);
          fallbackViewF32.set(frameCurrUnjitteredVpScratch, 196);
          fallbackViewF32.set(prevVpRef, 212);
          fallbackViewF32[228] = near;
          fallbackViewF32[229] = Number.isFinite(far) ? far : 0;
          fallbackViewF32[230] = isOrtho ? 1 : 0;
          fallbackViewF32[231] = historyValid ? 1 : 0;
          frameViewSlice = res.writeUniform(fallbackViewBytes);
        }
      };

      const exposureCopyRes = installTsrExposureCopyPasses(
        builder,
        {
          aeCandidate: aeCandidateHandle,
          tsrParams: tsrParamsBufHandle,
          exposureHistory: exposureHistBufHandle,
        },
        (frame) => {
          prepareFrameParamsBuffer(frame);
          return {
            useEyeAdapt: frameUseEyeAdapt,
            hadGpuExposure: frameViewState.hadGpuExposure,
            reset: frameReset,
            resSource: frameResSource,
            resStoreDue: frameResStoreDue,
            resStoreSlot: frameResStoreSlot,
          };
        },
      );
      if (!exposureCopyRes.ok) return exposureCopyRes;

      // Helper for adding the 14 uniform-layout UE 5.8.1 compute or raster stages
      const addStage = (spec: {
        readonly passName: string;
        readonly shader: ShaderProgramId;
        readonly reads: readonly KernelGraphTextureRef[];
        readonly writes: readonly KernelGraphTextureHandle[];
        readonly wgX: number;
        readonly wgY: number;
        readonly outputDomain?: boolean;
        readonly historyDomain?: boolean;
        readonly bindVelocity?: boolean;
        readonly when?: () => boolean;
        readonly onPrepare?: (frame: KernelStandardPipelineFrame) => void;
        readonly onEncoded?: (frame: KernelStandardPipelineFrame) => void;
      }) => {
        let bg: BindingSetId = 0 as BindingSetId;
        const textureReads: KernelGraphTextureRef[] = spec.bindVelocity
          ? [...spec.reads, depthView]
          : [...spec.reads];
        if (!useCompute) {
          return builder.addRasterPass(spec.passName, {
            reads: textureReads,
            bufferReads: [tsrParamsBufHandle],
            colorAttachments: spec.writes.map((target) => ({
              target,
              loadOp: 'clear' as const,
              storeOp: 'store' as const,
              clearColor: [0, 0, 0, 0] as const,
            })),
            ...(spec.when === undefined ? {} : { when: spec.when }),
            prepare(frame, res) {
              prepareSharedParams(frame, res);
              const bufs = ensureViewGpuBuffers(frameViewState);
              const b = res.beginBindingSet();
              const count = spec.reads.length;
              for (let i = 0; i < count; i++) {
                const readRef = spec.reads[i];
                if (readRef !== undefined) res.bindTexture(b, i, readRef);
              }
              b.bindSampler(count, linearSampler);
              b.bindBuffer(count + 1, bufs.tsrParamsBuf);
              if (spec.bindVelocity) {
                res.bindTexture(b, 17, depthView);
                b.bindUniformSlice(18, frameViewSlice.offset, frameViewSlice.length);
              }
              bg = b.finish();
              spec.onPrepare?.(frame);
            },
            encode(pass, frame) {
              const [w, h] = resolveTsrStageExtent(
                spec,
                frameInW,
                frameInH,
                frameOutW,
                frameOutH,
                frameHistW,
                frameHistH,
              );
              pass.setViewport(0, 0, w, h, 0, 1);
              pass.setScissor(0, 0, w, h);
              pass.drawFullscreen(spec.shader, bg);
              spec.onEncoded?.(frame);
            },
          });
        }
        return builder.addComputePass(spec.passName, {
          textureReads,
          textureWrites: [...spec.writes],
          bufferReads: [tsrParamsBufHandle],
          ...(spec.when === undefined ? {} : { when: spec.when }),
          prepare(frame, res) {
            prepareSharedParams(frame, res);
            const bufs = ensureViewGpuBuffers(frameViewState);
            const b = res.beginBindingSet();
            const count = spec.reads.length;
            for (let i = 0; i < count; i++) {
              const readRef = spec.reads[i];
              if (readRef !== undefined) res.bindTexture(b, i, readRef);
            }
            b.bindSampler(count, linearSampler);
            b.bindBuffer(count + 1, bufs.tsrParamsBuf);
            for (let i = 0; i < spec.writes.length; i++) {
              const writeRef = spec.writes[i];
              if (writeRef !== undefined) res.bindTexture(b, count + 2 + i, writeRef);
            }
            if (spec.bindVelocity) {
              res.bindTexture(b, 17, depthView);
              b.bindUniformSlice(18, frameViewSlice.offset, frameViewSlice.length);
            }
            bg = b.finish();
            spec.onPrepare?.(frame);
          },
          encode(pass, frame) {
            const [w, h] = resolveTsrStageExtent(
              spec,
              frameInW,
              frameInH,
              frameOutW,
              frameOutH,
              frameHistW,
              frameHistH,
            );
            pass.dispatch(
              spec.shader,
              bg,
              0,
              0,
              Math.ceil(w / spec.wgX),
              Math.ceil(h / spec.wgY),
              1,
            );
            spec.onEncoded?.(frame);
          },
        });
      };

      const resurrects = () => frameResSource !== undefined;
      const resolveReconstructVariant = () => {
        if (!useCompute) {
          return {
            reconstructShader: shaders.reconstruct,
            reconstructWrites: [histColorWrite, dilatedWrite, histStabWrite],
          };
        }
        const hasHalf = halfColorTex !== undefined;
        const reconstructShader = leanTemporal
          ? hasHalf
            ? shaders.reconstructHalf
            : shaders.reconstruct
          : hasHalf
            ? shaders.reconstructFullHalf
            : shaders.reconstructFull;
        const baseWrites = leanTemporal
          ? [histColorWrite, histStabWrite]
          : [histColorWrite, dilatedWrite, histStabWrite];
        const reconstructWrites = hasHalf ? [...baseWrites, halfColorTex] : baseWrites;
        return { reconstructShader, reconstructWrites };
      };
      const { reconstructShader, reconstructWrites } = resolveReconstructVariant();

      const installTsrStagesAndStoreCopies = (): Result<void, KernelError> => {
        const stageResults = [
          // Pass 2: tsr-dilate
          addStage({
            passName: 'tsr-dilate',
            shader: shaders.dilate,
            reads: [velInputHandle],
            writes: [dilatedCurrent, dilateEdge],
            wgX: 8,
            wgY: 8,
            bindVelocity: true,
          }),
          // Pass 3: tsr-analyze
          addStage({
            passName: 'tsr-analyze',
            shader: shaders.analyze,
            reads: [
              srcColor,
              dilatedCurrent,
              guideRead,
              moireRead,
              dilatedRead,
              coverageHandle ?? dilatedRead,
              dilateEdge,
            ],
            writes: [inputGcs, historyGcs, reprojectedMoire, decimate],
            wgX: 8,
            wgY: 8,
          }),
          // Pass 4: tsr-resurrect-guide
          addStage({
            passName: 'tsr-resurrect-guide',
            shader: shaders.resurrectGuide,
            reads: [dilatedCurrent, resGuideSrc],
            writes: [resurrected],
            wgX: 8,
            wgY: 8,
            when: resurrects,
          }),
          // Pass 5: tsr-moire-clamp
          addStage({
            passName: 'tsr-moire-clamp',
            shader: shaders.moireClamp,
            reads: [opaqueGuide, reprojectedMoire, srcColor],
            writes: [moireField],
            wgX: 16,
            wgY: 16,
          }),
          // Pass 6: tsr-moire-measure
          addStage({
            passName: 'tsr-moire-measure',
            shader: shaders.moireMeasure,
            reads: [moireField],
            writes: [moireRaw],
            wgX: 16,
            wgY: 16,
          }),
          // Pass 7: tsr-moire-update
          addStage({
            passName: 'tsr-moire-update',
            shader: shaders.moireUpdate,
            reads: [moireRaw, moireField, reprojectedMoire],
            writes: [moireUpdate],
            wgX: 16,
            wgY: 16,
          }),
          // Pass 8: tsr-moire-history
          addStage({
            passName: 'tsr-moire-history',
            shader: shaders.moireHistory,
            reads: [moireUpdate, moireField, reprojectedMoire, historyGcs, dilateEdge],
            writes: [moireWrite, moireError],
            wgX: 16,
            wgY: 16,
          }),
          // Pass 9: tsr-clamp
          addStage({
            passName: 'tsr-clamp',
            shader: shaders.clamp,
            reads: [inputGcs, historyGcs],
            writes: [clampedInput, clampedHistory],
            wgX: 16,
            wgY: 16,
          }),
          // Pass 10: tsr-measure
          addStage({
            passName: 'tsr-measure',
            shader: shaders.measure,
            reads: [inputGcs, clampedInput, clampedHistory, moireError],
            writes: [clampEnergy, clampDelta],
            wgX: 16,
            wgY: 16,
          }),
          // Pass 11: tsr-resurrect-clamp
          addStage({
            passName: 'tsr-resurrect-clamp',
            shader: shaders.resurrectClamp,
            reads: [inputGcs, resurrected, clampDelta],
            writes: [resClampedInput, resClampedHistory],
            wgX: 16,
            wgY: 16,
            when: resurrects,
          }),
          // Pass 12: tsr-resurrect-measure
          addStage({
            passName: 'tsr-resurrect-measure',
            shader: shaders.resurrectMeasure,
            reads: [inputGcs, resClampedInput, resClampedHistory, clampDelta],
            writes: [resClampEnergy, resClampDelta],
            wgX: 16,
            wgY: 16,
            when: resurrects,
          }),
          // Pass 13: tsr-reject
          addStage({
            passName: 'tsr-reject',
            shader: shaders.reject,
            reads: [
              inputGcs,
              historyGcs,
              clampEnergy,
              clampDelta,
              decimate,
              resurrected,
              resClampEnergy,
              resClampDelta,
            ],
            writes:
              guideRaw !== undefined && decisionRaw !== undefined
                ? [guideRaw, decisionRaw]
                : [guideWrite, decision],
            wgX: 16,
            wgY: 16,
          }),
          // Optional post-reject pass for scenes with post-opaque translucency (moving translucent trails)
          ...(translucentResponseProgram !== undefined &&
          responseRead !== undefined &&
          responseWrite !== undefined &&
          decisionRaw !== undefined &&
          guideRaw !== undefined
            ? [
                addStage({
                  passName: 'tsr-translucent-response',
                  shader: translucentResponseProgram,
                  reads: [
                    moireField,
                    dilatedCurrent,
                    responseRead,
                    decisionRaw,
                    guideRaw,
                    inputGcs,
                    historyGcs,
                    resurrected,
                    secondaryHandle ?? dilatedRead,
                  ],
                  writes: [guideWrite, decision, responseWrite],
                  wgX: 8,
                  wgY: 8,
                }),
              ]
            : []),
          // Pass 14: tsr-spatial
          addStage({
            passName: 'tsr-spatial',
            shader: shaders.spatial,
            reads: [srcColor, decision],
            writes: [spatial],
            wgX: 8,
            wgY: 8,
          }),
          // Pass 15: tsr-reconstruct (lean 16x8 or full 8x8 when coverage/secondary is bound)
          addStage({
            passName: 'tsr-reconstruct',
            shader: reconstructShader,
            reads: [
              srcColor,
              dilatedCurrent,
              histColorRead,
              dilatedRead,
              histStabRead,
              decision,
              secondaryHandle ?? dilatedRead,
              coverageHandle ?? dilatedRead,
              spatial,
              resColorSrc,
              resStabSrc,
              dilateEdge,
            ],
            writes: reconstructWrites,
            wgX: leanTemporal ? 16 : 8,
            wgY: 8,
            historyDomain: true,
            onPrepare(frame) {
              const vs = frameViewState;
              const currPreExp =
                frame.preExposure !== undefined &&
                Number.isFinite(frame.preExposure) &&
                frame.preExposure > 0
                  ? frame.preExposure
                  : 1.0;
              vs.pendingResurrection = frameResStoreDue
                ? {
                    slot: frameResStoreSlot,
                    viewProjection: Float32Array.from(frameCurrUnjitteredVpScratch),
                    inputWidth: frameInW,
                    inputHeight: frameInH,
                    exposure: frameCurrExposure,
                    preExposure: currPreExp,
                    reset: frameReset,
                  }
                : undefined;
            },
            onEncoded(frame) {
              const vs = frameViewState;
              const cam = frame.camera;
              if (cam.skipTemporal !== true) {
                vs.prevUnjitteredVp.set(frameCurrUnjitteredVpScratch, 0);
                if (frameEvalInput !== undefined) {
                  commitTemporalViewHistory(
                    vs.temporalHistory,
                    frameEvalInput,
                    frameCurrUnjitteredVpScratch,
                  );
                }
                vs.prevCamPos[0] = cam.position[0];
                vs.prevCamPos[1] = cam.position[1];
                vs.prevCamPos[2] = cam.position[2];
                vs.prevJitterUv[0] = cam.jitterNdc !== undefined ? cam.jitterNdc[0] * 0.5 : 0;
                vs.prevJitterUv[1] = cam.jitterNdc !== undefined ? -cam.jitterNdc[1] * 0.5 : 0;
                vs.prevInputW = frameInW;
                vs.prevInputH = frameInH;
                vs.prevGuideExposure = frameCurrExposure;
                vs.prevPreExposure =
                  frame.preExposure !== undefined &&
                  Number.isFinite(frame.preExposure) &&
                  frame.preExposure > 0
                    ? frame.preExposure
                    : 1.0;
                vs.hasPrevVp = true;
                vs.tsrFrameIndex += 1;
              }

              // Commit staged resurrection snapshot metadata after successful pass encoding
              // (matching UE5 / resurrection.ts::commitResurrection).
              const pending = vs.pendingResurrection;
              vs.pendingResurrection = undefined;
              const resFrame = vs.resurrectionFrame;
              vs.resurrectionFrame += 1;
              if (pending !== undefined) {
                if (pending.reset) {
                  vs.resurrectionSlots[0].storedAt = undefined;
                  vs.resurrectionSlots[1].storedAt = undefined;
                }
                const slot = vs.resurrectionSlots[pending.slot];
                slot.viewProjection.set(pending.viewProjection, 0);
                slot.inputWidth = pending.inputWidth;
                slot.inputHeight = pending.inputHeight;
                slot.exposure = pending.exposure;
                slot.preExposure = pending.preExposure;
                slot.storedAt = resFrame;
                slot.fromReset = pending.reset;
                resurrectionCaptures += 1;
              }
              if (ownsPool) historyPool.advanceFrame();
            },
          }),
        ];
        for (const r of stageResults) {
          if (!r.ok) return r;
        }
        const copyGuide = builder.addCopyTexturePass('tsr-resurrection-store-guide', {
          source: guideWrite,
          destination: resGuideDst,
          width: () => frameInW,
          height: () => frameInH,
          when: () => frameResStoreDue,
        });
        if (!copyGuide.ok) return copyGuide;
        return builder.addCopyTexturePass('tsr-resurrection-store-color', {
          source: histColorWrite,
          destination: resColorDst,
          width: () => frameHistW,
          height: () => frameHistH,
          when: () => frameResStoreDue,
        });
      };

      const installPostReconstructStages = (): Result<void, KernelError> => {
        let finalPublishedColor: KernelGraphTextureHandle = histColorWrite;
        if (resolveProgram !== undefined) {
          const resolvedTexRes = builder.createTexture('tsr-resolved-color', { format: hdrFormat });
          if (!resolvedTexRes.ok) return resolvedTexRes;
          finalPublishedColor = resolvedTexRes.value;
          const resolvePassRes = addStage({
            passName: 'tsr-resolve',
            shader: resolveProgram,
            reads: [histColorWrite],
            writes: [finalPublishedColor],
            wgX: 8,
            wgY: 8,
            outputDomain: true,
          });
          if (!resolvePassRes.ok) return resolvePassRes;
        }
        const diagRes = diagnosticController.installPasses(builder, {
          reads: [
            srcColor,
            dilatedCurrent,
            histColorRead,
            dilatedRead,
            histStabRead,
            decision,
            secondaryHandle ?? dilatedRead,
            coverageHandle ?? dilatedRead,
            spatial,
            resColorSrc,
            resStabSrc,
            dilateEdge,
          ],
          finalColor: histColorWrite,
          linearSampler,
          getParamsBuf: () => ensureViewGpuBuffers(frameViewState).tsrParamsBuf,
          getFrameState: (frame) => {
            prepareFrameParamsBuffer(frame);
            return {
              inW: frameInW,
              inH: frameInH,
              outW: frameOutW,
              outH: frameOutH,
              histW: frameHistW,
              histH: frameHistH,
              tsrFrameIndex: frameViewState.tsrFrameIndex,
              historyValid: !frameReset,
            };
          },
        });
        if (!diagRes.ok) return diagRes;
        targets.setCurrentColor?.(finalPublishedColor);
        return ok(undefined);
      };

      const stagesRes = installTsrStagesAndStoreCopies();
      if (!stagesRes.ok) return stagesRes;
      return installPostReconstructStages();
    },
  };

  return ok({
    opaqueFeature,
    feature,
    setRenderScale(scale: number) {
      const clamped = Math.max(0.5, Math.min(1.0, scale));
      if (Math.abs(clamped - renderScale) > 1e-4) {
        renderScale = clamped;
      }
    },
    getRenderScale() {
      return renderScale;
    },
    setExposureHint(exposure: number) {
      exposureHint = Math.max(0.1, exposure);
    },
    setEyeAdaptationSource(source: (() => BufferId | undefined) | undefined) {
      eyeAdaptationSource = source;
    },
    setSceneVelocityProvider(provider: (() => TaaSceneVelocitySource | undefined) | undefined) {
      sceneVelocityProvider = provider;
    },
    setEmitHalfOutput(emit: boolean) {
      if (emitHalfOutput === emit) return false;
      emitHalfOutput = emit;
      return true;
    },
    setActiveViewKey(viewKey: string) {
      activeViewKey = viewKey;
    },
    setReprojectionField(enabled: boolean) {
      reprojectionFieldEnabled = enabled;
    },
    getReprojectionField() {
      return reprojectionFieldEnabled;
    },
    setThinGeometryDetection(enabled: boolean) {
      thinGeometryEnabled = useCompute && enabled;
    },
    getThinGeometryDetection() {
      return useCompute && thinGeometryEnabled;
    },
    setPixelAnimationClamping(enabled: boolean) {
      pixelAnimationClampEnabled = enabled;
    },
    getPixelAnimationClamping() {
      return pixelAnimationClampEnabled;
    },
    setHistoryScale(scale: 1 | 2): boolean {
      const next: 1 | 2 = scale === 2 ? 2 : 1;
      if (historyScale === next) return false;
      historyScale = next;
      options.onGraphInvalidate?.();
      return true;
    },
    getHistoryScale(): 1 | 2 {
      return historyScale;
    },
    inspectHistoryBudget(
      outputWidth = lastOutW,
      outputHeight = lastOutH,
      renderScaleOverride = renderScale,
    ): TsrHistoryBudgetInspection {
      return computeTsrHistoryBudget(
        {
          outputWidth,
          outputHeight,
          renderScale: renderScaleOverride,
          historyScale,
          useCompute,
          hdrFormat,
          leanTemporal: lastLeanTemporal,
          hasTranslucentResponse: lastHasTranslucentResponse,
          resurrection,
          diagnosticAllocatedBytes: diagnosticController.getAllocatedBytes(),
        },
        lastPersistentBytes,
      );
    },
    armDiagnosticCapture(config: TsrDiagnosticCaptureConfig): boolean {
      const changed = diagnosticController.arm(config);
      if (changed) options.onGraphInvalidate?.();
      return changed;
    },
    clearDiagnosticCapture(): boolean {
      const changed = diagnosticController.clear();
      if (changed) options.onGraphInvalidate?.();
      return changed;
    },
    recycleDiagnosticCapture(): number {
      const wasInstalled = diagnosticController.getStatus().activePassInstalled;
      const freed = diagnosticController.recycleGpuResources();
      if (wasInstalled) options.onGraphInvalidate?.();
      return freed;
    },
    getDiagnosticCaptureStatus(): TsrDiagnosticCaptureStatus {
      return diagnosticController.getStatus();
    },
    inspectResurrection(): TsrResurrectionInspection {
      let snapshots = 0;
      let bytes = 0;
      for (const vs of viewStates.values()) {
        for (const slot of vs.resurrectionSlots) {
          if (slot.storedAt !== undefined) snapshots += 1;
          if (slot.width > 0 && slot.height > 0) {
            // color (output-res rgba16float 8B) + guide (render-res rgba16float 8B)
            bytes += slot.width * slot.height * 8 + slot.guideWidth * slot.guideHeight * 8;
          }
        }
      }
      return {
        enabled: resurrection,
        snapshots,
        bytes,
        captures: resurrectionCaptures,
      };
    },
    getLastResetReason() {
      return lastResetReason;
    },
    getResidentHistoryTextureCount() {
      let total = resurrectionValidityTex !== undefined ? 1 : 0;
      for (const vs of viewStates.values()) total += countViewHistoryTextures(vs);
      return total;
    },
    releaseHistory(viewKey?: string) {
      let released = 0;
      if (viewKey === undefined) {
        for (const vs of viewStates.values()) released += releaseViewHistoryTextures(vs);
      } else {
        const target = viewStates.get(viewKey);
        if (target !== undefined) released += releaseViewHistoryTextures(target);
      }
      let remainingViewTextures = 0;
      for (const vs of viewStates.values()) remainingViewTextures += countViewHistoryTextures(vs);
      if (remainingViewTextures === 0) {
        if (diagnosticController.clear()) options.onGraphInvalidate?.();
        if (resurrectionValidityTex !== undefined) {
          assets.destroyTexture(resurrectionValidityTex);
          resurrectionValidityTex = undefined;
          released += 1;
        }
      }
      if (released > 0) lastResetReason = 'discontinuity';
      return released;
    },
    resetHistory() {
      for (const vs of viewStates.values()) {
        historyPool.invalidate(vs.colorKey);
        historyPool.invalidate(vs.stabKey);
        historyPool.invalidate(vs.dilatedKey);
        historyPool.invalidate(vs.guideKey);
        historyPool.invalidate(vs.moireKey);
        historyPool.invalidate(vs.responseKey);
        vs.resurrectionSlots[0].storedAt = undefined;
        vs.resurrectionSlots[1].storedAt = undefined;
        vs.pendingResurrection = undefined;
        vs.temporalHistory.hasSubmitted = false;
        vs.hasPrevVp = false;
        vs.hadGpuExposure = false;
      }
      lastResetReason = 'discontinuity';
    },
    dispose() {
      for (const id of shaders.all) assets.destroyShaderProgram(id);
      diagnosticController.clear();
      resolveRegistrar.dispose();
      translucentRegistrar.dispose();
      assets.destroySampler(linearSampler);
      for (const vs of viewStates.values()) {
        destroyResurrectionSlot(vs.resurrectionSlots[0]);
        destroyResurrectionSlot(vs.resurrectionSlots[1]);
        if (vs.opaqueParamsBuf !== undefined) {
          assets.destroyBuffer(vs.opaqueParamsBuf);
          vs.opaqueParamsBuf = undefined;
        }
        if (vs.tsrParamsBuf !== undefined) {
          assets.destroyBuffer(vs.tsrParamsBuf);
          vs.tsrParamsBuf = undefined;
        }
        if (vs.exposureHistoryBuf !== undefined) {
          assets.destroyBuffer(vs.exposureHistoryBuf);
          vs.exposureHistoryBuf = undefined;
        }
        if (!ownsPool) {
          historyPool.release(vs.colorKey);
          historyPool.release(vs.stabKey);
          historyPool.release(vs.dilatedKey);
          historyPool.release(vs.guideKey);
          historyPool.release(vs.moireKey);
          historyPool.release(vs.responseKey);
        }
      }
      viewStates.clear();
      if (dummyEyeAdaptBuf !== undefined) {
        assets.destroyBuffer(dummyEyeAdaptBuf);
        dummyEyeAdaptBuf = undefined;
      }
      if (fallbackVelTex !== undefined) {
        assets.destroyTexture(fallbackVelTex);
        fallbackVelTex = undefined;
      }
      if (resurrectionValidityTex !== undefined) {
        assets.destroyTexture(resurrectionValidityTex);
        resurrectionValidityTex = undefined;
      }
      if (ownsPool) {
        historyPool.dispose();
      }
    },
  });
}
